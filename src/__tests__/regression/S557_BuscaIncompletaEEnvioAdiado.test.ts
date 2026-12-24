/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S557 (busca incompleta não é "nenhum resultado"; envio adiado não é entrega confirmada)
 *
 * Revisão de 23/12/2026 dos PRs #121 e #122. Nos dois casos o NewClaw afirmava um fato que não aconteceu:
 *  A. O SearXNG responde HTTP 200 com `results: []` e o motor bloqueado em `unresponsive_engines` (ex.: CAPTCHA). A busca
 *     tratava isso como "nenhum resultado". Agora a fonte entra como falha, com o motor e o motivo.
 *  B. O envio adiado para depois da validação do objetivo era gravado no rastro sem `deferred`, e o registro que o juiz lê dizia
 *     `entrega_confirmada`. O S544 montava o campo à mão e escondia isso; aqui o rastro vem do laço real, nos quatro caminhos
 *     (documento e áudio, em JSON e em chamada nativa).
 *
 * Execução: npx ts-node src/__tests__/regression/S557_BuscaIncompletaEEnvioAdiado.test.ts
 */
import Database from 'better-sqlite3';
import { AgentLoop } from '../../loop/AgentLoop';
import { WorkflowEngine } from '../../loop/WorkflowEngine';
import { ObserverValidator } from '../../loop/ObserverValidator';
import { ValidationEngine } from '../../validation/ValidationEngine';
import { criarRegistroPadrao } from '../../validation/motorPadrao';
import { WebSearchTool } from '../../tools/web_search';
import { WebNavigateTool } from '../../tools/web_navigate';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { traceManager, type ExecutionTrace } from '../../core/ExecutionTrace';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

// ── A. Busca ──────────────────────────────────────────────────────────────────

const RSS_VAZIO = '<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel><title>Bing</title></channel></rss>';
const WIKI_VAZIA = JSON.stringify({ batchcomplete: '', query: { search: [] } });
const searx = (results: unknown[], semResposta?: unknown): string =>
    JSON.stringify({ query: 'q', results, answers: [], corrections: [], infoboxes: [], suggestions: [], ...(semResposta === undefined ? {} : { unresponsive_engines: semResposta }) });
const ITEM = { title: 'Achado', url: 'https://exemplo.test/achado', content: 'trecho' };

/** Roda `f` com a rede trocada: o SearXNG responde `corpo`; as outras fontes respondem vazias, ou caem com `outras`. */
async function comRede<T>(corpo: string, f: () => Promise<T>, outras = 200): Promise<T> {
    const original = global.fetch;
    (global as any).fetch = async (input: unknown) => {
        const host = new URL(String(input)).hostname;
        const [status, body] = host === 'searx.test' ? [200, corpo] : [outras, (host === 'bing.com' || host.endsWith('.bing.com')) ? RSS_VAZIO : WIKI_VAZIA];
        return { ok: status === 200, status, headers: { get: () => 'application/json' }, text: async () => body, json: async () => JSON.parse(body as string) };
    };
    try { return await f(); } finally { (global as any).fetch = original; }
}
const buscar = (corpo: string, outras?: number) => comRede(corpo, () => new WebSearchTool().execute({ query: 'termo', read_pages: false, navigation_rounds: 1 }), outras);
const navegar = (corpo: string, outras?: number) => comRede(corpo, () => new WebNavigateTool().execute({ action: 'search', query: 'termo' }), outras);

// ── B. Envio adiado ───────────────────────────────────────────────────────────

type Chamada = { name: string; input: Record<string, unknown> };

/** Turno real do laço com um modelo de roteiro; devolve o rastro (o da conferência; sem ela — a entrega direta fecha o turno —, o do turno). */
async function rastroDoTurno(chamadas: Chamada[], nativo: boolean, deliveryTracking: Record<string, unknown>): Promise<ExecutionTrace | undefined> {
    const db = new (Database as any)(':memory:');
    const loop = new AgentLoop(
        {
            chatWithFallback: async () => ({ status: 'success', content: 'x', attempts: [] }), getProvider: () => ({ name: 'fake' }), getDefaultProvider: () => 'ollama',
            getProviderWithModel: () => ({ chat: async () => ({ status: 'success', content: '{}' }) }),
        } as any,
        { semanticSearch: async () => [], addMessage: async () => {}, getDatabase: () => db } as any,
        { languageDirective: 'pt-BR', systemPrompt: 'teste S557' } as any,
        { recordPattern: () => {}, getPatterns: () => [] } as any,
        { getSkillContextForQuery: async () => '', getAllSkills: () => [], loadAll: () => [], getSkillParaCarregar: () => undefined } as any,
        { store: () => {} } as any, { store: () => {}, getStats: () => ({}), getToolStats: () => [], recordFromLoop: () => {} } as any,
    ) as any;
    for (const name of ['send_document', 'send_audio', 'consultar_faixas']) loop.registerTool({
        name, description: name, parameters: { type: 'object', properties: { file_path: { type: 'string' }, text: { type: 'string' }, alvo: { type: 'string' } } },
        execute: async () => ({ success: true, output: `resultado de ${name}` }),
    });
    loop.workflowEngine = new WorkflowEngine();
    loop.intentRouter = { route: async () => ({
        intent: 'pedido', category: 'information', executionMode: 'hybrid', confidence: 0.5, source: 'llm', modelCategory: 'chat',
        riskLevel: 'low', cognitiveLoad: 'low', requiresTools: true, requiresMemory: false, requiresReasoning: true, trace: { steps: [] },
    }) };
    loop.sessionContext = {
        buildLLMMessages: async (_k: unknown, _p: unknown, pedido: string) => ({ messages: [{ role: 'system', content: 'sistema' }, { role: 'user', content: pedido }] }),
        getContextBuilder: () => ({ getLastBuildMetadata: () => undefined }), getSessionManager: () => ({ recordToolCall: async () => {} }),
    };
    loop.tryValidateTool = async () => {};
    let rastro: ExecutionTrace | undefined;
    loop.commitResponse = async (t: string, _p: string, trace: ExecutionTrace) => { rastro = trace; return t; };
    let vez = 0;
    loop.callLLMWithFallback = async () => {
        const c = chamadas[vez++];
        const base = { status: 'success', attempts: [], interrupted: false };
        if (!c) return { ...base, content: JSON.stringify({ action: { type: 'final_answer', content: 'Pronto, o resumo segue em seguida.' } }) };
        return nativo
            ? { ...base, content: '', toolCalls: [{ id: `n${vez}`, name: c.name, arguments: c.input }] }
            : { ...base, content: JSON.stringify({ thought: 'preciso agir', action: { type: 'tool', ...c }, evaluation: { is_complete: false, confidence: 'medium', reason: 'falta' } }) };
    };
    const saida = process.stdout.write.bind(process.stdout);
    (process.stdout.write as unknown) = (): boolean => true;
    try { await loop.process('conv-s557', 'faça o resumo e me mande', 'u1', { channel: 'test', chatId: 'c1', deliveryTracking }); }
    finally { process.stdout.write = saida; }
    return rastro ?? traceManager.getRecentTraces(1)[0];
}

/** Conferência real da resposta (`commitResponse`) depois de um atalho sem juiz; conta as chamadas ao juiz. */
async function conferir(trace: ExecutionTrace): Promise<{ texto: string; juizes: number }> {
    let juizes = 0;
    const pf = {
        getBudgetAuxiliar: () => ({ timeoutMs: 30_000, origem: 'padrao', latenciaTipicaMs: null }),
        chatWithFallback: async () => {
            juizes++;
            return { status: 'success', attempts: [], content: JSON.stringify({ estado: 'reprovado', itens: [], tipo_de_falha: 'claimed_without_execution', mensagem_ao_usuario: 'Nada foi feito.' }) };
        },
    } as any;
    const a = Object.create(AgentLoop.prototype) as any;
    a.activeTurnStates = new Map();
    a.motorDeValidacao = new ValidationEngine(pf, criarRegistroPadrao(), () => undefined);
    a.memory = { getPreferences: () => [] };
    a.reflectionMemory = { findToolFailures: () => null, record: () => {} };
    const observer = new ObserverValidator(pf) as any;
    observer.validateGrounding = async () => ({ state: 'NOT_APPLICABLE', claims: [], reason: 'ok', elapsedMs: 1, budgetMs: 1000, budgetOrigin: 'padrao' });
    a.observer = observer;
    a.getTurnState('conv-s557').lastToolExecution = { toolName: 'weather', toolOutput: 'Maringá: 27°C', intent: 'clima', category: 'lookup' };
    return { texto: await a.commitResponse('Faz 27°C em Maringá. O áudio segue em seguida.', 'Como está o tempo? Responda em áudio.', trace, 'conv-s557'), juizes };
}

async function main(): Promise<void> {
    const env = { ...process.env };
    for (const k of ['GOOGLE_SEARCH_API_KEY', 'GOOGLE_SEARCH_CX', 'CONFERENCIA_DA_CONVERSA', 'VALIDACAO_ACAO_AFIRMADA']) delete process.env[k];
    process.env.SEARXNG_URL = 'http://searx.test:8888';
    permissionRegistry.setMode(OperationalMode.SAFE, 'test-s557');

    console.log('\n=== S557-A — busca: motor bloqueado não vira "nenhum resultado" ===');
    {
        const bloqueado = searx([], [['duckduckgo', 'CAPTCHA'], ['google cse', 'Suspended: too many requests']]);
        const parcial = await buscar(bloqueado);
        assert(parcial.success === true && /nas fontes que responderam \(Bing News, Wikipedia\)/.test(parcial.output), 'A1 o SearXNG sai da lista das fontes que responderam', parcial);
        assert(/SearXNG: busca incompleta.*duckduckgo: CAPTCHA, google cse: Suspended: too many requests/.test(parcial.output), 'A2 cada motor sem resposta aparece com o motivo', parcial.output);
        assert(!/Tente simplificar/.test(parcial.output), 'A3 não sugere mudar a pergunta quando a busca é que não rodou inteira', parcial.output);
        const total = await buscar(bloqueado, 503);
        assert(total.success === false && /indisponível/.test(total.error ?? '') && /CAPTCHA/.test(total.error ?? '') && !/Nenhum resultado para/.test(total.error ?? ''), 'A4 só o SearXNG de pé e bloqueado: a busca falha, sem afirmar ausência', total);
        const nav = await navegar(bloqueado);
        assert(/Fontes que responderam: Bing News, Wikipedia\n/.test(nav.output) && /Fontes que falharam.*SearXNG: busca incompleta/.test(nav.output), 'A5 a busca do web_navigate relata o mesmo', nav);
        const navTotal = await navegar(bloqueado, 503);
        assert(navTotal.success === false && /CAPTCHA/.test(navTotal.error ?? ''), 'A6 e falha quando nenhuma fonte fez a busca', navTotal);

        for (const [nome, corpo] of [['A7 todos responderam e nada foi achado', searx([], [])], ['A8 instância que não informa os motores', searx([])], ['A9 campo num formato desconhecido', searx([], 'x')]]) {
            const r = await buscar(corpo);
            assert(r.success === true && /responderam \(Bing News, Wikipedia, SearXNG\)/.test(r.output) && !/incompleta|falh/i.test(r.output), `${nome}: "nenhum resultado" legítimo, sem falha inventada`, r);
        }
        const achou = await buscar(searx([ITEM], [['duckduckgo', 'CAPTCHA']]));
        assert(achou.success === true && achou.output.includes(`URL: ${ITEM.url}`) && !/incompleta/.test(achou.output), 'A10 um motor bloqueado e outro com resultado: o resultado é entregue', achou);
        const texto = await buscar(searx([], ['duckduckgo']));
        assert(/motores sem resposta \(duckduckgo\)/.test(texto.output), 'A11 motor informado só pelo nome também conta', texto.output);
    }

    console.log('\n=== S557-B — envio adiado: o rastro do laço real diz "adiada" ===');
    {
        const consulta = { name: 'consultar_faixas', input: { alvo: 'a' } };
        for (const [nome, chamada, adiar] of [
            ['documento', { name: 'send_document', input: { file_path: 'r.pdf' } }, 'deferSendDocument'],
            ['áudio', { name: 'send_audio', input: { text: 'olá' } }, 'deferSendAudio'],
        ] as Array<[string, Chamada, string]>) {
            for (const nativo of [false, true]) {
                const caminho = `${nome}, ${nativo ? 'chamada nativa' : 'JSON'}`;
                const adiados: unknown[] = [];
                const t = await rastroDoTurno([consulta, chamada], nativo, { [adiar]: (a: unknown) => { adiados.push(a); } });
                const reg = AgentLoop.montarRegistroDeExecucaoDoTurno(t);
                assert(adiados.length === 1 && reg.includes(`ferramenta=${chamada.name} estado=adiada`) && !reg.includes('entrega_confirmada'), `B1 ${caminho}: adiada, nunca confirmada`, reg);
                assert(new RegExp(`ainda NÃO entregues\\): ${chamada.name}\\. Estão registradas e saem sozinhas`).test(reg) && !new RegExp(`NÃO executadas neste turno:[^\\n]*${chamada.name}`).test(reg), `B2 ${caminho}: o juiz lê que a entrega está registrada, não que deixou de ser feita`, reg);
                assert(reg.includes('ferramenta=consultar_faixas estado=concluida'), `B3 ${caminho}: a consulta do mesmo turno continua concluída`, reg);
                const c = await conferir(t!);
                assert(c.juizes === 0 && /27°C/.test(c.texto), `B4 ${caminho}: adiar não chama um juiz a mais nem troca a resposta`, c);
            }
        }
        const direto = AgentLoop.montarRegistroDeExecucaoDoTurno(await rastroDoTurno([consulta, { name: 'send_document', input: { file_path: 'r.pdf' } }], false, {}));
        assert(direto.includes('ferramenta=send_document estado=entrega_confirmada') && !direto.includes('adiada'), 'B5 fora de um objetivo o envio sai na hora e segue confirmado', direto);

        const passo = (type: 'tool_call' | 'tool_result', data: Record<string, unknown>) => ({ step: 1, type, timestamp: 1, data });
        const trace = (steps: unknown[]) => ({ id: 't', sessionId: 's', userInput: 'x', startTime: 1, steps, status: 'completed' }) as unknown as ExecutionTrace;
        const misto = AgentLoop.montarRegistroDeExecucaoDoTurno(trace([
            passo('tool_call', { tool: 'send_document' }), passo('tool_result', { tool: 'send_document', success: true }),
            passo('tool_call', { tool: 'send_document' }), passo('tool_result', { tool: 'send_document', success: true, deferred: true }),
        ]));
        assert(/confirmadas neste turno: send_document\./.test(misto) && /ainda NÃO entregues\): send_document\./.test(misto) && !/NÃO executadas neste turno:[^\n]*send_document/.test(misto),
            'B6 um arquivo entregue e outro adiado: o resumo diz os dois', misto);
        const falha = await conferir(trace([passo('tool_call', { tool: 'send_document' }), passo('tool_result', { tool: 'send_document', success: false, error: 'tempo esgotado' })]));
        assert(falha.juizes === 1 && falha.texto === 'Nada foi feito.', 'B7 envio que FALHOU continua chamando o juiz', falha);
    }

    process.env = env;
    console.log(`\nS557 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
