/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S516
 * `web_search`: fonte que falhou é relatada como falha, nunca como "nenhum resultado".
 *
 * Achado real (VPS, 11/12/2026 08:54): a dona pediu uma notícia pelo Telegram; duas buscas seguidas
 * ("Google acquires Harness CI/CD aquisição", "Google compra Harness plataforma DevOps notícia")
 * voltaram "Nenhum resultado encontrado" em menos de 1 s cada, e o agente respondeu que "as buscas na
 * web falharam". Medido na mesma hora, da VPS e do Windows, com o mesmo `fetch` do Node:
 *   - DuckDuckGo Lite: HTTP 202, página de desafio anti-robô, zero links de resultado;
 *   - Bing News RSS: HTTP 200, zero `<item>`;
 *   - Wikipedia: HTTP 200, zero resultados.
 * Todo provedor fazia `catch { return [] }` e `if (!resp.ok) return []` — e 202 passa em `resp.ok`.
 * Falha e lista vazia viravam o mesmo `[]`; a ferramenta afirmava "nenhum resultado" quando a fonte
 * principal nem tinha buscado (NUNCA_ADIVINHAR).
 *
 *  12/12/2026: o `web_search` deixou de consultar o DuckDuckGo direto (202 em todas as rodadas medidas
 *  na VPS; a busca geral passa pelo SearXNG próprio). Os casos do `web_search` abaixo usam o Bing News
 *  como a fonte que falha — a regra é a mesma para qualquer fonte. O DuckDuckGo segue no `web_navigate`.
 *
 *  S516-1  cenário real com outra fonte: Bing 202 + Wikipedia vazia → erro nomeia a falha do Bing e
 *          limita o "nenhum resultado" às fontes que responderam;
 *  S516-2  todas as fontes falham na rede → "busca indisponível", com o código da causa (ENOTFOUND);
 *  S516-3  todas respondem 200 e vazias → "nenhum resultado" legítimo, sem falha inventada; fontes não
 *          configuradas (Google, SearXNG) não aparecem como "responderam";
 *  S516-4  uma fonte falha e outra traz resultados → sucesso, com a falha nas observações técnicas;
 *  S516-5  provedor isolado: 202 rejeita; 200 vazio devolve [];
 *  S516-6  fonte que falha numa rodada e responde na seguinte não fica relatada como falha;
 *  S516-7  `web_navigate` action=search: desde 12/12/2026 usa as fontes do `web_search`
 *          (`WebSearchTool.descobrir`) em vez de só o DuckDuckGo Lite; todas falhando → "Busca
 *          indisponivel" com cada falha; parte falhando → resultados mais a falha; nada ao DuckDuckGo;
 *  S516-8  log: uma linha `[WEB_SEARCH]` por fonte consultada, também quando a busca TEM resultado
 *          (caso que sumia do log: a linha `[TOOL]` corta a resposta em 200 caracteres), sem a consulta;
 *  S516-9  nem o `web_search` nem o `web_navigate` consultam o DuckDuckGo direto: nenhuma requisição a
 *          duckduckgo.com.
 *
 * REGRESSÃO SE: algum provedor (web_search ou a busca do web_navigate) voltar a engolir erro/status
 * ≠ 200 como lista vazia, ou a mensagem sem resultado voltar a dizer "nenhum resultado" sem separar
 * quem falhou de quem respondeu.
 *
 * Execução: npx ts-node src/__tests__/regression/S516_WebSearch_FalhaDaFonteNaoEVazio.test.ts
 */

import { WebSearchTool } from '../../tools/web_search';
import { WebNavigateTool } from '../../tools/web_navigate';

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string, detail?: unknown): void {
    if (condition) { console.log(`  ✅ ${message}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${message}`, detail ?? ''); failed++; }
}

type Resposta = { status: number; body: string } | { erro: Error };
type Roteador = (url: string) => Resposta;

const RSS_VAZIO = '<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel><title>Busca - Bing</title></channel></rss>';
const RSS_COM_ITEM = '<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel><item><title>Notícia real</title>'
    + '<link>https://exemplo.test/noticia</link><description>trecho da notícia</description></item></channel></rss>';
const WIKI_VAZIO = JSON.stringify({ batchcomplete: '', query: { searchinfo: { totalhits: 0 }, search: [] } });
const WIKI_COM_ITEM = JSON.stringify({ batchcomplete: '', query: { search: [{ title: 'Artigo real', snippet: 'trecho do artigo' }] } });
const DDG_DESAFIO = '<!DOCTYPE html><html><body><p>Unfortunately, bots use DuckDuckGo too.</p>'
    + '<p>Please complete the following challenge to confirm this search was made by a human.</p></body></html>';
const PAGINA_DE_DESAFIO = '<!DOCTYPE html><html><body><p>Please complete the following challenge.</p></body></html>';

function erroDeRede(code: string): Error {
    return Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`getaddrinfo ${code}`), { code }) });
}

function instalarFetch(rotear: Roteador): () => void {
    const original = global.fetch;
    (global as any).fetch = async (input: unknown) => {
        const r = rotear(String(input));
        if ('erro' in r) throw r.erro;
        return {
            ok: r.status >= 200 && r.status < 300,
            status: r.status,
            headers: { get: (nome: string) => (nome.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
            text: async () => r.body,
            json: async () => JSON.parse(r.body),
        };
    };
    return () => { (global as any).fetch = original; };
}

/** Compara o host da URL, não um trecho do texto: `includes('bing.com')` aceitaria `bing.com.exemplo.test`. */
function ehDoDominio(url: string, dominio: string): boolean {
    const host = new URL(url).hostname;
    return host === dominio || host.endsWith(`.${dominio}`);
}

/** URLs presentes no texto, para conferir um resultado por igualdade e não por trecho. */
function urlsNoTexto(texto: string): string[] {
    return (texto.match(/https?:\/\/[^\s<>"'()\]]+/g) ?? []).map((u) => u.replace(/[.,;:]+$/, ''));
}

/** Captura o que o AppLogger escreve (stdout/console) enquanto `fn` roda. */
async function capturarLog(fn: () => Promise<unknown>): Promise<string[]> {
    const linhas: string[] = [];
    const originais = { log: console.log, info: console.info, warn: console.warn, out: process.stdout.write.bind(process.stdout) };
    const capturar = (...a: unknown[]) => { linhas.push(a.map(String).join(' ')); };
    console.log = console.info = console.warn = capturar;
    (process.stdout as any).write = (chunk: unknown) => { linhas.push(String(chunk)); return true; };
    try { await fn(); }
    finally { console.log = originais.log; console.info = originais.info; console.warn = originais.warn; (process.stdout as any).write = originais.out; }
    return linhas.join('\n').split('\n').filter(l => l.includes('[WEB_SEARCH]'));
}

/** Fontes do `web_search` (Google e SearXNG desligados no teste). Conta as chamadas ao DuckDuckGo,
 *  que o `web_search` não consulta mais (S516-9). */
let chamadasAoDuckDuckGo = 0;
function porFonte(bing: Resposta, wiki: Resposta): Roteador {
    return (url) => {
        if (ehDoDominio(url, 'bing.com')) return bing;
        if (ehDoDominio(url, 'wikipedia.org')) return wiki;
        if (ehDoDominio(url, 'duckduckgo.com')) { chamadasAoDuckDuckGo++; return { status: 202, body: DDG_DESAFIO }; }
        return { erro: new Error(`URL inesperada no teste: ${url}`) };
    };
}



async function main(): Promise<void> {
    const envOriginal = {
        GOOGLE_SEARCH_API_KEY: process.env.GOOGLE_SEARCH_API_KEY,
        GOOGLE_SEARCH_CX: process.env.GOOGLE_SEARCH_CX,
        SEARXNG_URL: process.env.SEARXNG_URL,
    };
    delete process.env.GOOGLE_SEARCH_API_KEY;
    delete process.env.GOOGLE_SEARCH_CX;
    delete process.env.SEARXNG_URL;

    const tool = new WebSearchTool();
    try {
        console.log('\n=== S516-1 — uma fonte 202, a outra vazia ===');
        {
            const restaurar = instalarFetch(porFonte(
                { status: 202, body: PAGINA_DE_DESAFIO },
                { status: 200, body: WIKI_VAZIO },
            ));
            try {
                const r = await tool.execute({ query: 'Google compra Harness plataforma DevOps notícia', read_pages: false });
                const texto = r.output || '';
                assert(r.success === true, 'ao menos uma fonte respondeu validamente (Wikipedia vazia) → success=true (Bug C)', r);
                assert(texto.includes('Bing News: HTTP 202'), 'a saída nomeia a falha do Bing News com o status observado', texto);
                assert(texto.includes('nas fontes que responderam (Wikipedia)'), '"nenhum resultado" fica restrito às fontes que responderam', texto);
                assert(!texto.includes('Nenhum resultado encontrado para'), 'não volta a mensagem antiga, que escondia a falha', texto);
                assert(!/Tente simplificar/.test(texto), 'não sugere reescrever a busca quando a fonte principal nem buscou', texto);
            } finally { restaurar(); }
        }

        console.log('\n=== S516-2 — todas as fontes falham na rede ===');
        {
            const restaurar = instalarFetch(() => ({ erro: erroDeRede('ENOTFOUND') }));
            try {
                const r = await tool.execute({ query: 'qualquer coisa', read_pages: false });
                const erro = r.error || '';
                assert(r.success === false, 'success=false', r);
                assert(erro.includes('Busca na web indisponível') && erro.includes('nenhuma fonte respondeu'), 'diz que a busca ficou indisponível, não que não há resultado', erro);
                assert(!/Nenhum resultado/i.test(erro), 'não afirma ausência de resultado', erro);
                for (const fonte of ['Bing News', 'Wikipedia']) {
                    assert(erro.includes(`${fonte}: fetch failed (ENOTFOUND)`), `nomeia a falha de ${fonte} com o código da causa`, erro);
                }
                assert(!erro.includes('DuckDuckGo'), 'o DuckDuckGo não aparece: não é mais consultado', erro);
            } finally { restaurar(); }
        }

        console.log('\n=== S516-3 — todas respondem 200 e vazias: "nenhum resultado" legítimo ===');
        {
            const restaurar = instalarFetch(porFonte(
                { status: 200, body: RSS_VAZIO },
                { status: 200, body: WIKI_VAZIO },
            ));
            try {
                const r = await tool.execute({ query: 'termo inexistente', read_pages: false });
                const texto = r.output || '';
                assert(r.success === true, 'todas respondem 200 e vazias → success=true (ausência de resultado não é falha)', r);
                assert(texto.includes('Nenhum resultado para "termo inexistente" nas fontes que responderam (Bing News, Wikipedia).'),
                    'lista exatamente as fontes consultadas — Google e SearXNG não configurados ficam de fora', texto);
                assert(!/falhou|falharam|indisponível/i.test(texto), 'nenhuma falha inventada', texto);
            } finally { restaurar(); }
        }

        console.log('\n=== S516-4 — Bing falha, Wikipedia traz resultado: sucesso com a falha registrada ===');
        {
            const restaurar = instalarFetch(porFonte(
                { status: 202, body: PAGINA_DE_DESAFIO },
                { status: 200, body: WIKI_COM_ITEM },
            ));
            try {
                const r = await tool.execute({ query: 'notícia', read_pages: false });
                assert(r.success === true, 'há resultado → success=true', r);
                assert(urlsNoTexto(r.output).some((u) => u === 'https://pt.wikipedia.org/wiki/Artigo_real'), 'o resultado da Wikipedia é entregue', r.output);
                assert(r.output.includes('Fonte falhou: Bing News: HTTP 202'), 'a falha do Bing News aparece nas observações técnicas', r.output);
            } finally { restaurar(); }
        }

        console.log('\n=== S516-6 — Bing falha na 1ª rodada e responde na 2ª: não sobra nota de falha ===');
        {
            let chamadasBing = 0;
            const restaurar = instalarFetch((url) => {
                if (ehDoDominio(url, 'bing.com')) {
                    chamadasBing++;
                    return chamadasBing === 1 ? { status: 202, body: PAGINA_DE_DESAFIO } : { status: 200, body: RSS_COM_ITEM };
                }
                return { status: 200, body: WIKI_VAZIO };
            });
            try {
                // "a" e "de" (≤ 2 letras) saem na 2ª rodada → consulta diferente → segunda rodada acontece.
                const r = await tool.execute({ query: 'a notícia de hoje', read_pages: false });
                assert(chamadasBing === 2, 'houve duas rodadas no Bing News', chamadasBing);
                assert(r.success === true && urlsNoTexto(r.output).some((u) => u === 'https://exemplo.test/noticia'), 'o resultado da 2ª rodada é entregue', r);
                assert(!r.output.includes('Fonte falhou: Bing News'), 'a falha da 1ª rodada não é relatada: a fonte respondeu depois', r.output);
            } finally { restaurar(); }
        }

        console.log('\n=== S516-5 — provedor isolado: 202 rejeita, 200 vazio devolve [] ===');
        {
            const bing = (t: WebSearchTool) => (t as unknown as { bingNewsRss(q: string, n: number): Promise<unknown[]> }).bingNewsRss('x', 3);
            let restaurar = instalarFetch(() => ({ status: 202, body: PAGINA_DE_DESAFIO }));
            try {
                const r = await bing(tool).then((v) => ({ lancou: false, v }), (e: Error) => ({ lancou: true, v: e.message }));
                assert(r.lancou && r.v === 'HTTP 202', 'HTTP 202 rejeita com "HTTP 202"', r);
            } finally { restaurar(); }

            restaurar = instalarFetch(() => ({ status: 200, body: RSS_VAZIO }));
            try {
                const r = await bing(tool);
                assert(Array.isArray(r) && r.length === 0, 'HTTP 200 sem itens devolve lista vazia', r);
            } finally { restaurar(); }
        }

        console.log('\n=== S516-7 — web_navigate action=search: as fontes do web_search, falha é falha ===');
        {
            const nav = new WebNavigateTool();
            let restaurar = instalarFetch(porFonte({ status: 202, body: PAGINA_DE_DESAFIO }, { status: 503, body: 'Service Unavailable' }));
            try {
                const r = await nav.execute({ action: 'search', query: 'Google compra Harness' });
                const erro = r.error || '';
                assert(r.success === false && erro.includes('Busca indisponivel: nenhuma fonte respondeu'), 'todas as fontes falham → busca indisponível', r);
                assert(erro.includes('Bing News: HTTP 202') && erro.includes('Wikipedia: HTTP 503'), 'o erro nomeia cada fonte com o status observado', erro);
                assert(!erro.includes('Google compra Harness'), 'a consulta não vai para o erro (padrões de retentativa leem esse texto)', erro);
                assert(!/Resultados encontrados/.test(`${r.output}${erro}`), 'não relata a busca como "Resultados encontrados: 0"', r);
            } finally { restaurar(); }

            restaurar = instalarFetch(() => ({ erro: erroDeRede('ENOTFOUND') }));
            try {
                const r = await nav.execute({ action: 'search', query: 'qualquer coisa' });
                const erro = r.error || '';
                assert(r.success === false && erro.includes('Busca indisponivel') && erro.includes('fetch failed (ENOTFOUND)'),
                    'falha de rede sai como busca indisponível, com o código da causa', erro);
            } finally { restaurar(); }

            restaurar = instalarFetch(porFonte({ status: 202, body: PAGINA_DE_DESAFIO }, { status: 200, body: WIKI_COM_ITEM }));
            try {
                const r = await nav.execute({ action: 'search', query: 'notícia' });
                assert(r.success === true, 'uma fonte respondeu com resultado → success=true', r);
                assert(r.output.includes('Resultados encontrados: 1'), 'conta o resultado entregue', r.output);
                assert(urlsNoTexto(r.output).some((u) => u === 'https://pt.wikipedia.org/wiki/Artigo_real'), 'o resultado da Wikipedia é entregue com a URL', r.output);
                assert(r.output.includes('Fonte: Wikipedia'), 'cada resultado diz de que fonte veio', r.output);
                assert(r.output.includes('Fontes que falharam (sem lista de resultados): Bing News: HTTP 202'), 'a falha do Bing vai junto', r.output);
            } finally { restaurar(); }
        }

        console.log('\n=== S516-8 — log: uma linha [WEB_SEARCH] por fonte, também quando há resultado ===');
        {
            const restaurar = instalarFetch(porFonte(
                { status: 200, body: RSS_COM_ITEM },
                { status: 503, body: 'Service Unavailable' },
            ));
            let r: { success: boolean } = { success: false };
            let linhas: string[] = [];
            try {
                linhas = await capturarLog(async () => { r = await tool.execute({ query: 'consulta-secreta-xyz', read_pages: false }); });
            } finally { restaurar(); }
            assert(r.success === true, 'a busca teve resultado (caso que sumia do log)', r);
            const wiki = linhas.filter(l => l.includes('ferramenta=web_search fonte=Wikipedia '));
            assert(wiki.length === 1 && /respondeu=nao resultados=0 falha="HTTP 503" ms=\d+/.test(wiki[0]),
                'Wikipedia: respondeu=nao, falha="HTTP 503" e a duração', linhas);
            assert(linhas.some(l => /ferramenta=web_search fonte=Bing_News respondeu=sim resultados=1 ms=\d+/.test(l)), 'Bing News: respondeu=sim resultados=1', linhas);
            assert(linhas.length === 2, 'uma linha por fonte consultada (Bing News e Wikipedia), nenhuma do DuckDuckGo', linhas);
            assert(linhas.every(l => !l.includes('consulta-secreta-xyz')), 'a consulta não vai para a linha da fonte', linhas);

            const restaurarNav = instalarFetch(porFonte({ status: 202, body: PAGINA_DE_DESAFIO }, { status: 200, body: WIKI_COM_ITEM }));
            try {
                linhas = await capturarLog(() => new WebNavigateTool().execute({ action: 'search', query: 'consulta-secreta-xyz' }));
            } finally { restaurarNav(); }
            assert(linhas.length === 2
                && linhas.some(l => /ferramenta=web_navigate fonte=Bing_News respondeu=nao resultados=0 falha="HTTP 202" ms=\d+/.test(l))
                && linhas.some(l => /ferramenta=web_navigate fonte=Wikipedia respondeu=sim resultados=1 ms=\d+/.test(l)),
                'web_navigate: uma linha por fonte, com ferramenta=web_navigate', linhas);
            assert(linhas.every(l => !l.includes('consulta-secreta-xyz')), 'web_navigate: a consulta não vai para a linha da fonte', linhas);
        }

        console.log('\n=== S516-9 — web_search não consulta mais o DuckDuckGo direto ===');
        {
            // Contado nos casos que usam porFonte (S516-1, -3, -4, -7, -8) e nesta busca de 3 rodadas.
            const restaurar = instalarFetch(porFonte({ status: 200, body: RSS_COM_ITEM }, { status: 200, body: WIKI_VAZIO }));
            try {
                const r = await tool.execute({ query: 'a notícia de hoje', read_pages: false, navigation_rounds: 3 });
                assert(r.success === true, 'a busca segue funcionando sem o DuckDuckGo', r);
            } finally { restaurar(); }
            assert(chamadasAoDuckDuckGo === 0, 'nenhuma requisição a duckduckgo.com saiu do web_search nem do web_navigate', chamadasAoDuckDuckGo);
        }
    } finally {
        for (const [k, v] of Object.entries(envOriginal)) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
    }

    console.log(`\n${passed} passaram, ${failed} falharam`);
    if (failed > 0) process.exit(1);
}

main().catch(err => { console.error('Erro inesperado:', err); process.exit(1); });
