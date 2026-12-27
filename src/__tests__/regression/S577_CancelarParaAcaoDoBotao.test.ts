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
 * que rodou; ou uma mensagem que chega durante a ação sumir como complemento.
 *
 * Execução: npx ts-node src/__tests__/regression/S577_CancelarParaAcaoDoBotao.test.ts
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { AgentController } from '../../core/AgentController';
import { ToolRegistry } from '../../core/ToolRegistry';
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
    return { goalStore, orq, goal: goal!, clicar, escrever, uso, cancelar: (quem = USUARIO) => orq.cancelarTurno('telegram', quem) };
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
        assert(depois.startsWith('⏹ A ação aprovada parou,') && depois.includes('(interrompido antes do fim)') && depois.includes('• Comando: node '), 'a mensagem final diz o que rodou e que foi interrompido', depois);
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

async function main(): Promise<void> {
    ToolRegistry.register(new ExecCommandTool(), { dangerous: true });
    ToolRegistry.register({ name: FALSA, description: 'x', parameters: {}, execute: () => executarFalsa() } as any, { dangerous: true });
    await processoReal();
    await instantes();
    await remoto();
    console.log(`\nS577: ${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
