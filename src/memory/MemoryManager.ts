/**
 * MemoryManager — Facade de persistência do NewClaw
 *
 * Delega para módulos especializados:
 *   memorySchema.ts        — schema SQLite + migrations
 *   conversationRepository — CRUD de conversas e mensagens
 *   graphRepository        — nós, arestas, ontologia, bootstrap
 *   snapshotRepository     — snapshots e métricas históricas
 *   semanticSearch (inline) — embeddings e busca semântica
 */

import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { createLogger } from '../shared/AppLogger';
import { errorMessage } from '../shared/errors';
import { AttentionLayer } from './AttentionLayer';
import { AttentionFeedback } from './AttentionFeedback';
import { MemoryFacade, SqliteMemoryFacade } from './MemoryFacade';
import { ConfidenceClassifier } from '../core/ConfidenceClassifier';

import { initializeSchema } from './memorySchema';
import { MultiLayerRetriever } from './MultiLayerRetriever';
import * as conv from './conversationRepository';
import * as graph from './graphRepository';
import * as snap from './snapshotRepository';
import { DashboardMemoryRepository } from '../dashboard/DashboardMemoryRepository';
import type { ResponseAttachment } from '../channels/ChannelAdapter';
import { MemoryGraphRepository } from './MemoryGraphRepository';
import { EmbeddingService, modeloDeEmbedding } from './EmbeddingService';
import { ClassificationMemory } from './ClassificationMemory';
import { DecisionMemory } from './DecisionMemory';
import { DomainSummaryService } from './DomainSummaryService';
import { EpisodicMemoryService } from './EpisodicMemoryService';
import { CognitiveReflectionEngine } from './CognitiveReflectionEngine';
import { TemporalLayer } from './TemporalLayer';
import { ProceduralMemoryService } from './ProceduralMemoryService';
import { classifyDomain } from './DomainRegistry';
import { CognitiveMemoryIndex } from './CognitiveMemoryIndex';

export type { Message, Conversation, MemoryNode, MemoryEdge } from './memoryTypes';

/**
 * Uma linha da "memória do pedido" para quem decide (LLM): nome, conteúdo e a confiança registrada — como dado, com o que ela
 * significa, para o modelo ponderar em vez de um corte numérico decidir por ele. Fonte única dos dois consumidores
 * (validação de suficiência e resolução de parâmetro do fast path).
 */
export function descreverNoDaMemoria(n: { name: string; content: string; confidence?: number | null }): string {
    const confianca = typeof n.confidence === 'number' ? ` (confiança registrada ${Math.round(n.confidence * 100)}% — diminui com o tempo sem uso)` : '';
    return `• ${n.name}${confianca}: ${n.content}`;
}

const log = createLogger('Memorymanager');

export class MemoryManager {
    private db: Database.Database;
    private attentionLayer: AttentionLayer | null = null;
    private attentionFeedback: AttentionFeedback | null = null;
    private facade: MemoryFacade | null = null;
    private dashboardRepo: DashboardMemoryRepository | null = null;
    private graphRepo: MemoryGraphRepository | null = null;
    private embeddingServiceInstance: EmbeddingService | null = null;
    private classificationMemoryInstance: ClassificationMemory | null = null;
    private decisionMemoryInstance: DecisionMemory | null = null;
    private domainSummaryServiceInstance: DomainSummaryService | null = null;
    private episodicMemoryServiceInstance: EpisodicMemoryService | null = null;
    private cognitiveReflectionEngineInstance: CognitiveReflectionEngine | null = null;
    private temporalLayerInstance: TemporalLayer | null = null;
    private proceduralMemoryInstance: ProceduralMemoryService | null = null;
    private classifier: ConfidenceClassifier;
    private inverseRelations: Record<string, string> = {};
    private ollamaUrl: string;

    // Re-export ontology so external code (e.g. dashboard) can still access them
    static readonly NODE_TYPES = graph.NODE_TYPES;
    static readonly RELATION_ONTOLOGY = graph.RELATION_ONTOLOGY;

    /**
     * @internal — uso restrito a src/memory/ e testes.
     * Componentes externos devem usar getFacade() ou getGraphRepository().
     */
    getDatabase(): Database.Database { return this.db; }

    getFacade(): MemoryFacade {
        if (!this.facade) this.facade = new SqliteMemoryFacade(this.db, this);
        return this.facade;
    }

    getDashboardRepository(): DashboardMemoryRepository {
        if (!this.dashboardRepo) this.dashboardRepo = new DashboardMemoryRepository(this.db);
        return this.dashboardRepo;
    }

    getGraphRepository(): MemoryGraphRepository {
        if (!this.graphRepo) this.graphRepo = new MemoryGraphRepository(this.db);
        return this.graphRepo;
    }

    getEmbeddingService(): EmbeddingService {
        // Com o endereço do Ollama configurado — antes caía sempre no padrão do construtor (localhost:11434), e quem usa o
        // Ollama em outra máquina nunca tinha embeddings, mesmo com o modelo escolhido.
        if (!this.embeddingServiceInstance) this.embeddingServiceInstance = new EmbeddingService(this.db, this.ollamaUrl);
        return this.embeddingServiceInstance;
    }

    getClassificationMemory(): ClassificationMemory {
        if (!this.classificationMemoryInstance) this.classificationMemoryInstance = new ClassificationMemory(this.db);
        return this.classificationMemoryInstance;
    }

    getDecisionMemory(): DecisionMemory {
        if (!this.decisionMemoryInstance) this.decisionMemoryInstance = new DecisionMemory(this.db);
        return this.decisionMemoryInstance;
    }

    getDomainSummaryService(): DomainSummaryService {
        if (!this.domainSummaryServiceInstance) this.domainSummaryServiceInstance = new DomainSummaryService(this.db);
        return this.domainSummaryServiceInstance;
    }

    getTemporalLayer(): TemporalLayer {
        if (!this.temporalLayerInstance) this.temporalLayerInstance = new TemporalLayer(this.db);
        return this.temporalLayerInstance;
    }

    getProceduralMemory(): ProceduralMemoryService {
        if (!this.proceduralMemoryInstance)
            this.proceduralMemoryInstance = new ProceduralMemoryService(this.db);
        return this.proceduralMemoryInstance;
    }

    getEpisodicMemoryService(): EpisodicMemoryService {
        if (!this.episodicMemoryServiceInstance)
            this.episodicMemoryServiceInstance = new EpisodicMemoryService(this.db);
        return this.episodicMemoryServiceInstance;
    }

    getCognitiveReflectionEngine(): CognitiveReflectionEngine {
        if (!this.cognitiveReflectionEngineInstance)
            this.cognitiveReflectionEngineInstance = new CognitiveReflectionEngine(this.db);
        return this.cognitiveReflectionEngineInstance;
    }

    getOllamaUrl(): string { return this.ollamaUrl; }

    constructor(dbOrPath: string | Database.Database = './data/newclaw.db', ollamaUrl: string = process.env.OLLAMA_URL || 'http://localhost:11434') {
        this.ollamaUrl = ollamaUrl;
        if (typeof dbOrPath === 'string') {
            const dir = path.dirname(dbOrPath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            this.db = new Database(dbOrPath);
            this.db.pragma('journal_mode = DELETE');
            this.db.pragma('synchronous = NORMAL');
            this.db.pragma('busy_timeout = 5000');
        } else {
            this.db = dbOrPath;
            this.db.pragma('busy_timeout = 5000');
        }
        this.classifier = new ConfidenceClassifier();
        try { this.attentionLayer = new AttentionLayer(this.db); } catch (e) { log.warn('init_failed', 'AttentionLayer init failed', { error: String(e) }); }
        try { this.attentionFeedback = new AttentionFeedback(this.db); } catch (e) { log.warn('init_failed', 'AttentionFeedback init failed', { error: String(e) }); }

        this.inverseRelations = initializeSchema(this.db);
        this.incrementBootCount();
        graph.bootstrapCoreGraph(this.db, this.classifier);
        setImmediate(() => this.backfillMissingDomains());
        setImmediate(() => this.warmUpCognitiveIndex());
    }

    private backfillMissingDomains(): void {
        try {
            const nodes = this.db.prepare(`
                SELECT id, name, content FROM memory_nodes
                WHERE (domain IS NULL OR domain = '')
                  AND type NOT IN ('identity', 'domain')
                  AND id NOT LIKE 'core_%'
                  AND id NOT LIKE 'domain_%'
                  AND id NOT LIKE 'time_%'
                  AND id NOT LIKE 'user_identity%'
                LIMIT 200
            `).all() as Array<{ id: string; name: string; content: string }>;

            if (nodes.length === 0) return;

            const stmt = this.db.prepare('UPDATE memory_nodes SET domain = ? WHERE id = ?');
            let tagged = 0;
            for (const node of nodes) {
                const result = classifyDomain(`${node.name} ${node.content || ''}`);
                if (result && result.confidence >= 0.55) {
                    stmt.run(result.domainId, node.id);
                    tagged++;
                }
            }
            if (tagged > 0) log.info(`[DomainBackfill] Tagged ${tagged}/${nodes.length} nodes with cognitive domains`);
        } catch (e) {
            log.warn(`[DomainBackfill] Failed: ${String(e)}`);
        }
    }

    /**
     * Indexa nós ainda não presentes em memory_index.
     * Executado via setImmediate no startup — não bloqueia a inicialização.
     *
     * Cobre dois cenários:
     *   1. Primeira instalação — nenhum nó ainda indexado
     *   2. Restore de backup — banco tem nós mas índice foi perdido/zerado
     *
     * Controle de volume: env COGNITIVE_INDEX_WARMUP_LIMIT (padrão 1000).
     */
    private warmUpCognitiveIndex(): void {
        try {
            const index = new CognitiveMemoryIndex(this.db);

            const { unindexed, total } = this.db.prepare(`
                SELECT
                    COUNT(*) AS total,
                    COUNT(*) FILTER (
                        WHERE id NOT IN (SELECT node_id FROM memory_index)
                    ) AS unindexed
                FROM memory_nodes
                WHERE lifecycle_state NOT IN ('EXPIRED', 'SUMMARIZED')
            `).get() as { unindexed: number; total: number };

            if (unindexed === 0) {
                log.info(`[CognitiveIndex] warm-up skipped — all ${total} nodes already indexed`);
                return;
            }

            log.info(`[CognitiveIndex] warm-up starting — unindexed=${unindexed} total=${total}`);
            const limit = parseInt(process.env.COGNITIVE_INDEX_WARMUP_LIMIT ?? '1000', 10);
            const built = index.rebuildRecent(limit);
            log.info(`[CognitiveIndex] warm-up complete — built=${built} limit=${limit}`);
        } catch (e) {
            log.warn(`[CognitiveIndex] warm-up failed: ${String(e)}`);
        }
    }

    // ── Lifecycle ──────────────────────────────────────────────────────────────

    private incrementBootCount(): void {
        const key = 'boot_count';
        const current = this.db.prepare('SELECT value FROM memory WHERE key = ?').get(key) as { value: string } | undefined;
        const newValue = (parseInt(current?.value || '0') + 1).toString();
        this.db.prepare('INSERT OR REPLACE INTO memory (key, value, category) VALUES (?, ?, ?)').run(key, newValue, 'system');
    }

    public incrementInteractionCount(): void {
        const key = 'interaction_count';
        const current = this.db.prepare('SELECT value FROM memory WHERE key = ?').get(key) as { value: string } | undefined;
        const newValue = (parseInt(current?.value || '0') + 1).toString();
        this.db.prepare('INSERT OR REPLACE INTO memory (key, value, category) VALUES (?, ?, ?)').run(key, newValue, 'system');
        this.db.prepare('INSERT OR REPLACE INTO memory (key, value, category) VALUES (?, ?, ?)').run('last_active', new Date().toISOString(), 'system');
        this.refreshHeartbeatNode();
    }

    private refreshHeartbeatNode(): void {
        const boot = this.getSetting('boot_count') || '0';
        const interactions = this.getSetting('interaction_count') || '0';
        const last = this.getSetting('last_active') || 'Never';
        this.addNode({
            id: 'core_heartbeat',
            type: 'fact',
            name: 'HEARTBEAT',
            content: `Estado do sistema: Boot #${boot}, Interações: ${interactions}, Última atividade: ${last}.`
        });
    }

    close(): void {
        this.attentionFeedback?.stopBackgroundJobs();
        this.db.close();
    }

    // ── Settings ───────────────────────────────────────────────────────────────

    getSetting(key: string): string | null {
        try {
            const row = this.db.prepare('SELECT value FROM memory WHERE key = ?').get(key) as { value: string } | undefined;
            return row?.value ?? null;
        } catch { return null; }
    }

    setSetting(key: string, value: string, category: string = 'system'): void {
        this.db.prepare('INSERT OR REPLACE INTO memory (key, value, category) VALUES (?, ?, ?)').run(key, value, category);
    }

    // ── User Profile ───────────────────────────────────────────────────────────

    getUserProfile(userId: string): { name: string; language_preference: string; response_style: string; expertise: string } | null {
        try {
            return this.db.prepare(
                'SELECT name, language_preference, response_style, expertise FROM user_profile WHERE user_id = ?'
            ).get(userId) as { name: string; language_preference: string; response_style: string; expertise: string } | null;
        } catch { return null; }
    }

    setUserName(userId: string, name: string): void {
        this.db.prepare('UPDATE user_profile SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?').run(name, userId);
        this.addNode({ id: 'user_identity', type: 'identity', name, content: `Nome oficial: ${name}`, confidence: 1.0 });
        try {
            this.addEdge('core_user', 'user_identity', 'has_identity', 1.0, 1.0);
        } catch (e) {
            log.warn('bootstrap_edge_failed', errorMessage(e), { from: 'core_user', to: 'user_identity' });
        }
    }

    // ── Conversations ──────────────────────────────────────────────────────────

    getOrCreateConversation(userId: string): string {
        return conv.getOrCreateConversation(this.db, userId);
    }

    createNewConversation(userId: string): string {
        return conv.createNewConversation(this.db, userId);
    }

    addMessage(conversationId: string, role: 'user' | 'assistant' | 'system' | 'tool', content: string, attachments?: ResponseAttachment[]): void {
        conv.addMessage(this.db, conversationId, role, content, attachments);
        if (role === 'user') this.incrementInteractionCount();
    }

    getRecentMessages(conversationId: string, limit: number = 5) {
        return conv.getRecentMessages(this.db, conversationId, limit);
    }

    /** ADR-045 — mensagens gravadas desta conversa que casam com a busca (inclusive as que saíram do contexto). */
    searchMessages(conversationId: string, query: string, limit: number = 12) {
        return conv.searchMessages(this.db, conversationId, query, limit);
    }

    // ── Graph: Nodes ───────────────────────────────────────────────────────────

    addNode(node: import('./memoryTypes').MemoryNode, source: string = 'unknown'): void {
        const isNew = !this.db.prepare('SELECT 1 FROM memory_nodes WHERE id = ?').get(node.id);
        graph.addNode(this.db, this.classifier, node, source);
        log.info(isNew ? 'node_added' : 'node_updated', source, { nodeId: node.id, type: node.type });
        if (isNew && source !== 'bootstrap'
            && !node.id.startsWith('core_')
            && !node.id.startsWith('domain_')
            && !node.id.startsWith('time_')) {
            this.getTemporalLayer().attachNode(node.id);
            const domainResult = classifyDomain(`${node.name} ${node.content || ''}`);
            if (domainResult && domainResult.confidence >= 0.65) {
                this.getFacade().setNodeDomain(node.id, domainResult.domainId);
            }
        }
    }

    getNode(id: string): import('./memoryTypes').MemoryNode | undefined {
        return graph.getNode(this.db, id);
    }

    /**
     * Nós cujo NOME é exatamente este texto (sem diferenciar maiúsculas ASCII, sem espaços nas pontas). As ferramentas
     * mostram ao modelo o nome do nó, não o id (memory_search, contexto) — e o modelo passa o nome onde se pede o id
     * (VPS, 16/11/2026). Igualdade exata, nunca semelhança: quem decide entre parecidos é o agente.
     */
    getNodesByName(name: string): import('./memoryTypes').MemoryNode[] {
        const alvo = name.trim();
        if (!alvo) return [];
        return this.db.prepare(`SELECT * FROM memory_nodes WHERE TRIM(name) = ? COLLATE NOCASE ORDER BY id`)
            .all(alvo) as import('./memoryTypes').MemoryNode[];
    }

    getNodesByType(type: import('./memoryTypes').MemoryNode['type']): import('./memoryTypes').MemoryNode[] {
        return graph.getNodesByType(this.db, type);
    }

    searchNodes(query: string, limit: number = 10): import('./memoryTypes').MemoryNode[] {
        return graph.searchNodes(this.db, query, limit);
    }

    // ── Graph: Edges ───────────────────────────────────────────────────────────

    /** Devolve a relação gravada (pode ser a de reserva, quando a pedida não vale para os tipos dos nós). */
    addEdge(from: string, to: string, relation: string, weight: number = 1.0, confidence: number = 1.0): string {
        return graph.addEdge(this.db, from, to, relation, weight, confidence);
    }

    addEdgeWithInverse(from: string, to: string, relation: string, weight: number = 1.0, confidence: number = 1.0): string[] {
        return graph.addEdgeWithInverse(this.db, from, to, relation, weight, confidence, this.inverseRelations);
    }

    getInverseRelationMap(): Record<string, string> {
        return { ...this.inverseRelations };
    }

    getRelatedNodes(nodeId: string, relation?: string): import('./memoryTypes').MemoryNode[] {
        return graph.getRelatedNodes(this.db, nodeId, relation);
    }

    // ── Graph: High-level helpers ──────────────────────────────────────────────

    getIdentity(): import('./memoryTypes').MemoryNode | undefined { return graph.getNode(this.db, 'core_identity'); }
    setIdentity(name: string, content: string): void { this.addNode({ id: 'core_identity', type: 'identity', name, content }); }
    /**
     * Preferências salvas do usuário que valem agora: `preference` e `trait` ATIVOS. Fonte única (campanha 069,
     * 09/10/2026) para quem precisa delas — o bloco de memória do agente, a classificação do pedido e a resolução
     * de parâmetro faltante. Antes, cada um escolhia "as relevantes" por coincidência de palavras, e "Vai chover
     * amanhã?" não via "Clima padrão: <cidade>" (sem palavra em comum). Quem decide se uma preferência se aplica
     * ao pedido é o LLM, que recebe todas.
     */
    getPreferences(): import('./memoryTypes').MemoryNode[] {
        return this.db.prepare(
            `SELECT * FROM memory_nodes WHERE type IN ('preference', 'trait') AND (lifecycle_state IS NULL OR lifecycle_state = 'ACTIVE') ORDER BY updated_at DESC, id`
        ).all() as import('./memoryTypes').MemoryNode[];
    }
    /**
     * Nós de memória ativos mais próximos de um texto (o pedido do usuário), sem as preferências — que já vêm inteiras
     * de getPreferences(). Fonte única (ADR-015) para quem precisa da "memória do pedido": a validação de suficiência
     * e a resolução de parâmetro do fast path. Ordem = a da busca; filtro só do estado do nó (ativo), nunca de relevância
     * nem de confiança — quem decide se serve é o LLM que recebe, com a confiança como dado (`descreverNoDaMemoria`).
     *
     * Havia um corte `confidence >= 0.60`. A confiança DECAI com o tempo sem uso (MemoryGovernor.decayAllConfidences): em
     * 21/10/2026, 71 de 80 nós ativos da produção estavam abaixo de 0,60, e a validação de suficiência recebeu a memória
     * VAZIA em 46 de 63 chamadas — perguntou duas vezes "qual e-mail você usa?" com os 4 nós do e-mail achados pela busca e
     * descartados (0,50–0,58).
     */
    memoriaProximaDoPedido(texto: string, limite = 5): Array<{ id: string; name: string; content: string; confidence: number | null }> {
        const preferencias = new Set(this.getPreferences().map(p => p.id));
        const candidatos = new MultiLayerRetriever(this.db).retrieve(texto, [])
            .filter(c => !preferencias.has(c.nodeId)).slice(0, limite);
        if (candidatos.length === 0) return [];
        const linhas = this.db.prepare(`
            SELECT id, name, content, confidence FROM memory_nodes
            WHERE id IN (${candidatos.map(() => '?').join(',')})
              AND (lifecycle_state IS NULL OR lifecycle_state = 'ACTIVE')
        `).all(...candidatos.map(c => c.nodeId)) as Array<{ id: string; name: string; content: string; confidence: number | null }>;
        const ordem = new Map(candidatos.map((c, i) => [c.nodeId, i]));
        return linhas.sort((a, b) => (ordem.get(a.id) ?? 0) - (ordem.get(b.id) ?? 0));
    }

    addPreference(name: string, content: string): void { this.addNode({ id: `pref_${name}`, type: 'preference', name, content }); }

    getContext(maxChars: number = 1500): string {
        const ctx = graph.getContext(this.db);
        return ctx.length > maxChars ? ctx.substring(0, maxChars) + '...[truncado]' : ctx;
    }

    // ── Keyword Search (no embeddings) ────────────────────────────────────────

    /**
     * Fast synchronous text search using SQL LIKE — no embedding generation.
     * All provided terms are OR-combined against the content column.
     * Excludes EXPIRED/SUMMARIZED/ARCHIVED nodes.
     */
    keywordSearch(terms: string[], limit = 5): import('./memoryTypes').MemoryNode[] {
        if (terms.length === 0) return [];
        try {
            const conditions = terms.map(() => 'content LIKE ?').join(' OR ');
            const params: unknown[] = [...terms.map(t => `%${t}%`), limit];
            return this.db.prepare(`
                SELECT * FROM memory_nodes
                WHERE (lifecycle_state IS NULL OR lifecycle_state NOT IN ('EXPIRED', 'SUMMARIZED', 'ARCHIVED'))
                AND (${conditions})
                ORDER BY confidence DESC, weight DESC
                LIMIT ?
            `).all(...params) as import('./memoryTypes').MemoryNode[];
        } catch {
            return [];
        }
    }

    // ── Semantic Search ────────────────────────────────────────────────────────

    /**
     * Combina busca semântica (embedding) com busca lexical (nome+conteúdo, FTS5/LIKE) — nunca
     * uma como fallback condicional da outra. Achado real (15/08/2026): com o gate antigo
     * ("só busca texto se embedding trouxe menos que `limit`"), uma query como "posição do
     * usuário em River" enchia a cota de `limit` resultados com ruído semântico (score ≥0.3, mas
     * irrelevante — ex: "agent_state", disciplinas de computação) ANTES de a busca textual rodar,
     * escondendo por completo um nó cujo NOME literalmente continha "RIVER". A busca por
     * nome/conteúdo (`searchNodes`, FTS5 sobre `name, content, type`) já cobre título e conteúdo
     * corretamente — o bug nunca foi "não procura no título", foi "não chega a procurar".
     *
     * Não é decisão semântica (Regra 10): combinar dois mecanismos de recuperação determinísticos
     * (similaridade de vetor, correspondência textual) e ordenar por score é comparação numérica
     * objetiva — a interpretação de QUAL resultado responde à pergunta continua sendo do LLM que
     * consome a saída desta tool, não desta função.
     */
    async semanticSearch(query: string, limit: number = 5): Promise<Array<import('./memoryTypes').MemoryNode & { score: number }>> {
        const results: Array<import('./memoryTypes').MemoryNode & { score: number }> = [];
        const foundIds = new Set<string>();

        const queryEmbedding = await this.generateEmbedding(query);
        if (queryEmbedding) {
            const rows = this.db.prepare('SELECT node_id, embedding FROM memory_embeddings').all() as Array<{ node_id: string; embedding: Buffer }>;
            if (rows.length > 0) {
                const queryVec = new Float64Array(queryEmbedding);
                const scored = rows.map(row => ({
                    nodeId: row.node_id,
                    score: this.cosineSimilarity(queryVec, new Float64Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 8))
                })).sort((a, b) => b.score - a.score);

                for (const item of scored) {
                    if (item.score < 0.3 || results.length >= limit) break;
                    const node = this.getNode(item.nodeId);
                    if (node && node.lifecycle_state !== 'SUMMARIZED' && node.lifecycle_state !== 'EXPIRED') {
                        results.push({ ...node, score: item.score });
                        foundIds.add(item.nodeId);
                    }
                }
            }
        }

        // SEMPRE roda — não gated por "results.length < limit". Um match textual exato no
        // nome/conteúdo é evidência tão forte quanto (ou mais forte que) similaridade de vetor
        // marginal, e não pode ser silenciosamente descartado só porque a cota já foi preenchida
        // por ruído semântico.
        for (const node of this.searchNodes(query, limit)) {
            if (!foundIds.has(node.id) && node.lifecycle_state !== 'SUMMARIZED' && node.lifecycle_state !== 'EXPIRED') {
                results.push({ ...node, score: 0.4 });
                foundIds.add(node.id);
            }
        }

        results.sort((a, b) => b.score - a.score);
        return results.slice(0, limit);
    }

    async semanticSearchWithAttention(
        query: string,
        limit: number = 5
    ): Promise<Array<import('./memoryTypes').MemoryNode & { score: number; attentionScore?: number }>> {
        const embeddingResults: Array<{ nodeId: string; score: number }> = [];
        const queryEmbedding = await this.generateEmbedding(query);

        if (queryEmbedding) {
            const rows = this.db.prepare('SELECT node_id, embedding FROM memory_embeddings').all() as Array<{ node_id: string; embedding: Buffer }>;
            if (rows.length > 0) {
                const queryVec = new Float64Array(queryEmbedding);
                for (const row of rows) {
                    const nodeVec = new Float64Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 8);
                    const similarity = this.cosineSimilarity(queryVec, nodeVec);
                    if (similarity >= 0.25) embeddingResults.push({ nodeId: row.node_id, score: similarity });
                }
            }
        }

        if (this.attentionLayer) {
            const attentionResults = this.attentionLayer.searchWithAttention(embeddingResults, limit);
            const results: Array<import('./memoryTypes').MemoryNode & { score: number; attentionScore: number }> = [];
            for (const ar of attentionResults) {
                const node = this.getNode(ar.nodeId);
                if (node) results.push({ ...node, score: ar.attentionScore, attentionScore: ar.attentionScore });
            }
            this.attentionLayer.touchNodes(results.map(r => r.id));
            this.attentionFeedback?.recordCoUsage(results.map(r => r.id));
            return results;
        }

        return this.semanticSearch(query, limit);
    }

    getAttentionFeedback(): AttentionFeedback | null { return this.attentionFeedback; }
    getAttentionLayer(): AttentionLayer | null { return this.attentionLayer; }

    private async generateEmbedding(text: string): Promise<Float64Array | null> {
        if (!modeloDeEmbedding()) return null;   // nenhum modelo de embedding escolhido (EMBED_MODEL)
        try {
            const response = await fetch(`${this.ollamaUrl}/api/embeddings`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: modeloDeEmbedding(), prompt: text })
            });
            if (!response.ok) return null;
            const data = await response.json() as { embedding?: number[] };
            if (!data.embedding) return null;
            return new Float64Array(data.embedding);
        } catch { return null; }
    }

    private cosineSimilarity(a: Float64Array, b: Float64Array): number {
        let dot = 0, normA = 0, normB = 0;
        const len = Math.min(a.length, b.length);
        for (let i = 0; i < len; i++) { dot += a[i] * b[i]; normA += a[i] * a[i]; normB += b[i] * b[i]; }
        const denom = Math.sqrt(normA) * Math.sqrt(normB);
        return denom === 0 ? 0 : dot / denom;
    }

    // ── Metrics & Snapshots ────────────────────────────────────────────────────

    recordMetricsSnapshot(): number { return snap.recordMetricsSnapshot(this.db); }
    createSnapshot(label?: string): string { return snap.createSnapshot(this.db, label); }
    listSnapshots(): Omit<import('./memoryTypes').SnapshotRow, 'snapshot_data'>[] { return snap.listSnapshots(this.db); }
    restoreSnapshot(id: string): boolean { return snap.restoreSnapshot(this.db, id); }
    deleteSnapshot(id: string): boolean { return snap.deleteSnapshot(this.db, id); }

    // ── Agent Trace ────────────────────────────────────────────────────────────

    public saveTrace(trace: {
        id: string;
        conversation_id?: string;
        correlation_id?: string;
        step: number;
        decision?: string;
        tool?: string;
        input?: string;
        output?: string;
        provider?: string;
        duration_ms?: number;
    }): void {
        try {
            this.db.prepare(`
                INSERT INTO agent_traces (id, conversation_id, correlation_id, step, decision, tool, input, output, provider, duration_ms)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                trace.id,
                trace.conversation_id || null,
                trace.correlation_id || null,
                trace.step,
                trace.decision || null,
                trace.tool || null,
                trace.input || null,
                trace.output || null,
                trace.provider || null,
                trace.duration_ms || null
            );
        } catch (e) {
            log.error('save_trace_failed', errorMessage(e));
        }
    }
}
