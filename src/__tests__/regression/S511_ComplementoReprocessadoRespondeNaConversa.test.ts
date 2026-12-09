/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S511
 *
 * Achado real (VPS, 01–08/12/2026, 10 ocorrências): `[TelegramAdapter] send_failed ctx.reply is not a function`, sempre
 * logo depois de `orphaned_supplement_reprocessed`. O complemento mandado durante um turno, quando o turno terminava
 * sem consumi-lo, era reprocessado por MessageBus.reprocessOrphanedSupplements() como mensagem nova, com um
 * `rawContext` inventado (`crypto.randomUUID()`). Só o painel entende um id de texto. No Telegram, o aviso de fila e a
 * resposta ao complemento falhavam em `ctx.reply`, e a pessoa ficava sem resposta.
 * O que chegava era só o que vai por sendToChat, como o áudio do send_audio.
 *
 * Fix: a mensagem reprocessada responde pelo contexto da mensagem do turno, que é a mesma conversa. No painel, esse
 * contexto é o requestId de um turno já respondido. Por isso o WebChannelAdapter passa a lembrar os turnos encerrados
 * (turnosEncerrados): o que chega por um turno cuja resposta final já saiu vira entrega tardia da conversa e não
 * sobrescreve a resposta que o painel ainda vai buscar na Outbox. O aviso de fila desse turno é descartado.
 *
 * S511-1 roda o MessageBus real com o GoalOrchestrator real sem construtor, a mesma bancada de S500.
 * S511-2..4 rodam o WebChannelAdapter real.
 *
 * Execução: npx ts-node src/__tests__/regression/S511_ComplementoReprocessadoRespondeNaConversa.test.ts
 */

import * as os from 'os';
import * as path from 'path';
process.env.WORKSPACE_DIR = process.env.WORKSPACE_DIR || path.join(os.tmpdir(), 'newclaw-s511');

import Database from 'better-sqlite3';
import type { NormalizedMessage, ChannelAdapter, NormalizedResponse } from '../../channels/ChannelAdapter';
import { MessageBus } from '../../channels/MessageBus';
import { WebChannelAdapter } from '../../channels/WebChannelAdapter';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';
import { GoalStore } from '../../loop/GoalStore';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  ✅ ${msg}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${msg}`, detail ?? ''); failed++; }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    while (!pred() && Date.now() - start < timeoutMs) await sleep(10);
}

interface Interno {
    turnosAtivos: Map<string, AbortController>;
    complementosAntesDoGoal: Map<string, string[]>;
    goalStore: GoalStore;
    processarTurno: (conversationId: string, message: string) => Promise<string>;
}

/** Contexto parecido com o do grammY: só responde quem tem `reply`. */
interface CtxFalso { nome: string; reply: (texto: string) => Promise<void> }

async function main() {
    console.log('\n=== S511-1 — Telegram: a resposta ao complemento reprocessado sai pelo contexto da conversa ===');
    {
        const db = new Database(':memory:');
        const goalStore = new GoalStore(db as never);
        const orq = Object.create(GoalOrchestrator.prototype) as GoalOrchestrator;
        const interno = orq as unknown as Interno;
        interno.turnosAtivos = new Map();
        interno.complementosAntesDoGoal = new Map();
        interno.goalStore = goalStore;

        const turnos: string[] = [];
        let liberar: (() => void) | null = null;
        interno.processarTurno = async (_conv: string, message: string) => {
            turnos.push(message);
            if (turnos.length === 1) await new Promise<void>((r) => { liberar = r; });
            return `resposta a: ${message}`;   // o turno vira conversa, sem goal: o complemento sobra
        };

        const recebidos: Array<{ ctx: string; texto: string }> = [];
        const falhas: string[] = [];
        const fakeAdapter = {
            channelType: 'telegram', displayName: 'fake S511', isConnected: true,
            start: async () => {}, stop: async () => {}, healthCheck: async () => ({ ok: true }),
            // Como o TelegramAdapter.send: usa ctx.reply e registra a falha sem lançar.
            send: async (r: NormalizedResponse, context: unknown) => {
                const ctx = context as CtxFalso;
                try { await ctx.reply(r.text); }
                catch (e) { falhas.push(e instanceof Error ? e.message : String(e)); }
            },
            sendTypingIndicator: async () => {},
        };
        const fakeAgentLoop = { process: async () => 'nunca' } as unknown as import('../../loop/AgentLoop').AgentLoop;
        const fakeSession = {
            recordUserMessage: async () => 1,
            buildContext: async () => ({ messages: [] as unknown[] }),
            recordAssistantMessage: async () => 2,
        } as unknown as import('../../session/SessionManager').SessionManager;
        const bus = new MessageBus(fakeAgentLoop, fakeSession);
        bus.registerAdapter(fakeAdapter as unknown as ChannelAdapter);
        bus.setGoalOrchestrator(orq);

        const ctx = (nome: string): CtxFalso => ({ nome, reply: async (texto: string) => { recebidos.push({ ctx: nome, texto }); } });
        let seq = 0;
        const msg = (text: string, c: CtxFalso): NormalizedMessage =>
            ({ messageId: `m${++seq}`, channel: 'telegram', userId: 'u511', userName: 'U', type: 'text', text, rawContext: c, chatId: 'u511' });

        await bus.processMessage(msg('oi, tudo bem?', ctx('turno')));
        await waitFor(() => liberar !== null);
        await bus.processMessage(msg('e a previsão do tempo?', ctx('complemento')));
        liberar!();
        await waitFor(() => recebidos.some((r) => r.texto === 'resposta a: e a previsão do tempo?'));
        await sleep(100);

        assert(JSON.stringify(turnos) === JSON.stringify(['oi, tudo bem?', 'e a previsão do tempo?']),
            'o complemento sobra e é reprocessado como turno seguinte', turnos);
        assert(falhas.length === 0, 'nenhum envio falha (antes do fix: "ctx.reply is not a function", duas vezes)', falhas);
        assert(recebidos.some((r) => r.texto === 'resposta a: e a previsão do tempo?' && r.ctx === 'turno'),
            'a resposta ao complemento chega, pelo contexto da conversa do turno', recebidos);
        db.close();
    }

    console.log('\n=== S511-2a — painel: complemento responde ANTES de o painel ler a resposta do turno ===');
    {
        const web = new WebChannelAdapter();
        web.registerAsyncTurn('T1', 's1');
        await web.send({ text: 'resposta do turno', format: 'markdown' }, 'T1');
        // O complemento reprocessado responde pelo mesmo requestId: aviso de fila e depois a resposta dele.
        await web.send({ text: '🧠 Estou concluindo a tarefa anterior.', format: 'plain', provisoria: true }, 'T1');
        await web.send({ text: 'resposta do complemento', format: 'markdown' }, 'T1');
        const t1 = web.consumeOutbox('T1');
        assert(t1?.text === 'resposta do turno\n\nresposta do complemento',
            'a Outbox junta as duas respostas, sem o aviso de fila (antes do fix: só a do complemento sobrava)', t1?.text);
        await web.stop();
    }

    console.log('\n=== S511-2b — painel: complemento responde DEPOIS de o painel ler a resposta do turno ===');
    {
        const web = new WebChannelAdapter();
        web.registerAsyncTurn('T1', 's1');
        await web.send({ text: 'resposta do turno', format: 'markdown' }, 'T1');
        assert(web.consumeOutbox('T1')?.text === 'resposta do turno', 'o painel lê a resposta do turno');
        await web.send({ text: '🧠 Estou concluindo a tarefa anterior.', format: 'plain', provisoria: true }, 'T1');
        await web.send({ text: 'resposta do complemento', format: 'markdown' }, 'T1');
        assert(web.consumeOutbox('T1') === undefined, 'nada vai para a Outbox de um turno já lido (ninguém mais a lê)');

        web.registerAsyncTurn('T2', 's1');
        await web.send({ text: 'próxima resposta', format: 'markdown' }, 'T2');
        const t2 = web.consumeOutbox('T2')?.text ?? '';
        assert(t2.includes('resposta do complemento') && t2.includes('próxima resposta'),
            'a resposta do complemento chega como entrega tardia da conversa, junto da próxima resposta', t2);
        assert(!t2.includes('Estou concluindo'), 'o aviso de fila de um turno já respondido é descartado', t2);
        await web.stop();
    }

    console.log('\n=== S511-5 — painel: aviso de segredo guardado e a resposta do mesmo turno ===');
    {
        const web = new WebChannelAdapter();
        web.registerAsyncTurn('T5', 's5');
        await web.send({ text: '🔐 Guardei o segredo no cofre.', format: 'plain' }, 'T5');
        await web.send({ text: 'resposta do pedido', format: 'markdown' }, 'T5');
        const t5 = web.consumeOutbox('T5')?.text ?? '';
        assert(t5.includes('Guardei o segredo') && t5.includes('resposta do pedido'),
            'as duas mensagens do turno chegam (antes: a resposta sobrescrevia o aviso)', t5);
        await web.stop();
    }

    console.log('\n=== S511-3 — painel: aviso de fila e depois a resposta final do mesmo turno (caminho que já existia) ===');
    {
        const web = new WebChannelAdapter();
        web.registerAsyncTurn('T3', 's3');
        await web.send({ text: '🧠 Estou concluindo a tarefa anterior.', format: 'plain', provisoria: true }, 'T3');
        assert(web.consumeOutbox('T3')?.provisoria === true, 'o aviso de fila chega pela Outbox do turno');
        await web.send({ text: 'resposta final', format: 'markdown' }, 'T3');
        assert(web.consumeOutbox('T3')?.text === 'resposta final', 'a resposta final do turno, depois do aviso, ainda vai para a Outbox dele');
        await web.send({ text: 'mais tarde', format: 'markdown' }, 'T3');
        assert(web.consumeOutbox('T3') === undefined, 'o que chega depois da resposta final não vai para a Outbox do turno');
        await web.stop();
    }

    console.log('\n=== S511-4 — painel: requisição síncrona já respondida ===');
    {
        const web = new WebChannelAdapter();
        const espera = web.waitForResponse('R1', 's4', 5000);
        await web.send({ text: 'resposta síncrona', format: 'markdown' }, 'R1');
        assert((await espera).text === 'resposta síncrona', 'a requisição recebe a resposta');
        await web.send({ text: 'tardia', format: 'markdown' }, 'R1');
        assert(web.consumeOutbox('R1') === undefined, 'a entrega tardia não vai para uma Outbox que ninguém lê');
        web.registerAsyncTurn('T4', 's4');
        await web.send({ text: 'seguinte', format: 'markdown' }, 'T4');
        assert((web.consumeOutbox('T4')?.text ?? '').includes('tardia'), 'ela chega junto da próxima resposta da conversa');
        await web.stop();
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S511 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
    console.error('S511 erro inesperado:', err);
    process.exitCode = 1;
});
