/**
 * Segredos — o valor de uma senha/chave nunca chega a logs, banco, transcrições nem modelos (ADR-019).
 *
 * Um só lugar para três coisas que antes não existiam ou viviam espalhadas:
 *   1. RECONHECER: formatos de credencial e o par "rótulo + valor" (senha: …, password = …). Exceção de SEGURANÇA ao
 *      Princípio da Preservação do Raciocínio (como `isDestructive()`): um valor reconhecido aqui é guardado ANTES de o
 *      LLM ver a mensagem — mandar ao modelo para perguntar "isto é uma senha?" já seria o vazamento.
 *   2. GUARDAR: o cofre é o próprio .env (SEGREDO_<NOME>), onde as chaves de API já vivem.
 *   3. TROCAR: o texto que circula leva o marcador <SEGREDO:nome>; só a execução de ferramenta recebe o valor
 *      (resolverMarcadores), e o que a ferramenta devolve volta mascarado (mascararSegredos).
 *
 * Origem: 11/10/2026, uma senha de app digitada no chat foi parar no log de auditoria, em 7 arquivos de avaliadores, numa
 * transcrição, em 5 tabelas do banco e nos prompts enviados aos modelos de nuvem.
 */
import fs from 'fs';
import path from 'path';
import { applyEnvUpdates, PREFIXO_DO_COFRE as PREFIXO } from './envSerializer';

/** Nome de campo/variável que carrega credencial. */
export const NOME_SENSIVEL = /(pass(word|wd)?|senha|secret|segredo|token|api[_-]?key|apikey|auth|credential|credencial|private[_-]?key|contrase(ñ|n)a)/i;

/** Formatos inconfundíveis de credencial. */
export const FORMATOS_DE_CREDENCIAL: RegExp[] = [
    /\bsk-[A-Za-z0-9_-]{16,}/, /\bghp_[A-Za-z0-9]{20,}/, /\bgithub_pat_[A-Za-z0-9_]{20,}/, /\bAKIA[0-9A-Z]{16}\b/,
    /(?<!\d)\d{6,12}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/,   // token de bot do Telegram, também colado no endereço (`/bot<token>/`)
    /\bxox[abprs]-[A-Za-z0-9-]{10,}/, /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/,
];

/** Senha de app do Google (4 grupos de 4 letras). Ambíguo em prosa comum: só conta perto de uma palavra de credencial. */
export const SENHA_DE_APP = /\b(?:[a-z]{4} ){3}[a-z]{4}\b/g;

/** Palavra de credencial em pt-BR/en/es — o contexto que torna a senha de app (ou um valor rotulado) inequívoca. */
const PALAVRA_DE_CREDENCIAL = /\b(senhas?|password|passwd|pwd|contrase(ñ|n)as?|claves?|chaves?|tokens?|api[ _-]?keys?|secret|segredo)\b/i;

/**
 * A fala do assistente que pede (ou fala de) uma credencial — mais estreita que PALAVRA_DE_CREDENCIAL: "chave"/"clave" ficam
 * de fora porque o assistente as usa o tempo todo em outro sentido ("palavra-chave", "as chaves do JSON"), e a resposta curta
 * seguinte (um nome de arquivo, por exemplo) iria para o cofre.
 */
const CREDENCIAL_PEDIDA = /\b(senhas?|password|passwd|contrase(ñ|n)as?|token|api[ _-]?keys?|secret|segredo)\b/i;

/**
 * Fala do assistente instruindo o usuário a desfazer um falso positivo do cofre (`/segredo_apagar …` e reenviar):
 * não é um pedido de credencial — tratá-la como tal criava um laço em que o reenvio do mesmo link/código virava
 * `senha_2`, `senha_3`… (VPS, 22/11/2026, S497).
 */
const INSTRUCAO_DE_DESFAZER_COFRE = /\/segredo_apagar\b/i;

/**
 * "senha: X", "password = X", "a senha é X", "a senha do servidor de teste é X", "my password is X", "la contraseña es X".
 * Até 6 palavras entre o rótulo e o verbo/sinal. O verbo é procurado depois de ESPAÇO, não de `\b`: sem o modo unicode,
 * `\b` não vê fronteira antes de "é" — achado na validação real de 14/10/2026 (a frase acima passou em claro).
 * `:(?!\/\/)` evita partir URLs (`http://`, `https://`) no `:` do esquema quando aparecem após um rótulo (S497).
 * Uma pontuação de fim de frase logo depois do rótulo não o encerra: "errei a senha. A certa é X" (ADR-057, etapa 4 com o
 * Qwen4, 15/12/2026 — a resposta à pergunta pela senha ficou em claro no histórico e no log).
 * O marcador do cofre não é um valor: em "senha <SEGREDO:nome>", nem ele nem o nome dentro dele.
 */
const VALOR_ROTULADO = /\b(?:senhas?|password|passwd|pwd|contrase(?:ñ|n)as?|claves?|chaves?|token|api[ _-]?key|secret)\b[.,;!?]?(?:\s+[^\s:=]+){0,6}?(?:\s*(?::(?!\/\/)|=)|\s+(?:é|e|is|es|será|são|son))\s*["'`]?(?!<SEGREDO:)(?<!<SEGREDO:)([^\s"'`]{6,})/gi;

/**
 * Depois que o assistente pediu a credencial, o rótulo vem da pergunta: "a certa é X", "nova: X", "it is X". Só o valor depois
 * de verbo ou sinal, e só com cara de senha — "o usuário é teste" e prosa sem valor continuam fora (ADR-057, etapa 4). O "e"
 * sem acento fica de fora aqui: sem rótulo na própria frase, ele é quase sempre a conjunção. O sinal precisa de espaço (": X",
 * " = X"): colado, ":" e "=" são de endereço e de parâmetro (`127.0.0.1:4533/rest`, `?size=500`), não de resposta.
 */
const VALOR_APOS_VERBO_NA_RESPOSTA = /(?:(?:^|\s)(?:é|is|es|será|son)\s+|:\s+|\s=\s*)["'`]?([^\s"'`]{6,})/gi;

/**
 * "senha 123456789", "password Xy9!q2w3e": o rótulo seguido direto do valor, sem sinal nem verbo (S458 — achado de 22/10/2026,
 * a senha de uma VM digitada assim ficou em log, banco e workspace). Só a palavra IMEDIATAMENTE seguinte conta: com palavras no
 * meio ("a senha do servidor X") qualquer palavra viraria valor; esse caso continua exigindo sinal ou verbo (VALOR_ROTULADO).
 */
const VALOR_COLADO_NO_ROTULO = /\b(?:senhas?|password|passwd|pwd|contrase(?:ñ|n)as?|token|api[ _-]?key|secret)\s+["'`]?(?!<SEGREDO:)(?<!<SEGREDO:)([^\s"'`]{6,})/gi;

/**
 * Token privado dentro de um link — quem tem o link tem o acesso (S459, achado A3: o link `.../private-<token>/basic.ics` de
 * uma agenda ficou no log, na memória e no workspace). Dois formatos: o segmento `private-<token>` (calendários) e o
 * parâmetro de consulta com nome de credencial. Só o token vai ao cofre — o resto do link continua legível, e a ferramenta
 * recebe o valor pelo marcador como qualquer outro segredo. Mínimo de 16 caracteres: `?key=en` ou `?token=1` não são acesso.
 */
const TOKEN_EM_LINK = [
    /\/private-([A-Za-z0-9_-]{16,})/g,
    /\/services\/T[A-Z0-9]{6,20}\/B[A-Z0-9]{6,20}\/([A-Za-z0-9]{16,})/g,   // webhook do Slack
    /\/webhooks\/\d{15,22}\/([A-Za-z0-9_-]{16,})/g,   // webhook do Discord
    /[?&](?:access_token|token|api_?key|apikey|key|secret|signature|sig|password|pwd|auth)=([A-Za-z0-9._~%-]{16,})/gi,
];

/** Variável com nome sensível cujo VALOR não é segredo (ex.: WHATSAPP_AUTH_DIR é uma pasta) — não é mascarada. */
const NAO_E_VALOR_SECRETO = /_(DIR|PATH|FILE|URL|MODE|ENABLED|TIMEOUT|PORT)$/i;

const MARCADOR = /<SEGREDO:([A-Za-z0-9_]+)>/g;

/**
 * Um endereço HTTP(S) sem credencial embutida na autoridade (`usuario:senha@host`) é um link, nunca uma senha inteira.
 * Tokens dentro do link (`/private-…`, `?token=…`) já têm regra própria (`TOKEN_EM_LINK`, S459) que mascara só o token e
 * deixa o resto do endereço legível.
 *
 * Examina só a autoridade (entre `://` e o primeiro `/`, `?` ou `#`): `@` no caminho (ex.: `tiktok.com/@usuario/video/…`)
 * não é credencial. Laço linear, sem backtracking (CodeQL ReDoS).
 */
function ehLinkSemCredencialNaAutoridade(v: string): boolean {
    const m = /^https?:\/\//i.exec(v);
    if (!m) return false;
    const inicio = m[0].length;
    let fim = v.length;
    for (let i = inicio; i < v.length; i++) {
        const c = v[i];
        if (c === '/' || c === '?' || c === '#') { fim = i; break; }
    }
    const autoridade = v.slice(inicio, fim);
    return autoridade.length > 0 && !autoridade.includes('@');
}

/**
 * Um valor rotulado só conta se tiver cara de senha — "a senha é complicada" não guarda "complicada". Só dígitos, a partir de 6,
 * também conta (PIN, código, "senha 123456789"): depois de um rótulo de credencial, um número não é prosa (S458).
 */
function temCaraDeSenha(v: string): boolean {
    if (ehLinkSemCredencialNaAutoridade(v)) return false;
    if (/^[0-9]{6,}$/.test(v)) return true;
    if (v.length < 8) return false;
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(v)).length;
    return classes >= 2;
}

export interface SegredoConhecido { nome: string; valor: string }

/**
 * Os valores que nunca podem aparecer: os do cofre (SEGREDO_*) e os das variáveis de ambiente sensíveis (chaves de API,
 * tokens de bot). Mais longos primeiro — um valor que contém outro é trocado inteiro.
 */
let cache: { em: number; lista: SegredoConhecido[] } | null = null;
const CACHE_MS = 5000;

/** Invalida o cache (o cofre mudou). */
function invalidar(): void { cache = null; }

export function segredosConhecidos(env: NodeJS.ProcessEnv = process.env): SegredoConhecido[] {
    // O logger chama isto a cada linha: com o ambiente do processo, reaproveita a lista por alguns segundos.
    if (env === process.env) {
        if (cache && Date.now() - cache.em < CACHE_MS) return cache.lista;
        cache = { em: Date.now(), lista: calcular(env) };
        return cache.lista;
    }
    return calcular(env);
}

function calcular(env: NodeJS.ProcessEnv): SegredoConhecido[] {
    const r: SegredoConhecido[] = [];
    for (const [k, v] of Object.entries(env)) {
        if (typeof v !== 'string' || v.trim().length < 6) continue;
        if (k.startsWith(PREFIXO)) r.push({ nome: k.slice(PREFIXO.length).toLowerCase(), valor: v.trim() });
        // Mesmo mínimo do cofre (6, acima). Antes era 8 para as variáveis de nome sensível: produção (Linux), 17/10/2026, a
        // senha do painel tinha 7 caracteres, o agente a leu no .env e ela foi em claro ao modelo, ao log e ao Telegram.
        // Medido em 21/10 nas duas instalações: nenhuma variável do ambiente com nome sensível tem valor de 6–7 caracteres
        // que não seja segredo.
        else if (NOME_SENSIVEL.test(k) && !NAO_E_VALOR_SECRETO.test(k)) r.push({ nome: k, valor: v.trim() });
    }
    return r.sort((a, b) => b.valor.length - a.valor.length);
}

/** Troca cada valor conhecido por <SEGREDO:nome>. */
export function mascararSegredos(texto: string, conhecidos: SegredoConhecido[] = segredosConhecidos()): string {
    if (!texto || conhecidos.length === 0) return texto;
    let r = texto;
    for (const s of conhecidos) if (r.includes(s.valor)) r = r.split(s.valor).join(`<SEGREDO:${s.nome}>`);
    return r;
}

/** Mascara em profundidade (objetos/arrays de saída de ferramenta, metadados de log). */
export function mascararProfundo<T>(x: T, conhecidos: SegredoConhecido[] = segredosConhecidos()): T {
    if (conhecidos.length === 0) return x;
    if (typeof x === 'string') return mascararSegredos(x, conhecidos) as unknown as T;
    if (Array.isArray(x)) return x.map((y) => mascararProfundo(y, conhecidos)) as unknown as T;
    if (x && typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype) {
        const o: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(x as Record<string, unknown>)) o[k] = mascararProfundo(v, conhecidos);
        return o as T;
    }
    return x;
}

/** Sem espaço: as regras seguintes leem o marcador inteiro como um valor só e não o trocam de novo. */
export const CREDENCIAL_OCULTADA = '<CREDENCIAL_OCULTADA>';

/** `Authorization: Bearer X`, em cabeçalho, JSON ou linha de comando. */
const CABECALHO_DE_AUTORIZACAO = /\b((?:proxy-)?authorization\\?["']?[ \t]{0,4}[:=][ \t]{0,4}\\?["']?(?:(?:bearer|basic|digest|token|apikey)[ \t]{1,4})?)([^\s"',;]{8,})/gi;
const PORTADOR = /\b(bearer[ \t]{1,4})([A-Za-z0-9._~+/=-]{16,})/gi;
/** `Cookie: a=b; c=d` e `Set-Cookie: a=b; Path=/`: a linha inteira depois do nome do cabeçalho. Sem `=` é prosa. */
const CABECALHO_DE_COOKIE = /\b((?:set-)?cookie\\?["']?[ \t]{0,4}:[ \t]{0,4}\\?["']?)([^\s"'=;]{1,200}=[^\r\n"']+)/gi;
/** `usuario:senha@host` na autoridade de um endereço de qualquer esquema (http, postgres, ftp…). */
const SENHA_NO_ENDERECO = /(:\/\/[^\s/:@"']{1,200}:)([^\s/@"']{1,200})(?=@)/g;
/**
 * A senha no argumento de um programa, onde só a letra da opção a identifica: `curl -u usuario:senha`, `mysql -psenha`,
 * `sshpass -p senha`, `redis-cli -a senha`. `-u 1000:1000` é usuário e grupo (docker), não senha. Fora de `curl`, a opção só conta
 * depois do nome do programa: `mkdir -p pasta` e `-p8080` são comuns.
 */
const SENHA_EM_ARGUMENTO = [
    /((?<=\s)(?:-u|--user)[ \t=]{0,4}\\?["'](?:<SEGREDO:\w{1,80}>|[^"'\n:<]{1,100}):)([^"'\n]{1,200})/g,
    /((?<=\s)(?:-u|--user)[ \t=]{0,4}(?!\d+:\d+(?:\s|$))(?:<SEGREDO:\w{1,80}>|[^\s:"'<]{1,100}):)(?!\/\/)([^\s"']{1,200})/g,
    /(\b(?:mysql|mariadb)(?:-?(?:dump|admin))?(?:\.exe)?[ \t](?:[^\n|;&]{0,500}?[ \t])?-p)(\\"[^"\n]{1,200}"|"[^"\n]{1,200}"|'[^'\n]{1,200}'|[^\s"']{1,200})/g,
    /(\b(?:sshpass(?:\.exe)?[ \t]{1,4}-p|redis-cli(?:\.exe)?[ \t](?:[^\n|;&]{0,500}?[ \t])?-a)[ \t]{0,4})(\\"[^"\n]{1,200}"|"[^"\n]{1,200}"|'[^'\n]{1,200}'|[^\s"']{1,200})/g,
];
/**
 * `DB_PASSWORD=x`, `"api_key": "x"`: o rótulo colado a outras palavras ou entre aspas, que `VALOR_ROTULADO` não alcança. Sem o
 * `<` antes do campo: `<SEGREDO:nome>` tem esse formato, e o marcador do cofre seria trocado. Entre aspas, o valor vai até a aspa
 * que fecha: `;` e `,` fazem parte dele. O nome sensível é exigido já na busca: em `{"command":"DB_PASSWORD=x"}`, o campo `command`
 * levaria a senha como valor dele, e ela não seria mais examinada.
 */
const CAMPO_E_VALOR = new RegExp(`${/(?<![A-Za-z0-9_.<-])/.source}(?=[A-Za-z0-9_.-]{0,80}?${NOME_SENSIVEL.source.replace(/\((?!\?)/g, '(?:')})${/([A-Za-z0-9_.-]{1,80})(\\?["']?[ \t]{0,4}[:=][ \t]{0,4}\\?["']?)((?<=")[^\s"]{6,512}(?=")|(?<=')[^\s']{6,512}(?=')|[^\s"',;]{6,512})/.source}`, 'gi');
/** `<password>x</password>`: o mesmo em XML. */
const CAMPO_EM_XML = /(?<=<)([A-Za-z0-9_.-]{1,80})(>)([^\s<]{6,512})(?=<)/g;
/** Num texto em JSON a aspa vem como `\"`: a barra antes dela não é parte da senha, e sem ela o JSON deixa de ser válido. */
function semBarrasNoFim(v: string): string {
    let fim = v.length;
    while (fim > 1 && v[fim - 1] === '\\') fim--;
    return v.slice(0, fim);
}
/** `author` contém "auth", e um número depois de "tokens" é uma contagem, não um acesso; `primeiro_token_ms` é um tempo. */
const CAMPO_SEM_CREDENCIAL = /author|tokens$|_ms$/i;
/** Código que busca a credencial em outro lugar (`process.env.X`, `getToken()`): o valor não está no texto. */
const REFERENCIA_NO_CODIGO = /^(?:process\.env|os\.environ|import\.meta\.env)\b|^[A-Za-z_$][\w$.]{0,80}\(\)/;

/** O trecho da mesma linha em volta da posição `i`, até 200 caracteres para cada lado (uma linha pode ter o texto inteiro). */
function vizinhancaNaLinha(texto: string, i: number): string {
    const antes = texto.slice(Math.max(0, i - 200), i), depois = texto.slice(i, i + 200);
    const fim = depois.indexOf('\n');
    return antes.slice(antes.lastIndexOf('\n') + 1) + (fim < 0 ? depois : depois.slice(0, fim));
}

/** Troca cada bloco de chave privada. Por busca do fim, não por regex: vários começos sem fim custariam o texto inteiro cada um. */
function semChavesPrivadas(texto: string, ocultar: () => string): string {
    const comeco = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g;
    const partes: string[] = [];
    let ate = 0;
    for (let m = comeco.exec(texto); m; m = comeco.exec(texto)) {
        const fim = texto.indexOf('-----END ', comeco.lastIndex);
        // Sem o fim, o texto foi cortado no meio da chave: o que resta dele é a chave.
        const fecha = fim < 0 ? -1 : texto.indexOf('-----', fim + '-----END '.length);
        const depois = fecha < 0 ? texto.length : fecha + 5;
        partes.push(texto.slice(ate, m.index), ocultar());
        ate = comeco.lastIndex = depois;
    }
    return ate === 0 ? texto : partes.join('') + texto.slice(ate);
}

/**
 * ADR-061: o texto que vai ficar guardado, sem as credenciais que o cofre NÃO conhece (as conhecidas já viraram marcador em
 * `mascararSegredos`). Reconhece os mesmos formatos e rótulos da entrada da pessoa, e mais os que só uma saída de ferramenta
 * tem: cabeçalhos, cookies, senha em endereço, campo de configuração. Nada vai ao cofre. Pode ocultar um texto comum com cara
 * de senha: o total ocultado é informado a quem lê, nunca calado. Uma senha sem formato e sem rótulo passa.
 */
export function ocultarCredenciais(texto: string): { texto: string; ocultadas: number } {
    let ocultadas = 0;
    const ocultar = (): string => { ocultadas++; return CREDENCIAL_OCULTADA; };
    const jaMascarado = (v: string): boolean => v.includes('<SEGREDO:') || v.includes(CREDENCIAL_OCULTADA);
    const ehCredencial = (bruto: string, v: string): boolean => !jaMascarado(v) && !REFERENCIA_NO_CODIGO.test(bruto) && temCaraDeSenha(v);
    const trocarValor = (antes: string, valor: string): string => (jaMascarado(valor) ? antes + valor : antes + ocultar());

    let r = semChavesPrivadas(texto, ocultar);
    for (const f of FORMATOS_DE_CREDENCIAL) {
        if (f.source.startsWith('-----BEGIN')) continue;   // já trocado acima
        r = r.replace(new RegExp(f.source, f.flags.includes('g') ? f.flags : f.flags + 'g'), ocultar);
    }
    for (const f of TOKEN_EM_LINK) r = r.replace(f, (m: string, v: string) => trocarValor(m.slice(0, m.length - v.length), v));
    for (const f of [CABECALHO_DE_AUTORIZACAO, PORTADOR, CABECALHO_DE_COOKIE, SENHA_NO_ENDERECO, ...SENHA_EM_ARGUMENTO]) {
        r = r.replace(f, (_m, antes: string, bruto: string) => {
            const v = semBarrasNoFim(bruto);
            return trocarValor(antes, v) + bruto.slice(v.length);
        });
    }
    for (const f of [CAMPO_E_VALOR, CAMPO_EM_XML]) r = r.replace(f, (m, campo: string, sinal: string, bruto: string) => {
        const v = semBarrasNoFim(semPontuacaoNoFim(bruto));
        return NOME_SENSIVEL.test(campo) && !CAMPO_SEM_CREDENCIAL.test(campo) && !NAO_E_VALOR_SECRETO.test(campo) && ehCredencial(bruto, v)
            ? campo + sinal + ocultar() + bruto.slice(v.length) : m;
    });
    for (const f of [VALOR_ROTULADO, VALOR_COLADO_NO_ROTULO]) {
        r = r.replace(f, (m: string, bruto: string) => {
            const v = semPontuacaoNoFim(bruto);
            return ehCredencial(bruto, v) ? m.slice(0, m.length - bruto.length) + ocultar() + bruto.slice(v.length) : m;
        });
    }
    const antesDaSenhaDeApp = r;
    r = r.replace(SENHA_DE_APP, (m, i: number) => (PALAVRA_DE_CREDENCIAL.test(vizinhancaNaLinha(antesDaSenhaDeApp, i)) ? ocultar() : m));
    return { texto: r, ocultadas };
}

/**
 * O começo de um texto para um registro (log, recibo), sem credencial. A limpeza vem antes do corte: um valor pela metade não
 * seria reconhecido.
 */
export function trechoSemCredenciais(texto: string, limite: number): string {
    const limpo = ocultarCredenciais(mascararSegredos(texto)).texto;
    return limpo.length > limite ? `${limpo.slice(0, limite)}…` : limpo;
}

/**
 * Troca <SEGREDO:nome> pelo valor guardado — SÓ para os argumentos de uma ferramenta, no instante da execução. Apenas o
 * cofre (SEGREDO_*): chaves de API do próprio NewClaw nunca são entregues a uma ferramenta por marcador. Nome desconhecido
 * fica como está (a ferramenta falha visivelmente em vez de receber um valor adivinhado).
 */
export function resolverMarcadores<T>(x: T, env: NodeJS.ProcessEnv = process.env): T {
    if (typeof x === 'string') {
        return x.replace(MARCADOR, (m, nome: string) => env[PREFIXO + nome.toUpperCase()] ?? m) as unknown as T;
    }
    if (Array.isArray(x)) return x.map((y) => resolverMarcadores(y, env)) as unknown as T;
    if (x && typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype) {
        const o: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(x as Record<string, unknown>)) o[k] = resolverMarcadores(v, env);
        return o as T;
    }
    return x;
}

/**
 * O valor sem a pontuação que fecha a frase ("senha: abc123!." → "abc123"). Laço do fim para o começo, linear no tamanho.
 * Era `replace(/[.,;:!?)\]]+$/, '')`, que é quadrático quando a pontuação NÃO está no fim (o motor tenta cada posição da
 * sequência e falha no `$`) — alerta CodeQL js/polynomial-redos #112; medido em 21/10/2026: 40 mil "!" seguidos de uma letra
 * levavam 1,6 s, travando o processo, e isto roda em TODA mensagem recebida (MessageBus, antes de qualquer outra coisa).
 */
const PONTUACAO_DE_FIM = new Set(['.', ',', ';', ':', '!', '?', ')', ']']);
function semPontuacaoNoFim(v: string): string {
    let fim = v.length;
    while (fim > 0 && PONTUACAO_DE_FIM.has(v[fim - 1])) fim--;
    return v.slice(0, fim);
}

/** O valor sem aspas em volta ("`Abc12345`" → "Abc12345"). Laço, pelo mesmo motivo de semPontuacaoNoFim. */
const ASPAS = new Set(['"', "'", '`']);
function semAspasNasPontas(v: string): string {
    let ini = 0, fim = v.length;
    while (ini < fim && ASPAS.has(v[ini])) ini++;
    while (fim > ini && ASPAS.has(v[fim - 1])) fim--;
    return v.slice(ini, fim);
}

/**
 * O que veio antes na conversa e muda o sentido da mensagem: a última fala do assistente. Fato estrutural da conversa, sem
 * LLM — perguntar ao modelo "isto é uma senha?" já seria o vazamento.
 */
export interface ContextoDaEntrada {
    ultimaFalaDoAssistente?: string | null;
    /** Quem conhece os comandos e as respostas a um pedido de aprovação diz se o texto inteiro é um deles, e não uma senha (S582). */
    ehComandoOuResposta?: (texto: string) => boolean;
    /** A palavra sozinha, só de letras, não é senha: a pessoa disse que não (S586), ou o sistema reenvia o que já foi gravado. */
    palavraNaoESenha?: boolean;
}

/** A última fala do assistente trata de uma credencial, e não de desfazer um engano do cofre. */
function falaDeCredencial(fala: string | null | undefined): boolean {
    return !!fala && !INSTRUCAO_DE_DESFAZER_COFRE.test(fala) && CREDENCIAL_PEDIDA.test(fala);
}

/** O texto inteiro como um valor só, sem as aspas e a pontuação em volta. */
function valorSozinho(texto: string): string {
    return semAspasNasPontas(semPontuacaoNoFim(texto.trim()));
}

const SO_LETRAS = /^\p{L}+$/u;

/**
 * "Obrigada" e "Flamengo" têm o mesmo formato: uma é conversa, a outra pode ser a senha que o assistente acabou de pedir. O
 * texto não decide, e perguntar a um modelo já seria mostrar a senha a ele: quem responde é a pessoa (S586). Com número ou
 * símbolo não há dúvida, e o valor vai direto ao cofre.
 */
export function palavraPodeSerSenha(texto: string, contexto: ContextoDaEntrada): boolean {
    const sozinho = valorSozinho(texto);
    return falaDeCredencial(contexto.ultimaFalaDoAssistente) && SO_LETRAS.test(sozinho) && temCaraDeSenha(sozinho)
        && !contexto.ehComandoOuResposta?.(sozinho);
}

/** A resposta a "isso é uma senha?". Só a mensagem inteira conta; `undefined` = a pessoa escreveu outra coisa. */
export function respostaSobreAPalavra(texto: string): 'senha' | 'conversa' | undefined {
    const t = valorSozinho(texto).toLowerCase().replace(/\s+/g, ' ');
    if (/^(?:sim|s|é|é sim|sim,? é|yes|y|sí|si)$/.test(t)) return 'senha';
    if (/^(?:não|nao|n|não é|nao é|no|no es|não,? obrigad[oa]|no,? gracias|no,? thanks)$/.test(t)) return 'conversa';
    return undefined;
}

/**
 * Valores com cara de credencial num texto de entrada (sem decidir nada além disso).
 *
 * Com o assistente tendo acabado de falar de senha/chave/token (S460, achado A1: pediu "a senha de app" e a resposta veio só
 * com os 4 grupos de 4 letras, que ficaram em claro em 4 tabelas, no log e num script), a resposta é lida nesse contexto: a
 * resposta que é inteira um valor só — a senha de app, ou um valor sem espaço com cara de senha — vai ao cofre. Prosa continua não sendo senha — "sim, pode usar a mesma" não tem valor nenhum com cara de senha.
 */
export function detectarSegredos(texto: string, contexto: ContextoDaEntrada = {}): string[] {
    const achados = new Set<string>();
    for (const f of FORMATOS_DE_CREDENCIAL) {
        const g = new RegExp(f.source, f.flags.includes('g') ? f.flags : f.flags + 'g');
        for (const m of texto.match(g) ?? []) achados.add(m);
    }
    for (const f of TOKEN_EM_LINK) for (const m of texto.matchAll(f)) achados.add(m[1]);
    const pedidaAgora = falaDeCredencial(contexto.ultimaFalaDoAssistente);
    if (PALAVRA_DE_CREDENCIAL.test(texto) || pedidaAgora) {
        if (PALAVRA_DE_CREDENCIAL.test(texto)) for (const m of texto.match(SENHA_DE_APP) ?? []) achados.add(m);
        for (const re of [VALOR_ROTULADO, VALOR_COLADO_NO_ROTULO]) {
            for (const m of texto.matchAll(re)) {
                const v = semPontuacaoNoFim(m[1]);
                if (temCaraDeSenha(v)) achados.add(v);
            }
        }
    }
    if (pedidaAgora) {
        for (const m of texto.matchAll(VALOR_APOS_VERBO_NA_RESPOSTA)) {
            const v = semPontuacaoNoFim(m[1]);
            if (!/<SEGREDO:/.test(v) && temCaraDeSenha(v)) achados.add(v);
        }
        // Só a resposta INTEIRA: a senha de app no meio de uma frase sem palavra de credencial continua ambígua ("esta casa fica
        // logo ali" tem o mesmo formato).
        const sozinho = valorSozinho(texto);
        const ehConversa = contexto.ehComandoOuResposta?.(sozinho) || (contexto.palavraNaoESenha && SO_LETRAS.test(sozinho));
        const ehSenhaDeApp = /^(?:[a-z]{4} ){3}[a-z]{4}$/.test(sozinho);
        if (ehSenhaDeApp || (!ehConversa && !/\s/.test(sozinho) && !/<SEGREDO:/.test(sozinho) && temCaraDeSenha(sozinho))) achados.add(sozinho);
    }
    return [...achados].sort((a, b) => b.length - a.length);
}

/** Nome válido de segredo: letras, dígitos e _ (vira SEGREDO_<NOME> no .env). */
export function nomeValido(nome: string): boolean {
    return /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(nome);
}

function caminhoDoEnv(): string {
    return path.join(process.cwd(), '.env');
}

/** Grava no cofre (.env + process.env). Devolve o nome usado. */
export function guardarSegredo(nome: string, valor: string, envPath: string = caminhoDoEnv()): string {
    if (!nomeValido(nome)) throw new Error(`nome de segredo inválido: "${nome}" (use letras, dígitos e _)`);
    const chave = PREFIXO + nome.toUpperCase();
    const atual = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf-8') : '';
    const { content, rejected } = applyEnvUpdates(atual, { [chave]: valor });
    if (rejected.length > 0) throw new Error('o valor não pode ser gravado no .env com segurança (formato incompatível)');
    fs.writeFileSync(envPath, content);
    process.env[chave] = valor;
    invalidar();
    return nome.toLowerCase();
}

/** Apaga do cofre. Devolve se existia. */
export function apagarSegredo(nome: string, envPath: string = caminhoDoEnv()): boolean {
    if (!nomeValido(nome)) return false;
    const chave = PREFIXO + nome.toUpperCase();
    const existia = process.env[chave] !== undefined;
    if (fs.existsSync(envPath)) {
        const linhas = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/).filter((l) => !l.startsWith(chave + '='));
        fs.writeFileSync(envPath, linhas.join('\n'));
    }
    delete process.env[chave];
    invalidar();
    return existia;
}

/** Nomes guardados no cofre (nunca os valores). */
export function nomesNoCofre(env: NodeJS.ProcessEnv = process.env): string[] {
    return Object.keys(env).filter((k) => k.startsWith(PREFIXO) && env[k]).map((k) => k.slice(PREFIXO.length).toLowerCase()).sort();
}

function proximoNome(env: NodeJS.ProcessEnv = process.env): string {
    let n = 1;
    while (env[`${PREFIXO}SENHA_${n}`] !== undefined) n++;
    return `senha_${n}`;
}

/**
 * O texto é, inteiro, um nome que o próprio cofre gerou e que está em uso ("senha_2")? Nomes escolhidos pela pessoa ficam de
 * fora: um "gmail" digitado num campo de busca é texto, não um marcador escrito pela metade.
 */
export function ehNomeGeradoPeloCofre(v: unknown, env: NodeJS.ProcessEnv = process.env): v is string {
    return typeof v === 'string' && /^senha_\d+$/i.test(v) && env[PREFIXO + v.toUpperCase()] !== undefined;
}

export interface EntradaProtegida { texto: string; guardados: string[] }

/**
 * A mensagem do usuário, antes de qualquer log ou processamento:
 *  - `/segredo <nome> <valor>` guarda com o nome dado e o texto passa a levar só o marcador;
 *  - um valor reconhecido (detectarSegredos) já guardado reaparece com o nome que tem; um novo vai para o cofre como
 *    senha_N. Em ambos os casos o texto segue com <SEGREDO:nome> no lugar do valor.
 */
export function protegerEntrada(texto: string, envPath: string = caminhoDoEnv(), contexto: ContextoDaEntrada = {}): EntradaProtegida {
    if (!texto) return { texto, guardados: [] };
    const guardados: string[] = [];
    const cmd = texto.match(/^\/segredo\s+([A-Za-z][A-Za-z0-9_]{0,40})\s+(\S[\s\S]*)$/);
    if (cmd) {
        const nome = guardarSegredo(cmd[1], cmd[2].trim(), envPath);
        return { texto: `/segredo ${nome} <SEGREDO:${nome}>`, guardados: [nome] };
    }
    let r = mascararSegredos(texto);
    for (const valor of detectarSegredos(r, contexto)) {
        if (/<SEGREDO:/.test(valor)) continue;
        const nome = guardarSegredo(proximoNome(), valor, envPath);
        r = r.split(valor).join(`<SEGREDO:${nome}>`);
        guardados.push(nome);
    }
    return { texto: r, guardados };
}

/** Aviso ao usuário quando algo foi guardado — nas 3 línguas (o Core não tem sistema de tradução; ver AVISO_SEM_VEREDITO). */
const AVISO: Record<string, (nomes: string) => string> = {
    'pt-BR': (n) => `🔐 Guardei ${n} no cofre do NewClaw. O valor não vai para logs, histórico nem para os modelos — eu uso só o marcador, e ele é trocado pelo valor na hora de executar.\nSe não era uma senha: /segredo_apagar <nome> e reenvie a mensagem. Ver os guardados: /segredos`,
    'en-US': (n) => `🔐 I stored ${n} in NewClaw's vault. The value never goes to logs, history or the models — I only use the marker, which is swapped for the value at execution time.\nIf it was not a password: /segredo_apagar <name> and resend the message. List stored ones: /segredos`,
    'es-ES': (n) => `🔐 Guardé ${n} en la bóveda de NewClaw. El valor no va a los registros, al historial ni a los modelos — solo uso el marcador, que se cambia por el valor al ejecutar.\nSi no era una contraseña: /segredo_apagar <nombre> y reenvía el mensaje. Ver los guardados: /segredos`,
};

const AVISO_FALHA: Record<string, (motivo: string) => string> = {
    'pt-BR': (m) => `🔐 Encontrei algo com cara de senha e tirei da mensagem, mas não consegui guardar no cofre (${m}). Tente /segredo <nome> <valor>.`,
    'en-US': (m) => `🔐 I found something that looks like a password and removed it from the message, but could not store it in the vault (${m}). Try /segredo <name> <value>.`,
    'es-ES': (m) => `🔐 Encontré algo que parece una contraseña y lo quité del mensaje, pero no pude guardarlo en la bóveda (${m}). Prueba /segredo <nombre> <valor>.`,
};

const PERGUNTA_DA_PALAVRA: Record<string, string> = {
    'pt-BR': '🔐 Isso que você mandou é uma senha? Responda sim ou não.\nSe for, guardo no cofre. Se não for, sigo a conversa normalmente.',
    'en-US': '🔐 Is what you just sent a password? Answer yes or no.\nIf it is, I will store it in the vault. If not, I will carry on with the conversation.',
    'es-ES': '🔐 ¿Lo que enviaste es una contraseña? Responde sí o no.\nSi lo es, la guardo en la bóveda. Si no, sigo con la conversación.',
};

const PALAVRA_DESCARTADA: Record<string, string> = {
    'pt-BR': '🔐 Não usei nem guardei a palavra que você mandou antes, porque não sei se era uma senha. Se precisar dela, mande de novo.',
    'en-US': '🔐 I neither used nor stored the word you sent before, because I do not know whether it was a password. Send it again if you need it.',
    'es-ES': '🔐 No usé ni guardé la palabra que enviaste antes, porque no sé si era una contraseña. Si la necesitas, envíala de nuevo.',
};

export function perguntaSobreAPalavra(idioma: string = process.env.APP_LANG || 'pt-BR'): string {
    return PERGUNTA_DA_PALAVRA[idioma] ?? PERGUNTA_DA_PALAVRA['pt-BR'];
}

export function avisoDePalavraDescartada(idioma: string = process.env.APP_LANG || 'pt-BR'): string {
    return PALAVRA_DESCARTADA[idioma] ?? PALAVRA_DESCARTADA['pt-BR'];
}

export function avisoDeFalhaNoCofre(motivo: string, idioma: string = process.env.APP_LANG || 'pt-BR'): string {
    return (AVISO_FALHA[idioma] ?? AVISO_FALHA['pt-BR'])(motivo);
}

export function avisoDeSegredoGuardado(nomes: string[], idioma: string = process.env.APP_LANG || 'pt-BR'): string {
    const lista = nomes.map((n) => `<SEGREDO:${n}>`).join(', ');
    return (AVISO[idioma] ?? AVISO['pt-BR'])(lista);
}
