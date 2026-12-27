/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S580 (26/12/2026)
 *
 * Qual etapa está em andamento tem uma resposta só (`etapaDaVez`), usada pelo loop, pela retomada depois da aprovação,
 * pelo relato de progresso e pelo contrato público (`trabalho.etapas[].estado`).
 *
 * ORIGEM: conferência real do painel (S577). O loop deixa os envios (`send_document`, `send_audio`) para o fim, mas os
 * outros pegavam o primeiro passo pendente. Com um envio planejado antes da ação aprovada, a retomada dava o ENVIO como
 * concluído com a saída do comando: o documento não era entregue e o comando rodava de novo. E nenhuma etapa aparecia
 * como `executando` no contrato, porque o loop nunca grava esse estado.
 *
 * Execução: npx ts-node src/__tests__/regression/S580_EtapaEmAndamento.test.ts
 */
import Database from 'better-sqlite3';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalStore } from '../../loop/GoalStore';
import { ToolRegistry } from '../../core/ToolRegistry';
import { avaliarRelatoDeProgresso } from '../../loop/relatoDeProgresso';
import { projetarTrabalho } from '../../shared/contratoDoTurno';
import type { Goal, PlanStep } from '../../shared/domainTypes';
import { fakeProviderFactory, channelContext } from './_fixtures/goalLoopHarness';

let passed = 0, failed = 0;
function assert(condition: boolean, message: string, detail?: unknown): void {
    if (condition) { console.log(`  ✅ ${message}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${message}`, detail ?? ''); failed++; }
}
const passo = (id: string, toolName?: string, status: PlanStep['status'] = 'pending'): PlanStep =>
    ({ id, description: `Etapa ${id}`, resumoParaOUsuario: `Resumo de ${id}`, toolName, toolArgs: {}, status, fallbackSteps: [] }) as PlanStep;
/** O caso real: o envio vem antes do comando no plano. */
const planoComEnvioAntes = () => [passo('pronto', 'read', 'completed'), passo('envio', 'send_document'), passo('comando', 'exec_command'), passo('conta')];

async function retomar(falha?: { error: string }): Promise<Goal> {
    const db = new (Database as any)(':memory:');
    const store = new GoalStore(db);
    const planner = { getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {}, replan: async () => ({ steps: [], strategy: 'n/a' }) } as any;
    const loop = new GoalExecutionLoop({} as any, store, planner,
        { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [] } as any, ToolRegistry, fakeProviderFactory({}), { getDatabase: () => db } as any,
        { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as any);
    const goal = store.create({
        sessionKey: 'web:s580', conversationId: 's580', userIntent: 'pedido', objective: 'pedido', status: 'blocked', attempts: [], blockers: [],
        toolsTried: [], strategiesTried: [], successCriteria: [], sentArtifacts: [], retryBudget: 3, replanBudget: 5, confidence: 0.9,
        requiresAuth: true, pendingTxnId: 'txn_1', authorizationScope: [], expiresAt: Date.now() + 3_600_000, currentPlan: planoComEnvioAntes(),
    } as any);
    // Só a retomada: o que vem depois dela (o loop) é de outros testes.
    (loop as any).runLoop = async (g: Goal) => ({ goal: g });
    (loop as any).handleFailedOutcome = async () => ({ earlyReturn: true, result: {} });
    (loop as any).handleBlockedOutcome = async () => ({ earlyReturn: true, result: {} });
    await (loop as any).resumeGoal(goal, channelContext, 'SAIDA_DO_COMANDO', undefined, undefined, undefined, falha);
    return store.getById(goal.id)!;
}

async function main(): Promise<void> {
    console.log('\n=== S580-1 — a retomada depois da aprovação fecha a etapa que pediu, não o envio que vem antes ===');
    const ok = await retomar();
    const estado = (g: Goal, id: string) => g.currentPlan.find(s => s.id === id)?.status;
    assert(estado(ok, 'comando') === 'completed' && estado(ok, 'envio') === 'pending', 'aprovada e concluída: o comando termina e o envio continua por fazer', ok.currentPlan.map(s => [s.id, s.status]));
    assert(ok.attempts.every(a => a.planStepId === 'comando') && ok.attempts.length === 1, 'a tentativa registrada é do comando', ok.attempts.map(a => a.planStepId));
    const mal = await retomar({ error: 'exit code 1' });
    assert(mal.attempts.length === 1 && mal.attempts[0].planStepId === 'comando' && mal.attempts[0].toolName === 'exec_command', 'aprovada e com falha: a falha é do comando', mal.attempts);

    console.log('\n=== S580-2 — o relato de progresso diz a mesma etapa ===');
    const g = { status: 'executing', currentPlan: planoComEnvioAntes(), attempts: [], planGeneration: 0, requiresAuth: false } as unknown as Goal;
    const relato = avaliarRelatoDeProgresso(g, 0, 0, 60_000);
    assert(relato.texto.includes('Agora: Resumo de comando') && relato.passoAtual.startsWith('comando:'), 'o comando, não o envio', relato);

    console.log('\n=== S580-3 — o contrato público mostra a etapa em andamento ===');
    const estados = (goal: Partial<Goal>, acaoRodando?: boolean) => projetarTrabalho({ ...g, ...goal } as Goal, acaoRodando).etapas.map(e => e.estado).join();
    assert(estados({}) === 'concluida,pendente,executando,pendente', 'objetivo executando: a etapa da vez', estados({}));
    assert(estados({ status: 'blocked', pendingTxnId: 't' }, true) === 'concluida,pendente,executando,pendente', 'ação aprovada rodando: idem', estados({ status: 'blocked' }, true));
    for (const [nome, goal] of [['esperando a aprovação', { status: 'blocked', pendingTxnId: 't' }], ['esperando resposta', { status: 'blocked', perguntaPendente: 'qual?' }],
        ['replanejando', { status: 'replanning' }], ['falhou', { status: 'failed' }], ['cancelado', { status: 'abandoned' }]] as Array<[string, any]>) {
        assert(estados(goal) === 'concluida,pendente,pendente,pendente', `${nome}: nenhuma etapa em andamento`, estados(goal));
    }
    const soEnvio = { currentPlan: [passo('a', 'read', 'completed'), passo('e', 'send_document')] };
    assert(estados(soEnvio) === 'concluida,pendente', 'só falta o envio: ele espera a conferência, não está em andamento', estados(soEnvio));
    assert(estados({ ...soEnvio, status: 'blocked' }, true) === 'concluida,executando', 'mas o envio aprovado, rodando, está', estados({ ...soEnvio, status: 'blocked' }, true));
    assert(estados({ currentPlan: [] }) === '' && estados({ currentPlan: [passo('a', 'read', 'completed')] }) === 'concluida', 'sem plano ou sem pendência: nada inventado');

    console.log(`\nS580: ${passed} passaram, ${failed} falharam`);
    if (failed > 0) process.exit(1);
}
main().catch(err => { console.error('ERRO NÃO TRATADO:', err); process.exit(1); });
