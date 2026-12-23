/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S558 (23/12/2026)
 * `retryBudget` conta REPETIÇÕES de etapa, não tentativas gravadas: o que deu certo e a pausa para aprovação não gastam nada.
 *
 * ORIGEM: rodadas reais em modo SAFE (PR #130). O juiz do passo recusava a resposta e o log mostrava `retryBudget=0` sem nenhuma
 * falha antes: a etapa não era repetida com o motivo da recusa, e o replano recomeçava o trabalho com aprovações novas.
 *
 * CAUSA: `GoalStore.addAttempt` descontava 1 de toda tentativa gravada. Cada aprovação dentro de uma etapa do agente grava duas
 * (o turno que parou e a ação aprovada), e cada etapa concluída grava uma. A repetição já era descontada, à parte, por
 * `handlePartialOutcome` — a que falhava pagava duas vezes.
 *
 * O que é real aqui: GoalExecutionLoop, GoalEvaluator e GoalStore. São falsos: o modelo, o planejador e os juízes.
 *
 * REGRESSÃO SE: aprovação ou etapa concluída voltar a gastar o orçamento; a repetição deixar de gastar; alguma etapa que nunca
 * dá certo passar a se repetir mais do que antes; o marco novo começar com o orçamento gasto pelo anterior.
 *
 * Execução: npx ts-node src/__tests__/regression/S558_OrcamentoContaRepeticaoNaoTentativa.test.ts
 */
import { ToolRegistry } from '../../core/ToolRegistry';
import { GOAL_LIMITS } from '../../loop/GoalLimits';
import { Goal, PlanStep } from '../../loop/GoalTypes';
import { makeLoop, makeGoal, channelContext } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const TETO = GOAL_LIMITS.MAX_RETRY_BUDGET;
const CERTA = 'O total das vendas é 98.0.';
const ERRADA = 'Li o arquivo relatorio.py inteiro.';
const PEDE = 'pede aprovação';
const etapa = (id: string, extra: Partial<PlanStep> = {}): PlanStep => ({ id, description: `Etapa ${id}`, status: 'pending', fallbackSteps: [], ...extra });

/** O que o modelo faz em cada turno: texto (resposta), PEDE (para numa aprovação) ou um objeto de resposta do AgentLoop. */
type Turno = string | Record<string, unknown>;

interface Rodada { goal: Goal; turnos: number; replanos: number; aprovacoes: number; descricoes: string[] }

/** Roda até o fim, aprovando o que for pedido. O juiz do passo recusa toda resposta igual a ERRADA. */
async function rodar(plano: PlanStep[], modelo: (turno: number) => Turno, over: Partial<Goal> = {}): Promise<Rodada> {
    const { loop, goalStore } = makeLoop({ achieved: true, summary: CERTA }, { formatoDoMotor: true });
    const l = loop as any;
    let turnos = 0, replanos = 0, aprovacoes = 0;
    const descricoes: string[] = [];
    l.agentLoop = { process: async (_c: string, prompt: string) => {
        descricoes.push(prompt);
        const r = modelo(++turnos);
        return r === PEDE ? { text: 'Posso rodar python relatorio.py?', options: [{ label: 'Sim', value: `auth:approve:txn_${turnos}` }] } : r;
    } };
    l.semanticValidator = { validate: async (_s: PlanStep, saida: string) => saida === ERRADA
        ? { result: 'mismatch', confidence: 0.95, reason: 'falta o total', shouldDowngradeToPartial: true, shouldPromoteToConfidentSuccess: false }
        : { result: 'match', confidence: 0.95, reason: 'ok', shouldDowngradeToPartial: false, shouldPromoteToConfidentSuccess: false } };
    l.planner.replan = async () => { replanos++; return { steps: [etapa('r1')], strategy: `outra ${replanos}` }; };

    const criado = makeGoal(goalStore, plano, { retryBudget: TETO, ...over });
    const escrever = process.stdout.write.bind(process.stdout);
    (process.stdout.write as unknown) = (): boolean => true;
    try {
        await l.runLoop(criado, channelContext, undefined, 0, 0);
        for (;;) {
            const goal = goalStore.getById(criado.id)!;
            if (goal.status !== 'blocked' || !goal.pendingTxnId || aprovacoes >= 10) return { goal, turnos, replanos, aprovacoes, descricoes };
            aprovacoes++;
            await loop.resumeGoal(goal, channelContext, 'TOTAL 98.0', undefined, undefined, undefined, undefined,
                { tool: 'exec_command', args: { command: `python relatorio.py ${aprovacoes}` }, pedidoId: goal.pendingTxnId } as any);
        }
    } finally { process.stdout.write = escrever; }
}

const resumo = (r: Rodada) => ({ status: r.goal.status, orcamento: r.goal.retryBudget, turnos: r.turnos, replanos: r.replanos, aprovacoes: r.aprovacoes, tentativas: r.goal.attempts.map(a => `${a.planStepId}:${a.toolName}:${a.result}`) });

async function main(): Promise<void> {
    ToolRegistry.register({ name: 's558_ok', description: 'x', parameters: {}, execute: async () => ({ success: true, output: 'feito' }) } as any);
    let quedas = 0;
    ToolRegistry.register({ name: 's558_rede', description: 'x', parameters: {}, execute: async () => { quedas++; return { success: false, output: '', error: 'connect ECONNREFUSED' }; } } as any);

    console.log('\n--- S558.1 — aprovações não gastam: a resposta recusada é repetida com o motivo, sem replano ---');
    {
        const r = await rodar([etapa('s1')], t => t <= 3 ? PEDE : t === 4 ? ERRADA : CERTA);
        assert(r.aprovacoes === 3 && r.replanos === 0 && r.turnos === 5 && r.goal.status === 'completed', '3 aprovações, 1 recusa do juiz: a etapa repete e termina', resumo(r));
        assert(r.descricoes[4]?.includes('falta o total') === true, 'a repetição recebe o motivo da recusa', r.descricoes[4]?.slice(0, 400));
        assert(r.goal.retryBudget === TETO - 1, 'só a repetição foi descontada', resumo(r));
        const semRecusa = await rodar([etapa('s1')], t => t <= 3 ? PEDE : CERTA);
        assert(semRecusa.goal.retryBudget === TETO && semRecusa.goal.status === 'completed', 'sem recusa: orçamento inteiro', resumo(semRecusa));
    }

    console.log('\n--- S558.2 — etapas concluídas não gastam, em qualquer modo ---');
    {
        const feitas = Array.from({ length: TETO }, (_, i) => etapa(`f${i}`, { toolName: 's558_ok', toolArgs: { n: i } }));
        const r = await rodar([...feitas, etapa('fim')], t => t === 1 ? ERRADA : CERTA);
        assert(r.replanos === 0 && r.turnos === 2 && r.goal.status === 'completed' && r.goal.retryBudget === TETO - 1, `${TETO} etapas certas antes: a recusa ainda permite repetir`, resumo(r));
    }

    console.log('\n--- S558.3 — a repetição gasta, e sem orçamento não se repete ---');
    {
        const r = await rodar([etapa('s1')], t => t === 1 ? ERRADA : CERTA, { retryBudget: 1 });
        assert(r.turnos === 2 && r.replanos === 0 && r.goal.retryBudget === 0, 'a última repetição leva o orçamento a 0', resumo(r));
        const duas = await rodar([etapa('s1'), etapa('s2')], t => t === 1 || t === 3 ? ERRADA : CERTA, { retryBudget: 1 });
        assert(duas.replanos === 1, 'gasto na 1ª etapa: a recusa da 2ª vai ao replano', resumo(duas));
    }

    console.log('\n--- S558.4 — o que nunca dá certo para no mesmo ponto de antes ---');
    {
        // Contagens medidas no código anterior à correção com o orçamento cheio: quem limita a repetição é a trava de cada etapa.
        const um = { replanBudget: 1 };
        const recusada = await rodar([etapa('s1')], () => ERRADA, um);
        assert(recusada.goal.status === 'failed' && recusada.turnos === 4 && recusada.replanos === 1, 'juiz recusa sempre: 2 turnos por plano', resumo(recusada));
        const semProvedor = await rodar([etapa('s1')], () => ({ text: 'sem resposta', providerFailure: { status: 'timeout' } }), um);
        assert(semProvedor.goal.status === 'failed' && semProvedor.turnos === 2, 'provedor mudo: 2 turnos', resumo(semProvedor));
        const naoConfirmada = await rodar([etapa('s1')], () => ({ text: 'x', groundingBlock: { state: 'NOT_SUPPORTED', unconfirmedClaims: [] } }), um);
        assert(naoConfirmada.goal.status === 'failed' && naoConfirmada.turnos === 4 && naoConfirmada.replanos === 1, 'verificação bloqueia sempre: 2 turnos por plano', resumo(naoConfirmada));
        quedas = 0;
        const rede = await rodar([etapa('s1', { toolName: 's558_rede', toolArgs: {} })], () => ERRADA, { replanBudget: 0 });
        assert(rede.goal.status === 'failed' && rede.goal.attempts.filter(a => a.toolName === 's558_rede').length === 2, 'ferramenta sem rede: 2 tentativas', { ...resumo(rede), quedas });
    }

    console.log('\n--- S558.5 — o marco novo começa com o orçamento inteiro ---');
    {
        const { loop, goalStore } = makeLoop({ achieved: true });
        const l = loop as any;
        l.contextualize = async () => '';
        l.planner.plan = async () => ({ steps: [etapa('m2')], strategy: 'marco 2' });
        const goal = makeGoal(goalStore, [etapa('m1', { status: 'completed' })], { isConstruction: true, roadmap: ['Marco 1', 'Marco 2'], currentMilestoneIndex: 0, retryBudget: 0 } as Partial<Goal>);
        const r = await l.runValidationAchievedPhase(goal, { achieved: true }, 1, 0, undefined, { saidasCompletas: new Map() }, channelContext, undefined, new Set<string>(), () => {});
        const depois = goalStore.getById(goal.id)!;
        assert(r.action === 'continueLoop' && depois.currentMilestoneIndex === 1 && depois.currentPlan[0]?.id === 'm2', 'o marco avançou com plano novo', depois.currentPlan);
        assert(depois.retryBudget === TETO, 'repetições do marco concluído não contam no novo', depois.retryBudget);
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S558 RESULTADO: ${passed} passou | ${failed} falhou`);
    if (failed > 0) process.exit(1);
}

main().catch(err => { console.error('ERRO NÃO TRATADO:', err); process.exit(1); });
