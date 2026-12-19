/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S539 (18/12/2026): o marco novo sabe o que já foi feito.
 *
 * Rodada 4 com o Qwen4 (objetivo de construção, 7 marcos): o ajuste do roteiro criou o marco 6 "Garantir que o README.md
 * exista" depois de o marco 4 tê-lo criado (~3 min a mais). Duas lacunas de fato:
 *   1 — o prompt do plano e do replano mostrava só o marco atual e pedia "não repita os marcos concluídos" sem dizer quais;
 *       agora leva o roteiro inteiro, com o que está concluído marcado (blocoDoRoteiro).
 *   2 — "Arquivos já criados" no contexto do planejador vinha só de `write`/`edit` diretos com sucesso; o README escrito
 *       dentro de uma etapa do agente não aparecia. Agora a mesma fonte da evidência do juiz (producedArtifactPaths, com
 *       as tentativas parciais) e só o que existe em disco.
 *
 * Execução: npx ts-node src/__tests__/regression/S539_MarcoNovoSabeOQueJaExiste.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { GoalPlanner, blocoDoRoteiro } from '../../loop/GoalPlanner';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalStore } from '../../loop/GoalStore';
import { ToolRegistry } from '../../core/ToolRegistry';
import type { Goal, GoalAttempt } from '../../loop/GoalTypes';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}
async function quieto<T>(f: () => T | Promise<T>): Promise<T> {
    const [l, w, i] = [console.log, console.warn, console.info];
    console.log = console.warn = console.info = () => { /* silêncio */ };
    try { return await f(); } finally { console.log = l; console.warn = w; console.info = i; }
}

(globalThis as any).fetch = async () => { throw new Error('sem rede no teste'); };

const ROTEIRO = ['Criar o módulo de tarefas', 'Escrever os testes', 'Criar o README.md', 'Empacotar'];

function goalDeConstrucao(extra: Partial<Goal> = {}): Goal {
    const now = Date.now();
    return {
        id: 'g_s539', sessionKey: 'test:s539', conversationId: 'c', userIntent: 'faça uma lista de tarefas em Python', objective: 'Lista de tarefas',
        status: 'executing', currentPlan: [], attempts: [], blockers: [], toolsTried: [], strategiesTried: [], successCriteria: [],
        sentArtifacts: [], retryBudget: 3, replanBudget: 3, confidence: 0.9, requiresAuth: false, authorizationScope: [],
        createdAt: now, updatedAt: now, expiresAt: now + 3_600_000,
        isConstruction: true, roadmap: ROTEIRO, currentMilestoneIndex: 3, allowRoadmapAdjustment: true,
        ...extra,
    } as unknown as Goal;
}

async function main(): Promise<void> {
    console.log('\n=== S539-1 — o roteiro, com o que está concluído ===');
    {
        const bloco = blocoDoRoteiro(goalDeConstrucao());
        assert(/✓ concluído — Marco 1: Criar o módulo de tarefas/.test(bloco) && /✓ concluído — Marco 3: Criar o README\.md/.test(bloco), 'os marcos antes do atual saem como concluídos', bloco);
        assert(/👉 atual — Marco 4: Empacotar/.test(bloco), 'o atual marcado', bloco);
        assert(blocoDoRoteiro(goalDeConstrucao({ roadmap: [] })) === '', 'sem roteiro, nada é inventado');

        const prompts: string[] = [];
        const providerFactory = {
            chatWithFallback: async (m: Array<{ content?: unknown }>) => {
                prompts.push(m.map(x => String(x.content ?? '')).join('\n'));
                return { status: 'success', content: JSON.stringify({ steps: [{ id: 'step_1', description: 'Empacotar', toolName: 'write', toolArgs: { path: 'setup.py', content: 'x' } }], strategy: 's' }), attempts: [] };
            },
        } as any;
        const planner = new GoalPlanner(providerFactory, { findBlockerLessons: () => '', findHardConstraints: () => [], buildContextHint: () => '' } as any, async () => ({ isStub: false }) as any);
        await quieto(() => planner.plan(goalDeConstrucao(), '', '', 'Empacotar'));
        await quieto(() => planner.replan(goalDeConstrucao(), { kind: 'goal_incomplete', description: 'faltou', suggestedActions: [], detectedAt: Date.now() } as any, '', '', 'Empacotar'));
        const [doPlano, doReplano] = [prompts.find(p => p.includes('Decomponha')), prompts.find(p => p.includes('Proponha uma nova estratégia'))];
        assert(!!doPlano && doPlano.includes('✓ concluído — Marco 3: Criar o README.md'), 'plan(): o prompt leva o roteiro com os concluídos', doPlano?.slice(0, 400));
        assert(!!doReplano && doReplano.includes('✓ concluído — Marco 3: Criar o README.md'), 'replan(): o prompt leva o roteiro com os concluídos', doReplano?.slice(0, 400));
    }

    console.log('\n=== S539-2 — os arquivos já criados, inclusive pela etapa do agente ===');
    {
        const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 's539-'));
        const readme = path.join(pasta, 'README.md');
        const modulo = path.join(pasta, 'tarefas.py');
        const sumido = path.join(pasta, 'nunca_existiu.py');
        fs.writeFileSync(readme, '# Tarefas\n');
        fs.writeFileSync(modulo, 'print(1)\n');
        const tentativa = (extra: Partial<GoalAttempt>): GoalAttempt => ({ planStepId: 's', toolName: 'agentloop', args: {}, result: 'success', executedAt: Date.now(), ...extra } as unknown as GoalAttempt);
        const attempts = [
            tentativa({ toolName: 'agentloop', result: 'partial', subToolWrites: [readme] }),
            tentativa({ toolName: 'write', args: { path: modulo } }),
            tentativa({ toolName: 'agentloop', subToolWrites: [sumido] }),
            tentativa({ toolName: 'agentloop', result: 'failure', subToolWrites: [path.join(pasta, 'falhou.py')] }),
        ];
        assert(JSON.stringify(GoalExecutionLoop.producedArtifactPaths(attempts)) === JSON.stringify([modulo, sumido]), 'sem a opção: só as tentativas com sucesso (a evidência do juiz não muda)', GoalExecutionLoop.producedArtifactPaths(attempts));
        assert(GoalExecutionLoop.producedArtifactPaths(attempts, { incluirParciais: true }).includes(readme), 'com a opção: a escrita da tentativa parcial conta');

        const db = new (Database as any)(':memory:');
        const goalStore = new GoalStore(db);
        const loop = new GoalExecutionLoop(
            {} as any, goalStore, { getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {} } as any,
            { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [], findBlockerLessons: () => '', findToolFailures: () => [] } as any,
            ToolRegistry, {} as any, { getDatabase: () => db, semanticSearch: async () => [] } as any,
            { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as any,
        );
        const contexto: string = await quieto(() => (loop as any).contextualize(goalDeConstrucao({ attempts }), 1, undefined));
        const bloco = contexto.slice(contexto.indexOf('ESTADO ATUAL DO WORKSPACE'));
        assert(contexto.includes('ESTADO ATUAL DO WORKSPACE') && bloco.includes(readme), 'o README escrito pela etapa do agente (parcial) chega ao planejador', bloco.slice(0, 600));
        assert(bloco.includes(modulo), 'o write direto continua', bloco.slice(0, 600));
        assert(!bloco.includes(sumido) && !bloco.includes('falhou.py'), 'o que não existe em disco e a tentativa que falhou ficam de fora', bloco.slice(0, 600));
        fs.rmSync(pasta, { recursive: true, force: true });

        console.log('\n=== S539-3 — os critérios do marco novo só contam as tentativas do marco ===');
        // Code-review (18/12/2026): o envio do marco 1 cumpria o critério de entrega do marco 2 antes de o marco 2 enviar nada.
        const inicioDoMarco = Date.now();
        const envioDoMarco1 = tentativa({ toolName: 'send_document', args: { file_path: 'relatorio_v1.pdf' }, output: 'enviado', executedAt: inicioDoMarco - 60_000 });
        const criterio = { id: 'auto_delivery_send_document', description: 'Entrega confirmada via send_document', check: 'tool_succeeded', tool: 'send_document', status: 'pending' };
        const doMarco2 = (loop as any).evaluateCriteria(goalDeConstrucao({ userIntent: 'gere o relatório em PDF', attempts: [envioDoMarco1], successCriteria: [criterio] as any, marcoIniciadoEm: inicioDoMarco }));
        assert(doMarco2.updated[0].status !== 'met' && doMarco2.result !== 'all_met', 'o envio do marco anterior não cumpre o critério do marco novo', doMarco2.updated[0]);
        const envioDoMarco2 = tentativa({ toolName: 'send_document', args: { file_path: 'relatorio_v2.pdf' }, output: 'enviado', executedAt: inicioDoMarco + 1_000 });
        const depois = (loop as any).evaluateCriteria(goalDeConstrucao({ userIntent: 'gere o relatório em PDF', attempts: [envioDoMarco1, envioDoMarco2], successCriteria: [criterio] as any, marcoIniciadoEm: inicioDoMarco }));
        assert(depois.updated[0].status === 'met', 'o envio do próprio marco cumpre', depois.updated[0]);
        const semMarco = (loop as any).evaluateCriteria(goalDeConstrucao({ userIntent: 'gere o relatório em PDF', attempts: [envioDoMarco1], successCriteria: [criterio] as any }));
        assert(semMarco.updated[0].status === 'met', 'sem início de marco (1º marco, goal sem roteiro): todas as tentativas contam, como antes', semMarco.updated[0]);

        // O início do marco é gravado e lido pelo GoalStore (coluna nova; issue 035: campo aceito tem de ser gravado).
        const criado = goalStore.create(goalDeConstrucao({ id: 'g_s539_store', marcoIniciadoEm: 1234 }));
        assert(goalStore.getById(criado.id)?.marcoIniciadoEm === 1234, 'create grava o início do marco', goalStore.getById(criado.id)?.marcoIniciadoEm);
        goalStore.update(criado.id, { marcoIniciadoEm: 5678 });
        assert(goalStore.getById(criado.id)?.marcoIniciadoEm === 5678, 'update grava o início do marco');
        const loopSrc = fs.readFileSync(path.join(__dirname, '../../loop/GoalExecutionLoop.ts'), 'utf-8');
        assert(/currentMilestoneIndex: nextIndex,\s*currentPlan: enviosDoMarcoConcluido,\s*marcoIniciadoEm: Date\.now\(\),/.test(loopSrc), 'a troca de marco marca o início do marco novo');
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S539 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error('ERRO NÃO TRATADO:', e); process.exit(1); });
