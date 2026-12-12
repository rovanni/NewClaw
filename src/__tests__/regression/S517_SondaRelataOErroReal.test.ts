/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S517
 * A sonda de velocidade que falha diz o que o provedor respondeu; um 404 do servidor (modelo não encontrado nele) não é
 * refeito sem streaming.
 *
 * ORIGEM (produção Windows, 11–12/12/2026): MODEL_VISION apontava para um modelo com a ficha no Ollama e SEM os arquivos
 * (pesos, projetor de visão). A cada boot a sonda falhava com `404 — model "…" not found, try pulling it first`, mas o log
 * dizia "o provedor não informou os tempos" — a causa ficou escondida por dias. Depois do 404 por streaming vinha a refação
 * sem streaming: mesmo modelo, mesmo servidor, o mesmo 404. Num reinício do computador, o `fetch failed` (Ollama ainda subindo)
 * também aparecia como "não informou os tempos".
 *
 * REGRESSÃO SE: a linha [MEDICAO] de uma sonda que falhou não trouxer o erro; um 404 em todas as tentativas gerar refação
 * sem streaming; um erro que não é 404 perder a refação; o status deixar de viajar como campo.
 *
 * Execução: npx ts-node src/__tests__/regression/S517_SondaRelataOErroReal.test.ts
 */
import { ProviderFactory } from '../../core/ProviderFactory';
import { OllamaProvider } from '../../core/OllamaProvider';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  OK ${m}`); passed++; } else { console.error(`  FALHOU: ${m}`, d ?? ''); failed++; }
}

const CORPO_404 = '{"error":"model \\"s517-sem-arquivos\\" not found, try pulling it first"}';

/** Troca o fetch global; devolve as URLs pedidas. */
function servidor(responder: (url: string) => Promise<unknown>): { urls: string[]; restaurar: () => void } {
    const original = global.fetch;
    const urls: string[] = [];
    global.fetch = (async (url: unknown) => { urls.push(String(url)); return responder(String(url)); }) as unknown as typeof fetch;
    return { urls, restaurar: () => { global.fetch = original; } };
}

/** Captura as linhas que o logger escreve (o AppLogger escreve em process.stdout). */
async function capturarLog<T>(fn: () => Promise<T>): Promise<{ valor: T; linhas: string }> {
    const original = process.stdout.write.bind(process.stdout);
    let linhas = '';
    (process.stdout as any).write = (chunk: unknown, ...resto: unknown[]) => { linhas += String(chunk); return (original as any)(chunk, ...resto); };
    try { return { valor: await fn(), linhas }; } finally { (process.stdout as any).write = original; }
}

async function main(): Promise<void> {
    console.log('\n=== S517-1 — o OllamaProvider manda o status HTTP como campo, além do texto de sempre ===');
    {
        const s = servidor(async () => ({ ok: false, status: 404, text: async () => CORPO_404 }));
        let erro: any;
        try { await new OllamaProvider('http://fake-ollama.invalid', 's517-sem-arquivos', '').chat([{ role: 'user', content: 'oi' }]); }
        catch (e) { erro = e; } finally { s.restaurar(); }
        assert(erro?.httpStatus === 404, 'erro.httpStatus === 404', erro?.httpStatus);
        assert(String(erro?.message).startsWith('Ollama API error: 404 — ') && String(erro?.message).includes('not found'), 'a mensagem continua igual (prefixo + corpo do servidor)', erro?.message);
    }

    console.log('\n=== S517-2 — 404 em toda tentativa: sem refação sem streaming; a sonda diz o erro real ===');
    {
        const pf = new ProviderFactory({ defaultProvider: 'ollama', ollamaUrl: 'http://fake-ollama.invalid', ollamaModel: 's517-sem-arquivos' } as any);
        const s = servidor(async () => ({ ok: false, status: 404, text: async () => CORPO_404 }));
        let saida: { valor: void; linhas: string } | undefined;
        try { saida = await capturarLog(() => pf.medirVelocidadeDosModelos(['s517-sem-arquivos'])); } finally { s.restaurar(); }
        assert(s.urls.length === 1, `uma chamada ao servidor só (antes: a de streaming + a refação, o mesmo 404) — obtido ${s.urls.length}`, s.urls);
        const medicao = (saida?.linhas ?? '').split('\n').find(l => l.includes('[MEDICAO]')) ?? '';
        assert(medicao.includes('a chamada falhou') && medicao.includes('404') && medicao.includes('not found'), 'a linha [MEDICAO] traz o 404 e a explicação do servidor', medicao);
        assert(!medicao.includes('não informou os tempos'), 'e não diz mais "não informou os tempos"', medicao);
    }

    console.log('\n=== S517-3 — erro que não é 404 (servidor fora do ar) continua com a refação, e a sonda diz qual foi ===');
    {
        const pf = new ProviderFactory({ defaultProvider: 'ollama', ollamaUrl: 'http://fake-ollama.invalid', ollamaModel: 's517-fora' } as any);
        const s = servidor(async () => ({ ok: false, status: 500, text: async () => 'internal error' }));
        let saida: { valor: void; linhas: string } | undefined;
        try { saida = await capturarLog(() => pf.medirVelocidadeDosModelos(['s517-fora'])); } finally { s.restaurar(); }
        assert(s.urls.some(u => u.includes('/api/chat')) && s.urls.length >= 2, `500: a refação sem streaming continua (chamadas: ${s.urls.length})`, s.urls);
        const medicao = (saida?.linhas ?? '').split('\n').find(l => l.includes('[MEDICAO]')) ?? '';
        assert(medicao.includes('a chamada falhou') && medicao.includes('500'), 'a linha [MEDICAO] traz o 500', medicao);
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S517 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
}

main()
    .catch((err) => { console.error('S517 erro inesperado:', err); failed++; })
    .finally(() => { process.exit(failed > 0 ? 1 : 0); });
