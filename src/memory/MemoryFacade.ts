import type Database from 'better-sqlite3';
import type { AttentionFeedback } from './AttentionFeedback';
import type { MemoryManager, MemoryNode } from './MemoryManager';
import { parseNodeMetadata } from './memoryTypes';

// ── Protected node registry ───────────────────────────────────────────────
//
// Nós que NUNCA devem ser deletados ou mesclados como "source" (descartado).
// São os núcleos cognitivos do sistema — removê-los quebra o grafo inteiro.
//
// Regras de proteção:
//   1. IDs explícitos neste Set
//   2. Qualquer ID com prefixo 'core_'   (todos os nós core_ atuais e futuros)
//   3. Qualquer ID com prefixo 'domain_' (nós estruturais de domínio)
//
// Para ATUALIZAR conteúdo desses nós, use MemoryManager.addNode() — que usa
// ON CONFLICT DO UPDATE e preserva lifecycle_state e identity_scope.
// A proteção é só contra DELEÇÃO e uso como "source" em merge destrutivo.

export const PROTECTED_NODE_IDS = new Set([
    'user_identity',
    'core_user',
    'core_identity',
    'core_agent',
    'core_soul',
    'core_tools',
    'core_heartbeat',
    'core_memory',
    'ctx_daily_memory',
    'ctx_system_memory',
    'ctx_infrastructure',
]);

export function isProtectedNode(id: string): boolean {
    return (
        PROTECTED_NODE_IDS.has(id) ||
        id.startsWith('core_') ||
        id.startsWith('domain_')
    );
}

/**
 * ADR-028: um nó como a dona o reconhece — nome, tipo e o começo do conteúdo, nunca só o id. Usado no pedido de
 * confirmação antes de apagar e na lista "o que foi alterado" (memory_write, memory_admin).
 */
export function descreverNo(node: { name?: string; type?: string; content?: string | null }): string {
    const conteudo = (node.content || '').replace(/\s+/g, ' ').trim();
    const trecho = conteudo.length > 120 ? `${conteudo.slice(0, 120)}…` : conteudo;
    return `"${node.name || '(sem nome)'}" (${node.type || '?'})${trecho ? ` — ${trecho}` : ' — vazio'}`;
}

/**
 * D4 (18/12/2026): o nó no recibo "o que foi alterado" — só o nome. O conteúdo é escrito pelo agente para ele mesmo e
 * levava ao recibo alias de SSH, comandos e horário em UTC (goal real, 17/12). O pedido de confirmação antes de apagar
 * continua com `descreverNo`: ali ela precisa reconhecer o que vai sair.
 */
export function nomeDoNo(node: { id?: string; name?: string }, opcoes: { comA?: boolean } = {}): string {
    const doSistema = node.id ? NOS_DO_SISTEMA_PARA_A_PESSOA[node.id] : undefined;
    if (doSistema) return opcoes.comA ? doSistema.comA : doSistema.nome;
    const nome = `"${(node.name || '(sem nome)').replace(/\s+/g, ' ').trim()}"`;
    return opcoes.comA ? `a ${nome}` : nome;
}

/**
 * Rodada com o Qwen4 (18/12/2026): o recibo dizia `Ligou "…" a "USER"` e `a "TOOLS"` — o nome interno dos nós que o
 * grafo cria na instalação (`graphRepository`, `coreNodes`). Para esses ids fixos, o recibo diz o que o nó é. Tabela
 * de ids conhecidos, não interpretação de texto; nó fora dela sai pelo nome, como antes.
 * `comA`: o nó depois da preposição "a", já contraída ("ao seu perfil", "às ferramentas") — o recibo da ligação diz
 * "Ligou X a Y", e "a o seu perfil" não é português (code-review de 18/12/2026). Escrita aqui, junto do nome, para as
 * duas formas nunca divergirem; o nome entre aspas não contrai (`a "playlist"`).
 */
const NOS_DO_SISTEMA_PARA_A_PESSOA: Readonly<Record<string, { nome: string; comA: string }>> = {
    core_user: { nome: 'o seu perfil', comA: 'ao seu perfil' },
    user_identity: { nome: 'o seu perfil', comA: 'ao seu perfil' },
    core_identity: { nome: 'a identidade do assistente', comA: 'à identidade do assistente' },
    core_agent: { nome: 'o perfil do assistente', comA: 'ao perfil do assistente' },
    core_soul: { nome: 'a personalidade do assistente', comA: 'à personalidade do assistente' },
    core_tools: { nome: 'as ferramentas do assistente', comA: 'às ferramentas do assistente' },
    core_heartbeat: { nome: 'o histórico do sistema', comA: 'ao histórico do sistema' },
    core_memory: { nome: 'a memória do assistente', comA: 'à memória do assistente' },
    core_workspace: { nome: 'a lista de arquivos do workspace', comA: 'à lista de arquivos do workspace' },
    // Também criados na instalação; o `_` do nome punha a linha do recibo entre crases.
    system_reflection: { nome: 'as anotações do sistema', comA: 'às anotações do sistema' },
    agent_state: { nome: 'o estado do assistente', comA: 'ao estado do assistente' },
    // Nó de memória sobre a pasta, não a pasta: "Apagou: a pasta de trabalho" diria que a pasta sumiu (S448).
    pref_workspace: { nome: 'a anotação da pasta de trabalho', comA: 'à anotação da pasta de trabalho' },
    // Rodada 5 com o Qwen4 (18/12/2026): `Ligou "…" a "Infraestrutura"` — hubs que o `MemoryCurator` cria para
    // agrupar nós soltos, e os domínios do `DomainRegistry`. Também do sistema; a pessoa nunca criou nenhum deles.
    // O S540 confere que todo nó de id fixo criado pelo sistema está nesta tabela.
    ctx_daily_memory: { nome: 'o diário da memória', comA: 'ao diário da memória' },
    ctx_system_memory: { nome: 'a memória do sistema', comA: 'à memória do sistema' },
    ctx_infrastructure: { nome: 'as anotações de infraestrutura', comA: 'às anotações de infraestrutura' },
    domain_identidade: { nome: 'o assunto Identidade', comA: 'ao assunto Identidade' },
    domain_docencia: { nome: 'o assunto Docência', comA: 'ao assunto Docência' },
    domain_projetos: { nome: 'o assunto Projetos', comA: 'ao assunto Projetos' },
    domain_cripto: { nome: 'o assunto Criptomoedas', comA: 'ao assunto Criptomoedas' },
    domain_clima: { nome: 'o assunto Clima', comA: 'ao assunto Clima' },
    domain_infra: { nome: 'o assunto Infraestrutura', comA: 'ao assunto Infraestrutura' },
    domain_agenda: { nome: 'o assunto Agenda', comA: 'ao assunto Agenda' },
    domain_skills: { nome: 'o assunto Habilidades do assistente', comA: 'ao assunto Habilidades do assistente' },
    domain_preferencias: { nome: 'o assunto Preferências', comA: 'ao assunto Preferências' },
    domain_social: { nome: 'o assunto Vida social', comA: 'ao assunto Vida social' },
};

/** Ids da tabela acima — para o S540 conferir que ela cobre todo nó de id fixo que o sistema cria. */
export const IDS_DOS_NOS_DO_SISTEMA: ReadonlySet<string> = new Set(Object.keys(NOS_DO_SISTEMA_PARA_A_PESSOA));

export interface EdgeRow {
    from_node: string;
    to_node: string;
    relation: string;
    weight: number;
}

export type AutoSkillStatus = 'proposed' | 'active' | 'rejected';

export interface AutoSkillSummary {
    id: string;
    name: string;
    status: AutoSkillStatus;
    priority: number;
    source_pattern?: string | null;
    source_tool?: string | null;
    updated_at?: string;
}

export interface SessionCheckpointRecord {
    session_id: string;
    seq: number;
    summary: string;
    original_count: number;
    compressed_at: string;
    model?: string | null;
    token_estimate: number;
}

export interface MemoryFacade {
    listAutoSkills(limit?: number): AutoSkillSummary[];
    findAutoSkillIdBySuffix(suffix: string): string | null;
    setAutoSkillStatus(id: string, status: AutoSkillStatus): boolean;
    ensureConversation(id: string, userId: string, provider: string): boolean;
    ensureSessionCheckpointSchema(): void;
    loadSessionCheckpoints(): SessionCheckpointRecord[];
    saveSessionCheckpoint(record: SessionCheckpointRecord): void;
    getAllNodes(): MemoryNode[];
    addNode(node: MemoryNode, source?: string): void;
    removeNode(nodeId: string): void;
    applyNodeDecay(): void;
    autoScoreNodes(): void;
    listNodesForReconciliation(): MemoryNode[];
    getNodeConnectivity(nodeId: string): number;
    getNodeRecency(nodeId: string): number;
    getTopRelations(nodeId: string, limit: number): string[];
    getAttentionFeedback(): AttentionFeedback | null;

    // ── Node write helpers (for tools) ────────────────────────────────────────
    renovarValidade(id: string): void;
    setNodeDomain(id: string, domain: string): void;
    deleteNodeFull(id: string): void;
    countNodeEdges(id: string): number;
    upsertEmbedding(nodeId: string, embedding: Buffer, model: string): void;
    getEdgesOf(nodeId: string): EdgeRow[];
    insertEdgeIfNotExists(from: string, to: string, relation: string, weight: number): void;
    getNodeDomain(id: string): string | null;
}

export class SqliteMemoryFacade implements MemoryFacade {
    constructor(
        private readonly db: Database.Database,
        private readonly memory: MemoryManager
    ) {}

    listAutoSkills(limit: number = 10): AutoSkillSummary[] {
        return this.db.prepare(
            `SELECT id, name, status, priority, source_pattern, source_tool, updated_at
             FROM auto_skills
             ORDER BY
                CASE status WHEN 'proposed' THEN 0 WHEN 'active' THEN 1 ELSE 2 END,
                priority DESC,
                updated_at DESC
             LIMIT ?`
        ).all(limit) as AutoSkillSummary[];
    }

    findAutoSkillIdBySuffix(suffix: string): string | null {
        const rows = this.db.prepare('SELECT id FROM auto_skills').all() as Array<{ id: string }>;
        return rows.find(row => row.id.endsWith(suffix))?.id || null;
    }

    setAutoSkillStatus(id: string, status: AutoSkillStatus): boolean {
        const result = this.db.prepare('UPDATE auto_skills SET status = ? WHERE id = ?').run(status, id);
        return result.changes > 0;
    }

    ensureConversation(id: string, userId: string, provider: string): boolean {
        const existing = this.db.prepare('SELECT id FROM conversations WHERE id = ?').get(id);
        if (existing) return false;
        this.db.prepare('INSERT INTO conversations (id, user_id, provider) VALUES (?, ?, ?)').run(id, userId, provider);
        return true;
    }

    ensureSessionCheckpointSchema(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS session_checkpoints (
                session_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                summary TEXT NOT NULL,
                original_count INTEGER NOT NULL,
                compressed_at TEXT NOT NULL,
                model TEXT,
                token_estimate REAL,
                PRIMARY KEY (session_id)
            )
        `);

        const columns = this.db.prepare('PRAGMA table_info(session_checkpoints)').all() as Array<{ name: string }>;
        const hasTokenEstimate = columns.some(column => column.name === 'token_estimate');
        if (!hasTokenEstimate) {
            this.db.exec('ALTER TABLE session_checkpoints ADD COLUMN token_estimate INTEGER DEFAULT 0');
        }
    }

    loadSessionCheckpoints(): SessionCheckpointRecord[] {
        this.ensureSessionCheckpointSchema();
        return this.db.prepare('SELECT * FROM session_checkpoints').all() as SessionCheckpointRecord[];
    }

    saveSessionCheckpoint(record: SessionCheckpointRecord): void {
        this.ensureSessionCheckpointSchema();
        this.db.prepare(`
            INSERT OR REPLACE INTO session_checkpoints
            (session_id, seq, summary, original_count, compressed_at, model, token_estimate)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
            record.session_id,
            record.seq,
            record.summary,
            record.original_count,
            record.compressed_at,
            record.model || null,
            record.token_estimate
        );
    }

    getAllNodes(): MemoryNode[] {
        // `metadata` chega do SQLite como TEXT (JSON serializado) — precisa ser parseado aqui,
        // igual `graphRepository.getNode()` já faz, para que o objeto devolvido cumpra o
        // contrato do tipo MemoryNode (metadata: Record<string,string>). Sem isso, todo
        // consumidor que grava de volta um nó lido daqui (MemoryGovernor.decayAllConfidences,
        // garbageCollect/archiveNode) reempacota a STRING crua numa nova camada de
        // JSON.stringify a cada ciclo — decayAllConfidences roda no boot, a cada 24h E depois de
        // CADA turno de conversa, então a corrupção composta rapidamente. Achado investigando um
        // nó preso em limbo (nunca fica órfão nem some) cujo metadata acabou virando uma string
        // decomposta caractere-a-caractere (`{"0":"\"","1":"\\",...}`) — resultado exato de
        // `Object.keys()` sendo chamado sobre uma string em vez de um objeto, dentro do fallback
        // de truncamento de `graphRepository.addNode()`.
        const rows = this.db.prepare('SELECT * FROM memory_nodes').all() as Array<Record<string, unknown>>;
        return rows.map(row => ({
            ...row,
            metadata: parseNodeMetadata(row.metadata as string | null | undefined, row.id as string),
        })) as MemoryNode[];
    }

    addNode(node: MemoryNode, source: string = 'unknown'): void {
        this.memory.addNode(node, source);
    }

    removeNode(nodeId: string): void {
        if (isProtectedNode(nodeId)) {
            throw new Error(`Nó protegido: "${nodeId}" não pode ser deletado. Use MemoryManager.addNode() para atualizar.`);
        }
        this.deleteNodeCascade(nodeId);
    }

    applyNodeDecay(): void {
        this.db.prepare(`
            UPDATE memory_nodes
            SET weight = weight * 0.99
            WHERE last_updated < datetime('now', '-1 day')
            AND id NOT LIKE 'core_%'
            AND id NOT IN ('agent_state', 'core_user', 'system_reflection')
        `).run();
    }

    autoScoreNodes(): void {
        this.db.prepare("UPDATE memory_nodes SET weight = 1.0, confidence = 1.0 WHERE type = 'identity'").run();
        this.db.prepare("UPDATE memory_nodes SET confidence = 0.85 WHERE type = 'preference' AND confidence < 0.85").run();
    }

    listNodesForReconciliation(): MemoryNode[] {
        const rows = this.db.prepare("SELECT * FROM memory_nodes WHERE type IN ('preference', 'fact', 'skill')").all() as Array<MemoryNode & { metadata: string }>;
        return rows.map(row => ({
            ...row,
            metadata: JSON.parse(row.metadata || '{}')
        }));
    }

    getNodeConnectivity(nodeId: string): number {
        const result = this.db.prepare(
            'SELECT COUNT(*) as cnt FROM memory_edges WHERE from_node = ? OR to_node = ?'
        ).get(nodeId, nodeId) as { cnt?: number } | undefined;
        return result?.cnt || 0;
    }

    getNodeRecency(nodeId: string): number {
        const result = this.db.prepare(
            'SELECT last_accessed FROM memory_nodes WHERE id = ?'
        ).get(nodeId) as { last_accessed?: string | null } | undefined;

        if (!result?.last_accessed) return 0.3;

        const lastAccess = new Date(result.last_accessed).getTime();
        const hoursSinceAccess = (Date.now() - lastAccess) / (1000 * 60 * 60);
        if (hoursSinceAccess < 1) return 1.0;
        if (hoursSinceAccess < 24) return 0.7;
        if (hoursSinceAccess < 168) return 0.3;
        return 0.1;
    }

    getTopRelations(nodeId: string, limit: number): string[] {
        const edges = this.db.prepare(
            'SELECT to_node, relation FROM memory_edges WHERE from_node = ? ORDER BY weight DESC LIMIT ?'
        ).all(nodeId, limit) as Array<{ to_node: string }>;
        return edges.map(edge => edge.to_node);
    }

    getAttentionFeedback(): AttentionFeedback | null {
        return this.memory.getAttentionFeedback();
    }

    setNodeDomain(id: string, domain: string): void {
        this.db.prepare('UPDATE memory_nodes SET domain = ? WHERE id = ?').run(domain, id);
    }

    /**
     * S590 (28/12/2026): o agente acabou de escrever neste nó, então ele está em uso. O prazo recomeça (o ciclo de governança o
     * dá de novo, a partir de agora) e o vencido volta a valer. `addNode` preserva os dois de propósito, para o decaimento não
     * renovar nada; só a escrita do agente passa por aqui.
     */
    renovarValidade(id: string): void {
        this.db.prepare(`
            UPDATE memory_nodes
            SET expires_at = NULL, updated_at = CURRENT_TIMESTAMP,
                lifecycle_state = CASE WHEN lifecycle_state = 'EXPIRED' THEN NULL ELSE lifecycle_state END
            WHERE id = ?
        `).run(id);
    }

    private deleteNodeCascade(id: string): void {
        this.db.prepare('DELETE FROM memory_edges WHERE from_node = ? OR to_node = ?').run(id, id);
        this.db.prepare('DELETE FROM memory_embeddings WHERE node_id = ?').run(id);
        this.db.prepare('DELETE FROM node_metrics WHERE node_id = ?').run(id);
        // `memory_metrics_history.node_id` tem FK para memory_nodes.id com NO ACTION (não CASCADE) —
        // achado real (16/08/2026): deletar um nó com histórico acumulado (ex: 968 linhas, de um nó
        // arquivado meses atrás) violava a constraint e abortava a exclusão/merge inteiro.
        // `procedural_executions.node_id` tem a mesma FK mas com ON DELETE CASCADE — não precisa de
        // limpeza manual aqui.
        this.db.prepare('DELETE FROM memory_metrics_history WHERE node_id = ?').run(id);
        this.db.prepare('DELETE FROM memory_nodes WHERE id = ?').run(id);
    }

    deleteNodeFull(id: string): void {
        if (isProtectedNode(id)) {
            throw new Error(`Nó protegido: "${id}" não pode ser deletado. Use MemoryManager.addNode() para atualizar.`);
        }
        this.deleteNodeCascade(id);
    }

    countNodeEdges(id: string): number {
        const row = this.db.prepare(
            'SELECT COUNT(*) as cnt FROM memory_edges WHERE from_node = ? OR to_node = ?'
        ).get(id, id) as { cnt: number } | undefined;
        return row?.cnt ?? 0;
    }

    upsertEmbedding(nodeId: string, embedding: Buffer, model: string): void {
        this.db.prepare(
            'INSERT OR REPLACE INTO memory_embeddings (node_id, embedding, model, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)'
        ).run(nodeId, embedding, model);
    }

    getEdgesOf(nodeId: string): EdgeRow[] {
        return this.db.prepare(
            'SELECT from_node, to_node, relation, weight FROM memory_edges WHERE from_node = ? OR to_node = ?'
        ).all(nodeId, nodeId) as EdgeRow[];
    }

    insertEdgeIfNotExists(from: string, to: string, relation: string, weight: number): void {
        this.db.prepare(
            'INSERT OR IGNORE INTO memory_edges (from_node, to_node, relation, weight) VALUES (?, ?, ?, ?)'
        ).run(from, to, relation, weight);
    }

    getNodeDomain(id: string): string | null {
        const row = this.db.prepare(
            'SELECT domain FROM memory_nodes WHERE id = ?'
        ).get(id) as { domain: string | null } | undefined;
        return row?.domain ?? null;
    }
}
