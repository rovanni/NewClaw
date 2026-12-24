/**
 * web_navigate - Navegação web em modo texto com fallback HTML.
 *
 * Objetivo: permitir exploração passo a passo de páginas, como um navegador
 * em terminal. Quando possível usa w3m/lynx/links/elinks; caso contrário,
 * faz leitura legível do HTML e expõe links relevantes para o agente seguir.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { ToolExecutor, ToolResult } from '../loop/agentLoopTypes';
import { truncateToChars } from '../shared/orcamentoDeTexto';
import { errorMessage } from '../shared/errors';
import { mascararSegredos } from '../shared/segredos';
import { decodeHtmlEntities } from '../shared/htmlEntities';
import { WebSearchTool } from './web_search';
import { cortarPagina, extractStaticContent, extractTitle as extractPageTitle, fetchViaJina as fetchPageViaJina } from '../shared/pageContentReader';

const execFileAsync = promisify(execFile);

type NavigateAction = 'search' | 'open' | 'follow_link';

interface BrowserCandidate {
    name: string;
    args: string[];
}

interface ExtractedLink {
    text: string;
    url: string;
}

interface BrowserDumpResult {
    mode: 'text-browser' | 'html-fallback';
    browser?: string;
    content: string;
    /** O texto sem os cortes de linhas e de caracteres. */
    inteiro: string;
}

/** O que o agente vê e o mesmo texto sem os cortes, para guardar (ADR-061). */
interface PaginaLida { visto: string; inteiro: string }

export class WebNavigateTool implements ToolExecutor {
    name = 'web_navigate';
    description = 'Navegacao web em modo texto para exploracao passo a passo. Use quando precisar abrir paginas, seguir links e inspecionar sites de forma mais controlada do que web_search.';
    // ARCH-015 (S26): texto co-localizado, agregado por GoalPlanner.buildRequiredArgsReference().
    requiredArgsHint = '- web_navigate: SEMPRE forneça action (search|open|follow_link). Para search: forneça query. Para open: forneça url (https://...). Para follow_link: forneça url + link_text.';
    parameters = {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['search', 'open', 'follow_link'], description: 'Acao: buscar, abrir URL ou seguir link a partir de uma pagina.' },
            query: { type: 'string', description: 'Consulta usada em action=search.' },
            url: { type: 'string', description: 'URL a abrir em action=open ou pagina base em action=follow_link.' },
            link_text: { type: 'string', description: 'Texto ou fragmento do link a seguir em action=follow_link.' },
            max_chars: { type: 'number', description: 'Limite aproximado de caracteres retornados (padrao: 4000).' }
        },
        required: ['action']
    };

    /** Descoberta de fontes do `web_search`, reaproveitada pela action=search. */
    private readonly buscador = new WebSearchTool();

    async execute(args: Record<string, any>): Promise<ToolResult> {
        const action = String(args.action || '').trim() as NavigateAction;
        const query = String(args.query || '').trim();
        const url = String(args.url || '').trim();
        const linkText = String(args.link_text || '').trim();
        const maxChars = this.clampNumber(args.max_chars, 4000, 1000, 12000);

        try {
            switch (action) {
                case 'search':
                    if (!query) return { success: false, output: '', error: 'query obrigatoria para action=search.' };
                    return { success: true, output: await this.search(query, maxChars) };
                case 'open':
                    if (!url) return { success: false, output: '', error: 'url obrigatoria para action=open.' };
                    return this.resultado(await this.openUrl(url, maxChars));
                case 'follow_link':
                    if (!url || !linkText) return { success: false, output: '', error: 'url e link_text obrigatorios para action=follow_link.' };
                    return this.resultado(await this.followLink(url, linkText, maxChars));
                default:
                    return { success: false, output: '', error: 'action invalida. Use search, open ou follow_link.' };
            }
        } catch (error) {
            return { success: false, output: '', error: errorMessage(error) || 'falha na navegacao web.' };
        }
    }

    private resultado({ visto, inteiro }: PaginaLida): ToolResult {
        return { success: true, output: visto, ...(inteiro === visto ? {} : { textoInteiro: { texto: inteiro } }) };
    }

    private clampNumber(value: unknown, fallback: number, min: number, max: number): number {
        const num = Number(value);
        if (!Number.isFinite(num)) return fallback;
        return Math.max(min, Math.min(max, Math.round(num)));
    }

    /**
     * Busca nas mesmas fontes do `web_search` (`WebSearchTool.descobrir`: Bing News, Wikipedia e,
     * quando configurados, Google e SearXNG), sem ler as páginas: o agente abre a que quiser com
     * action=open. Até 12/12/2026 esta busca consultava só o DuckDuckGo Lite, que respondia HTTP 202
     * (desafio anti-robô) em todas as buscas medidas na VPS; a ferramenta falhava sempre.
     *
     * Falha da fonte não é lista vazia (S516): sem nenhuma fonte respondendo, a busca falha com o
     * que cada fonte fez; com parte delas falhando, a falha vai junto com os resultados. Sem a query
     * na mensagem de erro: os padrões de retentativa do ProactiveRecovery (/timeout/, /429/,
     * /network/) leem esse texto, e uma palavra da busca não pode parecer erro transitório.
     */
    private async search(query: string, maxChars: number): Promise<string> {
        const busca = await this.buscador.descobrir(query, 6, 'web_navigate');
        const falhas = busca.falhas.map(f => `${f.fonte}: ${f.falha}`).join('; ');
        if (busca.responderam.length === 0) {
            throw new Error(`Busca indisponivel: nenhuma fonte respondeu (${falhas}); nenhuma lista de resultados foi obtida.`);
        }

        const lines: string[] = [];
        lines.push(`Busca na web: ${query}`);
        lines.push(`Fontes que responderam: ${busca.responderam.join(', ')}`);
        if (falhas) lines.push(`Fontes que falharam (sem lista de resultados): ${falhas}`);
        lines.push(`Resultados encontrados: ${busca.candidatos.length}`);
        lines.push('');

        if (busca.candidatos.length > 0) {
            lines.push('Resultados principais:');
            busca.candidatos.forEach((resultado, index) => {
                lines.push(`${index + 1}. ${resultado.title}`);
                lines.push(`URL: ${resultado.url}`);
                lines.push(`Fonte: ${resultado.source}`);
                if (resultado.snippet) lines.push(`Trecho: ${resultado.snippet}`);
            });
            lines.push('');
        }

        lines.push('Proxima acao sugerida ao assistente: use web_navigate com action=open para abrir uma URL especifica ou action=follow_link para seguir um link da pagina.');
        return this.limitOutput(lines.join('\n'), maxChars);
    }

    private async openUrl(url: string, maxChars: number): Promise<PaginaLida> {
        const validatedUrl = this.ensureHttpUrl(url);
        const html = await this.fetchHtml(validatedUrl);
        const title = extractPageTitle(html) || validatedUrl;
        const browserDump = await this.getTextView(validatedUrl, html, Math.floor(maxChars * 0.7));
        const todosOsLinks = this.extractLinks(html, validatedUrl);
        const montar = (conteudo: string, links: ExtractedLink[]): string => this.textoDaPagina(title, validatedUrl, browserDump, conteudo, links, todosOsLinks.length);
        return {
            visto: this.limitOutput(montar(browserDump.content, todosOsLinks.slice(0, 12)), maxChars),
            inteiro: montar(browserDump.inteiro, todosOsLinks),
        };
    }

    private textoDaPagina(title: string, validatedUrl: string, browserDump: BrowserDumpResult, conteudo: string, links: ExtractedLink[], totalDeLinks: number): string {
        const lines: string[] = [];
        lines.push(`Pagina aberta: ${title}`);
        lines.push(`URL: ${validatedUrl}`);
        lines.push(`Modo de navegacao: ${this.describeMode(browserDump)}`);
        lines.push('');
        lines.push('Conteudo em modo texto:');
        lines.push(conteudo || '[Sem conteudo textual legivel]');
        lines.push('');

        if (links.length > 0) {
            lines.push(`Links detectados na pagina${totalDeLinks > links.length ? ` (os primeiros ${links.length} de ${totalDeLinks})` : ''}:`);
            links.forEach((link, index) => {
                lines.push(`${index + 1}. ${link.text}`);
                lines.push(`URL: ${link.url}`);
            });
            lines.push('');
        }

        lines.push('Proxima acao sugerida ao assistente: use action=follow_link com url desta pagina e link_text de um dos links acima para continuar navegando.');
        return lines.join('\n');
    }

    private async followLink(pageUrl: string, linkText: string, maxChars: number): Promise<PaginaLida> {
        const validatedUrl = this.ensureHttpUrl(pageUrl);
        const html = await this.fetchHtml(validatedUrl);
        const links = this.extractLinks(html, validatedUrl);
        const selected = this.selectLink(links, linkText);

        if (!selected) {
            const available = links.slice(0, 8).map(link => `- ${link.text} -> ${link.url}`).join('\n');
            throw new Error(`Link nao encontrado para "${linkText}". Links disponiveis${links.length > 8 ? ` (os primeiros 8 de ${links.length})` : ''}:\n${available || '- nenhum link detectado'}`);
        }

        // O cabeçalho sai do limite da página: um segundo corte apagaria a declaração do primeiro e informaria um tamanho original menor.
        const cabecalho = `Link seguido: ${selected.text}\nURL de origem: ${validatedUrl}\n\n`;
        const opened = await this.openUrl(selected.url, Math.max(0, maxChars - cabecalho.length));
        return { visto: this.limitOutput(cabecalho + opened.visto, maxChars), inteiro: cabecalho + opened.inteiro };
    }

    /**
     * Sprint 4 (campanha "Web Search Coverage & Evidence Quality", 26/08/2026): antes decidia
     * "o navegador de texto/estático é bom o bastante (>=300 chars) ou cai pro Jina" — contagem de
     * caracteres como proxy de qualidade (mesma violação encontrada em web_search.ts, com um
     * limiar DIFERENTE — 200 lá, 300 aqui — nunca sincronizados). Agora só decide disponibilidade
     * ESTRUTURAL: cada método (navegador de texto → extração estática → Jina) só é tentado se o
     * anterior não produziu NADA; o primeiro que produzir algo não-vazio é usado, sem comparar
     * tamanho/qualidade entre eles. `extractStaticContent`/`fetchViaJina` vêm de
     * shared/pageContentReader.ts (autoridade única, compartilhada com web_search.ts).
     * `minLineLength=30`/`maxLines=40` preservam exatamente os valores que este arquivo já usava.
     */
    private async getTextView(url: string, html: string, maxChars: number): Promise<BrowserDumpResult> {
        const browserDump = await this.dumpUrlWithTextBrowser(url, maxChars);
        if (browserDump && browserDump.content.trim().length > 0) {
            return browserDump;
        }

        // Mascarado antes dos cortes (aqui e nos outros dois métodos): um segredo partido por eles não seria reconhecido depois.
        const daPagina = mascararSegredos(extractStaticContent(html, { maxChars: Infinity, minLineLength: 30, maxLines: Infinity }));
        if (daPagina.trim().length > 0) {
            return { mode: 'html-fallback', content: cortarPagina(daPagina, { maxChars, maxLines: 40 }), inteiro: daPagina };
        }

        const jinaRaw = await fetchPageViaJina(url);
        if (jinaRaw) {
            const inteiro = mascararSegredos(jinaRaw.replace(/^(Title|URL|Published Time):.*$/gm, '').trim());
            const content = truncateToChars(inteiro, maxChars);
            if (content.length > 0) {
                return { mode: 'html-fallback', content: `[jina-reader]\n${content}`, inteiro: `[jina-reader]\n${inteiro}` };
            }
        }

        return { mode: 'html-fallback', content: '', inteiro: '' };
    }

    private async dumpUrlWithTextBrowser(url: string, maxChars: number): Promise<BrowserDumpResult | null> {
        const browsers: BrowserCandidate[] = [
            { name: 'w3m', args: ['-dump', url] },
            { name: 'lynx', args: ['-dump', '-nolist', url] },
            { name: 'links', args: ['-dump', url] },
            { name: 'elinks', args: ['-dump', url] }
        ];

        for (const browser of browsers) {
            try {
                const { stdout, stderr } = await execFileAsync(browser.name, browser.args, { timeout: 15000, maxBuffer: 1024 * 1024 });
                const text = this.cleanTextOutput((stdout || '') + '\n' + (stderr || ''));
                if (text) {
                    const inteiro = mascararSegredos(`[browser:${browser.name}]\n${text}`);
                    return { mode: 'text-browser', browser: browser.name, content: this.limitOutput(inteiro, maxChars), inteiro };
                }
            } catch {
                continue;
            }
        }

        return null;
    }

    private async fetchHtml(url: string): Promise<string> {
        const resp = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            redirect: 'follow',
            signal: AbortSignal.timeout(15000)
        });

        if (!resp.ok) {
            throw new Error(`falha ao abrir URL (${resp.status})`);
        }

        const contentType = resp.headers.get('content-type') || '';
        if (!/text\/html|application\/xhtml\+xml/i.test(contentType)) {
            throw new Error(`conteudo nao HTML: ${contentType || 'desconhecido'}`);
        }

        return await resp.text();
    }

    private extractLinks(html: string, baseUrl: string): ExtractedLink[] {
        const seen = new Set<string>();
        const links = [...html.matchAll(/<a[^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gi)];

        return links
            .map(link => {
                const href = decodeHtmlEntities(link[1] || '').trim();
                const text = this.cleanInlineText(link[2] || '');
                if (!href || !text) return null;

                try {
                    const absolute = new URL(href, baseUrl).toString();
                    if (!/^https?:\/\//i.test(absolute)) return null;
                    if (seen.has(absolute)) return null;
                    seen.add(absolute);
                    return { text, url: absolute };
                } catch {
                    return null;
                }
            })
            .filter((item): item is ExtractedLink => Boolean(item));
    }

    private selectLink(links: ExtractedLink[], linkText: string): ExtractedLink | null {
        const wanted = linkText.toLowerCase().trim();
        if (!wanted) return null;

        const exact = links.find(link => link.text.toLowerCase() === wanted);
        if (exact) return exact;

        const contains = links.find(link =>
            link.text.toLowerCase().includes(wanted) || link.url.toLowerCase().includes(wanted)
        );
        return contains || null;
    }

    private ensureHttpUrl(url: string): string {
        const trimmed = url.trim();
        if (!trimmed) throw new Error('url vazia');
        if (/^https?:\/\//i.test(trimmed)) return trimmed;
        return `https://${trimmed}`;
    }

    private cleanTextOutput(text: string): string {
        return text
            .replace(/\r/g, '')
            .replace(/\t/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }

    private cleanInlineText(text: string): string {
        return decodeHtmlEntities(text)
            .replace(/<[^>]*>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }



    private limitOutput(text: string, maxChars: number): string {
        return truncateToChars(text, maxChars);
    }

    private describeMode(result: BrowserDumpResult): string {
        if (result.mode === 'text-browser') {
            return `terminal-browser (${result.browser})`;
        }
        return 'html-fallback';
    }
}
