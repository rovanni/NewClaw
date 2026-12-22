/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S534 (18/12/2026): os critérios de sucesso do planejador chegam ao objetivo, como evidência.
 *
 * Defeito: desde o 1º commit do laço (247c689, 29/05/2026) `GoalPlanner.plan()` e `replan()` liam os `successCriteria`
 * do JSON do plano (parsePlanResponse) e os descartavam — o trace real de 17/12 mostrava `"criteria":[]`.
 * Decisão da operadora (18/12): ligar "só como evidência". O atalho "tudo cumprido → concluído sem o juiz" continua só
 * para os critérios automáticos de entrega; os do planejador vão ao juiz de conclusão como fato.
 *
 *   1 — plan() e replan() devolvem os critérios que o planejador escreveu.
 *   2 — soCriteriosAutomaticos / blocoDosCriteriosDoPlano.
 *   3 — no laço real: critério do plano cumprido NÃO aprova sozinho; o juiz roda e recebe os critérios.
 *   4 — adjustedRoadmap (mesmo defeito): plan()/replan() o devolvem; aplicado sem quebrar o índice do marco atual.
 *
 * Execução: npx ts-node src/__tests__/regression/S534_CriteriosDoPlanoComoEvidencia.test.ts
 */
import Database from 'better-sqlite3';
import { GoalPlanner } from '../../loop/GoalPlanner';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalStore } from '../../loop/GoalStore';
import { ToolRegistry } from '../../core/ToolRegistry';
import { AUTO_DELIVERY_CRITERION_IDS } from '../../loop/planning/ensureDeliverySuccessCriteria';
import type { Goal, PlanStep, SuccessCriterion } from '../../loop/GoalTypes';
import { vereditoConclusao, vereditoPasso, tipoDaPerguntaDoMotor, orcamentoDeTeste } from './_fixtures/veredito';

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

const FERRAMENTA = '__s534_ferramenta__';
ToolRegistry.register({
    name: FERRAMENTA, description: 'Ferramenta de teste que sempre dá certo.', parameters: {},
    execute: async () => ({ success: true, output: 'playlist atualizada: 305 faixas' }),
});

const CRITERIOS_DO_PLANO = [
    { id: 'c1', description: 'A ferramenta de atualização rodou', check: 'tool_succeeded', tool: FERRAMENTA },
    { id: 'c2', description: 'A saída cita as 305 faixas', check: 'output_contains', tool: FERRAMENTA, value: '305 faixas' },
];

function planejador(resposta: Record<string, unknown>): GoalPlanner {
    const providerFactory = {
        chatWithFallback: async () => ({ status: 'success', content: JSON.stringify(resposta), attempts: [] }),
    } as any;
    return new GoalPlanner(providerFactory, { findBlockerLessons: () => '', findHardConstraints: () => [], buildContextHint: () => '' } as any, async () => ({ isStub: false }) as any);
}

function goalSimples(): Goal {
    const now = Date.now();
    return {
        id: 'g_s534', sessionKey: 'test:s534', conversationId: 'c', userIntent: 'atualiza a playlist', objective: 'Atualizar a playlist',
        status: 'planning', currentPlan: [], attempts: [], blockers: [], toolsTried: [], strategiesTried: [], successCriteria: [],
        sentArtifacts: [], retryBudget: 3, replanBudget: 3, confidence: 0.9, requiresAuth: false, authorizationScope: [],
        createdAt: now, updatedAt: now, expiresAt: now + 3_600_000,
    } as unknown as Goal;
}

const crit = (id: string, status: SuccessCriterion['status'], extra: Partial<SuccessCriterion> = {}): SuccessCriterion =>
    ({ id, description: `critério ${id}`, check: 'tool_succeeded', status, ...extra } as SuccessCriterion);

async function main(): Promise<void> {
    console.log('\n=== S534-1 — plan() e replan() devolvem os critérios do planejador ===');
    {
        const resposta = { steps: [{ id: 'step_1', description: 'Atualizar a playlist', toolName: FERRAMENTA, toolArgs: {} }], strategy: 's', successCriteria: CRITERIOS_DO_PLANO };
        const plano = await quieto(() => planejador(resposta).plan(goalSimples(), ''));
        assert(plano.successCriteria?.length === 2 && plano.successCriteria[1].value === '305 faixas' && plano.successCriteria[0].status === 'pending',
            'plan(): os 2 critérios chegam, conferidos pelo parse', plano.successCriteria);
        const replano = await quieto(() => planejador(resposta).replan(goalSimples(), { kind: 'goal_incomplete', description: 'faltou', suggestedActions: [], detectedAt: Date.now() } as any, ''));
        assert(replano.successCriteria?.length === 2, 'replan(): os critérios chegam', replano.successCriteria);
        const comRoadmap = { ...resposta, adjustedRoadmap: ['Instalar', 'Configurar', 'Testar'] };
        const pr = await quieto(() => planejador(comRoadmap).plan(goalSimples(), ''));
        assert(JSON.stringify(pr.adjustedRoadmap) === '["Instalar","Configurar","Testar"]', 'plan(): o roadmap ajustado chega', pr.adjustedRoadmap);
        const rr = await quieto(() => planejador(comRoadmap).replan(goalSimples(), { kind: 'goal_incomplete', description: 'faltou', suggestedActions: [], detectedAt: Date.now() } as any, ''));
        assert(rr.adjustedRoadmap?.length === 3, 'replan(): o roadmap ajustado chega', rr.adjustedRoadmap);
        assert(pr.adjustedRoadmap !== undefined && plano.adjustedRoadmap === undefined, 'sem roadmap no plano, nada é inventado', plano.adjustedRoadmap);
        const semCriterios = await quieto(() => planejador({ ...resposta, successCriteria: undefined }).plan(goalSimples(), ''));
        assert(semCriterios.successCriteria === undefined, 'sem critérios no plano, nada é inventado', semCriterios.successCriteria);
    }

    console.log('\n=== S534-2 — atalho só para os automáticos; os do plano viram fato para o juiz ===');
    {
        const auto = Object.values(AUTO_DELIVERY_CRITERION_IDS);
        assert(GoalExecutionLoop.soCriteriosAutomaticos([crit(auto[0], 'met'), crit(auto[1], 'met')]), 'só automáticos → atalho permitido');
        assert(!GoalExecutionLoop.soCriteriosAutomaticos([crit(auto[0], 'met'), crit('c1', 'met')]), 'com critério do plano → sem atalho');
        assert(GoalExecutionLoop.blocoDosCriteriosDoPlano([crit(auto[0], 'met')]) === '', 'sem critério do plano, sem bloco');
        const bloco = GoalExecutionLoop.blocoDosCriteriosDoPlano([
            crit(auto[0], 'met'),
            crit('c1', 'met', { description: 'A ferramenta rodou', tool: 'exec_command' }),
            crit('c2', 'pending', { description: 'A saída cita 305', check: 'output_contains', tool: 'exec_command', value: '305' }),
            crit('c3', 'unverifiable', { description: 'Existe uma resposta', check: 'response_produced' }),
        ]);
        assert(/CRITÉRIOS QUE O PLANO DECLAROU/.test(bloco) && /você decide/.test(bloco), 'o bloco diz que é fato e que o juiz decide', bloco);
        assert(bloco.includes('A ferramenta rodou [tool_succeeded exec_command: cumprido]'), 'cumprido', bloco);
        assert(bloco.includes('A saída cita 305 [output_contains exec_command "305": não cumprido]'), 'não cumprido, com o valor procurado', bloco);
        assert(bloco.includes('Existe uma resposta [response_produced: não verificável por checagem]'), 'não verificável', bloco);
        assert(!bloco.includes('critério ' + auto[0]), 'o automático não entra no bloco', bloco);
    }

    console.log('\n=== S534-3 — no laço real: critério do plano cumprido não aprova sozinho ===');
    {
        const juiz: string[] = [];
        const providerFactory = {
            chatWithFallback: async (msgs: Array<{ content?: unknown }>) => {
                const tipo = tipoDaPerguntaDoMotor(msgs);
                if (tipo === 'conclusao') { juiz.push(String(msgs[msgs.length - 1]?.content ?? '')); return { status: 'success', content: vereditoConclusao(true, { summary: 'Playlist atualizada com as 305 faixas.' }) }; }
                if (tipo === 'passo') return { status: 'success', content: vereditoPasso('relevant') };
                return { status: 'success', content: JSON.stringify({ achieved: true, summary: 'ok' }) };
            },
            getBudgetAuxiliar: orcamentoDeTeste, getProvider: () => undefined,
        } as any;
        const db = new (Database as any)(':memory:');
        const goalStore = new GoalStore(db);
        const planner = {
            getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {},
            plan: async () => ({
                steps: [{ id: 'stepA', description: 'Atualizar a playlist', toolName: FERRAMENTA, toolArgs: {}, status: 'pending', fallbackSteps: [] } as PlanStep],
                strategy: 'teste',
                successCriteria: CRITERIOS_DO_PLANO.map(c => ({ ...c, status: 'pending' })),
            }),
            replan: async () => ({ steps: [], strategy: 'n/a' }),
        } as any;
        const loop = new GoalExecutionLoop(
            {} as any, goalStore, planner,
            { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [], findBlockerLessons: () => '' } as any,
            ToolRegistry, providerFactory, { getDatabase: () => db } as any,
            { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as any,
        );
        const goal = goalStore.create({
            sessionKey: 'test:s534', conversationId: 'conv-s534', userIntent: 'atualiza a playlist', objective: 'Atualizar a playlist',
            status: 'executing', currentPlan: [], attempts: [], blockers: [], toolsTried: [], strategiesTried: [], successCriteria: [],
            sentArtifacts: [], retryBudget: 3, replanBudget: 0, confidence: 0.9, requiresAuth: false, authorizationScope: [],
            expiresAt: Date.now() + 3_600_000,
        } as Omit<Goal, 'id' | 'createdAt' | 'updatedAt'>);
        const r = await quieto(() => loop.executeGoal(goal, { channel: 'test', chatId: 'u' }, undefined));
        const gravado = goalStore.getById(goal.id)!;
        assert(gravado.successCriteria.some(c => c.id === 'c1') && gravado.successCriteria.some(c => c.id === 'c2'), 'os critérios do plano ficam gravados no objetivo', gravado.successCriteria);
        assert(gravado.successCriteria.filter(c => c.id === 'c1' || c.id === 'c2').every(c => c.status === 'met'), 'a checagem determinística os marca cumpridos', gravado.successCriteria);
        assert(juiz.length >= 1, 'mesmo com todos cumpridos, o juiz de conclusão roda (sem atalho)', juiz.length);
        assert(juiz.some(p => p.includes('CRITÉRIOS QUE O PLANO DECLAROU') && p.includes('A saída cita as 305 faixas [output_contains')), 'o juiz recebe os critérios com o resultado da checagem', juiz[0]?.slice(-800));
        assert(r.success === true, 'o objetivo conclui pelo veredito do juiz', r);
    }

    console.log('\n=== S534-4 — roadmap ajustado sem quebrar o marco atual ===');
    {
        const construcao = { isConstruction: true, roadmap: ['M1', 'M2', 'M3', 'M4'], currentMilestoneIndex: 2 };
        // O marco atual (M3) fica em primeiro: os passos da mesma resposta foram planejados para ele (code-review 18/12).
        assert(JSON.stringify(GoalExecutionLoop.roadmapAjustado(construcao, ['M3', 'M3b', 'M4b'])) === '["M1","M2","M3","M3b","M4b"]',
            'no meio: os concluídos ficam, os novos entram depois do atual', GoalExecutionLoop.roadmapAjustado(construcao, ['M3', 'M3b', 'M4b']));
        assert(JSON.stringify(GoalExecutionLoop.roadmapAjustado(construcao, ['M3b', 'M4b'])) === '["M1","M2","M3","M3b","M4b"]',
            'sem o atual na lista: ele entra em primeiro', GoalExecutionLoop.roadmapAjustado(construcao, ['M3b', 'M4b']));
        const reordenado = GoalExecutionLoop.roadmapAjustado(construcao, ['M4b', 'M3']);
        assert(JSON.stringify(reordenado) === '["M1","M2","M3","M4b"]' && reordenado?.[construcao.currentMilestoneIndex] === 'M3',
            'atual movido para depois: volta ao lugar do índice, o resto segue a ordem do planejador', reordenado);
        assert(GoalExecutionLoop.roadmapAjustado({ isConstruction: true, roadmap: ['A', 'B', 'C'], currentMilestoneIndex: 1 }, ['C', 'B']) === undefined,
            'o caso do code-review ([A,B,C], atual B, volta [C,B]): o atual continua B, nada muda');
        const curto = GoalExecutionLoop.roadmapAjustado(construcao, ['M3']);
        assert(curto?.length === 3 && curto[construcao.currentMilestoneIndex] === 'M3', 'roadmap mais curto: o índice continua dentro da lista', curto);
        assert(JSON.stringify(GoalExecutionLoop.roadmapAjustado({ isConstruction: true, roadmap: ['A'], currentMilestoneIndex: 0 }, ['A2', 'B2'])) === '["A","A2","B2"]', 'no início: o atual e os novos depois dele');
        assert(GoalExecutionLoop.roadmapAjustado(construcao, []) === undefined && GoalExecutionLoop.roadmapAjustado(construcao, ['  ', '']) === undefined, 'vazio: não mexe');
        assert(GoalExecutionLoop.roadmapAjustado({ isConstruction: false, roadmap: ['M1'], currentMilestoneIndex: 0 }, ['X']) === undefined, 'fora de construção: não mexe');
        // Code-review (18/12): o modelo devolve a lista inteira, com os concluídos → eles não entram duas vezes.
        const inteira = GoalExecutionLoop.roadmapAjustado(construcao, ['M1', 'M2', 'M3', 'M4b']);
        assert(JSON.stringify(inteira) === '["M1","M2","M3","M4b"]' && inteira?.[construcao.currentMilestoneIndex] === 'M3',
            'lista inteira com os concluídos: sem duplicar, o índice aponta para o atual', inteira);
        assert(GoalExecutionLoop.roadmapAjustado(construcao, ['M1', 'M2']) === undefined, 'lista inteira sem nada novo depois dos concluídos: não mexe');
        assert(JSON.stringify(GoalExecutionLoop.roadmapAjustado(construcao, ['M1', 'X'])) === '["M1","M2","M3","M1","X"]',
            'só coincidir o 1º não é a lista inteira: entra como veio, depois do atual');
        const fs = require('fs'); const path = require('path');
        const loopSrc: string = fs.readFileSync(path.join(__dirname, '../../loop/GoalExecutionLoop.ts'), 'utf-8');
        assert((loopSrc.match(/this\.aplicarRoadmapAjustado\(goal, planResult\.adjustedRoadmap, /g) ?? []).length === 3 && !/roadmap: planResult\.adjustedRoadmap/.test(loopSrc),
            'os 3 pontos do laço aplicam pelo mesmo caminho (nenhum troca a lista inteira)');
        const plannerSrc: string = fs.readFileSync(path.join(__dirname, '../../loop/GoalPlanner.ts'), 'utf-8');
        assert((plannerSrc.match(/os marcos que FALTAM, a partir do marco atual \(inclusive\)/g) ?? []).length === 2 && !/roadmap inteiro redefinido/.test(plannerSrc),
            'os 2 prompts pedem só os marcos que faltam');
    }

    console.log('\n=== S534-5 — critérios de um plano novo (replano, marco novo) ===');
    {
        const crit = (id: string, extra: Partial<SuccessCriterion> = {}): SuccessCriterion =>
            ({ id, description: `d-${id}`, check: 'file_exists', value: `${id}.txt`, status: 'pending', ...extra } as unknown as SuccessCriterion);
        const ids = (l: readonly SuccessCriterion[]) => l.map(c => `${c.id}:${c.value ?? ''}`).join(',');
        const anteriores = [
            crit('c1', { value: 'relatorio.html', status: 'met' }),
            crit('c2'),
            crit(AUTO_DELIVERY_CRITERION_IDS.response_produced, { check: 'response_produced', value: undefined } as Partial<SuccessCriterion>),
            crit(AUTO_DELIVERY_CRITERION_IDS.send_document, { check: 'tool_succeeded', status: 'met' } as Partial<SuccessCriterion>),
        ];
        const novos = [crit('c1', { value: 'relatorio.pdf' })];
        const replano = GoalExecutionLoop.criteriosDoPlanoNovo(anteriores, novos, 'replano', []);
        assert(ids(replano) === `${AUTO_DELIVERY_CRITERION_IDS.response_produced}:,c1:relatorio.pdf`,
            'replano com critérios: o c1 novo entra no lugar do velho, c2 velho sai, contrato de resposta fica, entrega é refeita depois', ids(replano));
        const semNovos = GoalExecutionLoop.criteriosDoPlanoNovo(anteriores, [], 'replano', []);
        assert(ids(semNovos) === `c1:relatorio.html,c2:c2.txt,${AUTO_DELIVERY_CRITERION_IDS.response_produced}:`,
            'replano sem critérios: ficam os de antes (menos os de entrega)', ids(semNovos));
        const marco = GoalExecutionLoop.criteriosDoPlanoNovo(anteriores, [], 'marco_novo', []);
        assert(ids(marco) === `${AUTO_DELIVERY_CRITERION_IDS.response_produced}:`,
            'marco novo sem critérios: os do marco concluído saem', ids(marco));
        const marcoComNovos = GoalExecutionLoop.criteriosDoPlanoNovo(anteriores, [crit('c1', { value: 'testes.txt' })], 'marco_novo', []);
        assert(ids(marcoComNovos) === `${AUTO_DELIVERY_CRITERION_IDS.response_produced}:,c1:testes.txt` && marcoComNovos[1].status === 'pending',
            'marco novo com critérios: só os dele, pendentes', ids(marcoComNovos));

        const fs = require('fs'); const path = require('path');
        const loopSrc: string = fs.readFileSync(path.join(__dirname, '../../loop/GoalExecutionLoop.ts'), 'utf-8');
        assert(/GoalExecutionLoop\.criteriosDoPlanoNovo\(goal\.successCriteria \?\? \[\], planResult\.successCriteria \?\? \[\], 'replano', finalPlan\)/.test(loopSrc),
            'o replano compõe pelo mesmo caminho');
        assert(/criteriosDoPlanoNovo\(goal\.successCriteria \?\? \[\], planResult\.successCriteria \?\? \[\], 'marco_novo', initialPlan\)/.test(loopSrc)
            && /successCriteria: criteriosDoMarco,/.test(loopSrc),
            'a troca de marco grava os critérios do marco novo');
    }

    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
