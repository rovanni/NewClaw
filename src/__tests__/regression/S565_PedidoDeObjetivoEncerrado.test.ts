/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S565 (24/12/2026)
 * Um pedido de aprovação vale uma vez só, por no máximo o prazo da espera, e acaba com o objetivo que o fez (ADR-005 §11).
 *
 * ORIGEM: o objetivo que esperava aprovação era encerrado (pedido novo, cancelamento, prazo, reinício), o usuário lia "foi
 * cancelada", e o botão antigo ainda executava a ação. Na mesma investigação: botão e "sim" escrito ao mesmo tempo executavam
 * duas vezes, e depois de uma queda no meio da ação o botão a executava de novo.
 *
 * O que é real aqui: GoalStore, WorkflowEngine, GoalOrchestrator (ligação, cancelamento e o "sim" num objetivo), AgentLoop (o
 * "sim" na conversa e a pendência) e o callback do botão (`AgentController.createWorkflowCallback`). São falsos: a ferramenta, o
 * canal, o roteador, o modelo, o relógio e a retomada do objetivo depois da ação.
 *
 * REGRESSÃO SE: um pedido encerrado, vencido, já usado ou interrompido por uma queda executar a ação, por qualquer caminho; o
 * painel mostrar um pedido que não vale; ou um pedido válido deixar de executar.
 *
 * Execução: npx ts-node src/__tests__/regression/S565_PedidoDeObjetivoEncerrado.test.ts
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { AgentController } from '../../core/AgentController';
import { ToolRegistry } from '../../core/ToolRegistry';
import { AgentLoop } from '../../loop/AgentLoop';
import { GOAL_LIMITS } from '../../loop/GoalLimits';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';
import { GoalStore } from '../../loop/GoalStore';
import { WorkflowEngine } from '../../loop/WorkflowEngine';
import { MENSAGEM_PEDIDO_FECHADO, MENSAGEM_TAREFA_CANCELADA } from '../../loop/WorkflowTypes';
import { MemoryManager } from '../../memory/MemoryManager';
import { makeGoal } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const FERRAMENTA = 'falsa565';
const USUARIO = 'ana';
const MINUTO = 60_000;
const CONTEXTO = { workflow: 'w', step: 's', userGoal: 'g' } as any;
let executadas = 0;
/** Roda no meio da ação aprovada. */
let durante: () => void | Promise<void> = () => {};

const relogio = Date.now;
let adiantado = 0;
Date.now = () => relogio() + adiantado;

function montar(opcoes: { semObjetivo?: boolean; db?: Database.Database } = {}) {
    executadas = 0;
    durante = () => {};
    const db = opcoes.db ?? new Database(':memory:');
    const goalStore = new GoalStore(db);
    const engine = new WorkflowEngine(db);
    const agentLoop = new AgentLoop(
        { getProvider: () => ({ name: 'fake' }), getDefaultProvider: () => 'ollama', chatWithFallback: async () => ({ status: 'success', content: 'x', attempts: [] }) } as any,
        new MemoryManager(db) as any, { languageDirective: 'pt-BR', systemPrompt: 'teste S565' } as any,
        { recordPattern: () => {}, getPatterns: () => [] } as any,
        { getSkillContextForQuery: async () => '', getAllSkills: () => [], loadAll: () => [], getSkillParaCarregar: () => undefined } as any,
        { store: () => {} } as any, { store: () => {}, getStats: () => ({}), getToolStats: () => [], recordFromLoop: () => {} } as any,
    ) as any;
    agentLoop.setWorkflowEngine(engine);
    agentLoop.registerTool(ToolRegistry.get(FERRAMENTA));
    agentLoop.resumeFromWorkflow = async (_c: string, r: { success: boolean; error?: string }) => (r.success ? 'síntese da ação' : `falhou: ${r.error}`);
    agentLoop.intentRouter = { route: async () => ({
        intent: 'conversa', category: 'conversation', executionMode: 'direct', confidence: 0.9, source: 'llm', modelCategory: 'chat',
        riskLevel: 'low', cognitiveLoad: 'low', requiresTools: false, requiresMemory: false, requiresReasoning: false, trace: { steps: [] },
    }) };

    const orq = Object.assign(Object.create(GoalOrchestrator.prototype), {
        goalStore, agentLoop, turnosAtivos: new Map(), aprovacoesEmAndamento: new Map(), complementosAntesDoGoal: new Map(), pendingClarifications: new Map(),
        executionLoop: { setWorkflowEngine: () => {}, estaExecutando: () => false },
        resumeFromAuth: async () => 'objetivo retomado',
        memory: { getPreferences: () => [] }, recentCompletedGoals: new Map(),
        extractor: { classify: async (m: string) => { throw new Error(`classificada: ${m}`); } },
    });
    orq.setWorkflowEngine(engine);

    // O pedido como o AgentLoop o registra: a transação e a pendência da conversa.
    const txn = engine.createTransaction(USUARIO, FERRAMENTA, { command: 'echo exemplo' }, CONTEXTO);
    agentLoop.authManager.addPending(USUARIO, FERRAMENTA, txn.params, txn.id);
    const goal = opcoes.semObjetivo ? undefined : makeGoal(goalStore, [], { sessionKey: `telegram:${USUARIO}`, conversationId: USUARIO, expiresAt: Date.now() + GOAL_LIMITS.MAX_GOAL_TTL_MS });
    if (goal) goalStore.update(goal.id, { status: 'blocked', pendingTxnId: txn.id, requiresAuth: true });

    const respostas: string[] = [];
    const callback = (AgentController.prototype as any).createWorkflowCallback.call({
        sessionManager: { withMutex: (_s: string, fn: () => Promise<unknown>) => fn(), recordAssistantMessage: async () => {} },
        workflowEngine: engine, agentLoop, goalOrchestrator: Object.assign(orq, { getGoalStore: () => goalStore }),
    }, { send: async (r: { text: string }) => { respostas.push(r.text); } }, 'telegram');
    const clicar = async (decisao = 'approved', id = txn.id): Promise<string> => { await callback(USUARIO, id, decisao, {}); return respostas[respostas.length - 1]; };
    const canal = { channel: 'telegram', chatId: USUARIO, userId: USUARIO };
    const textoDe = (r: unknown): string => (typeof r === 'string' ? r : (r as { text: string }).text);
    /** "sim" escrito, com o objetivo ainda à espera. */
    const escrever = async (t = 'sim'): Promise<string> => textoDe(await orq.process(USUARIO, t, USUARIO, canal, []).catch((e: Error) => e.message));
    /** "sim" escrito numa conversa sem objetivo: quem o trata é o AgentLoop. */
    const escreverNaConversa = async (t = 'sim'): Promise<string> => textoDe(await agentLoop.process(USUARIO, t, USUARIO, canal));
    return { db, goalStore, engine, agentLoop, orq, goal: goal!, txn, clicar, escrever, escreverNaConversa };
}
type Cena = ReturnType<typeof montar>;

async function main(): Promise<void> {
    ToolRegistry.register({ name: FERRAMENTA, description: 'x', parameters: {}, execute: async () => {
        executadas++;
        await durante();
        return { success: true, output: 'rodou' };
    } } as any, { dangerous: true });
    const noPainel = (c: Cena): number => c.engine.getPendingByConversation(USUARIO).length;

    console.log('\n=== S565-1 — o pedido válido continua funcionando, por todos os caminhos ===');
    {
        let c = montar();
        assert(noPainel(c) === 1, 'o painel mostra o cartão');
        assert(await c.clicar() === 'objetivo retomado' && executadas === 1, 'o botão executa e o objetivo continua', executadas);
        c = montar();
        assert(await c.escrever() === 'objetivo retomado' && executadas === 1, 'o "sim" escrito também', executadas);
        c = montar({ semObjetivo: true });
        assert(await c.escreverNaConversa() === 'síntese da ação' && executadas === 1, 'fora de um objetivo, o "sim" na conversa também', executadas);
        c = montar();
        const recusado = await c.clicar('rejected');
        assert(recusado.startsWith('❌ Ação cancelada.') && executadas === 0 && c.goalStore.getById(c.goal.id)!.status === 'failed', 'recusar não executa e encerra o objetivo', recusado);
        c = montar();
        const semFerramenta = await c.engine.resume(c.txn.id, 'approved', () => undefined);
        assert(semFerramenta?.success === false && /não está disponível/.test(semFerramenta.error ?? ''), 'ferramenta ausente é falha da ação, não pedido fechado', semFerramenta);
    }

    const fins: Array<[string, (c: Cena) => void]> = [
        ['pedido novo', c => c.goalStore.setStatus(c.goal.id, 'abandoned')],
        ['cancelamento', c => { c.orq.cancelarTurno('telegram', USUARIO); }],
        ['objetivo que falhou por atualização', c => c.goalStore.update(c.goal.id, { status: 'failed' })],
        ['prazo do objetivo vencido', c => { c.goalStore.update(c.goal.id, { expiresAt: 1 }); c.goalStore.expireStale(); }],
    ];
    for (const [nome, encerrar] of fins) {
        console.log(`\n=== S565-2 — objetivo encerrado: ${nome} ===`);
        const c = montar();
        encerrar(c);
        assert(['abandoned', 'failed'].includes(c.goalStore.getById(c.goal.id)!.status), 'o objetivo foi encerrado');
        assert(noPainel(c) === 0, 'o painel não mostra mais o cartão');
        assert(!c.agentLoop.authManager.getPending(USUARIO), 'um "sim" posterior não encontra o pedido antigo');
        assert(await c.clicar() === MENSAGEM_PEDIDO_FECHADO && executadas === 0, 'o botão antigo não executa e diz isso', executadas);
    }

    console.log('\n=== S565-3 — cancelar um pedido feito fora de um objetivo ===');
    {
        const c = montar({ semObjetivo: true });
        const outra = c.engine.createTransaction('outra', FERRAMENTA, {}, CONTEXTO);
        const doPedido = c.orq.cancelarTurno('telegram', USUARIO);
        assert(doPedido.pedidos === 1 && doPedido.mensagem === '⏹ Operação cancelada.' && noPainel(c) === 0, 'o pedido da conversa é cancelado, e o /cancelar conta isso', doPedido);
        assert(await c.clicar() === MENSAGEM_PEDIDO_FECHADO && executadas === 0, 'o botão antigo não executa');
        assert(c.engine.getPendingByConversation('outra')[0]?.id === outra.id, 'o pedido de outra conversa continua valendo');
        assert(c.orq.cancelarTurno('telegram', USUARIO).pedidos === 0, 'sem pedido, nada a cancelar');
    }

    console.log('\n=== S565-4 — prazo: 30 minutos, conferidos no próprio pedido ===');
    {
        let c = montar();
        adiantado = 29 * MINUTO;
        assert(noPainel(c) === 1 && await c.clicar() === 'objetivo retomado' && executadas === 1, 'aos 29 minutos ainda vale', executadas);
        adiantado = 0;

        for (const [nome, responder, semObjetivo] of [
            // Nenhuma mensagem chegou: ninguém varreu os objetivos vencidos, e o objetivo continua à espera.
            ['botão, com o objetivo ainda à espera', (x: Cena) => x.clicar(), false],
            ['botão "não"', (x: Cena) => x.clicar('rejected'), false],
            ['botão, fora de um objetivo', (x: Cena) => x.clicar(), true],
            ['"sim" na conversa', (x: Cena) => x.escreverNaConversa(), true],
        ] as Array<[string, (x: Cena) => Promise<string>, boolean]>) {
            c = montar({ semObjetivo });
            adiantado = 31 * MINUTO;
            const noCartao = noPainel(c);
            const resposta = await responder(c);
            assert(resposta === MENSAGEM_PEDIDO_FECHADO && executadas === 0 && noCartao === 0, `aos 31 minutos, ${nome}: recusado, e sem cartão no painel`, { resposta, executadas, noCartao });
            assert(!c.agentLoop.authManager.getPending(USUARIO), '  e a pendência da conversa sai');
            adiantado = 0;
        }

        // O objetivo vence com a própria mensagem que traz a resposta.
        c = montar();
        adiantado = 31 * MINUTO;
        assert(await c.escrever() === MENSAGEM_PEDIDO_FECHADO && executadas === 0 && c.goalStore.getById(c.goal.id)!.status === 'abandoned', 'aos 31 minutos, "sim" num objetivo que vence agora: recusado, não vira pedido novo', executadas);
        adiantado = 0;

        // Uma mensagem nova que começa como um "sim" não é resposta ao pedido vencido: segue o caminho dela.
        const novoPedido = 'faz um resumo da reunião de ontem';
        c = montar();
        adiantado = 31 * MINUTO;
        const classificada = await c.escrever(novoPedido);
        assert(classificada === `classificada: ${novoPedido}` && executadas === 0, 'num objetivo que vence agora: vai para a classificação como pedido novo', classificada);
        adiantado = 0;
        c = montar({ semObjetivo: true });
        c.agentLoop.sessionContext = { buildLLMMessages: async () => { throw new Error('seguiu para o modelo'); } };
        adiantado = 31 * MINUTO;
        const naConversa = await c.escreverNaConversa('pode me dizer as horas?').catch((e: Error) => e.message);
        assert(naConversa !== MENSAGEM_PEDIDO_FECHADO && executadas === 0 && !c.agentLoop.authManager.getPending(USUARIO), 'na conversa: não executa, não é engolida, e a pendência sai', naConversa);
        adiantado = 0;

        // O "sim" num objetivo cujo prazo foi prorrogado: o do pedido é que conta.
        c = montar();
        c.goalStore.update(c.goal.id, { expiresAt: Date.now() + 600 * MINUTO });
        adiantado = 31 * MINUTO;
        assert(await c.escrever() === MENSAGEM_PEDIDO_FECHADO && executadas === 0, 'aos 31 minutos, "sim" num objetivo ainda à espera: recusado', executadas);
        adiantado = 0;

        c = montar();
        durante = () => { adiantado = 45 * MINUTO; c.engine.purgeExpired(); };
        assert(await c.clicar() === 'objetivo retomado' && executadas === 1, 'a ação começada no prazo termina e entrega o resultado, mesmo passando dele', executadas);
        adiantado = 0;

        process.env.LIMITE_DO_OBJETIVO_MIN = '10';
        c = montar();
        adiantado = 11 * MINUTO;
        assert(await c.clicar() === MENSAGEM_PEDIDO_FECHADO && executadas === 0, 'o prazo é o de LIMITE_DO_OBJETIVO_MIN', executadas);
        adiantado = 0;
        delete process.env.LIMITE_DO_OBJETIVO_MIN;
    }

    console.log('\n=== S565-5 — uma aprovação, uma execução ===');
    {
        const espera = () => new Promise<void>(f => setTimeout(f, 20));
        let c = montar();
        durante = espera;
        let r = await Promise.all([c.clicar(), c.escrever()]);
        assert(executadas === 1 && r.filter(x => x === MENSAGEM_PEDIDO_FECHADO).length === 1, 'botão e "sim" ao mesmo tempo: só um executa, o outro é avisado', { executadas, r });
        c = montar();
        durante = espera;
        r = await Promise.all([c.escrever(), c.clicar()]);
        assert(executadas === 1 && r.filter(x => x === MENSAGEM_PEDIDO_FECHADO).length === 1, '"sim" e botão: idem', { executadas, r });
        c = montar({ semObjetivo: true });
        durante = espera;
        r = await Promise.all([c.clicar(), c.escreverNaConversa()]);
        assert(executadas === 1, 'fora de um objetivo: idem', { executadas, r });
        c = montar();
        await c.clicar();
        assert(await c.clicar() === MENSAGEM_PEDIDO_FECHADO && executadas === 1, 'o segundo clique, depois de pronto, não repete', executadas);
        c = montar();
        let doCancelar = '';
        durante = () => { doCancelar = c.orq.cancelarTurno('telegram', USUARIO).mensagem; };
        await c.clicar();
        assert(doCancelar === MENSAGEM_TAREFA_CANCELADA, 'cancelar com a ação aprovada rodando: a resposta diz que ela pode ir até o fim', doCancelar);
        assert(c.orq.cancelarTurno('telegram', USUARIO).mensagem === '⏹ Nada em andamento para cancelar.', 'depois que ela termina: nada em andamento');
        assert(await c.clicar() === MENSAGEM_PEDIDO_FECHADO && executadas === 1, 'cancelar durante a ação não reabre o pedido', executadas);

        // A resposta escrita chega enquanto a ação aprovada pelo botão ainda roda.
        for (const texto of ['cancela', 'cancela isso agora por favor']) {
            c = montar();
            durante = espera;
            const [doBotao, daRecusa] = await Promise.all([c.clicar(), c.escrever(texto)]);
            assert(daRecusa === MENSAGEM_TAREFA_CANCELADA && c.goalStore.getById(c.goal.id)!.status === 'abandoned' && doBotao !== 'objetivo retomado' && executadas === 1,
                `"${texto}" durante a ação: o objetivo é encerrado e não continua depois dela`, { doBotao, daRecusa });
        }
        c = montar();
        durante = espera;
        const [, nova] = await Promise.all([c.clicar(), c.escrever('faz um resumo da reunião de ontem')]);
        assert(nova === 'classificada: faz um resumo da reunião de ontem' && executadas === 1, 'pedido novo durante a ação: é classificado, não vai direto ao agente', nova);
    }

    console.log('\n=== S565-6 — queda e reinício ===');
    {
        let c = montar({ semObjetivo: true });
        let caiu: () => void = () => {};
        const noMeio = new Promise<void>(f => { caiu = f; });
        durante = () => { caiu(); return new Promise<void>(() => {}); };   // a ação nunca volta: o processo morreu
        void c.clicar();
        await noMeio;
        const depois = new WorkflowEngine(c.db);
        durante = () => {};
        assert(await depois.resume(c.txn.id, 'approved', n => ToolRegistry.get(n)) === null && executadas === 1, 'queda no meio da ação: depois de voltar, o botão não a executa de novo', executadas);
        assert(depois.getPendingByConversation(USUARIO).length === 0, 'e o painel não a oferece');

        c = montar({ semObjetivo: true });
        const voltou = new WorkflowEngine(c.db);
        assert((await voltou.resume(c.txn.id, 'approved', n => ToolRegistry.get(n)))?.success === true && executadas === 1, 'pedido fora de objetivo, no prazo: continua valendo depois do reinício', executadas);

        // A partida como o AgentController a faz: motor, GoalStore, ligação, varredura.
        c = montar();
        const motor = new WorkflowEngine(c.db);
        const loja = new GoalStore(c.db);
        loja.aoEncerrarComPedido(id => motor.descartar(id));
        for (const g of loja.getAllActive()) loja.setStatus(g.id, 'abandoned');
        assert(await motor.resume(c.txn.id, 'approved', n => ToolRegistry.get(n)) === null && executadas === 0, 'o objetivo encerrado na partida leva o pedido', executadas);
        const fonte = fs.readFileSync(path.join(process.cwd(), 'src/core/AgentController.ts'), 'utf8');
        const [motorPronto, ligacao, varredura] = ['this.workflowEngine = new WorkflowEngine(', 'this.goalStore.aoEncerrarComPedido(txnId => this.workflowEngine.descartar(txnId))', 'const orphanedGoals = '].map(t => fonte.indexOf(t));
        assert(motorPronto > 0 && ligacao > motorPronto && varredura > ligacao, '[estrutural] na partida, a ligação vem antes da varredura', { motorPronto, ligacao, varredura });

        // Pedido gravado pela versão anterior, com validade de 30 dias.
        c = montar({ semObjetivo: true });
        const recente = c.engine.createTransaction('outra', FERRAMENTA, {}, CONTEXTO);
        const dias30 = 30 * 24 * 60 * MINUTO;
        c.db.prepare('UPDATE workflow_transactions SET expires_at = created_at + ?').run(dias30);
        c.db.prepare('UPDATE workflow_transactions SET created_at = created_at - ?, expires_at = expires_at - ? WHERE id = ?').run(120 * MINUTO, 120 * MINUTO, c.txn.id);
        const novo = new WorkflowEngine(c.db);
        assert(await novo.resume(c.txn.id, 'approved', n => ToolRegistry.get(n)) === null && executadas === 0, 'pedido antigo de 30 dias: vencido depois da atualização', executadas);
        assert(novo.getTransaction(recente.id)!.expiresAt === recente.createdAt + 30 * MINUTO, 'o recente fica com os 30 minutos dele');
    }

    console.log('\n=== S565-7 — as mesmas regras sem banco ===');
    {
        const rodar = (e: WorkflowEngine, id: string) => e.resume(id, 'approved', n => ToolRegistry.get(n));
        const e = new WorkflowEngine();
        const novo = () => e.createTransaction(USUARIO, FERRAMENTA, {}, CONTEXTO).id;
        executadas = 0;
        durante = () => new Promise<void>(f => setTimeout(f, 10));
        const duplo = novo();
        const r = await Promise.all([rodar(e, duplo), rodar(e, duplo)]);
        assert(executadas === 1 && r.filter(x => x === null).length === 1, 'duas aprovações ao mesmo tempo: uma execução', executadas);
        const vencido = novo();
        adiantado = 31 * MINUTO;
        assert(e.getPendingByConversation(USUARIO).length === 0 && await rodar(e, vencido) === null && executadas === 1, 'vencido: não executa', executadas);
        adiantado = 0;
        const encerrado = novo();
        e.descartar(encerrado);
        assert(await rodar(e, encerrado) === null && executadas === 1, 'encerrado: não executa', executadas);
    }

    console.log(`\n${'─'.repeat(60)}\nS565 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
