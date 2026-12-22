/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S545 (Bug B v2: Goal Loop sem progresso e falhas repetidas)
 *
 * Cobre integralmente os critérios das ADRs 027, 047, 051 e 060:
 * - Teste A: Tarefas longas legítimas (>12 e >36 passos válidos) concluem normalmente (ADR-027).
 * - Teste B: Replanos consecutivos sem progresso líquido (inclusive variando texto de saída)
 *   param em STALL_DETECTION_WINDOW=2 sem bônus adaptativo; pesquisa sem arquivo com progresso
 *   real não sofre falso positivo.
 * - Teste C: subToolFailures contabilizadas respeitando ADR-047 (argumentosRecusados ignorado),
 *   reset por sucesso intermediário, isolamento entre ferramentas, caso misto sem adivinhação,
 *   pivot bem-sucedido pelo Planner sem aborto prematuro, e buildAttemptFactsBlock (ADR-060).
 * - Teste D: Orçamento de contexto derivado de tetoDoPrompt() sem limites fixos 6000/2500,
 *   com declaração explícita de corte (N de M caracteres) quando exceder a janela.
 *
 * Execução: npx ts-node src/__tests__/regression/S545_GoalLoopSemProgressoEFalhasRepetidas.test.ts
 */
import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { GOAL_LIMITS } from '../../loop/GoalLimits';
import { buildAttemptFactsBlock } from '../../loop/GoalPlanner';
import { StrategyDiversityGuard } from '../../shared/StrategyDiversityGuard';
import { makeLoop, makeGoal, channelContext } from './_fixtures/goalLoopHarness';
import type { Goal, PlanStep } from '../../shared/domainTypes';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) {
        console.log(`  ✅ ${msg}`);
        passed++;
    } else {
        console.error(`  ❌ FALHOU: ${msg}`, detail ?? '');
        failed++;
    }
}

function makeFakeGoalWithAttempts(
    attempts: Array<Omit<Goal['attempts'][number], 'durationMs'> & { durationMs?: number }>,
): Goal {
    return {
        id: 'goal_s545_v2',
        conversationId: 'conv_s545_v2',
        sessionKey: 'test:harness',
        userIntent: 'pesquisar dados e concluir tarefa',
        objective: 'pesquisar dados e concluir tarefa',
        status: 'executing',
        currentPlan: [],
        attempts: attempts.map(a => ({ durationMs: 1, ...a })),
        blockers: [],
        toolsTried: [],
        strategiesTried: [],
        successCriteria: [],
        requiresAuth: false,
        authorizationScope: 'safe' as any,
        retryBudget: 5,
        replanBudget: 5,
        confidence: 0.8,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        expiresAt: Date.now() + 600_000,
    };
}

async function main(): Promise<void> {
    permissionRegistry.setMode(OperationalMode.DEVELOPER, 'test-s545-v2', true);
    try {
        // ── TESTE A: Tarefa longa legítima (ADR-027) ─────────────────────────────────────────
        console.log('\n=== S545-A1 — Tarefa longa legítima (> MAX_CYCLES=12) conclui com sucesso ===');
        {
            const LONG_TOOL = '__s545_v2_long_15__';
            ToolRegistry.register({ name: LONG_TOOL, description: 'long ok', parameters: {}, execute: async () => ({ success: true, output: 'feito' }) });
            const { loop, goalStore } = makeLoop({ achieved: true, summary: '15 passos concluídos!' }, { formatoDoMotor: true });
            (loop as any).semanticValidator = { validate: async () => ({ result: 'relevant', confidence: 0.95, shouldDowngradeToPartial: false, shouldPromoteToConfidentSuccess: true }) };
            const steps: PlanStep[] = Array.from({ length: 15 }, (_, i) => ({
                id: `step_${i + 1}`,
                description: `passo legitimo ${i + 1}`,
                toolName: LONG_TOOL,
                toolArgs: {},
                status: 'pending' as const,
                fallbackSteps: [],
            }));
            const g = makeGoal(goalStore, steps);
            const res: any = await (loop as any).runLoop(g, channelContext, undefined, 0, 0);
            assert(res.success === true && goalStore.getById(g.id)?.status === 'completed',
                `15 passos válidos concluem normalmente (cycles=${res.totalCycles})`, res);
        }

        console.log('\n=== S545-A2 — Tarefa longa legítima (> 36 passos, sem teto global artificial) conclui com sucesso ===');
        {
            const VERY_LONG_TOOL = '__s545_v2_long_40__';
            ToolRegistry.register({ name: VERY_LONG_TOOL, description: 'very long ok', parameters: {}, execute: async () => ({ success: true, output: 'ok' }) });
            const { loop, goalStore } = makeLoop({ achieved: true, summary: '40 passos concluídos!' }, { formatoDoMotor: true });
            (loop as any).semanticValidator = { validate: async () => ({ result: 'relevant', confidence: 0.95, shouldDowngradeToPartial: false, shouldPromoteToConfidentSuccess: true }) };
            const steps: PlanStep[] = Array.from({ length: 40 }, (_, i) => ({
                id: `step_${i + 1}`,
                description: `etapa valida ${i + 1}`,
                toolName: VERY_LONG_TOOL,
                toolArgs: {},
                status: 'pending' as const,
                fallbackSteps: [],
            }));
            const g = makeGoal(goalStore, steps);
            const res: any = await (loop as any).runLoop(g, channelContext, undefined, 0, 0);
            assert(res.success === true && goalStore.getById(g.id)?.status === 'completed' && res.totalCycles >= 40,
                `40 passos válidos concluem sem teto fixo de 36 ciclos (cycles=${res.totalCycles})`, res);
        }

        // ── TESTE B: Travamento real vs progresso legítimo ───────────────────────────────────
        console.log('\n=== S545-B1 — Replanos sem progresso líquido param em STALL_DETECTION_WINDOW mesmo com saída variável ===');
        {
            let tick = 0;
            const TRIVIAL_TOOL = '__s545_v2_trivial__';
            const FAIL_TOOL = '__s545_v2_fail__';
            ToolRegistry.register({ name: TRIVIAL_TOOL, description: 'trivial', parameters: {}, execute: async () => ({ success: true, output: `ts=${++tick} rand=${Math.random()}` }) });
            ToolRegistry.register({ name: FAIL_TOOL, description: 'fail', parameters: {}, execute: async () => ({ success: false, output: '', error: `erro variável ${++tick}` }) });

            const events: string[] = [];
            const { loop, goalStore } = makeLoop({ achieved: false, reason: 'não concluído' });
            let replanIdx = 0;
            (loop as any).planner = {
                getModel: () => '',
                getAvailableSkills: () => [],
                setSkillContext: () => {},
                replan: async () => {
                    replanIdx++;
                    return {
                        strategy: `estrategia_nova_${replanIdx}_${Math.random()}`,
                        steps: [
                            { id: 'step_1', description: 'passo trivial repetido', toolName: TRIVIAL_TOOL, toolArgs: {}, status: 'pending', fallbackSteps: [] },
                            { id: 'step_2', description: 'passo que sempre falha', toolName: FAIL_TOOL, toolArgs: {}, status: 'pending', fallbackSteps: [] },
                        ],
                    };
                },
            };
            (loop as any).riskAnalyzer = { analyze: async (_g: any, p: any) => ({ blocked: false, planAdjusted: false, adjustedPlan: p, risks: [] }) };
            (loop as any).semanticValidator = { validate: async () => ({ result: 'relevant', confidence: 0.9, shouldDowngradeToPartial: false, shouldPromoteToConfidentSuccess: false }) };

            const g = makeGoal(goalStore, [
                { id: 'step_1', description: 'passo trivial', toolName: TRIVIAL_TOOL, toolArgs: {}, status: 'pending', fallbackSteps: [] },
                { id: 'step_2', description: 'passo que falha', toolName: FAIL_TOOL, toolArgs: {}, status: 'pending', fallbackSteps: [] },
            ], { replanBudget: 5, retryBudget: 1 });

            const res: any = await (loop as any).runLoop(g, channelContext, async (ev: any) => { events.push(ev.event); }, 0, 0);
            const finalGoal = goalStore.getById(g.id)!;
            assert(res.success === false && finalGoal.status === 'failed', 'goal em loop improdutivo encerra como failed', { success: res.success, status: finalGoal.status });
            assert(res.totalReplans < 5, `parou cedo por STALL_DETECTION_WINDOW=${GOAL_LIMITS.STALL_DETECTION_WINDOW} sem gastar replanBudget=5 (replans=${res.totalReplans})`, res);
            assert(/replanejamentos consecutivos sem progresso/i.test(res.finalOutput), 'diagnóstico explica parada por falta de progresso líquido', res.finalOutput);
            assert(events.includes('failed'), 'evento failed emitido via onProgress', events);
        }

        console.log('\n=== S545-B2 — Pesquisa sem arquivo que conclui nova etapa não sofre falso positivo de stall ===');
        {
            const RESEARCH_TOOL = '__s545_v2_research__';
            const FAIL_ONCE_TOOL = '__s545_v2_fail_once__';
            let failCount = 0;
            ToolRegistry.register({ name: RESEARCH_TOOL, description: 'research', parameters: {}, execute: async () => ({ success: true, output: 'achado textual sem arquivo' }) });
            ToolRegistry.register({
                name: FAIL_ONCE_TOOL,
                description: 'fail twice then ok',
                parameters: {},
                execute: async () => {
                    failCount++;
                    if (failCount <= 2) return { success: false, output: '', error: 'falha temporaria' };
                    return { success: true, output: 'pesquisa 2 concluida' };
                },
            });

            let valCalls = 0;
            const { loop, goalStore } = makeLoop({ achieved: true, summary: 'Pesquisa concluída!' });
            (loop as any).validateGoalCompletion = async () => {
                valCalls++;
                return valCalls >= 1 ? { achieved: true, summary: 'Pesquisa concluída!' } : { achieved: false, reason: 'falta etapa' };
            };
            let replanCount = 0;
            (loop as any).planner = {
                getModel: () => '',
                getAvailableSkills: () => [],
                setSkillContext: () => {},
                replan: async () => {
                    replanCount++;
                    return {
                        strategy: `pesquisa_etapa_${replanCount}_${Math.random()}`,
                        steps: replanCount === 1
                            ? [
                                { id: 'step_2', description: 'segunda pesquisa sem arquivo', toolName: RESEARCH_TOOL, toolArgs: {}, status: 'pending', fallbackSteps: [] },
                                { id: 'step_3', description: 'terceira pesquisa', toolName: FAIL_ONCE_TOOL, toolArgs: {}, status: 'pending', fallbackSteps: [] },
                            ]
                            : [
                                { id: 'step_3', description: 'terceira pesquisa corrigida', toolName: RESEARCH_TOOL, toolArgs: {}, status: 'pending', fallbackSteps: [] },
                            ],
                    };
                },
            };
            (loop as any).riskAnalyzer = { analyze: async (_g: any, p: any) => ({ blocked: false, planAdjusted: false, adjustedPlan: p, risks: [] }) };
            (loop as any).semanticValidator = { validate: async () => ({ result: 'relevant', confidence: 0.95, shouldDowngradeToPartial: false, shouldPromoteToConfidentSuccess: true }) };

            const g = makeGoal(goalStore, [
                { id: 'step_1', description: 'primeira pesquisa', toolName: RESEARCH_TOOL, toolArgs: {}, status: 'pending', fallbackSteps: [] },
                { id: 'step_2', description: 'segunda pesquisa', toolName: FAIL_ONCE_TOOL, toolArgs: {}, status: 'pending', fallbackSteps: [] },
            ], { replanBudget: 5, retryBudget: 1 });

            const res: any = await (loop as any).runLoop(g, channelContext, undefined, 0, 0);
            assert(res.success === true && goalStore.getById(g.id)?.status === 'completed',
                'objetivo de pesquisa sem arquivos que avança etapas conclui sem falso positivo de stall', res);
        }

        // ── TESTE C: Falha repetida de ferramenta (ADR-047 + pivot + ADR-060) ───────────────
        console.log('\n=== S545-C1 — StrategyDiversityGuard contabiliza subToolFailures com regras estritas e ADR-047 ===');
        {
            const gFail = makeFakeGoalWithAttempts([
                { id: 'a1', planStepId: 's1', toolName: 'agentloop', args: {}, result: 'partial', subToolCalls: ['web_search', 'read'], subToolFailures: [{ tool: 'web_search', error: '502' }, { tool: 'web_search', error: '502 dup' }], executedAt: 1 },
                { id: 'a2', planStepId: 's2', toolName: 'agentloop', args: {}, result: 'failure', subToolCalls: ['web_search'], subToolFailures: [{ tool: 'web_search', error: 'timeout' }], executedAt: 2 },
                { id: 'a3', planStepId: 's3', toolName: 'agentloop', args: {}, result: 'failure', subToolCalls: ['web_search'], subToolFailures: [{ tool: 'web_search', error: '503' }], executedAt: 3 },
            ]);
            const exhausted = StrategyDiversityGuard.extractExhaustedTools(gFail);
            assert(exhausted.includes('web_search') && !exhausted.includes('read'),
                'extractExhaustedTools inclui web_search e isola read que teve sucesso', exhausted);

            const repeated = StrategyDiversityGuard.summarizeRepeatedToolFailures(gFail, 3);
            assert(repeated.length === 1 && repeated[0].tool === 'web_search' && repeated[0].consecutiveFailures === 3,
                'deduplica dupla falha na mesma tentativa (3 tentativas = 3, não 4)', repeated);

            // Sucesso intermediário em subToolCalls sem falha reseta a sequência
            const gRec = makeFakeGoalWithAttempts([
                { id: 'a1', planStepId: 's1', toolName: 'agentloop', args: {}, result: 'failure', subToolCalls: ['web_search'], subToolFailures: [{ tool: 'web_search', error: '502' }], executedAt: 1 },
                { id: 'a2', planStepId: 's2', toolName: 'agentloop', args: {}, result: 'failure', subToolCalls: ['web_search'], subToolFailures: [{ tool: 'web_search', error: '502' }], executedAt: 2 },
                { id: 'a3', planStepId: 's3', toolName: 'agentloop', args: {}, result: 'success', subToolCalls: ['web_search'], subToolFailures: [], executedAt: 3 },
                { id: 'a4', planStepId: 's4', toolName: 'agentloop', args: {}, result: 'failure', subToolCalls: ['web_search'], subToolFailures: [{ tool: 'web_search', error: '503' }], executedAt: 4 },
            ]);
            assert(StrategyDiversityGuard.summarizeRepeatedToolFailures(gRec, 2).length === 0,
                'sucesso intermediário em subToolCalls reseta contagem consecutiva');

            // Caso misto intra-tentativa (2 calls, 1 falha): não adivinha ordem (não reseta nem soma)
            const gMixed = makeFakeGoalWithAttempts([
                { id: 'a1', planStepId: 's1', toolName: 'agentloop', args: {}, result: 'failure', subToolCalls: ['web_search'], subToolFailures: [{ tool: 'web_search', error: '502' }], executedAt: 1 },
                { id: 'a2', planStepId: 's2', toolName: 'agentloop', args: {}, result: 'partial', subToolCalls: ['web_search', 'web_search'], subToolFailures: [{ tool: 'web_search', error: '502' }], executedAt: 2 },
            ]);
            assert(StrategyDiversityGuard.summarizeRepeatedToolFailures(gMixed, 2).length === 0,
                'caso misto intra-tentativa não soma falha consecutiva por adivinhação');

            // ADR-047: argumentosRecusados não conta como falha
            const gRefused = makeFakeGoalWithAttempts([
                { id: 'a1', planStepId: 's1', toolName: 'exec_command', args: {}, result: 'failure', argumentosRecusados: true, executedAt: 1 },
                { id: 'a2', planStepId: 's1', toolName: 'exec_command', args: {}, result: 'failure', argumentosRecusados: true, executedAt: 2 },
                { id: 'a3', planStepId: 's1', toolName: 'exec_command', args: {}, result: 'failure', argumentosRecusados: true, executedAt: 3 },
            ]);
            assert(StrategyDiversityGuard.extractExhaustedTools(gRefused).length === 0
                && StrategyDiversityGuard.summarizeRepeatedToolFailures(gRefused, 2).length === 0,
                'ADR-047 preservada: argumentosRecusados não alimenta falhas de ferramenta');
        }

        console.log('\n=== S545-C2 — Evidências chegam ao Planner (StrategyDiversityGuard + buildAttemptFactsBlock) ===');
        {
            const gFacts = makeFakeGoalWithAttempts([
                { id: 'a1', planStepId: 's1', toolName: 'agentloop', args: {}, result: 'failure', error: 'falha no passo', subToolCalls: ['web_search'], subToolFailures: [{ tool: 'web_search', error: 'SearXNG 502' }], executedAt: 1 },
                { id: 'a2', planStepId: 's2', toolName: 'agentloop', args: {}, result: 'failure', error: 'falha no passo', subToolCalls: ['web_search'], subToolFailures: [{ tool: 'web_search', error: 'SearXNG 503' }], executedAt: 2 },
            ]);
            const constraints = StrategyDiversityGuard.buildConstraints(gFacts);
            assert(constraints.exhaustedTools.includes('web_search') && /web_search \(2x seguidas.*SearXNG 503/.test(constraints.promptBlock),
                'StrategyDiversityGuard.buildConstraints inclui sub-falhas consecutivas e último erro como fato', constraints.promptBlock);

            const factsBlock = buildAttemptFactsBlock(gFacts.attempts);
            assert(/sub-falhas: web_search \(SearXNG 503\)/.test(factsBlock),
                'buildAttemptFactsBlock inclui subToolFailures para REPLAN_FACTS', factsBlock);
        }

        console.log('\n=== S545-C3 — Planner pivota após 3 falhas consecutivas de ferramenta sem aborto prematuro ===');
        {
            const BAD_TOOL = '__s545_v2_bad_tool__';
            const GOOD_ALT_TOOL = '__s545_v2_good_alt__';
            ToolRegistry.register({ name: BAD_TOOL, description: 'bad', parameters: {}, execute: async () => ({ success: false, output: '', error: '502 down' }) });
            ToolRegistry.register({ name: GOOD_ALT_TOOL, description: 'alt ok', parameters: {}, execute: async () => ({ success: true, output: 'resolvido por alternativa' }) });

            const { loop, goalStore } = makeLoop({ achieved: true, summary: 'Concluído após pivot!' }, { formatoDoMotor: true });
            let sawExhaustedInDiversity = false;
            (loop as any).planner = {
                getModel: () => '',
                getAvailableSkills: () => [],
                setSkillContext: () => {},
                replan: async (goal: Goal) => {
                    const c = StrategyDiversityGuard.buildConstraints(goal);
                    if (c.exhaustedTools.includes(BAD_TOOL)) sawExhaustedInDiversity = true;
                    // Na primeira falha tenta BAD_TOOL outra vez; após acumular falhas pivota para GOOD_ALT_TOOL
                    const badCount = goal.attempts.filter(a => a.toolName === BAD_TOOL).length;
                    const chosen = badCount >= 3 ? GOOD_ALT_TOOL : BAD_TOOL;
                    return {
                        strategy: `pivot_${chosen}_${Math.random()}`,
                        steps: [{ id: 'step_p', description: `executar via ${chosen}`, toolName: chosen, toolArgs: {}, status: 'pending', fallbackSteps: [] }],
                    };
                },
            };
            (loop as any).riskAnalyzer = { analyze: async (_g: any, p: any) => ({ blocked: false, planAdjusted: false, adjustedPlan: p, risks: [] }) };
            (loop as any).semanticValidator = { validate: async () => ({ result: 'relevant', confidence: 0.95, shouldDowngradeToPartial: false, shouldPromoteToConfidentSuccess: true }) };

            const g = makeGoal(goalStore, [
                { id: 'step_1', description: 'tentar bad tool', toolName: BAD_TOOL, toolArgs: {}, status: 'pending', fallbackSteps: [] },
            ], {
                replanBudget: 5,
                retryBudget: 1,
                attempts: [
                    { id: 'pre1', planStepId: 's0', toolName: BAD_TOOL, args: {}, result: 'failure', error: '502 down', durationMs: 1, executedAt: 1 },
                    { id: 'pre2', planStepId: 's0b', toolName: BAD_TOOL, args: {}, result: 'failure', error: '502 down', durationMs: 1, executedAt: 2 },
                ],
            });

            const res: any = await (loop as any).runLoop(g, channelContext, undefined, 0, 0);
            assert(res.success === true && goalStore.getById(g.id)?.status === 'completed' && sawExhaustedInDiversity,
                'objetivo conclui após pivot mesmo com ≥3 falhas da primeira ferramenta (sem hard break)', res);
        }

        // ── TESTE D: Orçamento de contexto derivado da janela medida (ADR-051) ───────────────
        console.log('\n=== S545-D1 — Contexto incremental deriva da janela medida e declara cortes ===');
        {
            const { loop, goalStore } = makeLoop({ achieved: true, summary: 'ok' });
            const manyAttempts: Goal['attempts'] = Array.from({ length: 12 }, (_, i) => ({
                id: `att_${i}`,
                planStepId: `s_${i}`,
                toolName: 'exec_command',
                args: { command: `cmd_${i}_${'x'.repeat(250)}` },
                result: 'success' as const,
                output: 'ok',
                durationMs: 1,
                executedAt: i,
            }));
            const bigGoal = makeGoal(goalStore, [], {
                attempts: manyAttempts,
                strategiesTried: Array.from({ length: 4 }, (_, i) => `strat_${i}_${'y'.repeat(1800)}`),
            });
            const bigState = {
                cognitiveContext: {
                    filesRead: Array.from({ length: 8 }, (_, i) => ({ path: `/ws/file_${i}_${'a'.repeat(400)}.ts`, summary: 'z'.repeat(500) })),
                    filesModified: [],
                    generatedArtifacts: [],
                    executedCommands: Array.from({ length: 5 }, (_, i) => `echo ${'c'.repeat(500)}_${i}`),
                    importantOutputs: [],
                    failedStrategies: [],
                },
                progressModel: { goalId: bigGoal.id, components: [], overallPercent: 0, updatedAt: Date.now() },
            };

            // Sem corte artificial em 6000 chars quando teto medido é amplo (ex: 30000 chars)
            const unbounded = (loop as any).buildIncrementalExecutionContext(
                bigGoal,
                { id: 's_cur', description: 'step atual', status: 'pending', fallbackSteps: [] },
                bigState,
                30_000,
                'medida (16384 tokens)',
            );
            assert(unbounded.length > 6000 && !/cortado pelo sistema/.test(unbounded),
                `contexto > 6000 chars preservado integralmente quando cabe na janela medida (len=${unbounded.length})`);

            // Quando excede teto medido menor (ex: 3500 chars), corta declarando N de M e origem
            const bounded = (loop as any).buildIncrementalExecutionContext(
                bigGoal,
                { id: 's_cur', description: 'step atual', status: 'pending', fallbackSteps: [] },
                bigState,
                3500,
                'medida (4096 tokens)',
            );
            assert(bounded.length <= 3500 && /cortado pelo sistema: exibindo primeiros \d+ de \d+ caracteres — teto derivado de medida \(4096 tokens\)/.test(bounded),
                `corte respeita teto medido e declara N de M + origem (len=${bounded.length})`, bounded.slice(-220));

            const tiny0 = (loop as any).buildIncrementalExecutionContext(
                bigGoal,
                { id: 's_cur', description: 'step atual', status: 'pending', fallbackSteps: [] },
                bigState,
                0,
                'medida (0)',
            );
            const tiny50 = (loop as any).buildIncrementalExecutionContext(
                bigGoal,
                { id: 's_cur', description: 'step atual', status: 'pending', fallbackSteps: [] },
                bigState,
                50,
                'medida (50)',
            );
            assert(tiny0.length === 0 && tiny50.length <= 50,
                `orçamento muito pequeno (0 e 50) nunca é ultrapassado (tiny0=${tiny0.length}, tiny50=${tiny50.length})`);
        }

        console.log('\n=== S545-D2 — priorFeedback > 2500 chars preservado sem truncamento fixo em contextualize() ===');
        {
            const { loop, goalStore } = makeLoop({ achieved: true, summary: 'ok' });
            const g = makeGoal(goalStore, []);
            const bigFeedback = `INICIO_${'F'.repeat(2800)}_MARCADOR_FINAL_PRESERVADO`;
            const ctx = await (loop as any).contextualize(g, 2, bigFeedback);
            assert(ctx.includes('MARCADOR_FINAL_PRESERVADO') && ctx.includes('INICIO_'),
                'contextualize preserva integralmente priorFeedback > 2500 chars sem corte fixo');
        }

        console.log('\n=== S545-D3 — dispatchAgentloopStep consulta tetoDeEntrada(MODEL_CHAT) e aplica ao prompt ===');
        {
            const prevModelChat = process.env.MODEL_CHAT;
            process.env.MODEL_CHAT = 'modelo-chat-especial-s545';
            try {
                const { loop, goalStore } = makeLoop({ achieved: true, summary: 'ok' });
                let modelPassedToTeto: string | undefined;
                let capturedPrompt = '';
                (loop as any).providerFactory.tetoDeEntrada = async (modelo?: string) => {
                    modelPassedToTeto = modelo;
                    return { chars: 2200, origem: 'medida (teste MODEL_CHAT)' };
                };
                (loop as any).agentLoop = {
                    process: async (_convId: string, prompt: string) => {
                        capturedPrompt = prompt;
                        return 'resposta executada';
                    },
                };
                const step1: PlanStep = { id: 's1', description: 'passo 1', toolName: 'read', toolArgs: { path: 'a.txt' }, status: 'completed', fallbackSteps: [] };
                const step2: PlanStep = { id: 's2', description: 'sintetizar resultado', status: 'pending', fallbackSteps: [] };
                const g = makeGoal(goalStore, [step1, step2], {
                    planGeneration: 0,
                    attempts: [{
                        id: 'a1',
                        planStepId: 's1',
                        planGeneration: 0,
                        toolName: 'read',
                        args: { path: 'a.txt' },
                        result: 'success',
                        output: 'Z'.repeat(3500),
                        durationMs: 1,
                        executedAt: 1,
                    }],
                });
                const state = {
                    cognitiveContext: { filesRead: [], filesModified: [], generatedArtifacts: [], executedCommands: [], importantOutputs: [], failedStrategies: [] },
                    progressModel: { goalId: g.id, components: [], overallPercent: 0, updatedAt: Date.now() },
                    saidasCompletas: new Map([['0:s1', 'Z'.repeat(3500)]]),
                };
                await (loop as any).dispatchAgentloopStep(
                    g, step2, channelContext, 1, state, Date.now(), new Map(), [],
                );
                assert(modelPassedToTeto === 'modelo-chat-especial-s545',
                    `tetoDeEntrada recebeu MODEL_CHAT (${modelPassedToTeto})`);
                assert(capturedPrompt.length <= 2200 && /cortado para caber: mostrando \d+ de 3500 caracteres/.test(capturedPrompt),
                    `prompt da etapa respeitou teto medido de 2200 chars e declarou corte (len=${capturedPrompt.length})`);
            } finally {
                if (prevModelChat === undefined) delete process.env.MODEL_CHAT;
                else process.env.MODEL_CHAT = prevModelChat;
            }
        }
    } finally {
        permissionRegistry.setMode(OperationalMode.SAFE, 'test-s545-v2-restore');
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S545 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    if (failed > 0) process.exitCode = 1;
}

main().catch(err => {
    console.error('S545 erro inesperado:', err);
    process.exitCode = 1;
});
