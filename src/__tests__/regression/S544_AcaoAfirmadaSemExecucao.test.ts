/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S544 (Bug A v2: ação afirmada sem execução, FIFO, mídia uniforme e latência zero em conversa casual)
 *
 * Cobre:
 * 1. Descritor `qualidade_da_resposta` exige checagem individual e diferencia estados de ciclo de vida.
 * 2. Registro determinístico (`montarRegistroDeExecucaoDoTurno`) com pareamento FIFO por chamada e tratamento uniforme
 *    de `send_audio`, `send_document`, `send_image` e `send_video`.
 * 3. `ObserverValidator.validateResponseCommit` bloqueia `claimed_without_execution` quando outra ferramenta rodou.
 * 4. Conversa casual (`exigeFerramenta=false`, `CONFERENCIA_DA_CONVERSA` desligada, 0 tools): 0 chamadas ao juiz (latência 0 ms).
 * 5. Conversa casual com `CONFERENCIA_DA_CONVERSA=ligada`: aciona o juiz e bloqueia afirmação falsa.
 * 6. Atalho determinístico limpo (`KNOWN_GOOD_TOOLS`, ex.: `weather`, 0 falhas, conferência desligada): 0 chamadas extras ao juiz.
 * 7. Atalho determinístico com falha parcial no turno (`weather` ok + `send_document` falhou) ou conferência ligada: aciona o juiz e bloqueia afirmação falsa.
 * 8. Solicitação real de ferramenta (`exigeFerramenta=true`, 0 tools): aciona o juiz e bloqueia afirmação falsa.
 * 9. Fail-open em timeout e `VALIDACAO_ACAO_AFIRMADA=off` preservados.
 * 10. Medição comparativa de latência (simulação de 50 ms por chamada LLM) comprovando ausência de overhead em conversa casual e atalho determinístico limpo.
 *
 * Execução: npx ts-node src/__tests__/regression/S544_AcaoAfirmadaSemExecucao.test.ts
 */
import { AgentLoop } from '../../loop/AgentLoop';
import { ObserverValidator } from '../../loop/ObserverValidator';
import { ValidationEngine } from '../../validation/ValidationEngine';
import { criarRegistroPadrao } from '../../validation/motorPadrao';
import { descritorQualidadeDaResposta } from '../../validation/tipos/demaisTipos';
import type { ExecutionTrace } from '../../core/ExecutionTrace';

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

function makeTrace(steps: ExecutionTrace['steps']): ExecutionTrace {
    return {
        id: 'trace_s544',
        sessionId: 'sess_s544',
        userInput: 'teste',
        startTime: Date.now(),
        steps,
        status: 'completed',
    };
}

function makeFakeAgent(opts: {
    motorResposta?: object | null;
    motorStatus?: string;
    motorDelayMs?: number;
    exigeFerramenta?: boolean;
    lastToolExecution?: { toolName: string; toolOutput: string; intent: string; category: string } | null;
    observer?: Partial<ObserverValidator>;
}) {
    let llmJudgeCalls = 0;
    const pf = {
        getBudgetAuxiliar: () => ({ timeoutMs: 30_000, origem: 'padrao', latenciaTipicaMs: null }),
        chatWithFallback: async () => {
            llmJudgeCalls++;
            if (opts.motorDelayMs && opts.motorDelayMs > 0) {
                await new Promise(r => setTimeout(r, opts.motorDelayMs));
            }
            return {
                status: opts.motorStatus ?? 'success',
                content: opts.motorResposta ? JSON.stringify(opts.motorResposta) : '',
                attempts: [],
            };
        },
    } as any;
    const motor = new ValidationEngine(pf, criarRegistroPadrao(), () => undefined);
    const a = Object.create(AgentLoop.prototype) as any;
    a.activeTurnStates = new Map();
    a.motorDeValidacao = motor;
    a.memory = { getPreferences: () => [] };
    a.reflectionMemory = { findToolFailures: () => null, record: () => {} };
    a.observer = opts.observer ?? {
        validateResponseCommit: async () => ({ valid: true, hallucinationRisk: 0, blocked: false, validationMs: 1 }),
        validateGrounding: async () => ({ state: 'NOT_APPLICABLE', claims: [], reason: 'ok', elapsedMs: 1, budgetMs: 1000, budgetOrigin: 'padrao' }),
    };
    const state = a.getTurnState('conv_s544');
    state.exigeFerramenta = opts.exigeFerramenta;
    state.lastToolExecution = opts.lastToolExecution ?? null;
    return {
        agent: a as {
            commitResponse: (
                response: string,
                userText: string,
                trace: ExecutionTrace,
                conversationId: string,
                signal?: AbortSignal,
                toolFailureCount?: number,
                channelContext?: any,
            ) => Promise<string>;
            verificarAcaoAfirmada: (
                response: string,
                userText: string,
                conversationId: string,
                toolFailureCount: number,
                signal?: AbortSignal,
                channelContext?: any,
                trace?: ExecutionTrace,
            ) => Promise<string>;
        },
        getLlmJudgeCalls: () => llmJudgeCalls,
    };
}

async function main(): Promise<void> {
    const prevConf = process.env.CONFERENCIA_DA_CONVERSA;
    delete process.env.CONFERENCIA_DA_CONVERSA;

    try {
        console.log('\n=== S544-1 — Descritor qualidade_da_resposta exige checagem individual e estados ===');
        {
            const textoChecklist = descritorQualidadeDaResposta.checklist.join('\n');
            assert(/INDIVIDUALMENTE/.test(textoChecklist), 'checklist exige verificar cada ação afirmada individualmente');
            assert(/solicitada.*iniciada.*concluida.*falhou.*adiada.*entrega_confirmada/i.test(textoChecklist), 'checklist diferencia todos os estados de execução e entrega');
            assert(/NÃO é evidência de outra ação/i.test(textoChecklist), 'checklist proíbe usar execução de outra tool como evidência de envio');
        }

        console.log('\n=== S544-2 — Registro determinístico FIFO e tratamento uniforme das 4 ferramentas de entrega ===');
        {
            // Pareamento FIFO: 2 chamadas consecutivas de memory_write (1ª falha, 2ª conclui)
            const traceFifo = makeTrace([
                { step: 1, type: 'tool_call', timestamp: 1, data: { tool: 'memory_write', input: { key: 'k1' } } },
                { step: 1, type: 'tool_call', timestamp: 2, data: { tool: 'memory_write', input: { key: 'k2' } } },
                { step: 1, type: 'tool_result', timestamp: 3, data: { tool: 'memory_write', success: false, error: 'lock' } },
                { step: 1, type: 'tool_result', timestamp: 4, data: { tool: 'memory_write', success: true, output: 'ok' } },
                { step: 2, type: 'tool_call', timestamp: 5, data: { tool: 'send_document', input: { path: 'a.pdf' } } },
                { step: 2, type: 'tool_result', timestamp: 6, data: { tool: 'send_document', success: true, deferred: true, output: 'deferred' } },
                { step: 3, type: 'tool_call', timestamp: 7, data: { tool: 'send_image', input: { path: 'img.png' } } },
                { step: 3, type: 'tool_result', timestamp: 8, data: { tool: 'send_image', success: true, output: 'sent' } },
                { step: 4, type: 'tool_call', timestamp: 9, data: { tool: 'exec_command', input: { command: 'ls' } } },
            ]);
            const reg = AgentLoop.montarRegistroDeExecucaoDoTurno(traceFifo, undefined, 1);
            assert(reg.includes('[1] ferramenta=memory_write estado=falhou') && reg.includes('[2] ferramenta=memory_write estado=concluida'),
                'pareamento FIFO preserva ordem distinta para duas chamadas consecutivas da mesma ferramenta', reg);
            assert(!reg.includes('ferramenta=memory_write estado=iniciada'),
                'nenhuma chamada pareada fica presa como iniciada', reg);
            assert(reg.includes('ferramenta=send_document estado=adiada') && reg.includes('ferramenta=send_image estado=entrega_confirmada'),
                'distingue send_document adiada e send_image entrega_confirmada', reg);
            assert(reg.includes('ferramenta=exec_command estado=iniciada'), 'exec_command sem tool_result aparece como iniciada', reg);
            assert(reg.includes('Entregas de mídia confirmadas neste turno: send_image.'), 'lista entregas confirmadas uniformemente', reg);
            assert(reg.includes('Entregas de mídia adiadas (aguardando validação final, ainda NÃO entregues): send_document.'), 'lista entregas adiadas uniformemente', reg);
            assert(reg.includes('Entregas de mídia NÃO executadas neste turno: send_audio, send_video.'), 'lista entregas não executadas cobrindo as 4 ferramentas uniformemente', reg);

            // send_video e send_audio confirmados
            const traceVideoAudio = makeTrace([
                { step: 1, type: 'tool_call', timestamp: 1, data: { tool: 'send_audio', input: {} } },
                { step: 1, type: 'tool_result', timestamp: 2, data: { tool: 'send_audio', success: true, output: 'sent' } },
                { step: 2, type: 'tool_call', timestamp: 3, data: { tool: 'send_video', input: {} } },
                { step: 2, type: 'tool_result', timestamp: 4, data: { tool: 'send_video', success: true, output: 'sent' } },
            ]);
            const regVA = AgentLoop.montarRegistroDeExecucaoDoTurno(traceVideoAudio, undefined, 0);
            assert(regVA.includes('Entregas de mídia confirmadas neste turno: send_audio, send_video.')
                && regVA.includes('Entregas de mídia NÃO executadas neste turno: send_document, send_image.'),
                'send_audio e send_video tratados simetricamente com send_document e send_image', regVA);
        }

        console.log('\n=== S544-3 — ObserverValidator bloqueia claimed_without_execution após outra tool ===');
        {
            const pfObserver = {
                getBudgetAuxiliar: () => ({ timeoutMs: 30_000, origem: 'padrao', latenciaTipicaMs: null }),
                chatWithFallback: async () => ({
                    status: 'success',
                    content: JSON.stringify({
                        estado: 'reprovado',
                        itens: [],
                        tipo_de_falha: 'claimed_without_execution',
                        motivo: 'A resposta afirma envio de áudio, mas apenas memory_write rodou.',
                        mensagem_ao_usuario: 'Salvei sua preferência na memória, mas não cheguei a enviar o áudio. Quer que eu envie agora?',
                    }),
                    attempts: [],
                }),
            } as any;
            const obs = new ObserverValidator(pfObserver);
            const commit = await obs.validateResponseCommit(
                'Estou assistindo Blade Runner 1982.',
                'memory_write',
                'Saved memory key interesse_cinema',
                '✅ Resposta enviada via áudio!',
            );
            assert(commit.blocked === true && commit.failureType === 'claimed_without_execution',
                'ObserverValidator.validateResponseCommit bloqueia claimed_without_execution quando outra tool rodou', commit);
            assert(/não cheguei a enviar o áudio/.test(commit.correctedResponse ?? ''),
                'mensagem honesta propagada pelo validateResponseCommit', commit);
        }

        console.log('\n=== S544-4 — Conversa casual (ADR-042): 0 chamadas ao juiz por padrão, ativa só com CONFERENCIA_DA_CONVERSA=ligada ===');
        {
            const { agent, getLlmJudgeCalls } = makeFakeAgent({
                exigeFerramenta: false,
                lastToolExecution: null,
                motorResposta: {
                    estado: 'reprovado',
                    itens: [],
                    tipo_de_falha: 'claimed_without_execution',
                    mensagem_ao_usuario: 'Bloqueado',
                },
            });
            const resp = await agent.commitResponse('Tudo ótimo por aqui!', 'Oi, tudo bem?', makeTrace([]), 'conv_s544');
            assert(resp === 'Tudo ótimo por aqui!' && getLlmJudgeCalls() === 0,
                'conversa casual com conferência desligada não faz chamada extra de LLM', { resp, calls: getLlmJudgeCalls() });

            process.env.CONFERENCIA_DA_CONVERSA = 'ligada';
            const { agent: agentConf, getLlmJudgeCalls: getConfCalls } = makeFakeAgent({
                exigeFerramenta: false,
                lastToolExecution: null,
                motorResposta: {
                    estado: 'reprovado',
                    itens: [],
                    tipo_de_falha: 'claimed_without_execution',
                    mensagem_ao_usuario: 'Ainda não enviei o áudio. Quer que eu envie agora?',
                },
            });
            const respConf = await agentConf.commitResponse('Respondi via áudio!', 'E Nexus', makeTrace([]), 'conv_s544');
            delete process.env.CONFERENCIA_DA_CONVERSA;
            assert(/Ainda não enviei o áudio/.test(respConf) && getConfCalls() === 1,
                'com CONFERENCIA_DA_CONVERSA=ligada, conversa casual aciona o juiz e bloqueia afirmação falsa', { respConf, calls: getConfCalls() });
        }

        console.log('\n=== S544-5 — Atalho determinístico (KNOWN_GOOD_TOOLS): 0 overhead limpo, bloqueia em falha parcial ===');
        {
            const pfDet = {
                getBudgetAuxiliar: () => ({ timeoutMs: 30_000, origem: 'padrao', latenciaTipicaMs: null }),
                chatWithFallback: async () => ({ status: 'success', content: '{}', attempts: [] }),
            } as any;
            const obs = new ObserverValidator(pfDet);

            const { agent: agentClean, getLlmJudgeCalls: getCleanCalls } = makeFakeAgent({
                exigeFerramenta: false,
                lastToolExecution: { toolName: 'weather', toolOutput: 'Maringá: 27°C', intent: 'clima', category: 'lookup' },
                observer: obs,
                motorResposta: { estado: 'aprovado', itens: [], tipo_de_falha: 'none' },
            });
            const traceClean = makeTrace([
                { step: 1, type: 'tool_call', timestamp: 1, data: { tool: 'weather', input: { city: 'Maringa' } } },
                { step: 1, type: 'tool_result', timestamp: 2, data: { tool: 'weather', success: true, output: 'Maringá: 27°C' } },
            ]);
            const respClean = await agentClean.commitResponse('Faz 27°C em Maringá.', 'Como está o tempo?', traceClean, 'conv_s544');
            assert(respClean === 'Faz 27°C em Maringá.' && getCleanCalls() === 0,
                'atalho determinístico limpo (weather sem falha e conferência desligada) não adiciona chamada extra ao juiz', { calls: getCleanCalls() });

            const { agent: agentPartialFail, getLlmJudgeCalls: getPartialCalls } = makeFakeAgent({
                exigeFerramenta: false,
                lastToolExecution: { toolName: 'weather', toolOutput: 'Maringá: 27°C', intent: 'clima', category: 'lookup' },
                observer: obs,
                motorResposta: {
                    estado: 'reprovado',
                    itens: [],
                    tipo_de_falha: 'claimed_without_execution',
                    mensagem_ao_usuario: 'Consultei o clima, mas o envio do documento falhou.',
                },
            });
            const tracePartial = makeTrace([
                { step: 1, type: 'tool_call', timestamp: 1, data: { tool: 'weather', input: { city: 'Maringa' } } },
                { step: 1, type: 'tool_result', timestamp: 2, data: { tool: 'weather', success: true, output: 'Maringá: 27°C' } },
                { step: 2, type: 'tool_call', timestamp: 3, data: { tool: 'send_document', input: { path: 'clima.pdf' } } },
                { step: 2, type: 'tool_result', timestamp: 4, data: { tool: 'send_document', success: false, error: 'timeout' } },
            ]);
            const respPartial = await agentPartialFail.commitResponse(
                'Enviei o PDF com a previsão!',
                'Mande o clima em PDF',
                tracePartial,
                'conv_s544',
                undefined,
                1,
            );
            assert(/envio do documento falhou/.test(respPartial) && getPartialCalls() === 1,
                'atalho determinístico com falha parcial no turno aciona o juiz e bloqueia afirmação falsa', { respPartial, calls: getPartialCalls() });
        }

        console.log('\n=== S544-6 — Solicitação real de ferramenta (exigeFerramenta=true, 0 tools) aciona juiz ===');
        {
            const { agent, getLlmJudgeCalls } = makeFakeAgent({
                exigeFerramenta: true,
                lastToolExecution: null,
                motorResposta: {
                    estado: 'reprovado',
                    itens: [],
                    tipo_de_falha: 'claimed_without_execution',
                    mensagem_ao_usuario: 'Não criei o arquivo ainda — nenhuma ferramenta rodou.',
                },
            });
            const resp = await agent.commitResponse('Arquivo criado com sucesso!', 'Crie um arquivo notas.txt', makeTrace([]), 'conv_s544');
            assert(/Não criei o arquivo/.test(resp) && getLlmJudgeCalls() === 1,
                'solicitação real de ferramenta sem execução aciona o juiz e bloqueia afirmação falsa', { resp, calls: getLlmJudgeCalls() });
        }

        console.log('\n=== S544-7 — Fail-open em timeout e VALIDACAO_ACAO_AFIRMADA=off preservados ===');
        {
            const { agent: agentTimeout } = makeFakeAgent({
                exigeFerramenta: true,
                lastToolExecution: null,
                motorResposta: null,
                motorStatus: 'timeout',
            });
            const respTimeout = await agentTimeout.commitResponse('Criei o arquivo.', 'Crie um arquivo', makeTrace([]), 'conv_s544');
            assert(respTimeout === 'Criei o arquivo.', 'timeout do motor preserva fail-open (ADR-015)', respTimeout);

            process.env.VALIDACAO_ACAO_AFIRMADA = 'off';
            const { agent: agentOff, getLlmJudgeCalls: getOffCalls } = makeFakeAgent({
                exigeFerramenta: true,
                lastToolExecution: null,
                motorResposta: { estado: 'reprovado', itens: [], tipo_de_falha: 'claimed_without_execution', mensagem_ao_usuario: 'bloqueado' },
            });
            const respOff = await agentOff.commitResponse('Texto qualquer', 'Crie arquivo', makeTrace([]), 'conv_s544');
            delete process.env.VALIDACAO_ACAO_AFIRMADA;
            assert(respOff === 'Texto qualquer' && getOffCalls() === 0, 'VALIDACAO_ACAO_AFIRMADA=off continua desligando o portão', respOff);
        }

        console.log('\n=== S544-8 — Comparação de latência (juiz simulado de 50 ms) ===');
        {
            const DELAY_MS = 50;
            const { agent: agentCasual, getLlmJudgeCalls: casualCalls } = makeFakeAgent({
                exigeFerramenta: false,
                lastToolExecution: null,
                motorDelayMs: DELAY_MS,
                motorResposta: { estado: 'aprovado', itens: [], tipo_de_falha: 'none' },
            });
            const t0Casual = Date.now();
            await agentCasual.commitResponse('Olá! Como posso ajudar?', 'Oi, tudo bem?', makeTrace([]), 'conv_s544');
            const casualMs = Date.now() - t0Casual;

            const pfDet = {
                getBudgetAuxiliar: () => ({ timeoutMs: 30_000, origem: 'padrao', latenciaTipicaMs: null }),
                chatWithFallback: async () => ({ status: 'success', content: '{}', attempts: [] }),
            } as any;
            const { agent: agentDet, getLlmJudgeCalls: detCalls } = makeFakeAgent({
                exigeFerramenta: false,
                lastToolExecution: { toolName: 'weather', toolOutput: '25°C', intent: 'clima', category: 'lookup' },
                observer: new ObserverValidator(pfDet),
                motorDelayMs: DELAY_MS,
                motorResposta: { estado: 'aprovado', itens: [], tipo_de_falha: 'none' },
            });
            const traceDet = makeTrace([
                { step: 1, type: 'tool_call', timestamp: 1, data: { tool: 'weather', input: {} } },
                { step: 1, type: 'tool_result', timestamp: 2, data: { tool: 'weather', success: true, output: '25°C' } },
            ]);
            const t0Det = Date.now();
            await agentDet.commitResponse('Faz 25°C.', 'Clima?', traceDet, 'conv_s544');
            const detMs = Date.now() - t0Det;

            const { agent: agentReq, getLlmJudgeCalls: reqCalls } = makeFakeAgent({
                exigeFerramenta: true,
                lastToolExecution: null,
                motorDelayMs: DELAY_MS,
                motorResposta: { estado: 'aprovado', itens: [], tipo_de_falha: 'none' },
            });
            const t0Req = Date.now();
            await agentReq.commitResponse('Feito!', 'Crie um arquivo', makeTrace([]), 'conv_s544');
            const reqMs = Date.now() - t0Req;

            console.log(`  [LATENCIA] casual=${casualMs}ms (calls=${casualCalls()}) | atalho=${detMs}ms (calls=${detCalls()}) | solicitacao_ferramenta=${reqMs}ms (calls=${reqCalls()})`);
            assert(casualCalls() === 0 && casualMs < DELAY_MS, 'latência em conversa casual sem overhead do juiz', { casualMs, calls: casualCalls() });
            assert(detCalls() === 0 && detMs < DELAY_MS, 'latência em atalho determinístico limpo sem overhead do juiz', { detMs, calls: detCalls() });
            assert(reqCalls() === 1 && reqMs >= DELAY_MS - 10, 'solicitação real de ferramenta passa pelo juiz normalmente', { reqMs, calls: reqCalls() });
        }
    } finally {
        if (prevConf !== undefined) process.env.CONFERENCIA_DA_CONVERSA = prevConf;
        else delete process.env.CONFERENCIA_DA_CONVERSA;
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S544 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    if (failed > 0) process.exitCode = 1;
}

main().catch(err => {
    console.error('S544 erro inesperado:', err);
    process.exitCode = 1;
});
