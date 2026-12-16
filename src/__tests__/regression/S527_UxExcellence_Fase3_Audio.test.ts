/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S527 (NewClaw UX Excellence — Fase 3, Etapa 3.2)
 *
 * Adiamento e sincronização de `send_audio` em objetivos:
 *   1. Envio prematuro bloqueado: `send_audio` não dispara antes de `achieved=true` (nem em step direto nem via `deferSendAudio` no `AgentLoop`).
 *   2. Replan e substituição de conteúdo: áudio pendente antigo é substituído pelo mais recente (mesmo com outro `originStepId`).
 *   3. Cancelamento e falha antes da validação: `send_audio` nunca é enviado e `__send_audio_delivered__` não é gravado.
 *   4. Falha no envio pós-validação: `__send_audio_delivered__` não é gravado, `success: false`, texto validado preservado.
 *   5. Consistência áudio × texto final (`buildResult()`): `finalOutput` coincide com o texto falado.
 *   6. Conversa direta preservada (`S492`): `rastreadorDeAudioDoTurno().deferSendAudio === undefined`.
 *
 * Execução: npx ts-node src/__tests__/regression/S527_UxExcellence_Fase3_Audio.test.ts
 */

import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { AgentLoop } from '../../loop/AgentLoop';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { makeLoop, makeGoal, channelContext } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  ✅ ${msg}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${msg}`, detail ?? ''); failed++; }
}

const mkAudioStep = (id: string, text: string, opts: { status?: string; originStepId?: string } = {}) => ({
    id,
    description: `Enviar áudio`,
    toolName: 'send_audio',
    toolArgs: { text },
    status: (opts.status ?? 'pending') as any,
    fallbackSteps: [],
    ...(opts.originStepId ? { originStepId: opts.originStepId } : {}),
} as any);

async function main(): Promise<void> {
    console.log('\n=== S527.1 — Envio prematuro bloqueado: áudio só dispara após achieved=true + consistência com buildResult ===');
    {
        const events: string[] = [];
        const sentAudios: string[] = [];
        const origSendAudio = ToolRegistry.get('send_audio');
        const workTool = '__s527_work__';
        permissionRegistry.setMode(OperationalMode.DEVELOPER, 'test-s527-1', true);
        try {
            ToolRegistry.register({
                name: workTool,
                description: 'trabalho intermediario',
                parameters: {},
                execute: async () => {
                    events.push('work_done');
                    return { success: true, output: '27 de 30 músicas encontradas.' };
                },
            });
            ToolRegistry.unregister('send_audio');
            ToolRegistry.register({
                name: 'send_audio',
                description: 'mock send_audio S527',
                parameters: {},
                execute: async (args: Record<string, unknown>) => {
                    const text = String(args.text ?? '');
                    events.push(`send_audio:${text}`);
                    sentAudios.push(text);
                    return { success: true, output: text };
                },
            });

            const TEXTO_FINAL = 'Encontrei 27 de 30 músicas da playlist no Navidrome.';
            const { loop, goalStore } = makeLoop({ achieved: true, summary: 'Objetivo concluído.' }, { formatoDoMotor: true });
            const audioStep = mkAudioStep('s_audio', TEXTO_FINAL, { originStepId: 's_prev' });
            const workStep = { id: 's_work', description: 'Verificar biblioteca', toolName: workTool, toolArgs: {}, status: 'pending', fallbackSteps: [] } as any;
            // Mesmo com audioStep vindo ANTES de workStep no plano, workStep deve rodar primeiro e audioStep só após achieved=true
            const g = makeGoal(goalStore, [audioStep, workStep]);

            const res = await (loop as any).runLoop(g, channelContext, undefined, 0, 0);
            assert(res.success === true, 'goal conclui com sucesso', res);
            assert(events.length === 2 && events[0] === 'work_done' && events[1].startsWith('send_audio:'),
                'trabalho executa antes do áudio e áudio só dispara após achieved=true', events);
            assert(sentAudios.length === 1 && sentAudios[0] === TEXTO_FINAL,
                'áudio é enviado exatamente 1 vez com o texto esperado', sentAudios);
            assert(res.finalOutput === TEXTO_FINAL,
                'buildResult retorna o mesmo texto enviado no áudio (consistência áudio × texto)', res.finalOutput);
            assert(res.goal.sentArtifacts.includes('__send_audio_delivered__'),
                '__send_audio_delivered__ é registrado após sucesso confirmado', res.goal.sentArtifacts);
        } finally {
            ToolRegistry.unregister('send_audio');
            if (origSendAudio) ToolRegistry.register(origSendAudio);
            permissionRegistry.setMode(OperationalMode.SAFE, 'test-s527-1-restore');
        }
    }

    console.log('\n=== S527.2 — Replan e substituição de conteúdo: apenas a versão mais recente é mantida ===');
    {
        const a1 = mkAudioStep('a1', '19 de 30 encontradas', { originStepId: 's1' });
        const a2 = mkAudioStep('a2', '27 de 30 encontradas', { originStepId: 's2' });
        const { remaining, supersededCount } = GoalExecutionLoop.reconcileDeferredAudio([a1], a2);
        assert(remaining.length === 0 && supersededCount === 1,
            'reconcileDeferredAudio remove áudio pendente anterior mesmo com outro originStepId', { remaining, supersededCount });

        const mantidos = GoalExecutionLoop.pendingDeferredSends([a1, a2], [], []);
        assert(mantidos.length === 1 && mantidos[0].toolArgs?.text === '27 de 30 encontradas',
            'pendingDeferredSends mantém apenas a versão mais recente do áudio', mantidos);

        assert(GoalExecutionLoop.pendingDeferredSends([a1], [a2], []).length === 0,
            'pendingDeferredSends não mantém áudio antigo se o novo plano já contém send_audio');

        assert(GoalExecutionLoop.pendingDeferredSends([a1], [], ['__send_audio_delivered__']).length === 0,
            'pendingDeferredSends não reenvia se __send_audio_delivered__ já está em sentArtifacts');

        const completedAudio = mkAudioStep('ac', 'já entregue', { status: 'completed', originStepId: 's0' });
        assert(GoalExecutionLoop.reconcileDeferredAudio([completedAudio], a2).remaining.length === 1,
            'reconcileDeferredAudio nunca remove step completed');
    }

    console.log('\n=== S527.3 — Cancelamento e falha antes da validação NÃO disparam áudio ===');
    {
        const sentAudios: string[] = [];
        const origSendAudio = ToolRegistry.get('send_audio');
        permissionRegistry.setMode(OperationalMode.DEVELOPER, 'test-s527-3', true);
        try {
            ToolRegistry.unregister('send_audio');
            ToolRegistry.register({
                name: 'send_audio',
                description: 'mock send_audio S527-3',
                parameters: {},
                execute: async (args: Record<string, unknown>) => {
                    sentAudios.push(String(args.text ?? ''));
                    return { success: true, output: String(args.text ?? '') };
                },
            });

            // Caso A: cancelamento (abandoned) antes de validar
            const { loop: loopCancel, goalStore: storeCancel } = makeLoop({ achieved: true, summary: 'ok' }, { formatoDoMotor: true });
            const gCancel = makeGoal(storeCancel, [mkAudioStep('sa', 'não deve sair', { originStepId: 's1' })]);
            storeCancel.setStatus(gCancel.id, 'abandoned');
            const resCancel = await (loopCancel as any).runLoop(gCancel, channelContext, undefined, 0, 0);
            assert(resCancel.success === false && sentAudios.length === 0 && !resCancel.goal.sentArtifacts.includes('__send_audio_delivered__'),
                'cancelamento antes da validação não envia áudio nem marca sentArtifacts', { sentAudios, sentArtifacts: resCancel.goal.sentArtifacts });

            // Caso B: falha na validação (achieved=false sem replans disponíveis)
            const { loop: loopFail, goalStore: storeFail } = makeLoop({ achieved: false, reason: 'faltou dado' }, { formatoDoMotor: true });
            const gFail = makeGoal(storeFail, [mkAudioStep('sa2', 'não deve sair na falha', { originStepId: 's1' })], { replanBudget: 0 });
            const resFail = await (loopFail as any).runLoop(gFail, channelContext, undefined, 0, 0);
            assert(resFail.success === false && sentAudios.length === 0 && !resFail.goal.sentArtifacts.includes('__send_audio_delivered__'),
                'falha na validação não envia áudio nem marca sentArtifacts', { sentAudios, sentArtifacts: resFail.goal.sentArtifacts });
        } finally {
            ToolRegistry.unregister('send_audio');
            if (origSendAudio) ToolRegistry.register(origSendAudio);
            permissionRegistry.setMode(OperationalMode.SAFE, 'test-s527-3-restore');
        }
    }

    console.log('\n=== S527.4 — Falha no envio pós-validação NÃO marca __send_audio_delivered__ e preserva resposta ===');
    {
        const origSendAudio = ToolRegistry.get('send_audio');
        permissionRegistry.setMode(OperationalMode.DEVELOPER, 'test-s527-4', true);
        try {
            ToolRegistry.unregister('send_audio');
            ToolRegistry.register({
                name: 'send_audio',
                description: 'mock send_audio falha',
                parameters: {},
                execute: async () => ({ success: false, output: '', error: 'edge-tts falhou' }),
            });
            const { loop, goalStore } = makeLoop({ achieved: true, summary: 'Resumo validado da resposta.' }, { formatoDoMotor: true });
            const g = makeGoal(goalStore, [mkAudioStep('sa_err', 'texto do áudio', { originStepId: 's1' })]);
            const res = await (loop as any).runLoop(g, channelContext, undefined, 0, 0);
            assert(res.success === false, 'falha no áudio pós-validação marca goal como failed', res);
            assert(!res.goal.sentArtifacts.includes('__send_audio_delivered__'),
                '__send_audio_delivered__ NÃO é gravado quando o envio falha', res.goal.sentArtifacts);
            assert(res.finalOutput.includes('Resumo validado da resposta.') && res.finalOutput.includes('áudio não pôde ser entregue'),
                'preserva texto validado e informa falha na entrega do áudio', res.finalOutput);
        } finally {
            ToolRegistry.unregister('send_audio');
            if (origSendAudio) ToolRegistry.register(origSendAudio);
            permissionRegistry.setMode(OperationalMode.SAFE, 'test-s527-4-restore');
        }
    }

    console.log('\n=== S527.5 — Conversa direta (S492) e contratos de AgentLoop preservados ===');
    {
        const directTracker = AgentLoop.rastreadorDeAudioDoTurno();
        assert(directTracker.deferSendAudio === undefined,
            'conversa direta NÃO adia send_audio (mantém envio imediato de S492)');
        assert(directTracker.deferSendDocument === undefined,
            'conversa direta NÃO adia send_document');
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S527 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error('S527 erro inesperado:', err); process.exit(1); });
