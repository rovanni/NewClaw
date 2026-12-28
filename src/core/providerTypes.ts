/** OpenAI/Ollama-compatible tool call shape */
export interface RawToolCall {
    id?: string; index?: number; type?: string;
    function?: { name?: string; arguments?: string };
    [key: string]: unknown;
}

/** Gemini API response shape */
export interface GeminiChatResponse {
    candidates?: Array<{
        content?: { parts?: Array<{ text?: string; functionCall?: { name?: string; args?: unknown }; [key: string]: unknown }> };
        [key: string]: unknown;
    }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    [key: string]: unknown;
}

/** Anthropic Messages API content block (text, tool_use, thinking) */
export interface AnthropicContentBlock {
    type?: string;
    text?: string;
    thinking?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
    tool_use_id?: string;
    content?: string;
    [key: string]: unknown;
}

/** Anthropic /v1/messages response shape */
export interface AnthropicChatResponse {
    content?: AnthropicContentBlock[];
    stop_reason?: string;
    usage?: { input_tokens?: number; output_tokens?: number };
    error?: { type?: string; message?: string };
    [key: string]: unknown;
}

/** OpenAI-compatible chat completion response */
export interface OpenAIChatResponse {
    choices?: Array<{
        message?: { content?: string | null; tool_calls?: RawToolCall[]; [key: string]: unknown };
        delta?: { content?: string | null; tool_calls?: RawToolCall[]; [key: string]: unknown };
        finish_reason?: string; [key: string]: unknown;
    }>;
    usage?: {
        prompt_tokens?: number; completion_tokens?: number; total_tokens?: number;
        /** ADR-052: tokens do prompt lidos do cache — contrato OpenAI (`prompt_tokens_details.cached_tokens`) e DeepSeek. */
        prompt_tokens_details?: { cached_tokens?: number };
        prompt_cache_hit_tokens?: number;
    };
    message?: { content?: string | null; tool_calls?: RawToolCall[]; [key: string]: unknown };
    [key: string]: unknown;
}

/** Raw streaming chunk from any LLM API (Ollama/OpenAI/Anthropic/Gemini) */
export interface RawApiChunk {
    type?: string; done?: boolean;
    message?: { content?: string; thinking?: string; reasoning?: string; tool_calls?: RawToolCall[]; [key: string]: unknown };
    choices?: Array<{
        delta?: { content?: string | null; reasoning_content?: string; thinking?: string; tool_calls?: RawToolCall[]; [key: string]: unknown };
        finish_reason?: string; [key: string]: unknown;
    }>;
    delta?: { type?: string; text?: string; thinking?: string; [key: string]: unknown };
    candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: string; [key: string]: unknown }> }; [key: string]: unknown }>;
    prompt_eval_count?: number; eval_count?: number;
    /** ADR-052: Ollama nativo — tokens do prompt lidos do cache (docs.ollama.com/api/chat). */
    prompt_eval_cached_count?: number;
    [key: string]: unknown;
}

export type StreamChunk =
    | { type: 'content'; value: string }
    | { type: 'thinking'; value: string }
    | { type: 'tool_call'; value: RawToolCall }
    | { type: 'done'; value: { prompt_tokens: number; completion_tokens: number; done_reason?: string; prompt_ms?: number; eval_ms?: number; cached_prompt_tokens?: number; entrada_enviada?: number } };

export interface LLMMessage {
    role: 'user' | 'assistant' | 'system' | 'tool';
    content: string;
    images?: string[];
    toolCalls?: ToolCall[];
    tool_call_id?: string;
    /** Num resultado sem `tool_call_id`, a ferramenta que o produziu: ação pedida em JSON no texto, resultados levados à síntese. */
    ferramenta?: string;
}

/** Marca de um resultado cuja chamada não está no histórico: vai como texto, declarado como resultado de ferramenta. */
const RESULTADO_SEM_CHAMADA = '[resultado de ferramenta]';
/** O que o modelo lê no lugar do resultado de uma chamada que não tem nenhum. É o fato, sem supor o motivo. */
export const CHAMADA_SEM_RESULTADO = '[nenhum resultado registrado para esta chamada]';

/**
 * O histórico de ferramentas na forma que os provedores exigem: cada chamada seguida do resultado dela.
 *
 *   - o resultado vai logo depois da mensagem que fez a chamada, na ordem das chamadas. O AgentLoop põe avisos `system` entre
 *     os dois (falha de ferramenta, recuperação automática); eles seguem depois dos resultados, com o texto intacto;
 *   - chamada sem resultado recebe um que diz isso;
 *   - resultado sem chamada (a resposta final leva só os resultados do turno; o modelo pediu a ferramenta em JSON no texto) vai
 *     como texto, nunca com um nome de ferramenta inventado.
 *
 * Fora dessa forma, as APIs da Anthropic e da OpenAI recusam o pedido (HTTP 400), e o Ollama descarta o resultado em silêncio em
 * parte dos modelos: o renderizador do gemma4 só escreve as mensagens `tool` coladas numa mensagem com `tool_calls`. Medido em
 * 27/12/2026 com o gemma4 local: 0 de 32 respostas usaram o resultado; o modelo pedia a mesma ferramenta de novo (S584).
 */
export function historicoDeFerramentas(messages: LLMMessage[]): LLMMessage[] {
    const saida: LLMMessage[] = [];
    const jaEnviados = new Set<LLMMessage>();
    messages.forEach((m, i) => {
        if (jaEnviados.has(m)) return;
        if (m.role === 'tool') {
            saida.push({ role: 'user', content: `${RESULTADO_SEM_CHAMADA}\n${m.content}`, ...(m.images ? { images: m.images } : {}) });
            return;
        }
        saida.push(m);
        for (const tc of m.toolCalls ?? []) {
            // Há servidor que repete o id a cada volta (`call_0`): a busca para na próxima mensagem que usa o mesmo id.
            const proxima = messages.findIndex((r, j) => j > i && r.toolCalls?.some(t => t.id === tc.id));
            const resultado = messages.slice(i + 1, proxima < 0 ? undefined : proxima)
                .find(r => r.role === 'tool' && r.tool_call_id === tc.id && !jaEnviados.has(r));
            if (resultado) jaEnviados.add(resultado);
            saida.push(resultado ?? { role: 'tool', content: CHAMADA_SEM_RESULTADO, tool_call_id: tc.id });
        }
    });
    return saida;
}

/** Caracteres que as mensagens levam ao modelo: o texto e as chamadas de ferramenta, que também são lidas por ele. */
export function caracteresDasMensagens(messages: LLMMessage[]): number {
    return messages.reduce((soma, m) => soma + (typeof m.content === 'string' ? m.content.length : 0) + (m.toolCalls?.length ? JSON.stringify(m.toolCalls).length : 0), 0);
}

export interface LLMResponse {
    content: string;
    thinking?: string;
    toolCalls?: ToolCall[];
    usage?: { prompt_tokens: number; completion_tokens: number };
    /**
     * Issue 060 — a geração terminou normalmente? `true`: interrompida (stream abortado ou encerrado sem
     * o sinal de fim, ou cortada por limite de tokens) — o conteúdo pode ser fragmento. `false`: o
     * provedor observou o fim normal. `undefined`: o provedor não registra — NÃO significa "completa"
     * (NUNCA_ADIVINHAR).
     */
    interrupted?: boolean;
}

export interface ToolCall {
    id: string;
    name: string;
    arguments: Record<string, any>;
}

export interface ToolDefinition {
    name: string;
    description: string;
    parameters: Record<string, any>;
}

export type FallbackReason = 'timeout' | 'error' | 'empty_response' | 'streaming_failed' | 'cancelled'
    /** Nenhum provider aceitou a tentativa: circuito aberto após falhas de conexão consecutivas. */
    | 'unavailable'
    /**
     * O provedor recusou por limite de uso: respondeu HTTP 429 (Too Many Requests) — direto, ou foi o 429 que abriu o circuito.
     * Decidido pelo status HTTP, nunca pelo texto. Produção, 14/12/2026: a cota de sessão do Ollama Cloud acabou e a usuária
     * recebeu "Todos os providers estão temporariamente indisponíveis", sem saber que era o limite.
     */
    | 'usage_limit';

export interface AttemptInfo {
    provider: string;
    model: string;
    duration: number;
    status: 'success' | 'timeout' | 'error' | 'empty' | 'cancelled';
    errorMessage?: string;
    /** Status HTTP da resposta de erro, quando o provedor o informou como campo (`httpStatus` do erro). */
    httpStatus?: number;
    /** O que o servidor explicou no corpo da resposta de erro, nas palavras dele (ex.: qual limite de uso). */
    explicacaoDoServidor?: string;
}

export interface LLMResult {
    status: 'success' | 'timeout' | 'error' | 'cancelled';
    content: string;
    thinking?: string;
    toolCalls?: ToolCall[];
    usage?: { prompt_tokens: number; completion_tokens: number };
    fallbackReason?: FallbackReason;
    fallbackMessage?: string;
    attempts: AttemptInfo[];
    /** Issue 060 — ver `LLMResponse.interrupted`; o ProviderFactory soma o próprio abort da tentativa. */
    interrupted?: boolean;
    // (Até 14/10/2026 havia `substitution` — a resposta vinda de um recurso diferente do declarado, RFC-005. Sem reserva,
    // ADR-018, a resposta sempre vem do recurso declarado.)
}

export interface MetricsSummary {
    total: number;
    successes: number;
    timeouts: number;
    errors: number;
    avgResponseTimeMs: number;
    p95ResponseTimeMs: number;
}

export interface ILLMProvider {
    name: string;
    chat(messages: LLMMessage[], tools?: ToolDefinition[], options?: ChatOptions): Promise<LLMResponse>;
    setModel(model: string): void;
    /** Lista os modelos disponíveis no endpoint deste provider, quando suportado. */
    discoverModels?(): Promise<ModelInfo[]>;
    /**
     * ADR-027: o provedor detecta TRAVAMENTO sozinho (silêncio no streaming: nenhum pedaço por um tempo) e não corta por
     * duração. Com `true`, o `ProviderFactory` não arma relógio próprio para a chamada — quem chama não corta um modelo que
     * gera. Sem o campo (provedor sem streaming), não há sinal de progresso, e o prazo de quem chamou continua valendo.
     * Desde 14/11/2026 todos os provedores do código fazem streaming e declaram `true` (relógios em streamVigiado.ts; S483).
     */
    readonly vigiaSilencio?: boolean;
}

/** Heurísticas de capacidade — inferidas do nome do modelo, não garantidas pelo provider. */
export type ModelCapability = 'chat' | 'vision' | 'tool_calling' | 'reasoning' | 'code' | 'embedding';

/**
 * ADR-062: o que uma chamada pede de raciocínio.
 * - `livre`: o padrão do modelo, dito por quem controla o modo (os juízes). Ausente vale o mesmo;
 * - `desligado`: sem raciocínio, num modelo que desliga;
 * - `menor_nivel`: o mesmo pedido num modelo que NÃO desliga. O Ollama usa então o menor nível dele, e registrar isso como
 *   "desligado" era falso;
 * - `nivel:<valor>`: um nível que o servidor declara para o modelo, escolhido no painel.
 */
export type PedidoDeRaciocinio = 'livre' | 'desligado' | 'menor_nivel' | `nivel:${string}`;

/** Os níveis que o servidor declara para um modelo, como texto (`false` e `true` são os de quem só liga e desliga). */
export interface NiveisDeRaciocinio {
    niveis: string[];
    /** O nível usado quando a chamada não pede nenhum. Ausente = o servidor não informou. */
    padrao?: string;
}

/**
 * ADR-062: as funções do painel que têm nível próprio, com a variável do `.env` de cada uma. O modelo do juiz é um só, mas o nível
 * são dois: conferir a resposta contra a evidência (`evidencia`) e as demais conferências (`conferencias`).
 */
export const VARIAVEL_DO_NIVEL = {
    chat: 'RACIOCINIO_CHAT', code: 'RACIOCINIO_CODE', vision: 'RACIOCINIO_VISION', light: 'RACIOCINIO_LIGHT',
    analysis: 'RACIOCINIO_ANALYSIS', execution: 'RACIOCINIO_EXECUTION',
    classifierModel: 'RACIOCINIO_CLASSIFIER', plannerModel: 'RACIOCINIO_PLANNER', riskModel: 'RACIOCINIO_RISK',
    evidencia: 'RACIOCINIO_JUIZ_EVIDENCIA', conferencias: 'RACIOCINIO_JUIZ_CONFERENCIAS',
} as const;
export type FuncaoComNivel = keyof typeof VARIAVEL_DO_NIVEL;
export const FUNCOES_COM_NIVEL = Object.keys(VARIAVEL_DO_NIVEL) as FuncaoComNivel[];

/** A chave do nível de uma função no `modelRouter`, ao lado da chave do modelo. */
export function chaveDoNivel(funcao: FuncaoComNivel): `nivel_${FuncaoComNivel}` {
    return `nivel_${funcao}`;
}
export type NiveisNoRoteador = Partial<Record<`nivel_${FuncaoComNivel}`, string>>;

/** As escolhas guardadas no `.env` (o que o painel gravou). */
export function niveisDoAmbiente(env: NodeJS.ProcessEnv = process.env): NiveisNoRoteador {
    const r: NiveisNoRoteador = {};
    for (const f of FUNCOES_COM_NIVEL) { const v = (env[VARIAVEL_DO_NIVEL[f]] ?? '').trim(); if (v) r[chaveDoNivel(f)] = v; }
    return r;
}

/**
 * A escolha guardada: `<nível>@<modelo>`. O modelo vai junto porque o nível só vale para ele: os nomes e o efeito mudam de um
 * modelo para outro. Sem as duas partes não há escolha.
 */
export function lerNivelEscolhido(valor: unknown): { nivel: string; modelo: string } | undefined {
    if (typeof valor !== 'string') return undefined;
    const corte = valor.indexOf('@');
    const nivel = valor.slice(0, Math.max(0, corte)).trim(), modelo = valor.slice(corte + 1).trim();
    return corte > 0 && nivel && modelo ? { nivel, modelo } : undefined;
}

/** Modelo normalizado do catálogo, independente de qual provider o descobriu. */
export interface ModelInfo {
    id: string;
    provider: string;
    label: string;
    family?: string;
    contextWindow?: number;
    /** Ollama: servidor remoto que roda o modelo (modelo de nuvem). Ausente = roda nesta máquina. */
    remoteHost?: string;
    capabilities: ModelCapability[];
    /** ADR-062: níveis de raciocínio declarados pelo servidor. Ausente = ele não informou (não há o que escolher). */
    raciocinio?: NiveisDeRaciocinio;
    /**
     * 'unavailable' só com evidência do próprio servidor de que o modelo não roda (ex.: o Ollama lista o modelo em /api/tags,
     * mas /api/show responde que os arquivos dele sumiram do disco). Sem essa evidência, o modelo listado é 'available'.
     */
    status: 'available' | 'unavailable';
    /** O que o servidor respondeu quando `status` é 'unavailable', nas palavras dele. */
    unavailableReason?: string;
}

/** A parte da janela que fica para a ENTRADA: 25% reservados para a saída do modelo. Fonte única (guarda de contexto e histórico). */
export const PARTE_DE_ENTRADA_DA_JANELA = 0.75;

/**
 * Quantos caracteres de ENTRADA cabem numa janela de `tokens`, com folga para a resposta. Mesma conversão do guarda de contexto do
 * agente (AgentLoop.contextCapacityChars): 3 caracteres por token (medido em pt-BR: 3,55 — 3 é a margem segura) e 25% da janela
 * reservados para a saída.
 */
export function caracteresQueCabem(tokens: number): number {
    return Math.floor(tokens * 3 * PARTE_DE_ENTRADA_DA_JANELA);
}

/** Endpoint OpenAI-Compatible configurado pelo usuário (LM Studio, vLLM, OpenAI oficial, custom,
 *  llamafile local). `model` é opcional — servidores de um modelo só (ex.: llamafile rodando um
 *  único .gguf) ignoram o campo `model` do payload e sempre respondem com o que já está carregado;
 *  fica disponível pra quando o endpoint hospeda múltiplos modelos (ex.: LM Studio, vLLM). */
/**
 * Rótulo de DIAGNÓSTICO de uma chamada ao LLM (Campanha B2, 24/09/2026). Só alimenta a linha
 * `[LLM-CALL]` de `ProviderFactory.chatWithFallback`; nenhum campo aqui altera o comportamento da
 * chamada. Existe porque o log não dizia QUEM chamava: modelo e papel estavam misturados
 * (`glm-5.3-flash` atende AgentLoop, planejador e validadores) e não dava para separar
 * "modelo ruim" de "tipo de tarefa pesada" — B1 mostrou que trocar o modelo não resolvia.
 */
export interface LlmCallDiag {
    /** Quem chama: "AgentLoop", "GoalPlanner.plan", "GoalPlanner.replan", "StepSemanticValidator"... */
    component: string;
    /** Papel do modelo (categoria do perfil: chat/code/execution...) quando o chamador o conhece. */
    role?: string;
    /** Fase dentro do componente: "loop", "synthesis", "delivery-guard"... */
    phase?: string;
    goalId?: string;
    cycle?: number;
    step?: string;
    /**
     * ADR-033 §4: esta chamada produz a RESPOSTA da conversa (o agente, o resumo da entrega), não um juiz nem um
     * planejador. Só observabilidade: o modelo que respondeu fica registrado para o contrato do turno.
     */
    respostaDaConversa?: boolean;
}

export interface ChatFallbackOptions {
    /** Só observabilidade: ver `LlmCallDiag`. Ignorado por qualquer decisão do ProviderFactory. */
    diag?: LlmCallDiag;
    /**
     * Issue 038 (campanha "sistema não utilizável", 22/09/2026): o guard-rail de "thinking"
     * travado (`OllamaProvider.MAX_THINKING_BUDGET_CHARS`/`MAX_THINKING_DURATION_MS`, nascido do
     * S72 — modelo genuinamente travado numa resposta CONVERSACIONAL) usa um único orçamento
     * fixo pra toda chamada. Reproduzido ao vivo: o mesmo guard-rail também aborta o "juiz" de
     * grounding (`ObserverValidator`) e o planejamento (`GoalPlanner`) — que legitimamente
     * raciocinam mais antes de produzir a primeira linha de conteúdo — descartando o raciocínio
     * já feito e mascarando uma resposta correta como "não confirmada" (log real: previsão do
     * tempo com dados certos, bloqueada só porque o juiz nunca terminou de julgar).
     *
     * Opt-in explícito (mesmo padrão de `anunciarSubstituicao` acima): só quem chama sabe se a
     * tarefa é curta/conversacional (padrão, mantém o teto original — protege o caso real do
     * S72) ou pesada o bastante para precisar de mais espaço antes de decidir "modelo travado".
     * Multiplica MAX_THINKING_BUDGET_CHARS/MAX_THINKING_DURATION_MS pelo mesmo fator (4×) já
     * calibrado com evidência real para chamadas de validação em `shared/auxTimeout.ts`
     * (`PERFIS.validacao.fator`) — não um número novo inventado para este achado.
     */
    reasoningIntensive?: boolean;
    /**
     * Gravador de voo (ADR-013): o chamador passa um objeto vazio e o ProviderFactory/provider o preenchem com o
     * que ACONTECEU em cada tentativa. Só observabilidade — nenhuma decisão do ProviderFactory o consulta.
     */
    telemetry?: CallTelemetry;
    /**
     * ADR-014 (modo de raciocínio por tipo de validação): `desligado` pede ao provedor que não raciocine antes de
     * responder (Ollama: `think: false`); `livre` ou ausente = o padrão do modelo (comportamento anterior). Provedor
     * que não suporta ignora — a telemetria registra o que foi pedido.
     */
    raciocinio?: PedidoDeRaciocinio;
    /**
     * ADR-062: a função do painel que esta chamada atende. O ProviderFactory aplica o nível escolhido para ela quando o modelo da
     * tentativa é o da escolha. Um `raciocinio` que já pede menos (`desligado`, `menor_nivel`) vence. Ausente = padrão do modelo.
     */
    funcao?: FuncaoComNivel;
    /**
     * Saída ESTRUTURADA: pede ao provedor que a resposta seja um único objeto JSON (Ollama: `format: 'json'`; servidor
     * OpenAI-compatível: `response_format: json_object`). Existe para o validador único (ADR-014): com `glm-5.3:cloud` e o
     * raciocínio desligado o modelo escrevia 22–25 mil caracteres de análise ANTES do JSON, estourava o prazo e a saída "sem a
     * estrutura do contrato" bloqueava a resposta (produção, 10/10/2026). Pedir no prompt não basta; o provedor restringe.
     * Provedor que não suporta ignora.
     */
    saidaJson?: boolean;
    /**
     * ADR-024: limite de tokens de SAÍDA (raciocínio + resposta) enviado ao PRÓPRIO provedor (Ollama: `num_predict`;
     * OpenAI-compatível: `max_tokens`) — o modelo para sozinho, sem relógio. Medido: o Ollama Cloud respeita (16/10/2026,
     * done_reason=length; o raciocínio consome o limite). Ausente = sem limite (comportamento anterior).
     *
     * ADR-027, revisão 2 (18/12/2026): chamada que TRABALHA (juiz, agente, planejador) não manda teto de saída — só para por
     * silêncio ou pela janela de contexto. Os juízes mandavam o orçamento medido; no objetivo da Selic (VPS) o juiz final
     * gastou o teto inteiro raciocinando, duas vezes, e ficou sem veredito. Único uso que fica: a sonda de velocidade
     * (`ProviderFactory.medirVelocidadeDosModelos`), cuja resposta é descartada — ela só mede tokens/s. `S541` reprova
     * qualquer outro uso em `src/`.
     */
    limiteDeSaidaTokens?: number;
    /**
     * ADR-024 (informativo): o prazo da VEZ de quem chama. Quem controla o corte é o próprio chamador (ele não corta um modelo
     * que ainda gera abaixo do orçamento); `timeoutMs` passa a ser o TETO da chamada. O provedor não usa este campo.
     */
    prazoDaVezMs?: number;
}

/** Gravador de voo (ADR-013): o que aconteceu numa chamada ao LLM, tentativa por tentativa. */
export interface CallTelemetry {
    attempts: AttemptTelemetry[];
}

export interface AttemptTelemetry {
    provider: string;
    model: string;
    startedAt: string;
    /** O raciocínio pedido nesta tentativa (ADR-014, ADR-062); ausente = padrão do modelo. */
    raciocinio?: PedidoDeRaciocinio;
    status?: 'success' | 'timeout' | 'error' | 'empty' | 'cancelled';
    errorMessage?: string;
    durationMs?: number;
    /** Preenchidos por quem consome o streaming (todos os provedores; streamVigiado.ts `TelemetriaAoVivo`). Ausentes = não observado. */
    chunks?: number;
    firstChunkMs?: number;
    firstChunkType?: string;
    firstContentMs?: number;
    thinkingChars?: number;
    contentChars?: number;
    toolCalls?: number;
    doneReason?: string;
    promptTokens?: number;
    evalTokens?: number;
    /**
     * ADR-052 (só observação): tokens do prompt que o provedor diz ter recebido (o prompt INTEIRO, com o que veio do cache) e
     * os que ele diz ter lido do cache. Ausentes = o provedor não informou — nunca estimados. `promptTokens` continua sendo o
     * que a velocidade de leitura usa (no llama-server, só os lidos agora).
     */
    entradaEnviadaTokens?: number;
    entradaEmCacheTokens?: number;
    /**
     * AO VIVO (atualizados a cada pedaço do streaming): quantos pedaços chegaram até agora e quando chegou o último (epoch ms).
     * Quem chama usa para saber se o modelo AINDA ESTÁ GERANDO no instante do prazo (ADR-024: não cortar quem trabalha).
     */
    pedacosAteAgora?: number;
    ultimoPedacoEm?: number;
    /** Tempos que o SERVIDOR mediu (Ollama: prompt_eval_duration / eval_duration) — ADR-024. Ausentes = não informados. */
    promptEvalMs?: number;
    evalMs?: number;
    /** Amostras a cada TELEMETRY_SAMPLE_MS: quanto já tinha de raciocínio e de conteúdo. */
    timeline?: Array<{ ms: number; thinkingChars: number; contentChars: number }>;
    /** Texto bruto — inclusive o raciocínio de uma geração abortada. Quem grava decide se persiste (TRACE_CONTENT). */
    thinkingText?: string;
    contentText?: string;
}

/** Intervalo das amostras da linha do tempo do streaming (gravador de voo). */
export const TELEMETRY_SAMPLE_MS = 15_000;

/**
 * Piso de timeout (ms) para chamadas `reasoningIntensive` — usado em MAIS de uma camada que
 * decide "quando desistir" de uma chamada de LLM: o teto duro interno de cada provider
 * (`OllamaProvider.streamChat`'s `MAX_TIMEOUT`) E o timeout de tentativa em
 * `ProviderFactory.chatWithFallback` (`attemptTimeout`/`safetyTimeoutMs`).
 *
 * Issue 047 (23/09/2026, achado ao vivo, mesmo dia da issue 044): a issue 044 corrigiu só a
 * primeira camada — `ProviderFactory` mantinha seu PRÓPRIO `setTimeout(timeoutMs)` sem saber de
 * `reasoningIntensive`, abortando a chamada por fora aos ~65s enquanto o teto interno do
 * provider (corretamente elevado a 240s) nunca chegava a ser testado. Reproduzido ao vivo:
 * `[STREAM] START ... maxTimeout=240000ms` (teto interno correto) seguido de
 * `[STREAM] ABORTED ... duration=65619ms` (abortado por fora, pelo timer desta constante fora de
 * sincronia). Extraído aqui — em vez de duplicar "240_000" ou "60_000 × 4" em cada lugar — porque
 * as duas camadas já divergiram uma vez; um valor só, importado dos dois lados, fecha essa classe
 * de bug em vez de só este caso.
 *
 * Numericamente igual a `MAX_THINKING_DURATION_MS` com o multiplicador de `reasoningIntensive`
 * (`OllamaProvider.ts`: `60_000 × 4`) — mantidos como constantes separadas (não uma reexportando
 * a outra) porque representam conceitos distintos (teto de tempo em "thinking" vs. piso de
 * timeout de tentativa), que hoje coincidem em valor mas não são a mesma coisa por definição.
 */
export const REASONING_INTENSIVE_TIMEOUT_FLOOR_MS = 240_000;

/**
 * ADR-027: quanto SILÊNCIO (nenhum pedaço desde o último) faz uma chamada com streaming ser tida como travada. Padrão 90 s — o
 * mesmo piso que o ACTIVITY_TIMEOUT do OllamaProvider já tinha. Configurável: SILENCIO_DO_MODELO_S. Lido a cada chamada (o
 * .env pode chegar depois). Fonte única: o provedor (streaming) e o motor de validação (juiz no fim da fatia) usam este valor.
 */
export function silencioDoModeloMs(): number {
    const s = Number(process.env.SILENCIO_DO_MODELO_S);
    return (Number.isFinite(s) && s > 0 ? s : 90) * 1000;
}

/**
 * Teto de caracteres do prompt de uma DECISÃO do LLM (juiz, validadores). Não é limite de estilo nem economia de
 * tokens: é a fronteira a partir da qual deixa de ser possível afirmar que o LLM recebeu o objeto da decisão inteiro.
 * Acima dele, a decisão é "não avaliável" — nunca um veredito sobre um pedaço (princípio "Informação Completa para
 * Decidir", §4.5).
 *
 * Derivação: o menor contexto que o projeto assume em runtime é o padrão de `OLLAMA_NUM_CTX` (32768 tokens —
 * `OllamaProvider`), e num_ctx cobre entrada + saída. A ~3 chars/token em pt-BR são ~98k chars no total; reservando a
 * saída e margem para a instrução, o teto de ENTRADA fica em 60k. Fonte única: antes vivia só no juiz de grounding
 * (o teto do motor único de validação); o validador do passo passou a precisar do mesmo número (Sprint V5).
 */
export const DECISION_PROMPT_MAX_CHARS = 60_000;

/**
 * O modelo pedido ao Ollama é processado na NUVEM? Convenção de nomes do próprio Ollama: modelos de nuvem terminam em
 * `:cloud` (ex.: `glm-5.2:cloud`) ou têm a tag `-cloud` (ex.: `gemma4:31b-cloud`). Fato estrutural do nome, não
 * interpretação. Issue 071: o Ollama no endereço local com um modelo `:cloud` NÃO fica na máquina do usuário — antes o
 * NewClaw o tratava como local só pelo endereço. (O painel tem a mesma regra em `ModelosView.js`, que não importa TS.)
 */
/**
 * A frase única de "nenhum modelo escolhido" (issue 068 + ADR-018). Antes havia duas — uma do Ollama, outra do
 * ProviderFactory — para o mesmo fato. `variavel` é onde a escolha mora no .env (OLLAMA_MODEL, GEMINI_MODEL, …);
 * provedor personalizado não tem uma, e a frase só aponta o painel.
 */
export function mensagemSemModeloEscolhido(provedor: string, variavel?: string): string {
    const onde = variavel ? `no painel (Config → Modelos) ou defina ${variavel} no .env` : 'no painel (Config → Modelos)';
    return `Nenhum modelo foi escolhido para "${provedor}". Escolha o modelo ${onde}.`;
}

export function ehModeloDaNuvemDoOllama(modelo?: string): boolean {
    return !!modelo && /(:|-)cloud$/i.test(modelo.trim());
}

export interface CustomProviderConfig {
    label: string;
    baseUrl: string;
    apiKey?: string;
    model?: string;
    /**
     * Issue 054 (D3) — raciocínio ("thinking") do modelo servido por este endpoint. `'off'` pede ao
     * servidor para não gerar raciocínio (`chat_template_kwargs.enable_thinking=false`, o parâmetro dos
     * templates Qwen no llama-server). Ausente = comportamento padrão do modelo. Escolha DO OPERADOR
     * (Soberania da Configuração): troca qualidade possível por velocidade — num 27B local, o plano
     * levou 23 s sem raciocínio e 218 s com, sem chegar a responder.
     */
    thinking?: 'on' | 'off';
}

export interface ChatOptions {
    signal?: AbortSignal;
    /** Budget (ms) measured from when chatWithFallback started the attempt.
     *  Each provider subtracts queue-wait time before applying it internally. */
    timeoutMs?: number;
    /** Ver `ChatFallbackOptions.reasoningIntensive` (issue 038) — repassado pelo ProviderFactory
     *  até o provider real (hoje só OllamaProvider consulta isto). */
    reasoningIntensive?: boolean;
    /** Ver `ChatFallbackOptions.telemetry` — a tentativa corrente, preenchida pelo provider. */
    telemetry?: AttemptTelemetry;
    /** Ver `ChatFallbackOptions.raciocinio` (ADR-014). O nível chega aqui já conferido com o que o servidor declara. */
    raciocinio?: PedidoDeRaciocinio;
    /** Ver `ChatFallbackOptions.saidaJson`. */
    saidaJson?: boolean;
    /** Ver `ChatFallbackOptions.limiteDeSaidaTokens` (ADR-024). */
    limiteDeSaidaTokens?: number;
}

/**
 * O corpo JSON de uma chamada ao modelo — a única serialização dos provedores. Um texto cortado por tamanho pode terminar no
 * meio de um emoji, e a metade que sobra faz servidores estritos recusarem a chamada INTEIRA (llama.cpp, 23/12/2026: "400
 * Failed to parse the request body as JSON: unexpected end of hex escape"). Aqui a metade vira U+FFFD; o resto não muda.
 */
export function corpoJsonDaChamada(corpo: unknown): string {
    return JSON.stringify(corpo, (_chave, valor) => (typeof valor === 'string' ? valor.toWellFormed() : valor));
}
