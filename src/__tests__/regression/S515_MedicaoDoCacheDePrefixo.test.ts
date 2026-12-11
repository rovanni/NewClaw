/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S515 (ADR-052)
 * Medir o cache de prefixo, só observando: a linha [TOKENS-SOMBRA] separa o prompt ENVIADO (inteiro), o que o provedor leu
 * do CACHE, o que ficou SEM CACHE e o COBRADO — este nunca vem por chamada, e cache lido não é desconto garantido.
 *
 * ORIGEM: 11/12/2026 — a operadora temeu que o histórico maior (ADR-051) multiplicasse o consumo na nuvem. O custo real
 * depende do cache de prefixo do provedor, e o NewClaw não o media: o Ollama devolve `prompt_eval_cached_count` em toda
 * resposta (medido no Ollama 0.40.21: 0 na 1ª chamada, 2.711 de 2.719 na 2ª), e ele era descartado.
 *
 * REGRESSÃO SE: o campo do provedor for perdido; "não informado" virar 0; um provedor receber os números de outro; a medição
 * mudar o que a velocidade de leitura usa (`promptTokens`); aparecer um valor cobrado inventado.
 *
 * Execução: npx ts-node src/__tests__/regression/S515_MedicaoDoCacheDePrefixo.test.ts
 */
import { OllamaProvider } from '../../core/OllamaProvider';
import { OpenAIProvider } from '../../core/OpenAIProvider';
import { MedidorDeTrabalho, observacaoDaChamada } from '../../core/medidorDeTrabalho';
import type { AttemptTelemetry } from '../../core/providerTypes';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  OK ${m}`); passed++; } else { console.error(`  FALHOU: ${m}`, d ?? ''); failed++; }
}

const ndjson = (o: Record<string, unknown>) => new TextEncoder().encode(JSON.stringify(o) + '\n');
const novaTele = (provider: string): AttemptTelemetry => ({ provider, model: 'm', startedAt: new Date().toISOString() });

/** Uma resposta de streaming do Ollama nativo com o pedaço final `done` dado. */
async function telemetriaDoOllama(done: Record<string, unknown>): Promise<AttemptTelemetry> {
    const provider = new OllamaProvider('http://fake-ollama.invalid', 'modelo-teste', '');
    const original = global.fetch;
    global.fetch = (async () => ({
        ok: true, status: 200,
        body: new ReadableStream<Uint8Array>({
            start(c) { c.enqueue(ndjson({ message: { content: 'oi' } })); c.enqueue(ndjson({ done: true, done_reason: 'stop', ...done })); c.close(); },
        }),
    })) as unknown as typeof fetch;
    const tele = novaTele('ollama');
    try { await (provider as any)._consumeStream([{ role: 'user', content: 'x' }], undefined, undefined, undefined, false, tele); }
    finally { global.fetch = original; }
    return tele;
}

function linha(tele: AttemptTelemetry): string {
    const obs = observacaoDaChamada({ modelo: 'm', modo: 'padrao', tipo: 'AgentLoop:loop', status: 'success', tentativa: tele, charsDeEntrada: 100, msTotal: 1000, canceladaPeloUsuario: false });
    return new MedidorDeTrabalho().registrar(obs);
}

async function main(): Promise<void> {
    console.log('\n=== S515-1 — Ollama nativo: prompt_eval_cached_count chega à telemetria e à linha [TOKENS-SOMBRA] ===');
    {
        // Números reais do Ollama 0.40.21 (2ª chamada com o mesmo prefixo).
        const tele = await telemetriaDoOllama({ prompt_eval_count: 2719, prompt_eval_cached_count: 2711, eval_count: 6, prompt_eval_duration: 147874000 });
        assert(tele.entradaEnviadaTokens === 2719 && tele.entradaEmCacheTokens === 2711, 'enviado (prompt inteiro) e em cache vêm do servidor', tele);
        assert(tele.promptTokens === 2719, 'promptTokens continua o mesmo de antes (a velocidade de leitura não muda nesta etapa)');
        const l = linha(tele);
        for (const campo of ['provedor=ollama', 'entrada_enviada=2719', 'entrada_em_cache=2711', 'entrada_sem_cache=8', 'cache_informado=sim', 'cobrado=nao_informado_por_chamada'])
            assert(l.includes(campo), `linha traz ${campo}`, l);
    }

    console.log('\n=== S515-2 — 1ª chamada (cache vazio): 0 informado é 0; campo ausente é "?" (nunca 0) ===');
    {
        const zero = linha(await telemetriaDoOllama({ prompt_eval_count: 2718, prompt_eval_cached_count: 0, eval_count: 4 }));
        assert(zero.includes('entrada_em_cache=0') && zero.includes('entrada_sem_cache=2718') && zero.includes('cache_informado=sim'), 'o servidor disse 0: fica 0', zero);
        const ausente = linha(await telemetriaDoOllama({ prompt_eval_count: 500, eval_count: 4 }));
        assert(ausente.includes('entrada_enviada=500') && ausente.includes('entrada_em_cache=?') && ausente.includes('entrada_sem_cache=?') && ausente.includes('cache_informado=nao'),
            'o servidor não mandou o campo: "?" e cache_informado=nao — não um 0 inventado', ausente);
    }

    console.log('\n=== S515-3 — compatível com OpenAI: llama-server, contrato OpenAI e DeepSeek, cada um com o seu campo ===');
    {
        const p = new OpenAIProvider('k', 'qwen4', 'http://fake.invalid/v1', 'qwen4local');
        const preencher = (tele: AttemptTelemetry, usage: unknown, timings: unknown) => (p as any).preencherTelemetria(tele, 3, 'r', '', 'stop', usage, timings);

        const llama = novaTele('qwen4local');
        preencher(llama, { prompt_tokens: 120, completion_tokens: 39 }, { cache_n: 61, prompt_n: 59, prompt_ms: 2774.1, predicted_ms: 2110.4 });
        assert(llama.entradaEnviadaTokens === 120 && llama.entradaEmCacheTokens === 61, 'llama-server: enviado = prompt_n + cache_n; cache = cache_n', llama);
        assert(llama.promptTokens === 59, 'llama-server: promptTokens segue sendo prompt_n (a leitura medida não muda)');
        assert(linha(llama).includes('provedor=qwen4local'), 'a linha diz o provedor PERSONALIZADO — não "ollama"');

        const openai = novaTele('openai');
        preencher(openai, { prompt_tokens: 3000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 2048 } }, undefined);
        assert(openai.entradaEnviadaTokens === 3000 && openai.entradaEmCacheTokens === 2048, 'contrato OpenAI: prompt_tokens_details.cached_tokens', openai);

        const deepseek = novaTele('deepseek');
        preencher(deepseek, { prompt_tokens: 900, completion_tokens: 10, prompt_cache_hit_tokens: 640 }, undefined);
        assert(deepseek.entradaEmCacheTokens === 640, 'DeepSeek: prompt_cache_hit_tokens', deepseek);

        const semCache = novaTele('groq');
        preencher(semCache, { prompt_tokens: 700, completion_tokens: 10 }, undefined);
        assert(semCache.entradaEnviadaTokens === 700 && semCache.entradaEmCacheTokens === undefined && linha(semCache).includes('entrada_em_cache=?'),
            'provedor sem campo de cache: enviado sim, cache "?"', semCache);
    }

    console.log('\n=== S515-4 — inconsistência do provedor e chamada cortada: registrada, sem conta inventada ===');
    {
        const t = novaTele('x'); t.entradaEnviadaTokens = 100; t.entradaEmCacheTokens = 150; t.evalTokens = 5;
        const l = linha(t);
        assert(l.includes('cache_informado=inconsistente') && l.includes('entrada_sem_cache=?'), 'cache > enviado: "inconsistente", sem subtrair', l);
        const cortada = observacaoDaChamada({ modelo: 'm', modo: 'padrao', tipo: 't', status: 'cancelled', tentativa: { provider: 'ollama', chunks: 10 }, charsDeEntrada: 355, msTotal: 50, canceladaPeloUsuario: false });
        const lc = new MedidorDeTrabalho().registrar(cortada);
        assert(lc.includes('entrada=100') && lc.includes('entrada_enviada=?'), 'chamada cortada: a entrada estimada continua em `entrada`; o enviado do provedor fica "?"', lc);
    }

    console.log('\n=== S515-6 — cache informado sem o prompt inteiro não conta como "sim" ===');
    {
        const t = novaTele('x'); t.entradaEmCacheTokens = 40; t.evalTokens = 5;
        const l = linha(t);
        assert(l.includes('entrada_enviada=?') && l.includes('entrada_em_cache=40') && l.includes('cache_informado=nao'), 'sem o enviado, não há taxa: cache_informado=nao', l);
    }

    console.log('\n=== S515-7 — refação sem streaming do Ollama: os contadores da resposta nativa chegam à telemetria ===');
    {
        const provider = new OllamaProvider('http://fake-ollama.invalid', 'modelo-teste', '');
        const original = global.fetch;
        global.fetch = (async () => ({
            ok: true, status: 200,
            json: async () => ({ message: { content: 'oi' }, done: true, done_reason: 'stop', prompt_eval_count: 900, prompt_eval_cached_count: 850, eval_count: 3 }),
        })) as unknown as typeof fetch;
        const tele = novaTele('ollama');
        try { await provider.fallbackNonStreaming([{ role: 'user', content: 'x' }], undefined, 5000, undefined, undefined, undefined, undefined, tele); }
        finally { global.fetch = original; }
        assert(tele.entradaEnviadaTokens === 900 && tele.entradaEmCacheTokens === 850, 'enviado e em cache lidos da resposta inteira', tele);
        assert(tele.promptTokens === undefined, 'a velocidade desse caminho não muda (promptTokens continua sem valor)');
    }

    console.log('\n=== S515-5 — os campos antigos da linha não mudaram (quem lê o log continua lendo) ===');
    {
        const l = linha(await telemetriaDoOllama({ prompt_eval_count: 10, prompt_eval_cached_count: 0, eval_count: 2 }));
        assert(/^modelo=\S+ modo=\S+ tipo=\S+ desfecho=\S+ fonte=\S+ tempos=\S+ entrada=\d+ saida=\d+ /.test(l), 'começo da linha igual ao de antes', l.slice(0, 120));
        assert(l.indexOf('tempo_que_o_orcamento_daria_s=') < l.indexOf('provedor='), 'campos novos só no fim');
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S515 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
}

main()
    .catch((err) => { console.error('S515 erro inesperado:', err); failed++; })
    .finally(() => { process.exit(failed > 0 ? 1 : 0); });
