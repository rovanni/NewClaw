/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S508 (01/12/2026, ADR-047)
 *
 * Recusa de argumento no despacho (`validateToolArgs`) não é falha da ferramenta: nada rodou.
 *
 * ORIGEM: instância isolada, glm-5.3, 30/11/2026 (goal_1796088720826_i2c58). "Me avisa amanhã às 15h30 para ligar para o
 * contador": o `schedule` foi recusado duas vezes (campos inventados; `task_id` em texto). As duas recusas viraram
 * `tool_error`, foram gravadas na ReflectionMemory como falha do `schedule` (findHardConstraints: "falhou em 100%") e
 * contaram como "ferramenta esgotada" no StrategyDiversityGuard, que mandou trocar de sequência e sugeriu "script Python
 * inline". O replano foi para um script do Agendador de Tarefas do Windows (write → exec_command), parado pelo modo SAFE.
 *
 * Cobre as decisões da ADR-047: D1-a (recusa fora da ReflectionMemory), D2-a (blocker próprio, guarda conta só o que
 * rodou), D3-b (taxa de falha é evidência no plano E no replano, não poda; a poda de ambiente passa a valer), D5-b (sem
 * a tabela fixa de sugestões).
 *
 * REGRESSÃO SE: a recusa voltar a ser `tool_error`/gravada como falha; a poda por nome de ferramenta voltar; o plano
 * podado por fato de ambiente não chegar ao chamador; o replano não receber a evidência histórica; a sugestão fixa voltar.
 *
 * Execução: npx ts-node src/__tests__/regression/S508_RecusaDeArgumentoNaoEFalhaDaFerramenta.test.ts
 */
import Database from 'better-sqlite3';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalStore } from '../../loop/GoalStore';
import { GoalPlanner } from '../../loop/GoalPlanner';
import { RiskAnalyzer } from '../../loop/RiskAnalyzer';
import { ReflectionMemory } from '../../memory/ReflectionMemory';
import { ToolRegistry } from '../../core/ToolRegistry';
import { StrategyDiversityGuard } from '../../shared/StrategyDiversityGuard';
import { Goal, GoalAttempt, GoalBlocker, PlanStep } from '../../loop/GoalTypes';
import { fakeProviderFactory, makeGoal, emptyState, channelContext } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const AGENDADOR = 's508_agendador';
const QUEBRADA = 's508_quebrada';
let execucoesDoAgendador = 0;

function registrar(): void {
    const esquema = {
        type: 'object',
        properties: { time: { type: 'string', description: 'Horário' }, label: { type: 'string', description: 'Rótulo' } },
        required: ['time'],
    };
    try {
        ToolRegistry.register({
            name: AGENDADOR, description: 'agendador de teste', parameters: esquema,
            execute: async () => { execucoesDoAgendador++; return { success: true, output: 'agendado' }; },
        } as any);
    } catch { /* já registrada */ }
    try {
        ToolRegistry.register({
            name: QUEBRADA, description: 'ferramenta que roda e falha', parameters: esquema,
            execute: async () => ({ success: false, output: '', error: 'falha real ao executar' }),
        } as any);
    } catch { /* já registrada */ }
}

/** GoalExecutionLoop real com a ReflectionMemory REAL no mesmo banco (o harness padrão usa uma falsa). */
function montarLoop() {
    const db = new (Database as any)(':memory:');
    const goalStore = new GoalStore(db);
    const memoria = { getDatabase: () => db, semanticSearch: async () => [] } as any;
    const reflexao = new ReflectionMemory(memoria);
    const planner = {
        getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {},
        replan: async () => ({ steps: [], strategy: 'n/a' }),
    } as any;
    const loop = new GoalExecutionLoop(
        { process: async () => 'não deveria ser chamado' } as any, goalStore, planner, reflexao,
        ToolRegistry, fakeProviderFactory({ achieved: false }), memoria,
        { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as any,
    );
    return { loop, goalStore, reflexao, db };
}

/** Um ciclo: despacha o passo e trata o bloqueio como o laço faz. */
async function ciclo(loop: GoalExecutionLoop, goalStore: GoalStore, goalId: string, step: PlanStep) {
    const goal = goalStore.getById(goalId)!;
    const resultado = await (loop as any).executeStep(goal, step, channelContext, 1, emptyState(goalId));
    if (resultado.outcome === 'blocked' || resultado.outcome === 'failed') {
        await (loop as any).handleBlockedOutcome(goalStore.getById(goalId)!, step, resultado, 1, 0, undefined, emptyState(goalId), undefined);
    }
    return resultado;
}

function passo(tool: string, args: Record<string, unknown>): PlanStep {
    return { id: 'step_1', description: 'agendar o lembrete', toolName: tool, toolArgs: args, status: 'pending', fallbackSteps: [] } as PlanStep;
}

async function main(): Promise<void> {
    console.log('\n=== S508 — recusa de argumento não é falha da ferramenta (ADR-047) ===');
    registrar();

    console.log('\n[1] Duas recusas no despacho: blocker próprio, nada gravado na ReflectionMemory, guarda sem restrição');
    {
        const { loop, goalStore, reflexao, db } = montarLoop();
        const goal = makeGoal(goalStore, [passo(AGENDADOR, {})]);
        execucoesDoAgendador = 0;

        const r1 = await ciclo(loop, goalStore, goal.id, passo(AGENDADOR, { when: 'amanhã 15:30', title: 'contador' }));
        assert(execucoesDoAgendador === 0, 'a ferramenta NÃO foi executada na recusa', execucoesDoAgendador);
        assert(r1.blocker?.kind === 'invalid_args', `blocker é invalid_args, não tool_error (obtido: ${r1.blocker?.kind})`, r1.blocker);
        assert(/NÃO foi executada/.test(r1.blocker?.description ?? '') && /when/.test(r1.blocker?.description ?? ''),
            'a descrição diz que nada rodou e traz a mensagem inteira da recusa (o campo errado)', r1.blocker?.description);

        await ciclo(loop, goalStore, goal.id, passo(AGENDADOR, { time: '2026-12-01 15:30', task_id: 'x' }));
        const g = goalStore.getById(goal.id)!;
        assert(g.attempts.length === 2 && g.attempts.every(a => a.argumentosRecusados === true),
            'as duas tentativas ficam no goal marcadas como recusadas no despacho', g.attempts.map(a => a.argumentosRecusados));
        const gravadas = (db.prepare('SELECT COUNT(*) AS n FROM reflection_annotations WHERE tool_used = ?').get(AGENDADOR) as { n: number }).n;
        assert(gravadas === 0, `nenhum registro na ReflectionMemory para a ferramenta (obtido: ${gravadas})`);
        assert(reflexao.findHardConstraints([AGENDADOR]).length === 0, 'findHardConstraints não acusa a ferramenta', reflexao.findHardConstraints([AGENDADOR]));
        assert(StrategyDiversityGuard.extractExhaustedTools(g).length === 0, 'a ferramenta não está "esgotada"', StrategyDiversityGuard.extractExhaustedTools(g));
        const bloco = StrategyDiversityGuard.buildConstraints(g).promptBlock;
        assert(bloco === '', 'sem bloco de diversidade: a estratégia não foi testada', bloco);
        assert(StrategyDiversityGuard.isDiverse(g.currentPlan, g), 'o mesmo plano com os argumentos corrigidos não é tratado como repetição');
        db.close();
    }

    console.log('\n[2] Controle: duas falhas EXECUTADAS continuam sendo falha da ferramenta');
    {
        const { loop, goalStore, reflexao, db } = montarLoop();
        const goal = makeGoal(goalStore, [passo(QUEBRADA, { time: '15:30' })]);
        const r1 = await ciclo(loop, goalStore, goal.id, passo(QUEBRADA, { time: '15:30' }));
        await ciclo(loop, goalStore, goal.id, passo(QUEBRADA, { time: '16:30' }));
        assert(r1.blocker?.kind !== 'invalid_args', `falha executada não vira invalid_args (obtido: ${r1.blocker?.kind})`);
        const g = goalStore.getById(goal.id)!;
        assert(g.attempts.every(a => a.argumentosRecusados === undefined), 'tentativas executadas não têm a marca de recusa');
        const evidencia = reflexao.findHardConstraints([QUEBRADA]);
        assert(evidencia.length === 1, 'findHardConstraints acusa a ferramenta que falhou ao rodar', evidencia);
        assert(/falhou em 100% \(2\/2\)/.test(evidencia[0] ?? ''), 'o texto diz a taxa medida com a contagem', evidencia[0]);
        assert(StrategyDiversityGuard.extractExhaustedTools(g).includes(QUEBRADA), 'a ferramenta que falhou ao rodar 2x está esgotada');
        db.close();
    }

    console.log('\n[3] RiskAnalyzer: taxa de falha não poda (D3-b); fato de ambiente poda e chega ao chamador');
    {
        const db = new (Database as any)(':memory:');
        const reflexao = new ReflectionMemory({ getDatabase: () => db } as any);
        for (let i = 0; i < 2; i++) {
            reflexao.record({ userInput: 'x', intent: 'x', toolUsed: QUEBRADA, approved: false, reason: 'falha real', confidence: 0.5, outcome: 'failure', failureType: 'tool_error' });
        }
        const risco = new RiskAnalyzer(fakeProviderFactory({ achieved: false }), ToolRegistry, reflexao);
        const goal = { id: 'g508', objective: 'x', userIntent: 'x', attempts: [], blockers: [], currentPlan: [] } as unknown as Goal;
        const plano = [passo(QUEBRADA, { time: '15:30' })];
        const r = await risco.analyze(goal, plano);
        assert(r.blocked === false, 'o plano só com a ferramenta que falhou NÃO é bloqueado', r);
        assert(r.adjustedPlan.some(s => s.toolName === QUEBRADA), 'o passo continua no plano', r.adjustedPlan);
        assert(r.risks.some(x => /falhou em 100% \(2\/2\)/.test(x)), 'a taxa fica registrada como risco (log)', r.risks);

        const dbAmb = new (Database as any)(':memory:');
        const reflexaoAmb = new ReflectionMemory({ getDatabase: () => dbAmb } as any);
        for (let i = 0; i < 2; i++) {
            reflexaoAmb.record({ userInput: 'x', intent: 'x', toolUsed: 'exec_command', approved: false, reason: 'PEP 668', confidence: 0.5, outcome: 'failure', failureType: 'environment_limit' });
        }
        const riscoAmb = new RiskAnalyzer(fakeProviderFactory({ achieved: false }), ToolRegistry, reflexaoAmb);
        const planoAmb = [
            { id: 'step_1', description: 'instalar', toolName: 'exec_command', toolArgs: { command: 'pip install requests' }, status: 'pending', fallbackSteps: [] } as PlanStep,
            passo(AGENDADOR, { time: '15:30' }),
        ];
        const ra = await riscoAmb.analyze(goal, planoAmb);
        assert(ra.planAdjusted === true, 'a poda de ambiente marca planAdjusted (antes ficava só no log)', ra);
        assert(ra.adjustedPlan.length === 1 && ra.adjustedPlan[0].toolName === AGENDADOR, 'o passo com pip install saiu do plano entregue', ra.adjustedPlan);

        // Taxa de falha do exec_command cujo top_fix cita "pip install": é evidência, não fato de ambiente — não poda.
        const dbFix = new (Database as any)(':memory:');
        const reflexaoFix = new ReflectionMemory({ getDatabase: () => dbFix } as any);
        for (let i = 0; i < 2; i++) {
            reflexaoFix.record({ userInput: 'x', intent: 'x', toolUsed: 'exec_command', approved: false, reason: 'npm error E404', confidence: 0.5, outcome: 'failure', failureType: 'tool_error', suggestedFix: 'Instalar o pacote com pip install requests' });
        }
        const riscoFix = new RiskAnalyzer(fakeProviderFactory({ achieved: false }), ToolRegistry, reflexaoFix);
        const rf = await riscoFix.analyze(goal, planoAmb);
        assert(rf.blocked === false && rf.planAdjusted === false && rf.adjustedPlan.some(s => s.toolName === 'exec_command'),
            'top_fix citando "pip install" não poda nem bloqueia o passo', rf);
        assert(rf.risks.some(x => x.startsWith('[EVIDÊNCIA]')) && !rf.risks.some(x => x.startsWith('[CONSTRAINT]')),
            'a taxa sai rotulada como evidência, não como constraint', rf.risks);
        db.close(); dbAmb.close(); dbFix.close();
    }

    console.log('\n[4] Replano recebe a evidência histórica, mesmo com contexto de memória longo');
    {
        const prompts: string[] = [];
        const chat = async (messages: Array<{ content: string }>) => {
            prompts.push(messages[0]?.content ?? '');
            return { content: JSON.stringify({ steps: [{ id: 'step_1', description: 'p', toolName: AGENDADOR, toolArgs: { time: '15:30' } }], strategy: 's' }) };
        };
        const provider = {
            getProviderWithModel: () => ({ chat }),
            chatWithFallback: async (m: Array<{ content: string }>) => ({ status: 'success', content: (await chat(m)).content, attempts: [] }),
        } as any;
        const evidencia = `A ferramenta '${QUEBRADA}' falhou em 100% (2/2) das execuções dos últimos 7 dias nesta versão.`;
        const planner = new GoalPlanner(provider, { findBlockerLessons: () => '', findHardConstraints: () => [evidencia] } as any);
        const now = Date.now();
        const blocker: GoalBlocker = { kind: 'tool_error', toolName: QUEBRADA, description: 'falha real', suggestedActions: [], detectedAt: now };
        const goal = {
            id: 'g508r', sessionKey: 't', conversationId: 't', userIntent: 'Me avisa amanhã às 15h30', objective: 'lembrete', status: 'replanning',
            currentPlan: [], attempts: [] as GoalAttempt[], blockers: [blocker], toolsTried: [], strategiesTried: [], successCriteria: [], sentArtifacts: [],
            retryBudget: 3, replanBudget: 5, confidence: 0.9, requiresAuth: false, authorizationScope: [], createdAt: now, updatedAt: now, expiresAt: now + 3_600_000,
        } as unknown as Goal;
        await planner.replan(goal, blocker, 'memória '.repeat(500));
        const p = prompts[0] ?? '';
        assert(p.includes('EVIDÊNCIA HISTÓRICA') && p.includes(evidencia), 'o prompt do replano traz a evidência inteira, apesar do orçamento de memória', p.slice(0, 600));
    }

    console.log('\n[5] Guarda de diversidade: só fatos, sem a tabela de sugestões (D5-b)');
    {
        const falhaExec = (n: number): GoalAttempt => ({ id: `a${n}`, planStepId: 'step_1', toolName: 'exec_command', args: { command: `x${n}` }, result: 'failure', durationMs: 1, executedAt: n, planGeneration: 1 } as GoalAttempt);
        const g = {
            id: 'g508d', cycleFocus: '', strategiesTried: [], toolsTried: ['exec_command'], planGeneration: 1,
            currentPlan: [{ toolName: 'exec_command' }, { toolName: 'send_document' }], attempts: [falhaExec(1), falhaExec(2)],
        } as unknown as Goal;
        const bloco = StrategyDiversityGuard.buildConstraints(g).promptBlock;
        assert(/FALHARAM AO RODAR/.test(bloco) && bloco.includes('exec_command'), 'lista a ferramenta que falhou ao rodar', bloco);
        assert(!/SUGESTÃO|script Python|web_navigate/.test(bloco), 'nenhuma sugestão fixa por ferramenta', bloco);

        // Plano [write ✓, agendador recusado]: corrigir o argumento repete a sequência e não pode ser tratado como repetição.
        const parcial = {
            id: 'g508p', cycleFocus: '', strategiesTried: [], toolsTried: ['write', AGENDADOR], planGeneration: 2,
            currentPlan: [{ toolName: 'write' }, { toolName: AGENDADOR }],
            attempts: [
                { id: 'p1', planStepId: 'step_1', toolName: 'write', args: {}, result: 'success', durationMs: 1, executedAt: 1, planGeneration: 2 },
                { id: 'p2', planStepId: 'step_2', toolName: AGENDADOR, args: { when: 'x' }, result: 'failure', durationMs: 1, executedAt: 2, planGeneration: 2, argumentosRecusados: true },
            ],
        } as unknown as Goal;
        assert(StrategyDiversityGuard.isDiverse(parcial.currentPlan, parcial),
            'plano com um passo bom e outro recusado: a mesma sequência corrigida é aceita', StrategyDiversityGuard.extractUsedFingerprints(parcial));
    }

    console.log('\n[6] Ação aprovada que falha não é retomada como passo concluído');
    {
        const { loop, goalStore, db } = montarLoop();
        const goal = makeGoal(goalStore, [passo(QUEBRADA, { time: '15:30' })], { status: 'blocked', requiresAuth: true } as Partial<Goal>);
        await loop.resumeGoal(goal, channelContext, '', undefined, undefined, undefined, { error: 'Acesso negado ao Agendador' });
        const g = goalStore.getById(goal.id)!;
        const tentativa = g.attempts.find(a => a.toolName === QUEBRADA);
        assert(tentativa?.result === 'failure' && /Acesso negado/.test(tentativa?.error ?? ''), 'a falha vira tentativa failure com o erro real', g.attempts);
        assert(!g.attempts.some(a => a.toolName === QUEBRADA && a.result === 'success'), 'nenhuma tentativa de sucesso para a ação que falhou', g.attempts);
        const sucessos = (db.prepare('SELECT COUNT(*) AS n FROM reflection_annotations WHERE tool_used = ? AND approved = 1').get(QUEBRADA) as { n: number }).n;
        assert(sucessos === 0, `a ReflectionMemory não grava sucesso da ação que falhou (obtido: ${sucessos})`);
        assert(g.blockers.some(b => b.toolName === QUEBRADA && b.kind !== 'repeated_tool_call' && /Acesso negado/.test(b.description)),
            'a falha entra como blocker do goal, classificada pelo erro real (não como repetição do bloqueio de autorização)', g.blockers);
        db.close();
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S508 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
