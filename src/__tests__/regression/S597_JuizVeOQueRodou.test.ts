/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S597 (o juiz de ação afirmada vê o que cada ferramenta recebeu e devolveu)
 *
 * Caso real (28/12/2026): o vigilante de e-mails falhou por `ssh_exec` e, em seguida, rodou por `exec_command` e devolveu
 * "novos: 1 | importantes: 1". O registro dado ao juiz tinha só nome e estado de cada chamada, e o único texto era o da falha.
 * O juiz reprovou a resposta certa, e a pessoa recebeu "nada foi checado de fato".
 *
 * Execução: npx ts-node src/__tests__/regression/S597_JuizVeOQueRodou.test.ts
 */
import { AgentLoop } from '../../loop/AgentLoop';
import { resultadoNoRastro } from '../../loop/agentLoopTypes';
import { traceManager, type ExecutionTrace } from '../../core/ExecutionTrace';
import { ValidationEngine } from '../../validation/ValidationEngine';
import { criarRegistroPadrao } from '../../validation/motorPadrao';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  ✅ ${msg}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${msg}`, detail ?? ''); failed++; }
}

const FALHA_SSH = `${'@'.repeat(59)}\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n${'@'.repeat(59)}\nHost key verification failed.\n[exit code: 255]`;

function rastroDoVigilante(): ExecutionTrace {
    const t = traceManager.startTrace('s597', 'rode o vigilante');
    traceManager.addStep(t, 'tool_call', { tool: 'ssh_exec', input: { host: 'servidor', command: 'bash vigilante_emails.sh' } });
    traceManager.addStep(t, 'tool_result', resultadoNoRastro('ssh_exec', { success: false, output: '', error: FALHA_SSH }));
    traceManager.addStep(t, 'tool_call', { tool: 'exec_command', input: { command: 'bash vigilante_emails.sh' } });
    traceManager.addStep(t, 'tool_result', resultadoNoRastro('exec_command', { success: true, exitCode: 0, output: 'novos: 1 | importantes: 1\nFulano | Assunto de teste | 101' }));
    return t;
}

async function main(): Promise<void> {
    console.log('\n=== S597-1 — O registro traz o pedido e o retorno de cada chamada ===');
    {
        const linhas = AgentLoop.montarRegistroDeExecucaoDoTurno(rastroDoVigilante(), undefined, 1).split('\n');
        const iSsh = linhas.findIndex(l => l.includes('[1] ferramenta=ssh_exec estado=falhou'));
        const iExec = linhas.findIndex(l => l.includes('[2] ferramenta=exec_command estado=concluida'));
        assert(iSsh >= 0 && iExec > iSsh, 'as duas chamadas aparecem, na ordem', linhas);
        assert(linhas[iExec]?.includes('bash vigilante_emails.sh'), 'a chamada que deu certo mostra o comando', linhas[iExec]);
        const doExec = linhas.slice(iExec).join('\n');
        assert(doExec.includes('novos: 1 | importantes: 1') && doExec.includes('Fulano | Assunto de teste | 101'), 'e o que ele devolveu', doExec);
        assert(doExec.includes('[exit code: 0]'), 'com o código de saída', doExec);
        const doSsh = linhas.slice(iSsh, iExec).join('\n');
        assert(doSsh.includes('Host key verification failed'), 'a falha traz o motivo, e não só a moldura do aviso', doSsh);
        assert(!doSsh.includes('novos: 1'), 'o retorno de uma chamada não vai para a outra', doSsh);
    }

    console.log('\n=== S597-2 — Duas chamadas da mesma ferramenta não trocam argumentos nem retornos ===');
    {
        const t = traceManager.startTrace('s597', 'x');
        traceManager.addStep(t, 'tool_call', { tool: 'exec_command', input: { command: 'comando-um' } });
        traceManager.addStep(t, 'tool_call', { tool: 'exec_command', input: { command: 'comando-dois' } });
        traceManager.addStep(t, 'tool_result', resultadoNoRastro('exec_command', { success: true, output: 'retorno-um' }));
        traceManager.addStep(t, 'tool_result', resultadoNoRastro('exec_command', { success: true, output: 'retorno-dois' }));
        const reg = AgentLoop.montarRegistroDeExecucaoDoTurno(t);
        assert(/comando-um[^]*retorno-um[^]*comando-dois[^]*retorno-dois/.test(reg), 'cada retorno fica sob o seu comando', reg);
    }

    console.log('\n=== S597-3 — Retorno grande é cortado com aviso, sem perder o pequeno nem o fim ===');
    {
        const t = traceManager.startTrace('s597', 'x');
        traceManager.addStep(t, 'tool_call', { tool: 'exec_command', input: { command: 'curto' } });
        traceManager.addStep(t, 'tool_result', resultadoNoRastro('exec_command', { success: true, output: 'RETORNO-CURTO-INTEIRO' }));
        traceManager.addStep(t, 'tool_call', { tool: 'memory_search', input: { query: 'q' } });
        traceManager.addStep(t, 'tool_result', resultadoNoRastro('memory_search', { success: true, output: `INICIO${'x'.repeat(60_000)}FIM-DO-RETORNO` }));
        const reg = AgentLoop.montarRegistroDeExecucaoDoTurno(t);
        assert(reg.length < 14_000, 'o registro respeita o teto', reg.length);
        assert(reg.includes('RETORNO-CURTO-INTEIRO'), 'o retorno curto entra inteiro');
        assert(reg.includes('FIM-DO-RETORNO') && /corte do sistema/.test(reg), 'o grande mantém o fim e declara o corte');
    }

    console.log('\n=== S597-4 — O texto chega ao modelo que julga ===');
    {
        let prompt = '';
        const pf = {
            getBudgetAuxiliar: () => ({ timeoutMs: 30_000, origem: 'padrao', latenciaTipicaMs: null }),
            chatWithFallback: async (mensagens: unknown) => {
                prompt = JSON.stringify(mensagens);
                return { status: 'success', content: JSON.stringify({ estado: 'aprovado', motivo: 'ok', tipo_de_falha: 'none' }), attempts: [] };
            },
        } as never;
        const a = Object.create(AgentLoop.prototype) as any;
        a.activeTurnStates = new Map();
        a.motorDeValidacao = new ValidationEngine(pf, criarRegistroPadrao(), () => undefined);
        a.memory = { getPreferences: () => [] };
        const resposta = '📩 Vigilante de e-mails: "Assunto de teste" — de Fulano';
        const saiu = await a.verificarAcaoAfirmada(resposta, 'rode o vigilante', 'conv_s597', 1, undefined, undefined, rastroDoVigilante());
        assert(prompt.includes('novos: 1 | importantes: 1'), 'o juiz recebe o resultado da execução que deu certo');
        assert(prompt.includes('bash vigilante_emails.sh'), 'e o comando que rodou');
        assert(saiu === resposta, 'aprovada, a resposta sai como foi escrita', saiu);
    }

    console.log(`\nS597: ${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
