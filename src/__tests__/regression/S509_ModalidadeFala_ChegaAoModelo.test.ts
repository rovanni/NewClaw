/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S509 (ADR-048: na voz, a fala não lê símbolos e a resposta é curta)
 *
 * Queixa real (operadora, 01/12/2026): na interface de voz o NewClaw lia emojis, marcação e a resposta inteira ("vai chover
 * amanhã?" virava título, lista de campos e emojis). Causa: o modelo nunca soube que o pedido foi falado. A janela de voz
 * mandava só `{ sessionId, message }`, e a nota de voz do Telegram era marcada `type: 'voice'`, mas esse tipo só ia para o
 * log; a transcrição entrava no texto sem marca nenhuma.
 *
 * O que este teste cobra:
 *   1. POST /api/chat: `modalidade: "fala"` vira `metadata.modalidade`; outro valor ou ausente → nada (texto, como antes).
 *   2. turn-client.js público: `send({ modalidade: 'fala' })` manda o campo; sem ele (ou com outro valor), não manda.
 *   3. Transcrição: nota de voz (`voice`) marca a modalidade; arquivo de áudio (`audio`) não; o resto do metadata fica.
 *   4. MessageBus real: a nota de voz transcrita chega ao núcleo (AgentLoop.process) com a modalidade no contexto do turno;
 *      uma mensagem de texto chega sem ela.
 *   5. SessionContext real: com a modalidade, o bloco [ESTADO] leva a regra de voz; sem ela, nada muda (regressão textual).
 *   6. AgentLoop entrega o metadata do turno ao SessionContext (é por onde a regra entra na conversa).
 *   7. Objetivo: GoalStore grava e lê a modalidade; o orquestrador a põe no goal; a retomada depois de uma aprovação
 *      a devolve ao contexto; a mensagem final composta e o juiz de conclusão recebem a regra só no pedido falado.
 *   8. Fala do Telegram (`textoParaFala`): emoji não chega ao sintetizador; palavra, número e URL ficam.
 *
 * Execução: npx ts-node src/__tests__/regression/S509_ModalidadeFala_ChegaAoModelo.test.ts
 */

import * as fs from 'fs';
import * as path from 'path';
import express from 'express';
import Database from 'better-sqlite3';
import type { AddressInfo } from 'net';
import type { NormalizedMessage, NormalizedResponse, ChannelAdapter, ChannelAttachment } from '../../channels/ChannelAdapter';

const { createChatRouter } = require('../../dashboard/routes/chat') as typeof import('../../dashboard/routes/chat');
const { MessageBus } = require('../../channels/MessageBus') as typeof import('../../channels/MessageBus');
const { appendTranscription } = require('../../core/agentMediaHandlers') as typeof import('../../core/agentMediaHandlers');
const { SessionContext } = require('../../session/SessionContext') as typeof import('../../session/SessionContext');
const { REGRA_DA_RESPOSTA_FALADA } = require('../../loop/agentPrompts') as typeof import('../../loop/agentPrompts');
const { GoalStore } = require('../../loop/GoalStore') as typeof import('../../loop/GoalStore');
const { GoalOrchestrator } = require('../../loop/GoalOrchestrator') as typeof import('../../loop/GoalOrchestrator');
const { GoalExecutionLoop } = require('../../loop/GoalExecutionLoop') as typeof import('../../loop/GoalExecutionLoop');
const { descritorConclusaoDoObjetivo } = require('../../validation/tipos/demaisTipos') as typeof import('../../validation/tipos/demaisTipos');
const { textoParaFala } = require('../../tools/send_audio') as typeof import('../../tools/send_audio');

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string, detail?: unknown): void {
    if (condition) { console.log(`  OK ${message}`); passed++; }
    else { console.error(`  FALHOU: ${message}`, detail ?? ''); failed++; }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    while (!pred() && Date.now() - start < timeoutMs) await sleep(10);
}
const SRC = path.join(__dirname, '../..');
const lerSrc = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf-8');
const MARCA_DA_REGRA = '[MODALIDADE: FALA]';
const importEsm = new Function('u', 'return import(u)') as (u: string) => Promise<any>;

async function main(): Promise<void> {
    console.log('\n=== S509-1 — POST /api/chat: modalidade "fala" vira metadata; outro valor ou ausente, não ===');
    {
        const recebidas: NormalizedMessage[] = [];
        const controller = {
            getMessageBus: () => ({ processMessage: async (m: NormalizedMessage) => { recebidas.push(m); } }),
            getWebAdapter: () => ({ registerAsyncTurn: () => {} }),
        };
        const app = express();
        app.use(express.json());
        app.use('/api/chat', createChatRouter({ config: {} as any, controller: controller as any, memoryManager: {} as any } as any));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((r) => server.once('listening', r));
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        try {
            const post = (body: unknown) => fetch(base + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            const r = await Promise.all([
                post({ message: 'vai chover amanhã?', sessionId: 'voz-1', modalidade: 'fala' }),
                post({ message: 'oi', sessionId: 'c1', modalidade: 'texto' }),
                post({ message: 'oi', sessionId: 'c1', modalidade: 'FALA' }),
                post({ message: 'oi', sessionId: 'c1' }),
                post({ message: 'oi', sessionId: 'c1', client: 'newclaw-ivox', modalidade: 'fala' }),
            ]);
            await waitFor(() => recebidas.length >= 5);
            assert(r.every((x) => x.status === 202), 'os cinco pedidos são aceitos (o campo é opcional)', r.map((x) => x.status));
            const porTexto = (sessionId: string, texto: string) => recebidas.filter((m) => m.chatId === sessionId && m.text === texto);
            const fala = porTexto('voz-1', 'vai chover amanhã?')[0];
            assert(fala?.metadata?.modalidade === 'fala', 'modalidade "fala" chega em metadata.modalidade', fala?.metadata);
            const semFala = porTexto('c1', 'oi').filter((m) => m.metadata?.cliente !== 'newclaw-ivox');
            assert(semFala.length === 3 && semFala.every((m) => m.metadata === undefined),
                '"texto", "FALA" e ausente não criam metadata nenhum (o pedido escrito fica como antes)', semFala.map((m) => m.metadata));
            const comCliente = porTexto('c1', 'oi').find((m) => m.metadata?.cliente === 'newclaw-ivox');
            assert(comCliente?.metadata?.modalidade === 'fala' && comCliente.metadata.cliente === 'newclaw-ivox', 'cliente e modalidade convivem', comCliente?.metadata);
        } finally {
            server.close();
        }
    }

    console.log('\n=== S509-2 — turn-client.js público manda a modalidade só quando é "fala" ===');
    {
        const src = lerSrc('dashboard/public/turn-client.js');
        const { createTurnClient } = await importEsm('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
        const corpos: any[] = [];
        const fetchFalso = async (_url: string, init: any) => {
            corpos.push(JSON.parse(init.body));
            return { status: 202, json: async () => ({ success: true, turnId: 't', sessionId: 's' }), text: async () => '' };
        };
        const turnos = createTurnClient({ fetch: fetchFalso, client: 'newclaw-ivox' });
        await turnos.send({ sessionId: 's', message: 'vai chover?', modalidade: 'fala' });
        await turnos.send({ sessionId: 's', message: 'oi' });
        await turnos.send({ sessionId: 's', message: 'oi', modalidade: 'audio' });
        assert(corpos[0]?.modalidade === 'fala' && corpos[0].client === 'newclaw-ivox', 'com modalidade "fala": o corpo leva o campo', corpos[0]);
        assert(!('modalidade' in corpos[1]) && !('modalidade' in corpos[2]), 'sem modalidade, ou com outro valor: o corpo não leva o campo', corpos.slice(1));
    }

    console.log('\n=== S509-3 — transcrição: nota de voz marca a modalidade; arquivo de áudio não ===');
    {
        const msg = (type: NormalizedMessage['type'], metadata?: Record<string, unknown>): NormalizedMessage =>
            ({ messageId: 'm', channel: 'telegram', userId: 'u', type, text: '', metadata });
        const voz = msg('voice', { quotedText: 'mensagem citada' });
        appendTranscription(voz, 'vai chover amanhã', 'voice');
        assert(voz.text === 'vai chover amanhã' && voz.metadata?.modalidade === 'fala' && voz.metadata.quotedText === 'mensagem citada',
            'voice: texto transcrito, modalidade "fala" e o metadata anterior preservado', voz);
        const arquivo = msg('audio');
        appendTranscription(arquivo, 'trecho de um podcast', 'audio');
        assert(arquivo.text === '[TRANSCRIÇÃO DO ÁUDIO]: trecho de um podcast' && arquivo.metadata?.modalidade === undefined, 'audio (arquivo): transcrito, sem modalidade', arquivo);
    }

    console.log('\n=== S509-4 — MessageBus real: a nota de voz chega ao núcleo com a modalidade; o texto, sem ===');
    {
        const chamadas: unknown[][] = [];
        const fakeAgentLoop = {
            process: async (...args: unknown[]) => { chamadas.push(args); return { text: 'Amanhã não chove.' }; },
        } as unknown as import('../../loop/AgentLoop').AgentLoop;
        const fakeSession = {
            recordUserMessage: async () => 1,
            buildContext: async () => ({ messages: [] as unknown[] }),
            recordAssistantMessage: async () => 2,
        } as unknown as import('../../session/SessionManager').SessionManager;
        const enviados: NormalizedResponse[] = [];
        const fakeAdapter = {
            channelType: 'telegram', displayName: 'fake S509', isConnected: true,
            start: async () => {}, stop: async () => {}, healthCheck: async () => ({ ok: true }),
            send: async (r: NormalizedResponse) => { enviados.push(r); },
            sendTypingIndicator: async () => {},
        };
        const bus = new MessageBus(fakeAgentLoop, fakeSession);
        bus.registerAdapter(fakeAdapter as unknown as ChannelAdapter);
        // O handler real de voz (AgentController) chama transcribeAttachment, que termina em appendTranscription. Aqui o Whisper
        // é imitado: o que importa é o caminho do MessageBus depois da transcrição.
        bus.registerMediaHandler('voice', async (m: NormalizedMessage, a: ChannelAttachment) => { appendTranscription(m, 'vai chover amanhã', a.type); return null; });
        await bus.processMessage({
            messageId: 'v1', channel: 'telegram', userId: 'u509', userName: 'U', type: 'voice', text: '', chatId: 'c509', rawContext: {},
            attachments: [{ type: 'voice', fileId: 'f1', mimeType: 'audio/ogg' }], metadata: {},
        });
        await waitFor(() => enviados.length >= 1);
        await bus.processMessage({ messageId: 't1', channel: 'telegram', userId: 'u509', userName: 'U', type: 'text', text: 'e depois de amanhã?', chatId: 'c509', rawContext: {} });
        await waitFor(() => enviados.length >= 2);
        const ctxVoz = chamadas[0]?.[3] as { metadata?: Record<string, unknown> } | undefined;
        const ctxTexto = chamadas[1]?.[3] as { metadata?: Record<string, unknown> } | undefined;
        assert(chamadas[0]?.[1] === 'vai chover amanhã' && ctxVoz?.metadata?.modalidade === 'fala',
            'nota de voz: o núcleo recebe a transcrição e o contexto com modalidade "fala"', { texto: chamadas[0]?.[1], ctx: ctxVoz });
        assert(chamadas[1]?.[1] === 'e depois de amanhã?' && ctxTexto?.metadata?.modalidade === undefined,
            'mensagem de texto: o contexto chega sem modalidade', ctxTexto);

        // Mensagens que esperam a vez viram um turno só (S469). Uma falada que se junta a uma escrita não perde o fato.
        let liberar = null as (() => void) | null;
        const antes = chamadas.length;
        const segurada = { process: async (...args: unknown[]) => { chamadas.push(args); if (chamadas.length === antes + 1) await new Promise<void>((r) => { liberar = r; }); return { text: 'ok' }; } };
        const bus2 = new MessageBus(segurada as unknown as import('../../loop/AgentLoop').AgentLoop, fakeSession);
        bus2.registerAdapter(fakeAdapter as unknown as ChannelAdapter);
        const texto = (id: string, text: string, metadata?: Record<string, unknown>): NormalizedMessage =>
            ({ messageId: id, channel: 'telegram', userId: 'u509b', userName: 'U', type: 'text', text, chatId: 'c509b', rawContext: {}, metadata });
        await bus2.processMessage(texto('g1', 'primeira'));
        await waitFor(() => chamadas.length >= antes + 1);
        await bus2.processMessage(texto('g2', 'segunda, escrita'));
        await bus2.processMessage(texto('g3', 'terceira, falada', { modalidade: 'fala' }));
        (liberar as (() => void) | null)?.();
        await waitFor(() => chamadas.length >= antes + 2);
        const juntas = chamadas[antes + 1];
        assert(juntas?.[1] === 'segunda, escrita\nterceira, falada' && (juntas?.[3] as any)?.metadata?.modalidade === 'fala',
            'turno juntado: com uma mensagem falada no grupo, o turno vai com modalidade "fala"', { texto: juntas?.[1], ctx: juntas?.[3] });
    }

    console.log('\n=== S509-5 — SessionContext real: regra de voz no [ESTADO] só com a modalidade ===');
    {
        const sm = {
            buildContext: async () => ({ messages: [] }),
            compactarParaCaber: async () => ({ tokensAntes: 0, tokensDepois: 0, resumidas: 0 }),
            getOrCreateSession: async () => ({ getStats: () => ({ totalEntries: 0, checkpointCount: 0 }) }),
            getCheckpointSummary: () => undefined,
            getActiveFilesBlock: () => '',
            getDeliveredArtifactsBlock: () => '',
        };
        const sc = Object.create(SessionContext.prototype) as InstanceType<typeof SessionContext>;
        Object.assign(sc as any, { sessionManager: sm, contextBuilder: { buildContext: async () => '' } });
        const chave = { channel: 'web', userId: 'voz-1' } as any;
        const comFala = await sc.buildLLMMessages(chave, 'PROMPT', 'vai chover amanhã?', undefined, undefined, { modalidade: 'fala' });
        const semFala = await sc.buildLLMMessages(chave, 'PROMPT', 'vai chover amanhã?', undefined, undefined, undefined);
        const outroValor = await sc.buildLLMMessages(chave, 'PROMPT', 'vai chover amanhã?', undefined, undefined, { modalidade: 'texto', quotedText: 'x' });
        const sistema = (r: { messages: Array<{ role: string; content: string }> }) => r.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
        assert(sistema(comFala).includes(REGRA_DA_RESPOSTA_FALADA), 'pedido falado: a regra de voz inteira vai numa mensagem de sistema', sistema(comFala).slice(0, 400));
        assert(!sistema(semFala).includes(MARCA_DA_REGRA) && !sistema(outroValor).includes(MARCA_DA_REGRA),
            'pedido escrito (sem modalidade ou com outro valor): nenhuma regra de voz', sistema(outroValor).slice(0, 400));
        const resto = (r: { messages: Array<{ role: string; content: string }> }) => r.messages.map((m) => m.content.replace(`\n\n${REGRA_DA_RESPOSTA_FALADA}`, '')).join('\n');
        assert(resto(comFala) === resto(semFala), 'fora a regra, as mensagens ao modelo são idênticas com e sem a modalidade');
        assert(REGRA_DA_RESPOSTA_FALADA.includes('primeira frase') && /emojis/.test(REGRA_DA_RESPOSTA_FALADA) && /Markdown/.test(REGRA_DA_RESPOSTA_FALADA),
            'a regra pede a resposta na primeira frase, sem emojis e sem Markdown (D2)');
    }

    console.log('\n=== S509-6 — AgentLoop entrega o metadata do turno ao SessionContext ===');
    {
        const agentLoop = lerSrc('loop/AgentLoop.ts');
        assert(/buildLLMMessages\([^;]{0,300}channelContext\?\.metadata\s*[,)]/.test(agentLoop),
            'AgentLoop.run passa channelContext?.metadata a buildLLMMessages (por onde a regra entra na conversa)');
        const loop = lerSrc('loop/GoalExecutionLoop.ts');
        assert(/goalChannelContext[^\n]*=\s*\{\s*\.\.\.channelContext/.test(loop),
            'os passos do objetivo herdam o contexto do turno (com o metadata) ao chamar o AgentLoop');
    }

    console.log('\n=== S509-7 — objetivo: a modalidade é gravada, volta na retomada e chega à mensagem final ===');
    {
        const db = new Database(':memory:');
        const store = new GoalStore(db as any);
        const base = {
            sessionKey: 'web:voz-1', conversationId: 'voz-1', userIntent: 'vai chover amanhã?', objective: 'previsão', status: 'active' as const,
            currentPlan: [], attempts: [], blockers: [], toolsTried: [], strategiesTried: [], retryBudget: 1, replanBudget: 1, confidence: 0.8,
            requiresAuth: false, authorizationScope: [], expiresAt: Date.now() + 60_000, successCriteria: [],
        };
        const gFala = store.create({ ...base, modalidade: 'fala' } as any);
        const gTexto = store.create({ ...base, sessionKey: 'web:c1', conversationId: 'c1' } as any);
        assert(store.getById(gFala.id)?.modalidade === 'fala', 'GoalStore grava e lê modalidade "fala"', store.getById(gFala.id)?.modalidade);
        assert(store.getById(gTexto.id)?.modalidade === undefined, 'goal de pedido escrito: modalidade ausente');

        const orq = lerSrc('loop/GoalOrchestrator.ts');
        assert(/goalStore\.create\(\{[\s\S]{0,2500}pedidoFalado\(context\?\.metadata\)\s*\?\s*\{\s*modalidade:\s*MODALIDADE_FALA\s*\}/.test(orq),
            'o orquestrador cria o goal com a modalidade do turno');
        assert(/KERNEL_ESCALATION_PREFIX\)\)\s*\{[\s\S]{0,900}activeGoal\.modalidade === MODALIDADE_FALA[\s\S]{0,400}resumeFromKernelEscalation\(activeGoal, contextoDoGoal\)/.test(orq),
            'retomada do Kernel Gate: vale a modalidade do goal, não a da mensagem de confirmação');

        const contextos: any[] = [];
        const retomar = async (goal: any) => {
            const o = Object.create(GoalOrchestrator.prototype) as any;
            o.goalStore = { getByTxnId: () => goal };
            o.executionLoop = { resumeGoal: async (_g: unknown, ctx: unknown) => { contextos.push(ctx); return { success: true, totalCycles: 1, finalOutput: 'ok' }; } };
            await o.resumeFromAuth('txn-1', 'saída');
        };
        await retomar(store.getById(gFala.id));
        await retomar(store.getById(gTexto.id));
        assert(contextos[0]?.metadata?.modalidade === 'fala', 'retomada depois de aprovação: o contexto volta com a modalidade do goal', contextos[0]);
        assert(contextos[1]?.metadata === undefined, 'retomada de goal escrito: contexto sem metadata, como antes', contextos[1]);

        const prompts: string[] = [];
        const loop = Object.create(GoalExecutionLoop.prototype) as any;
        loop.providerFactory = { chatWithFallback: async (msgs: Array<{ content: string }>) => { prompts.push(msgs[0].content); return { status: 'success', content: 'Amanhã não chove.' }; } };
        const estado = { saidasCompletas: new Map() } as any;
        await loop.composeDeliverySummaryAfterFriction(store.getById(gFala.id), undefined, estado);
        await loop.composeDeliverySummaryAfterFriction(store.getById(gTexto.id), undefined, estado);
        assert(prompts[0]?.includes(REGRA_DA_RESPOSTA_FALADA), 'mensagem final do objetivo falado: o prompt leva a regra de voz', prompts[0]?.slice(-500));
        assert(prompts.length === 2 && !prompts[1].includes(MARCA_DA_REGRA), 'mensagem final do objetivo escrito: sem a regra', prompts[1]?.slice(-300));
        assert(prompts[0]?.replace(`\n\n${REGRA_DA_RESPOSTA_FALADA}`, '') === prompts[1], 'fora a regra, os dois prompts são iguais');

        const entradas = descritorConclusaoDoObjetivo.entradas.map((e) => e.nome);
        assert(entradas.includes('modalidade') && descritorConclusaoDoObjetivo.entradas.find((e) => e.nome === 'modalidade')?.obrigatoria === false,
            'juiz de conclusão: entrada opcional "modalidade"', entradas);
        assert(/modalidade:\s*goal\.modalidade === 'fala' \? REGRA_DA_RESPOSTA_FALADA : undefined/.test(lerSrc('loop/GoalExecutionLoop.ts')),
            'validateGoalCompletion manda a regra ao juiz só no pedido falado (resposta_ao_usuario pode ser a mensagem final)');
        db.close();
    }

    console.log('\n=== S509-8 — fala do Telegram (textoParaFala): sem emoji; palavra, número e URL ficam ===');
    {
        const escrito = '☀️ Amanhã em Cornélio Procópio: máxima de 31°C, chuva 10% 🌧️. Veja https://exemplo.com/previsao ✅. O Brasil 🇧🇷 1️⃣ 👩‍💻 👍🏽 ok.';
        const fala = textoParaFala(escrito);
        const emoji = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]/u;
        assert(!emoji.test(fala), 'nenhum emoji ou componente de emoji chega ao sintetizador', fala);
        for (const trecho of ['Amanhã em Cornélio Procópio', 'máxima de 31°C', 'chuva 10 por cento.', 'Veja exemplo.com.', 'O Brasil', ' 1 ', 'ok.']) {
            assert(fala.includes(trecho), `fica: "${trecho}"`, fala);
        }
    }

    console.log(`\n${passed} passaram, ${failed} falharam`);
    if (failed > 0) process.exit(1);
}

main().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
