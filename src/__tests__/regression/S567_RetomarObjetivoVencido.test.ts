/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S567 (25/12/2026)
 * O objetivo que parou de esperar a pessoa continua de onde parou quando ela pede (ADR-057, emenda de 24/12/2026).
 *
 * ORIGEM: um objetivo com etapas prontas vencia à espera de aprovação ou de resposta (30 min), ou era encerrado por um reinício.
 * Quando a pessoa pedia para continuar, nascia outro objetivo, com plano novo, e as etapas prontas rodavam de novo. Na mesma
 * investigação: uma ação aprovada que passava do prazo encerrava o próprio objetivo, e a que caía no meio não deixava registro.
 *
 * O que é real aqui: GoalOrchestrator, GoalExecutionLoop, GoalPlanner, GoalExtractor, GoalStore, WorkflowEngine, MemoryManager e o
 * banco (em memória). São falsos: o modelo, o agente das etapas sem ferramenta, as ferramentas, o relógio e o temporizador longo.
 *
 * REGRESSÃO SE: etapa pronta rodar de novo; a aprovação antiga valer; a ação interrompida ser repetida sem aviso; cancelado,
 * recusado, substituído ou em execução puder ser retomado; ou uma mensagem sem veredito for capturada pelo objetivo parado.
 *
 * Execução: npx ts-node src/__tests__/regression/S567_RetomarObjetivoVencido.test.ts
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';
import { GoalStore } from '../../loop/GoalStore';
import { WorkflowEngine } from '../../loop/WorkflowEngine';
import { MENSAGEM_PEDIDO_FECHADO } from '../../loop/WorkflowTypes';
import { MemoryManager } from '../../memory/MemoryManager';
import { dataLocal, ResultadosDeFerramenta, usarResultadosDeFerramenta } from '../../memory/ResultadosDeFerramenta';
import { tipoDaPerguntaDoMotor, orcamentoDeTeste, vereditoConclusao, vereditoPasso, vereditoRisco } from './_fixtures/veredito';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

process.env.VALIDACAO_SUFICIENCIA = 'off';
delete process.env.LIMITE_DO_OBJETIVO_MIN;
delete process.env.RESULTADOS_DIAS_DE_USO;
const MINUTO = 60_000;
const relogio = Date.now;
let adiantado = 0;
Date.now = () => relogio() + adiantado;

/** Os temporizadores de minutos ficam na mão do teste; os curtos seguem reais. */
const temporizadores = new Map<number, { ms: number; fn: () => void }>();
let proximoTimer = 1;
const setTimeoutReal = global.setTimeout, clearTimeoutReal = global.clearTimeout;
global.setTimeout = ((fn: () => void, ms = 0, ...r: unknown[]) => {
    if (ms < 10 * MINUTO) return (setTimeoutReal as any)(fn, ms, ...r);
    const id = proximoTimer++;
    temporizadores.set(id, { ms, fn });
    return { s567: id, unref() {} };
}) as never;
global.clearTimeout = ((t: { s567?: number } | undefined) => { if (t?.s567) temporizadores.delete(t.s567); else clearTimeoutReal(t as never); }) as never;
/** Avança o relógio e dispara o que venceu. */
const passarOTempo = (min: number): void => {
    adiantado += min * MINUTO;
    for (const [id, t] of [...temporizadores]) if (t.ms <= min * MINUTO) { temporizadores.delete(id); t.fn(); }
};
const esperar = (ms: number): Promise<void> => new Promise(r => setTimeoutReal(r, ms));

let execucoes: string[] = [];
/** Roda no meio da ação aprovada. */
let naAcao: () => Promise<void> = async () => {};
const ferramenta = (nome: string, saida: string, dangerous = false, extra: object = {}): void => ToolRegistry.register({
    name: nome, description: nome, parameters: {}, ...extra,
    execute: async () => { execucoes.push(nome); if (dangerous) await naAcao(); return { success: true, output: saida }; },
} as any, { dangerous });
ferramenta('s567_consultar', 'TOTAL-APURADO-98');
ferramenta('s567_registrar', 'registro 17 criado');
ferramenta('s567_publicar', 'publicado', true);
ferramenta('s567_apagar', 'apagado', true, { confirmacaoDoDono: (a: any) => a.alvo === 'TOTAL-APURADO-98' ? { acao: 'Apagar o total', detalhes: [a.alvo] } : null });
ferramenta('s567_digitar', 'digitado', true, { argumentosSigilosos: ['value'] });

const plano = (terceira: object = { id: 'step_3', description: 'Publicar o relatório', toolName: 's567_publicar', toolArgs: { alvo: 'mural' } }): string => JSON.stringify({
    strategy: 'consultar, registrar e publicar', steps: [
        { id: 'step_1', description: 'Consultar o total do mês', toolName: 's567_consultar', toolArgs: { mes: '11' } },
        { id: 'step_2', description: 'Registrar o total apurado', toolName: 's567_registrar', toolArgs: { alvo: 'livro' } },
        terceira,
    ],
});
const PEDIDO = 'apure o total do mês, registre no livro e publique o relatório no mural';
const REGRA_DA_RESPOSTA = 'Se a pergunta era se podia seguir';
const CONTINUE = 'pode continuar de onde parou';

/** `agentePede`: a chamada que a etapa do agente quer fazer e que pede aprovação. */
function montar(opcoes: { db?: Database.Database; plano?: string; agentePede?: { tool: string; params: Record<string, unknown> } } = {}) {
    if (!opcoes.db) { execucoes = []; naAcao = async () => {}; adiantado = 0; temporizadores.clear(); }
    const db = opcoes.db ?? new Database(':memory:');
    const memoria = new MemoryManager(db as any);
    usarResultadosDeFerramenta(new ResultadosDeFerramenta(db));
    const goalStore = new GoalStore(db as any) as any;
    const engine = new WorkflowEngine(db as any);
    const planos: string[] = [], classificacoes: string[] = [], avisos: string[] = [];
    const cena = { veredito: undefined as string | undefined, aoClassificar: () => {} };
    const responder = async (msgs: Array<{ content?: unknown }>) => {
        const p = String(msgs[msgs.length - 1]?.content ?? '');
        const tipo = tipoDaPerguntaDoMotor(msgs);
        const content = tipo === 'conclusao' ? vereditoConclusao(true, { summary: 'publicado' })
            : tipo === 'passo' ? vereditoPasso('relevant')
            : tipo === 'risco' ? vereditoRisco([])
            : p.startsWith('Classifique a mensagem') ? (classificacoes.push(p), cena.aoClassificar(), JSON.stringify({
                is_goal: true, confidence: 0.95, objective: 'publicar o relatório do mês', required_tools: [], is_ambiguous: false, has_explicit_evidence: true,
                is_construction: false, is_refinement: false, responde_ao_esclarecimento: p.includes('o usuário respondeu:') ? true : null,
                ...(cena.veredito && p.includes('[OBJETIVO PARADO') ? { objetivo_parado: cena.veredito } : {}),
            }))
            : (planos.push(p), opcoes.plano ?? plano());
        return { status: 'success', content, attempts: [] };
    };
    const factory = {
        chatWithFallback: responder, getBudgetAuxiliar: orcamentoDeTeste, getProvider: () => ({ name: 'falso' }), getDefaultProvider: () => 'ollama',
        getProviderWithModel: () => ({ chat: responder }),
    } as any;
    const agentLoop = {
        getClassifierModel: () => 'falso', getSkillLoader: () => undefined, esquecerAutorizacao: () => {}, cancel: () => false, clearActiveTurn: () => {},
        getIntentRouter: () => ({ route: async () => ({ requiresPlanning: true, requiresTools: true, category: 'system_operation' }) }),
        process: async (conversa: string, m: string) => {
            execucoes.push('agente');
            const pede = opcoes.agentePede;
            if (!pede) return `agente: ${m.slice(0, 60)}`;
            const txn = engine.createTransaction(conversa, pede.tool, pede.params, { workflow: 'agent', step: pede.tool, userGoal: '' });
            return { text: `Posso usar ${pede.tool}?`, options: [{ label: 'Sim', value: `auth:approve:${txn.id}` }, { label: 'Não', value: `auth:reject:${txn.id}` }] };
        },
    } as any;
    const orq = new GoalOrchestrator(agentLoop, factory, goalStore, memoria);
    orq.setWorkflowEngine(engine);
    orq.setAvisoAoUsuario(async (_s, texto, tipo) => { if (tipo === 'entrega') avisos.push(texto); });
    const dizer = async (t: string, quem = 'ana') => {
        const r = await orq.process(quem, t, quem, { channel: 'telegram', chatId: quem, userId: quem } as any, []);
        return typeof r === 'string' ? { text: r, options: undefined } : r;
    };
    const objetivos = (): any[] => goalStore.getRecentBySession('telegram:ana', 9);
    /** A partida do processo, como o AgentController a faz. */
    const reiniciar = () => {
        const outra = montar({ ...opcoes, db });
        for (const g of outra.goalStore.getAllActive()) outra.goalStore.encerrarNaPartida ? outra.goalStore.encerrarNaPartida(g.id) : outra.goalStore.setStatus(g.id, 'abandoned');
        return outra;
    };
    return Object.assign(cena, { db, goalStore, engine, orq, planos, classificacoes, avisos, dizer, objetivos, reiniciar });
}
type Cena = ReturnType<typeof montar>;
const vezes = (nome: string): number => execucoes.filter(e => e === nome).length;
/** O objetivo parado no pedido de aprovação da terceira etapa. */
async function ateAAprovacao(opcoes: Parameters<typeof montar>[0] = {}): Promise<{ c: Cena; id: string; pedido: string }> {
    const c = montar(opcoes);
    await c.dizer(PEDIDO);
    const g = c.objetivos()[0];
    if (g?.status !== 'blocked' || !g.pendingTxnId) throw new Error(`cena não montou: ${JSON.stringify({ status: g?.status, execucoes })}`);
    return { c, id: g.id, pedido: g.pendingTxnId };
}

async function main(): Promise<void> {
    permissionRegistry.setMode(OperationalMode.SAFE, 's567');

    console.log('\n=== S567-1 — venceu à espera da aprovação; "pode continuar" segue o plano gravado ===');
    {
        const { c, id, pedido } = await ateAAprovacao();
        passarOTempo(40);
        const planos = c.planos.length;
        c.veredito = 'continuar';
        const r = await c.dizer(CONTINUE);
        const g = c.objetivos()[0];
        assert(c.objetivos().length === 1 && g.id === id && g.status === 'blocked', 'o mesmo objetivo volta, sem outro novo', c.objetivos().map(o => `${o.id} ${o.status}`));
        assert(vezes('s567_consultar') === 1 && vezes('s567_registrar') === 1, 'as etapas prontas não rodam de novo', execucoes);
        assert(c.planos.length === planos, 'o planejador não é chamado');
        assert(!!g.pendingTxnId && g.pendingTxnId !== pedido && vezes('s567_publicar') === 0, 'a ação pede uma aprovação nova, e nada roda antes dela');
        assert((r.options ?? []).some((o: any) => o.value?.includes(g.pendingTxnId)), 'o pedido novo chega com os botões', r);
        const fatos = c.classificacoes[c.classificacoes.length - 1];
        assert([PEDIDO, 'Já ficou pronto:\n  - Consultar o total do mês', 'Faltava:\n  - Publicar o relatório', 'à espera da aprovação'].every(t => fatos.includes(t)), 'o classificador lê os fatos do objetivo parado');
        assert(await c.engine.resume(pedido, 'approved', n => ToolRegistry.get(n)) === null && vezes('s567_publicar') === 0, 'a aprovação antiga não executa nada');
        await c.dizer('sim');
        assert(vezes('s567_publicar') === 1 && c.objetivos()[0].status === 'completed', 'aprovada de novo, a ação roda uma vez e o objetivo conclui', execucoes);
    }

    console.log('\n=== S567-2 — o "sim" ao pedido que venceu retoma e pede de novo; o "não" só informa ===');
    {
        let { c, id } = await ateAAprovacao();
        adiantado += 40 * MINUTO;   // ninguém o venceu ainda: quem vence é esta mensagem
        c.veredito = 'continuar';
        await c.dizer('sim');
        assert(c.objetivos().length === 1 && c.objetivos()[0].id === id && !!c.objetivos()[0].pendingTxnId && vezes('s567_publicar') === 0, 'o "sim" atrasado não aprova: a tarefa continua com um pedido novo', execucoes);
        ({ c } = await ateAAprovacao());
        adiantado += 40 * MINUTO;
        assert((await c.dizer('sim')).text === MENSAGEM_PEDIDO_FECHADO && c.objetivos().length === 1, 'sem veredito do classificador, o "sim" atrasado não vira um pedido novo');
        ({ c } = await ateAAprovacao());
        adiantado += 40 * MINUTO;
        assert((await c.dizer('não')).text === MENSAGEM_PEDIDO_FECHADO, 'o "não" atrasado responde que o pedido fechou');
    }

    console.log('\n=== S567-3 — venceu à espera de uma resposta ===');
    {
        const parar = async () => {
            const { c, id } = await ateAAprovacao();
            c.goalStore.update(id, { pendingTxnId: undefined, requiresAuth: false, perguntaPendente: 'Em qual mural devo publicar?' });
            passarOTempo(40);
            c.goalStore.expireStale();
            return { c, id, planos: c.planos.length };
        };
        let { c, id, planos } = await parar();
        c.veredito = 'continuar_com_mudanca';
        await c.dizer('no mural da biblioteca');
        assert(c.objetivos().length === 1 && c.objetivos()[0].id === id, 'a resposta tardia retoma o mesmo objetivo');
        assert(c.classificacoes[c.classificacoes.length - 1].includes(REGRA_DA_RESPOSTA), 'o classificador lê a regra de quem esperava resposta');
        assert(!!c.objetivos()[0].pendingTxnId, 'o plano que ele traz, com a mesma sequência, não é descartado como estratégia que falhou', c.objetivos()[0].currentPlan);
        const doReplano = c.planos.slice(planos).join('\n');
        assert(['Em qual mural devo publicar?', 'no mural da biblioteca', 'Este objetivo ficou parado'].every(t => doReplano.includes(t)), 'o planejador recebe a pergunta, a resposta e há quanto tempo parou');
        ({ c, id, planos } = await parar());
        c.veredito = 'continuar';
        const r = await c.dizer(CONTINUE);
        assert(r.text === 'Em qual mural devo publicar?' && c.planos.length === planos && c.objetivos()[0].status === 'blocked', 'pedir para continuar sem responder repete a pergunta', r.text);
        c.aoClassificar = () => { c.aoClassificar = () => {}; passarOTempo(31); };
        await c.dizer('no mural da biblioteca');
        assert(c.goalStore.getById(id).status === 'blocked' && !!c.goalStore.getById(id).pendingTxnId, 'a resposta que chega a tempo vale, mesmo que a espera acabe enquanto ela é lida', c.goalStore.getById(id).status);
        passarOTempo(40);
        c.goalStore.expireStale();
        assert(c.goalStore.getRetomavelDaSessao('telegram:ana')?.id === id, 'se vencer de novo, pode ser retomado de novo');
    }

    console.log('\n=== S567-4 — a ação aprovada passa do prazo ===');
    {
        const { c, id } = await ateAAprovacao();
        let soltar = () => {};
        const pausa = new Promise<void>(r => { soltar = r; });
        naAcao = () => pausa;
        passarOTempo(29);
        const sim = c.dizer('sim');
        await esperar(100);
        adiantado += 5 * MINUTO;
        c.goalStore.expireStale();   // o que a mensagem de qualquer conversa faz
        passarOTempo(31);            // e o fim da espera
        assert(c.goalStore.getById(id).status === 'blocked' && c.avisos.length === 0, 'o objetivo não vence com a ação rodando, nem avisa que parou', c.goalStore.getById(id).status);
        soltar();
        const { text } = await sim;
        assert(c.goalStore.getById(id).status === 'completed' && text !== 'Autorização processada.', 'o resultado é registrado e o objetivo conclui', text);
        assert(!c.goalStore.getById(id).acaoEmCurso, 'a marca da ação em curso sai com o resultado');
    }

    console.log('\n=== S567-5 — o processo cai no meio da ação aprovada ===');
    {
        const cair = async (opcoes: Parameters<typeof montar>[0] = {}) => {
            const { c, id } = await ateAAprovacao(opcoes);
            naAcao = () => new Promise(() => {});
            void c.dizer('sim');
            await esperar(100);
            naAcao = async () => {};
            const depois = c.reiniciar();
            depois.veredito = 'continuar';
            return { c: depois, id };
        };
        let { c, id } = await cair();
        const r = await c.dizer(CONTINUE);
        assert(vezes('s567_publicar') === 1 && c.objetivos()[0].id === id && !!c.objetivos()[0].pendingTxnId, 'a ação não é repetida sem aprovação nova', execucoes);
        assert(/começou .*antes de receber o resultado.*pode ter acontecido/.test(r.text), 'o pedido novo diz que ela já começou uma vez', r.text);
        ({ c, id } = await cair());
        c.veredito = 'continuar_com_mudanca';
        const comMudanca = await c.dizer('continue, mas confira o livro antes');
        assert(vezes('s567_publicar') === 1 && c.goalStore.getById(id).planGeneration > 0 && /pode ter acontecido/.test(comMudanca.text), 'depois de um replano, o pedido da mesma ação ainda avisa', comMudanca.text);
        // Rodada com modelo real (25/12/2026): a publicação saiu de dentro da etapa do agente, e o pedido novo não avisava.
        const opcoes = { plano: plano({ id: 'step_3', description: 'Publicar o relatório' }), agentePede: { tool: 's567_publicar', params: { alvo: 'mural' } as Record<string, unknown> } };
        ({ c, id } = await cair(opcoes));
        const doAgente = await c.dizer(CONTINUE);
        assert(vezes('s567_publicar') === 1 && /^⚠️ Atenção: a ação foi aprovada .*pode ter acontecido/.test(doAgente.text) && doAgente.text.includes('Posso usar'), 'o pedido feito dentro da etapa do agente também avisa', doAgente.text);
        ({ c, id } = await cair(opcoes));
        opcoes.agentePede.params = { alvo: 'outro mural' };
        const outraChamada = await c.dizer(CONTINUE);
        assert(/houve outra ação \(s567_publicar: \{"alvo":"mural"\}\).*pode ter acontecido/.test(outraChamada.text), 'e diz qual foi a ação, quando a que ele pede agora é outra', outraChamada.text);
        // A etapa interrompida termina sem repetir a ação, e a seguinte a pede escrita de outro jeito.
        const passos = JSON.parse(plano()).steps.slice(0, 2);
        const emDuas = { plano: JSON.stringify({ strategy: 'somar e publicar', steps: [...passos, { id: 'step_3', description: 'Somar' }, { id: 'step_4', description: 'Publicar o relatório' }] }), agentePede: { ...opcoes.agentePede, params: { alvo: 'mural' } as Record<string, unknown> } };
        ({ c, id } = await cair(emDuas));
        const g3 = c.goalStore.getById(id);
        c.goalStore.update(id, { currentPlan: g3.currentPlan.map((s: any) => s.id === 'step_3' ? { ...s, status: 'completed' } : s), attempts: g3.attempts } as any);
        c.goalStore.addAttempt(id, { id: 'a_sem', planStepId: 'step_3', toolName: 's567_publicar', args: { alvo: 'mural' }, result: 'failure', acaoAprovada: true, semResultado: true, planGeneration: g3.planGeneration ?? 0, error: 'a ação foi aprovada e começou, mas pode ter acontecido', durationMs: 0, executedAt: Date.now() });
        c.db.prepare('UPDATE goals SET acao_em_curso = NULL WHERE id = ?').run(id);
        emDuas.agentePede.params = { alvo: 'o mural' };
        const naOutraEtapa = await c.dizer(CONTINUE);
        assert(/houve outra ação \(s567_publicar: \{"alvo":"mural"\}\)/.test(naOutraEtapa.text), 'a etapa seguinte também avisa', naOutraEtapa.text);
        // Junção com o #138 e o #147: o aviso é parte do pedido, e o recibo do cancelamento conta tudo o que pode ter acontecido.
        const comSenha = { plano: plano({ id: 'step_3', description: 'Publicar o relatório' }), agentePede: { tool: 's567_publicar', params: { alvo: 'curl -u "ana:Senha-Ficticia-567" https://exemplo.test/mural' } as Record<string, unknown> } };
        ({ c, id } = await cair(comSenha));
        comSenha.agentePede.params = { alvo: 'outro mural' };
        const semSenha = await c.dizer(CONTINUE);
        assert(/houve outra ação \(s567_publicar: .*exemplo\.test/.test(semSenha.text) && !semSenha.text.includes('Senha-Ficticia-567'), 'o aviso não mostra a credencial da ação interrompida', semSenha.text);
        const { mensagem } = c.orq.cancelarTurno('telegram', 'ana');
        assert(/pode ter alterado algo:[^]*s567_publicar: .*exemplo\.test.*sem resultado/.test(mensagem) && !mensagem.includes('Senha-Ficticia-567'), 'cancelado depois de retomado, o recibo conta a ação interrompida', mensagem);
        // Fora do modo SAFE, só pede confirmação a chamada que apaga: a referência escrita no plano não apaga nada; o valor dela, sim.
        ({ c, id } = await cair());
        const gravado = c.goalStore.getById(id);
        c.goalStore.update(id, { currentPlan: gravado.currentPlan.map((e: any) => e.id === 'step_3' ? { ...e, toolName: 's567_apagar', toolArgs: { alvo: '{{step_1.output}}' } } : e) });
        permissionRegistry.setMode(OperationalMode.DEVELOPER, 's567');
        const resolvido = await c.dizer(CONTINUE);
        permissionRegistry.setMode(OperationalMode.SAFE, 's567');
        assert(vezes('s567_apagar') === 0 && !!c.goalStore.getById(id).pendingTxnId && !/Faço de novo/.test(resolvido.text), 'o que decide se haverá pedido são os argumentos resolvidos, como no portão', resolvido.text);
        ({ c, id } = await cair());
        permissionRegistry.setMode(OperationalMode.DEVELOPER, 's567');
        const semAprovacao = await c.dizer(CONTINUE);
        permissionRegistry.setMode(OperationalMode.SAFE, 's567');
        assert(vezes('s567_publicar') === 1 && /Faço de novo/.test(semAprovacao.text), 'num modo que não pede aprovação, pergunta antes de repetir', semAprovacao.text);
    }

    console.log('\n=== S567-6 — o processo reinicia enquanto o objetivo espera ===');
    {
        const { c, id } = await ateAAprovacao();
        const depois = c.reiniciar();
        assert(depois.goalStore.getById(id).completedAt > 0, 'o encerramento da partida guarda a hora do fim');
        depois.veredito = 'continuar';
        await depois.dizer(CONTINUE);
        assert(depois.objetivos().length === 1 && depois.objetivos()[0].id === id && vezes('s567_consultar') === 1, 'continua de onde parou', execucoes);
        const fonte = fs.readFileSync(path.join(process.cwd(), 'src/core/AgentController.ts'), 'utf8');
        assert(/for \(const g of orphanedGoals\) \{\s*this\.goalStore\.encerrarNaPartida\(g\.id\);/.test(fonte), 'a partida real encerra por aqui');
    }

    console.log('\n=== S567-7 — o que não pode ser retomado ===');
    {
        const fins: Array<[string, (c: Cena, id: string, pedido: string) => unknown]> = [
            ['cancelado', c => c.orq.cancelarTurno('telegram', 'ana')],
            ['recusado', (c, _id, pedido) => c.orq.abortGoalFromAuth(pedido)],
            ['substituído por outro pedido', (c, id) => c.goalStore.setStatus(id, 'abandoned')],
            ['em execução na queda', (c, id) => { c.goalStore.update(id, { status: 'executing', pendingTxnId: undefined }); c.goalStore.encerrarNaPartida(id); }],
            ['retomado e depois cancelado', (c, id) => { passarOTempo(40); c.goalStore.expireStale(); c.goalStore.reabrir(id, Date.now() + MINUTO); c.goalStore.setStatus(id, 'abandoned'); }],
        ];
        for (const [nome, encerrar] of fins) {
            const { c, id, pedido } = await ateAAprovacao();
            await encerrar(c, id, pedido);
            passarOTempo(40);
            c.goalStore.expireStale();
            c.veredito = 'continuar';
            await c.dizer(CONTINUE);
            assert(!c.classificacoes[c.classificacoes.length - 1].includes('[OBJETIVO PARADO') && ['abandoned', 'failed'].includes(c.goalStore.getById(id).status), `${nome}: não volta`);
            assert(c.avisos.length === (nome.startsWith('retomado') ? 1 : 0), `${nome}: nenhum aviso de que venceu`, c.avisos);
        }
        const { c, id } = await ateAAprovacao();
        passarOTempo(40);
        assert(!!c.goalStore.reabrir(id, Date.now() + MINUTO) && !c.goalStore.reabrir(id, Date.now() + MINUTO), 'dois pedidos ao mesmo tempo reabrem uma vez só');
    }

    console.log('\n=== S567-8 — uma mensagem sobre outro assunto, ou sem veredito, segue como nova ===');
    for (const veredito of ['nao', undefined, 'talvez']) {
        const { c, id } = await ateAAprovacao();
        passarOTempo(40);
        c.veredito = veredito;
        await c.dizer('crie um arquivo com a lista de compras');
        assert(c.objetivos().length === 2 && c.goalStore.getById(id).status === 'abandoned', `veredito ${veredito}: nasce outro objetivo e o parado fica como está`);
        assert(c.classificacoes[c.classificacoes.length - 1].includes('[OBJETIVO PARADO'), 'e quem decidiu foi o classificador, não um atalho');
        // Rodada com modelo real (25/12/2026): com a regra da pergunta junto, "pode continuar" virava mudança e replanejava.
        assert(!c.classificacoes[c.classificacoes.length - 1].includes(REGRA_DA_RESPOSTA), 'quem esperava aprovação não lê a regra da pergunta');
    }
    {
        const { c } = await ateAAprovacao();
        passarOTempo(40);
        c.veredito = 'continuar';
        const antes = c.classificacoes.length;
        await c.dizer(CONTINUE, 'beto');
        assert(!c.classificacoes.slice(antes).some(p => p.includes('[OBJETIVO PARADO')) && c.objetivos()[0].status === 'abandoned', 'o objetivo de uma conversa não aparece em outra');
    }

    console.log('\n=== S567-9 — o prazo da retomada: 7 dias de uso ===');
    for (const [dias, volta] of [[6, true], [7, false]] as const) {
        const { c, id } = await ateAAprovacao();
        passarOTempo(40);
        const g = c.goalStore.getById(id);
        const haDias = (n: number): Date => new Date(relogio() - n * 24 * 60 * MINUTO);
        for (let n = 1; n <= dias; n++) c.db.prepare('INSERT OR IGNORE INTO dias_de_uso (dia) VALUES (?)').run(dataLocal(haDias(n)));
        c.db.prepare('UPDATE goals SET parada = ? WHERE id = ?').run(JSON.stringify({ ...g.parada, venceuEm: haDias(30).getTime() }), id);
        c.veredito = 'continuar';
        await c.dizer(CONTINUE);
        assert((c.objetivos().length === 1) === volta, `depois de ${dias} dias de uso ${volta ? 'ainda continua' : 'é um pedido novo'}`);
    }

    console.log('\n=== S567-10 — um aviso, uma vez, quando vence ===');
    {
        const { c, id } = await ateAAprovacao();
        passarOTempo(20);
        assert(c.avisos.length === 0, 'antes do prazo, nada');
        adiantado += 11 * MINUTO;
        for (const [k, t] of [...temporizadores]) { temporizadores.delete(k); t.fn(); }
        assert(c.avisos.length === 1 && c.avisos[0].includes(PEDIDO) && /pedir para continuar/.test(c.avisos[0]), 'no prazo, um aviso que diz como continuar', c.avisos);
        assert(c.goalStore.getById(id).status === 'abandoned' && temporizadores.size === 0, 'o objetivo venceu e nada mais está agendado');
    }

    console.log('\n=== S567-11 — o valor sigiloso apagado do plano é pedido de novo ===');
    {
        const { c, id } = await ateAAprovacao({ plano: plano({ id: 'step_3', description: 'Digitar o código no campo', toolName: 's567_digitar', toolArgs: { value: 'codigo-de-exemplo' } }) });
        passarOTempo(40);
        assert(!JSON.stringify(c.db.prepare('SELECT * FROM goals').all()).includes('codigo-de-exemplo'), 'o valor não fica no banco');
        c.veredito = 'continuar';
        const r = await c.dizer(CONTINUE);
        const g = c.goalStore.getById(id);
        assert(/preciso de novo do valor/.test(r.text) && r.text.includes('Digitar o código no campo') && g.perguntaPendente === r.text && !g.pendingTxnId, 'pergunta o valor antes de rodar a etapa', r.text);
    }

    console.log('\n=== S567-12 — o que a etapa do agente lê depois da retomada ===');
    {
        const agora = Date.now();
        const base = { id: 'g', sessionKey: 'telegram:ana', planGeneration: 0, currentPlan: [
            { id: 'step_1', description: 'Consultar', toolName: 's567_consultar', toolArgs: {}, status: 'completed' }, { id: 'step_2', description: 'Publicar', status: 'pending' }] };
        const guardado = new ResultadosDeFerramenta(new Database(':memory:'));
        usarResultadosDeFerramenta(guardado);
        for (let n = 1; n <= 7; n++) (guardado as any).db.prepare('INSERT INTO dias_de_uso (dia) VALUES (?)').run(dataLocal(new Date(relogio() - n * 24 * 60 * MINUTO)));
        const vencido = { id: 'resultado:20200101-0123456789', tamanho: 5000, completo: true };
        const attempts = [
            { id: 'a1', planStepId: 'step_1', toolName: 's567_consultar', args: {}, result: 'success', output: 'x'.repeat(300), resultado: vencido, executedAt: agora - 9e6, durationMs: 1 },
            { id: 'a2', planStepId: 'step_2', toolName: 'agentloop', args: {}, result: 'failure', executedAt: agora - 8e6, durationMs: 1, subToolHistory: [{ seq: 1, tool: 's567_registrar', inputKey: 's567_registrar:{"n":1}', status: 'ok', saida: 'registro 17 criado' }] },
            { id: 'a3', planStepId: 'step_2', toolName: 's567_publicar', args: { alvo: 'mural' }, result: 'failure', acaoAprovada: true, semResultado: true, error: 'ela pode ter acontecido', executedAt: agora - 7e6, durationMs: 0 },
        ];
        const secao = (g: object): string => GoalExecutionLoop.secaoDoPlanoParaEtapa(g as any, base.currentPlan[1] as any, { saidasCompletas: new Map() } as any, 20_000);
        const lida = secao({ ...base, attempts, parada: { desde: agora - 7e6, venceuEm: agora - 5e6, retomadoEm: agora } });
        assert(/ficou parado, à espera do usuário, de .* até /.test(lida), 'há quanto tempo o objetivo parou');
        assert(lida.includes('o resto venceu e foi apagado'), 'o resultado vencido é dito como vencido', lida);
        assert(/COMEÇOU E NÃO TEVE RESULTADO[\s\S]*s567_publicar .*mural.*pode ter acontecido/.test(lida), 'a ação que começou e não teve resultado');
        assert(/ANTES DE O OBJETIVO PARAR — não repita\]\n {2}• s567_registrar.*registro 17 criado/.test(lida), 'o que a própria etapa já tinha feito');
        const refeita = secao({ ...base, parada: { desde: 1, venceuEm: 2, retomadoEm: 3 }, attempts: [...attempts, { ...attempts[2], id: 'a4', result: 'success', semResultado: undefined, error: undefined, output: 'publicado' }] });
        assert(!refeita.includes('NÃO TEVE RESULTADO'), 'depois de refeita com sucesso, o alerta sai');
        assert(!/ficou parado|NÃO TEVE RESULTADO|ANTES DE O OBJETIVO PARAR/.test(secao({ ...base, attempts: attempts.slice(0, 2) })), 'um objetivo que nunca parou lê o de sempre');
    }

    console.log(`\n${failed === 0 ? '✅' : '❌'} S567: ${passed} passou, ${failed} falhou`);
}
main().then(() => process.exit(failed === 0 ? 0 : 1)).catch(e => { console.error(e); process.exit(1); });
