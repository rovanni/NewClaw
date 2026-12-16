/**
 * ProtocolParser — Strict Cognitive Protocol Parser with Semantic Recovery
 *
 * Pipeline:
 *   LLM Response → Strict Parse → [parsed=YES] → StructuredAgentResponse
 *                          ↓
 *                   [parsed=NO] → semanticRecovery → final_answer (geração completa) | planning (interrompida)
 *                                        ↓
 *                              Recovery Prompt → Reparse → [parsed=YES]
 *                                                      ↓
 *                                               [parsed=NO] → ProtocolViolationError
 *
 * Semantic recovery — texto fora do protocolo: quando o provedor registra que a geração terminou
 * normalmente (`interrupted === false`), o texto é a resposta final, de qualquer tamanho; quando
 * registra interrupção, é fragmento e volta como planning. Só quando o provedor NÃO registra
 * (`undefined`) vale o limiar de tamanho (MIN_FINAL_ANSWER_LENGTH) — issue 060.
 */

import { createLogger } from '../shared/AppLogger';
import { parseProtocolJson, type ParsedLLMResponse } from './agentOutputParser';

// ── Protocol Types (inlined from ProtocolTypes.ts) ────────────────────────────

export type AgentActionType =
    | 'final_answer'    // Task complete, delivering answer
    | 'tool_call'       // Requesting tool execution
    | 'planning'        // Reasoning about next steps (no action yet)
    | 'clarification'  // Asking user for more info
    | 'error';          // Explicit error state

export type ConfidenceLevel = 'low' | 'medium' | 'high';

export interface StructuredAgentResponse {
    type: AgentActionType;
    content?: string;
    thought?: string;
    toolCalls?: ToolCallRequest[];
    isComplete: boolean;
    confidence: ConfidenceLevel;
    reasoningRequired?: boolean;
    evaluation?: {
        is_complete: boolean;
        confidence: ConfidenceLevel;
        reason?: string;
    };
    metadata?: Record<string, unknown>;
}

export interface ToolCallRequest {
    name: string;
    input: Record<string, unknown>;
}

export type ViolationSeverity = 'recoverable' | 'critical';

export interface ProtocolViolationDetails {
    rawResponse: string;
    provider: string;
    model: string;
    parsingStage: 'strict_parse' | 'recovery_parse' | 'recovery_prompt';
    recoveryAttempts: number;
    correlationId: string;
    timestamp: number;
}

export class ProtocolViolationError extends Error {
    public readonly severity: ViolationSeverity;
    public readonly details: ProtocolViolationDetails;

    constructor(severity: ViolationSeverity, details: ProtocolViolationDetails) {
        const msg = severity === 'critical'
            ? `[PROTOCOL-VIOLATION] Critical: LLM failed structured protocol after ${details.recoveryAttempts} recovery attempts (provider=${details.provider}, model=${details.model}, stage=${details.parsingStage})`
            : `[PROTOCOL-VIOLATION] Recoverable: LLM response did not follow structured protocol (provider=${details.provider}, model=${details.model}, stage=${details.parsingStage})`;

        super(msg);
        this.name = 'ProtocolViolationError';
        this.severity = severity;
        this.details = details;
    }

    toTraceData(): Record<string, unknown> {
        return {
            error_type: 'ProtocolViolationError',
            severity: this.severity,
            raw_response_preview: this.details.rawResponse.slice(0, 200),
            provider: this.details.provider,
            model: this.details.model,
            parsing_stage: this.details.parsingStage,
            recovery_attempts: this.details.recoveryAttempts,
            correlation_id: this.details.correlationId,
            timestamp: this.details.timestamp,
        };
    }
}

export interface ProtocolMetricsSnapshot {
    compliantCount: number;
    violationCount: number;
    recoverySuccessCount: number;
    recoveryFailureCount: number;
    complianceRate: number;
    recoverySuccessRate: number;
    violationsByModel: Record<string, number>;
    timestamp: number;
}

export class ProtocolMetrics {
    private compliantCount = 0;
    private violationCount = 0;
    private recoverySuccessCount = 0;
    private recoveryFailureCount = 0;
    private violationsByModel: Record<string, number> = {};

    recordCompliant(): void { this.compliantCount++; }
    recordViolation(model: string): void {
        this.violationCount++;
        this.violationsByModel[model] = (this.violationsByModel[model] || 0) + 1;
    }
    recordRecoverySuccess(): void { this.recoverySuccessCount++; }
    recordRecoveryFailure(): void { this.recoveryFailureCount++; }

    snapshot(): ProtocolMetricsSnapshot {
        const total = this.compliantCount + this.violationCount;
        const recoveryTotal = this.recoverySuccessCount + this.recoveryFailureCount;
        return {
            compliantCount: this.compliantCount,
            violationCount: this.violationCount,
            recoverySuccessCount: this.recoverySuccessCount,
            recoveryFailureCount: this.recoveryFailureCount,
            complianceRate: total > 0 ? this.compliantCount / total : 1,
            recoverySuccessRate: recoveryTotal > 0 ? this.recoverySuccessCount / recoveryTotal : 1,
            violationsByModel: { ...this.violationsByModel },
            timestamp: Date.now(),
        };
    }
}

// ── End of inlined types ───────────────────────────────────────────────────────

const log = createLogger('ProtocolParser');

// ── Recovery prompt for re-structuring ──

const RECOVERY_PROMPT = `[ERRO DE PROTOCOLO]
Sua resposta não foi um JSON válido. 
CORRIJA IMEDIATAMENTE seguindo o formato:
{
  "thought": "análise",
  "action": { "type": "tool" | "final_answer", "name": "...", "input": {}, "content": "..." },
  "evaluation": { "is_complete": bool, "confidence": "...", "reason": "..." }
}
Responda APENAS o JSON. Sem texto adicional.`;

const MAX_RECOVERY_ATTEMPTS = 2;
const MIN_FINAL_ANSWER_LENGTH = 10;

const INTERNAL_DIRECTIVE_MARKERS = [
    'DADOS PASSIVOS',
    'RECUPERAÇÃO PROATIVA',
    'Neste turno, você deve decidir',
    'O bloco acima é o resumo de execução do objetivo anterior',
];

/**
 * Detector conservador de degeneração/corrupção de saída de LLM.
 * Remove blocos cercados por code fence (```...```) antes de inspecionar,
 * evitando falsos positivos em respostas técnicas legítimas com código, JSON ou HTML.
 * Retorna o motivo técnico (para log interno) ou `null` se o texto for normal.
 */
export function detectDegeneratedOutput(text: string): string | null {
    if (!text) return null;
    const withoutFences = text.replace(/```[\s\S]*?```/g, '');
    if (!withoutFences.trim()) return null;

    // 1. Loop consecutivo de frase curta (n-grama repetido >= 5 vezes em sequência)
    if (/\b((?:\S+\s+){1,5}\S+)\b(?:\s+\1\b){4,}/i.test(withoutFences)) {
        return 'consecutive_phrase_loop';
    }

    // 2. Tempestade de tags HTML vazias/quebradas em sequência (ex: <i><b></i></b><i><b></i></b>...)
    if (/(?:<(?:b|i|code|strong|em)>(?:\s|<\/?(?:b|i|code|strong|em)>){0,8}<\/(?:b|i|code|strong|em)>){4,}/i.test(withoutFences)) {
        return 'malformed_html_loop';
    }

    // 3. Vazamento de múltiplas diretivas internas do prompt de sistema
    let markerHits = 0;
    for (const marker of INTERNAL_DIRECTIVE_MARKERS) {
        if (withoutFences.includes(marker)) markerHits++;
    }
    if (markerHits >= 2) {
        return 'system_prompt_leak';
    }

    // 4. Repetição massiva da mesma linha em resposta longa
    if (withoutFences.length > 1500) {
        const counts = new Map<string, number>();
        for (const rawLine of withoutFences.split(/\r?\n/)) {
            const norm = rawLine.replace(/\s+/g, ' ').trim();
            if (norm.length < 12) continue;
            if (/^\|?[\s:-]+\|?$/.test(norm)) continue;
            const next = (counts.get(norm) ?? 0) + 1;
            if (next >= 6) return 'repeated_line_loop';
            counts.set(norm, next);
        }
    }

    return null;
}

export class ProtocolParser {
    private metrics = new ProtocolMetrics();
    private currentProvider = 'unknown';
    private currentModel = 'unknown';

    /** Set the current provider/model context for violation reporting */
    setProviderContext(provider: string, model: string): void {
        this.currentProvider = provider;
        this.currentModel = model;
    }

    /** Get protocol metrics snapshot */
    getMetrics(): ProtocolMetrics {
        return this.metrics;
    }

    /**
     * STRICT PARSE — Primary parsing pipeline.
     * 
     * Parses LLM response into StructuredAgentResponse.
     * Returns null ONLY when the response is genuinely empty.
     * Throws ProtocolViolationError when recovery fails.
     */
    strictParse(content: string, hasNativeToolCalls = false, interrupted?: boolean): StructuredAgentResponse | null {
        if (!content || !content.trim()) {
            return null;
        }

        // ── Stage 0: Native tool calls already extracted by caller ──
        // When the model communicates via response.toolCalls[] (e.g. kimi-k2.6, qwen),
        // the content field may contain raw thinking text — not a JSON protocol response.
        // Skip format validation entirely; the caller handles tool execution.
        if (hasNativeToolCalls) {
            this.metrics.recordCompliant();
            log.info(`[PROTOCOL] ✅ Native tool_call format — skipping content parse, delegating to caller`);
            return null;
        }

        // ── Stage 1: Direct JSON parse ──
        const directParsed = this.attemptJsonParse(content);
        if (directParsed) {
            const structured = this.normalizeToStructured(directParsed);
            if (structured) {
                this.metrics.recordCompliant();
                log.info(`[PROTOCOL] ✅ Strict parse success (type=${structured.type}, isComplete=${structured.isComplete})`);
                return structured;
            }
        }

        // ── Stage 2: Native tool calls (Ollama/OpenAI format) ──
        // If content has tool_calls, we don't need JSON — the tool calls ARE the structure.
        // This is handled upstream in AgentLoop, so we return null to let the caller handle it.
        // But we record this as a protocol pass since the model IS following a protocol,
        // just not our custom JSON one.
        if (this.hasNativeToolCallStructure(content)) {
            this.metrics.recordCompliant();
            log.info(`[PROTOCOL] ✅ Native tool_call format detected — delegating to caller`);
            return null; // Caller handles native tool_calls
        }

        // ── Stage 3: Protocol Violation — cannot parse ──
        this.metrics.recordViolation(this.currentModel);
        log.warn(`[PROTOCOL] ⚠️ Strict parse FAILED — content not in structured format. Length=${content.length}`);

        // Build a StructuredAgentResponse from the violation
        // This is the SEMANTIC RECOVERY — we preserve the content but mark it as unverified
        const recovered = this.semanticRecovery(content, interrupted);
        // Obs #10: log estruturado de recovery para rastrear frequência e tipo de falha
        log.info(
            `[PROTOCOL-RECOVERY] reason="strict_parse_failed" response_length=${content.length} ` +
            `recovered=${recovered !== null} recovered_as=${recovered?.type ?? 'null'} ` +
            `model=${this.currentModel ?? 'unknown'}`
        );
        return recovered;
    }

    /**
     * RECOVERY PROMPT — Returns the system message to send back to the LLM
     * when strict parse fails, asking it to restructure in valid JSON.
     */
    getRecoveryPrompt(): string {
        return RECOVERY_PROMPT;
    }

    /**
     * RECOVERY PARSE — Attempt to parse a recovery response.
     * Called after the LLM is given the recovery prompt.
     */
    recoveryParse(content: string, attempt: number): StructuredAgentResponse | ProtocolViolationError {
        const parsed = this.attemptJsonParse(content);
        if (parsed) {
            const structured = this.normalizeToStructured(parsed);
            if (structured) {
                this.metrics.recordRecoverySuccess();
                log.info(`[PROTOCOL] ✅ Recovery parse success on attempt ${attempt}`);
                return structured;
            }
        }

        if (attempt >= MAX_RECOVERY_ATTEMPTS) {
            this.metrics.recordRecoveryFailure();
            log.error(`[PROTOCOL] ❌ Recovery FAILED after ${attempt} attempts`);
            return new ProtocolViolationError('critical', {
                rawResponse: content.slice(0, 500),
                provider: this.currentProvider,
                model: this.currentModel,
                parsingStage: 'recovery_prompt',
                recoveryAttempts: attempt,
                correlationId: `pv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                timestamp: Date.now(),
            });
        }

        // More attempts remaining
        return this.semanticRecovery(content);
    }

    // ── Private Methods ──

    /**
     * Attempt JSON parse with multiple strategies.
     */
    private attemptJsonParse(content: string): ParsedLLMResponse | null {
        // Strategies 1–2: whole text, then the outermost balanced {} block — via the SAME reader the AgentLoop uses
        // to extract the text it delivers (`parseProtocolJson`, issue 065b). Two readers used to diverge here: this
        // one decided "final_answer" while the delivery reader failed, and the user got the raw protocol JSON.
        const parsed = parseProtocolJson(content);
        if (parsed !== null) return parsed;

        // Strategy 3: Extract partial content from malformed JSON
        // Guard: if content looks like a tool call, don't misidentify action.input.content
        // as a final_answer. This happens when a model embeds large file content (HTML/code)
        // in a JSON tool call and JSON.parse fails — the "content" key found belongs to the
        // tool input, not to a final_answer action.
        try {
            if (!/"type"\s*:\s*"tool"/.test(content)) {
                const contentMatch = content.match(/"content"\s*:\s*"([^"]*(?:""[^"]*)*)"/);
                if (contentMatch?.[1]) {
                    return {
                        action: {
                            type: 'final_answer',
                            content: contentMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"'),
                        },
                        evaluation: {
                            is_complete: true,
                            confidence: 'low' as ConfidenceLevel,
                            reason: 'Extracted from partial JSON',
                        },
                    };
                }
            }
            } catch {
                /* Strategy 3 failed: Could not even extract partial content */
            }

        return null;
    }

    /**
     * Normalize parsed JSON into StructuredAgentResponse.
     * 
     * Maps the model's JSON format into the canonical protocol type.
     * Returns null if the parsed object doesn't match any known structure.
     */
    private normalizeToStructured(parsed: ParsedLLMResponse): StructuredAgentResponse | null {
        if (!parsed || typeof parsed !== 'object') return null;

        const action = parsed.action || {};
        const evaluation = parsed.evaluation;
        const thought = parsed.thought || undefined;

        // ── Tool call ──
        if (action.type === 'tool' && action.name) {
            return {
                type: 'tool_call',
                content: action.content || '',
                thought,
                toolCalls: [{ name: action.name, input: action.input || {} }],
                isComplete: false, // Tool calls are NEVER complete — loop must continue
                confidence: evaluation?.confidence || 'medium',
                reasoningRequired: true,
                evaluation: evaluation ? {
                    is_complete: !!evaluation.is_complete,
                    confidence: evaluation.confidence || 'medium',
                    reason: evaluation.reason,
                } : { is_complete: false, confidence: 'medium', reason: 'Tool call pending execution' },
            };
        }

        // ── Final answer ──
        if (action.type === 'final_answer') {
            return {
                type: 'final_answer',
                content: action.content || '',
                thought,
                isComplete: evaluation?.is_complete !== false, // Default true unless explicitly false
                confidence: evaluation?.confidence || 'medium',
                evaluation: evaluation ? {
                    is_complete: !!evaluation.is_complete,
                    confidence: evaluation.confidence || 'medium',
                    reason: evaluation.reason,
                } : { is_complete: true, confidence: 'medium', reason: 'Implicit final answer' },
            };
        }

        // ── Planning (model is reasoning, no action yet) ──
        if (parsed.thought && !action.type && !action.content) {
            return {
                type: 'planning',
                content: '',
                thought: parsed.thought,
                isComplete: false,
                confidence: 'low',
                reasoningRequired: true,
                evaluation: { is_complete: false, confidence: 'low', reason: 'Planning — no action taken yet' },
            };
        }

        return null;
    }

    /**
     * Detect if content contains native tool_call structure (Ollama/OpenAI format).
     * This is a STRUCTURAL check, not a heuristic — we look for JSON with "function" keys.
     *
     * NOTE: [TOOL_CALL] is intentionally NOT checked here. Models like kimi-k2.6 write
     * "[TOOL_CALL]" as plain text inside their thinking/reasoning field when planning which
     * tool to call next. That text ends up as content when the provider falls back to the
     * thinking field (no actual content was emitted). Treating it as a native tool call
     * would cause semanticRecovery to always return 'planning', creating unnecessary retry
     * cycles. Real native tool calls arrive via response.toolCalls[] and never reach here.
     */
    private hasNativeToolCallStructure(content: string): boolean {
        // Deepseek DSML format leaked into content (｜ = U+FF5C full-width pipe)
        if (content.includes('<｜DSML｜') || content.includes('<|DSML|')) {
            log.warn('[PROTOCOL] ⚠️ Deepseek DSML tool call leaked into content — stripping');
            return true;
        }
        // Actual JSON function_call structure (OpenAI/Ollama format in content field)
        if (content.includes('"function_call"') && content.includes('"name"')) {
            return true;
        }
        return false;
    }

    /**
     * Heurística ESTRUTURAL de recuperação — NÃO é um parser nem um validador de tool-call.
     *
     * Responde a uma única pergunta: "este JSON tem forma forte o bastante de tool-call
     * serializada para que promovê-lo a resposta final seja errado?". Quem responde `true`
     * NÃO está dizendo que a estrutura é executável, nem que pertence a algum protocolo —
     * o único efeito permitido é mandar o turno para o mecanismo de recovery já existente.
     * Não use esta função para extrair, converter ou executar nada.
     *
     * Origem: incidente River (08/08/2026). O modelo emitiu, como `content`,
     * `[{"tool":"web_search","parameters":{...}}]` (104 chars). Nenhum dos quatro
     * reconhecedores do sistema cobre esse par de chaves — `action.type=tool`+`name`+`input`
     * (normalizeToStructured), `"function_call"`+`"name"` e DSML (hasNativeToolCallStructure),
     * `name`+`arguments` (ProviderFactory.extractLeakedToolCalls) — então o conteúdo caía no
     * ramo de `final_answer` e o turno encerrava ali, descartando o resultado real de
     * `crypto_analysis` que já estava no contexto.
     *
     * A conjunção (nome string não-vazia E argumentos objeto) é o que evita falso positivo:
     * `{"tool":"web_search"}` cai por não ter args-objeto, `{"parameters":{...}}` cai por não
     * ter nome, `[{"name":"River","price":2.93}]` cai porque `price` é número. Prosa que
     * apenas cita as palavras nunca chega aqui — `attemptJsonParse` devolve null.
     *
     * FALSOS POSITIVOS RESIDUAIS, aceitos deliberadamente: um JSON legítimo cujo elemento
     * tenha ao mesmo tempo um nome-string e um campo-objeto com um desses rótulos — ex.
     * `{"name":"River","input":{"periodo":"24h"}}` — é classificado como vazamento. Resolver
     * isso exigiria validar o nome contra o ToolRegistry, acoplando este parser ao registry
     * (escopo maior, deliberadamente fora). O trade-off é assimétrico e por isso aceitável:
     *
     *   falso positivo → recovery → uma volta a mais no loop, resposta ainda é produzida;
     *   falso negativo → final_answer → o turno encerra e o resultado correto se perde.
     *
     * Opera sobre o JSON já parseado, nunca sobre substring do texto.
     */
    private looksLikeLeakedToolCall(raw: unknown): boolean {
        const CAMPOS_NOME = ['tool', 'name', 'function'];
        const CAMPOS_ARGS = ['parameters', 'arguments', 'input', 'args'];
        const elementos = Array.isArray(raw) ? raw : [raw];
        if (elementos.length === 0) return false;
        return elementos.every(elemento => {
            if (!elemento || typeof elemento !== 'object' || Array.isArray(elemento)) return false;
            const obj = elemento as Record<string, unknown>;
            const temNome = CAMPOS_NOME.some(k => typeof obj[k] === 'string' && (obj[k] as string).trim().length > 0);
            const temArgs = CAMPOS_ARGS.some(k => obj[k] !== null && typeof obj[k] === 'object' && !Array.isArray(obj[k]));
            return temNome && temArgs;
        });
    }

    /**
     * SEMANTIC RECOVERY — Convert unstructured content into a StructuredAgentResponse.
     *
     * Depois dos guards de vazamento (raciocínio, JSON interno, tool-call), decide pelo FATO de
     * interrupção que o provedor registrou (`LLMResponse.interrupted`, issue 060):
     * - false (geração terminou normalmente) → final_answer, de qualquer tamanho: "3" é resposta;
     * - true  (stream abortado/sem fim/corte por limite) → planning: é fragmento;
     * - undefined (provedor não registra) → limiar de tamanho, como antes:
     *   ≥ MIN_FINAL_ANSWER_LENGTH → final_answer; menor → planning (provável fragmento de timeout).
     *
     * The runtime should then for planning:
     * 1. Inject a recovery prompt
     * 2. Let the LLM restructure its response
     * 3. Retry the strict parse
     */
    private semanticRecovery(content: string, interrupted?: boolean): StructuredAgentResponse {
        const trimmed = content.trim();

        // Guard 0: saída degenerada/corrompida (loops de tokens, HTML quebrado em loop,
        // vazamento de diretivas internas). Bloqueia antes de qualquer promoção a final_answer.
        const degenerationReason = detectDegeneratedOutput(trimmed);
        if (degenerationReason !== null) {
            log.warn(`[PROTOCOL] 🔄 Semantic recovery — degenerated output detected (reason=${degenerationReason}, ${trimmed.length} chars) — blocking delivery`);
            return {
                type: 'planning',
                content: '',
                isComplete: false,
                confidence: 'low',
                reasoningRequired: true,
                evaluation: {
                    is_complete: false,
                    confidence: 'low',
                    reason: `Protocol violation: degenerated output (${degenerationReason})`,
                },
                metadata: {
                    protocolViolation: true,
                    degenerated: true,
                    degenerationReason,
                    rawContentLength: trimmed.length,
                    recoveryNeeded: true,
                },
            };
        }

        // Guard: se o conteúdo parece JSON interno do protocolo (thought/action vazado),
        // inclusive fora de code fences no meio/fim do texto, não enviar ao usuário.
        const withoutFences = trimmed.replace(/```[\s\S]*?```/g, '');
        const looksLikeInternalJson =
            /^\s*\{[\s\S]*?"thought"\s*:/.test(trimmed) ||
            /^\s*```json[\s\S]*?"thought"\s*:/.test(trimmed) ||
            /"thought"\s*:\s*"[\s\S]{0,4000}?"action"\s*:\s*\{/.test(withoutFences) ||
            /"action"\s*:\s*\{\s*"type"\s*:\s*"(?:tool|final_answer)"/.test(withoutFences);

        // Guard: detecta raciocínio interno auto-referencial do LLM (chain-of-thought leak).
        // Esses padrões indicam que o LLM está pensando em voz alta sobre o que deve fazer,
        // não respondendo ao usuário. Ex: "O usuário pediu os slides, mas não usou a ferramenta..."
        // Tratamos como 'planning' para forçar retry com recovery prompt.
        const looksLikeSelfDirectedThinking =
            // Português: LLM se referindo ao usuário na terceira pessoa, planejando ações
            /^(O usuário|A mensagem|Preciso|Devo|Vou|Já (criei|gerei|fiz|enviei)|Acabei de|Agora vou|Ainda preciso|Neste momento|Parece que preciso)/i.test(trimmed) &&
            // Confirmação: não é uma resposta ao usuário (sem vocativo ou marcador de resposta)
            !/^(Ol[aá]|Oi|Claro|Sim|N[aã]o|Ok|Certo|Perfeito|Entendido|Pronto)/i.test(trimmed);

        if (looksLikeSelfDirectedThinking) {
            log.warn(`[PROTOCOL] 🔄 Semantic recovery — self-directed thinking detected (chain-of-thought leak, ${trimmed.length} chars) — forcing recovery`);
            return {
                type: 'planning',
                content: trimmed,
                isComplete: false,
                confidence: 'low',
                reasoningRequired: true,
                evaluation: {
                    is_complete: false,
                    confidence: 'low',
                    reason: 'Protocol violation: self-directed chain-of-thought leaked into content — recovery required.',
                },
                metadata: {
                    protocolViolation: true,
                    rawContentLength: trimmed.length,
                    recoveryNeeded: true,
                },
            };
        }

        if (looksLikeInternalJson) {
            log.warn(`[PROTOCOL] 🔄 Semantic recovery — internal protocol JSON detected (thought/action leak) — forcing recovery`);
            return {
                type: 'planning',
                content: trimmed,
                isComplete: false,
                confidence: 'low',
                reasoningRequired: true,
                evaluation: {
                    is_complete: false,
                    confidence: 'low',
                    reason: 'Protocol violation: internal JSON (thought/action) detected in content — recovery required.',
                },
                metadata: {
                    protocolViolation: true,
                    rawContentLength: trimmed.length,
                    recoveryNeeded: true,
                },
            };
        }

        // Guard: estrutura que PARECE uma tool-call vazada, em formato que nenhum dos
        // reconhecedores do sistema aceita. Ver looksLikeLeakedToolCall() para o contrato —
        // em particular, isto NÃO valida nem habilita a execução de nada.
        const leaked = this.attemptJsonParse(trimmed);
        if (leaked !== null && this.looksLikeLeakedToolCall(leaked)) {
            log.warn(`[PROTOCOL] 🔄 Semantic recovery — leaked tool-call structure detected (${trimmed.length} chars) — forcing recovery`);
            return {
                type: 'planning',
                content: trimmed,
                isComplete: false,
                confidence: 'low',
                reasoningRequired: true,
                evaluation: {
                    is_complete: false,
                    confidence: 'low',
                    reason: 'Protocol violation: content has leaked tool-call structure outside the NewClaw protocol — recovery required.',
                },
                metadata: {
                    protocolViolation: true,
                    rawContentLength: trimmed.length,
                    recoveryNeeded: true,
                },
            };
        }

        // Issue 060: o tamanho só decide quando o provedor não registrou se a geração terminou.
        // Achado real (06/10/2026, goal_1791302526056_qofd0): o modelo respondeu "3" — correto e
        // completo — e o limiar de tamanho o tratou como fragmento; o AgentLoop girou até cair
        // na mensagem padrão de falha. Fragmento de timeout é fato do provedor, não do comprimento.
        const generationComplete = interrupted === false
            || (interrupted === undefined && trimmed.length >= MIN_FINAL_ANSWER_LENGTH);
        if (generationComplete && !this.hasNativeToolCallStructure(trimmed)) {
            log.warn(`[PROTOCOL] 🔄 Semantic recovery — plain-text (${trimmed.length} chars, interrupted=${interrupted ?? 'not_reported'}) treated as final_answer`);
            return {
                type: 'final_answer',
                content: trimmed,
                isComplete: true,
                confidence: 'low',
                evaluation: {
                    is_complete: true,
                    confidence: 'low',
                    reason: 'Protocol violation: unstructured content from a completed generation recovered as final answer.',
                },
                metadata: {
                    protocolViolation: true,
                    rawContentLength: trimmed.length,
                    recoveryNeeded: false,
                },
            };
        }

        log.warn(`[PROTOCOL] 🔄 Semantic recovery — wrapping unstructured content as 'planning' with isComplete=false (interrupted=${interrupted ?? 'not_reported'}, ${trimmed.length} chars)`);
        return {
            type: 'planning',
            content: trimmed,
            isComplete: false,
            confidence: 'low',
            reasoningRequired: true,
            evaluation: {
                is_complete: false,
                confidence: 'low',
                reason: 'Protocol violation: response not in structured format. Recovery required.',
            },
            metadata: {
                protocolViolation: true,
                rawContentLength: trimmed.length,
                recoveryNeeded: true,
            },
        };
    }
}