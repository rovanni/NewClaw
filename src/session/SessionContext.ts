/**
 * SessionContext — Builds LLM context from session transcript + memory (v3)
 * 
 * REFACTORED: Uses ContextBudget for modular context assembly.
 * Each context block is now a separate system message with its own budget.
 * No more monolithic concatenation.
 * 
 * Pipeline (order matters!):
 * 1. System prompt (identity + skills) — separate system message
 * 2. State block (short system info) — separate system message
 * 3. Memory summary (compact top-K) — separate system message
 * 4. Checkpoint summary (structured system role)
 * 5. Recent transcript messages (linear replay, budgeted)
 * 6. Current user message
 */

import { SessionManager, SessionKey } from './SessionManager';
import { ContextBuilder } from '../loop/ContextBuilder';
import { MemoryManager } from '../memory/MemoryManager';
import { ContextBudget, ContextBlock, DEFAULT_BUDGET, type MensagemAtual } from '../loop/ContextBudget';
import { PARTE_DE_ENTRADA_DA_JANELA } from '../core/providerTypes';
import { mensagemNoLimite } from '../shared/orcamentoDeTexto';
import { LLMMessage } from '../core/ProviderFactory';
import { createLogger } from '../shared/AppLogger';
import { pedidoFalado } from '../channels/ChannelAdapter';
import { REGRA_DA_RESPOSTA_FALADA } from '../loop/agentPrompts';
import { composeSessionKey } from './SessionKeyFactory';
import { blocoDosResultadosGuardados } from '../memory/ResultadosDeFerramenta';
import { passoDoTurno } from '../shared/turnCancellation';
import { orcamentoDoHistorico, type JanelaMedida } from './orcamentoDoHistorico';
const log = createLogger('SessionContext');

export interface SessionContextResult {
    messages: LLMMessage[];
    stats: {
        fromCheckpoint: boolean;
        checkpointSeq?: number;
        recentMessages: number;
        totalTranscriptEntries: number;
        semanticContextUsed: boolean;
        tokenEstimate: number;
        budgetUsed: number;
        budgetMax: number;
    };
}

export class SessionContext {
    private sessionManager: SessionManager;
    private contextBuilder: ContextBuilder;
    private budgetConfig?: Partial<typeof DEFAULT_BUDGET>;
    /** ADR-059: só para as preferências salvas, fixas no começo; o resto da memória vem por `memory_search`. */
    private memory: MemoryManager;

    constructor(sessionManager: SessionManager, memory: MemoryManager, budgetConfig?: Partial<typeof DEFAULT_BUDGET>) {
        this.sessionManager = sessionManager;
        this.contextBuilder = new ContextBuilder(memory);
        this.memory = memory;
        this.budgetConfig = budgetConfig;
    }

    /** Expose the SessionManager so callers (e.g. AgentLoop) can record tool calls to the transcript. */
    getSessionManager(): SessionManager { return this.sessionManager; }

    /** Expose the ContextBuilder so callers (e.g. AgentLoop) can read post-build metadata. */
    getContextBuilder(): ContextBuilder { return this.contextBuilder; }

    /**
     * O teto total do contexto. Janela medida maior que o padrão (`num_ctx` − reserva): a parte de entrada dela, menos as
     * ferramentas. Antes valia sempre o padrão: um modelo de nuvem com janela de 1.048.576 tokens tinha o contexto cortado em
     * 28.768, e a conversa era a primeira a sair (23/12/2026: 6 de 1.100 montagens, histórico enviado de 0 a 143 tokens).
     * Janela menor ou igual: o padrão, como sempre — com a reserva fixa de 4.000, uma janela de 8.192 deixaria 4.192 de entrada
     * e o corte tiraria o histórico que a compactação acabou de garantir (ADR-051, S514-9); quem guarda a janela pequena é o
     * AgentLoop (`capacidadeDeContexto`).
     */
    private tetoTotal(janela: JanelaMedida | undefined, caracteresDasFerramentas: number): { maxCtx?: number; reservedForResponse?: number } {
        if (!janela) return {};
        const { maxCtx, reservedForResponse } = { ...DEFAULT_BUDGET, ...this.budgetConfig };
        const entrada = Math.floor(janela.tokens * PARTE_DE_ENTRADA_DA_JANELA) - Math.ceil(caracteresDasFerramentas / 3);
        return entrada > maxCtx - reservedForResponse ? { maxCtx: janela.tokens, reservedForResponse: janela.tokens - entrada } : {};
    }

    /**
     * Build the complete context for an LLM call using ContextBudget.
     * 
     * Each context source is a SEPARATE system message — no concatenation.
     * Budget is enforced per-block to prevent context overflow.
     */
    async buildLLMMessages(
        key: SessionKey,
        systemPrompt: string,
        currentMessage: MensagemAtual,
        skillsBlock?: string,
        contextTier?: import('../loop/ContextBuilder').ContextTier,
        channelMetadata?: Record<string, unknown>,
        /** ADR-051: a janela MEDIDA do modelo deste turno (ProviderFactory.janelaMedida); ausente = não medida. */
        janelaDoModelo?: JanelaMedida,
        /** ADR-059: a lista de títulos das skills (montada pelo AgentLoop, que tem o SkillLoader); vai fixa no começo. */
        indiceDeSkills?: string,
        /** O tamanho das definições das ferramentas, que vão em toda chamada junto com as mensagens. */
        caracteresDasFerramentas = 0,
    ): Promise<SessionContextResult> {
        // ADR-051 — o histórico literal do turno: 25% da janela medida (teto e piso no .env). O que passa disso vai para o
        // resumo ANTES de montar o contexto, com a mesma conta do histórico, então nada fica entre os dois.
        const orcamento = orcamentoDoHistorico(janelaDoModelo);
        const compactacao = await this.sessionManager.compactarParaCaber(key, orcamento);
        const budget = new ContextBudget({
            ...this.budgetConfig,
            ...this.tetoTotal(janelaDoModelo, caracteresDasFerramentas),
            historyMaxTokens: orcamento.tokens,
            maxHistoryMessages: undefined,
        });
        const stats = {
            fromCheckpoint: false,
            checkpointSeq: undefined as number | undefined,
            recentMessages: 0,
            totalTranscriptEntries: 0,
            semanticContextUsed: false,
            tokenEstimate: 0,
            budgetUsed: 0,
            budgetMax: budget.maxInputTokens
        };

        // 1. Get session transcript
        const { messages: transcriptMessages } = await this.sessionManager.buildContext(key, systemPrompt);
        const transcript = await this.sessionManager.getOrCreateSession(key);
        const transcriptStats = transcript.getStats();
        stats.totalTranscriptEntries = transcriptStats.totalEntries;

        // 2. Get checkpoint summary (compact)
        const checkpointSummary = this.sessionManager.getCheckpointSummary(key);
        if (checkpointSummary) {
            stats.fromCheckpoint = true;
        } else if (stats.totalTranscriptEntries > 50) {
            log.warn(`SessionContext: no checkpoint for session with ${stats.totalTranscriptEntries} entries — historical context may be missing`);
        }

        // 3. ADR-059 (decisão da operadora, 17/12/2026): a memória NÃO entra mais sozinha. Antes, `contextBuilder.buildContext`
        // buscava nós sobre o texto do turno e mandava ~850 tokens em toda volta — na semana de 11 a 17/12, com
        // contaminationRatio >= 0,5 em 60 de 88 turnos (cronograma acadêmico e CVE no health-check do Navidrome). Agora o
        // agente busca com `memory_search` quando precisar, vê títulos e abre o que escolher. Ficam fixas no começo só as
        // preferências salvas (D1-a), no mesmo formato de sempre (`ContextBuilder.blocoDePreferencias`).
        let preferencesBlock = '';
        try {
            preferencesBlock = ContextBuilder.blocoDePreferencias(
                this.memory.getPreferences().map(p => ({ nome: p.name, texto: p.content })),
                Math.floor((this.budgetConfig?.memoryMaxTokens ?? DEFAULT_BUDGET.memoryMaxTokens) * 3.5));
        } catch (err) {
            log.warn(`SessionContext: preferências não lidas (segue sem elas): ${err}`);
        }
        stats.semanticContextUsed = false;

        // 4. Build state block (short, essential info)
        const now = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'full', timeStyle: 'short' });
        let stateBlock = `[ESTADO]\nData: ${now}`;

        // BUG REAL (auditoria 11/07/2026): TelegramAdapter captura ctx.message.reply_to_message
        // (o usuário respondeu citando uma mensagem específica do bot) em metadata.quotedText,
        // mas deliberadamente NÃO embute no texto da mensagem — comentário original em
        // TelegramAdapter.ts explica que isso evitaria interferir na detecção de intenção (ex:
        // texto citado contendo "Executar comando" sendo lido como novo goal), assumindo que "o
        // histórico de sessão já contém a mensagem anterior do bot, então o LLM tem contexto".
        // Só que quotedText nunca era lido em NENHUM outro lugar do código — o sinal mais
        // confiável de a que o usuário está se referindo (a própria API do Telegram, não
        // inferência) era descartado, e a suposição de que o histórico bastava falha quando
        // compressão de sessão (ver maybeCompress) apaga justamente a mensagem citada do
        // contexto. Injetado aqui — DEPOIS da classificação de intenção (UnifiedIntentRouter/
        // GoalExtractor já rodaram antes de buildLLMMessages ser chamado, ver AgentLoop.run) —
        // preserva a preocupação original (não interfere na classificação) e ainda assim entrega
        // o sinal ao LLM na geração da resposta final.
        const quotedText = channelMetadata?.quotedText as string | undefined;
        if (quotedText) {
            stateBlock += `\n\n[MENSAGEM RESPONDIDA]\nO usuário respondeu diretamente a esta mensagem sua (recurso de reply do Telegram):\n"${mensagemNoLimite(quotedText, 500)}"\nUse isso para entender a que "isso"/"aquilo"/referências vagas na mensagem atual se referem.`;
        }

        // ADR-048: pedido falado → a regra da resposta para o ouvido. Também depois da classificação, como o quotedText: só
        // muda como a resposta é escrita, nunca se o turno vira conversa ou objetivo.
        if (pedidoFalado(channelMetadata)) {
            stateBlock += `\n\n${REGRA_DA_RESPOSTA_FALADA}`;
        }

        const activeFiles = this.sessionManager.getActiveFilesBlock(key);
        if (activeFiles) {
            stateBlock += `\n\n${activeFiles}`;
        }

        const deliveredArtifacts = this.sessionManager.getDeliveredArtifactsBlock(key);
        if (deliveredArtifacts) {
            stateBlock += `\n\n${deliveredArtifacts}`;
        }

        // A mensagem deste turno já foi gravada na conversa e entra de novo no fim, como mensagem atual: aqui ela sai do histórico.
        // Repetida, o modelo lia dois pedidos iguais ("o pedido apareceu duas vezes", execução real de 24/12/2026).
        const conversa = transcriptMessages.filter(e => e.role === 'user' || e.role === 'assistant');
        const ultima = conversa.at(-1);
        if (ultima?.role === 'user' && ultima.content === currentMessage) conversa.pop();

        // 5. Build context using ContextBudget (modular, budgeted)
        const blocks: ContextBlock[] = budget.buildMessages({
            systemPrompt,
            preferencesBlock: preferencesBlock || undefined,
            skillsIndexBlock: indiceDeSkills || undefined,
            stateBlock,
            resultadosBlock: blocoDosResultadosGuardados(composeSessionKey(key), passoDoTurno()?.goalId) || undefined,
            skillsBlock: skillsBlock ? `[HABILIDADES]\n${skillsBlock}` : undefined,
            checkpointBlock: checkpointSummary || undefined,
            recentMessages: conversa.map(e => ({ role: e.role, content: e.content })),
            currentUserMessage: currentMessage
        });

        // 6. Convert to LLMMessage format
        const llmMessages: LLMMessage[] = blocks.map(b => ({
            role: b.role as 'system' | 'user' | 'assistant',
            content: b.content
        }));

        // 7. Calculate stats
        stats.recentMessages = conversa.length;
        stats.tokenEstimate = blocks.reduce((sum, b) => sum + estimateTokens(b.content), 0);
        stats.budgetUsed = stats.tokenEstimate;

        log.info(`SessionContext: ${stats.tokenEstimate} tokens / ${stats.budgetMax} max, ${stats.recentMessages} recent msgs, memory=${stats.semanticContextUsed}, checkpoint=${stats.fromCheckpoint}`);

        // [HISTORICO] — as métricas do histórico (ADR-051): janela, orçamento, o que foi enviado, resumo e compactações.
        // Só as mensagens da conversa: o aviso de corte (role system, mesma prioridade) não é histórico.
        const tokensDoHistorico = blocks.filter(b => b.priority === 3 && b.role !== 'system').reduce((n, b) => n + estimateTokens(b.content), 0);
        const tokensDoResumo = checkpointSummary ? estimateTokens(checkpointSummary) : 0;
        log.info(
            `[HISTORICO] janela=${orcamento.janela ?? 'nao_medida'} orcamento=${orcamento.tokens} apos_compactar=${orcamento.aposCompactar} ` +
            `enviado=${tokensDoHistorico} ocupacao=${Math.round((tokensDoHistorico / orcamento.tokens) * 100)}% ` +
            `msgs=${stats.recentMessages} resumo=${tokensDoResumo} compactou=${compactacao.resumidas} ` +
            `compactacoes_na_sessao=${transcriptStats.checkpointCount ?? 0}` +
            (compactacao.falhou ? ` falha_do_resumo="${compactacao.falhou}"` : '') + ` origem="${orcamento.origem}"`
        );

        // [FINAL-CONTEXT] — auditoria do contexto final enviado ao LLM
        // ADR-059: o único bloco de memória que entra sozinho é o das preferências (o prompt-mestre também cita "[MEMÓRIA").
        const memBlock = blocks.find(b => b.content.startsWith(ContextBuilder.CABECALHO_PREFERENCIAS));
        if (memBlock) {
            const memChars = memBlock.content.length;
            // Verificar se termos de alto risco aparecem no bloco de memória — mesma feature de
            // diagnóstico/auditoria de ContextBuilder.ts, mesma env var (configurável por
            // instalação em vez de hardcoded: projeto open source, termos pessoais sensíveis
            // não pertencem ao repositório público).
            const RISK_TERMS = (process.env.CONTAMINATION_WATCH_TERMS || '')
                .toLowerCase().split(',').map(t => t.trim()).filter(Boolean);
            const found = RISK_TERMS.filter(t => memBlock.content.toLowerCase().includes(t));
            log.info(
                `[FINAL-CONTEXT] memBlock_chars=${memChars} riskTerms=[${found.join(',') || 'none'}] ` +
                `total_blocks=${blocks.length} total_tokens=${stats.tokenEstimate}`
            );
        }

        return { messages: llmMessages, stats };
    }

    /**
     * Record a complete interaction cycle in the transcript.
     */
    async recordExchange(
        key: SessionKey,
        userMessage: string,
        assistantMessage: string,
        meta?: {
            model?: string;
            tokens?: number;
            tools_used?: string[];
            duration_ms?: number;
        }
    ): Promise<void> {
        await this.sessionManager.recordUserMessage(key, userMessage, meta ? { model: meta.model } : undefined);
        await this.sessionManager.recordAssistantMessage(key, assistantMessage, meta ? {
            model: meta.model,
            tokens: meta.tokens,
            tools_used: meta.tools_used,
            duration_ms: meta.duration_ms
        } : undefined);
    }
}

// Re-export for compatibility
function estimateTokens(text: string): number {
    if (!text) return 0;
    const codeRatio = (text.match(/[{}()[\]:;,=<>\/]/g) || []).length / text.length;
    const charsPerToken = 3 + (1 - codeRatio) * 0.5;
    return Math.ceil(text.length / charsPerToken);
}