/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S546 (Contratos internos do CognitiveKernelGate sem adapter externo)
 *
 * O projeto irmão `newclaw-kernel-adapter` está pausado intencionalmente. Este teste cobre
 * todos os contratos próprios de `src/loop/CognitiveKernelGate.ts` sem depender do pacote
 * externo e sem alterar a API de produção de `CognitiveKernelGate.ts`:
 *
 * - S546-1: Kill-switch (`COGNITIVE_KERNEL_ENABLED` ausente / 'false') nunca carrega nem chama o adapter.
 * - S546-2: Adapter ausente com `ENABLED=true` degrada graciosamente para `proceed` sem lançar e sem abrir circuito.
 * - S546-3: Modo sombra (`ENABLED=true`, `APPLY_DECISION=false`) roda o adapter mas sempre retorna `proceed`.
 * - S546-4: Todas as 4 ramificações de `efeito.acao` (`executar`, `pedir_mais_informacao`, `aguardar`, `escalar`) + `toGoalLike` (`precedente`).
 * - S546-5: Ação desconhecida retorna `proceed`.
 * - S546-6: Exceções em `process()` retornam `proceed` sem propagar e abrem o `CircuitBreaker` após 5 falhas consecutivas.
 * - S546-7: Após abertura do circuito, chamadas subsequentes retornam `proceed` sem invocar `process()`.
 *
 * Execução: npx ts-node src/__tests__/regression/S546_CognitiveKernelGate_ContratosSemAdapter.test.ts
 */
import Module from 'module';
import Database from 'better-sqlite3';
import { circuitRegistry } from '../../core/CircuitBreaker';
import { GoalStore } from '../../loop/GoalStore';
import type { Goal } from '../../loop/GoalTypes';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  ✅ ${msg}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${msg}`, detail ?? ''); failed++; }
}

function makeStore(): GoalStore {
    const db = new Database(':memory:');
    return new GoalStore(db as any);
}

function baseGoal(overrides: Partial<Goal> = {}): Goal {
    const now = Date.now();
    return {
        id: `goal_${now}_s546`,
        sessionKey: 'telegram:s546-user',
        conversationId: 'conv-s546',
        userIntent: 'executar tarefa de teste',
        objective: 'executar tarefa de teste',
        status: 'active',
        currentPlan: [],
        attempts: [],
        blockers: [],
        toolsTried: [],
        strategiesTried: [],
        successCriteria: [],
        retryBudget: 5,
        replanBudget: 3,
        confidence: 0.85,
        requiresAuth: false,
        authorizationScope: [],
        pendingTxnId: undefined,
        createdAt: now,
        updatedAt: now,
        expiresAt: now + 60_000,
        completedAt: undefined,
        isConstruction: false,
        sentArtifacts: [],
        ...overrides,
    } as Goal;
}

interface StubAdapterOptions {
    enabled?: string;
    applyDecision?: string;
    /** `null` simula pacote ausente (MODULE_NOT_FOUND); objeto fornece dublê de `newclaw-kernel-adapter`. */
    adapter: null | {
        paraEnvelope?: (goal: any) => unknown;
        process: (envelope: any) => { tipo: string; [k: string]: unknown };
        paraDominio?: (decisao: any) => { acao: string; [k: string]: unknown };
    };
}

async function comGateStubado(
    opts: StubAdapterOptions,
    fn: (
        gate: typeof import('../../loop/CognitiveKernelGate'),
        stats: { getRequireCount: () => number },
    ) => Promise<void>,
): Promise<void> {
    const prevEnabled = process.env.COGNITIVE_KERNEL_ENABLED;
    const prevApply = process.env.COGNITIVE_KERNEL_APPLY_DECISION;
    const gatePath = require.resolve('../../loop/CognitiveKernelGate');
    const originalLoad = (Module as any)._load;
    let requireCount = 0;

    if (opts.enabled === undefined) delete process.env.COGNITIVE_KERNEL_ENABLED;
    else process.env.COGNITIVE_KERNEL_ENABLED = opts.enabled;

    if (opts.applyDecision === undefined) delete process.env.COGNITIVE_KERNEL_APPLY_DECISION;
    else process.env.COGNITIVE_KERNEL_APPLY_DECISION = opts.applyDecision;

    circuitRegistry.getOrCreate({ name: 'cognitive-kernel' }).reset();
    delete require.cache[gatePath];

    (Module as any)._load = function (request: string, parent: unknown, isMain: boolean) {
        if (request === 'newclaw-kernel-adapter') {
            requireCount++;
            if (opts.adapter === null) {
                const err = new Error("Cannot find module 'newclaw-kernel-adapter'") as Error & { code?: string };
                err.code = 'MODULE_NOT_FOUND';
                throw err;
            }
            const adapterImpl = opts.adapter;
            return {
                goalAdapter: {
                    paraEnvelope: adapterImpl.paraEnvelope ?? ((g: unknown) => ({ envelope: g })),
                    paraDominio: adapterImpl.paraDominio ?? ((d: { tipo: string }) => ({ acao: d.tipo })),
                },
                goalKernelInstance: {
                    process: adapterImpl.process,
                },
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const gate = require(gatePath) as typeof import('../../loop/CognitiveKernelGate');
        await fn(gate, { getRequireCount: () => requireCount });
    } finally {
        (Module as any)._load = originalLoad;
        delete require.cache[gatePath];
        circuitRegistry.getOrCreate({ name: 'cognitive-kernel' }).reset();
        if (prevEnabled === undefined) delete process.env.COGNITIVE_KERNEL_ENABLED;
        else process.env.COGNITIVE_KERNEL_ENABLED = prevEnabled;
        if (prevApply === undefined) delete process.env.COGNITIVE_KERNEL_APPLY_DECISION;
        else process.env.COGNITIVE_KERNEL_APPLY_DECISION = prevApply;
    }
}

async function main(): Promise<void> {
    console.log('\n=== S546-1 — Kill-switch (ENABLED ausente e false) nunca carrega nem chama o adapter ===');
    for (const flag of [undefined, 'false']) {
        let processCalls = 0;
        await comGateStubado({
            enabled: flag,
            applyDecision: 'true',
            adapter: {
                process: () => { processCalls++; return { tipo: 'escalar' }; },
            },
        }, async (gate, stats) => {
            const store = makeStore();
            const res = await gate.avaliarGoal(baseGoal({ requiresAuth: true, isConstruction: true }), store);
            assert(res.action === 'proceed', `ENABLED=${String(flag)} retorna proceed`, res);
            assert(stats.getRequireCount() === 0 && processCalls === 0,
                `ENABLED=${String(flag)} nunca carrega nem chama adapter (require=${stats.getRequireCount()}, process=${processCalls})`);
        });
    }

    console.log('\n=== S546-2 — Adapter ausente com ENABLED=true degrada graciosamente sem abrir circuito ===');
    {
        await comGateStubado({
            enabled: 'true',
            applyDecision: 'true',
            adapter: null,
        }, async (gate, stats) => {
            const store = makeStore();
            const breaker = circuitRegistry.getOrCreate({ name: 'cognitive-kernel' });
            for (let i = 0; i < 6; i++) {
                const res = await gate.avaliarGoal(baseGoal(), store);
                assert(res.action === 'proceed', `chamada ${i + 1} com adapter ausente retorna proceed`, res);
            }
            assert(stats.getRequireCount() === 1, `tenta carregar o adapter apenas uma vez e memoriza null (count=${stats.getRequireCount()})`);
            assert(breaker.canExecute() === true && breaker.getMetrics().failureCount === 0,
                'adapter ausente não conta como falha no CircuitBreaker', breaker.getMetrics());
        });
    }

    console.log('\n=== S546-3 — Modo sombra (ENABLED=true, APPLY_DECISION=false) executa adapter mas retorna proceed ===');
    {
        let processCalls = 0;
        await comGateStubado({
            enabled: 'true',
            applyDecision: 'false',
            adapter: {
                process: () => { processCalls++; return { tipo: 'ESCALATE' }; },
                paraDominio: () => ({ acao: 'escalar' }),
            },
        }, async (gate) => {
            const store = makeStore();
            const res = await gate.avaliarGoal(baseGoal(), store);
            assert(processCalls === 1, `modo sombra executa process() (calls=${processCalls})`);
            assert(res.action === 'proceed', 'modo sombra sempre retorna {action: proceed} mesmo quando efeito=escalar', res);
        });
    }

    console.log('\n=== S546-4 — Mapeamento de todas as 4 ações + envio de precedente ao envelope ===');
    {
        let currentAcao = 'executar';
        let capturedEnvelopeInput: any = null;
        await comGateStubado({
            enabled: 'true',
            applyDecision: 'true',
            adapter: {
                paraEnvelope: (g) => { capturedEnvelopeInput = g; return { g }; },
                process: () => ({ tipo: currentAcao }),
                paraDominio: (d) => ({ acao: d.tipo }),
            },
        }, async (gate) => {
            const store = makeStore();
            const gPrev = store.create(baseGoal({ sessionKey: 'telegram:prec-test' }) as any);
            store.setStatus(gPrev.id, 'executing');
            store.update(gPrev.id, { status: 'completed' });

            const goal = baseGoal({
                sessionKey: 'telegram:prec-test',
                createdAt: gPrev.createdAt + 10_000,
                updatedAt: gPrev.createdAt + 10_000,
                expiresAt: gPrev.createdAt + 70_000,
            });

            currentAcao = 'executar';
            const r1 = await gate.avaliarGoal(goal, store);
            assert(r1.action === 'proceed', 'executar → proceed', r1);
            assert(capturedEnvelopeInput?.goalId === goal.id && capturedEnvelopeInput?.precedente?.completados === 1,
                'paraEnvelope recebe goalId e precedente real do GoalStore', capturedEnvelopeInput);

            currentAcao = 'pedir_mais_informacao';
            const r2 = await gate.avaliarGoal(goal, store);
            assert(r2.action === 'ask_info' && typeof r2.message === 'string' && r2.message.length > 0,
                'pedir_mais_informacao → ask_info com message', r2);

            currentAcao = 'aguardar';
            const r3 = await gate.avaliarGoal(goal, store);
            assert(r3.action === 'defer' && typeof r3.message === 'string' && r3.message.length > 0,
                'aguardar → defer com message', r3);

            currentAcao = 'escalar';
            const r4 = await gate.avaliarGoal(goal, store);
            assert(r4.action === 'escalate'
                && typeof r4.message === 'string' && r4.message.length > 0
                && Array.isArray(r4.authOptions) && r4.authOptions.length === 2
                && r4.authOptions.some(o => o.value === 'sim') && r4.authOptions.some(o => o.value === 'não'),
                'escalar → escalate com message e 2 authOptions (sim/não)', r4);
        });
    }

    console.log('\n=== S546-5 — Ação desconhecida retorna proceed ===');
    {
        await comGateStubado({
            enabled: 'true',
            applyDecision: 'true',
            adapter: {
                process: () => ({ tipo: 'acao_desconhecida' }),
                paraDominio: () => ({ acao: 'acao_desconhecida' }),
            },
        }, async (gate) => {
            const store = makeStore();
            const res = await gate.avaliarGoal(baseGoal(), store);
            assert(res.action === 'proceed', 'ação desconhecida faz fallback para proceed', res);
        });
    }

    console.log('\n=== S546-6 e S546-7 — Exceções, abertura do CircuitBreaker após 5 falhas e silêncio após abrir ===');
    {
        let processCalls = 0;
        await comGateStubado({
            enabled: 'true',
            applyDecision: 'true',
            adapter: {
                process: () => {
                    processCalls++;
                    throw new Error(`falha simulada ${processCalls}`);
                },
            },
        }, async (gate) => {
            const store = makeStore();
            const breaker = circuitRegistry.getOrCreate({ name: 'cognitive-kernel' });

            for (let i = 1; i <= 5; i++) {
                const res = await gate.avaliarGoal(baseGoal(), store);
                assert(res.action === 'proceed', `falha ${i}/5 nunca propaga e retorna proceed`, res);
            }
            assert(processCalls === 5, `process() chamado 5 vezes até atingir failureThreshold (calls=${processCalls})`);
            assert(breaker.canExecute() === false && breaker.getMetrics().state === 'open',
                'CircuitBreaker abre após 5 falhas consecutivas', breaker.getMetrics());

            // S546-7: chamadas subsequentes com circuito aberto não invocam process()
            const r6 = await gate.avaliarGoal(baseGoal(), store);
            const r7 = await gate.avaliarGoal(baseGoal(), store);
            assert(r6.action === 'proceed' && r7.action === 'proceed', 'com circuito aberto, chamadas retornam proceed', { r6, r7 });
            assert(processCalls === 5, `após abertura do circuito, process() não é mais chamado (calls=${processCalls})`);
        });
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S546 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
    console.error('S546 erro inesperado:', err);
    process.exitCode = 1;
});
