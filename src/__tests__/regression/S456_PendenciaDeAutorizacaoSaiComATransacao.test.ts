/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S456 (28/10/2026)
 *
 * Quando o botão (ou a expiração) resolve uma transação de autorização de um PASSO DE OBJETIVO, o AgentController vai para
 * `abortGoalFromAuth`/`resumeFromAuth` e nunca passava por `AgentLoop.resumeFromWorkflow` — o único lugar que limpava a
 * pendência do AuthorizationManager. A pendência sobrava, e a próxima mensagem curta da conversa ("ok", "não") virava
 * decisão sobre uma transação já encerrada (o WorkflowEngine respondia not_found; nada executava).
 *
 * ORIGEM: teste real na nuvem do ADR-029, 24/10/2026 — recusa pelo botão num passo de objetivo, mensagem seguinte tratada
 * como aprovação.
 *
 * REGRESSÃO SE: a pendência deixar de sair pela transação resolvida, ou o callback de autorização deixar de chamá-la antes
 * de escolher entre o caminho do objetivo e o do AgentLoop.
 *
 * Execução: npx ts-node src/__tests__/regression/S456_PendenciaDeAutorizacaoSaiComATransacao.test.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { AuthorizationManager } from '../../loop/AuthorizationManager';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

async function main(): Promise<void> {
    console.log('\n=== S456 — a pendência de autorização sai com a transação ===\n');

    console.log('AuthorizationManager: remove pela transação, em qualquer conversa');
    {
        const am = new AuthorizationManager();
        am.addPending('conv-goal', 'exec_command', { command: 'rustscan -a alvo.example' }, 'txn-1');
        am.addPending('conv-outra', 'exec_command', { command: 'ls' }, 'txn-2');
        am.removePendingByTxn('txn-1');
        assert(am.getPending('conv-goal') === undefined, 'a pendência da transação resolvida sai');
        assert(am.getPending('conv-outra')?.txnId === 'txn-2', 'a de outra transação fica');
        am.removePendingByTxn('txn-inexistente');
        assert(am.getPending('conv-outra')?.txnId === 'txn-2', 'transação desconhecida não mexe em nada');
    }

    console.log('\nAgentController: o callback libera a pendência antes de escolher o caminho');
    {
        const src = fs.readFileSync(path.join(__dirname, '..', '..', 'core', 'AgentController.ts'), 'utf-8');
        const i = src.indexOf('private createWorkflowCallback(');
        const corpo = src.slice(i, src.indexOf('private registerSkills(', i));
        const resume = corpo.indexOf('await resolverPedido(this.workflowEngine,');
        const esquece = corpo.indexOf('this.agentLoop.esquecerAutorizacao(txnId)');
        const ramoGoal = corpo.indexOf('const pendingGoal =');
        assert(i > 0 && resume > 0 && ramoGoal > 0, 'o callback existe com o resume e o ramo do objetivo');
        assert(esquece > resume && esquece < ramoGoal, 'esquecerAutorizacao vem logo depois do resume e antes do ramo do objetivo', corpo.slice(resume, ramoGoal));
        assert(esquece < corpo.indexOf('if (!result)'), 'vale também para a transação expirada');
    }

    // 23/12/2026, teste com modelo local: o cartão dizia "cancele para tentar outra abordagem", e cancelar um passo de
    // objetivo encerra o objetivo. A mensagem do cancelamento também não trazia o que já tinha sido alterado (ADR-028).
    console.log('\nCancelar um passo de objetivo: o cartão não promete outra tentativa e o fim conta o que já mudou');
    {
        const cartao = new AuthorizationManager().formatRequest('exec_command', { command: 'ls' }, 'txn-3').text;
        assert(!/outra abordagem/.test(cartao) && /Se cancelar, esta ação não é feita/.test(cartao), 'o cartão diz só o que vale dentro e fora de objetivo', cartao);

        const cancelar = async (attempts: unknown[]) => {
            const gravado: Array<Record<string, unknown>> = [];
            const orq = Object.create(GoalOrchestrator.prototype);
            orq.goalStore = { getByTxnId: () => ({ id: 'g1', attempts }), update: (_id: string, u: Record<string, unknown>) => gravado.push(u) };
            return { texto: await orq.abortGoalFromAuth('txn-3') as string, gravado };
        };
        const comMudanca = await cancelar([{ alteracoes: ['Atualizou "Nota de exemplo"'] }, {}, { alteracoes: ['Criou "Outra nota"'] }]);
        assert(comMudanca.texto.startsWith('❌ Ação cancelada.') && comMudanca.gravado[0]?.status === 'failed', 'o objetivo é encerrado e o usuário é avisado', comMudanca);
        assert(/O que foi alterado neste objetivo:[\s\S]*Nota de exemplo[\s\S]*Outra nota/.test(comMudanca.texto), 'o que já tinha sido alterado aparece', comMudanca.texto);
        const semMudanca = await cancelar([{}]);
        assert(!semMudanca.texto.includes('📝'), 'nada alterado: sem lista', semMudanca.texto);
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S456 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
