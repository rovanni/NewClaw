/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S576
 *
 * Três alertas do CodeQL (gravidade alta) abertos no main em 26/12/2026:
 *
 * 1. `js/polynomial-redos` em `GoalPlanner.buildReplanPrompt`: uma expressão com treze alternativas lia a descrição do bloqueio, que é
 *    prosa do validador (LLM), para decidir se a falha tinha sido estouro de contexto. Tempo quadrático (medido em 26/12/2026: 20 mil
 *    caracteres, 119 ms; 40 mil, 501 ms), e a conclusão era afirmada como fato: "apenas texto foi criado" virava "ler o arquivo
 *    inteiro excedeu o limite". Regex interpretando semântica (RESPONSABILIDADE_ANTES_DO_MECANISMO) e causa adivinhada
 *    (NUNCA_ADIVINHAR). A dica saiu; o aviso de arquivo grande continua onde o tamanho é medido (`read_tool`).
 * 2. `js/unvalidated-dynamic-method-call` em `MessageBus`: o comando prioritário vem do texto da pessoa. A busca é num `Map`, então só
 *    alcança o que foi registrado. A leitura do trecho achou um defeito ao lado: a falha do comando era engolida. Um `/cancelar` que
 *    quebrava não respondia nada, e o log dizia "executado".
 * 3. `js/clear-text-logging` no S528: falso positivo (dados inventados num servidor de teste). O diagnóstico passou a imprimir só o
 *    código e o erro, que é o que a asserção usa.
 *
 * Execução: npx ts-node src/__tests__/regression/S576_AlertasDoCodeQL.test.ts
 */
process.env.WORKSPACE_DIR = process.env.WORKSPACE_DIR || require('path').join(require('os').tmpdir(), 's576');

import { GoalPlanner } from '../../loop/GoalPlanner';
import { Goal, GoalBlocker } from '../../loop/GoalTypes';
import { MessageBus } from '../../channels/MessageBus';
import { ChannelAdapter, NormalizedMessage } from '../../channels/ChannelAdapter';

let passed = 0;
let failed = 0;
function assert(ok: boolean, m: string, d?: unknown): void {
    if (ok) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

async function promptDoReplano(descricao: string): Promise<{ prompt: string; ms: number }> {
    let prompt = '';
    const chat = async (messages: Array<{ content: string }>) => {
        prompt ||= messages[0]?.content ?? '';
        return { status: 'success', attempts: [], content: JSON.stringify({ steps: [{ id: 'step_1', description: 'ler', toolName: 'read', toolArgs: { path: 'a.txt' } }], strategy: 's' }) };
    };
    const planner = new GoalPlanner(
        { getProviderWithModel: () => ({ chat }), chatWithFallback: chat } as never,
        { findBlockerLessons: () => '', findHardConstraints: () => [] } as never,
    );
    const agora = Date.now();
    const bloqueio: GoalBlocker = { kind: 'goal_incomplete', description: descricao, suggestedActions: [], detectedAt: agora };
    const goal = {
        id: 'goal_s576', sessionKey: 'test:s576', conversationId: 'c576', userIntent: 'monte a página', objective: 'Montar a página',
        status: 'blocked', currentPlan: [], attempts: [], blockers: [bloqueio], toolsTried: [], strategiesTried: [], successCriteria: [],
        sentArtifacts: [], retryBudget: 3, replanBudget: 5, confidence: 0.9, requiresAuth: false, authorizationScope: [],
        createdAt: agora, updatedAt: agora, expiresAt: agora + 3_600_000,
    } as unknown as Goal;
    await planner.replan(goal, bloqueio);
    return { prompt, ms: Date.now() - agora };
}

let seq = 0;
const msg = (text: string): NormalizedMessage => ({
    messageId: `s576-${++seq}`, channel: 'telegram', userId: 'u576', userName: 'U', type: 'text', text, rawContext: {}, chatId: 'c576', metadata: {},
});

async function main(): Promise<void> {
    console.log('\n=== S576-1 — o replanejamento recebe o bloqueio, sem causa adivinhada ===');
    for (const d of [
        'O arquivo final não foi entregue: apenas o texto foi criado, sem as imagens.',
        'A página HTML não foi criada na pasta pedida.',
        'Entregável não produzido: o servidor recusou a conexão.',
    ]) {
        const { prompt } = await promptDoReplano(d);
        assert(prompt.includes(`BLOCKER ATUAL: ${d}`), 'o bloqueio chega inteiro ao planejador', d);
        assert(!/ESTOURO DE CONTEXTO|excedeu o limite de propor/.test(prompt), 'e nenhuma causa que não foi observada', d);
    }
    const curto = (await promptDoReplano('apenas')).ms;
    const longo = (await promptDoReplano('apenas'.repeat(30_000))).ms;
    assert(longo - curto < 2_000, `descrição de 180 mil caracteres não trava o planejamento (${longo} ms)`);

    console.log('\n=== S576-2 — comando prioritário ===');
    const turnos: string[] = [];
    const bus = new MessageBus(
        { process: async (_c: string, t: string) => { turnos.push(t); return 'ok'; } } as never,
        { recordUserMessage: async () => 1, buildContext: async () => ({ messages: [] }), recordAssistantMessage: async () => 2 } as never,
    );
    const enviados: string[] = [];
    let falharEnvio = false;
    bus.registerAdapter({
        channelType: 'telegram', displayName: 'Telegram (S576)', isConnected: true,
        start: async () => {}, stop: async () => {}, healthCheck: async () => ({ ok: true }), sendTypingIndicator: async () => {},
        send: async (r: { text: string }) => { if (falharEnvio) throw new Error('canal fora do ar'); enviados.push(r.text); },
    } as unknown as ChannelAdapter);
    bus.registerPriorityCommand('/cancelar', async () => '⏹ Operação cancelada.');
    bus.registerPriorityCommand('/stop', async () => { throw new Error('banco ocupado'); });
    bus.registerPriorityCommand('/pare', (() => { throw new Error('quebrou antes de começar'); }) as never);

    await bus.processMessage(msg('/cancelar'));
    assert(enviados.join() === '⏹ Operação cancelada.', 'o comando que funciona responde como antes', enviados);

    const linhas: string[] = [];
    const capturar = async (f: () => Promise<void>) => {
        linhas.length = 0;
        const { write } = process.stdout; const { write: writeErro } = process.stderr;
        const captura = ((t: unknown) => { linhas.push(String(t)); return true; }) as never;
        process.stdout.write = captura; process.stderr.write = captura;
        try { await f(); } finally { process.stdout.write = write; process.stderr.write = writeErro; }
        return linhas.join('');
    };
    for (const [comando, motivo] of [['/stop', 'banco ocupado'], ['/pare', 'quebrou antes de começar']]) {
        enviados.length = 0;
        const registro = await capturar(() => bus.processMessage(msg(comando)));
        assert(enviados.length === 1 && enviados[0].includes(comando) && enviados[0].includes(motivo), `${comando} que falha avisa a pessoa, com o motivo`, enviados);
        assert(/priority_command_failed/.test(registro) && !/priority_command_executed/.test(registro), 'o log diz que falhou, e não "executado"', registro);
    }
    falharEnvio = true;
    const registro = await capturar(() => bus.processMessage(msg('/cancelar')));
    falharEnvio = false;
    assert(/priority_command_reply_failed/.test(registro), 'resposta que não chegou ao canal fica no log', registro);

    enviados.length = 0;
    for (const nome of ['/constructor', '/__proto__', '/tostring']) await bus.processMessage(msg(nome));
    for (let i = 0; i < 100 && turnos.length < 3; i++) await new Promise((r) => setTimeout(r, 30));
    assert(turnos.length === 3 && !enviados.some((t) => t.includes('Não consegui')), 'nome de método do JavaScript não é comando: segue como conversa', { turnos, enviados });

    console.log(`\nS576: ${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
