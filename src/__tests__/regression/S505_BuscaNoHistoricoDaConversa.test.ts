/// <reference types="node" />
/**
 * S505 — O objetivo acha o que foi dito antes na conversa, inclusive fora do contexto recente (ADR-045).
 *
 * BUG REAL (produção VPS, 30/11/2026): na noite anterior o usuário mandou links curtos de vídeos, em mensagens separadas.
 * Na manhã seguinte pediu "Pode passar os links dos videos?". Os links estavam gravados na tabela `messages`, mas fora do
 * histórico recente que o objetivo recebe, e nenhuma ferramenta lia essa tabela. O objetivo passou 18 minutos procurando
 * em fontes externas (varredura do disco, busca na web, TikTok com CAPTCHA, API de terceiros) e entregou 1 de 3 links.
 *
 * Regra (ADR-045, padrão do OpenClaw `sessions_search`, do Hermes `session_search` e do Letta `conversation_search`): o
 * `memory_search` procura também nas mensagens gravadas da conversa atual, por texto normalizado, sem modelo, e nunca
 * em outra conversa. Este teste usa o esquema real (`initializeSchema`) num banco em memória, o repositório real e a
 * ferramenta real; só a busca semântica da memória é trocada (ela chama o modelo de embedding).
 *
 * Execução: npx ts-node src/__tests__/regression/S505_BuscaNoHistoricoDaConversa.test.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import { initializeSchema } from '../../memory/memorySchema';
import { addMessage, searchMessages, termosDaBusca, ALCANCE_DA_BUSCA_NA_CONVERSA, type BuscaNaConversa } from '../../memory/conversationRepository';
import { MemorySearchTool } from '../../tools/memory_search';
import type { MemoryManager } from '../../memory/MemoryManager';
import { executarNoTurno } from '../../shared/turnCancellation';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';
import { descritorSuficienciaDoPedido } from '../../validation/tipos/suficienciaDoPedido';

let failures = 0;
function check(ok: boolean, label: string, detail = '') {
    if (ok) {
        console.log(`  OK   ${label}`);
    } else {
        failures++;
        console.error(`  FALHOU: ${label}${detail ? ' → ' + detail : ''}`);
    }
}

const CONVERSA = 'telegram:u505';
const OUTRA = 'telegram:outra-pessoa';
const LINKS = ['https://vt.tiktok.com/AAA111/', 'https://vt.tiktok.com/BBB222/', 'https://vt.tiktok.com/CCC333/'];
// A ausência do link de outra conversa é cobrada pelo id: comparar a URL como substring é o padrão que o CodeQL
// (js/incomplete-url-substring-sanitization) acusa, mesmo em teste. O id também pega o link cortado ou partido.
const ID_DE_OUTRA = 'ZZZ999';
const LINK_DE_OUTRA = 'https://vt.tiktok.com/' + ID_DE_OUTRA + '/';
const TEMAS = ['roteiro de viagem', 'impressão 3D', 'receita de pão'];

function bancoComConversa(): Database.Database {
    const db = new Database(':memory:');
    initializeSchema(db);
    db.prepare('INSERT INTO conversations (id, user_id) VALUES (?, ?)').run(CONVERSA, 'u505');
    db.prepare('INSERT INTO conversations (id, user_id) VALUES (?, ?)').run(OUTRA, 'outra-pessoa');
    // A noite anterior: cada link numa mensagem só, seguido do pedido de baixar.
    // A resposta cita o tema e o arquivo, como no teste real de 30/11/2026.
    LINKS.forEach((link, i) => {
        addMessage(db, CONVERSA, 'user', link);
        addMessage(db, CONVERSA, 'user', 'Baixa e me envia esse vídeo');
        addMessage(db, CONVERSA, 'assistant', `Pronto, baixei e enviei o vídeo do ${TEMAS[i]} (video_tiktok.mp4).`);
    });
    // Muita conversa depois: os links saem de qualquer janela recente.
    for (let i = 0; i < 80; i++) {
        addMessage(db, CONVERSA, i % 2 === 0 ? 'user' : 'assistant', `Assunto sem relação número ${i}, sobre a aula de sistemas operacionais.`);
    }
    addMessage(db, OUTRA, 'user', LINK_DE_OUTRA);
    return db;
}

/** Todas as mensagens devolvidas, em ordem, e o texto de cada trecho. */
function devolvidas(busca: BuscaNaConversa): string[] {
    return busca.trechos.flatMap(t => t.mensagens.map(m => m.mensagem.content));
}

/** A ferramenta real sobre o banco do teste; só a busca semântica (embedding) é trocada por "nada achado". */
function ferramenta(db: Database.Database): MemorySearchTool {
    const memoria = {
        semanticSearch: async () => [],
        searchNodes: () => [],
        searchMessages: (conv: string, q: string, limit?: number) => searchMessages(db, conv, q, limit),
    } as unknown as MemoryManager;
    return new MemorySearchTool(memoria);
}

async function main() {
    console.log('S505 — Busca no histórico da conversa\n');

    // ── 1. Repositório: o caso real ────────────────────────────────────────────────
    {
        const db = bancoComConversa();
        const busca = searchMessages(db, CONVERSA, 'links dos vídeos do TikTok');
        const textos = devolvidas(busca);
        for (const link of LINKS) {
            check(textos.includes(link), `acha o link antigo ${link}, gravado fora do histórico recente`, JSON.stringify(textos));
        }
        check(!textos.some(t => t.includes(ID_DE_OUTRA)), 'nunca devolve mensagem de outra conversa', JSON.stringify(textos));
        const ids = busca.trechos.flatMap(t => t.mensagens.map(m => m.mensagem.id ?? 0));
        check(ids.every((id, k) => k === 0 || id > ids[k - 1]), 'tudo sai em ordem cronológica, sem repetir mensagem', JSON.stringify(ids));
        db.close();
    }

    // ── 1b. Teste real de 30/11/2026: cada link junto da SUA resposta ───────────────
    // Com só uma mensagem de cada lado, a resposta "baixei o vídeo do roteiro" do link 1 aparecia colada no link 2, e
    // o modelo trocou os vídeos; o limite de 8 ainda deixou o link 1 de fora. Mesma busca que o modelo fez no teste.
    {
        const db = bancoComConversa();
        const busca = searchMessages(db, CONVERSA, 'tiktok.com download vídeo');
        const textos = devolvidas(busca);
        LINKS.forEach((link, k) => {
            const posLink = textos.indexOf(link);
            const posResposta = textos.findIndex(x => x.includes(TEMAS[k]));
            const entre = textos.slice(posLink + 1, posResposta);
            check(posLink >= 0 && posResposta > posLink && !entre.some(x => LINKS.includes(x)),
                `o link ${k + 1} aparece antes da própria resposta ("${TEMAS[k]}"), sem outro link no meio`, JSON.stringify(textos));
        });
        const marcadas = busca.trechos.flatMap(t => t.mensagens.filter(m => m.casou).map(m => m.mensagem.content));
        check(LINKS.every(l => marcadas.includes(l)), 'as mensagens com link são marcadas como achado', JSON.stringify(marcadas));
        db.close();
    }

    // ── 1c. Mais achados que o limite: o corte é declarado ──────────────────────────
    {
        const db = bancoComConversa();
        for (let i = 0; i < 20; i++) addMessage(db, CONVERSA, 'assistant', `Outro comentário sobre vídeo número ${i}.`);
        const busca = searchMessages(db, CONVERSA, 'vídeo');
        check(busca.totalDeAchados > busca.achadosMostrados && busca.achadosMostrados === 12,
            'com mais de 12 achados, mostra 12 e conta o total', JSON.stringify({ total: busca.totalDeAchados, mostrados: busca.achadosMostrados }));
        const tool = ferramenta(db);
        tool.setContext('c', 'telegram', 'u505');
        const r = await tool.execute({ query: 'vídeo' });
        check(new RegExp(`${busca.totalDeAchados} mensagens casam com a busca; mostrando as 12`).test(r.output),
            'a ferramenta declara o corte e pede para refinar', r.output.slice(0, 400));
        db.close();
    }

    // ── 2. Forma do texto: acento, maiúscula e plural ───────────────────────────────
    {
        check(JSON.stringify(termosDaBusca('Os VÍDEOS de ontem')) === JSON.stringify(['videos', 'ontem']),
            'termos normalizados: minúsculas, sem acento, sem palavras vazias', JSON.stringify(termosDaBusca('Os VÍDEOS de ontem')));
        const db = bancoComConversa();
        const plural = searchMessages(db, CONVERSA, 'vídeos');
        check(plural.trechos.some(t => t.mensagens.some(m => m.casou && m.mensagem.content === 'Baixa e me envia esse vídeo')),
            '"vídeos" casa com "vídeo" (plural e acento)');
        check(searchMessages(db, CONVERSA, 'de o a').trechos.length === 0, 'busca só com palavras vazias não devolve nada');
        check(searchMessages(db, '', 'tiktok').trechos.length === 0, 'sem conversa não busca em nenhuma');
        db.close();
    }

    // ── 3. Alcance: as últimas 1.000 mensagens (D3) ────────────────────────────────
    {
        const db = new Database(':memory:');
        initializeSchema(db);
        db.prepare('INSERT INTO conversations (id, user_id) VALUES (?, ?)').run(CONVERSA, 'u505');
        addMessage(db, CONVERSA, 'user', 'marcadorantigo');
        const inserir = db.transaction(() => {
            for (let i = 0; i < ALCANCE_DA_BUSCA_NA_CONVERSA; i++) addMessage(db, CONVERSA, 'user', `mensagem ${i}`);
        });
        inserir();
        addMessage(db, CONVERSA, 'user', 'marcadorrecente');
        check(searchMessages(db, CONVERSA, 'marcadorantigo').totalDeAchados === 0, 'mensagem além das 1.000 últimas fica fora');
        check(searchMessages(db, CONVERSA, 'marcadorrecente').totalDeAchados === 1, 'mensagem dentro das 1.000 últimas é achada');
        db.close();
    }

    // ── 4. A ferramenta inteira ─────────────────────────────────────────────────────
    {
        const db = bancoComConversa();
        const tool = ferramenta(db);

        const semConversa = await tool.execute({ query: 'links tiktok' });
        check(/Na conversa: esta chamada não sabe qual é a conversa atual/.test(semConversa.output),
            'sem contexto, diz que não sabe a conversa (não busca em todas)', semConversa.output);
        check(!semConversa.output.includes(ID_DE_OUTRA), 'sem contexto, nada de outra conversa', semConversa.output);

        tool.setContext('qualquer-chat', 'telegram', 'u505');
        const r = await tool.execute({ query: 'links dos vídeos do TikTok' });
        check(r.success === true, 'sucesso', JSON.stringify(r));
        check(/^Na memória: nada encontrado/.test(r.output), 'a seção da memória continua lá', r.output);
        check(/Na conversa \(mensagens gravadas desta conversa, inclusive as que já saíram do contexto;[^)]*ordem em que aconteceu[^)]*→ marca as que casam[^)]*datas em UTC\)/.test(r.output),
            'a seção da conversa diz de onde vem, a ordem, a marca dos achados e que as datas são UTC', r.output);
        check(/\n→ \[[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2} UTC\] Usuário: https:\/\/vt\.tiktok\.com\/AAA111\//.test(r.output),
            'cada achado sai marcado com →, data e autor', r.output);
        // Comparação por palavra inteira, não por substring (CodeQL js/incomplete-url-substring-sanitization).
        const palavras = r.output.split(/\s+/);
        for (const link of LINKS) check(palavras.includes(link), `o resultado leva ${link} inteiro`, r.output);
        check(!r.output.includes(ID_DE_OUTRA), 'o resultado não leva o link de outra conversa', r.output);
        check(!/Nada encontrado nos dois lugares/.test(r.output), 'com achado na conversa, não manda parar de buscar', r.output);

        const nada = await tool.execute({ query: 'xilofone' });
        check(/Nada encontrado nos dois lugares/.test(nada.output), 'sem achado em nenhum lugar, diz isso', nada.output);

        // Conversas simultâneas: o contexto do turno (AsyncLocalStorage) vence o último setContext, que pode ser de outra.
        tool.setContext('outro-chat', 'telegram', 'outra-pessoa');
        const doTurno = await executarNoTurno(new AbortController().signal, () => tool.execute({ query: 'links tiktok' }), CONVERSA);
        const palavrasDoTurno = doTurno.output.split(/\s+/);
        check(palavrasDoTurno.includes(LINKS[0]) && !doTurno.output.includes(ID_DE_OUTRA),
            'dentro de um turno, busca na conversa do turno, não na do último setContext', doTurno.output);

        tool.setContext('qualquer-chat', 'telegram', undefined);
        const semUsuario = await tool.execute({ query: 'tiktok' });
        check(/não sabe qual é a conversa atual/.test(semUsuario.output), 'contexto sem usuário apaga a conversa anterior', semUsuario.output);

        check(/mensagens\s+desta conversa/.test(tool.description) && /ANTES de procurar fora/.test(tool.description),
            'a descrição diz que busca na conversa e que é para usar antes de procurar fora', tool.description);
        db.close();
    }

    // ── 5. Todo ponto que dá contexto às ferramentas passa o usuário ───────────────
    {
        const raiz = path.join(__dirname, '..', '..', 'loop');
        for (const arquivo of ['AgentLoop.ts', 'GoalExecutionLoop.ts']) {
            const src = fs.readFileSync(path.join(raiz, arquivo), 'utf-8');
            const chamadas = src.match(/\.setContext\(([^;]*?)\);/gs) ?? [];
            check(chamadas.length > 0, `${arquivo}: há chamadas de setContext`, String(chamadas.length));
            const semUsuario = chamadas.filter(c => !/channelContext\.userId/.test(c));
            check(semUsuario.length === 0, `${arquivo}: toda chamada de setContext passa channelContext.userId`, semUsuario.join(' | '));
        }
    }

    // ── 6. D4: o juiz de suficiência recebe a conversa anterior ───────────────────
    // Teste real de 30/11/2026: "Pode passar os links dos vídeos do TikTok que eu te mandei ontem à noite?" virou pergunta,
    // porque o juiz só via a conversa recente. O verificarSuficiencia REAL roda dentro de um turno; só o motor de
    // validação é trocado por um que guarda as entradas (o construtor do GoalOrchestrator é pesado, como em S500).
    {
        const db = bancoComConversa();
        const entradas: Array<Record<string, string>> = [];
        const orq = Object.create(GoalOrchestrator.prototype) as Record<string, unknown>;
        orq.memory = {
            getPreferences: () => [],
            memoriaProximaDoPedido: () => [],
            searchMessages: (conv: string, q: string, limit?: number) => searchMessages(db, conv, q, limit),
        };
        orq.motorDeValidacao = {
            validar: async (_tipo: string, e: Record<string, string>) => {
                entradas.push(e);
                return { adaptado: { acao: 'seguir', faltando: [], resolvidos: [] } };
            },
        };
        orq.resumoDasSkills = () => '';
        const verificar = (GoalOrchestrator.prototype as unknown as {
            verificarSuficiencia(p: string, r: unknown, c: string): Promise<unknown>;
        }).verificarSuficiencia.bind(orq);
        const PEDIDO = 'Pode passar os links dos vídeos do TikTok que eu te mandei ontem à noite?';

        await executarNoTurno(new AbortController().signal, () => verificar(PEDIDO, [], 'u505'), CONVERSA);
        const anterior = entradas[0]?.conversa_anterior ?? '';
        const palavras = anterior.split(/\s+/);
        check(LINKS.every(l => palavras.includes(l)), 'dentro de um turno, o juiz recebe os links antigos da conversa', anterior.slice(0, 300));
        check(!anterior.includes(ID_DE_OUTRA), 'e nada de outra conversa', anterior.slice(0, 300));

        await verificar(PEDIDO, [], 'u505');
        check((entradas[1]?.conversa_anterior ?? 'x') === '', 'fora de um turno, a entrada fica vazia (não busca em nenhuma conversa)', String(entradas[1]?.conversa_anterior));

        const nomes = descritorSuficienciaDoPedido.entradas.map(e => `${e.nome}:${e.papel}`);
        check(nomes.includes('conversa_anterior:fonte_de_verdade'), 'o descritor declara a conversa anterior como fonte de verdade', nomes.join(', '));
        check(descritorSuficienciaDoPedido.checklist.some(c => /mensagens mais antigas desta conversa/.test(c) && /confere="sim"/.test(c)),
            'o checklist aceita a conversa anterior como origem do dado');
        db.close();
    }

    console.log(failures === 0 ? '\n✅ S505 passou' : `\n❌ S505: ${failures} falha(s)`);
    process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
    console.error('S505 erro inesperado:', err);
    process.exitCode = 1;
});
