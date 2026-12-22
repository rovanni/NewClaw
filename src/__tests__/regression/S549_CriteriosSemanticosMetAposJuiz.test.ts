/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S549 (Sprint 4: critérios semânticos promovidos para 'met' somente após aprovação efetiva do juiz)
 *
 * Cobre os 6 cenários obrigatórios:
 * 1. Juiz aprova (`achieved=true`) com resposta produzida → `auto_response_produced` promovido para `'met'` com `metAt` e `evidence`, persistido no SQLite.
 * 2. Juiz reprova (`achieved=false`) → `auto_response_produced` permanece `'unverifiable'` no SQLite.
 * 3. Falha técnica do juiz (erro/exceção) → preserva `'unverifiable'` no SQLite (não promove).
 * 4. Critérios determinísticos não avaliados / ainda `'pending'` não são promovidos automaticamente quando `achieved=true`.
 * 5. `delivery_not_silently_abandoned` promovido apenas quando avaliado e aprovado, e NÃO promovido se `send_document` diferido falhar.
 * 6. Idempotência em reexecução: aplicar `aplicarCriteriosSemanticosAprovados` duas vezes não duplica nem sobrescreve `metAt`/`evidence` originais.
 *
 * Execução: npx ts-node src/__tests__/regression/S549_CriteriosSemanticosMetAposJuiz.test.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { makeLoop, makeGoal, channelContext } from './_fixtures/goalLoopHarness';
import type { SuccessCriterion } from '../../shared/domainTypes';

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

async function main(): Promise<void> {
    permissionRegistry.setMode(OperationalMode.DEVELOPER, 'test-s549', true);

    try {
        ToolRegistry.register({
            name: 'read',
            description: 'Lê arquivo (stub)',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
            execute: async () => ({ success: true, output: 'Dados lidos: 42 itens.' }),
        } as any);

        console.log('\n=== S549-1 — Juiz aprova (achieved=true) → auto_response_produced promovido para met no SQLite ===');
        {
            const { loop, goalStore } = makeLoop(
                { achieved: true, summary: 'Foram encontrados 42 itens no arquivo.' },
                { formatoDoMotor: true },
            );
            const g = makeGoal(goalStore, [
                { id: 'step_1', description: 'Ler dados', toolName: 'read', toolArgs: { path: 'a.txt' }, status: 'pending', fallbackSteps: [] },
            ]);
            goalStore.update(g.id, {
                successCriteria: [
                    { id: 'auto_response_produced', description: 'Existe resposta em texto', check: 'response_produced', status: 'pending' },
                ],
            });
            const res: any = await (loop as any).runLoop(goalStore.getById(g.id)!, channelContext, undefined, 0, 0);
            const persisted = goalStore.getById(g.id)!;
            const crit = persisted.successCriteria.find(c => c.id === 'auto_response_produced')!;
            assert(res.success === true && persisted.status === 'completed', 'goal concluído com sucesso', persisted.status);
            assert(crit.status === 'met' && typeof crit.metAt === 'number' && crit.metAt > 0,
                'auto_response_produced persistido no SQLite como met com metAt', crit);
            assert(typeof crit.evidence === 'string' && crit.evidence.includes('42 itens'),
                'evidência concreta da resposta persistida no critério', crit.evidence);
        }

        console.log('\n=== S549-2 — Juiz reprova (achieved=false) → critério permanece unverifiable ===');
        {
            const { loop, goalStore } = makeLoop(
                { achieved: false, reason: 'Faltou apresentar a resposta ao usuário.' },
                { formatoDoMotor: true },
            );
            (loop as any).planner.replan = async () => ({ steps: [], strategy: 'sem_estrategia' });
            const g = makeGoal(goalStore, [
                { id: 'step_1', description: 'Ler dados', toolName: 'read', toolArgs: { path: 'a.txt' }, status: 'pending', fallbackSteps: [] },
            ]);
            goalStore.update(g.id, {
                successCriteria: [
                    { id: 'auto_response_produced', description: 'Existe resposta em texto', check: 'response_produced', status: 'pending' },
                ],
                replanBudget: 0,
            });
            const loaded = goalStore.getById(g.id)!;
            const state = {
                cycleSummaries: [], totalErrors: 0, consecutiveAllErrors: 0, lastProgressCycle: 0,
                lastProgressSignature: '', progressModel: null, stallCount: 0, stepOutputs: [], saidasCompletas: new Map(),
            };
            const val = await (loop as any).validateGoalCompletion(loaded, undefined, state);
            const persisted = goalStore.getById(g.id)!;
            const crit = persisted.successCriteria.find(c => c.id === 'auto_response_produced')!;
            assert(val.achieved === false && !val.semanticallyMetCriteria, 'juiz reprovou e não retornou semanticallyMetCriteria', val);
            assert(crit.status === 'unverifiable' && crit.metAt === undefined, 'critério permanece unverifiable no SQLite', crit);
        }

        console.log('\n=== S549-3 — Falha técnica do juiz → preserva unverifiable ===');
        {
            const { loop, goalStore } = makeLoop({ achieved: true }, { formatoDoMotor: true });
            (loop as any).providerFactory.chatWithFallback = async () => { throw new Error('Provider timeout'); };
            const g = makeGoal(goalStore, [
                { id: 'step_1', description: 'Ler dados', toolName: 'read', toolArgs: { path: 'a.txt' }, status: 'pending', fallbackSteps: [] },
            ]);
            goalStore.update(g.id, {
                successCriteria: [
                    { id: 'auto_response_produced', description: 'Existe resposta em texto', check: 'response_produced', status: 'pending' },
                ],
            });
            const loaded = goalStore.getById(g.id)!;
            const state = {
                cycleSummaries: [], totalErrors: 0, consecutiveAllErrors: 0, lastProgressCycle: 0,
                lastProgressSignature: '', progressModel: null, stallCount: 0, stepOutputs: [], saidasCompletas: new Map(),
            };
            const val = await (loop as any).validateGoalCompletion(loaded, undefined, state);
            const persisted = goalStore.getById(g.id)!;
            const crit = persisted.successCriteria.find(c => c.id === 'auto_response_produced')!;
            assert(val.achieved === false && !val.semanticallyMetCriteria, 'erro técnico do juiz retorna achieved=false sem promoção', val);
            assert(crit.status === 'unverifiable', 'critério permanece unverifiable após erro técnico do juiz', crit);
        }

        console.log('\n=== S549-4 — Critérios não avaliados pelo juiz não são promovidos automaticamente ===');
        {
            const { loop, goalStore } = makeLoop(
                { achieved: true, summary: 'Resposta final produzida com sucesso.' },
                { formatoDoMotor: true },
            );
            const g = makeGoal(goalStore, [
                { id: 'step_1', description: 'Ler dados', toolName: 'read', toolArgs: { path: 'a.txt' }, status: 'pending', fallbackSteps: [] },
            ]);
            goalStore.update(g.id, {
                successCriteria: [
                    { id: 'auto_response_produced', description: 'Existe resposta em texto', check: 'response_produced', status: 'pending' },
                    { id: 'crit_nao_atingido', description: 'Ferramenta exec_command executada', check: 'tool_succeeded', tool: 'exec_command', status: 'pending' },
                ],
            });
            await (loop as any).runLoop(goalStore.getById(g.id)!, channelContext, undefined, 0, 0);
            const persisted = goalStore.getById(g.id)!;
            const respCrit = persisted.successCriteria.find(c => c.id === 'auto_response_produced')!;
            const detCrit = persisted.successCriteria.find(c => c.id === 'crit_nao_atingido')!;
            assert(respCrit.status === 'met', 'critério semântico avaliado pelo juiz vira met', respCrit);
            assert(detCrit.status === 'pending' && detCrit.metAt === undefined,
                'critério determinístico não satisfeito NÃO é promovido automaticamente', detCrit);
        }

        console.log('\n=== S549-5 — delivery_not_silently_abandoned e falha de entrega diferida ===');
        {
            const { loop, goalStore } = makeLoop(
                { achieved: true, summary: 'Explicado ao usuário.', reason: 'Usuário avisado sobre impossibilidade do PDF.' },
                { formatoDoMotor: true },
            );
            const g = makeGoal(goalStore, [
                { id: 'step_1', description: 'Ler dados', toolName: 'read', toolArgs: { path: 'a.txt' }, status: 'pending', fallbackSteps: [] },
            ]);
            goalStore.update(g.id, {
                successCriteria: [
                    { id: 'auto_delivery_not_silently_abandoned', description: 'Entrega não abandonada silenciosamente', check: 'delivery_not_silently_abandoned', status: 'pending' },
                ],
            });
            await (loop as any).runLoop(goalStore.getById(g.id)!, channelContext, undefined, 0, 0);
            const persisted = goalStore.getById(g.id)!;
            const crit = persisted.successCriteria.find(c => c.id === 'auto_delivery_not_silently_abandoned')!;
            assert(persisted.status === 'completed' && crit.status === 'met',
                'delivery_not_silently_abandoned promovido para met após aprovação do juiz', crit);

            // Se send_document diferido falhar depois de achieved=true, NÃO promove critério
            const tmpMissing = path.join(os.tmpdir(), `s549-missing-${Date.now()}.pdf`);
            if (fs.existsSync(tmpMissing)) fs.unlinkSync(tmpMissing);
            ToolRegistry.register({
                name: 'send_document',
                description: 'send_document stub falha',
                parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
                execute: async () => ({ success: false, output: '', error: 'arquivo ausente' }),
            } as any);
            const { loop: loopFail, goalStore: storeFail } = makeLoop(
                { achieved: true, summary: 'Texto validado.' },
                { formatoDoMotor: true },
            );
            const gFail = makeGoal(storeFail, [
                { id: 'step_1', description: 'Ler', toolName: 'read', toolArgs: { path: 'a.txt' }, status: 'completed', fallbackSteps: [] },
                { id: 'step_send', description: 'Enviar PDF', toolName: 'send_document', toolArgs: { file_path: tmpMissing }, status: 'pending', fallbackSteps: [] },
            ]);
            storeFail.update(gFail.id, {
                successCriteria: [
                    { id: 'auto_response_produced', description: 'Existe resposta', check: 'response_produced', status: 'unverifiable' },
                ],
            });
            const phaseRes: any = await (loopFail as any).runValidationAchievedPhase(
                storeFail.getById(gFail.id)!,
                { achieved: true, summary: 'Texto validado.', semanticallyMetCriteria: [{ id: 'auto_response_produced', evidence: 'Texto validado.' }] },
                1, 0, undefined,
                { cycleSummaries: [], totalErrors: 0, consecutiveAllErrors: 0, lastProgressCycle: 0, lastProgressSignature: '', progressModel: null, stallCount: 0, stepOutputs: [], saidasCompletas: new Map() },
                channelContext, undefined, new Set<string>(), () => {},
            );
            const persistedFail = storeFail.getById(gFail.id)!;
            const critFail = persistedFail.successCriteria.find(c => c.id === 'auto_response_produced')!;
            assert(phaseRes.result?.success === false && persistedFail.status === 'failed' && critFail.status === 'unverifiable',
                'quando envio diferido falha, goal vira failed e critério não é promovido para met', { status: persistedFail.status, critFail });
        }

        console.log('\n=== S549-6 — Idempotência em reexecução ===');
        {
            const inicial: SuccessCriterion[] = [
                { id: 'auto_response_produced', description: 'Resposta', check: 'response_produced', status: 'unverifiable' },
                { id: 'c_det', description: 'Det', check: 'tool_succeeded', tool: 'read', status: 'pending' },
            ];
            const first = GoalExecutionLoop.aplicarCriteriosSemanticosAprovados(
                inicial,
                [{ id: 'auto_response_produced', evidence: 'Evidência 1' }, { id: 'c_det', evidence: 'Ignorado' }],
                1000,
            );
            const second = GoalExecutionLoop.aplicarCriteriosSemanticosAprovados(
                first,
                [{ id: 'auto_response_produced', evidence: 'Evidência 2' }],
                2000,
            );
            assert(second.length === 2, 'reexecução não duplica critérios', second);
            assert(second[0].status === 'met' && second[0].metAt === 1000 && second[0].evidence === 'Evidência 1',
                'reexecução preserva metAt e evidence originais (idempotente)', second[0]);
            assert(second[1].status === 'pending', 'critério determinístico segue intacto', second[1]);
        }
    } finally {
        permissionRegistry.setMode(OperationalMode.SAFE, 'test-s549-restore');
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S549 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    if (failed > 0) process.exitCode = 1;
}

main().catch(err => {
    console.error('S549 erro inesperado:', err);
    process.exitCode = 1;
});
