/**
 * MemoryGovernor — Proactive memory governance engine
 * 
 * Implements the "system that unlearns" principle:
 * 1. Confidence decay (time-based + access-based)
 * 2. Conflict detection between facts
 * 3. Semantic garbage collection
 * 4. Usage feedback (reinforce useful, decay unused)
 * 5. Source classification (explicit vs inferred)
 */

import { MemoryManager, MemoryNode } from './MemoryManager';
import type { MemoryFacade } from './MemoryFacade';
import { DomainGravityService } from './DomainGravityService';
import { EpisodicMemoryService } from './EpisodicMemoryService';
import { CognitiveReflectionEngine } from './CognitiveReflectionEngine';
import { createLogger } from '../shared/AppLogger';
const log = createLogger('Memorygovernor');

export interface GovernorConfig {
    /** Confidence decay factor per day (e.g., 0.98 = 2% decay per day) */
    decayFactor: number;
    /** Minimum confidence before a node is garbage collected */
    minConfidence: number;
    /** Days without access before decay acceleration kicks in */
    staleAfterDays: number;
    /** Confidence boost when a fact is used in context and helps */
    usefulBoost: number;
    /** Confidence penalty when a fact is retrieved but not helpful */
    notUsefulPenalty: number;
    /** Maximum confidence ceiling — prevents runaway reinforcement loops */
    maxConfidence: number;
    /** Diminishing returns: each subsequent reinforcement gives less boost */
    diminishingReturns: boolean;
    /** Source types that are stronger */
    sourceWeights: Record<FactSource, number>;
    /** Node IDs that are protected from decay and GC */
    protectedNodes: string[];
    /** Archive instead of delete */
    archiveEnabled: boolean;
}

export type FactSource = 'explicit' | 'inferred' | 'system';

export type ConflictType = 'replace' | 'coexist' | 'uncertain';

export interface ConflictResult {
    nodeA: MemoryNode;
    nodeB: MemoryNode;
    conflictType: 'contradiction' | 'overlap' | 'duplicate';
    classification: ConflictType;
    resolution: 'replace' | 'reduce_confidence' | 'keep_both' | 'merge' | 'archive_older' | 'flag_uncertain';
    message: string;
}

export interface GovernorStats {
    nodesInspected: number;
    nodesDecayed: number;
    nodesGarbageCollected: number;
    nodesArchived: number;
    nodesExpired: number;
    ttlsAssigned: number;
    gravitiesDecayed: number;
    episodesClosed: number;
    reflectionsUpdated: number;
    conflictsDetected: number;
    conflictsResolved: number;
    factsReinforced: number;
    factsPenalized: number;
}

const DEFAULT_CONFIG: GovernorConfig = {
    decayFactor: 0.98,
    minConfidence: 0.3,
    staleAfterDays: 7,
    usefulBoost: 0.05,
    notUsefulPenalty: 0.02,
    maxConfidence: 0.95,
    diminishingReturns: true,
    sourceWeights: {
        explicit: 1.0,
        inferred: 0.6,
        system: 0.8
    },
    protectedNodes: ['core_user', 'core_soul', 'core_memory', 'core_tools', 'user_identity', 'user_expertise', 'user_goals'],
    archiveEnabled: true
};

export class MemoryGovernor {
    private memory: MemoryManager;
    private memoryFacade: MemoryFacade;
    private config: GovernorConfig;
    private accessLog: Map<string, { count: number; lastAccessed: Date; wasHelpful: boolean }> = new Map();
    private gravityServiceInstance: DomainGravityService | null = null;
    private episodicServiceInstance: EpisodicMemoryService | null = null;
    private reflectionEngineInstance: CognitiveReflectionEngine | null = null;

    constructor(memory: MemoryManager, config?: Partial<GovernorConfig>) {
        this.memory = memory;
        this.memoryFacade = memory.getFacade();
        this.config = { ...DEFAULT_CONFIG, ...config };
    }

    /**
     * Check if a node is protected from decay and garbage collection.
     * Protected: identity type, explicit protectedNodes list, core_* prefix,
     * user_* prefix, preference/trait types, and context nodes with core_ prefix.
     */
    private isProtectedNode(node: MemoryNode): boolean {
        if (node.type === 'identity') return true;
        if (this.config.protectedNodes.includes(node.id)) return true;
        if (node.id.startsWith('core_')) return true;
        if (node.id.startsWith('user_')) return true;
        if (node.type === 'preference' || node.type === 'trait') return true;
        return false;
    }

    /**
     * S590 (28/12/2026): o nó já arquivado fica como está. Sem isto, todo ciclo arquivava os mesmos de novo: na produção, 108
     * nós eram regravados a cada turno, o conflito já resolvido voltava, e o nó mantido ganhava
     * +0,1 de confiança por rodada. Também não decai: a confiança do arquivado é a marca dele, e zero viraria "sem valor".
     */
    private jaArquivado(node: MemoryNode): boolean {
        return String(node.metadata?.archived) === 'true' && (node.confidence ?? 1.0) < this.config.minConfidence;
    }

    private getGravityService(): DomainGravityService {
        if (!this.gravityServiceInstance) {
            this.gravityServiceInstance = new DomainGravityService(this.memory.getDatabase());
        }
        return this.gravityServiceInstance;
    }

    private getEpisodicService(): EpisodicMemoryService {
        if (!this.episodicServiceInstance) {
            this.episodicServiceInstance = this.memory.getEpisodicMemoryService();
        }
        return this.episodicServiceInstance;
    }

    private getReflectionEngine(): CognitiveReflectionEngine {
        if (!this.reflectionEngineInstance) {
            this.reflectionEngineInstance = this.memory.getCognitiveReflectionEngine();
        }
        return this.reflectionEngineInstance;
    }

    // ========================================================================
    // 1. CONFIDENCE DECAY
    // ========================================================================

    /**
     * Apply time-based confidence decay to all nodes.
     * Should run periodically (e.g., daily or on boot).
     * 
     * Rules:
     * - confidence *= decayFactor for each day since last update
     * - Extra decay if not accessed in staleAfterDays
     * - source type affects decay rate (inferred decays faster)
     */
    decayAllConfidences(): { decayed: number; total: number } {
        const now = new Date();
        let decayed = 0;
        const allNodes = this.getAllNodes();
        const total = allNodes.length;

        for (const node of allNodes) {
            // Skip protected nodes
            if (this.isProtectedNode(node) || this.jaArquivado(node)) continue;

            const lastUpdated = node.last_updated ? new Date(node.last_updated) : (node.created_at ? new Date(node.created_at) : now);
            const daysSinceUpdate = Math.max(0, (now.getTime() - lastUpdated.getTime()) / (1000 * 60 * 60 * 24));

            if (daysSinceUpdate < 1) continue; // Don't decay very recent nodes

            // Get source classification from metadata
            const source: FactSource = (node.metadata?.source as FactSource) || 'inferred';

            // Epistemic-aware decay rate:
            //   fact       → 0.995/day (~0.5% — essentially stable)
            //   belief     → config.decayFactor (~2%/day default)
            //   assumption → 0.95/day (~5%/day — fades quickly)
            const epistemicDecay =
                node.epistemic_status === 'fact'       ? 0.995 :
                node.epistemic_status === 'assumption' ? 0.95  :
                this.config.decayFactor;

            // Base decay: confidence * epistemicDecay^days
            let newConfidence = (node.confidence || 1.0) * Math.pow(epistemicDecay, daysSinceUpdate);

            // Accelerated decay for stale nodes (not accessed recently)
            const accessInfo = this.accessLog.get(node.id);
            if (!accessInfo && daysSinceUpdate > this.config.staleAfterDays) {
                // Not accessed at all — extra 50% decay (beliefs/assumptions only; facts are resilient)
                if (node.epistemic_status !== 'fact') newConfidence *= 0.5;
            } else if (accessInfo) {
                const daysSinceAccess = (now.getTime() - accessInfo.lastAccessed.getTime()) / (1000 * 60 * 60 * 24);
                if (daysSinceAccess > this.config.staleAfterDays) {
                    if (node.epistemic_status !== 'fact') newConfidence *= 0.7;
                }
            }

            // Legacy: inferred source still decays faster if no epistemic_status assigned yet
            if (!node.epistemic_status && source === 'inferred') {
                newConfidence *= 0.95;
            }

            // Clamp to [0, 1]
            newConfidence = Math.max(0, Math.min(1, newConfidence));

            // Only update if significant change
            if (Math.abs(newConfidence - (node.confidence || 1.0)) > 0.01) {
                this.memory.addNode({
                    ...node,
                    confidence: newConfidence,
                    weight: node.weight || 1.0,
                    last_updated: now.toISOString()
                });
                decayed++;
            }
        }

        log.info(`Confidence decay: ${decayed}/${total} nodes affected`);
        return { decayed, total };
    }

    // ========================================================================
    // 2. CONFLICT DETECTION
    // ========================================================================

    /**
     * Detect conflicts between facts in the graph.
     * 
     * Types:
     * - contradiction: same domain, opposite values (e.g., "prefiro Python" vs "prefiro C#")
     * - overlap: same domain, similar but different values
     * - duplicate: near-identical content
     */
    detectConflicts(): ConflictResult[] {
        const conflicts: ConflictResult[] = [];
        const allNodes = this.getAllNodes().filter(n => !this.jaArquivado(n));

        // Group by type for comparison
        const byType = new Map<string, MemoryNode[]>();
        for (const node of allNodes) {
            const group = byType.get(node.type) || [];
            group.push(node);
            byType.set(node.type, group);
        }

        // Check for conflicts within each type
        for (const [type, nodes] of byType) {
            if (type === 'identity') continue; // Identity conflicts are special

            for (let i = 0; i < nodes.length; i++) {
                for (let j = i + 1; j < nodes.length; j++) {
                    const a = nodes[i];
                    const b = nodes[j];
                    const conflict = this.analyzeConflict(a, b);
                    if (conflict) {
                        conflicts.push(conflict);
                    }
                }
            }
        }

        log.info(`Conflict detection: ${conflicts.length} conflicts found`);
        return conflicts;
    }

    private analyzeConflict(a: MemoryNode, b: MemoryNode): ConflictResult | null {
        // Check for same-domain preferences (contradiction)
        if (a.type === 'preference' && b.type === 'preference') {
            const domainA = this.extractDomain(a.name, a.content);
            const domainB = this.extractDomain(b.name, b.content);
            if (domainA && domainB && domainA === domainB) {
                // Same domain — check if values differ
                const valueA = this.extractValue(a.content);
                const valueB = this.extractValue(b.content);
                if (valueA && valueB && valueA !== valueB) {
                    // Classify conflict
                    const sourceA = (a.metadata?.source as FactSource) || 'inferred';
                    const sourceB = (b.metadata?.source as FactSource) || 'inferred';
                    const confA = a.confidence || 0.5;
                    const confB = b.confidence || 0.5;

                    let classification: ConflictType;
                    let resolution: ConflictResult['resolution'];

                    // Both explicit = genuine preference change → coexist
                    if (sourceA === 'explicit' && sourceB === 'explicit') {
                        classification = 'coexist';
                        resolution = 'keep_both';
                    }
                    // One explicit, one inferred = replace the inferred
                    else if (sourceA === 'explicit' || sourceB === 'explicit') {
                        classification = 'replace';
                        resolution = 'replace';
                    }
                    // Both inferred, similar confidence = uncertain
                    else if (Math.abs(confA - confB) < 0.2) {
                        classification = 'uncertain';
                        resolution = 'reduce_confidence';
                    }
                    // One clearly stronger = replace
                    else {
                        classification = 'replace';
                        resolution = 'replace';
                    }

                    return {
                        nodeA: a,
                        nodeB: b,
                        conflictType: 'contradiction',
                        classification,
                        resolution,
                        message: `Conflito de preferência: "${a.content}" vs "${b.content}" (${domainA}) [${classification}]`
                    };
                }
            }
        }

        // Check for duplicates (near-identical content)
        if (a.type === b.type && this.similarity(a.content, b.content) > 0.85) {
            return {
                nodeA: a,
                nodeB: b,
                conflictType: 'duplicate',
                classification: 'replace',
                resolution: 'merge',
                message: `Duplicata: "${a.name}" ≈ "${b.name}"`
            };
        }

        return null;
    }

    private extractDomain(name: string, content: string): string | null {
        // Extract preference domain: pref_python → python, "Prefiro Python" → language
        const nameMatch = name.match(/^pref_(\w+)/);
        if (nameMatch) return nameMatch[1];
        const contentMatch = content.toLowerCase();
        if (contentMatch.includes('linguagem') || contentMatch.includes('language')) return 'language';
        if (contentMatch.includes('framework') || contentMatch.includes('biblioteca')) return 'framework';
        if (contentMatch.includes('editor') || contentMatch.includes('ide')) return 'editor';
        if (contentMatch.includes('sistema') || contentMatch.includes('os')) return 'os';
        return name.replace(/^pref_/, '').split('_')[0] || null;
    }

    private extractValue(content: string): string | null {
        const match = content.match(/:\s*(.+)/);
        return match ? match[1].trim().toLowerCase() : null;
    }

    private similarity(a: string, b: string): number {
        // Simple Jaccard similarity on words
        const wordsA = new Set(a.toLowerCase().split(/\s+/));
        const wordsB = new Set(b.toLowerCase().split(/\s+/));
        const intersection = new Set([...wordsA].filter(w => wordsB.has(w)));
        const union = new Set([...wordsA, ...wordsB]);
        return union.size === 0 ? 0 : intersection.size / union.size;
    }

    /**
     * Resolve detected conflicts automatically.
     */
    resolveConflicts(conflicts: ConflictResult[]): { resolved: number; unresolved: number; archived: number } {
        let resolved = 0;
        let unresolved = 0;
        let archived = 0;

        for (const conflict of conflicts) {
            switch (conflict.resolution) {
                case 'replace': {
                    // Keep the higher-confidence one, archive the other
                    const [keep, remove] = (conflict.nodeA.confidence || 0) >= (conflict.nodeB.confidence || 0)
                        ? [conflict.nodeA, conflict.nodeB]
                        : [conflict.nodeB, conflict.nodeA];
                    
                    if (this.config.archiveEnabled) {
                        // Archive instead of delete
                        this.archiveNode(remove);
                        archived++;
                    } else {
                        // Just reduce confidence
                        this.memory.addNode({
                            ...remove,
                            confidence: Math.max(this.config.minConfidence, (remove.confidence || 0.5) * 0.5),
                            weight: (remove.weight || 1.0) * 0.5,
                            last_updated: new Date().toISOString(),
                            metadata: { ...remove.metadata, conflict_reduced: 'true' }
                        });
                    }
                    // Boost the kept one
                    this.memory.addNode({
                        ...keep,
                        confidence: Math.min(this.config.maxConfidence, (keep.confidence || 0.5) + 0.05),
                        last_updated: new Date().toISOString()
                    });
                    resolved++;
                    break;
                }
                case 'reduce_confidence': {
                    // Reduce confidence of both
                    for (const node of [conflict.nodeA, conflict.nodeB]) {
                        this.memory.addNode({
                            ...node,
                            confidence: Math.max(this.config.minConfidence, (node.confidence || 0.5) * 0.8),
                            weight: (node.weight || 1.0) * 0.8,
                            last_updated: new Date().toISOString(),
                            metadata: { ...node.metadata, conflict_detected: 'true' }
                        });
                    }
                    resolved++;
                    break;
                }
                case 'merge': {
                    // Keep the one with higher confidence, archive the other
                    const [keep, remove] = (conflict.nodeA.confidence || 0) >= (conflict.nodeB.confidence || 0)
                        ? [conflict.nodeA, conflict.nodeB]
                        : [conflict.nodeB, conflict.nodeA];
                    // Boost the kept one
                    this.memory.addNode({
                        ...keep,
                        confidence: Math.min(this.config.maxConfidence, (keep.confidence || 0.5) + 0.1),
                        weight: (keep.weight || 1.0) + 0.1,
                        last_updated: new Date().toISOString()
                    });
                    // Archive the duplicate
                    this.archiveNode(remove);
                    archived++;
                    resolved++;
                    break;
                }
                case 'keep_both':
                    // Both explicit — genuine preference change, coexist
                    // Slightly reduce both to signal uncertainty
                    for (const node of [conflict.nodeA, conflict.nodeB]) {
                        this.memory.addNode({
                            ...node,
                            confidence: Math.max(this.config.minConfidence, (node.confidence || 0.5) * 0.95),
                            metadata: { ...node.metadata, conflict_flag: 'explicit_both', coexists_with: conflict.nodeA.id === node.id ? conflict.nodeB.id : conflict.nodeA.id }
                        });
                    }
                    unresolved++;
                    break;
                case 'flag_uncertain':
                    // Both inferred with similar confidence — flag for review
                    for (const node of [conflict.nodeA, conflict.nodeB]) {
                        this.memory.addNode({
                            ...node,
                            metadata: { ...node.metadata, conflict_flag: 'uncertain', needs_review: 'true' }
                        });
                    }
                    unresolved++;
                    break;
                case 'archive_older':
                    // Archive the older one
                    const [_newer, older] = (conflict.nodeA.last_updated || '') >= (conflict.nodeB.last_updated || '')
                        ? [conflict.nodeA, conflict.nodeB]
                        : [conflict.nodeB, conflict.nodeA];
                    this.archiveNode(older);
                    archived++;
                    resolved++;
                    break;
            }
        }

        log.info(`Conflict resolution: ${resolved} resolved, ${unresolved} unresolved, ${archived} archived`);
        return { resolved, unresolved, archived };
    }

    // ========================================================================
    // 3. SEMANTIC GARBAGE COLLECTION
    // ========================================================================

    /**
     * Remove nodes below minimum confidence, never accessed, or redundant.
     */
    garbageCollect(): { removed: number; archived: number; inspected: number } {
        const allNodes = this.getAllNodes();
        let removed = 0;
        let archived = 0;
        const now = new Date();

        for (const node of allNodes) {
            // Never garbage collect protected nodes
            if (this.isProtectedNode(node) || this.jaArquivado(node)) continue;

            const confidence = node.confidence ?? 1.0;
            const weight = node.weight ?? 1.0;
            const lastUpdated = node.last_updated ? new Date(node.last_updated) : new Date(node.created_at || now);

            // Rule 1: Below minimum confidence
            if (confidence < this.config.minConfidence) {
                if (this.config.archiveEnabled) {
                    this.archiveNode(node);
                    archived++;
                } else {
                    this.removeNode(node.id);
                    removed++;
                }
                continue;
            }

            // Rule 2: Weight below 0.1 and stale
            const daysSinceUpdate = (now.getTime() - lastUpdated.getTime()) / (1000 * 60 * 60 * 24);
            if (weight < 0.1 && daysSinceUpdate > 30) {
                if (this.config.archiveEnabled) {
                    this.archiveNode(node);
                    archived++;
                } else {
                    this.removeNode(node.id);
                    removed++;
                }
                continue;
            }

            // Rule 3: Confidence below 0.5 AND never accessed AND old
            // Skip preference/trait — accessLog is in-memory and cleared on restart,
            // so !accessInfo is always true after boot, causing cyclic archiving.
            if (node.type === 'preference' || node.type === 'trait') continue;
            const accessInfo = this.accessLog.get(node.id);
            if (confidence < 0.5 && !accessInfo && daysSinceUpdate > 14) {
                if (this.config.archiveEnabled) {
                    this.archiveNode(node);
                    archived++;
                } else {
                    this.removeNode(node.id);
                    removed++;
                }
                continue;
            }
        }

        log.info(`Garbage collection: ${removed} removed, ${archived} archived, ${allNodes.length} inspected`);
        return { removed, archived, inspected: allNodes.length };
    }

    // ========================================================================
    // 4. USAGE FEEDBACK
    // ========================================================================

    /**
     * Record that a fact was used in context (and whether it was helpful).
     * This implements utility-based memory reinforcement.
     */
    recordUsage(nodeId: string, wasHelpful: boolean): void {
        const existing = this.accessLog.get(nodeId) || { count: 0, lastAccessed: new Date(), wasHelpful: false };
        existing.count++;
        existing.lastAccessed = new Date();
        existing.wasHelpful = wasHelpful;
        this.accessLog.set(nodeId, existing);

        // Apply feedback immediately
        const node = this.memory.getNode(nodeId);
        if (!node) return;

        // Skip protected nodes — they stay at max
        if (this.config.protectedNodes.includes(node.id)) return;

        if (wasHelpful) {
            // Anti-loop: diminishing returns on reinforcement
            // 1st boost: 100%, 2nd: 75%, 3rd: 56%, 4th: 42%, etc.
            const boostMultiplier = this.config.diminishingReturns
                ? Math.pow(0.75, Math.min(existing.count - 1, 10))
                : 1.0;
            const boost = this.config.usefulBoost * boostMultiplier;

            // Anti-loop: cap at maxConfidence ceiling
            const newConfidence = Math.min(this.config.maxConfidence, (node.confidence || 0.5) + boost);
            const newWeight = Math.min(3.0, (node.weight || 1.0) + 0.1 * boostMultiplier);
            this.memory.addNode({
                ...node,
                confidence: newConfidence,
                weight: newWeight,
                last_updated: new Date().toISOString()
            });
        } else {
            // Small penalty for unhelpful facts
            const newConfidence = Math.max(this.config.minConfidence, (node.confidence || 0.5) - this.config.notUsefulPenalty);
            this.memory.addNode({
                ...node,
                confidence: newConfidence,
                last_updated: new Date().toISOString()
            });
        }
    }

    /**
     * Mark a fact's source as explicit (user stated it directly).
     * Explicit facts decay slower and have higher initial confidence.
     */
    markAsExplicit(nodeId: string): void {
        const node = this.memory.getNode(nodeId);
        if (!node) return;

        this.memory.addNode({
            ...node,
            confidence: Math.min(1.0, (node.confidence || 0.5) + 0.2),
            metadata: { ...node.metadata, source: 'explicit' },
            last_updated: new Date().toISOString()
        });
    }

    /**
     * Mark a fact's source as inferred (derived from context).
     * Inferred facts decay faster and start with lower confidence.
     */
    markAsInferred(nodeId: string): void {
        const node = this.memory.getNode(nodeId);
        if (!node) return;

        this.memory.addNode({
            ...node,
            metadata: { ...node.metadata, source: 'inferred' },
            last_updated: new Date().toISOString()
        });
    }

    // ========================================================================
    // 5. TTL — WORKING MEMORY EXPIRATION
    // ========================================================================

    /** TTL rules: domain → days until expiration. Null = no TTL. */
    static readonly DEFAULT_TTLS: Record<string, number | null> = {
        active_context:  3,   // Working memory window
        domain_clima:    7,   // Weather/weather queries
        domain_agenda:   14,  // Calendar events (facts only)
    };

    /**
     * Retroactively assign expires_at to nodes that match a TTL domain
     * and don't yet have one. Called once per governance cycle.
     * Returns count of assignments made.
     */
    setDefaultTTLs(): number {
        const db = this.memory.getDatabase();
        let assigned = 0;

        for (const [domain, days] of Object.entries(MemoryGovernor.DEFAULT_TTLS)) {
            if (days === null) continue;

            let stmt;
            if (domain === 'domain_agenda') {
                // Only expire fact nodes for agenda (keep project/skill nodes)
                stmt = db.prepare(`
                    UPDATE memory_nodes
                    SET expires_at = datetime(COALESCE(updated_at, created_at, 'now'), '+' || ? || ' days')
                    WHERE domain = ?
                      AND type = 'fact'
                      AND expires_at IS NULL
                      AND (lifecycle_state IS NULL OR lifecycle_state = 'ACTIVE')
                `);
                const result = stmt.run(days, domain) as { changes: number };
                assigned += result.changes;
            } else {
                stmt = db.prepare(`
                    UPDATE memory_nodes
                    SET expires_at = datetime(COALESCE(updated_at, created_at, 'now'), '+' || ? || ' days')
                    WHERE domain = ?
                      AND expires_at IS NULL
                      AND (lifecycle_state IS NULL OR lifecycle_state = 'ACTIVE')
                      AND id NOT LIKE 'core_%'
                      AND id NOT LIKE 'domain_%'
                      AND id NOT LIKE 'user_identity%'
                      AND type NOT IN ('identity', 'domain')
                      AND NOT (domain = 'active_context' AND type = 'project')
                `);
                const result = stmt.run(days, domain) as { changes: number };
                assigned += result.changes;
            }
        }

        // Projeto não é estado passageiro (a agenda já o poupava): o que tinha recebido prazo, ou vencido por ele, volta.
        const devolvidos = db.prepare(`
            UPDATE memory_nodes
            SET expires_at = NULL,
                lifecycle_state = CASE WHEN lifecycle_state = 'EXPIRED' THEN NULL ELSE lifecycle_state END
            WHERE domain = 'active_context' AND type = 'project' AND expires_at IS NOT NULL
        `).run() as { changes: number };
        if (devolvidos.changes > 0) log.info(`TTL: ${devolvidos.changes} projeto(s) sem prazo de validade`);

        if (assigned > 0) log.info(`TTL assignment: ${assigned} nodes received expires_at`);
        return assigned;
    }

    /**
     * Mark expired nodes with lifecycle_state = 'EXPIRED'.
     * Only touches ACTIVE nodes whose expires_at is in the past.
     * Returns count of nodes expired.
     */
    expireNodes(): number {
        const db = this.memory.getDatabase();

        const toExpire = db.prepare(`
            SELECT id FROM memory_nodes
            WHERE expires_at IS NOT NULL
              AND expires_at < datetime('now')
              AND (lifecycle_state IS NULL OR lifecycle_state = 'ACTIVE')
              AND id NOT LIKE 'core_%'
              AND id NOT LIKE 'domain_%'
              AND id NOT LIKE 'user_identity%'
              AND type NOT IN ('identity', 'domain')
        `).all() as Array<{ id: string }>;

        if (toExpire.length === 0) return 0;

        const result = db.prepare(`
            UPDATE memory_nodes
            SET lifecycle_state = 'EXPIRED'
            WHERE expires_at IS NOT NULL
              AND expires_at < datetime('now')
              AND (lifecycle_state IS NULL OR lifecycle_state = 'ACTIVE')
              AND id NOT LIKE 'core_%'
              AND id NOT LIKE 'domain_%'
              AND id NOT LIKE 'user_identity%'
              AND type NOT IN ('identity', 'domain')
        `).run() as { changes: number };

        if (result.changes > 0) {
            log.info(`TTL expiration: ${result.changes} nodes marked EXPIRED`);
            for (const { id } of toExpire) {
                log.info('node_expired', 'ttl', { nodeId: id });
            }
        }
        return result.changes;
    }

    // ========================================================================
    // 6. FULL GOVERNANCE CYCLE
    // ========================================================================

    /**
     * Run the full governance cycle: TTL → decay → conflict → GC → stats.
     * Should be called periodically (e.g., on boot or every 24h).
     */
    runGovernanceCycle(): GovernorStats {
        log.info('Starting governance cycle...');

        // Step 1: Assign TTLs to new nodes, then expire stale ones
        const ttlsAssigned = this.setDefaultTTLs();
        const nodesExpired = this.expireNodes();

        // Step 2: Close stale episodes, decay domain gravity, run reflection cycle (throttled)
        const episodesClosed = this.getEpisodicService().closeStaleEpisodes(2);
        const gravitiesDecayed = this.getGravityService().decayAll();
        const reflectionsUpdated = this.getReflectionEngine().runReflectionCycle();

        // Step 3: Decay all confidences
        const decayResult = this.decayAllConfidences();

        // Step 4: Detect and resolve conflicts
        const conflicts = this.detectConflicts();
        const resolution = this.resolveConflicts(conflicts);

        // Step 5: Garbage collect
        const gcResult = this.garbageCollect();

        const stats: GovernorStats = {
            nodesInspected: decayResult.total,
            nodesDecayed: decayResult.decayed,
            nodesGarbageCollected: gcResult.removed,
            nodesArchived: gcResult.archived,
            nodesExpired,
            ttlsAssigned,
            gravitiesDecayed,
            episodesClosed,
            reflectionsUpdated,
            conflictsDetected: conflicts.length,
            conflictsResolved: resolution.resolved,
            factsReinforced: Array.from(this.accessLog.values()).filter(a => a.wasHelpful).length,
            factsPenalized: Array.from(this.accessLog.values()).filter(a => !a.wasHelpful).length
        };

        log.info(`Cycle complete: ${JSON.stringify(stats)}`);
        return stats;
    }

    /**
     * Get stats about memory health.
     */
    getHealthReport(): { totalNodes: number; avgConfidence: number; lowConfidence: number; bySource: Record<string, number>; staleNodes: number } {
        const allNodes = this.getAllNodes();
        const now = new Date();
        const staleThreshold = this.config.staleAfterDays * 24 * 60 * 60 * 1000;

        let totalConfidence = 0;
        let lowConfidence = 0;
        let staleNodes = 0;
        const bySource: Record<string, number> = { explicit: 0, inferred: 0, system: 0, unknown: 0 };

        for (const node of allNodes) {
            const conf = node.confidence ?? 1.0;
            totalConfidence += conf;
            if (conf < this.config.minConfidence) lowConfidence++;

            const source = node.metadata?.source || 'unknown';
            bySource[source] = (bySource[source] || 0) + 1;

            const lastUpdated = node.last_updated ? new Date(node.last_updated) : new Date(node.created_at || now);
            if (now.getTime() - lastUpdated.getTime() > staleThreshold) staleNodes++;
        }

        return {
            totalNodes: allNodes.length,
            avgConfidence: allNodes.length > 0 ? Math.round(totalConfidence / allNodes.length * 100) / 100 : 0,
            lowConfidence,
            bySource,
            staleNodes
        };
    }

    // ========================================================================
    // HELPERS
    // ========================================================================

    private getAllNodes(): MemoryNode[] {
        try {
            return this.memoryFacade.getAllNodes();
        } catch {
            return [];
        }
    }

    private removeNode(nodeId: string): void {
        try {
            this.memoryFacade.removeNode(nodeId);
        } catch (err) {
            log.warn(`Failed to remove node ${nodeId}:`, (err as Error).message);
        }
    }

    /**
     * Archive a node instead of deleting it.
     * Moves to memory_nodes with type='archived' and very low confidence.
     * Preserves the data for potential future recovery.
     */
    private archiveNode(node: MemoryNode): void {
        try {
            // `node.metadata` deve chegar aqui como objeto (getAllNodes() já parseia — ver
            // MemoryFacade.getAllNodes()). Guarda de tipo explícita, não um try/catch: espalhar
            // uma STRING (`{...umaString}`) NUNCA lança — decompõe caractere-a-caractere em
            // chaves numéricas, silenciosamente. Foi assim que o metadata de um nó real virou
            // `{"0":"\"","1":"\\",...}`. O try/catch abaixo continua só para o caso legítimo,
            // raro, de um objeto realmente gigante estourar o limite de enumeração do V8.
            let rawMetadata: Record<string, any>;
            try {
                rawMetadata = (node.metadata && typeof node.metadata === 'object' && !Array.isArray(node.metadata))
                    ? { ...node.metadata }
                    : {};
            } catch {
                log.warn(`archiveNode ${node.id}: metadata unparseable (too many properties) — removing node directly`);
                try { this.memoryFacade.removeNode(node.id); } catch { /* ignore */ }
                return;
            }

            let metadata: Record<string, any> = {
                ...rawMetadata,
                archived: 'true',
                archived_at: new Date().toISOString(),
                original_type: node.type,
            };

            // Truncate metadata if too large (prevents "Too many properties to enumerate")
            const metadataJson = JSON.stringify(metadata);
            if (metadataJson.length > 4000) {
                // Keep only essential fields + truncated content
                const essentialKeys = ['archived', 'archived_at', 'original_type', 'source', 'confidence'];
                const truncated: Record<string, any> = {};
                for (const key of essentialKeys) {
                    if (metadata[key] !== undefined) {
                        const val = String(metadata[key]);
                        truncated[key] = val.length > 200 ? val.slice(0, 200) + '...' : val;
                    }
                }
                truncated['_truncated'] = true;
                metadata = truncated;
            }

            this.memory.addNode({
                ...node,
                // Preserve type for preference/trait so getPermanentSummaries() can still find them
                type: (node.type === 'preference' || node.type === 'trait') ? node.type : 'context',
                confidence: 0.1,
                weight: 0.1,
                metadata,
                last_updated: new Date().toISOString(),
            });
            log.info(`Archived node: ${node.id} (was ${node.type}, confidence was ${node.confidence})`);
        } catch (err) {
            log.warn(`Failed to archive node ${node.id}:`, (err as Error).message);
        }
    }
}
