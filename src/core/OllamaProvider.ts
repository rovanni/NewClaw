import { createLogger } from '../shared/AppLogger';
import { errorMessage } from '../shared/errors';
import { ILLMProvider, LLMMessage, LLMResponse, ToolDefinition, ChatOptions, StreamChunk, OpenAIChatResponse, RawApiChunk, RawToolCall, ToolCall, ModelInfo, NiveisDeRaciocinio, PedidoDeRaciocinio, AttemptTelemetry, mensagemSemModeloEscolhido, silencioDoModeloMs, corpoJsonDaChamada, historicoDeFerramentas } from './providerTypes';
import { guessCapabilities, mapOllamaCapabilities } from './modelCapabilityHeuristics';
import { taskQueue, TaskPriority } from './providerQueue';
import { assertNotSsrfTarget } from './ssrfGuard';
import { AcaoDoProtocolo, parseLLMResponse } from '../shared/protocolJson';
import { isChunkActive, prazoDoPrimeiroPedaco, TelemetriaAoVivo, VigiaDeSilencio } from './streamVigiado';

const log = createLogger('Providerfactory');

/** Durações do Ollama vêm em nanossegundos; `undefined` quando o servidor não informa (ADR-024: nunca inventar o número). */
function nsParaMs(ns: unknown): number | undefined {
    return typeof ns === 'number' && Number.isFinite(ns) && ns > 0 ? ns / 1e6 : undefined;
}

/**
 * Erro de uma resposta HTTP não-OK do Ollama. O corpo é a explicação do servidor (no 429 da nuvem, qual limite de uso foi
 * atingido) — antes era descartado e a usuária só via o número (produção, 18/10/2026). O status e a explicação vão também
 * como campos: quem decide o que fazer com eles (ProviderFactory) lê o número, não o texto. A mensagem do erro mantém o
 * prefixo "<prefixo>: <status>" de sempre. Quando o corpo é o JSON `{"error": "..."}` da API, a explicação é o texto do
 * campo `error` inteiro (cortar o corpo antes de ler o JSON o deixava inválido); senão, o corpo como veio.
 */
async function erroHttpDoOllama(prefixo: string, response: Response): Promise<Error & { httpStatus: number; explicacaoDoServidor?: string }> {
    let corpo = '';
    try { corpo = String(await response.text()); } catch { /* sem corpo legível */ }
    let explicacao = corpo;
    try {
        const json = JSON.parse(corpo) as { error?: unknown };
        if (typeof json?.error === 'string') explicacao = json.error;
    } catch { /* corpo não é JSON: vale como veio */ }
    explicacao = explicacao.replace(/\s+/g, ' ').trim().slice(0, 300);
    return Object.assign(new Error(`${prefixo}: ${response.status}${explicacao ? ` — ${explicacao}` : ''}`), {
        httpStatus: response.status,
        ...(explicacao ? { explicacaoDoServidor: explicacao } : {}),
    });
}

/**
 * ADR-052: uma contagem de tokens como o servidor a informou — `undefined` quando o campo não veio (nunca 0 no lugar de
 * "não informado": o Ollama pode omitir o campo, e omitido não é o mesmo que zero).
 */
function contagem(n: unknown): number | undefined {
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * O texto é só marcador de controle do modelo (`<|tool_response>`, `<|im_end|>`)? É resposta vazia: o modelo encerrou sem escrever nada, e
 * o servidor devolveu o marcador como texto. Teste real (27/12/2026): um token gerado, entregue ao usuário como resposta.
 * Um marcador é UM token; escrito como texto (alguém perguntou por ele) são vários, e aí é resposta. Com raciocínio a contagem é dos dois
 * juntos e não separa os casos: vale a forma.
 */
function soMarcadorDeControle(texto: string, tokensGerados: number | undefined, raciocinou: boolean): boolean {
    const limpo = texto.trim();
    if (!/^(?:<\|\w+\|?>\s*|<\w+\|>\s*)+$/.test(limpo)) return false;
    return raciocinou || !tokensGerados || tokensGerados <= (limpo.match(/>/g) ?? []).length + 1;   // +1: há servidor que conta o token de fim
}

// Ollama native returns args as object; OpenAI-compat mode returns JSON string.
function parseToolArgs(args: unknown): Record<string, unknown> {
    if (!args) return {};
    if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { return {}; }
    }
    // O Ollama recusa a chamada (HTTP 400) quando os argumentos que voltam no histórico não são um objeto.
    return args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {};
}

/** As ferramentas que esta mensagem pede em JSON no texto (`thought`/`action`), na ordem; vazio quando ela não pede nenhuma. */
function acoesNoTexto(content: string): AcaoDoProtocolo[] {
    const lido = parseLLMResponse(content);
    return lido?.action?.type === 'tool' ? lido.actions ?? [lido.action] : [];
}

/**
 * Resultado sem `tool_call_id` cuja ferramenta é conhecida: ganha a chamada, na mensagem do assistente que a pediu em JSON (com os
 * argumentos de lá) ou, na síntese, numa mensagem só com as chamadas (os argumentos já estão no texto de cada resultado).
 *
 * Sem isso o resultado iria como mensagem do usuário, e o modelo toma por pedido o que uma página lida diz.
 * Só no Ollama: OpenAI, Anthropic e Gemini têm regras próprias para a chamada no histórico (assinatura do raciocínio, lista de
 * ferramentas obrigatória) que não foram medidas aqui; neles o resultado segue como texto (`historicoDeFerramentas`).
 */
function comAChamadaDeCadaResultado(messages: LLMMessage[]): LLMMessage[] {
    const saida: LLMMessage[] = [];
    let pedinte: LLMMessage | undefined;
    let semResultado: ToolCall[] = [];
    messages.forEach((m, i) => {
        if (m.role === 'tool' && !m.tool_call_id && m.ferramenta) {
            if (!pedinte) saida.push(pedinte = { role: 'assistant', content: '' });
            if (!pedinte.toolCalls?.length) {
                // Todas as pedidas entram, não só as que têm resultado: a chamada substitui o JSON no texto (paraMensagensDoOllama).
                semResultado = acoesNoTexto(pedinte.content).map((a, n) => ({ id: `acao_${i}_${n}`, name: a.name ?? '', arguments: a.input ?? {} }));
                pedinte.toolCalls = [...semResultado];
            }
            let chamada = semResultado.find(c => c.name === m.ferramenta);
            if (chamada) semResultado = semResultado.filter(c => c !== chamada);
            else pedinte.toolCalls.push(chamada = { id: `resultado_${i}`, name: m.ferramenta, arguments: {} });
            saida.push({ ...m, tool_call_id: chamada.id });
            return;
        }
        if (m.role === 'user') pedinte = undefined;
        if (m.role === 'assistant') {
            const copia = { ...m };
            pedinte = m.toolCalls?.length ? undefined : copia;
            saida.push(copia);
            return;
        }
        saida.push(m);
    });
    return saida;
}

/**
 * O histórico no formato do `/api/chat` do Ollama (docs.ollama.com, "Tool calling"; `api/types.go`, `Message`): a mensagem do
 * assistente leva `tool_calls`, com os argumentos em objeto (na OpenAI são texto), e cada resultado leva `tool_name`. O
 * `tool_call_id` liga o resultado à chamada quando a mesma ferramenta foi chamada mais de uma vez (GLM e Qwen ordenam por ele).
 *
 * O JSON em que o modelo pediu a ferramenta sai do texto quando a chamada vai: o Ollama escreve o texto DEPOIS dos resultados no
 * gemma4 (`gemma4.go`, v0.40), e o modelo, vendo ali uma mensagem sua já encerrada, respondia vazio em 56 de 90 vezes (com a
 * chamada no lugar do JSON, 7 de 90; medido em 27/12/2026). Texto comum junto da chamada fica.
 *
 * Até 27/12/2026 iam só papel, texto e imagens: o modelo não via o que tinha pedido, e o gemma4 não via nem o resultado.
 */
export function paraMensagensDoOllama(messages: LLMMessage[]): Array<Record<string, unknown>> {
    const nomePorId = new Map<string, string>();
    return historicoDeFerramentas(comAChamadaDeCadaResultado(messages)).map(m => {
        for (const tc of m.toolCalls ?? []) nomePorId.set(tc.id, tc.name);
        return {
            role: m.role, content: m.toolCalls?.length && acoesNoTexto(m.content).length > 0 ? '' : m.content, images: m.images,
            ...(m.toolCalls?.length ? {
                tool_calls: m.toolCalls.map((tc, index) => ({ id: tc.id, function: { index, name: tc.name, arguments: parseToolArgs(tc.arguments) } })),
            } : {}),
            ...(m.role === 'tool' ? { tool_name: nomePorId.get(m.tool_call_id ?? ''), tool_call_id: m.tool_call_id } : {}),
        };
    });
}

/**
 * Extract text from any LLM streaming chunk format.
 * Supports: Ollama (content, thinking, reasoning), OpenAI (delta.content),
 * DeepSeek (reasoning_content), Anthropic (thinking blocks), Gemini (parts).
 */
export function extractChunkText(chunk: RawApiChunk): { text: string; type: 'content' | 'thinking' | 'reasoning' | 'delta' | 'unknown' } {
    // ADR-040: pedaço só de espaço/quebra de linha ("\n\n" entre parágrafos, o espaço entre palavras) é texto do modelo — antes o
    // teste com trim() o descartava. Só cede a vez quando o mesmo pedaço traz raciocínio (o espaço ali não é resposta).
    if (chunk.message) {
        const m = chunk.message;
        if (m.content && (m.content.trim() || !(m.thinking || m.reasoning))) return { text: m.content, type: 'content' };
        if (chunk.message.thinking) return { text: chunk.message.thinking, type: 'thinking' };
        if (chunk.message.reasoning) return { text: chunk.message.reasoning, type: 'reasoning' };
        if (chunk.message.tool_calls) return { text: '', type: 'content' };
    }
    if (chunk.choices?.[0]?.delta) {
        const delta = chunk.choices[0].delta;
        if (delta.content && (delta.content.trim() || !(delta.reasoning_content || delta.thinking))) return { text: delta.content, type: 'delta' };
        if (delta.reasoning_content) return { text: delta.reasoning_content, type: 'reasoning' };
        if (delta.thinking) return { text: delta.thinking, type: 'thinking' };
    }
    if (chunk.type === 'content_block_delta' && chunk.delta) {
        if (chunk.delta.type === 'thinking_delta' && chunk.delta.thinking) return { text: chunk.delta.thinking, type: 'thinking' };
        if (chunk.delta.type === 'text_delta' && chunk.delta.text) return { text: chunk.delta.text, type: 'content' };
    }
    if (chunk.candidates?.[0]?.content?.parts) {
        for (const part of chunk.candidates[0].content.parts) {
            if (part.text && (part.text.trim() || !part.thought)) return { text: part.text, type: 'content' };
            if (part.thought) return { text: part.thought, type: 'thinking' };
        }
    }
    return { text: '', type: 'unknown' };
}

// `isChunkActive` (a regra de atividade que reinicia os relógios) mora em streamVigiado.ts — fonte única para todos os provedores.

/**
 * Abort reasons emitted by the streaming pipeline.
 * Consumers use this to apply different recovery policies per cause.
 */
export const AbortReason = {
    TIMEOUT:          'timeout',
    USER_CANCEL:      'user_cancel',
    PROVIDER_ERROR:   'provider_error',
} as const;
export type AbortReason = typeof AbortReason[keyof typeof AbortReason];

/**
 * Issue 068: o código não escolhe modelo. Sem modelo padrão escolhido (painel ou OLLAMA_MODEL) e sem modelo do perfil,
 * a chamada não sai — um pedido sem modelo ao Ollama falharia com um erro técnico, e preencher um nome "plausível" seria
 * escolher pelo operador. A mesma frase volta ao usuário (ProviderFactory) e não é retentada (não é falha transitória).
 */
export const NO_MODEL_CONFIGURED_MESSAGE = mensagemSemModeloEscolhido('ollama', 'OLLAMA_MODEL');
// A janela de silêncio vive em providerTypes (módulo-folha): o motor de validação usa a mesma regra sem depender do provedor.
export { silencioDoModeloMs };

/** O /api/show responde em milissegundos; sem resposta neste tempo, segue-se sem a informação (nunca se espera por ela). */
const CONSULTA_DO_MODELO_MS = 5_000;

/** `thinking` do /api/show: `{ values: [false, "high", "max"], default: "high" }`. Qualquer outra forma = não informado (null). */
export function lerNiveisDeclarados(thinking: unknown): NiveisDeRaciocinio | null {
    const t = thinking as { values?: unknown; default?: unknown } | null | undefined;
    const texto = (v: unknown): string => (typeof v === 'boolean' || typeof v === 'string' ? String(v).trim() : '');
    const niveis = Array.isArray(t?.values) ? [...new Set(t.values.map(texto).filter(Boolean))] : [];
    if (!niveis.length) return null;
    const padrao = texto(t?.default);
    return { niveis, ...(padrao ? { padrao } : {}) };
}

/**
 * O campo `think` do corpo da chamada (ADR-014, ADR-062). Sem pedido, ou `livre`: nenhum campo, e o modelo usa o padrão dele.
 * `desligado` e `menor_nivel` mandam o mesmo `false`: o Ollama desliga quem pode e usa o menor nível de quem não pode.
 */
export function campoThink(pedido: PedidoDeRaciocinio | undefined): { think?: boolean | string } {
    if (!pedido || pedido === 'livre') return {};
    if (pedido === 'desligado' || pedido === 'menor_nivel') return { think: false };
    const nivel = pedido.slice('nivel:'.length);
    return { think: nivel === 'true' ? true : nivel === 'false' ? false : nivel };
}

export class OllamaProvider implements ILLMProvider {
    name = 'ollama';
    /** ADR-027: o streaming para só por silêncio (CONNECTION_TIMEOUT / ACTIVITY_TIMEOUT em streamChat). */
    readonly vigiaSilencio = true;
    private baseUrl: string;
    private model: string;
    private apiKey: string;
    private readonly numCtx: number;

    constructor(baseUrl: string = 'http://localhost:11434', model: string = '', apiKey: string = '') {
        this.baseUrl = baseUrl;
        this.model = model;
        this.apiKey = apiKey;
        this.numCtx = parseInt(process.env.OLLAMA_NUM_CTX || '32768', 10);
    }

    getBaseUrl(): string { return this.baseUrl; }
    getModel(): string { return this.model; }
    setModel(model: string): void { this.model = model; }
    setBaseUrl(url: string): void { this.baseUrl = url; }

    /** ADR-062: o que cada servidor respondeu sobre os níveis de cada modelo. Estático: há uma instância por chamada. */
    private static readonly niveisCache = new Map<string, { em: number; valor: NiveisDeRaciocinio | null | undefined }>();

    /**
     * Os níveis de raciocínio que o servidor declara para o modelo (`thinking` do /api/show). `null` = ele respondeu sem informar;
     * undefined = não respondeu. Quem deixou a consulta esgotar o tempo só é perguntado de novo depois de 30 s: sem isso, cada chamada
     * esperaria o tempo inteiro. Conexão recusada responde na hora e não fica guardada.
     */
    async niveisDeclarados(modelo: string = this.model): Promise<NiveisDeRaciocinio | null | undefined> {
        const guardado = OllamaProvider.niveisCache.get(`${this.baseUrl}|${modelo}`);
        if (guardado && Date.now() - guardado.em < (guardado.valor === undefined ? 30_000 : 5 * 60_000)) return guardado.valor;
        return (await this.consultarModelo(modelo)).niveis;
    }

    private janelasCache?: { em: number; porModelo: Map<string, ModelInfo> };

    /**
     * Quantos tokens de contexto o modelo REALMENTE recebe numa chamada deste provedor — medido no /api/tags, nunca suposto.
     * Modelo de nuvem (`remote_host`): a janela informada; o servidor ignora o num_ctx (medido em 15/10/2026: com num_ctx=32768,
     * glm-5.3-flash:cloud e glm-5.3:cloud processaram 108.294 tokens e acharam o código do início). Modelo local: o menor entre a
     * janela e o num_ctx que enviamos (o Ollama local corta no num_ctx). Sem a informação: undefined (quem chama decide o padrão).
     */
    async janelaEfetiva(modelo: string = this.model): Promise<{ tokens: number; origem: string } | undefined> {
        try {
            if (!this.janelasCache || Date.now() - this.janelasCache.em > 5 * 60_000) {
                const modelos = await this.discoverModels();
                this.janelasCache = { em: Date.now(), porModelo: new Map(modelos.map(m => [m.id, m])) };
            }
            const m = this.janelasCache.porModelo.get(modelo) ?? this.janelasCache.porModelo.get(`${modelo}:latest`);
            if (!m?.contextWindow) return undefined;
            if (m.remoteHost) return { tokens: m.contextWindow, origem: `janela do modelo de nuvem (${m.contextWindow} tokens, /api/tags)` };
            const tokens = Math.min(m.contextWindow, this.numCtx);
            return { tokens, origem: `modelo local: menor entre a janela (${m.contextWindow}) e o num_ctx enviado (${this.numCtx})` };
        } catch {
            return undefined;
        }
    }

    /**
     * Lista os modelos instalados no servidor Ollama (local ou cloud) via /api/tags.
     * Único ponto de leitura desse endpoint — antes duplicado inline em routes/providers.ts.
     * `conferirArquivos`: pergunta ao /api/show de cada modelo se ele abre (só os LOCAIS têm arquivo aqui) e que níveis de
     * raciocínio aceita (ADR-062, todos). Só o catálogo que a pessoa vê pede isso (ModelRegistryService); quem só lê a janela de
     * contexto no meio do turno (janelaEfetiva) não espera.
     */
    async discoverModels(opcoes: { conferirArquivos?: boolean } = {}): Promise<ModelInfo[]> {
        assertNotSsrfTarget(this.baseUrl);
        const headers: Record<string, string> = {};
        if (this.apiKey) headers['Authorization'] = `Bearer ${this.apiKey}`;
        const resp = await fetch(`${this.baseUrl}/api/tags`, { headers });
        if (!resp.ok) throw new Error(`Ollama /api/tags error: ${resp.status}`);
        const data = await resp.json() as {
            models?: Array<{
                name: string;
                capabilities?: string[];
                remote_host?: string;
                details?: { family?: string; context_length?: number };
            }>
        };
        const modelos = data.models || [];
        // /api/tags lista o que está REGISTRADO, não o que roda: com os arquivos do modelo apagados do disco ele continua na lista
        // e ainda anuncia "completion" (medido em 08/12/2026: nomic-embed-text:v1.5, um modelo de busca, aparecia como Chat e
        // "Disponível" no painel, com /api/show respondendo "O sistema não pode encontrar o arquivo especificado"). Quem confirma
        // que um modelo LOCAL roda é o /api/show, que lê os arquivos. Modelo de nuvem (remote_host) não tem arquivo aqui.
        const fichas = opcoes.conferirArquivos ? await Promise.all(modelos.map(m => this.consultarModelo(m.name))) : [];
        const falhas = modelos.map((m, i) => (m.remote_host ? undefined : fichas[i]?.motivoDeNaoRodar));
        return modelos.map((m, i) => ({
            id: m.name,
            provider: 'ollama',
            label: m.name,
            family: m.details?.family,
            contextWindow: m.details?.context_length,
            remoteHost: m.remote_host,
            // Ollama devolve capabilities reais em /api/tags — só cai pra heurística por nome
            // inteira (guessCapabilities) se, por algum motivo, o campo vier ausente (versão
            // antiga do servidor). Quando o campo vem preenchido, mapOllamaCapabilities ainda
            // recebe o nome pra complementar 'code' — ver comentário em modelCapabilityHeuristics.ts.
            capabilities: m.capabilities?.length ? mapOllamaCapabilities(m.capabilities, m.name) : guessCapabilities(m.name),
            ...(fichas[i]?.niveis ? { raciocinio: fichas[i].niveis } : {}),
            ...(falhas[i] ? { status: 'unavailable' as const, unavailableReason: falhas[i] } : { status: 'available' as const }),
        }));
    }

    /**
     * O que o /api/show diz de um modelo. `motivoDeNaoRodar`: a resposta do Ollama quando NÃO consegue abrir um modelo local (erro
     * HTTP), nas palavras dele. `niveis`: ver `niveisDeclarados`. Sem resposta do servidor (rede, servidor caindo no meio) não há
     * evidência de nada: os dois vêm undefined e o modelo segue como listado.
     */
    private async consultarModelo(nome: string): Promise<{ motivoDeNaoRodar?: string; niveis?: NiveisDeRaciocinio | null }> {
        assertNotSsrfTarget(this.baseUrl);
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (this.apiKey) headers['Authorization'] = `Bearer ${this.apiKey}`;
        let resp: Response;
        let corpo: string;
        try {
            resp = await fetch(`${this.baseUrl}/api/show`, { method: 'POST', headers, body: JSON.stringify({ model: nome }), signal: AbortSignal.timeout(CONSULTA_DO_MODELO_MS) });
            corpo = await resp.text();
        } catch (err) {
            if ((err as Error)?.name === 'TimeoutError') OllamaProvider.niveisCache.set(`${this.baseUrl}|${nome}`, { em: Date.now(), valor: undefined });
            return {};
        }
        let ficha: { error?: unknown; thinking?: unknown } | null | undefined;
        try { ficha = JSON.parse(corpo) as typeof ficha; } catch { ficha = undefined; }
        if (!resp.ok) return { motivoDeNaoRodar: String(ficha ? ficha.error ?? '' : corpo).trim() || `/api/show respondeu HTTP ${resp.status}` };
        if (!ficha) return {};
        const niveis = lerNiveisDeclarados(ficha.thinking);
        OllamaProvider.niveisCache.set(`${this.baseUrl}|${nome}`, { em: Date.now(), valor: niveis });
        return { niveis };
    }

    async chat(messages: LLMMessage[], tools?: ToolDefinition[], options?: ChatOptions): Promise<LLMResponse> {
        const priority = this.model.includes(':cloud') ? TaskPriority.INTERACTIVE : TaskPriority.BACKGROUND;
        const queueEntryTime = Date.now();
        return await taskQueue.add(
            () => {
                const queueWaitMs = Date.now() - queueEntryTime;
                // ADR-027: o streaming não tem prazo de duração (só silêncio) — a espera na fila não desconta nada.
                if (queueWaitMs > 500) log.info(`[STREAM] Queue wait: ${queueWaitMs}ms`);
                return this._consumeStream(messages, tools, undefined, options?.signal, options?.reasoningIntensive, options?.telemetry, options?.raciocinio, options?.saidaJson, options?.limiteDeSaidaTokens);
            },
            { priority }
        );
    }

    /** Classification call — high priority to avoid blocking the cognitive loop */
    async classify(messages: LLMMessage[], timeoutMs: number = 120000): Promise<LLMResponse> {
        return await taskQueue.add(
            () => this._consumeStream(messages, undefined, timeoutMs),
            { priority: TaskPriority.CLASSIFICATION }
        );
    }

    /**
     * Streaming generator — yields content/thinking/tool_call tokens as they arrive from Ollama SSE.
     *
     * Só para por TRAVAMENTO (ADR-027) — nunca por duração, com o modelo gerando:
     *   - CONNECTION_TIMEOUT (150–300 s, pelo tamanho do prompt): nenhum pedaço desde o início (leitura do prompt);
     *   - ACTIVITY_TIMEOUT (`silencioDoModeloMs`, padrão 90 s): nenhum pedaço desde o último.
     * O prazo de quem chama (`customTimeoutMs`) não corta mais: o `ProviderFactory` sabe que este provedor vigia o silêncio
     * (`vigiaSilencio`). Quem limita uma geração longa é a janela de contexto (`num_ctx`), o "Parar" e o `/cancelar`.
     * `limiteDeSaida` → `num_predict` só chega da sonda de velocidade (ADR-027, revisão 2: chamada que trabalha não tem teto).
     *
     * Handles partial buffers (lines broken between chunks).
     */
    async *streamChat(messages: LLMMessage[], tools?: ToolDefinition[], customTimeoutMs?: number, externalSignal?: AbortSignal, reasoningIntensive?: boolean, raciocinio?: PedidoDeRaciocinio, saidaJson?: boolean, limiteDeSaida?: number): AsyncGenerator<StreamChunk> {
        if (!this.model) throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
        const streamId = `str-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (this.apiKey) headers['Authorization'] = `Bearer ${this.apiKey}`;

        const numCtx = this.numCtx;
        const controller = new AbortController();

        // CONNECTION_TIMEOUT scales with prompt size: Ollama must process all input tokens (prefill) before yielding the first
        // chunk. A regra (150–300 s pelo tamanho; maior quando a leitura MEDIDA do modelo pede) mora em streamVigiado.ts.
        const primeiro = prazoDoPrimeiroPedaco(messages, this.model);
        const approxInputTokens = primeiro.tokensDeEntrada;
        const CONNECTION_TIMEOUT = primeiro.ms;

        // Issue 064 (06/10/2026): REMOVIDO o "orçamento de raciocínio" (abortar quando o modelo passava de 8.000 chars
        // / 60 s — ou 32.000 / 240 s com reasoningIntensive — só raciocinando, sem conteúdo). Ele respondia "o modelo
        // travou?" por contagem de caracteres (heurística para pergunta não estrutural), e a camada seguinte desfazia a
        // decisão: em 85/85 abortos de produção o ProviderFactory refez a chamada sem streaming, com o MESMO modelo e
        // SEM orçamento, recomeçando do zero; em 58/85 ela terminou com sucesso — o modelo não estava travado, só
        // raciocina mais (glm-5.3: juiz com mediana de 15k chars). O aborto nunca economizou tempo, só descartou
        // trabalho (~188 min desde 24/09). O risco real do S72 — raciocínio truncado entregue como resposta — é coberto em
        // _consumeStream: raciocínio só vira resposta quando a geração terminou normalmente.

        // ADR-027 (23/10/2026): saiu o MAX_TIMEOUT (`customTimeoutMs || 300 s`, com piso de raciocínio). Ele cortava o modelo
        // GERANDO — VPS, 23/10: aos 32,6 s com 866 pedaços de raciocínio chegando; 58 cortes no Windows e 42 na VPS. O que
        // detecta travamento é o silêncio, abaixo; ele já agia sozinho (77 vezes na VPS).
        const ACTIVITY_TIMEOUT = silencioDoModeloMs();

        // Validate signal BEFORE creating timers to avoid leaking them on early abort
        if (externalSignal?.aborted) {
            throw new Error('Aborted by external signal before fetch');
        }

        const startTime = Date.now();
        let stats = { content: 0, thinking: 0, reasoning: 0, delta: 0, unknown: 0, total: 0 };

        // Os dois relógios (streamVigiado.ts, fonte única): o do primeiro pedaço arma aqui; o do silêncio só depois do primeiro
        // pedaço — CONNECTION_TIMEOUT cobre a leitura do prompt, em que o modelo legitimamente não manda nada.
        const vigia = new VigiaDeSilencio({ controller, primeiroPedacoMs: CONNECTION_TIMEOUT, silencioMs: ACTIVITY_TIMEOUT, id: streamId, log });
        vigia.iniciar();

        if (externalSignal) {
            externalSignal.addEventListener('abort', () => controller.abort(), { once: true });
        }

        const requestBody: Record<string, unknown> = {
            model: this.model,
            messages: paraMensagensDoOllama(messages),
            stream: true,
            ...campoThink(raciocinio),
            ...(saidaJson ? { format: 'json' } : {}),   // saída estruturada (ver ChatFallbackOptions.saidaJson)
            // ADR-024: limite de tokens de saída, quando quem chama declara (o modelo para sozinho, sem relógio).
            options: { num_ctx: numCtx, ...(limiteDeSaida && limiteDeSaida > 0 ? { num_predict: Math.round(limiteDeSaida) } : {}) },
            tools: tools ? tools.map(t => ({
                type: 'function',
                function: { name: t.name, description: t.description, parameters: t.parameters }
            })) : undefined
        };

        log.info(`[${streamId}] [STREAM] START model=${this.model} inputTokens≈${approxInputTokens} connectionTimeout=${CONNECTION_TIMEOUT}ms activityTimeout=${ACTIVITY_TIMEOUT}ms (sem teto de duração — ADR-027)`);

        let response: Response;
        try {
            assertNotSsrfTarget(this.baseUrl);
            response = await fetch(`${this.baseUrl}/api/chat`, {
                method: 'POST',
                headers,
                signal: controller.signal,
                body: corpoJsonDaChamada(requestBody)
            });
        } catch (fetchErr) {
            vigia.encerrar();
            log.error(`[${streamId}] [STREAM] FETCH FAILED: ${errorMessage(fetchErr)}`);
            throw fetchErr;
        }

        if (!response.ok) {
            vigia.encerrar();
            // O corpo é a explicação do servidor (no 429 da nuvem, qual limite de uso foi atingido) — antes era descartado e a
            // usuária só via o número (produção, 18/10/2026). O prefixo "Ollama API error: <status>" continua igual.
            const erro = await erroHttpDoOllama('Ollama API error', response);
            log.error(`[${streamId}] [STREAM] HTTP ${response.status}${erro.explicacaoDoServidor ? ` — ${erro.explicacaoDoServidor}` : ''}`);
            throw erro;
        }

        const body = response.body;
        if (!body) {
            vigia.encerrar();
            throw new Error('No response body from Ollama');
        }

        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    log.info(`[${streamId}] [STREAM] reader.read() done=true (stream ended by server). stats=${JSON.stringify(stats)} elapsed=${Date.now() - startTime}ms`);
                    break;
                }

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';

                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;

                    let chunk: RawApiChunk;
                    try {
                        chunk = JSON.parse(trimmed);
                    } catch {
                        log.warn(`[${streamId}] [STREAM] Malformed JSON (${trimmed.length} chars): ${trimmed.slice(0, 80)}...`);
                        continue;
                    }

                    const { text, type } = extractChunkText(chunk);
                    stats.total++;
                    if (type === 'content') stats.content++;
                    else if (type !== 'unknown') stats[type as keyof typeof stats]++;
                    else stats.unknown++;

                    if (isChunkActive(chunk) || text) {
                        if (vigia.pedaco()) {
                            log.info(`[${streamId}] [STREAM] First chunk received after ${Date.now() - startTime}ms type=${type}`);
                        }
                    }

                    if (text) {
                        const yieldType = (type === 'thinking' || type === 'reasoning') ? 'thinking' : 'content';
                        yield { type: yieldType, value: text } as StreamChunk;
                    }

                    if (chunk.message?.tool_calls) {
                        for (const tc of chunk.message.tool_calls) {
                            log.info(`[${streamId}] [STREAM] Tool call: ${tc.function?.name || 'unknown'}`);
                            yield { type: 'tool_call', value: tc } as StreamChunk;
                        }
                    }

                    if (chunk.done) {
                        const doneReason = chunk.done_reason || '(not provided)';
                        log.info(`[${streamId}] [STREAM] DONE done_reason="${doneReason}" prompt_eval=${chunk.prompt_eval_count || 0} prompt_eval_cached=${chunk.prompt_eval_cached_count ?? '?'} eval=${chunk.eval_count || 0} stats=${JSON.stringify(stats)} elapsed=${Date.now() - startTime}ms`);
                        yield {
                            type: 'done',
                            value: { prompt_tokens: chunk.prompt_eval_count || 0, completion_tokens: chunk.eval_count || 0, done_reason: chunk.done_reason as string | undefined, prompt_ms: nsParaMs(chunk.prompt_eval_duration), eval_ms: nsParaMs(chunk.eval_duration), cached_prompt_tokens: contagem(chunk.prompt_eval_cached_count), entrada_enviada: contagem(chunk.prompt_eval_count) }
                        } as StreamChunk;
                        return;
                    }
                }
            }

            // Flush remaining buffer
            if (buffer.trim()) {
                log.info(`[${streamId}] [STREAM] Flushing remaining buffer (${buffer.trim().length} chars)`);
                try {
                    const chunk = JSON.parse(buffer.trim());
                    const { text, type } = extractChunkText(chunk);
                    stats.total++;
                    if (text) {
                        const yieldType = (type === 'thinking' || type === 'reasoning') ? 'thinking' : 'content';
                        yield { type: yieldType, value: text } as StreamChunk;
                    }
                    if (chunk.done) {
                        const doneReason = chunk.done_reason || '(not provided)';
                        log.info(`[${streamId}] [STREAM] DONE in buffer flush. done_reason="${doneReason}" prompt_eval=${chunk.prompt_eval_count || 0} prompt_eval_cached=${chunk.prompt_eval_cached_count ?? '?'} eval=${chunk.eval_count || 0} stats=${JSON.stringify(stats)}`);
                        yield { type: 'done', value: { prompt_tokens: chunk.prompt_eval_count || 0, completion_tokens: chunk.eval_count || 0, done_reason: chunk.done_reason as string | undefined, prompt_ms: nsParaMs(chunk.prompt_eval_duration), eval_ms: nsParaMs(chunk.eval_duration), cached_prompt_tokens: contagem(chunk.prompt_eval_cached_count), entrada_enviada: contagem(chunk.prompt_eval_count) } } as StreamChunk;
                    }
                } catch {
                    log.warn(`[${streamId}] [STREAM] Failed to parse remaining buffer: ${buffer.trim().slice(0, 80)}...`);
                }
            }

            log.warn(`[${streamId}] [STREAM] Stream ended WITHOUT explicit 'done' chunk. stats=${JSON.stringify(stats)}, elapsed=${Date.now() - startTime}ms`);
        } catch (streamErr) {
            const isAbort = streamErr instanceof Error && (streamErr.name === 'AbortError' || streamErr.message.includes('aborted'));
            if (isAbort) {
                log.warn(`[${streamId}] [STREAM] ABORTED: ${errorMessage(streamErr)}. stats=${JSON.stringify(stats)}`);
            } else {
                log.error(`[${streamId}] [STREAM] ERROR: ${errorMessage(streamErr)}. stats=${JSON.stringify(stats)}`);
            }
            throw streamErr;
        } finally {
            vigia.encerrar();
            reader.releaseLock();
            log.info(`[${streamId}] [STREAM] END (reader released, all timers cleared)`);
        }
    }

    /**
     * Consume the streaming generator and collect full response.
     * On stream failure, throws — caller handles retries and fallback.
     */
    private async _consumeStream(messages: LLMMessage[], tools?: ToolDefinition[], customTimeoutMs?: number, externalSignal?: AbortSignal, reasoningIntensive?: boolean, telemetry?: AttemptTelemetry, raciocinio?: PedidoDeRaciocinio, saidaJson?: boolean, limiteDeSaida?: number): Promise<LLMResponse> {
        let content = '';
        let thinking = '';
        const toolCalls: RawToolCall[] = [];
        let usage: OpenAIChatResponse['usage'] | undefined = undefined;
        let temposDoServidor: { prompt_ms?: number; eval_ms?: number } = {};
        // ADR-052: o que o servidor informou do prompt (inteiro e lido do cache); ausente = não informado.
        let entradaDoServidor: { enviada?: number; emCache?: number } = {};
        // Issue 060: fim normal = chunk 'done' recebido e não cortado por limite de tokens.
        let doneReason: string | undefined;
        let sawDone = false;
        let streamFailed = false;
        let chunkCount = 0;
        const startTime = Date.now();
        const consumeId = `sc-${Date.now().toString(36)}`;

        log.info(`[${consumeId}] [STREAM-CONSUME] START timeout=${customTimeoutMs || 'default'}ms`);

        // Gravador de voo (ADR-013): observa o que o modelo FEZ — inclusive o raciocínio que, num abort, é descartado
        // como resposta. Só preenche o objeto do chamador; nenhuma decisão abaixo depende dele.
        const tele = telemetry;
        // Ao vivo (pedaços, último pedaço, linha do tempo): a mesma telemetria de todos os provedores (streamVigiado.ts).
        const aoVivo = new TelemetriaAoVivo(tele);
        const registrarTelemetria = (): void => {
            if (!tele) return;
            Object.assign(tele, {
                chunks: chunkCount, thinkingChars: thinking.length, contentChars: content.length, toolCalls: toolCalls.length,
                doneReason, promptTokens: usage?.prompt_tokens, evalTokens: usage?.completion_tokens, promptEvalMs: temposDoServidor.prompt_ms, evalMs: temposDoServidor.eval_ms,
                entradaEnviadaTokens: entradaDoServidor.enviada, entradaEmCacheTokens: entradaDoServidor.emCache,
                thinkingText: thinking, contentText: content,
            });
        };

        try {
            for await (const chunk of this.streamChat(messages, tools, customTimeoutMs, externalSignal, reasoningIntensive, raciocinio, saidaJson, limiteDeSaida)) {
                chunkCount++;
                aoVivo.pedaco(chunk.type, thinking.length, content.length);
                switch (chunk.type) {
                    case 'content': content += chunk.value; break;
                    case 'thinking': thinking += chunk.value; break;
                    case 'tool_call': toolCalls.push(chunk.value); break;
                    case 'done': usage = chunk.value; sawDone = true; doneReason = chunk.value.done_reason; temposDoServidor = { prompt_ms: chunk.value.prompt_ms, eval_ms: chunk.value.eval_ms }; entradaDoServidor = { enviada: chunk.value.entrada_enviada, emCache: chunk.value.cached_prompt_tokens }; break;
                }
            }
        } catch (streamErr) {
            streamFailed = true;
            registrarTelemetria();
            const elapsed = Date.now() - startTime;
            // Stream abortado (prazo, erro de provedor): raciocínio acumulado é TRUNCADO por definição e nunca vira
            // resposta (lição do S72: 8000 chars de CoT incompleto entregues no Telegram). Conteúdo real já recebido
            // segue, marcado interrupted=true (issue 060). Issue 064: antes, a issue 042 ainda promovia o raciocínio de
            // chamadas sem reasoningIntensive — o mesmo vazamento, por outro caminho; agora a regra é uma só.
            if (!content) {
                // O raciocínio interrompido nunca vira resposta — mas o FINAL dele vai para o log: é a única pista de por que o
                // modelo não concluiu (juízes que pensaram 32–48 mil caracteres sem resposta, 16/10/2026, sem nada para analisar).
                if (thinking) log.warn(`[${consumeId}] [STREAM-CONSUME] Aborted with ${thinking.length} chars of thinking, no content — discarding (interrupted reasoning is never an answer); fim do raciocínio: "${thinking.slice(-600).replace(/\s+/g, ' ').trim()}"`);
                log.error(`[${consumeId}] [STREAM-CONSUME] FAILED after ${chunkCount} chunks, ${elapsed}ms: ${errorMessage(streamErr)}`);
                throw streamErr;
            }
            log.warn(`[${consumeId}] [STREAM-CONSUME] Aborted after ${content.length} chars of content, ${chunkCount} chunks, ${elapsed}ms — returning it marked interrupted`);
        }

        const elapsed = Date.now() - startTime;
        const interrupted = streamFailed || !sawDone || doneReason === 'length';
        registrarTelemetria();
        if (soMarcadorDeControle(content, usage?.completion_tokens, !!thinking)) {
            log.warn(`[${consumeId}] [STREAM-CONSUME] só marcador de controle no lugar da resposta (${content.trim()}) — tratada como vazia`);
            content = '';
            thinking = '';   // o modelo já tinha saído do raciocínio: ele não é a resposta que faltou
        }

        // Some models (e.g. deepseek-v4-flash:cloud via Ollama) return their full response
        // in message.thinking instead of message.content. When content is empty but thinking
        // is available, use thinking as the actual response content — EXCEPT when there are
        // also tool calls: in that case the thinking is internal reasoning accompanying the
        // action and must never be stored as a deliverable response (it would leak as the
        // final answer if the turn is aborted after the tool call fails).
        // Issue 064: e SÓ quando a geração terminou normalmente — stream sem 'done' ou cortado por limite traz
        // raciocínio incompleto (S72), que não é resposta.
        if (!content && thinking && toolCalls.length === 0 && interrupted) {
            log.warn(`[${consumeId}] [STREAM-CONSUME] ${thinking.length} chars of thinking from an interrupted generation (done=${sawDone}, done_reason=${doneReason ?? 'n/a'}) — discarding, not an answer`);
            thinking = '';
        } else if (!content && thinking && toolCalls.length === 0) {
            log.info(`[${consumeId}] [STREAM-CONSUME] No content but ${thinking.length} chars of thinking — using as content (model returned response in thinking field)`);
            content = thinking;
            thinking = '';
        } else if (!content && thinking && toolCalls.length > 0) {
            log.debug(`[${consumeId}] [STREAM-CONSUME] Discarded ${thinking.length} chars of thinking alongside tool calls — internal reasoning, not deliverable`);
        } else if (thinking) {
            log.debug(`[${consumeId}] [STREAM-CONSUME] Discarded ${thinking.length} chars of internal thinking from response`);
        }

        if (!content && toolCalls.length === 0) {
            log.warn(`[${consumeId}] [STREAM-CONSUME] EMPTY after ${chunkCount} chunks, ${elapsed}ms`);
            // S452: vazia porque o limite de saída acabou (no raciocínio) é diferente de falha passageira — quem chama distingue.
            throw Object.assign(new Error('Empty response from stream'), { cortadoPeloLimite: doneReason === 'length' });
        }

        log.info(`[${consumeId}] [STREAM-CONSUME] COMPLETE chunks=${chunkCount} content=${content.length}chars thinking=${thinking.length}chars toolCalls=${toolCalls.length} duration=${elapsed}ms`);

        return {
            content,
            thinking: thinking || undefined,
            toolCalls: toolCalls.length > 0 ? toolCalls.map((tc: RawToolCall, i: number) => ({
                id: tc.id || `call_${Date.now()}_${i}`,
                name: tc.function?.name || '',
                arguments: parseToolArgs(tc.function?.arguments)
            })) : undefined,
            usage: usage ? { prompt_tokens: usage.prompt_tokens ?? 0, completion_tokens: usage.completion_tokens ?? 0 } : undefined,
            // Conteúdo recuperado de stream abortado, stream sem 'done', ou corte por limite de tokens.
            interrupted,
        };
    }

    /**
     * Fallback: non-streaming request when streaming fails.
     * Only safe to call as last resort from chatWithFallback.
     */
    public async fallbackNonStreaming(messages: LLMMessage[], tools?: ToolDefinition[], customTimeoutMs?: number, externalSignal?: AbortSignal, raciocinio?: PedidoDeRaciocinio, saidaJson?: boolean, limiteDeSaida?: number, tele?: AttemptTelemetry): Promise<LLMResponse> {
        if (!this.model) throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
        const numCtx = this.numCtx;
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (this.apiKey) headers['Authorization'] = `Bearer ${this.apiKey}`;

        const controller = new AbortController();
        if (externalSignal?.aborted) throw new Error('Aborted by external signal');
        externalSignal?.addEventListener('abort', () => controller.abort(), { once: true });

        const timeoutMs = (customTimeoutMs || 240000);
        const timeout = setTimeout(() => controller.abort(), timeoutMs);

        try {
            assertNotSsrfTarget(this.baseUrl);
            const response = await fetch(`${this.baseUrl}/api/chat`, {
                method: 'POST',
                headers,
                signal: controller.signal,
                body: corpoJsonDaChamada({
                    model: this.model,
                    messages: paraMensagensDoOllama(messages),
                    stream: false,
                    ...campoThink(raciocinio),
                    ...(saidaJson ? { format: 'json' } : {}),
                    options: { num_ctx: numCtx, ...(limiteDeSaida && limiteDeSaida > 0 ? { num_predict: Math.round(limiteDeSaida) } : {}) },
                    tools: tools ? tools.map(t => ({
                        type: 'function',
                        function: { name: t.name, description: t.description, parameters: t.parameters }
                    })) : undefined
                })
            });

            if (!response.ok) throw await erroHttpDoOllama('Ollama fallback error', response);
            const data = await response.json() as OpenAIChatResponse;
            const message = data.message;
            // Same fallback as streaming: some models return response in thinking field — only when the generation
            // finished normally (issue 064: thinking cut by the token limit is incomplete reasoning, not an answer).
            const cutByLimit = (data as { done_reason?: string }).done_reason === 'length';
            // ADR-052 (só observação): a resposta inteira da API nativa traz os mesmos contadores do streaming.
            if (tele) {
                const nativa = data as { prompt_eval_count?: unknown; prompt_eval_cached_count?: unknown };
                tele.entradaEnviadaTokens = contagem(nativa.prompt_eval_count);
                tele.entradaEmCacheTokens = contagem(nativa.prompt_eval_cached_count);
            }
            const pensado = (message as unknown as { thinking?: string })?.thinking;
            const soMarcador = soMarcadorDeControle(message?.content || '', contagem((data as { eval_count?: unknown }).eval_count), !!pensado);
            const content = soMarcador ? '' : message?.content || (cutByLimit ? '' : pensado) || '';
            return {
                content,
                toolCalls: message?.tool_calls?.map((tc: RawToolCall, i: number) => ({
                    id: tc.id || `call_${Date.now()}_${i}`,
                    name: tc.function?.name || '',
                    arguments: parseToolArgs(tc.function?.arguments)
                })),
                usage: data.usage ? {
                    prompt_tokens: data.usage?.prompt_tokens ?? 0,
                    completion_tokens: data.usage?.completion_tokens ?? 0
                } : undefined,
                // Issue 060: resposta não-streaming chega inteira; só o corte por limite de tokens a interrompe.
                interrupted: cutByLimit,
            };
        } finally {
            clearTimeout(timeout);
        }
    }
}
