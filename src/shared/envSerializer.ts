/**
 * envSerializer — fronteira única de escrita segura em arquivo `.env`.
 *
 * Campanha de Security (CORS + `.env` + `DASHBOARD_HOST`), item A. Causa raiz corrigida aqui:
 * `persistConfigToEnv()` (dashboard/routes/config.ts) gravava 14+ campos livres — incluindo
 * `SYSTEM_PROMPT`, totalmente editável pela UI sem validação — via `${key}=${value}` sem
 * nenhum escape. Um valor contendo uma quebra de linha seguida de `OUTRA_CHAVE=valor` virava,
 * literalmente, uma segunda variável de ambiente no próximo boot — incluindo `DASHBOARD_PASSWORD`
 * e `TELEGRAM_ALLOWED_USER_IDS` no mesmo arquivo. Correção na FRONTEIRA (esta função, chamada uma
 * vez para todos os campos), não campo a campo.
 *
 * Formato alvo é o parser real do pacote `dotenv` (node_modules/dotenv/lib/main.js) — verificado
 * empiricamente (não só lendo a fonte), porque esse parser só entende dois escapes: dentro de
 * aspas duplas, a sequência literal de dois caracteres `\n`/`\r` vira controle real; nada mais é
 * desescapado (nem `\"`, nem `\\`). Isso limita o que pode ser representado com fidelidade total:
 *
 * - Sem quebra de linha/CR real E sem aspa simples literal → aspas simples, SEM nenhum escape.
 *   O `dotenv` nunca reinterpreta o conteúdo de um valor entre aspas simples — `"` e `\` literais
 *   sobrevivem perfeitamente (é o caso mais comum: chaves de API, URLs, nomes de modelo, e a
 *   maioria dos system prompts).
 * - Senão (tem quebra de linha/CR, ou tem aspa simples forçando sair do caso acima): precisa de
 *   aspas duplas, escapando quebra de linha real → `\n` literal e CR real → `\r` literal. Só é
 *   seguro quando o valor NÃO contém aspa dupla literal nem a sequência de texto `\n`/`\r` já
 *   escapada — as duas ficam ambíguas com o próprio mecanismo de escape do `dotenv` (ele não
 *   distingue "isto já era um `\n` de texto" de "isto é o meu escape da quebra real"), e ele
 *   também nunca desescapa `\"` de volta pra `"` sozinho.
 *
 * Um valor que cai nessa última categoria (quebra de linha REAL + aspa dupla literal, ou aspa
 * simples + aspa dupla ao mesmo tempo, ou `\n`/`\r` de texto literal junto de quebra real) não tem
 * representação fiel nesse formato — `encodeEnvValue()` devolve `null`, e quem chama NUNCA deve
 * escrever um substituto silencioso: rejeitar e avisar é o comportamento correto, não uma
 * aproximação "quase certa" salva sem avisar.
 */

import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';

/** Serializa um valor para uma linha `.env`, ou `null` se não houver representação fiel nesse
 *  formato — nunca inventa uma aproximação. */
export function encodeEnvValue(value: string): string | null {
    const hasNewline = value.includes('\n') || value.includes('\r');
    const hasSingleQuote = value.includes("'");
    const hasDoubleQuote = value.includes('"');
    // Sequência de TEXTO literal "\n"/"\r" (barra + letra, não controle real) — ambígua com o
    // próprio escape deste método se cair no ramo de aspas duplas (dotenv não distingue as duas
    // origens ao desescapar).
    const hasLiteralBackslashNOrR = /\\[nr]/.test(value);

    if (!hasNewline && !hasSingleQuote) {
        return `'${value}'`;
    }
    if (hasDoubleQuote || hasLiteralBackslashNOrR) {
        return null;
    }
    const escaped = value.replace(/\n/g, '\\n').replace(/\r/g, '\\r');
    return `"${escaped}"`;
}

export interface EnvUpdateResult {
    /** Conteúdo final do arquivo — só reflete as chaves que puderam ser codificadas com segurança. */
    content: string;
    /** Chaves que NÃO foram escritas por não terem representação fiel no formato `.env` — o valor
     *  anterior daquela chave (se existia) permanece intocado no arquivo. Nunca fica silencioso:
     *  quem chama esta função é responsável por logar/reportar esta lista. */
    rejected: string[];
}

/**
 * Aplica `updates` sobre o conteúdo atual do `.env`, uma única fronteira para todas as chaves.
 * Linhas não gerenciadas (comentários, chaves fora de `updates`) sobrevivem intocadas — mesma
 * garantia que o mecanismo anterior já dava, preservada aqui.
 */
export function applyEnvUpdates(existingContent: string, updates: Record<string, string>): EnvUpdateResult {
    const lines = existingContent.length > 0 ? existingContent.split(/\r?\n/) : [];
    // Índice da linha de cada chave gerenciável já presente no arquivo — parse determinístico por
    // linha, não regex construída dinamicamente a partir do nome da chave (evita reconstruir a
    // mesma ambiguidade de "match cruza linha" que o mecanismo anterior tinha com `.` não
    // cobrindo newline em modo multiline).
    const lineIndexByKey = new Map<string, number>();
    for (let i = 0; i < lines.length; i++) {
        const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(lines[i]);
        if (match) lineIndexByKey.set(match[1], i);
    }

    const rejected: string[] = [];
    for (const [key, value] of Object.entries(updates)) {
        const encoded = encodeEnvValue(value);
        if (encoded === null) {
            rejected.push(key);
            continue; // valor anterior (se existir) permanece — nunca substituído por aproximação
        }
        const newLine = `${key}=${encoded}`;
        const existingIndex = lineIndexByKey.get(key);
        if (existingIndex !== undefined) {
            lines[existingIndex] = newLine;
        } else {
            lines.push(newLine);
            lineIndexByKey.set(key, lines.length - 1);
        }
    }

    const content = lines.join('\n');
    return { content: content.length > 0 ? content.trim() + '\n' : '', rejected };
}

/** O cofre de senhas é o próprio `.env`: cada segredo é uma chave com este prefixo (ver `segredos.ts`). */
export const PREFIXO_DO_COFRE = 'SEGREDO_';

export interface CarregamentoDoEnv {
    /** Chaves cujo valor guardado pelo PM2 era outro: valeu o do `.env`. Só nomes — há segredos entre elas. */
    trocadas: string[];
    /** Chaves do NewClaw que só existem no PM2 (não estão no `.env`): continuam valendo, e quem chama avisa. Só nomes. */
    soNoPm2: string[];
    /** Senhas já apagadas do cofre que o PM2 devolveria: retiradas do ambiente. Só nomes. */
    apagadasDoCofre: string[];
    /** Problemas ao carregar, para quem chama registrar (aqui o log ainda não existe). */
    avisos: string[];
}

/** Este processo é o serviço registrado no PM2 a partir desta pasta? Um filho dele em outra pasta (instância isolada) não é. */
function eOServicoDoPm2(pasta: string, env: NodeJS.ProcessEnv): boolean {
    if (env.pm_id === undefined || !env.pm_cwd) return false;
    const normal = (p: string) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
    return normal(env.pm_cwd) === normal(pasta);
}

/**
 * Carrega o `.env` de `pasta` em `env`. O `.env` é a fonte da configuração: é nele que o painel salva.
 *
 * Fora do PM2 vale o padrão do `dotenv`: a variável já definida por quem iniciou o processo ganha (instância isolada, CI).
 * No serviço do PM2 é o contrário. O PM2 guarda o ambiente do dia em que o serviço foi registrado e o devolve a cada
 * reinício; se ele contém as chaves do `.env`, o `dotenv` as respeita e a escolha salva depois no painel é desfeita sem aviso.
 * Caso real (VPS, 17/12/2026): modelo trocado no painel à 01:22; no reinício das 14:02 voltou o anterior, ~9x mais caro, e
 * ficou nele por uma semana. Só as variáveis que o próprio `ecosystem.config.cjs` define continuam com o valor do serviço.
 */
export function carregarEnv(pasta: string, env: NodeJS.ProcessEnv = process.env): CarregamentoDoEnv {
    const resultado: CarregamentoDoEnv = { trocadas: [], soNoPm2: [], apagadasDoCofre: [], avisos: [] };
    const arquivo = path.join(pasta, '.env');
    if (!eOServicoDoPm2(pasta, env)) {
        dotenv.config({ path: arquivo, processEnv: env as Record<string, string> });
        return resultado;
    }

    let salvo: Record<string, string>;
    try {
        salvo = dotenv.parse(fs.readFileSync(arquivo));
    } catch (e) {
        resultado.avisos.push(`.env não lido (${(e as NodeJS.ErrnoException).code ?? e}): valem os valores guardados pelo PM2, que podem ser antigos`);
        return resultado;
    }

    let doServico: string[] = [];
    try {
        const { apps } = require(path.join(pasta, 'ecosystem.config.cjs')) as { apps: Array<{ name: string; env?: Record<string, string> }> };
        doServico = Object.keys(apps.find(a => a.name === 'newclaw')?.env ?? {});
    } catch (e) {
        resultado.avisos.push(`ecosystem.config.cjs não lido (${(e as NodeJS.ErrnoException).code ?? e}): o .env vale para todas as variáveis`);
    }

    for (const [chave, valor] of Object.entries(salvo)) {
        if (doServico.includes(chave)) continue;
        if (env[chave] !== undefined && env[chave] !== valor) resultado.trocadas.push(chave);
        env[chave] = valor;
    }

    // Senha fora do .env é senha apagada do cofre (`apagarSegredo`): sem isto ela voltaria a ser listada e entregue às ferramentas.
    for (const chave of Object.keys(env)) {
        if (!chave.startsWith(PREFIXO_DO_COFRE) || chave in salvo) continue;
        delete env[chave];
        resultado.apagadasDoCofre.push(chave);
    }

    // Chave apagada do .env à mão continua no PM2. Não dá para saber se foi esquecida ou posta de propósito: só o fato.
    try {
        const conhecidas = fs.readFileSync(path.join(pasta, '.env.example'), 'utf-8').matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*)=/gm);
        resultado.soNoPm2 = [...new Set([...conhecidas].map(m => m[1]))]
            .filter(chave => env[chave] && !(chave in salvo) && !doServico.includes(chave));
    } catch { /* sem o exemplo não há lista de chaves conhecidas: nada a informar */ }
    return resultado;
}
