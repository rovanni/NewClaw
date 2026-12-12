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
 *  S516-1  cenário real: DDG 202 + Bing/Wikipedia vazios → erro nomeia a falha do DDG e limita o
 *          "nenhum resultado" às fontes que responderam;
 *  S516-2  todas as fontes falham na rede → "busca indisponível", com o código da causa (ENOTFOUND);
 *  S516-3  todas respondem 200 e vazias → "nenhum resultado" legítimo, sem falha inventada; fontes não
 *          configuradas (Google, SearXNG) não aparecem como "responderam";
 *  S516-4  uma fonte falha e outra traz resultados → sucesso, com a falha nas observações técnicas;
 *  S516-5  provedor isolado: 202 rejeita; 200 vazio devolve [];
 *  S516-6  fonte que falha numa rodada e responde na seguinte não fica relatada como falha;
 *  S516-7  `web_navigate` action=search: a mesma regra (shared/fonteDeBusca.ts) — 202 do DuckDuckGo e
 *          falha de rede saem como falha com o fato, não como "Resultados encontrados: 0";
 *  S516-8  log: uma linha `[WEB_SEARCH]` por fonte consultada, também quando a busca TEM resultado
 *          (caso que sumia do log: a linha `[TOOL]` corta a resposta em 200 caracteres), sem a consulta.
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
const DDG_DESAFIO = '<!DOCTYPE html><html><body><p>Unfortunately, bots use DuckDuckGo too.</p>'
    + '<p>Please complete the following challenge to confirm this search was made by a human.</p></body></html>';
const DDG_SEM_RESULTADOS = '<!DOCTYPE html><html><body><table></table></body></html>';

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

function porFonte(bing: Resposta, ddg: Resposta, wiki: Resposta): Roteador {
    return (url) => {
        if (ehDoDominio(url, 'bing.com')) return bing;
        if (ehDoDominio(url, 'duckduckgo.com')) return ddg;
        if (ehDoDominio(url, 'wikipedia.org')) return wiki;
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
        console.log('\n=== S516-1 — cenário real de 11/12: DDG 202, Bing e Wikipedia vazios ===');
        {
            const restaurar = instalarFetch(porFonte(
                { status: 200, body: RSS_VAZIO },
                { status: 202, body: DDG_DESAFIO },
                { status: 200, body: WIKI_VAZIO },
            ));
            try {
                const r = await tool.execute({ query: 'Google compra Harness plataforma DevOps notícia', read_pages: false });
                const erro = r.error || '';
                assert(r.success === false, 'sem resultado continua sendo success=false', r);
                assert(erro.includes('DuckDuckGo: HTTP 202'), 'o erro nomeia a falha do DuckDuckGo com o status observado', erro);
                assert(erro.includes('nas fontes que responderam (Bing News, Wikipedia)'), '"nenhum resultado" fica restrito às fontes que responderam', erro);
                assert(!erro.includes('Nenhum resultado encontrado para'), 'não volta a mensagem antiga, que escondia a falha', erro);
                assert(!/Tente simplificar/.test(erro), 'não sugere reescrever a busca quando a fonte principal nem buscou', erro);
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
                for (const fonte of ['Bing News', 'DuckDuckGo', 'Wikipedia']) {
                    assert(erro.includes(`${fonte}: fetch failed (ENOTFOUND)`), `nomeia a falha de ${fonte} com o código da causa`, erro);
                }
            } finally { restaurar(); }
        }

        console.log('\n=== S516-3 — todas respondem 200 e vazias: "nenhum resultado" legítimo ===');
        {
            const restaurar = instalarFetch(porFonte(
                { status: 200, body: RSS_VAZIO },
                { status: 200, body: DDG_SEM_RESULTADOS },
                { status: 200, body: WIKI_VAZIO },
            ));
            try {
                const r = await tool.execute({ query: 'termo inexistente', read_pages: false });
                const erro = r.error || '';
                assert(erro.includes('Nenhum resultado para "termo inexistente" nas fontes que responderam (Bing News, DuckDuckGo, Wikipedia).'),
                    'lista exatamente as fontes consultadas — Google e SearXNG não configurados ficam de fora', erro);
                assert(!/falhou|falharam|indisponível/i.test(erro), 'nenhuma falha inventada', erro);
            } finally { restaurar(); }
        }

        console.log('\n=== S516-4 — DDG falha, Bing traz resultado: sucesso com a falha registrada ===');
        {
            const restaurar = instalarFetch(porFonte(
                { status: 200, body: RSS_COM_ITEM },
                { status: 202, body: DDG_DESAFIO },
                { status: 200, body: WIKI_VAZIO },
            ));
            try {
                const r = await tool.execute({ query: 'notícia', read_pages: false });
                assert(r.success === true, 'há resultado → success=true', r);
                assert(urlsNoTexto(r.output).some((u) => u === 'https://exemplo.test/noticia'), 'o resultado do Bing é entregue', r.output);
                assert(r.output.includes('Fonte falhou: DuckDuckGo: HTTP 202'), 'a falha do DuckDuckGo aparece nas observações técnicas', r.output);
            } finally { restaurar(); }
        }

        console.log('\n=== S516-6 — DDG falha na 1ª rodada e responde na 2ª: não sobra nota de falha ===');
        {
            let chamadasDdg = 0;
            const ddgComResultado = `<!DOCTYPE html><html><body><table><tr><td><a rel="nofollow" href="https://exemplo.test/ddg" class='result-link'>Resultado do DDG</a></td></tr></table></body></html>`;
            const restaurar = instalarFetch((url) => {
                if (ehDoDominio(url, 'duckduckgo.com')) {
                    chamadasDdg++;
                    return chamadasDdg === 1 ? { status: 202, body: DDG_DESAFIO } : { status: 200, body: ddgComResultado };
                }
                if (ehDoDominio(url, 'bing.com')) return { status: 200, body: RSS_VAZIO };
                return { status: 200, body: WIKI_VAZIO };
            });
            try {
                // "a" e "de" (≤ 2 letras) saem na 2ª rodada → consulta diferente → segunda rodada acontece.
                const r = await tool.execute({ query: 'a notícia de hoje', read_pages: false });
                assert(chamadasDdg === 2, 'houve duas rodadas no DuckDuckGo', chamadasDdg);
                assert(r.success === true && urlsNoTexto(r.output).some((u) => u === 'https://exemplo.test/ddg'), 'o resultado da 2ª rodada é entregue', r);
                assert(!r.output.includes('Fonte falhou: DuckDuckGo'), 'a falha da 1ª rodada não é relatada: a fonte respondeu depois', r.output);
            } finally { restaurar(); }
        }

        console.log('\n=== S516-5 — provedor isolado: 202 rejeita, 200 vazio devolve [] ===');
        {
            const ddg = (t: WebSearchTool) => (t as unknown as { duckDuckGo(q: string, n: number): Promise<unknown[]> }).duckDuckGo('x', 3);
            let restaurar = instalarFetch(() => ({ status: 202, body: DDG_DESAFIO }));
            try {
                const r = await ddg(tool).then((v) => ({ lancou: false, v }), (e: Error) => ({ lancou: true, v: e.message }));
                assert(r.lancou && r.v === 'HTTP 202', 'HTTP 202 rejeita com "HTTP 202"', r);
            } finally { restaurar(); }

            restaurar = instalarFetch(() => ({ status: 200, body: DDG_SEM_RESULTADOS }));
            try {
                const r = await ddg(tool);
                assert(Array.isArray(r) && r.length === 0, 'HTTP 200 sem links devolve lista vazia', r);
            } finally { restaurar(); }
        }

        console.log('\n=== S516-7 — web_navigate action=search: falha do DuckDuckGo é falha, não "0 resultados" ===');
        {
            const nav = new WebNavigateTool();
            let restaurar = instalarFetch(porFonte(
                { erro: new Error('Bing não é consultado pelo web_navigate') },
                { status: 202, body: DDG_DESAFIO },
                { erro: new Error('Wikipedia não é consultada pelo web_navigate') },
            ));
            try {
                const r = await nav.execute({ action: 'search', query: 'Google compra Harness' });
                const erro = r.error || '';
                assert(r.success === false, 'HTTP 202 → success=false', r);
                assert(erro.includes('DuckDuckGo Lite falhou (HTTP 202)'), 'o erro nomeia a fonte e o status observado', erro);
                assert(!/Resultados encontrados/.test(`${r.output}${erro}`), 'não relata a busca como "Resultados encontrados: 0"', r);
            } finally { restaurar(); }

            restaurar = instalarFetch(() => ({ erro: erroDeRede('ENOTFOUND') }));
            try {
                const r = await nav.execute({ action: 'search', query: 'qualquer coisa' });
                const erro = r.error || '';
                assert(r.success === false && erro.includes('Busca indisponivel') && erro.includes('fetch failed (ENOTFOUND)'),
                    'falha de rede sai como busca indisponível, com o código da causa', erro);
            } finally { restaurar(); }
        }

        console.log('\n=== S516-8 — log: uma linha [WEB_SEARCH] por fonte, também quando há resultado ===');
        {
            const restaurar = instalarFetch(porFonte(
                { status: 200, body: RSS_COM_ITEM },
                { status: 202, body: DDG_DESAFIO },
                { status: 200, body: WIKI_VAZIO },
            ));
            let r: { success: boolean } = { success: false };
            let linhas: string[] = [];
            try {
                linhas = await capturarLog(async () => { r = await tool.execute({ query: 'consulta-secreta-xyz', read_pages: false }); });
            } finally { restaurar(); }
            assert(r.success === true, 'a busca teve resultado (caso que sumia do log)', r);
            const ddg = linhas.filter(l => l.includes('ferramenta=web_search fonte=DuckDuckGo '));
            assert(ddg.length === 1 && /respondeu=nao resultados=0 falha="HTTP 202" ms=\d+/.test(ddg[0]),
                'DuckDuckGo: respondeu=nao, falha="HTTP 202" e a duração', linhas);
            assert(linhas.some(l => /ferramenta=web_search fonte=Bing_News respondeu=sim resultados=1 ms=\d+/.test(l)), 'Bing News: respondeu=sim resultados=1', linhas);
            assert(linhas.some(l => /ferramenta=web_search fonte=Wikipedia respondeu=sim resultados=0 ms=\d+/.test(l)), 'Wikipedia: respondeu=sim resultados=0', linhas);
            assert(linhas.every(l => !l.includes('consulta-secreta-xyz')), 'a consulta não vai para a linha da fonte', linhas);

            const restaurarNav = instalarFetch(porFonte({ erro: new Error('n/a') }, { status: 202, body: DDG_DESAFIO }, { erro: new Error('n/a') }));
            try {
                linhas = await capturarLog(() => new WebNavigateTool().execute({ action: 'search', query: 'qualquer' }));
            } finally { restaurarNav(); }
            assert(linhas.length === 1 && /ferramenta=web_navigate fonte=DuckDuckGo respondeu=nao resultados=0 falha="HTTP 202" ms=\d+/.test(linhas[0]),
                'web_navigate: a mesma linha, com ferramenta=web_navigate', linhas);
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
