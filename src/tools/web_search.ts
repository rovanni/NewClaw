/**
 * web_search - Busca web enriquecida com descoberta multi-fonte,
 * leitura de páginas e síntese pronta para o LLM.
 */

import { ToolExecutor, ToolResult } from '../loop/agentLoopTypes';
import { decodeHtmlEntities } from '../shared/htmlEntities';
import { descreverFalha, exigirHttp200, registrarDesfechoDaFonte } from '../shared/fonteDeBusca';
import { readPageContent } from '../shared/pageContentReader';


export interface SearchCandidate {
    title: string;
    url: string;
    snippet: string;
    source: string;
    score: number;
}

interface SearchOptions {
    maxResults: number;
    maxSources: number;
    navigationRounds: number;
    readPages: boolean;
}

interface SearchRoundResult {
    candidates: SearchCandidate[];
    desfechos: DesfechoDaFonte[];
}

/** O que uma fonte consultada fez numa rodada: respondeu (com N resultados) ou falhou (e por quê). */
interface DesfechoDaFonte {
    fonte: string;
    respondeu: boolean;
    resultados: number;
    falha?: string;
}

/** Uma rodada de descoberta sem leitura de páginas: o que a busca do `web_navigate` usa. */
export interface ResultadoDaDescoberta {
    /** Sem duplicatas, em ordem de relevância, no máximo o que foi pedido. */
    candidatos: SearchCandidate[];
    /** Fontes que responderam (com ou sem itens). */
    responderam: string[];
    /** Fontes que falharam, com a falha observada. */
    falhas: Array<{ fonte: string; falha: string }>;
}

interface FonteDeBusca {
    fonte: string;
    buscar: () => Promise<SearchCandidate[]>;
}

interface ReadablePage {
    url: string;
    title: string;
    excerpt: string;
    source: string;
}

/** Espaço, além do trecho da página, para a linha que declara o corte (`declaracaoDeCorte`). */
const ESPACO_DA_DECLARACAO = 170;

export class WebSearchTool implements ToolExecutor {
    name = 'web_search';
    description = 'Pesquisa na web com navegacao iterativa, leitura de paginas e sintese multi-fonte. Use para noticias, fatos recentes, documentacao, explicacoes e pesquisa geral. Nao use para analise aprofundada de criptomoedas, use crypto_analysis.';
    parameters = {
        type: 'object',
        properties: {
            query: { type: 'string', description: 'Termo da pesquisa' },
            max_results: { type: 'number', description: 'Maximo de resultados finais (padrao: 5)' },
            max_sources: { type: 'number', description: 'Quantidade de paginas para leitura (padrao: 3)' },
            navigation_rounds: { type: 'number', description: 'Rodadas de navegacao/refinamento da busca (padrao: 2)' },
            read_pages: { type: 'boolean', description: 'Se verdadeiro, le o conteudo das paginas para enriquecer a resposta (padrao: true)' }
        },
        required: ['query']
    };

    async execute(args: Record<string, any>): Promise<ToolResult> {
        const query = String(args.query || '').trim();
        const options = this.normalizeOptions(args);
        if (!query) return { success: false, output: '', error: 'Query nao fornecida.' };

        const rounds = this.buildQueryPlan(query, options.navigationRounds);
        const allCandidates: SearchCandidate[] = [];
        const desfechos: DesfechoDaFonte[] = [];

        for (const roundQuery of rounds) {
            const round = await this.searchRound(roundQuery, options.maxResults);
            allCandidates.push(...round.candidates);
            desfechos.push(...round.desfechos);

            const uniqueCount = this.deduplicateCandidates(allCandidates).length;
            if (uniqueCount >= Math.max(options.maxResults, options.maxSources + 1)) break;
        }

        const deduped = this.rankCandidates(this.deduplicateCandidates(allCandidates), query).slice(0, Math.max(options.maxResults * 2, options.maxSources + 2));
        if (deduped.length === 0) {
            const responderam = [...new Set(desfechos.filter(d => d.respondeu).map(d => d.fonte))];
            if (responderam.length === 0) {
                return { success: false, output: '', error: this.descreverBuscaSemResultado(query, desfechos) };
            }
            return { success: true, output: this.formatarSaidaSemResultados(query, desfechos) };
        }

        const pages = options.readPages
            ? await this.readTopPages(deduped, options.maxSources)
            : [];

        const notes = [...this.falhasSemResposta(desfechos)].map(([fonte, falha]) => `Fonte falhou: ${fonte}: ${falha}`);
        const output = this.formatOutput(query, deduped.slice(0, options.maxResults), pages, notes);
        return { success: true, output };
    }

    private normalizeOptions(args: Record<string, any>): SearchOptions {
        return {
            maxResults: this.clampNumber(args.max_results, 5, 1, 8),
            maxSources: this.clampNumber(args.max_sources, 3, 1, 5),
            navigationRounds: this.clampNumber(args.navigation_rounds, 2, 1, 3),
            readPages: args.read_pages !== false
        };
    }

    private clampNumber(value: unknown, fallback: number, min: number, max: number): number {
        const num = Number(value);
        if (!Number.isFinite(num)) return fallback;
        return Math.max(min, Math.min(max, Math.round(num)));
    }

    private buildQueryPlan(query: string, rounds: number): string[] {
        const normalized = query.replace(/\s+/g, ' ').trim();
        const compact = normalized
            .split(' ')
            .filter(token => token.length > 2)
            .slice(0, 8)
            .join(' ');

        const plan = [normalized];
        if (rounds >= 2 && compact && compact.toLowerCase() !== normalized.toLowerCase()) {
            plan.push(compact);
        }
        if (rounds >= 3 && !/\b(guia|overview|documentacao|docs|latest|news|noticias?)\b/i.test(normalized)) {
            plan.push(`${compact || normalized} overview`);
        }
        return [...new Set(plan)];
    }

    /**
     * Consulta, em paralelo, só as fontes que de fato serão consultadas — Google e SearXNG entram
     * apenas quando configurados. Cada provedor LANÇA quando a fonte não entregou uma lista de
     * resultados (HTTP diferente de 200, rede, tempo esgotado, corpo ilegível) e devolve `[]` só
     * quando a fonte respondeu e a lista veio vazia.
     *
     * Achado real (VPS, 11/12/2026 08:54): duas buscas seguidas voltaram "Nenhum resultado
     * encontrado" em menos de 1 s. Medido na mesma hora, da VPS e do Windows: o DuckDuckGo Lite
     * respondia HTTP 202 com uma página de desafio anti-robô; Bing News e Wikipedia respondiam 200
     * com zero itens. Todo provedor tinha `catch { return [] }` e `if (!resp.ok) return []` (202
     * passa em `ok`), então falha e lista vazia eram o mesmo `[]`, o `Promise.allSettled` abaixo
     * nunca via uma rejeição, e a ferramenta afirmava "nenhum resultado" quando a fonte principal
     * nem tinha buscado (NUNCA_ADIVINHAR: falha se relata como falha).
     *
     * O DuckDuckGo Lite consultado direto saiu da lista em 12/12/2026, por decisão da dona, com o
     * log `[WEB_SEARCH]` por fonte como evidência: em todas as rodadas medidas na VPS ele respondeu
     * HTTP 202 (desafio anti-robô) e nunca trouxe um resultado, enquanto o SearXNG próprio
     * (`SEARXNG_URL`), que agrega o DuckDuckGo entre outros motores, respondeu em todas. A fonte só
     * custava uma requisição por rodada e uma nota de falha. No mesmo dia a busca do `web_navigate`
     * (action=search), que só tinha o DuckDuckGo Lite, passou a usar estas fontes (`descobrir`).
     */
    private async searchRound(query: string, maxResults: number, ferramenta: 'web_search' | 'web_navigate' = 'web_search'): Promise<SearchRoundResult> {
        const fontes: FonteDeBusca[] = [
            { fonte: 'Bing News', buscar: () => this.bingNewsRss(query, maxResults) },
            { fonte: 'Wikipedia', buscar: () => this.wikipediaSearch(query, maxResults) },
        ];
        if (this.googleCredentials()) {
            fontes.push({ fonte: 'Google Custom Search', buscar: () => this.googleSearch(query, maxResults) });
        }
        if (this.searxngEndpoint((process.env.SEARXNG_URL || '').trim())) {
            fontes.push({ fonte: 'SearXNG', buscar: () => this.searXNG(query, maxResults) });
        }

        // Duração de cada fonte medida por ela mesma (as fontes correm em paralelo).
        const duracoes: number[] = fontes.map(() => 0);
        const settled = await Promise.allSettled(fontes.map(async (f, i) => {
            const inicio = Date.now();
            try { return await f.buscar(); } finally { duracoes[i] = Date.now() - inicio; }
        }));

        const candidates: SearchCandidate[] = [];
        const desfechos: DesfechoDaFonte[] = [];
        settled.forEach((result, i) => {
            const fonte = fontes[i].fonte;
            const desfecho: DesfechoDaFonte = result.status === 'fulfilled'
                ? { fonte, respondeu: true, resultados: result.value.length }
                : { fonte, respondeu: false, resultados: 0, falha: descreverFalha(result.reason) };
            if (result.status === 'fulfilled') candidates.push(...result.value);
            desfechos.push(desfecho);
            registrarDesfechoDaFonte({ ferramenta, ...desfecho, ms: duracoes[i] });
        });

        return { candidates, desfechos };
    }

    /**
     * Uma rodada nas mesmas fontes do `web_search`, sem ler páginas. A busca do `web_navigate`
     * (action=search) usa esta descoberta desde 12/12/2026: antes ela consultava só o DuckDuckGo
     * Lite, que respondia HTTP 202 (desafio anti-robô) em todas as buscas medidas, e a ferramenta
     * falhava sempre. Uma fonte de busca só, mantida num lugar só.
     */
    async descobrir(query: string, maxResults: number, ferramenta: 'web_search' | 'web_navigate'): Promise<ResultadoDaDescoberta> {
        const rodada = await this.searchRound(query, maxResults, ferramenta);
        const candidatos = this.rankCandidates(this.deduplicateCandidates(rodada.candidates), query).slice(0, maxResults);
        const responderam = [...new Set(rodada.desfechos.filter(d => d.respondeu).map(d => d.fonte))];
        const falhas = [...this.falhasSemResposta(rodada.desfechos)].map(([fonte, falha]) => ({ fonte, falha }));
        return { candidatos, responderam, falhas };
    }

    /**
     * Fontes que falharam em todas as rodadas em que foram consultadas, com a primeira falha
     * observada. Uma fonte que falhou numa rodada e respondeu em outra não entra: ela respondeu.
     */
    private falhasSemResposta(desfechos: DesfechoDaFonte[]): Map<string, string> {
        const responderam = new Set(desfechos.filter(d => d.respondeu).map(d => d.fonte));
        const falhas = new Map<string, string>();
        for (const d of desfechos) {
            if (!d.respondeu && d.falha && !responderam.has(d.fonte) && !falhas.has(d.fonte)) {
                falhas.set(d.fonte, d.falha);
            }
        }
        return falhas;
    }

    /**
     * Sem resultado nenhum: diz o que cada fonte fez. "Nenhum resultado" só vale para as fontes que
     * responderam; as que falharam aparecem como falha, com o motivo observado.
     */
    private descreverBuscaSemResultado(query: string, desfechos: DesfechoDaFonte[]): string {
        const responderam = [...new Set(desfechos.filter(d => d.respondeu).map(d => d.fonte))];
        const falhas = this.falhasSemResposta(desfechos);
        const listaFalhas = [...falhas].map(([fonte, falha]) => `${fonte}: ${falha}`).join('; ');

        if (responderam.length === 0) {
            return `Busca na web indisponível para "${query}": nenhuma fonte respondeu. Falhas: ${listaFalhas}.`;
        }
        const base = `Nenhum resultado para "${query}" nas fontes que responderam (${responderam.join(', ')}).`;
        return falhas.size > 0
            ? `${base} Fontes que falharam (sem lista de resultados): ${listaFalhas}.`
            : `${base} Tente simplificar ou especificar melhor a busca.`;
    }

    /**
     * Formata uma busca legítima que não encontrou resultados (ao menos uma fonte respondeu
     * validamente, com lista vazia) como sucesso factual, informando eventuais falhas parciais.
     */
    private formatarSaidaSemResultados(query: string, desfechos: DesfechoDaFonte[]): string {
        const lines: string[] = [];
        lines.push(`Consulta: ${query}`);
        lines.push(`Consultado em: ${new Date().toISOString()}`);
        lines.push('Resultados agregados: 0');
        lines.push(this.descreverBuscaSemResultado(query, desfechos));
        const notes = [...this.falhasSemResposta(desfechos)].map(([fonte, falha]) => `Fonte falhou: ${fonte}: ${falha}`);
        if (notes.length > 0) {
            lines.push(`Observacoes tecnicas: ${[...new Set(notes)].slice(0, 3).join(' | ')}`);
        }
        return lines.join('\n').trim();
    }


    private async bingNewsRss(query: string, maxResults: number): Promise<SearchCandidate[]> {
        const searchUrl = "https://www.bing.com/news/search?q=" + encodeURIComponent(query) + "&format=rss";
        const resp = await fetch(searchUrl, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
        exigirHttp200(resp);
        const xml = await resp.text();
        if (!/<rss\b|<channel\b|<feed\b/i.test(xml)) {
            throw new Error('Resposta HTTP 200 inválida (não é RSS/XML)');
        }
        const results: SearchCandidate[] = [];
        const items = xml.split('<item>');
        
        for (let i = 1; i < items.length && results.length < maxResults; i++) {
            const item = items[i];
            const titleMatch = item.match(/<title>(.*?)<\/title>/i);
            const linkMatch = item.match(/<link>(.*?)<\/link>/i);
            const descMatch = item.match(/<description>(.*?)<\/description>/i);
            
            if (titleMatch && linkMatch) {
                results.push({
                    title: this.cleanText(titleMatch[1]),
                    url: this.resolveBingRedirectUrl(linkMatch[1]),
                    snippet: descMatch ? this.cleanText(descMatch[1]) : '',
                    source: 'Bing News',
                    score: 1.0
                });
            }
        }
        return results;
    }

    /**
     * O `<link>` do RSS da Bing News não é a URL do artigo — é um redirect de rastreamento
     * (`bing.com/news/apiclick.aspx?...&url=<destino real, percent-encoded>&...`). Sem isto, todo
     * `readPage()` posterior busca essa página de interstício da própria Bing ("Redirect Alert...")
     * em vez do artigo, e o conteúdo lido nunca é o da fonte.
     *
     * Achado real (26/08/2026, campanha "Web Search Coverage & Evidence Quality"): confirmado
     * reproduzindo o pipeline real, sem mock, para "deepseek harness" — as 3 páginas lidas via
     * Bing News RSS trouxeram chrome/interstício da Bing, nunca o artigo de destino.
     *
     * Extração estrutural, não interpretação: lê o parâmetro `url` da própria query string —
     * propriedade objetiva de uma URL bem formada, não julgamento sobre o conteúdo. Sem esse
     * parâmetro ou com URL malformada, devolve o link original (NUNCA_ADIVINHAR — nunca inventa
     * um destino que a URL não declarou).
     *
     * Decodifica entidades HTML ANTES de interpretar como URL — o `<link>` do RSS vem com `&`
     * escapado como `&amp;` (é um nó de texto XML). Sem decodificar primeiro, `&amp;` nunca é
     * reconhecido como separador de query string e `URLSearchParams` lê a query inteira como uma
     * chave só, nunca achando `url` (bug próprio encontrado ao verificar esta mesma correção).
     */
    private resolveBingRedirectUrl(link: string): string {
        try {
            const parsed = new URL(decodeHtmlEntities(link));
            const destino = parsed.searchParams.get('url');
            return destino || link;
        } catch {
            return link;
        }
    }

    private async wikipediaSearch(query: string, maxResults: number): Promise<SearchCandidate[]> {
        const url = `https://pt.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&utf8=&format=json`;
        const resp = await fetch(url, { headers: { 'User-Agent': 'NewClaw/2.4 (web_search)' }, signal: AbortSignal.timeout(8000) });
        exigirHttp200(resp);

        const data = await resp.json() as { error?: { code?: string; info?: string }; query?: { search?: Array<{ title?: string; snippet?: string; [key: string]: unknown }> } };
        if (data?.error) {
            throw new Error(`Wikipedia API error: ${data.error.code || data.error.info || 'desconhecido'}`);
        }
        if (!data || typeof data !== 'object' || !Array.isArray(data.query?.search)) {
            throw new Error('Resposta HTTP 200 inválida (estrutura query.search ausente)');
        }
        const items = data.query.search;
        return items.slice(0, maxResults).map((item) => ({
            title: this.cleanText(item.title || ''),
            url: `https://pt.wikipedia.org/wiki/${encodeURIComponent(String(item.title || '').replace(/\s+/g, '_'))}`,
            snippet: this.cleanText(item.snippet || ''),
            source: 'Wikipedia',
            score: 0.9
        })).filter((item: SearchCandidate) => item.title && item.url);
    }

    /** Credenciais do Google declaradas no ambiente, ou `null` — sem elas a fonte não é consultada. */
    private googleCredentials(): { apiKey: string; cx: string } | null {
        const apiKey = process.env.GOOGLE_SEARCH_API_KEY;
        const cx = process.env.GOOGLE_SEARCH_CX;
        return apiKey && cx ? { apiKey, cx } : null;
    }

    private async googleSearch(query: string, maxResults: number): Promise<SearchCandidate[]> {
        const credenciais = this.googleCredentials();
        if (!credenciais) return [];
        const { apiKey, cx } = credenciais;

        const url = `https://www.googleapis.com/customsearch/v1?key=${apiKey}&cx=${cx}&q=${encodeURIComponent(query)}&num=${maxResults}`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
        exigirHttp200(resp);

        const data = await resp.json() as {
            error?: { code?: number | string; message?: string };
            kind?: string;
            searchInformation?: unknown;
            queries?: unknown;
            items?: Array<{ title?: string; link?: string; snippet?: string; [key: string]: unknown }>;
        };
        if (data?.error) {
            throw new Error(`Google Search API error: ${data.error.message || data.error.code || 'desconhecido'}`);
        }
        if (!data || typeof data !== 'object' || (!Array.isArray(data.items) && !data.searchInformation && !data.queries && data.kind !== 'customsearch#search')) {
            throw new Error('Resposta HTTP 200 inválida (estrutura Google Search ausente)');
        }
        const items = Array.isArray(data.items) ? data.items : [];
        return items.slice(0, maxResults).map((item: { title?: string; link?: string; snippet?: string; [key: string]: unknown }) => ({
            title: this.cleanText(item.title || ''),
            url: String(item.link || '').trim(),
            snippet: this.cleanText(item.snippet || ''),
            source: 'Google Custom Search',
            score: 1.1
        })).filter((item: SearchCandidate) => item.title && item.url);
    }

    /**
     * Endpoint de busca a partir do que o usuário declarou em `SEARXNG_URL`.
     *
     * Aceita tanto a origem (`http://meu-host:8888`) quanto o endpoint completo
     * (`http://meu-host:8888/search`): `/search` é o caminho fixo da API do SearXNG, não um palpite
     * sobre a instalação de ninguém. String vazia quando o valor não é uma URL — melhor não buscar
     * do que buscar em lugar nenhum.
     */
    private searxngEndpoint(configurado: string): string {
        try {
            const url = new URL(configurado);
            if (url.pathname === '/' || url.pathname === '') url.pathname = '/search';
            return url.toString();
        } catch {
            return '';
        }
    }

    /**
     * SearXNG — **somente** a instância que o usuário declarou em `SEARXNG_URL`.
     *
     * Até 06/08/2026 esta função tentava `http://localhost:8888/search` e, falhando, caía em
     * `https://searx.be/search` — um servidor público de terceiros. Quem sobe uma instância local
     * faz isso justamente para que suas buscas não saiam da máquina; encontrá-la fora do ar e
     * mandar a mesma consulta para a Internet inverte a intenção inteira, e em silêncio. Era o
     * achado mais grave do levantamento da `RFC-005`, e o único cuja implicação é privacidade em
     * vez de disponibilidade.
     *
     * Sem `SEARXNG_URL`, esta fonte simplesmente não é consultada — mesma regra que
     * `WHISPER_API_URL` já segue desde 05/08/2026 e que o provider do Google segue neste mesmo
     * arquivo (sem chave, devolve vazio). Ausência de configuração não é declaração
     * (`SOBERANIA_DA_CONFIGURACAO.md` §1.1); é dado ausente (`NUNCA_ADIVINHAR.md`).
     *
     * Consequência assumida: para quem nunca configurou nada, o SearXNG deixa de devolver
     * resultados — antes devolvia, via `searx.be`. É a correção, não um efeito colateral.
     *
     * Lista vazia só vale como "nenhum resultado" se todos os motores responderam. O SearXNG agrega motores e, com um deles
     * bloqueado (CAPTCHA, limite de pedidos, tempo esgotado), responde HTTP 200 com `results: []` e o motor em
     * `unresponsive_engines`: a busca ficou incompleta, e isso se relata como falha da fonte (revisão de 23/12/2026).
     */
    private async searXNG(query: string, maxResults: number): Promise<SearchCandidate[]> {
        const configurado = (process.env.SEARXNG_URL || '').trim();
        if (!configurado) return [];

        const endpoint = this.searxngEndpoint(configurado);
        if (!endpoint) return [];

        const resp = await fetch(`${endpoint}?q=${encodeURIComponent(query)}&format=json`, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(8000)
        });
        exigirHttp200(resp);

        const data = await resp.json() as { results?: Array<{ title?: string; url?: string; content?: string; [key: string]: unknown }>; unresponsive_engines?: unknown };
        if (!data || typeof data !== 'object' || !Array.isArray(data.results)) {
            throw new Error('Resposta HTTP 200 inválida (campo results ausente)');
        }
        const results = data.results;
        const semResposta = Array.isArray(data.unresponsive_engines) ? data.unresponsive_engines : [];
        if (results.length === 0 && semResposta.length > 0) {
            const motores = semResposta.map(m => this.cleanText(Array.isArray(m) ? m.map(String).join(': ') : String(m))).join(', ');
            throw new Error(`busca incompleta: nenhum resultado e motores sem resposta (${motores})`);
        }
        return results.slice(0, maxResults).map((item: { title?: string; url?: string; content?: string; [key: string]: unknown }) => ({
            title: this.cleanText(item.title || ''),
            url: String(item.url || '').trim(),
            snippet: this.cleanText(item.content || ''),
            source: 'SearXNG',
            score: 1.0
        })).filter((item: SearchCandidate) => item.title && item.url);
    }

    private deduplicateCandidates(candidates: SearchCandidate[]): SearchCandidate[] {
        const seen = new Map<string, SearchCandidate>();

        for (const candidate of candidates) {
            const normalizedUrl = this.normalizeUrl(candidate.url);
            const key = normalizedUrl || candidate.title.toLowerCase();
            if (!key) continue;

            const existing = seen.get(key);
            if (!existing || candidate.score > existing.score || candidate.snippet.length > existing.snippet.length) {
                seen.set(key, { ...candidate, url: normalizedUrl || candidate.url });
            }
        }

        return Array.from(seen.values());
    }

    private rankCandidates(candidates: SearchCandidate[], query: string): SearchCandidate[] {
        const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
        // Queries de dados em tempo real — preço, cotação, agora, hoje
        const isRealTime = /price|preço|preco|cotaç|cotac|valor|hoje|today|agora|now|current|market cap/i.test(query);

        return [...candidates]
            .map(candidate => {
                const haystack = `${candidate.title} ${candidate.snippet}`.toLowerCase();
                const tokenHits = tokens.filter(token => haystack.includes(token)).length;

                let domainBoost = 0;
                if (/docs\.|developer\.|github\.com|\.gov|stackoverflow/.test(candidate.url)) {
                    domainBoost = 0.2;  // fontes técnicas/docs
                } else if (/wikipedia\.org/.test(candidate.url)) {
                    // Wikipedia é útil para conceitos mas péssima para dados em tempo real
                    domainBoost = isRealTime ? -0.5 : 0.1;
                } else if (/coingecko\.com|coinmarketcap\.com|binance\.com|coinbase\.com|cryptonews|cointelegraph|theblock|decrypt\.co/.test(candidate.url)) {
                    domainBoost = isRealTime ? 0.4 : 0.2;  // fontes de cripto preferidas para dados de mercado
                }

                return {
                    ...candidate,
                    score: candidate.score + tokenHits * 0.15 + domainBoost
                };
            })
            .sort((a, b) => b.score - a.score);
    }

    private async readTopPages(candidates: SearchCandidate[], maxSources: number): Promise<ReadablePage[]> {
        const selected = candidates.filter(candidate => /^https?:\/\//i.test(candidate.url)).slice(0, maxSources);
        const pages = await Promise.all(selected.map(candidate => this.readPage(candidate)));
        return pages.filter((page): page is ReadablePage => Boolean(page));
    }

    /**
     * Sprint 4 (campanha "Web Search Coverage & Evidence Quality", 26/08/2026): antes decidia
     * "estático é bom o bastante (>=200 chars) ou cai pro Jina (>=100 chars)" — contagem de
     * caracteres como proxy de qualidade, a mesma violação que a Sprint 3 encontrou no
     * `web_navigate.ts` (limiares diferentes, já divergentes: 300/nenhum). Agora delega para
     * `readPageContent()` (shared/pageContentReader.ts, autoridade única), que só decide
     * disponibilidade ESTRUTURAL (vazio ou não) — nunca qualidade. `minLineLength`/`maxLines`
     * preservam exatamente os valores que este arquivo já usava (40 chars, 18 linhas) — não foram
     * unificados com os de web_navigate.ts por não terem relação de superconjunto entre si.
     */
    private async readPage(candidate: SearchCandidate): Promise<ReadablePage | null> {
        // 700 caracteres da página, mais o espaço da declaração do corte. Antes eram lidos 3.500 e o resultado levava os primeiros
        // 700 sem dizer que a página continuava (auditoria dos cortes, 23/12/2026).
        const page = await readPageContent(candidate.url, { maxChars: 700 + ESPACO_DA_DECLARACAO, minLineLength: 40, maxLines: 18 });
        if (!page) return null;
        return {
            url: candidate.url,
            title: page.title || candidate.title,
            excerpt: page.content,
            source: candidate.source
        };
    }

    private formatOutput(query: string, topResults: SearchCandidate[], pages: ReadablePage[], notes: string[]): string {
        const lines: string[] = [];
        lines.push(`Consulta: ${query}`);
        // Achado real (16/08/2026, campanha de tool-routing/latência): sem isto, a síntese não
        // tinha como afirmar se um valor era "de agora" ou de dias atrás — o juiz de grounding
        // rejeitou repetidas vezes afirmações como "a cotação mais recente é da sessão de
        // sexta-feira" (NOT_EVALUABLE: nenhuma evidência determinava a data dos dados). Isto NÃO
        // é a data de publicação de cada página (frequentemente indisponível nos snippets) — é o
        // instante em que ESTA busca foi executada, sempre conhecido com certeza (Date.now()),
        // suficiente para o LLM afirmar "consultado agora" sem inventar a data de cada fonte.
        lines.push(`Consultado em: ${new Date().toISOString()}`);
        lines.push(`Resultados agregados: ${topResults.length}`);

        if (pages.length > 0) {
            lines.push('');
            lines.push('Sintese multi-fonte:');
            pages.forEach((page, index) => {
                lines.push(`${index + 1}. ${page.title} (${page.source})`);
                lines.push(`URL: ${page.url}`);
                lines.push(`Leitura: ${page.excerpt}`);
                lines.push('');
            });
        }

        lines.push('Principais resultados:');
        topResults.forEach((result, index) => {
            lines.push(`${index + 1}. ${result.title} [${result.source}]`);
            lines.push(`URL: ${result.url}`);
            if (result.snippet) lines.push(`Snippet: ${result.snippet}`);
            lines.push('');
        });

        if (notes.length > 0) {
            const uniqueNotes = [...new Set(notes)].slice(0, 3);
            lines.push(`Observacoes tecnicas: ${uniqueNotes.join(' | ')}`);
        }

        lines.push('Instrucao ao assistente: sintetize os pontos convergentes entre as fontes, destaque divergencias se houver e cite os links mais relevantes na resposta final.');
        return lines.join('\n').trim();
    }

    private normalizeUrl(url: string): string {
        try {
            const parsed = new URL(url);
            parsed.hash = '';
            if ((parsed.protocol === 'http:' && parsed.port === '80') || (parsed.protocol === 'https:' && parsed.port === '443')) {
                parsed.port = '';
            }
            if (parsed.pathname.endsWith('/')) {
                parsed.pathname = parsed.pathname.slice(0, -1);
            }
            return parsed.toString();
        } catch {
            return url.trim();
        }
    }

    private cleanText(input: string): string {
        return decodeHtmlEntities(input)
            .replace(/<[^>]*>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

}
