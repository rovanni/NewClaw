/**
 * SessionManager — Manages isolated sessions per channel + user (v2)
 * 
 * Production-grade session management with:
 * - Mutex per session (prevents concurrent JSONL corruption)
 * - Compression by the measured context window of the turn's model (ADR-051, compactarParaCaber)
 * - Checkpoint as structured system role (not loose text)
 * - /clear creates new session instead of destroying history
 * - Observability logging
 */

import { MemoryManager } from '../memory/MemoryManager';
import type { ResponseAttachment } from '../channels/ChannelAdapter';
import type { MemoryFacade } from '../memory/MemoryFacade';
import { SessionTranscript, TranscriptEntry, TranscriptMeta } from './SessionTranscript';
import { composeSessionKey } from './SessionKeyFactory';
import { ContextCompressor } from '../loop/ContextCompressor';
import { DEFAULT_BUDGET, tokensNoHistorico } from '../loop/ContextBuilder';
import { orcamentoDoHistorico, type OrcamentoDoHistorico } from './orcamentoDoHistorico';
import { ProviderFactory } from '../core/ProviderFactory';
import type { CMIEngine } from '../memory/conversational/CMIEngine';
import fs from 'fs';
import { createLogger } from '../shared/AppLogger';
import { semSigilosos } from '../shared/argumentosDaChamada';
import { AsyncLocalStorage } from 'async_hooks';
const log = createLogger('Sessionmanager');

/**
 * Estimate token count for a string.
 * Portuguese text uses more tokens than English (accents, longer words).
 * Code/JSON has higher token density due to punctuation.
 * Heuristic: ~3.5 chars/token for pt-BR text, ~3 for code/JSON.
 */
export function estimateTokens(text: string): number {
    if (!text) return 0;
    const codeRatio = (text.match(/[{}()[\]:;,=<>\/]/g) || []).length / text.length;
    // Code-heavy content: ~3 chars/token
    // Pure text (pt-BR): ~3.5 chars/token
    // Mixed: interpolate
    const charsPerToken = 3 + (1 - codeRatio) * 0.5;
    return Math.ceil(text.length / charsPerToken);
}

export interface SessionKey {
    channel: string;
    userId: string;
}

/**
 * ADR-051: saíram `maxUncompressedMessages` (10), `maxContextMessages` (6) e `maxUncompressedTokens` (2.500) — números fixos,
 * iguais para qualquer modelo, que não batiam com o que o histórico mostrava. Quando compactar e quanto guardar vêm agora do
 * orçamento do histórico do modelo do turno (`orcamentoDoHistorico`), passado a `compactarParaCaber`.
 */
export interface SessionConfig {
    transcriptDir: string;
    compressionModel?: string;
    /** Recorte de cada mensagem no histórico — o mesmo do ContextBudget (DEFAULT_BUDGET.maxMessageChars). */
    maxMessageChars: number;
}

/** O que `compactarParaCaber` fez — vai para o log [HISTORICO] do SessionContext. */
export interface RelatorioDaCompactacao {
    /** Tokens da conversa literal antes de compactar. */
    tokensAntes: number;
    /** Tokens da conversa literal que ficaram. */
    tokensDepois: number;
    /** Mensagens absorvidas pelo resumo agora (0 = não compactou). */
    resumidas: number;
    /** O resumo falhou: nada foi descartado, a próxima mensagem tenta de novo. */
    falhou?: string;
}

export interface CompressionCheckpoint {
    seq: number;
    summary: string;
    originalCount: number;
    compressedAt: string;
    model?: string;
    tokenEstimate: number;
}

const DEFAULT_CONFIG: SessionConfig = {
    transcriptDir: './data/sessions',
    maxMessageChars: DEFAULT_BUDGET.maxMessageChars,
};

export class SessionManager {
    private static readonly lockStorage = new AsyncLocalStorage<Set<string>>();
    private config: SessionConfig;
    private memory: MemoryManager;
    private memoryFacade: MemoryFacade;
    private sessions: Map<string, SessionTranscript> = new Map();
    private sessionMutexes: Map<string, Promise<void>> = new Map();
    private compressionCheckpoints: Map<string, CompressionCheckpoint> = new Map();
    private lastActivity: Map<string, number> = new Map();
    private contextCompressor: ContextCompressor | null = null;
    
    // Rastreamento de arquivos ativos por sessão (para manter no contexto mesmo após compressão)
    private activeFiles: Map<string, Set<string>> = new Map();

    // Artefatos entregues via send_document — sobrevivem à compressão de sessão
    private deliveredArtifacts: Map<string, Array<{ path: string; name: string; deliveredAt: string }>> = new Map();

    // Goals ativos por sessão — usado para telemetria de compressão concorrente
    private activeGoals: Map<string, string> = new Map();

    // Contadores de ferramentas por turno de AgentLoop — base para validação estrutural de CR#2
    private turnToolCounts: Map<string, { reads: number; writes: number; edits: number }> = new Map();

    // CMI — injetado opcionalmente após construção
    private cmiEngine: CMIEngine | null = null;

    constructor(config: Partial<SessionConfig>, memory: MemoryManager, providerFactory?: ProviderFactory) {
        this.config = { ...DEFAULT_CONFIG, ...config };
        this.memory = memory;
        this.memoryFacade = memory.getFacade();

        fs.mkdirSync(this.config.transcriptDir, { recursive: true });
        this.loadCheckpoints();

        if (providerFactory) {
            this.contextCompressor = new ContextCompressor(providerFactory);
        }
    }

    /**
     * Mutex-protected operation per session key.
     * Prevents concurrent writes to the same JSONL.
     * Includes timeout protection against deadlocks (45s).
     * Fully re-entrant via AsyncLocalStorage.
     */
    public async withMutex<T>(sid: string, fn: () => Promise<T>): Promise<T> {
        const activeLocks = SessionManager.lockStorage.getStore();
        if (activeLocks?.has(sid)) {
            return fn();
        }

        const current = this.sessionMutexes.get(sid) || Promise.resolve();
        const { promise: next, resolve } = Promise.withResolvers<void>();
        this.sessionMutexes.set(sid, next);

        this.lastActivity.set(sid, Date.now());
        const waitStart = Date.now();

        const mutexTimeout = new Promise<void>((_, reject) => {
            setTimeout(() => reject(new Error(`Mutex timeout for ${sid} after 45s`)), 45_000);
        });

        try {
            await Promise.race([current, mutexTimeout]);
            const waitMs = Date.now() - waitStart;
            if (waitMs > 200) log.warn('mutex_contention', `[MUTEX] sid=${sid} waited=${waitMs}ms for previous operation`);
        } catch (err) {
            resolve!();
            setTimeout(() => {
                if (this.sessionMutexes.get(sid) === next) {
                    this.sessionMutexes.delete(sid);
                }
            }, 60_000);
            throw err;
        }

        const opStart = Date.now();
        try {
            return await SessionManager.lockStorage.run(
                new Set([...(activeLocks || []), sid]),
                () => fn()
            );
        } finally {
            const opMs = Date.now() - opStart;
            if (opMs > 2000) log.warn('mutex_held_long', `[MUTEX] sid=${sid} held=${opMs}ms`);
            resolve!();
            setTimeout(() => {
                if (this.sessionMutexes.get(sid) === next) {
                    this.sessionMutexes.delete(sid);
                }
            }, 60_000);
        }
    }

    /**
     * Cleanup inactive sessions from memory.
     * Prevents memory leak in multi-user environments.
     */
    public async cleanupInactiveSessions(maxAgeMs: number = 900_000): Promise<number> {
        const now = Date.now();
        const toDelete: string[] = [];

        for (const [sid, lastSeen] of this.lastActivity.entries()) {
            if (now - lastSeen > maxAgeMs) {
                toDelete.push(sid);
            }
        }

        let count = 0;
        for (const sid of toDelete) {
            const transcript = this.sessions.get(sid);
            if (transcript) {
                await transcript.close();
                this.sessions.delete(sid);
                this.sessionMutexes.delete(sid);
                this.compressionCheckpoints.delete(sid);
                this.lastActivity.delete(sid);
                this.activeFiles.delete(sid);
                this.deliveredArtifacts.delete(sid);
                this.activeGoals.delete(sid);
                this.turnToolCounts.delete(sid);
                count++;
            }
        }
        if (count > 0) log.info(`Cleaned up ${count} inactive sessions from memory.`);
        return count;
    }

    private sessionKey(key: SessionKey): string {
        return composeSessionKey(key);
    }

    private conversationId(key: SessionKey): string {
        return this.sessionKey(key);
    }

    async getOrCreateSession(key: SessionKey): Promise<SessionTranscript> {
        const sid = this.sessionKey(key);
        if (this.sessions.has(sid)) return this.sessions.get(sid)!;

        const transcript = new SessionTranscript(this.config.transcriptDir, sid);
        await transcript.init();
        this.sessions.set(sid, transcript);
        // Ensure conversation exists in DB before any addMessage calls
        this.ensureConversation(key);
        return transcript;
    }

        async recordUserMessage(key: SessionKey, content: string, meta?: TranscriptMeta): Promise<number> {
        const sid = this.sessionKey(key);
        // ADR-051: a compactação saiu daqui. Aqui o modelo do turno ainda não é conhecido (o roteador vem depois); ela roda em
        // SessionContext.buildLLMMessages, com o orçamento da janela medida desse modelo.
        return this.withMutex(sid, async () => {
            const transcript = await this.getOrCreateSession(key);
            const seq = await transcript.appendAsync('user', content, meta);
            this.ensureConversation(key);
            this.memory.addMessage(this.conversationId(key), 'user', content);
            log.info(`${sid} user seq=${seq} len=${content.length}`);
            // CMI: fire-and-forget, nunca bloqueia o response
            const entry: TranscriptEntry = { ts: new Date().toISOString(), seq, role: 'user', content, meta };
            this.cmiEngine?.feedEntry(sid, entry).catch(() => {});
            return seq;
        });
    }

    async recordAssistantMessage(key: SessionKey, content: string, meta?: TranscriptMeta, attachments?: ResponseAttachment[]): Promise<number> {
        const sid = this.sessionKey(key);
        return this.withMutex(sid, async () => {
            const transcript = await this.getOrCreateSession(key);
            const seq = await transcript.appendAsync('assistant', content, meta);
            this.ensureConversation(key);
            this.memory.addMessage(this.conversationId(key), 'assistant', content, attachments);
            log.info(`${sid} assistant seq=${seq} len=${content.length} tokens≈${Math.round(estimateTokens(content))}`);
            // CMI: fire-and-forget
            const entry: TranscriptEntry = { ts: new Date().toISOString(), seq, role: 'assistant', content, meta };
            this.cmiEngine?.feedEntry(sid, entry).catch(() => {});
            return seq;
        });
    }

    /**
     * A última fala do assistente, se foi ela a última mensagem da conversa — o contexto que o cofre usa para reconhecer uma
     * senha respondida sozinha (S460). Lê do banco: vale também depois de reiniciar o processo.
     */
    /**
     * ADR-033 §4: o cliente do contrato do turno gravado na primeira mensagem da conversa que o trouxe (`meta.cliente`).
     * Só informativo. Lê a transcrição: depois de uma compactação, mensagens antigas podem ter saído, e então não se sabe.
     */
    async clienteDaConversa(key: SessionKey): Promise<string | undefined> {
        const transcript = await this.getOrCreateSession(key);
        const entradas = await transcript.replayMessages();
        return entradas.find(e => e.role === 'user' && typeof e.meta?.cliente === 'string')?.meta?.cliente;
    }

    /** Janela em que uma resposta isolada ainda conta como resposta direta ao último pedido do assistente (S460/S497). */
    static readonly JANELA_FALA_ANTERIOR_MS = 30 * 60 * 1000;

    ultimaFalaDoAssistente(key: SessionKey, agoraMs: number = Date.now()): string | null {
        const [ultima] = this.memory.getRecentMessages(this.conversationId(key), 1);
        if (!(ultima && ultima.role === 'assistant')) return null;
        if (ultima.created_at) {
            const iso = /(Z|[+-]\d\d:?\d\d)$/i.test(ultima.created_at)
                ? ultima.created_at
                : `${ultima.created_at.replace(' ', 'T')}Z`;
            const ts = Date.parse(iso);
            if (!Number.isNaN(ts) && agoraMs - ts > SessionManager.JANELA_FALA_ANTERIOR_MS) return null;
        }
        return ultima.content;
    }

    async recordSystemMessage(key: SessionKey, content: string, meta?: TranscriptMeta): Promise<number> {
        const sid = this.sessionKey(key);
        return this.withMutex(sid, async () => {
            const transcript = await this.getOrCreateSession(key);
            return transcript.appendAsync('system', content, meta);
        });
    }

    async recordToolMessage(key: SessionKey, content: string, meta?: TranscriptMeta): Promise<number> {
        const sid = this.sessionKey(key);
        return this.withMutex(sid, async () => {
            const transcript = await this.getOrCreateSession(key);
            return transcript.appendAsync('tool_result', content, meta);
        });
    }

    async recordToolCall(key: SessionKey, toolName: string, argumentos: string, meta?: TranscriptMeta): Promise<number> {
        const input = semSigilosos(toolName, argumentos);   // vai para o arquivo da sessão e para a memória da conversa
        const sid = this.sessionKey(key);
        return this.withMutex(sid, async () => {
            const transcript = await this.getOrCreateSession(key);

            // Contadores por turno de AgentLoop (para validação estrutural de steps de modificação)
            if (toolName === 'read' || toolName === 'write' || toolName === 'edit') {
                if (!this.turnToolCounts.has(sid)) {
                    this.turnToolCounts.set(sid, { reads: 0, writes: 0, edits: 0 });
                }
                const counts = this.turnToolCounts.get(sid)!;
                if (toolName === 'read')  counts.reads++;
                if (toolName === 'write') counts.writes++;
                if (toolName === 'edit')  counts.edits++;
            }

            // Track active files
            if (toolName === 'read' || toolName === 'write' || toolName === 'edit') {
                try {
                    const parsedArgs = JSON.parse(input);
                    if (parsedArgs.path) {
                        if (!this.activeFiles.has(sid)) {
                            this.activeFiles.set(sid, new Set());
                        }
                        this.activeFiles.get(sid)!.add(parsedArgs.path);

                        // Keep maximum of 10 recent files to avoid context bloat
                        if (this.activeFiles.get(sid)!.size > 10) {
                            const arr = Array.from(this.activeFiles.get(sid)!);
                            arr.shift(); // Remove oldest
                            this.activeFiles.set(sid, new Set(arr));
                        }
                    }
                } catch (e) {
                    // Ignore parse errors
                }
            }

            // Track delivered artifacts — sobrevivem à compressão de sessão
            if (toolName === 'send_document') {
                try {
                    const parsedArgs = JSON.parse(input);
                    const filePath = parsedArgs.file_path ?? parsedArgs.path;
                    if (filePath) {
                        if (!this.deliveredArtifacts.has(sid)) {
                            this.deliveredArtifacts.set(sid, []);
                        }
                        this.deliveredArtifacts.get(sid)!.push({
                            path: String(filePath),
                            name: String(filePath).split('/').pop() ?? String(filePath),
                            deliveredAt: new Date().toISOString(),
                        });
                    }
                } catch {
                    // Ignore parse errors
                }
            }
            
            const seq = await transcript.appendAsync('tool_call', `Tool: ${toolName}`, { ...meta, tool_name: toolName, tool_input: input });
            // CMI: registrar tool call (extrai tools_used e entity paths)
            const toolEntry: TranscriptEntry = {
                ts: new Date().toISOString(), seq, role: 'tool_call',
                content: `Tool: ${toolName}`, meta: { ...meta, tool_name: toolName, tool_input: input }
            };
            this.cmiEngine?.feedEntry(sid, toolEntry).catch(() => {});
            return seq;
        });
    }

    /**
     * Helper para injetar a lista de arquivos trabalhados recentemente no prompt.
     * Sobrevive à compressão do contexto.
     */
    getActiveFilesBlock(key: SessionKey): string | null {
        const sid = this.sessionKey(key);
        const files = this.activeFiles.get(sid);
        if (!files || files.size === 0) return null;

        const fileList = Array.from(files).map(f => `- ${f}`).join('\n');
        return `ARQUIVOS ATIVOS NESTA SESSÃO (que você manipulou recentemente):\n${fileList}`;
    }

    /**
     * Helper para injetar artefatos entregues via send_document no prompt.
     * Sobrevive à compressão do contexto — evita amnésia pós-compressão.
     */
    getDeliveredArtifactsBlock(key: SessionKey): string | null {
        const sid = this.sessionKey(key);
        const artifacts = this.deliveredArtifacts.get(sid);
        if (!artifacts || artifacts.length === 0) return null;

        const list = artifacts.map(a => `- ${a.path} (enviado em ${a.deliveredAt})`).join('\n');
        return `ARQUIVOS ENVIADOS AO USUÁRIO NESTA SESSÃO (use estes paths exatos ao referenciar esses arquivos):\n${list}`;
    }

    /**
     * Registra goal ativo para telemetria de compressão concorrente.
     * Chamado pelo GoalExecutionLoop no início de runLoop().
     */
    setActiveGoal(key: SessionKey, goalId: string): void {
        const sid = this.sessionKey(key);
        this.activeGoals.set(sid, goalId);
    }

    /**
     * Remove goal ativo ao final de runLoop().
     */
    clearActiveGoal(key: SessionKey): void {
        const sid = this.sessionKey(key);
        this.activeGoals.delete(sid);
    }

    /**
     * Reinicia os contadores de ferramentas para o turno atual.
     * Deve ser chamado pelo AgentLoop no início de cada turno (process()).
     */
    resetTurnToolCounts(key: SessionKey): void {
        const sid = this.sessionKey(key);
        this.turnToolCounts.set(sid, { reads: 0, writes: 0, edits: 0 });
    }

    /**
     * Retorna os contadores de ferramentas acumulados no turno atual.
     * Usado pelo GoalExecutionLoop para validar se um step de modificação
     * realmente executou write/edit (CR#2 — Sprint 3).
     */
    getTurnToolCounts(key: SessionKey): { reads: number; writes: number; edits: number } {
        const sid = this.sessionKey(key);
        return this.turnToolCounts.get(sid) ?? { reads: 0, writes: 0, edits: 0 };
    }

    async recordToolResult(key: SessionKey, toolName: string, result: string, success: boolean, durationMs?: number, meta?: TranscriptMeta): Promise<number> {
        const sid = this.sessionKey(key);
        return this.withMutex(sid, async () => {
            const transcript = await this.getOrCreateSession(key);
            const resultMeta = { ...meta, tool_name: toolName, tool_success: success, tool_duration_ms: durationMs, status: success ? 'success' as const : 'error' as const };
            const seq = await transcript.appendAsync('tool_result', result, resultMeta);
            // CMI: sinaliza conclusão de workflow para terminal tools
            const resultEntry: TranscriptEntry = {
                ts: new Date().toISOString(), seq, role: 'tool_result',
                content: result.slice(0, 200), meta: resultMeta
            };
            this.cmiEngine?.feedEntry(sid, resultEntry).catch(() => {});
            return seq;
        });
    }

    /**
     * Build context for LLM: checkpoint (structured) + recent messages.
     * Checkpoint is always injected as a system role message.
     */
    async buildContext(key: SessionKey, systemPrompt: string): Promise<{ messages: TranscriptEntry[]; contextString: string }> {
        const transcript = await this.getOrCreateSession(key);
        // Tudo depois do último resumo (sem resumo: a conversa inteira); o resumo entra como mensagem de sistema no
        // SessionContext. Antes, sem checkpoint, só as últimas 10 ENTRADAS — com chamadas e resultados de ferramenta no meio,
        // poucas mensagens de conversa, e as anteriores nem resumidas nem visíveis. Quanto disso vai ao modelo é do orçamento
        // do histórico; o que não cabe vai para o resumo (compactarParaCaber, ADR-051).
        const { entries: messages } = await transcript.getSinceCheckpoint();
        return { messages, contextString: systemPrompt };
    }

    /**
     * ADR-051 — mantém a conversa literal desde o último resumo dentro do orçamento do histórico do modelo do turno. Quando
     * passa de `orcamento.tokens`, as mensagens mais antigas vão para o resumo e fica literal o que cabe em
     * `orcamento.aposCompactar` (a mais recente sempre fica). A conta é a mesma do histórico que o agente recebe
     * (`tokensNoHistorico`), então nada fica entre os dois: o que não está no histórico está no resumo.
     *
     * O resumo incorpora o resumo anterior (antes, cada resumo novo apagava o anterior). A chamada de LLM roda FORA do mutex
     * da sessão (S100); só a gravação do checkpoint entra nele. Se o resumo falhar, nada é descartado: as mensagens continuam
     * literais (o histórico declara o que não coube) e a próxima mensagem tenta de novo.
     */
    async compactarParaCaber(key: SessionKey, orcamento: OrcamentoDoHistorico): Promise<RelatorioDaCompactacao> {
        const transcript = await this.getOrCreateSession(key);
        const sid = this.sessionKey(key);

        const { entries } = await transcript.getSinceCheckpoint();
        const conversa = entries.filter(e => e.role === 'user' || e.role === 'assistant');
        const tokens = conversa.map(e => tokensNoHistorico(e.content, this.config.maxMessageChars));
        const tokensAntes = tokens.reduce((a, b) => a + b, 0);
        if (tokensAntes <= orcamento.tokens) return { tokensAntes, tokensDepois: tokensAntes, resumidas: 0 };

        // Das mais novas para trás, o que cabe em aposCompactar; a mais recente sempre fica.
        let mantidas = 0;
        let tokensDepois = 0;
        for (let i = conversa.length - 1; i >= 0; i--) {
            if (mantidas > 0 && tokensDepois + tokens[i] > orcamento.aposCompactar) break;
            tokensDepois += tokens[i];
            mantidas++;
        }
        const aResumir = conversa.slice(0, conversa.length - mantidas);
        if (aResumir.length === 0) return { tokensAntes, tokensDepois: tokensAntes, resumidas: 0 };

        const activeGoalId = this.activeGoals.get(sid);
        if (activeGoalId) {
            log.warn(`[SESSION] compressDuringGoal=true sid=${sid} goalId=${activeGoalId} msgs=${conversa.length} tokens≈${tokensAntes}`);
        }
        log.info(`[COMPRESSION-START] sid=${sid} msgs=${conversa.length} tokens≈${tokensAntes} orcamento=${orcamento.tokens} ` +
            `resumir=${aResumir.length} manter=${mantidas} (LLM running outside lock)`);

        let summary: string;
        try {
            summary = await this.resumirEmPartes(sid, aResumir, orcamento.tokens);
        } catch (err) {
            const motivo = (err as Error)?.message || String(err);
            log.warn(`[COMPRESSION-FAILED] sid=${sid} motivo="${motivo}" — nada descartado; tenta de novo na próxima mensagem`);
            return { tokensAntes, tokensDepois: tokensAntes, resumidas: 0, falhou: motivo };
        }

        const checkpoint: CompressionCheckpoint = {
            seq: aResumir[aResumir.length - 1].seq,
            summary,
            originalCount: aResumir.length,
            compressedAt: new Date().toISOString(),
            model: this.config.compressionModel,
            tokenEstimate: tokensAntes,
        };
        await this.withMutex(sid, async () => {
            await this.applyCheckpoint(sid, await this.getOrCreateSession(key), checkpoint);
        });
        return { tokensAntes, tokensDepois, resumidas: aResumir.length };
    }

    /**
     * O resumo anterior com `mensagens` incorporadas, em partes de até `porParte` tokens (uma conversa longa sem resumo — por
     * exemplo, de antes desta mudança — não vai inteira numa chamada só). Sem LLM configurado: o resumo determinístico.
     */
    private async resumirEmPartes(sid: string, mensagens: TranscriptEntry[], orcamentoDoTurno: number): Promise<string> {
        // A parte também tem de caber no modelo que RESUME (o padrão), pela mesma regra do histórico aplicada à janela dele.
        const janelaDoResumidor = await this.contextCompressor?.janelaDoResumidor?.();
        const porParte = this.contextCompressor
            ? Math.min(orcamentoDoTurno, orcamentoDoHistorico(janelaDoResumidor).tokens)
            : orcamentoDoTurno;
        let resumo = this.compressionCheckpoints.get(sid)?.summary ?? null;
        let i = 0;
        let partes = 0;
        while (i < mensagens.length) {
            partes++;
            const parte: TranscriptEntry[] = [];
            let soma = 0;
            while (i < mensagens.length) {
                const t = tokensNoHistorico(mensagens[i].content, this.config.maxMessageChars);
                if (parte.length > 0 && soma + t > porParte) break;
                parte.push(mensagens[i]);
                soma += t;
                i++;
            }
            resumo = this.contextCompressor
                ? await this.contextCompressor.resumir(
                    resumo,
                    parte.map(e => ({ role: e.role as 'user' | 'assistant', content: e.content })),
                    this.config.maxMessageChars,
                )
                : this.fallbackSummary(resumo, parte, sid);
        }
        log.info(`[COMPRESSION-PARTES] sid=${sid} msgs=${mensagens.length} partes=${partes} por_parte=${porParte} ` +
            `janela_do_resumidor=${janelaDoResumidor?.tokens ?? 'nao_medida'}`);
        return resumo ?? '';
    }

    /**
     * Aplicação do Checkpoint — Executado dentro do lock do mutex.
     * Apenas persiste e anexa o checkpoint se ele for mais recente do que o já existente.
     */
    private async applyCheckpoint(sid: string, transcript: SessionTranscript, checkpoint: CompressionCheckpoint): Promise<void> {
        const currentCP = this.compressionCheckpoints.get(sid);
        if (currentCP && currentCP.seq >= checkpoint.seq) {
            log.info(`[COMPRESSION-SKIP] sid=${sid} checkpoint at seq=${checkpoint.seq} is outdated (current=${currentCP.seq})`);
            return;
        }

        this.compressionCheckpoints.set(sid, checkpoint);
        this.saveCheckpoint(sid, checkpoint);

        await transcript.appendAsync('checkpoint', checkpoint.summary, {
            checkpoint: true,
            compressed_up_to: checkpoint.seq
        });

        this.cmiEngine?.onCheckpointCreated(sid).catch(() => {});

        log.info(`[COMPRESSION-APPLIED] sid=${sid} seq=${checkpoint.seq} compressed=${checkpoint.originalCount}`);
    }

    /** Resumo determinístico (sem LLM configurado): o anterior mais os pedidos da parte nova, cada um recortado. */
    private fallbackSummary(anterior: string | null, messages: TranscriptEntry[], sid: string): string {
        const userMsgs = messages.filter(m => m.role === 'user')
            .map(m => `- ${m.content.slice(0, 150)}`).join('\n');
        const assistantCount = messages.filter(m => m.role === 'assistant').length;

        const artifacts = this.deliveredArtifacts.get(sid) ?? [];
        const artifactBlock = artifacts.length > 0
            ? `\nARTEFATOS ENVIADOS NESTA SESSÃO:\n${artifacts.map(a => `- ${a.name} (${a.deliveredAt})`).join('\n')}`
            : '';

        const atual = `Conversa anterior (${messages.length} msgs, ${assistantCount} respostas):\n${userMsgs}${artifactBlock}`;
        // Encadeado, cresceria a cada compactação; o bloco do resumo (truncateToTokens) corta o FIM, que é o mais novo. Aqui
        // o teto corta o COMEÇO (o mais antigo), declarando o corte.
        const junto = anterior ? `${anterior}\n${atual}` : atual;
        const teto = DEFAULT_BUDGET.resumoMaxTokens * 3;
        if (junto.length <= teto) return junto;
        const aviso = `[corte do sistema: ${junto.length - teto} caracteres mais antigos do resumo omitidos]\n`;
        return aviso + junto.slice(-(teto - aviso.length));
    }

    private ensureCheckpointSchema(): void {
        try {
            this.memoryFacade.ensureSessionCheckpointSchema();
        } catch (err) {
            log.warn('migration', 'Schema check failed', { error: String(err) });
        }
    }

    private saveCheckpoint(sid: string, checkpoint: CompressionCheckpoint): void {
        try {
            this.memoryFacade.saveSessionCheckpoint({
                session_id: sid,
                seq: checkpoint.seq,
                summary: checkpoint.summary,
                original_count: checkpoint.originalCount,
                compressed_at: checkpoint.compressedAt,
                model: checkpoint.model || null,
                token_estimate: checkpoint.tokenEstimate
            });
        } catch (err1) {
            try {
                this.ensureCheckpointSchema();
                this.memoryFacade.saveSessionCheckpoint({
                    session_id: sid,
                    seq: checkpoint.seq,
                    summary: checkpoint.summary,
                    original_count: checkpoint.originalCount,
                    compressed_at: checkpoint.compressedAt,
                    model: checkpoint.model || null,
                    token_estimate: checkpoint.tokenEstimate
                });
            } catch (err2) {
                log.warn('checkpoint_save_failed', 'Failed to save checkpoint', { error: String(err2) });
            }
        }
    }

    private loadCheckpoints(): void {
        try {
            const rows = this.memoryFacade.loadSessionCheckpoints();
            for (const row of rows) {
                this.compressionCheckpoints.set(row.session_id, {
                    seq: row.seq,
                    summary: row.summary,
                    originalCount: row.original_count,
                    compressedAt: row.compressed_at,
                    model: row.model || undefined,
                    tokenEstimate: row.token_estimate || 0
                });
            }
            log.info(`Loaded ${rows.length} checkpoints, ${this.sessions.size} active sessions`);
        } catch (err) {
            log.warn('Checkpoints will be created on first compress:', (err as Error).message);
        }
    }

    getActiveSessions(): string[] { return Array.from(this.sessions.keys()); }

    /**
     * Close session — creates new session on next message (preserves history).
     * /clear now creates a new session file instead of destroying history.
     */
    async closeSession(key: SessionKey): Promise<void> {
        const sid = this.sessionKey(key);
        const transcript = this.sessions.get(sid);
        if (transcript) {
            await transcript.close();
            this.sessions.delete(sid);
        }
        this.compressionCheckpoints.delete(sid);
        this.deliveredArtifacts.delete(sid);
        this.activeGoals.delete(sid);
        this.turnToolCounts.delete(sid);
    }

    async closeAll(): Promise<void> {
        for (const transcript of this.sessions.values()) {
            await transcript.close();
        }
        this.sessions.clear();
        this.sessionMutexes.clear();
        this.lastActivity.clear();
    }

    getSessionStats(key: SessionKey): { transcriptEntries: number; transcriptBytes: number; hasCheckpoint: boolean; lastActivity: string | null; checkpointCount: number } | null {
        const sid = this.sessionKey(key);
        const transcript = this.sessions.get(sid);
        if (!transcript) return null;

        const stats = transcript.getStats();
        const checkpoint = this.compressionCheckpoints.get(sid);

        return {
            transcriptEntries: stats.totalEntries,
            transcriptBytes: stats.totalBytes,
            hasCheckpoint: !!checkpoint,
            lastActivity: stats.lastTs,
            checkpointCount: stats.checkpointCount
        };
    }

    /**
     * Get checkpoint summary for a session (used by SessionContext to inject as system role).
     */
    getCheckpointSummary(key: SessionKey): string | null {
        const sid = this.sessionKey(key);
        return this.compressionCheckpoints.get(sid)?.summary || null;
    }

    getMemory(): MemoryManager { return this.memory; }
    getConfig(): SessionConfig { return { ...this.config }; }

    /** Injeta o CMIEngine. Chamado após construção para evitar dependência circular. */
    setCMIEngine(engine: CMIEngine): void {
        this.cmiEngine = engine;
        log.info('setCMIEngine', 'CMIEngine conectado ao SessionManager');
    }

    /**
     * Compact a session's JSONL by keeping only checkpoint + recent messages.
     * Writes a new .jsonl file and replaces the old one.
     * The old file is backed up as .jsonl.bak before compaction.
     * 
     * This prevents unbounded JSONL growth over time.
     */    async compactSession(key: SessionKey): Promise<{ before: number; after: number; saved: number }> {
        const sid = this.sessionKey(key);
        return this.withMutex(sid, async () => {
            const transcript = await this.getOrCreateSession(key);
            const stats = transcript.getStats();
            const before = stats.totalBytes;

            // Get checkpoint and recent messages to preserve
            const checkpoint = this.compressionCheckpoints.get(sid);
            const { entries } = await transcript.getSinceCheckpoint();

            if (!checkpoint && entries.length === 0) {
                return { before, after: before, saved: 0 };
            }

            // Build compact entries: checkpoint summary + recent messages, COM A NUMERAÇÃO ORIGINAL.
            // Antes, as entradas eram renumeradas a partir de 1 e o checkpoint gravava `compressed_up_to` na numeração
            // ANTIGA: na VPS (02/11/2026 09:43) o limite ficou 1614 num arquivo que ia até 104, getSinceCheckpoint()
            // passou a devolver nada e todo turno seguinte rodou com 0 mensagens recentes — o agente e o juiz de
            // suficiência sem a conversa (S468). O limite gravado é o fato observado aqui: tudo antes da primeira
            // entrada mantida está no resumo.
            const limite = (entries[0]?.seq ?? transcript.getSeq() + 1) - 1;
            const compactEntries: TranscriptEntry[] = [];
            if (checkpoint) {
                compactEntries.push({
                    ts: checkpoint.compressedAt,
                    seq: limite,
                    role: 'checkpoint',
                    content: checkpoint.summary,
                    meta: { checkpoint: true, compressed_up_to: limite }
                });
            }
            for (const entry of entries) {
                compactEntries.push(entry);
            }

            // Close current transcript, write compact, reinit
            await transcript.close();

            // Backup old file
            const fs = await import('fs');
            const oldPath = transcript.getFilePath();
            const bakPath = oldPath + '.bak';
            if (fs.existsSync(oldPath)) {
                fs.copyFileSync(oldPath, bakPath);
            }

            // Write compact JSONL
            const lines = compactEntries.map(e => JSON.stringify(e)).join('\n') + '\n';
            fs.writeFileSync(oldPath, lines, 'utf-8');

            // Delete index (will rebuild on next init)
            const idxPath = oldPath.replace('.jsonl', '.idx.json');
            if (fs.existsSync(idxPath)) {
                fs.unlinkSync(idxPath);
            }

            // Reinit transcript
            const newTranscript = new SessionTranscript(this.config.transcriptDir, sid);
            await newTranscript.init();
            this.sessions.set(sid, newTranscript);

            const afterStats = newTranscript.getStats();
            log.info(`Compacted ${sid}: ${before} -> ${afterStats.totalBytes} bytes (saved ${before - afterStats.totalBytes})`);

            return { before, after: afterStats.totalBytes, saved: before - afterStats.totalBytes };
        });
    }

    /**
     * Ensure conversation exists in MemoryManager DB.
     * addMessage has a FOREIGN KEY constraint — conversation_id must exist first.
     */
    /**
     * Garante que a linha da conversa existe NO BANCO. Idempotente (um SELECT por chamada).
     *
     * Roda antes de CADA gravação de mensagem, não só quando a sessão é criada em memória: a sessão em
     * cache sobrevive a uma exclusão da conversa (`DELETE /api/conversations`, "Limpar Histórico",
     * restauração de backup), e aí a próxima mensagem falhava com `FOREIGN KEY constraint failed`
     * ("Erro ao processar mensagem"). Achado em execução real (issue 048): a conversa criada às 22:37 foi
     * apagada pelo usuário no painel e a mensagem seguinte, no mesmo processo, foi perdida. Quem escreve
     * é quem precisa da precondição — garanti-la só na criação da sessão deixava a exigência longe do
     * ponto em que a falha acontece (`LOCALIDADE_DA_RECUPERACAO.md`).
     */
    private ensureConversation(key: SessionKey): void {
        const convId = this.conversationId(key);
        try {
            const created = this.memoryFacade.ensureConversation(convId, key.userId, key.channel);
            if (created) {
                log.info(`Created conversation: ${convId}`);
            }
        } catch (err) {
            // Conversation may already exist or table has different schema
            log.warn(`ensureConversation failed for ${convId}:`, (err as Error).message);
        }
    }
}
