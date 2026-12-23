/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S552 (23/12/2026)
 *
 * Um texto cortado por tamanho pode terminar no meio de um emoji. A metade que sobra saía no corpo da chamada como um escape
 * incompleto, e um servidor estrito recusa a chamada INTEIRA: "400 Failed to parse the request body as JSON: unexpected end of
 * hex escape" — o classificador de intenção de um objetivo real, com um modelo local no llama.cpp.
 *
 * REGRESSÃO SE: algum provedor serializar o corpo da chamada sem trocar a metade de emoji, ou se um emoji inteiro mudar.
 *
 * Execução: npx ts-node src/__tests__/regression/S552_EmojiCortadoNaoDerrubaAChamada.test.ts
 */
import { corpoJsonDaChamada, type ILLMProvider } from '../../core/providerTypes';
import { OpenAIProvider, toOpenAIMessage } from '../../core/OpenAIProvider';
import { AnthropicProvider } from '../../core/AnthropicProvider';
import { GeminiProvider } from '../../core/GeminiProvider';
import { OllamaProvider } from '../../core/OllamaProvider';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const INTEIRO = 'Pronto 😀 fim';
const CORTADO = 'Resultado: 😀'.slice(0, -1);
/** Metade de emoji no JSON: escape \ud8xx–\udfxx (o emoji inteiro sai como caractere, sem escape). */
const temMetade = (corpo: string): boolean => /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(corpo);

async function main(): Promise<void> {
    console.log('\n=== S552 — emoji cortado ao meio não derruba a chamada ao modelo ===\n');
    assert(temMetade(JSON.stringify({ t: CORTADO })) && !temMetade(JSON.stringify({ t: INTEIRO })), 'controle: o corte produz mesmo a metade que o servidor recusa');

    const corpo = corpoJsonDaChamada({ a: [CORTADO, INTEIRO], n: 1, nada: undefined });
    assert(corpo === JSON.stringify({ a: ['Resultado: \uFFFD', INTEIRO], n: 1 }), 'só a metade muda; emoji inteiro, números e ausentes ficam iguais', corpo);

    const historico = toOpenAIMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'write', arguments: { content: CORTADO, outro: INTEIRO } }] });
    const args = (historico.tool_calls as Array<{ function: { arguments: string } }>)[0].function.arguments;
    assert(!temMetade(args) && JSON.parse(args).content === 'Resultado: \uFFFD' && JSON.parse(args).outro === INTEIRO, 'argumentos de uma chamada anterior também saem sem a metade', args);

    const fetchOriginal = globalThis.fetch;
    const corpos: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
        if (typeof init?.body !== 'string') return new Response('{"max_tokens":1000}', { status: 200 }); // a Anthropic consulta o limite do modelo antes
        corpos.push(init.body);
        return new Response('{"error":"fim do teste"}', { status: 400 });
    }) as typeof fetch;
    const mensagens = [{ role: 'system' as const, content: 'Regras 😀' }, { role: 'user' as const, content: CORTADO }];
    const local = 'http://127.0.0.1:9';
    const ollama = new OllamaProvider(local, 'modelo-de-teste');
    const chamadas: Array<[string, () => Promise<unknown>]> = [
        ...([['OpenAI-compatível', new OpenAIProvider('chave-de-teste', 'modelo-de-teste', `${local}/v1`)],
            ['Anthropic', new AnthropicProvider('chave-de-teste', 'modelo-de-teste')],
            ['Gemini', new GeminiProvider('chave-de-teste', 'modelo-de-teste')],
            ['Ollama', ollama]] as Array<[string, ILLMProvider]>).map(([n, p]): [string, () => Promise<unknown>] => [n, () => p.chat(mensagens)]),
        ['Ollama sem streaming', () => ollama.fallbackNonStreaming(mensagens)],
    ];
    try {
        for (const [nome, chamar] of chamadas) {
            corpos.length = 0;
            await chamar().catch(() => undefined);
            const daConversa = corpos.filter(c => c.includes('Resultado: '));
            assert(daConversa.length > 0 && daConversa.every(c => !temMetade(c) && c.includes('Regras 😀')), `${nome}: o corpo sai sem metade de emoji`, corpos);
        }
    } finally { globalThis.fetch = fetchOriginal; }

    console.log(`\nS552 RESULTADO: ${passed} passou | ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
