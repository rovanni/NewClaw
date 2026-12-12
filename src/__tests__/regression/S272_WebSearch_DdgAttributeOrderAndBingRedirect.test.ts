/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S272
 *
 * Campanha "Web Search Coverage & Evidence Quality", Sprint 2 (correções estruturais/objetivas —
 * Bing redirect e parser do DuckDuckGo; a heurística de qualidade de `readPage()`, achado 3,
 * ficou deliberadamente FORA desta sprint por ser uma decisão semântica, não estrutural).
 *
 * ACHADO 1 — Bing News RSS entrega redirect, não a URL do artigo:
 *   `<link>` do RSS é `bing.com/news/apiclick.aspx?...&url=<destino, percent-encoded>&...`, um
 *   redirect de rastreamento da própria Bing — não a URL do artigo. `readPage()` buscava essa
 *   página de interstício da Bing ("Redirect Alert...") em vez do conteúdo real. Reproduzido
 *   contra o pipeline real (sem mock) para "deepseek harness": as 3 páginas lidas via Bing News
 *   RSS traziam chrome/interstício da Bing, nunca o artigo.
 *
 * ACHADO 2 — DuckDuckGo Lite sempre retornava 0 resultados, por DOIS motivos, não um:
 *   (a) o regex buscava `class="result-link"` (aspas duplas); o HTML real usa aspas simples
 *       (`class='result-link'`) só nesse atributo — `href="..."` no MESMO `<a>` continua com
 *       aspas duplas.
 *   (b) mesmo corrigindo as aspas, o regex ainda exigia `class` ANTES de `href` na tag; o HTML
 *       real tem `href` primeiro (`<a rel="nofollow" href="..." class='result-link'>`) — exigir
 *       uma ORDEM de atributos é tão frágil quanto exigir um caractere de aspas específico.
 *   Confirmado reproduzindo contra o DuckDuckGo Lite real (não mock) para "kubernetes" E
 *   "deepseek harness": 0 resultados antes da correção, 5 resultados reais depois — incluindo
 *   fontes oficiais (deepseek.com/harness, github.com/deepseek-ai/deepseek-harness) que o pipeline
 *   nunca tinha alcançado.
 *   O MESMO bug existia duplicado em `web_navigate.ts` (`extractSearchResults`) — corrigido nos
 *   dois, com o fragmento frágil (o casamento de `class=`) extraído para uma fonte única
 *   (`shared/duckduckgoLite.ts`), conforme a regra ARCH — Single Authoritative Knowledge.
 *
 * ACHADO 2b (encontrado ao VERIFICAR a correção do achado 2 contra rede real, não hipotético):
 *   mesmo com aspas e ordem corrigidas, snippets ainda vinham vazios para resultados reais mais
 *   longos. Causa: a janela de busca do snippet era um número fixo herdado do regex original
 *   quebrado (600 chars após o link) — nunca validado de verdade, porque o regex original nunca
 *   chegava a rodar. Snippets reais do DuckDuckGo (245-348 chars de texto, mais o HTML ao redor)
 *   às vezes excedem 600 chars até o `</td>` de fechamento, e a janela cortava antes de achar o
 *   fechamento — silenciosamente devolvendo snippet vazio, sem erro. Corrigido substituindo o
 *   número fixo por um limite ESTRUTURAL: a busca do snippet vai até o início do PRÓXIMO
 *   resultado real (`<a class='result-link'>` seguinte) ou fim do documento — nunca um número
 *   chutado maior no lugar do antigo, que teria o mesmo problema para snippets ainda mais longos.
 *
 * 12/12/2026: o web_search.ts deixou de consultar o DuckDuckGo direto (HTTP 202 em todas as rodadas
 * medidas na VPS). S272-1 e S272-1b, que testavam o parser do web_search, saíram com o código. No mesmo
 * dia a busca do web_navigate.ts passou a usar as fontes do web_search; saíram o S272-2 e o
 * shared/duckduckgoLite.ts, e o S272-3 passou a cobrar que nenhuma das duas ferramentas consulta o
 * DuckDuckGo. Ficam os achados do Bing (S272-4 a S272-6).
 *
 * Este teste usa HTML REAL capturado do DuckDuckGo Lite (não um HTML sintético "fácil de casar")
 * para não repetir o erro que permitiu o bug original: um teste sintético que já assume a forma
 * que o parser espera não pega uma regressão de ordem/aspas.
 *
 * Execução: npx ts-node src/__tests__/regression/S272_WebSearch_DdgAttributeOrderAndBingRedirect.test.ts
 */

import * as fs from 'fs';
import * as path from 'path';
import { WebSearchTool } from '../../tools/web_search';

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string, detail?: unknown): void {
    if (condition) { console.log(`  OK ${message}`); passed++; }
    else { console.error(`  FALHOU: ${message}`, detail ?? ''); failed++; }
}

// Mock mínimo de fetch — devolve o HTML real capturado, sem tocar a rede no teste de regressão.
function mockFetchOnce(responseBody: string, ok = true) {
    const original = global.fetch;
    (global as any).fetch = async () => ({
        ok,
        status: ok ? 200 : 500,
        text: async () => responseBody,
    });
    return () => { (global as any).fetch = original; };
}

async function main(): Promise<void> {

console.log('\n=== S272-3 — nenhuma das duas ferramentas consulta o DuckDuckGo direto (12/12/2026) ===');
{
    // Sem comentários de bloco e de linha inteira; URLs dentro do código continuam contando.
    const codigo = (arquivo: string) => fs.readFileSync(path.join(process.cwd(), 'src', 'tools', arquivo), 'utf-8')
        .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert(!/duckduckgo/i.test(codigo('web_search.ts')), 'web_search.ts não consulta nem importa nada do DuckDuckGo');
    assert(!/duckduckgo/i.test(codigo('web_navigate.ts')), 'web_navigate.ts não consulta nem importa nada do DuckDuckGo');
    assert(!fs.existsSync(path.join(process.cwd(), 'src', 'shared', 'duckduckgoLite.ts')), 'shared/duckduckgoLite.ts saiu: não sobrou consumidor');
}

console.log('\n=== S272-4 — resolveBingRedirectUrl (Bing News RSS) extrai o destino real de um redirect com entidades HTML ===');
{
    const tool = new (WebSearchTool as any)();
    // Exatamente a forma real capturada do RSS: & vem escapado como &amp; (nó de texto XML).
    const redirect = 'http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;aid=&amp;tid=abc123&amp;url=https%3a%2f%2fwww.geeky-gadgets.com%2fdeepseek-harness-open-source%2f&amp;c=999&amp;mkt=pt-br';
    const resolved = tool.resolveBingRedirectUrl(redirect);
    assert(resolved === 'https://www.geeky-gadgets.com/deepseek-harness-open-source/', `resolve para a URL de destino real (recebeu: "${resolved}")`, resolved);
}

console.log('\n=== S272-5 — resolveBingRedirectUrl não inventa destino quando não há (NUNCA_ADIVINHAR) ===');
{
    const tool = new (WebSearchTool as any)();
    const urlSemRedirect = 'https://example.com/artigo-direto';
    assert(tool.resolveBingRedirectUrl(urlSemRedirect) === urlSemRedirect, 'URL sem padrão de redirect é devolvida sem alteração');

    const urlMalformada = 'não é uma url';
    assert(tool.resolveBingRedirectUrl(urlMalformada) === urlMalformada, 'URL malformada é devolvida sem alteração, sem lançar exceção');
}

console.log('\n=== S272-6 — bingNewsRss() usa resolveBingRedirectUrl() para a URL de cada resultado (não o <link> cru) ===');
{
    const rssXml = `<?xml version="1.0"?><rss><channel>
<item>
<title>Teste</title>
<link>http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;url=https%3a%2f%2fexemplo.com%2fartigo&amp;c=1</link>
<description>desc</description>
</item>
</channel></rss>`;
    const restore = mockFetchOnce(rssXml);
    try {
        const tool = new (WebSearchTool as any)();
        const results = await tool.bingNewsRss('teste', 5);
        assert(results.length === 1, 'processa o item do RSS');
        assert(results[0]?.url === 'https://exemplo.com/artigo', `URL do resultado já é o destino real, não o redirect (recebeu: "${results[0]?.url}")`, results[0]);
    } finally {
        restore();
    }
}

console.log(`\n${'─'.repeat(60)}`);
console.log(`S272 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
if (failed > 0) process.exit(1);

}

main().catch(err => { console.error('ERRO NÃO TRATADO:', err); process.exit(1); });
