/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S577 (26/12/2026)
 * O `/cancelar` interrompe a ação aprovada pelo botão, como já fazia com a aprovada por texto (ADR-005 §11).
 *
 * ORIGEM: o callback do botão rodava fora do turno, sem sinal de cancelamento. O comando aprovado ia até o fim depois do
 * `/cancelar` (teste real de 26/12/2026: um comando de 90 s terminou inteiro). O que vinha depois dele também não ouvia.
 *
 * O que é real aqui: `exec_command` e o processo dele, GoalStore, WorkflowEngine, GoalOrchestrator (cancelamento, registro e a
 * recusa escrita), AgentLoop.resumeFromWorkflow e o callback do botão. São falsos: o canal, o modelo, o `ssh` e a retomada do
 * objetivo depois da ação.
 *
 * REGRESSÃO SE: o processo sobreviver ao cancelamento; o cancelamento de uma pessoa parar a ação de outra; a resposta não disser o
 * que rodou; uma mensagem que chega durante a ação sumir como complemento; ou o painel mostrar como parada a ação que está
 * rodando, sem o botão "Parar".
 *
 * Execução: npx ts-node src/__tests__/regression/S577_CancelarParaAcaoDoBotao.test.ts
 */
import express from 'express';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { AgentController } from '../../core/AgentController';
import { ToolRegistry } from '../../core/ToolRegistry';
import { createChatRouter } from '../../dashboard/routes/chat';
import { AgentLoop } from '../../loop/AgentLoop';
import { GOAL_LIMITS } from '../../loop/GoalLimits';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';
import { GoalStore } from '../../loop/GoalStore';
import { WorkflowEngine } from '../../loop/WorkflowEngine';
import { MENSAGEM_ACAO_APROVADA_RODANDO, MENSAGEM_TAREFA_CANCELADA } from '../../loop/WorkflowTypes';
import { MemoryManager } from '../../memory/MemoryManager';
import { conversaDoTurno, sinalDoTurno } from '../../shared/turnCancellation';
import { ExecCommandTool } from '../../tools/exec_command';
import { SshExecTool } from '../../tools/ssh_exec';
import { makeGoal } from './_fixtures/goalLoopHarness';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const cp = require('child_process');

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const USUARIO = 'ana577';
const CHAVE = `telegram:${USUARIO}`;
const FALSA = 'falsa577';
const PASTA = fs.mkdtempSync(path.join(os.tmpdir(), 's577-'));
const DURACAO_MS = 9000;
const espera = (ms: number) => new Promise<void>(f => setTimeout(f, ms));
const ate = async (condicao: () => boolean, ms = 20_000): Promise<boolean> => {
    for (const fim = Date.now() + ms; Date.now() < fim; await espera(50)) if (condicao()) return true;
    return condicao();
};

let numero = 0;
/** Um script de verdade: marca o começo, e só marca o fim se ninguém o interromper. */
function comandoLongo(duracao = DURACAO_MS): { command: string; comecou: () => boolean; terminou: () => boolean } {
    const base = path.join(PASTA, `longo${++numero}`).replace(/\\/g, '/');
    fs.writeFileSync(`${base}.js`, `const fs=require('fs');fs.writeFileSync('${base}.inicio','1');setTimeout(()=>fs.writeFileSync('${base}.fim','1'),${duracao});`);
    return { command: `node "${base}.js"`, comecou: () => fs.existsSync(`${base}.inicio`), terminou: () => fs.existsSync(`${base}.fim`) };
}

type Modelo = () => Promise<unknown>;
function montar(command: string, opcoes: { semObjetivo?: boolean; modelo?: Modelo; retomar?: (g: unknown) => Promise<unknown> } = {}) {
    const db = new Database(':memory:');
    const goalStore = new GoalStore(db);
    const engine = new WorkflowEngine(db);
    const agentLoop = new AgentLoop(
        { getProvider: () => ({ name: 'falso' }), getDefaultProvider: () => 'ollama', chatWithFallback: async () => ({ status: 'success', content: 'x', attempts: [] }) } as any,
        new MemoryManager(':memory:') as any,
        { recordPattern: () => {}, getPatterns: () => [] } as any,
        { getSkillContextForQuery: async () => '', getAllSkills: () => [], loadAll: () => [], getSkillParaCarregar: () => undefined } as any,
        { store: () => {} } as any, { store: () => {}, getStats: () => ({}), getToolStats: () => [], recordFromLoop: () => {} } as any,
    ) as any;
    agentLoop.setWorkflowEngine(engine);
    const uso = { modelo: 0, retomadas: 0 };
    agentLoop.callLLMWithFallback = async () => { uso.modelo++; return opcoes.modelo ? opcoes.modelo() : { content: 'resposta do modelo', status: 'success' }; };

    const orq = Object.assign(Object.create(GoalOrchestrator.prototype), {
        goalStore, agentLoop, turnosAtivos: new Map(), aprovacoesEmAndamento: new Map(), complementosAntesDoGoal: new Map(), pendingClarifications: new Map(),
        executionLoop: {
            setWorkflowEngine: () => {}, estaExecutando: () => false,
            resumeGoal: async (g: unknown) => { uso.retomadas++; return opcoes.retomar ? opcoes.retomar(g) : { success: true, totalCycles: 1, finalOutput: 'objetivo retomado' }; },
        },
        memory: { getPreferences: () => [] }, recentCompletedGoals: new Map(),
        extractor: { classify: async (m: string) => { throw new Error(`classificada: ${m}`); } },
    });
    orq.setWorkflowEngine(engine);
    const txn = engine.createTransaction(USUARIO, command === 'x' ? FALSA : 'exec_command', { command }, { workflow: 'w', step: 's', userGoal: 'g' } as any);
    const goal = opcoes.semObjetivo ? undefined : makeGoal(goalStore, [], { sessionKey: CHAVE, conversationId: USUARIO, expiresAt: Date.now() + GOAL_LIMITS.MAX_GOAL_TTL_MS });
    if (goal) goalStore.update(goal.id, { status: 'blocked', pendingTxnId: txn.id, requiresAuth: true });

    const respostas: string[] = [];
    const callback = (AgentController.prototype as any).createWorkflowCallback.call({
        sessionManager: { withMutex: (_s: string, fn: () => Promise<unknown>) => fn(), recordAssistantMessage: async () => {} },
        workflowEngine: engine, agentLoop, goalOrchestrator: Object.assign(orq, { getGoalStore: () => goalStore }),
    }, { send: async (r: { text: string }) => { respostas.push(r.text); } }, 'telegram');
    const clicar = async (decisao = 'approved'): Promise<string> => { await callback(USUARIO, txn.id, decisao, {}); return respostas[respostas.length - 1]; };
    const escrever = async (t: string): Promise<string> => {
        const r = await orq.process(USUARIO, t, USUARIO, { channel: 'telegram', chatId: USUARIO, userId: USUARIO }, []).catch((e: Error) => e.message);
        return typeof r === 'string' ? r : r.text;
    };
    return { goalStore, orq, engine, goal: goal!, clicar, escrever, uso, cancelar: (quem = USUARIO) => orq.cancelarTurno('telegram', quem) };
}

async function processoReal(): Promise<void> {
    for (const [nome, semObjetivo, como] of [
        ['/cancelar, ação de um objetivo', false, 'comando'], ['/cancelar, ação fora de um objetivo', true, 'comando'], ['"cancela" escrito', false, 'texto'],
    ] as Array<[string, boolean, string]>) {
        console.log(`\n=== S577-1 — processo real: ${nome} ===`);
        const longo = comandoLongo();
        const c = montar(longo.command, { semObjetivo });
        const clique = c.clicar();
        assert(await ate(longo.comecou), 'o comando aprovado pelo botão começou');
        const deOutra = c.cancelar('bruno577');
        assert(deOutra.mensagem === '⏹ Nada em andamento para cancelar.', 'o cancelamento de outra pessoa não acha nada', deOutra.mensagem);
        await espera(300);
        const t0 = Date.now();
        const naHora = como === 'texto' ? await c.escrever('cancela') : c.cancelar().mensagem;
        assert(naHora === (semObjetivo ? MENSAGEM_ACAO_APROVADA_RODANDO : MENSAGEM_TAREFA_CANCELADA), 'a resposta diz que a ação recebeu a ordem de parar', naHora);
        const depois = await clique;
        const levou = Date.now() - t0;
        assert(levou < DURACAO_MS - 2000, 'a ação para antes de acabar', levou);
        // Com `~` no caminho (a pasta temporária do Windows pode ter), a linha sai entre crases.
        assert(depois.startsWith('⏹ A ação aprovada parou,') && depois.includes('(interrompido antes do fim)') && /• `?Comando: node /.test(depois), 'a mensagem final diz o que rodou e que foi interrompido', depois);
        await espera(Math.max(0, DURACAO_MS + 1500 - levou));
        assert(!longo.terminou(), 'o processo morreu: a parte final dele nunca rodou');
        assert(c.uso.modelo === 0 && c.uso.retomadas === 0, 'nenhum modelo é chamado e o objetivo não continua', c.uso);
        if (!semObjetivo) assert(c.goalStore.getById(c.goal.id)!.status === 'abandoned', 'o objetivo foi encerrado');
        assert(c.orq.aprovacoesEmAndamento.size === 0 && c.cancelar().mensagem === '⏹ Nada em andamento para cancelar.', 'nada fica registrado depois');
    }

    console.log('\n=== S577-2 — sem cancelamento, nada muda ===');
    const curto = comandoLongo(200);
    let c = montar(curto.command);
    assert(await c.clicar() === 'objetivo retomado' && curto.terminou() && c.uso.retomadas === 1, 'a ação termina e o objetivo continua');
    const curto2 = comandoLongo(200);
    c = montar(curto2.command, { semObjetivo: true });
    assert(await c.clicar() === 'resposta do modelo' && curto2.terminou(), 'fora de um objetivo, o modelo escreve a resposta');
}

/** A ferramenta sem processo (`command` = 'x'), para controlar o instante de cada coisa. */
let executarFalsa: () => Promise<Record<string, unknown>> = async () => TERMINOU;
async function comFerramentaFalsa(executar: typeof executarFalsa, fn: () => Promise<void>): Promise<void> {
    executarFalsa = executar;
    await fn();
}
const TERMINOU = { success: true, output: 'ok', execucao: 'Comando: troca --lista 12' };

async function instantes(): Promise<void> {
    console.log('\n=== S577-3 — o cancelamento chega em outros momentos ===');
    let c: ReturnType<typeof montar>;
    let doCancelar = '';
    let conversa: string | undefined;
    await comFerramentaFalsa(async () => { conversa = conversaDoTurno(); doCancelar = c.cancelar().mensagem; return TERMINOU; }, async () => {
        for (const semObjetivo of [false, true]) {
            c = montar('x', { semObjetivo });
            const final = await c.clicar();
            assert(final.startsWith('⏹ A ação aprovada terminou antes de parar') && final.includes('• Comando: troca --lista 12'), 'a ação acabou junto com o cancelamento: a resposta diz que terminou', { final, doCancelar });
            assert(c.uso.modelo === 0 && c.uso.retomadas === 0 && conversa === CHAVE, 'nada continua, e a conversa do turno é a da pessoa', { uso: c.uso, conversa });
        }
    });

    await comFerramentaFalsa(async () => TERMINOU, async () => {
        for (const falha of [false, true]) {
            c = montar('x', { semObjetivo: true, modelo: async () => {
                doCancelar = c.cancelar().mensagem;
                assert(c.cancelar().mensagem === '⏹ Nada em andamento para cancelar.', 'cancelar de novo: já foi cancelado');
                if (falha) throw new Error('abortada');
                return { content: 'texto que sobrou', status: 'success' };
            } });
            const final = await c.clicar();
            assert(doCancelar === '⏹ Operação cancelada.' && final.startsWith('⏹ A ação aprovada terminou antes de parar') && !final.includes('texto que sobrou'), `durante a resposta do modelo (${falha ? 'chamada abortada' : 'resposta que chegou'}): cancela`, { doCancelar, final });
            c = montar('x', { semObjetivo: true, modelo: async () => { c.cancelar(); throw new Error('abortada'); } });
            assert(await c.clicar('rejected') === '❌ Ação cancelada.', 'ação recusada e cancelada: só o fato da recusa');
        }
        let ouviu = false;
        c = montar('x', { retomar: async () => { doCancelar = c.cancelar().mensagem; ouviu = sinalDoTurno()?.aborted === true; return { success: false, totalCycles: 1, finalOutput: 'fim do laço' }; } });
        assert(await c.clicar() === 'fim do laço' && ouviu, 'o objetivo retomado pelo botão também ouve o cancelamento', { ouviu, doCancelar });
    });

    console.log('\n=== S577-4 — o registro da aprovação ===');
    await comFerramentaFalsa(async () => {
        assert(c.orq.guardarComplementoDoTurnoEmAndamento('telegram', USUARIO, 'usa a lista de rock') === false, 'mensagem durante a ação não é guardada como complemento');
        return TERMINOU;
    }, async () => { c = montar('x'); await c.clicar(); });
    c = montar('x');
    const sinais: AbortSignal[] = [];
    let soltar: () => void = () => {};
    const preso = new Promise<void>(f => { soltar = f; });
    const duas = [1, 2].map(() => c.orq.executarAprovacao(CHAVE, async () => { sinais.push(sinalDoTurno()!); await preso; }));
    c.cancelar();
    assert(sinais.length === 2 && sinais.every(s => s.aborted), 'duas aprovações da mesma pessoa: as duas ouvem');
    soltar();
    await Promise.all(duas);
    await c.orq.executarAprovacao(CHAVE, async () => { throw new Error('quebrou'); }).catch(() => {});
    assert(c.orq.aprovacoesEmAndamento.size === 0, 'sai do registro também quando dá erro');
}

async function remoto(): Promise<void> {
    console.log('\n=== S577-5 — comando em outra máquina ===');
    const longo = comandoLongo();
    const original = cp.execFile;
    // O programa `ssh` trocado por um processo local de verdade, com as mesmas opções.
    cp.execFile = (_f: string, _a: string[], o: unknown, cb: unknown) => original(process.execPath, [longo.command.slice(6, -1)], o, cb);
    try {
        const c = montar('x', { semObjetivo: true });
        const t0 = Date.now();
        const rodando = c.orq.executarAprovacao(CHAVE, () => new SshExecTool().execute({ host: 'teste@maquina', command: 'systemctl restart musica' })) as Promise<{ success: boolean; output: string; execucao?: string }>;
        assert(await ate(longo.comecou), 'o comando remoto começou');
        c.cancelar();
        const r = await rodando;
        assert(Date.now() - t0 < DURACAO_MS - 2000 && !r.success, 'o ssh daqui é encerrado na hora', r);
        assert(/o usuário cancelou o pedido/.test(r.output) && /pode continuar rodando no servidor/.test(r.output) && !/passou do limite/.test(r.output), 'o motivo é o cancelamento, e o que não se sabe é dito', r.output);
        assert(r.execucao === 'Comando em teste@maquina: systemctl restart musica (interrompido antes do fim)', 'e entra no recibo', r.execucao);
    } finally { cp.execFile = original; }
}

interface Ativo { conversationId: string; elapsedMs: number; kind: string; status?: string }
/** `GET /api/chat/active` de verdade, sobre o orquestrador e o motor de aprovação do cenário. */
async function consultarPainel(c: ReturnType<typeof montar>): Promise<{ active: Ativo[]; pendingAuth: unknown[]; trabalho?: { estado: string; revisao: number } }> {
    const app = express();
    app.use('/api/chat', createChatRouter({ controller: {
        agentLoop: { getActiveTurns: () => [] }, goalOrchestrator: c.orq, getWorkflowEngine: () => c.engine, getWebAdapter: () => ({ hasPendingAsyncTurn: () => false }),
    } } as never));
    const server: http.Server = await new Promise(f => { const s = app.listen(0, '127.0.0.1', () => f(s)); });
    try {
        const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat/active?sessionId=${USUARIO}`, { headers: { Connection: 'close' } });
        return await r.json() as Awaited<ReturnType<typeof consultarPainel>>;
    } finally {
        server.closeAllConnections();
        await new Promise<void>(f => server.close(() => f()));
    }
}

type Rede = (url: string, corpo: string) => Promise<unknown>;
/** As funções reais do index.html que acompanham o trabalho de uma conversa, com a rede, o DOM e o relógio da consulta falsos. */
function abrirPainel(rede: Rede) {
    const html = fs.readFileSync(path.join(__dirname, '../../dashboard/public/index.html'), 'utf-8').replace(/\r\n/g, '\n');
    const funcao = (nome: string): string => {
        // `loadConversation` tem duas declarações no arquivo: vale a última, como no navegador.
        const inicio = Math.max(html.lastIndexOf(`\n    function ${nome}(`), html.lastIndexOf(`\n    async function ${nome}(`));
        if (inicio < 0) throw new Error(`função ${nome} não encontrada no index.html`);
        const linha = html.indexOf('\n', inicio + 1);
        return /\}\s*$/.test(html.slice(inicio, linha)) ? html.slice(inicio, linha) : html.slice(inicio, html.indexOf('\n    }\n', inicio) + 6);
    };
    const reais = ['getConv', 'newConversation', 'loadConversation', 'deleteConversation', 'addMsg', 'naTela', 'liberarTela', 'sairDaConversa', 'stopTurnPolling', 'setPendingTurn',
        'getPendingTurn', 'clearPendingTurn', 'fetchAndRenderOutbox', 'nextPollHealth', 'startTurnPolling', 'decideAuth', 'restoreActiveTurn', 'syncServerState', 'cancelMessage'].map(funcao).join('\n');
    return new Function('rede', `
        const conversa = id => ({ id, title: id, messages: [] });
        let conversations = [conversa('a'), conversa('b')], currentConvId = 'a', currentChatSessionId = null, turnPollingTimer = null;
        const tela = { parar: false, status: '', cartoes: 1, sincronizou: 0, falou: 0 };
        const sendBtn = {}, SKEY = '', SKEY_VERSION = '', localStorage = { setItem() {} }, POLL_FAILURES_BEFORE_WARNING = 3, decisoesEmAndamento = new Set();
        const t = c => c, mapServerAttachments = a => a, save = () => {}, renderChat = save, renderSidebar = save, renderProgress = save;
        const showStatus = (_tipo, texto) => { tela.status = texto; }, hideStatus = () => { tela.status = ''; };
        const setSendBtnBusy = b => { tela.parar = b; }, renderPendingAuth = p => { tela.cartoes = p.length; };
        const formatSemanticStatus = () => ({ type: 'x', text: 'trabalhando' }), speakText = () => { tela.falou++; };
        const syncFromServer = async () => { tela.sincronizou++; };
        class FormData { constructor() { this.v = {}; } append(k, v) { this.v[k] = v; } }
        const newclawFetch = async (u, o) => {
            const r = await rede(u, o ? (typeof o.body === 'string' ? o.body : JSON.stringify(o.body.v)) : '');
            return { status: r === undefined ? 404 : 200, json: async () => r };
        };
        ${reais}
        return {
            tela, decideAuth, loadConversation, newConversation, deleteConversation, startTurnPolling, setPendingTurn, fetchAndRenderOutbox, cancelMessage,
            aberta: () => currentConvId, alvo: () => currentChatSessionId, textos: id => getConv(id).messages.map(m => m.content), fechar: stopTurnPolling,
        };`)(rede) as {
        tela: { parar: boolean; status: string; cartoes: number; sincronizou: number; falou: number };
        decideAuth: (t: string, d: string) => Promise<void>; loadConversation: (id: string) => void; newConversation: () => void; deleteConversation: (id: string) => void;
        startTurnPolling: (t: string, s: string) => void; setPendingTurn: (t: string, s: string) => void; cancelMessage: () => Promise<void>;
        fetchAndRenderOutbox: (t: string, s: string, n?: number, ms?: number) => Promise<boolean>;
        aberta: () => string; alvo: () => string | null; textos: (id: string) => string[]; fechar: () => void;
    };
}

/** Um servidor falso: a decisão só responde quando o teste manda; `ativos` = conversas trabalhando. */
function servidor() {
    const pedidos: string[] = [];
    const estado = { ativos: [] as string[], caixa: {} as Record<string, unknown>, pendentes: 0 };
    let responder: (v: unknown) => void = () => {}, cair: () => void = () => {};
    const decisao = new Promise<unknown>((ok, erro) => { responder = ok; cair = () => erro(new Error('rede')); });
    const rede: Rede = async (url, corpo) => {
        pedidos.push(`${url} ${corpo}`);
        if (url.includes('auth-decision')) return decisao;
        if (url.includes('/outbox')) return estado.caixa[url.split('turnId=')[1]];
        return { active: estado.ativos.map(conversationId => ({ conversationId, kind: 'goal', status: 'executing', elapsedMs: 1 })), pendingAuth: Array(estado.pendentes).fill({}), pending: false };
    };
    return { estado, pedidos, rede, responder, cair };
}
const PRONTO = { success: true, response: 'pronto' };

async function telaDoPainel(): Promise<void> {
    console.log('\n=== S577-7 — a tela do painel enquanto a ação aprovada roda ===');
    let s = servidor(), p = abrirPainel(s.rede);
    let fim = p.decideAuth('txn_1', 'approved');
    assert(p.tela.parar && p.alvo() === 'a' && p.tela.status === 'status_goal_executing' && p.tela.cartoes === 0, 'na hora: botão "Parar", trabalho em andamento e sem o cartão', p.tela);
    await p.cancelMessage();
    assert(s.pedidos.some(x => x.includes('"message":"/cancelar"') && x.includes('"sessionId":"a"')), '"Parar" manda o /cancelar desta conversa', s.pedidos);
    s.responder(PRONTO); await fim;
    assert(!p.tela.parar && p.tela.status === '' && p.alvo() === null && p.textos('a').join() === 'pronto', 'no fim: o botão volta e a resposta aparece', { tela: p.tela, a: p.textos('a') });

    s = servidor(); p = abrirPainel(s.rede);
    fim = p.decideAuth('txn_1', 'approved');
    s.responder({ success: false, error: 'pedido vencido' }); await fim;
    assert(!p.tela.parar && p.textos('a').join() === '⚠️ pedido vencido', 'decisão que o servidor não aceita: o motivo aparece e o botão volta', p.textos('a'));

    s = servidor(); p = abrirPainel(s.rede);
    fim = p.decideAuth('txn_1', 'approved');
    s.estado.ativos = ['a']; s.cair(); await fim; await espera(30);
    assert(p.tela.parar && p.tela.status === 'trabalhando' && p.alvo() === 'a', 'a conexão cai e a ação segue: a tela volta a acompanhá-la', p.tela);
    p.fechar();
    s = servidor(); p = abrirPainel(s.rede);
    fim = p.decideAuth('txn_1', 'approved');
    s.cair(); await fim; await espera(30);
    assert(!p.tela.parar && p.tela.status === 'auth_decide_failed', 'a conexão cai e nada roda: avisa e libera o botão', p.tela);

    console.log('\n=== S577-8 — clique antes de a resposta do turno chegar ===');
    s = servidor(); p = abrirPainel(s.rede);
    const caixa = p.fetchAndRenderOutbox('turno-1', 'a', 5, 20);
    fim = p.decideAuth('txn_1', 'approved');
    s.estado.caixa['turno-1'] = { success: true, response: 'peço sua autorização' };
    await caixa;
    assert(p.tela.parar && p.tela.status !== '' && p.alvo() === 'a' && p.textos('a').length === 1, 'a chegada dela não tira o "Parar" da ação que roda', p.tela);
    s.responder(PRONTO); await fim;
    assert(!p.tela.parar && p.textos('a').length === 2, 'e o fim da ação libera a tela');

    console.log('\n=== S577-9 — outra conversa aberta durante o trabalho ===');
    for (const [como, abrir] of [['conversa existente', () => p.loadConversation('b')], ['conversa nova', () => p.newConversation()], ['conversa apagada', () => p.deleteConversation('a')]] as Array<[string, () => void]>) {
        for (const cai of [false, true]) {
            s = servidor(); p = abrirPainel(s.rede);
            s.estado.ativos = ['a'];
            fim = p.decideAuth('txn_1', 'approved');
            abrir(); await espera(30);
            const nova = p.aberta();
            const livre = !p.tela.parar && p.tela.status === '' && p.alvo() === null;
            if (cai) s.cair(); else s.responder(PRONTO);
            await fim; await espera(30);
            assert(livre && !p.tela.parar && p.tela.status === '' && p.textos(nova).length === 0, `${como}${cai ? ', e a conexão cai' : ''}: fica livre e não recebe nada da outra`, { livre, tela: p.tela, nova: p.textos(nova) });
            if (!cai && como !== 'conversa apagada') assert(p.textos('a').join() === 'pronto', 'a resposta fica na conversa que aprovou', p.textos('a'));
            p.fechar();
        }
    }
    s = servidor(); p = abrirPainel(s.rede);
    s.estado.ativos = ['a'];
    fim = p.decideAuth('txn_1', 'approved');
    p.loadConversation('b'); await espera(20); p.loadConversation('a'); await espera(30);
    assert(p.tela.parar && p.alvo() === 'a', 'voltar à conversa mostra de novo o trabalho e o "Parar"', p.tela);
    s.responder(PRONTO); await fim;
    assert(!p.tela.parar && p.textos('a').join() === 'pronto', 'e o fim chega uma vez só', p.textos('a'));
    p.fechar();

    s = servidor(); p = abrirPainel(s.rede);
    s.estado.ativos = ['a', 'b'];
    fim = p.decideAuth('txn_1', 'approved');
    p.loadConversation('b'); await espera(30);
    s.responder(PRONTO); await fim;
    assert(p.tela.parar && p.alvo() === 'b' && p.tela.status === 'trabalhando', 'a outra conversa também trabalha: o fim da primeira não mexe na tela dela', p.tela);
    p.fechar();

    s = servidor(); p = abrirPainel(s.rede);
    s.estado.ativos = ['de-outro-canal']; s.estado.caixa['turno-2'] = { success: true, response: 'resposta de a' };
    p.setPendingTurn('turno-2', 'a'); p.startTurnPolling('turno-2', 'a'); await espera(30);
    assert(p.textos('a').join() === 'resposta de a' && !p.tela.parar, 'o trabalho de outra conversa não segura a resposta desta', { a: p.textos('a'), tela: p.tela });
    p.fechar();

    s = servidor(); p = abrirPainel(s.rede);
    s.estado.pendentes = 1;
    p.startTurnPolling('turno-3', 'a'); p.newConversation(); await espera(30);
    assert(p.tela.cartoes === 0 && p.tela.status === '' && p.textos(p.aberta()).length === 0, 'consulta que volta depois da troca não desenha nada na outra conversa', p.tela);
    s = servidor(); p = abrirPainel(s.rede);
    const atrasada = p.fetchAndRenderOutbox('turno-4', 'a', 5, 20);
    p.setPendingTurn('turno-4', 'a'); p.loadConversation('b');
    s.estado.caixa['turno-4'] = { success: true, response: 'tardia' };
    await atrasada; await espera(30);
    assert(p.textos('b').length === 0 && p.textos('a').join() === 'tardia' && p.tela.falou === 0, 'resposta que chega depois da troca vai para a dona dela, sem ser lida em voz alta', { a: p.textos('a'), b: p.textos('b') });
    p.fechar();
}

async function painel(): Promise<void> {
    for (const semObjetivo of [false, true]) {
        console.log(`\n=== S577-6 — o painel durante a ação aprovada, ${semObjetivo ? 'fora de' : 'de'} um objetivo ===`);
        const longo = comandoLongo();
        const c = montar(longo.command, { semObjetivo });
        const antes = await consultarPainel(c);
        assert(antes.active.length === 0 && antes.pendingAuth.length === 1 && antes.trabalho?.estado === (semObjetivo ? undefined : 'aguardando_aprovacao'), 'antes do clique: esperando aprovação, nada rodando', antes);
        const clique = c.clicar();
        await ate(longo.comecou);
        await espera(300);
        const durante = await consultarPainel(c);
        const meu = durante.active[0];
        assert(durante.active.length === 1 && meu.conversationId === USUARIO && meu.kind === (semObjetivo ? 'turn' : 'goal') && meu.status === (semObjetivo ? undefined : 'executing'), 'durante: a conversa aparece trabalhando, uma vez só', durante.active);
        assert(meu?.elapsedMs >= 300 && meu.elapsedMs < 60_000, 'e o tempo de espera é o real', meu?.elapsedMs);
        assert(durante.pendingAuth.length === 0 && durante.trabalho?.estado === (semObjetivo ? undefined : 'executando'), 'durante: nada pede aprovação e o trabalho está executando', durante);
        if (!semObjetivo) assert(durante.trabalho!.revisao > antes.trabalho!.revisao, 'a revisão cresce: quem acompanha recebe a mudança', { antes: antes.trabalho, durante: durante.trabalho });
        c.cancelar();
        await clique;
        const depois = await consultarPainel(c);
        assert(depois.active.length === 0 && depois.trabalho === undefined, 'depois: nada em andamento', depois);
    }
}

async function main(): Promise<void> {
    ToolRegistry.register(new ExecCommandTool(), { dangerous: true });
    ToolRegistry.register({ name: FALSA, description: 'x', parameters: {}, execute: () => executarFalsa() } as any, { dangerous: true });
    if (process.argv[2] !== 'tela') {   // `tela`: só a parte rápida, para as mutações do index.html
        await processoReal();
        await instantes();
        await remoto();
        await painel();
    }
    await telaDoPainel();
    console.log(`\nS577: ${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
