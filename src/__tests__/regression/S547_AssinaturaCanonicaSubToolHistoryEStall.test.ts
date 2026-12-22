/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S547 (Assinatura canônica, subToolHistory cronológico e stall sem falso progresso)
 *
 * Cobre os 12 cenários obrigatórios definidos na revisão arquitetural:
 *  1. Objetos com chaves em ordens diferentes → mesma assinatura (`computeToolInputKey`).
 *  2. Arrays com ordens diferentes → assinaturas diferentes.
 *  3. Tipos diferentes (`1` vs `'1'`, `null` vs omitido, `Date`/`RegExp`, referência circular) → estável/distinto.
 *  4. `send_document` por `file_path` e argumentos `> 256` chars (SHA-1) preservados.
 *  5. Falha em `/endpoint-a` + sucesso em `/endpoint-b` + falha em `/endpoint-a` → 2 falhas consecutivas só para `/endpoint-a`.
 *  6. `isDiverse()` bloqueia repetição de `/endpoint-a` esgotado mesmo com `strategy` parafraseada, mas permite `/endpoint-b`.
 *  7. Recuperação externa: 1ª falha transitória seguida de sucesso + recuperação após `user_supplement` com evidência real.
 *  8. Novo `step.id` (`s1_r1`, `s1_r2`) e `step_diversity_fallback` sem efeito real → `STALL-DETECTED` após 2 replans.
 *  9. Duas chamadas iguais dentro do mesmo `AgentLoop` (e intercaladas) → `subToolHistoryFromTrace` preserva `seq: 1, 2` FIFO.
 * 10. `tool_call` sem `tool_result` → `status: 'incomplete'`, não conta como falha nem reseta falhas.
 * 11. Persistência/reload no SQLite (`GoalStore`) + compatibilidade com registros legados sem `subToolHistory`.
 * 12. Tarefa puramente informacional com replan legítimo → conclui com `success=true` sem falso stall.
 *
 * Execução: npx ts-node src/__tests__/regression/S547_AssinaturaCanonicaSubToolHistoryEStall.test.ts
 */
import Database from 'better-sqlite3';
import { computeToolInputKey } from '../../shared/computeToolInputKey';
import { StrategyDiversityGuard } from '../../shared/StrategyDiversityGuard';
import { GoalExecutionLoop, subToolHistoryFromTrace } from '../../loop/GoalExecutionLoop';
import { GoalStore } from '../../loop/GoalStore';
import { ToolRegistry } from '../../core/ToolRegistry';
import { ReflectionMemory } from '../../memory/ReflectionMemory';
import type { Goal, PlanStep, GoalAttempt } from '../../loop/GoalTypes';
import { vereditoConclusao, vereditoPasso, tipoDaPerguntaDoMotor, orcamentoDeTeste } from './_fixtures/veredito';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  ✅ ${msg}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${msg}`, detail ?? ''); failed++; }
}

async function quieto<T>(fn: () => Promise<T>): Promise<T> {
    const [l, w, i] = [console.log, console.warn, console.info];
    console.log = console.warn = console.info = () => {};
    try { return await fn(); }
    finally { console.log = l; console.warn = w; console.info = i; }
}

function makeGoal(overrides: Partial<Goal> = {}): Goal {
    const now = Date.now();
    return {
        id: `goal_${now}_s547`,
        sessionKey: 'test:s547',
        conversationId: 'conv-s547',
        userIntent: 'executar objetivo s547',
        objective: 'executar objetivo s547',
        status: 'active',
        currentPlan: [],
        attempts: [],
        blockers: [],
        toolsTried: [],
        strategiesTried: [],
        successCriteria: [],
        retryBudget: 3,
        replanBudget: 5,
        confidence: 0.9,
        requiresAuth: false,
        authorizationScope: [],
        createdAt: now,
        updatedAt: now,
        expiresAt: now + 60_000,
        planGeneration: 0,
        ...overrides,
    } as Goal;
}

const TOOL_FAIL_NEVER = '__s547_always_fail__';
const TOOL_RECOVER = '__s547_recover_after_first__';
const TOOL_SUPP = '__s547_recover_after_supplement__';

ToolRegistry.register({
    name: TOOL_FAIL_NEVER,
    description: 'Sempre falha (teste S547)',
    parameters: { type: 'object', properties: { q: { type: 'string' } } },
    execute: async () => ({ success: false, output: '', error: 'ECONNREFUSED' }),
});

let recoverCalls = 0;
ToolRegistry.register({
    name: TOOL_RECOVER,
    description: 'Falha na 1a tentativa e funciona na 2a',
    parameters: { type: 'object', properties: { url: { type: 'string' } } },
    execute: async () => {
        recoverCalls++;
        if (recoverCalls === 1) return { success: false, output: '', error: '503 Service Unavailable' };
        return { success: true, output: 'DADOS_RECUPERADOS_OK' };
    },
});

let suppServerRecovered = false;
ToolRegistry.register({
    name: TOOL_SUPP,
    description: 'Falha ate recuperacao sinalizada por suplemento',
    parameters: { type: 'object', properties: { url: { type: 'string' } } },
    execute: async () => {
        if (!suppServerRecovered) return { success: false, output: '', error: 'ECONNREFUSED' };
        return { success: true, output: 'SERVICO_RESTAURADO_OK' };
    },
});

async function main(): Promise<void> {
    console.log('\n=== S547-1/2/3/4 — Canonicalização determinística em computeToolInputKey ===');
    {
        const k1 = computeToolInputKey('api_request', { method: 'GET', url: 'https://a.test', headers: { b: 2, a: 1 } });
        const k2 = computeToolInputKey('api_request', { headers: { a: 1, b: 2 }, url: 'https://a.test', method: 'GET' });
        assert(k1 === k2, 'Cenário 1: objetos com chaves em ordens diferentes produzem a mesma assinatura', { k1, k2 });

        const a1 = computeToolInputKey('tool', { items: [1, 2, 3] });
        const a2 = computeToolInputKey('tool', { items: [3, 2, 1] });
        assert(a1 !== a2, 'Cenário 2: arrays com ordens diferentes geram assinaturas diferentes');

        const tNum = computeToolInputKey('tool', { v: 1 });
        const tStr = computeToolInputKey('tool', { v: '1' });
        const tNull = computeToolInputKey('tool', { v: null });
        const tUndef = computeToolInputKey('tool', { v: undefined });
        const tDate = computeToolInputKey('tool', { d: new Date('2026-12-21T00:00:00.000Z') });
        const tDateStr = computeToolInputKey('tool', { d: '2026-12-21T00:00:00.000Z' });
        const tRegex = computeToolInputKey('tool', { r: /abc/i });
        const circ: Record<string, unknown> = { a: 1 };
        circ.self = circ;
        const tCirc = computeToolInputKey('tool', circ);
        assert(tNum !== tStr, 'Cenário 3a: 1 !== "1"');
        assert(tNull !== tUndef, 'Cenário 3b: null !== undefined');
        assert(tDate !== tDateStr, 'Cenário 3c: Date !== string ISO');
        assert(tRegex.includes('RegExp'), 'Cenário 3d: RegExp preserva identidade de tipo');
        assert(tCirc.includes('[Circular]'), 'Cenário 3e: referência circular não lança exceção');

        const sd1 = computeToolInputKey('send_document', { file_path: 'relatorio.pdf', caption: 'A' });
        const sd2 = computeToolInputKey('send_document', { caption: 'B', file_path: 'relatorio.pdf' });
        assert(sd1 === 'send_document:relatorio.pdf' && sd1 === sd2, 'Cenário 4a: send_document preservado por file_path');

        const longPayloadA = { b: 'x'.repeat(300), a: 1 };
        const longPayloadB = { a: 1, b: 'x'.repeat(300) };
        const kl1 = computeToolInputKey('send_audio', longPayloadA);
        const kl2 = computeToolInputKey('send_audio', longPayloadB);
        assert(kl1.startsWith('send_audio:h:') && kl1.length === 'send_audio:h:'.length + 16 && kl1 === kl2,
            'Cenário 4b: argumentos > 256 chars geram SHA-1 canônico estável', { kl1, kl2 });
    }

    console.log('\n=== S547-5/6 — Falhas por inputKey e isDiverse preservando alternativa com args diferentes ===');
    {
        const goal = makeGoal({
            cycleFocus: 'consultar endpoint principal da api oficial',
            currentPlan: [{ id: 's1', description: 'a', toolName: 'api_request', toolArgs: { method: 'GET', url: 'https://api.test/endpoint-a' }, status: 'pending', fallbackSteps: [] }],
            attempts: [
                { id: 'a1', planStepId: 's1', toolName: 'api_request', args: { method: 'GET', url: 'https://api.test/endpoint-a' }, result: 'failure', error: '500 A', durationMs: 5, executedAt: 1 },
                { id: 'a2', planStepId: 's2', toolName: 'api_request', args: { method: 'GET', url: 'https://api.test/endpoint-b' }, result: 'success', output: 'ok B', durationMs: 5, executedAt: 2 },
                { id: 'a3', planStepId: 's1', toolName: 'api_request', args: { url: 'https://api.test/endpoint-a', method: 'GET' }, result: 'failure', error: '500 A2', durationMs: 5, executedAt: 3 },
            ],
        });

        const repeated = StrategyDiversityGuard.summarizeRepeatedToolFailures(goal, 2);
        const keyA = computeToolInputKey('api_request', { method: 'GET', url: 'https://api.test/endpoint-a' });
        assert(repeated.length === 1 && repeated[0].inputKey === keyA && repeated[0].consecutiveFailures === 2,
            'Cenário 5: sucesso em /endpoint-b não zera falhas consecutivas de /endpoint-a', repeated);

        const sameOpPlan: PlanStep[] = [{
            id: 's_new', description: 'tentar endpoint-a de novo', toolName: 'api_request',
            toolArgs: { url: 'https://api.test/endpoint-a', method: 'GET' }, status: 'pending', fallbackSteps: [],
        }];
        const altOpPlan: PlanStep[] = [{
            id: 's_alt', description: 'tentar endpoint-b alternativo', toolName: 'api_request',
            toolArgs: { method: 'GET', url: 'https://api.test/endpoint-b' }, status: 'pending', fallbackSteps: [],
        }];
        assert(StrategyDiversityGuard.isDiverse(sameOpPlan, goal, 'nova abordagem totalmente diferente para tentar') === false,
            'Cenário 6a: isDiverse bloqueia /endpoint-a esgotado mesmo com strategy parafraseada (overlap < 0.5)');
        assert(StrategyDiversityGuard.isDiverse(altOpPlan, goal, 'nova abordagem totalmente diferente para tentar') === true,
            'Cenário 6b: isDiverse permite api_request com argumento diferente (/endpoint-b)');
    }

    console.log('\n=== S547-9/10/11 — subToolHistory cronológico (FIFO), estado incomplete e reload SQLite ===');
    {
        const steps = [
            { type: 'tool_call', data: { tool: 'api_request', input: { url: '/a', method: 'GET' } } },
            { type: 'tool_call', data: { tool: 'api_request', input: { method: 'GET', url: '/a' } } },
            { type: 'tool_result', data: { tool: 'api_request', success: false, error: 'timeout 1' } },
            { type: 'tool_result', data: { tool: 'api_request', success: true, output: 'ok 2' } },
            { type: 'tool_call', data: { tool: 'read', input: { path: 'x.txt' } } }, // sem tool_result → incomplete
        ];
        const history = subToolHistoryFromTrace(steps);
        assert(history.length === 3
            && history[0].seq === 1 && history[0].status === 'error'
            && history[1].seq === 2 && history[1].status === 'ok'
            && history[0].inputKey === history[1].inputKey,
            'Cenário 9: duas chamadas iguais preservam ordem FIFO (seq 1=error, seq 2=ok) e mesma inputKey', history);
        assert(history[2].seq === 3 && history[2].tool === 'read' && history[2].status === 'incomplete',
            'Cenário 10a: chamada sem tool_result permanece incomplete', history[2]);

        const gSub = makeGoal({
            attempts: [{
                id: 'att_sub', planStepId: 's1', toolName: 'agentloop', args: {}, result: 'partial', durationMs: 10, executedAt: 100,
                subToolHistory: [
                    { seq: 1, tool: 'api_request', inputKey: 'api_request:{"url":"/x"}', status: 'error', error: 'e1' },
                    { seq: 2, tool: 'api_request', inputKey: 'api_request:{"url":"/x"}', status: 'incomplete' },
                    { seq: 3, tool: 'api_request', inputKey: 'api_request:{"url":"/x"}', status: 'error', error: 'e2' },
                ],
            }],
        });
        const repSub = StrategyDiversityGuard.summarizeRepeatedToolFailures(gSub, 2);
        assert(repSub.length === 1 && repSub[0].consecutiveFailures === 2,
            'Cenário 10b: entrada incomplete não conta como falha extra nem reseta sequência', repSub);

        // Reload SQLite + registro legado
        const db = new Database(':memory:');
        const store1 = new GoalStore(db as any);
        const created = store1.create(makeGoal({ id: undefined as any }) as any);
        const legacyAttempt: GoalAttempt = {
            id: 'att_legacy', planStepId: 's0', toolName: 'agentloop', args: {}, result: 'failure', durationMs: 5, executedAt: 50,
            subToolCalls: ['web_search', 'web_search'],
            subToolFailures: [{ tool: 'web_search', error: 'net1' }, { tool: 'web_search', error: 'net2' }],
        };
        store1.addAttempt(created.id, legacyAttempt);
        store1.addAttempt(created.id, {
            id: 'att_hist', planStepId: 's1', toolName: 'agentloop', args: {}, result: 'success', durationMs: 8, executedAt: 60,
            subToolHistory: history,
        });
        const store2 = new GoalStore(db as any);
        const reloaded = store2.getById(created.id)!;
        assert(reloaded.attempts.length === 2
            && reloaded.attempts[1].subToolHistory?.length === 3
            && reloaded.attempts[1].subToolHistory?.[2].status === 'incomplete',
            'Cenário 11a: subToolHistory sobrevive ao reload do SQLite intacto', reloaded.attempts[1]);
        const legacyRep = StrategyDiversityGuard.summarizeRepeatedToolFailures(
            makeGoal({ attempts: [reloaded.attempts[0], reloaded.attempts[0]] }), 2,
        );
        assert(legacyRep.length === 1 && legacyRep[0].tool === 'web_search',
            'Cenário 11b: registros legados sem subToolHistory continuam funcionando', legacyRep);
    }

    console.log('\n=== S547-7/8/12 — Fluxo real GoalExecutionLoop: recuperação externa, user_supplement, stall com step.id novo e informacional ===');
    {
        const makeLoop = (opts: {
            initialSteps: PlanStep[];
            replanSteps: (n: number) => PlanStep[];
            validatorOk: (n: number) => boolean;
            onStepDone?: (goalId: string, store: GoalStore, attemptCount: number) => void;
        }) => {
            const db = new Database(':memory:');
            const store = new GoalStore(db as any);
            const reflection = new ReflectionMemory({ getDatabase: () => db } as any);
            let valCalls = 0;
            let repCalls = 0;
            const pf: any = {
                chatWithFallback: async (msgs: any[]) => {
                    const tipo = tipoDaPerguntaDoMotor(msgs);
                    if (tipo === 'conclusao') {
                        valCalls++;
                        const ok = opts.validatorOk(valCalls);
                        return { content: vereditoConclusao(ok, ok ? { summary: 'concluído' } : { reason: 'pendente' }), status: 'success', provider: 'mock', model: 'mock', attempts: [] };
                    }
                    if (tipo === 'passo') {
                        return { content: vereditoPasso('relevant', 0.9, 'ok'), status: 'success', provider: 'mock', model: 'mock', attempts: [] };
                    }
                    return { content: '{"risks":[],"blocked":false,"planAdjusted":false}', status: 'success', provider: 'mock', model: 'mock', attempts: [] };
                },
                ...orcamentoDeTeste(),
                getBudgetAuxiliar: async () => orcamentoDeTeste(),
                tetoDeEntrada: async () => ({ tokens: 32768, chars: 90000, origem: 'mock' }),
            };
            const planner: any = {
                plan: async () => ({ steps: opts.initialSteps, strategy: 'estrategia inicial' }),
                replan: async () => { repCalls++; return { steps: opts.replanSteps(repCalls), strategy: `estrategia replan ${repCalls}` }; },
                getAvailableSkills: () => [],
                setSkillContext: () => {},
            };
            const agentLoop: any = {
                process: async () => ({ text: 'Resposta textual completa para o usuario.', response: 'Resposta textual completa para o usuario.', toolsUsed: [], toolFailures: [], traceSteps: [], success: true }),
            };
            const memory: any = { retrieve: async () => [], search: async () => [], semanticSearch: async () => [], getDatabase: () => db };
            const caseMemory: any = { backfillMissingEmbeddings: async () => 0, captureCaseShadow: async () => {}, buildCaseEvidenceHint: async () => '', findSimilarShadow: async () => [], findApplicableCasesShadow: async () => [], recordCase: async () => {}, captureIfEligible: async () => {} };
            const loop = new GoalExecutionLoop(agentLoop, store, planner, reflection, ToolRegistry, pf, memory, caseMemory);
            return { loop, store };
        };

        // Cenário 7a: 1a falha transitória seguida de recuperação externa -> conclui sem bloquear
        recoverCalls = 0;
        const c7a = makeLoop({
            initialSteps: [
                { id: 's1', description: 'consultar', toolName: TOOL_RECOVER, toolArgs: { url: 'https://svc/dados' }, status: 'pending', fallbackSteps: [] },
                { id: 's2', description: 'responder', status: 'pending', fallbackSteps: [] },
            ],
            replanSteps: () => [
                { id: 's1_retry', description: 'consultar apos recuperacao', toolName: TOOL_RECOVER, toolArgs: { url: 'https://svc/dados' }, status: 'pending', fallbackSteps: [] },
                { id: 's2_retry', description: 'responder', status: 'pending', fallbackSteps: [] },
            ],
            validatorOk: () => true,
        });
        const g7a = c7a.store.create(makeGoal({ id: undefined as any }) as any);
        const r7a = await quieto(() => c7a.loop.executeGoal(g7a, { channel: 'web', userId: 'u' } as any, undefined, 'information'));
        const f7a = c7a.store.getById(g7a.id)!;
        assert(r7a.success === true && f7a.attempts.filter(a => a.toolName === TOOL_RECOVER).length === 2,
            'Cenário 7a: 1a falha transitória + recuperação externa permite 2a tentativa e conclui', { success: r7a.success, attempts: f7a.attempts.map(a => a.result) });

        // Cenário 7b: 2 falhas idênticas + user_supplement explícito autoriza nova tentativa bem-sucedida
        suppServerRecovered = false;
        let injectedSupp = false;
        const c7b = makeLoop({
            initialSteps: [
                { id: 's1', description: 'consultar servico', toolName: TOOL_SUPP, toolArgs: { url: 'https://svc/ok' }, status: 'pending', fallbackSteps: [] },
                { id: 's2', description: 'responder', status: 'pending', fallbackSteps: [] },
            ],
            replanSteps: (n) => {
                if (n === 1) return [{ id: 's_wait', description: 'aguardar e responder', status: 'pending', fallbackSteps: [] }];
                return [
                    { id: 's1_after_supp', description: 'reconsultar apos aviso', toolName: TOOL_SUPP, toolArgs: { url: 'https://svc/ok' }, status: 'pending', fallbackSteps: [] },
                    { id: 's2_after_supp', description: 'responder', status: 'pending', fallbackSteps: [] },
                ];
            },
            validatorOk: () => suppServerRecovered,
        });
        const g7b = c7b.store.create(makeGoal({ id: undefined as any }) as any);
        const r7b = await quieto(() => c7b.loop.executeGoal(g7b, { channel: 'web', userId: 'u' } as any, async (ev) => {
            if (!injectedSupp && ev.event === 'replanning') {
                injectedSupp = true;
                suppServerRecovered = true;
                c7b.store.addSupplement(g7b.id, 'O serviço voltou ao ar agora, pode consultar de novo.');
            }
        }, 'information'));
        const f7b = c7b.store.getById(g7b.id)!;
        assert(r7b.success === true
            && f7b.blockers.some(b => b.kind === 'user_supplement')
            && f7b.attempts.some(a => a.toolName === TOOL_SUPP && a.result === 'success'),
            'Cenário 7b: 2 falhas + user_supplement registrado autoriza nova tentativa com sucesso', { success: r7b.success, blockers: f7b.blockers.map(b => b.kind) });

        // Cenário 8: novos step.id em cada replan sem progresso real disparam STALL-DETECTED antes de queimar replanBudget=5
        const c8 = makeLoop({
            initialSteps: [{ id: 's1', description: 'responder v0', status: 'pending', fallbackSteps: [] }],
            replanSteps: (n) => [{ id: `s1_r${n}_${Date.now()}`, description: `responder v${n}`, status: 'pending', fallbackSteps: [] }],
            validatorOk: () => false,
        });
        const g8 = c8.store.create(makeGoal({ id: undefined as any }) as any);
        const r8 = await quieto(() => c8.loop.executeGoal(g8, { channel: 'web', userId: 'u' } as any, undefined, 'information'));
        const f8 = c8.store.getById(g8.id)!;
        assert(r8.success === false && f8.replanBudget > 0 && r8.totalReplans < 5,
            'Cenário 8: novos step.id sem progresso real disparam STALL-DETECTED sem queimar replanBudget=5', { replans: r8.totalReplans, replanBudget: f8.replanBudget });

        // Cenário 12: tarefa puramente informacional com 1 replan legítimo conclui com sucesso sem falso stall
        const c12 = makeLoop({
            initialSteps: [{ id: 's1', description: 'tentativa inicial', status: 'pending', fallbackSteps: [] }],
            replanSteps: () => [{ id: 's1_r1', description: 'resposta completa refinada', status: 'pending', fallbackSteps: [] }],
            validatorOk: (n) => n >= 2,
        });
        const g12 = c12.store.create(makeGoal({ id: undefined as any }) as any);
        const r12 = await quieto(() => c12.loop.executeGoal(g12, { channel: 'web', userId: 'u' } as any, undefined, 'information'));
        assert(r12.success === true && r12.totalReplans === 1,
            'Cenário 12: tarefa informacional com replan legítimo conclui sem falso stall', r12);
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S547 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
    console.error('S547 erro inesperado:', err);
    process.exitCode = 1;
});
