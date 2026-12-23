/**
 * S554 — Cancelar um pedido é parar, não falhar.
 *
 * CASO REAL (VPS, 23/12/2026): a pessoa mandou /cancelar enquanto o juiz de conclusão rodava. A chamada abortada voltou como
 * "sem veredito", virou um bloqueio falso ("Validação técnica indisponível"), o loop começou a replanejar o pedido cancelado e
 * a mensagem foi "Não consegui completar… O que faltou: Validação técnica indisponível… Você pode reformular o pedido".
 *
 * REGRESSÃO SE: quem cancela ler texto de falha; o cancelamento durante a validação registrar bloqueio ou replanejar; ou uma
 * falha de verdade perder o motivo e o próximo passo.
 *
 * Execução: npx ts-node src/__tests__/regression/S554_CancelarNaoEFalha.test.ts
 */
import { GracefulDeliveryOrchestrator } from '../../loop/GracefulDeliveryOrchestrator';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';
import { MOTIVO_CANCELADO_PELO_USUARIO } from '../../shared/domainTypes';
import { composeSessionKey } from '../../session/SessionKeyFactory';
import { GOAL_LIMITS } from '../../loop/GoalLimits';
import { makeLoop, makeGoal, emptyState, channelContext } from './_fixtures/goalLoopHarness';

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  ✅ ${msg}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${msg}`, detail ?? ''); failed++; }
}
const TEXTO_DE_FALHA = /Não consegui|O que faltou|O que aconteceu|reformular|Tentei:|Goal interrompido|Validação técnica/;

async function main(): Promise<void> {
    console.log('\n=== S554.1 — cancelar durante a validação ===');
    {
        const { loop, goalStore } = makeLoop({ achieved: false });
        const goal = makeGoal(goalStore, [{ id: 's1', description: 'conferir', toolName: 'agentloop', toolArgs: {}, status: 'completed', result: 'feito', fallbackSteps: [] } as any], {
            sessionKey: composeSessionKey({ channel: 'test', userId: 'u1' }),
            toolsTried: ['browser'],
            attempts: [{ id: 'w1', planStepId: 's1', toolName: 'write', args: { path: 'tmp/lista.txt' }, result: 'success', durationMs: 1, executedAt: Date.now() }] as any,
        });
        let replanos = 0, validacoes = 0;
        (loop as any).planWithSpiral = async (g: unknown) => { replanos++; return g; };
        // O cancelamento REAL do orquestrador, disparado enquanto o juiz roda; o juiz abortado volta sem veredito.
        (loop as any).validateGoalCompletion = async () => {
            if (++validacoes === 1) GoalOrchestrator.prototype.cancelActiveGoal.call({ goalStore } as any, 'test', 'u1');
            return { achieved: false, reason: 'Validação técnica indisponível (chamada ao LLM de validação falhou).' };
        };
        const r: any = await (loop as any).runLoopInternal(goal, channelContext, undefined, 0, 0, undefined, emptyState(goal.id));
        const fim = goalStore.getById(goal.id)!;
        assert(validacoes === 1 && fim.status === 'abandoned', 'o cancelamento aconteceu durante a validação', { validacoes, s: fim.status });
        assert(r.finalOutput.startsWith('Parei, como você pediu: "Gerar um relatório de teste"'), 'a mensagem diz que parou a pedido', r.finalOutput);
        assert(!TEXTO_DE_FALHA.test(r.finalOutput), 'nenhum texto de falha', r.finalOutput);
        assert(r.finalOutput.includes('tmp/lista.txt'), 'o arquivo que ficou pronto e não foi enviado é dito', r.finalOutput);
        assert(replanos === 0 && fim.blockers.length === 0, 'não replaneja nem registra bloqueio falso', { replanos, b: fim.blockers });
        assert(r.success === false, 'o pedido cancelado não conta como concluído');
    }

    console.log('\n=== S554.1b — cancelar na conferência final, depois de esgotar os ciclos ===');
    {
        const { loop, goalStore } = makeLoop({ achieved: false });
        const goal = makeGoal(goalStore, [{ id: 's1', description: 'conferir', toolName: 'agentloop', toolArgs: {}, status: 'completed', result: 'feito', fallbackSteps: [] } as any],
            { sessionKey: composeSessionKey({ channel: 'test', userId: 'u2' }) });
        let entregas = 0;
        (loop as any).entregarProntosAntesDaFalha = async (g: unknown) => { entregas++; return g; };
        (loop as any).validateGoalCompletion = async () => {
            GoalOrchestrator.prototype.cancelActiveGoal.call({ goalStore } as any, 'test', 'u2');
            return { achieved: false, reason: 'sem veredito' };
        };
        // `initialCycles` no limite: o laço não roda nenhum ciclo e vai direto à conferência final.
        const r: any = await (loop as any).runLoopInternal(goal, channelContext, undefined, GOAL_LIMITS.MAX_CYCLES, 0, undefined, emptyState(goal.id));
        assert(r.finalOutput.startsWith('Parei, como você pediu:') && !TEXTO_DE_FALHA.test(r.finalOutput) && !/limite de/.test(r.finalOutput), 'a mensagem diz que parou a pedido', r.finalOutput);
        assert(entregas === 0, 'nenhum arquivo é enviado depois do cancelamento', entregas);
    }

    const gd = new GracefulDeliveryOrchestrator();
    const base = { id: 'g', userIntent: 'gere o relatório', objective: '', attempts: [], toolsTried: ['write'], currentPlan: [], sentArtifacts: ['tmp/a.pdf'],
        blockers: [{ kind: 'tool_error', description: 'erro antigo', alerta: 'Limite de uso', suggestedActions: [], detectedAt: 1 }] } as any;

    console.log('\n=== S554.2 — cancelado com bloqueio antigo e arquivo já enviado ===');
    {
        const m = gd.buildFailureMessage(base, undefined, MOTIVO_CANCELADO_PELO_USUARIO);
        assert(!TEXTO_DE_FALHA.test(m) && !/erro antigo|Limite de uso/.test(m), 'bloqueio anterior não vira explicação da parada', m);
        assert(m.includes('já tinha enviado: tmp/a.pdf'), 'o que já chegou continua dito', m);
    }

    console.log('\n=== S554.3 — falha de verdade não mudou ===');
    {
        const m = gd.buildFailureMessage(base, undefined, 'o serviço recusou');
        assert(m.includes('**O que aconteceu:** o serviço recusou') && m.includes('**O que faltou:** erro antigo') && m.includes('reformular') && m.includes('Limite de uso'), 'motivo, bloqueio, alerta e próximo passo continuam', m);
        assert(!m.includes('Parei'), 'falha não é apresentada como parada a pedido', m);
        const outro = gd.buildFailureMessage(base, undefined, 'Goal interrompido: nova mensagem do usuário recebida durante execução.');
        assert(!outro.includes('Parei, como você pediu'), 'abandono por outro motivo não é apresentado como cancelamento', outro);
    }

    console.log(`\nS554 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(e => { console.error('S554 FALHOU:', e); process.exit(1); });
