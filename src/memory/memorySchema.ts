import Database from 'better-sqlite3';
import { createLogger } from '../shared/AppLogger';
import { errorMessage } from '../shared/errors';
import { ensureResultadosSchema } from './ResultadosDeFerramenta';
import { PragmaColumnRow, isCharacterDecomposedMetadata } from './memoryTypes';

const log = createLogger('Memoryschema');

export const INVERSE_RELATIONS: Record<string, string> = {
    prefers: 'preferred_by',
    works_on: 'has_contributor',
    runs_on: 'hosts',
    belongs_to: 'has_member',
    owns: 'owned_by',
    uses: 'used_by',
    depends_on: 'required_by',
    contains: 'contained_in',
    created: 'created_by',
    reads: 'read_by',
    writes: 'written_by',
    teaches: 'taught_by',
    caused_by: 'causes',
    learned_from: 'source_of',
    part_of: 'has_part',
};

export function safeExec(db: Database.Database, sql: string): void {
    const isSafePattern = /^(CREATE INDEX IF NOT EXISTS [a-z0-9_]+ ON [a-z0-9_]+\([a-z0-9_]+\))$/i.test(sql);
    if (!isSafePattern) {
        log.warn('migration_safety_check', 'Blocked potentially unsafe SQL execution', { sql });
        return;
    }
    try { db.exec(sql); } catch { /* ignore duplicate index errors */ }
}

export function safeAddColumn(db: Database.Database, table: string, column: string, type: string): void {
    const allowedTables = ['memory_nodes', 'memory_edges', 'node_metrics', 'user_profile', 'conversations', 'messages', 'agent_traces'];
    const allowedTypes = ['TEXT', 'INTEGER', 'REAL', 'DATETIME', 'BOOLEAN'];
    const isValidIdentifier = (id: string) => /^[a-z0-9_]+$/i.test(id);

    if (!allowedTables.includes(table) || !isValidIdentifier(column)) {
        log.error('migration_safety_violation', 'Invalid table or column name', undefined, { table, column });
        return;
    }
    const baseType = type.split(' ')[0].toUpperCase();
    if (!allowedTypes.includes(baseType)) {
        log.error('migration_safety_violation', 'Invalid SQL type', undefined, { type });
        return;
    }

    // Check if table exists before attempting ALTER TABLE
    try {
        const tableExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
        if (!tableExists) {
            log.info('migration_skip_table_missing', 'Table does not exist yet — column will be created with table', { table, column });
            return;
        }
    } catch { /* ignore pragma errors */ }

    try {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    } catch (e) {
        if (!errorMessage(e).includes('duplicate column name')) {
            log.warn('migration_column_failed', errorMessage(e), { table, column });
        }
    }
}

export function migrateMemoryNodesCheckConstraint(db: Database.Database): void {
    try {
        const testId = `__migration_test_${Date.now()}`;
        try {
            db.prepare("INSERT INTO memory_nodes (id, type, name, content) VALUES (?, 'rule', 'test', 'test')").run(testId);
            db.prepare('DELETE FROM memory_nodes WHERE id = ?').run(testId);
            return;
        } catch (e) {
            if (!String(e).includes('CHECK constraint')) return;
        }

        log.info('migration_start', 'Migrating memory_nodes CHECK constraint to support new types...');
        db.pragma('foreign_keys = OFF');

        const doMigrate = db.transaction(() => {
            db.exec('DROP TABLE IF EXISTS memory_nodes_new');
            db.exec(`
                CREATE TABLE memory_nodes_new (
                    id TEXT PRIMARY KEY,
                    type TEXT NOT NULL CHECK(type IN ('identity', 'preference', 'project', 'context', 'fact', 'skill', 'infrastructure', 'trait', 'rule', 'strategy', 'knowledge')),
                    name TEXT NOT NULL,
                    content TEXT NOT NULL,
                    metadata TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    pagerank REAL DEFAULT 0.0,
                    degree INTEGER DEFAULT 0,
                    betweenness REAL DEFAULT 0.0,
                    closeness REAL DEFAULT 0.0,
                    weight REAL DEFAULT 1.0,
                    confidence REAL DEFAULT 1.0,
                    last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
                    context_type TEXT,
                    classification_score REAL DEFAULT 0,
                    community_id INTEGER DEFAULT 0,
                    domain TEXT,
                    last_accessed DATETIME,
                    lifecycle_state TEXT,
                    expires_at DATETIME,
                    epistemic_status TEXT,
                    identity_scope TEXT
                )
            `);

            const srcCols = new Set(
                (db.prepare('PRAGMA table_info(memory_nodes)').all() as { name: string }[]).map(c => c.name)
            );
            const allCols = [
                'id', 'type', 'name', 'content', 'metadata', 'created_at', 'updated_at',
                'pagerank', 'degree', 'betweenness', 'closeness', 'weight', 'confidence',
                'last_updated', 'context_type', 'classification_score', 'community_id',
                'domain', 'last_accessed', 'lifecycle_state', 'expires_at', 'epistemic_status', 'identity_scope',
            ];
            const copyList = allCols.filter(c => srcCols.has(c)).join(', ');
            log.info('migration_copy', `Copying columns from memory_nodes to memory_nodes_new...`);

            db.exec(`INSERT INTO memory_nodes_new (${copyList}) SELECT ${copyList} FROM memory_nodes`);
            db.exec('DROP TABLE memory_nodes');
            db.exec('ALTER TABLE memory_nodes_new RENAME TO memory_nodes');
        });
        doMigrate();

        safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_type ON memory_nodes(type)');
        safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_name ON memory_nodes(name)');
        safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_pagerank ON memory_nodes(pagerank)');
        safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_degree ON memory_nodes(degree)');

        db.pragma('foreign_keys = ON');
        db.pragma('integrity_check');
        log.info('migration_done', 'memory_nodes CHECK constraint migration completed successfully.');
    } catch (e) {
        log.error('migration_failed', e, 'memory_nodes CHECK constraint migration failed');
        try { db.pragma('foreign_keys = ON'); } catch { /* best-effort */ }
    }
}

/**
 * Adds 'domain' type to memory_nodes CHECK constraint.
 * Follows the same pattern as migrateMemoryNodesCheckConstraint.
 */
export function migrateDomainNodeType(db: Database.Database): void {
    try {
        const testId = `__domain_test_${Date.now()}`;
        try {
            db.prepare("INSERT INTO memory_nodes (id, type, name, content) VALUES (?, 'domain', 'test', 'test')").run(testId);
            db.prepare('DELETE FROM memory_nodes WHERE id = ?').run(testId);
            return; // already supports 'domain' type
        } catch (e) {
            if (!String(e).includes('CHECK constraint')) return;
        }

        log.info('migration_start', "Migrating memory_nodes CHECK constraint to support 'domain' type...");
        db.pragma('foreign_keys = OFF');

        // Usa transação para garantir atomicidade: se qualquer passo falhar,
        // o banco volta ao estado anterior sem tabelas órfãs.
        const doMigrate = db.transaction(() => {
            db.exec('DROP TABLE IF EXISTS memory_nodes_domain');

            db.exec(`
                CREATE TABLE memory_nodes_domain (
                    id TEXT PRIMARY KEY,
                    type TEXT NOT NULL CHECK(type IN ('identity', 'preference', 'project', 'context', 'fact', 'skill', 'infrastructure', 'trait', 'rule', 'strategy', 'knowledge', 'domain')),
                    name TEXT NOT NULL,
                    content TEXT NOT NULL,
                    metadata TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    pagerank REAL DEFAULT 0.0,
                    degree INTEGER DEFAULT 0,
                    betweenness REAL DEFAULT 0.0,
                    closeness REAL DEFAULT 0.0,
                    weight REAL DEFAULT 1.0,
                    confidence REAL DEFAULT 1.0,
                    last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
                    context_type TEXT,
                    classification_score REAL DEFAULT 0,
                    community_id INTEGER DEFAULT 0,
                    domain TEXT,
                    last_accessed DATETIME,
                    lifecycle_state TEXT,
                    expires_at DATETIME,
                    epistemic_status TEXT,
                    identity_scope TEXT
                )
            `);

            // INSERT com lista explícita de colunas: copia apenas as que existem em memory_nodes.
            // Evita falha por mismatch quando o banco fonte tem mais ou menos colunas que o esperado
            // (cenário comum ao restaurar backup de outra versão do sistema).
            const srcCols = new Set(
                (db.prepare('PRAGMA table_info(memory_nodes)').all() as { name: string }[]).map(c => c.name)
            );
            const allCols = [
                'id', 'type', 'name', 'content', 'metadata', 'created_at', 'updated_at',
                'pagerank', 'degree', 'betweenness', 'closeness', 'weight', 'confidence',
                'last_updated', 'context_type', 'classification_score', 'community_id',
                'domain', 'last_accessed', 'lifecycle_state', 'expires_at', 'epistemic_status', 'identity_scope',
            ];
            const copyList = allCols.filter(c => srcCols.has(c)).join(', ');
            db.exec(`INSERT INTO memory_nodes_domain (${copyList}) SELECT ${copyList} FROM memory_nodes`);

            db.exec('DROP TABLE memory_nodes');
            db.exec('ALTER TABLE memory_nodes_domain RENAME TO memory_nodes');
        });
        doMigrate();

        safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_type ON memory_nodes(type)');
        safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_name ON memory_nodes(name)');
        safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_pagerank ON memory_nodes(pagerank)');
        safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_degree ON memory_nodes(degree)');

        db.pragma('foreign_keys = ON');
        db.pragma('integrity_check');
        log.info('migration_done', "memory_nodes 'domain' type migration completed successfully.");
    } catch (e) {
        log.error('migration_failed', e, "memory_nodes 'domain' type migration failed");
        try { db.pragma('foreign_keys = ON'); } catch { /* best-effort */ }
    }
}

/**
 * Repara `memory_nodes.metadata` corrompido em instâncias já em produção.
 *
 * Origem: `MemoryFacade.getAllNodes()` devolvia `metadata` como STRING crua (coluna do SQLite,
 * nunca parseada), violando o contrato do tipo `MemoryNode` (metadata: Record<string,string>).
 * `MemoryGovernor.decayAllConfidences()` consome exatamente essa lista e regrava o nó via
 * `addNode({...node, ...})` — como `decayAllConfidences` roda no boot, a cada 24h E depois de
 * CADA turno de conversa (`AgentController.ts`, callback pós-turno), cada regravação reempacotava
 * a mesma string numa nova camada de `JSON.stringify`, e depois de ultrapassar 8000 caracteres o
 * fallback de truncamento de `graphRepository.addNode()` decompunha a string caractere-a-
 * caractere (`Object.keys()` sobre uma string devolve índices — "0","1","2"...), produzindo
 * metadata do tipo `{"0":"\"","1":"\\",...,"_truncated":true}`. Achado investigando um nó preso
 * em limbo (nunca conseguia permanecer conectado ao grafo) — o mesmo dado corrompido também
 * derrubava `MemoryCurator.deduplicateNodes()` no meio do ciclo (`Cannot create property
 * 'superseded_by' on string`), interrompendo a limpeza de nós irrelevantes para todo mundo, não
 * só para o nó afetado.
 *
 * A causa (getAllNodes não parseava) já foi corrigida — esta migração só repara o ESTRAGO já
 * feito em bancos existentes. O conteúdo original do metadata está irrecuperável neste ponto
 * (múltiplas camadas de escaping perdem a informação); resetar para '{}' é seguro porque
 * `metadata` nunca guarda o CONTEÚDO do nó (isso vive em `content`/`name`) — só anotações
 * auxiliares (source, archived_at, superseded_by etc.), que passam a ser re-derivadas
 * normalmente pelos próximos ciclos de governança.
 */
export function repairCorruptedNodeMetadata(db: Database.Database): void {
    try {
        const rows = db.prepare(
            `SELECT id, metadata FROM memory_nodes WHERE metadata IS NOT NULL AND metadata != '' AND metadata != '{}'`
        ).all() as Array<{ id: string; metadata: string }>;

        if (rows.length === 0) return;

        let repaired = 0;
        const update = db.prepare('UPDATE memory_nodes SET metadata = ? WHERE id = ?');
        const tx = db.transaction(() => {
            for (const row of rows) {
                let parsed: unknown;
                try {
                    parsed = JSON.parse(row.metadata);
                } catch {
                    update.run('{}', row.id);
                    repaired++;
                    continue;
                }
                if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    update.run('{}', row.id);
                    repaired++;
                } else if (isCharacterDecomposedMetadata(parsed as Record<string, unknown>)) {
                    // Segunda forma de corrupção: JSON.parse devolve um objeto VÁLIDO (não uma
                    // string), mas suas chaves são índices sequenciais de caractere ("0","1",...)
                    // — a mesma assinatura de `Object.keys()` aplicado sobre uma string dentro do
                    // fallback de truncamento. O primeiro type-check (acima) não captura este
                    // caso porque o valor parseado É um objeto — só o CONTEÚDO das chaves denuncia
                    // a corrupção, daí a checagem estrutural separada.
                    update.run('{}', row.id);
                    repaired++;
                }
            }
        });
        tx();

        if (repaired > 0) {
            log.info(
                'migration_done',
                `repairCorruptedNodeMetadata: ${repaired} nó(s) com metadata corrompido resetado(s) para '{}' — conteúdo do nó (content/name) preservado intacto.`
            );
        }
    } catch (e) {
        log.error('migration_failed', e, 'repairCorruptedNodeMetadata failed');
    }
}

/**
 * Versão do esquema do banco (PRAGMA user_version). O esquema evolui só por acréscimo idempotente — um banco ANTIGO é
 * completado no boot —, mas um banco NOVO aberto por uma versão antiga não era detectável. ADR-020: o backup de
 * conhecimento recusa restaurar um banco com versão maior que esta. Suba o número quando o esquema mudar de forma que
 * uma versão anterior do app não saiba ler.
 */
export const VERSAO_DO_ESQUEMA = 1;

export function ensureMemorySchema(db: Database.Database): void {
    try {
        const atual = Number(db.pragma('user_version', { simple: true })) || 0;
        if (atual < VERSAO_DO_ESQUEMA) db.pragma(`user_version = ${VERSAO_DO_ESQUEMA}`);
    } catch (e) {
        log.error('migration_failed', e, 'user_version não pôde ser gravado');
    }
    safeAddColumn(db, 'memory_nodes', 'weight', 'REAL DEFAULT 1.0');
    safeAddColumn(db, 'memory_nodes', 'confidence', 'REAL DEFAULT 1.0');
    safeAddColumn(db, 'memory_nodes', 'last_updated', 'DATETIME DEFAULT CURRENT_TIMESTAMP');
    safeAddColumn(db, 'memory_nodes', 'domain', 'TEXT');
    safeAddColumn(db, 'memory_nodes', 'last_accessed', 'DATETIME');
    safeAddColumn(db, 'memory_nodes', 'lifecycle_state', 'TEXT');
    safeAddColumn(db, 'memory_nodes', 'expires_at', 'DATETIME');
    safeAddColumn(db, 'memory_nodes', 'epistemic_status', 'TEXT');
    safeAddColumn(db, 'memory_nodes', 'identity_scope', 'TEXT');
    // ADR-034 (D1): 1 = "só desta máquina" — fica fora do pacote do Sync Agent. Padrão: compartilhar.
    safeAddColumn(db, 'memory_nodes', 'so_desta_maquina', 'INTEGER DEFAULT 0');
    safeAddColumn(db, 'memory_edges', 'last_accessed', 'DATETIME');
    safeAddColumn(db, 'memory_edges', 'domain', 'TEXT');
    safeAddColumn(db, 'node_metrics', 'last_accessed', 'DATETIME');
    safeAddColumn(db, 'agent_traces', 'correlation_id', 'TEXT');
    safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_lifecycle ON memory_nodes(lifecycle_state)');
    safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_expires ON memory_nodes(expires_at)');
    safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_identity_scope ON memory_nodes(identity_scope)');
    migrateMemoryNodesCheckConstraint(db);
    migrateDomainNodeType(db);
    repairCorruptedNodeMetadata(db);
}

export function ensureUserProfileSchema(db: Database.Database): void {
    const columns = new Set(
        ((db.prepare('PRAGMA table_info(user_profile)').all() as PragmaColumnRow[]) || []).map(c => c.name)
    );
    const addColumn = (sql: string) => {
        try { db.exec(sql); } catch (e) {
            if (!errorMessage(e).includes('duplicate column name')) {
                log.warn('schema_update_failed', errorMessage(e), { sql });
            }
        }
    };

    if (!columns.has('nickname'))             addColumn('ALTER TABLE user_profile ADD COLUMN nickname TEXT');
    if (!columns.has('intent'))               addColumn('ALTER TABLE user_profile ADD COLUMN intent TEXT');
    if (!columns.has('assistant_name'))       addColumn('ALTER TABLE user_profile ADD COLUMN assistant_name TEXT');
    if (!columns.has('goals'))                addColumn('ALTER TABLE user_profile ADD COLUMN goals TEXT');
    if (!columns.has('familiarity'))          addColumn('ALTER TABLE user_profile ADD COLUMN familiarity TEXT');
    if (!columns.has('learning_mode'))        addColumn("ALTER TABLE user_profile ADD COLUMN learning_mode TEXT DEFAULT 'enabled'");
    if (!columns.has('autonomy_level'))       addColumn("ALTER TABLE user_profile ADD COLUMN autonomy_level TEXT DEFAULT 'balanced'");
    if (!columns.has('workspace_path'))       addColumn('ALTER TABLE user_profile ADD COLUMN workspace_path TEXT');
    if (!columns.has('onboarding_completed')) addColumn('ALTER TABLE user_profile ADD COLUMN onboarding_completed INTEGER DEFAULT 0');
    if (!columns.has('created_at'))           addColumn('ALTER TABLE user_profile ADD COLUMN created_at TEXT');

    db.exec(`
        UPDATE user_profile
        SET created_at = COALESCE(created_at, updated_at, CURRENT_TIMESTAMP),
            updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP),
            response_style = COALESCE(response_style, 'adaptive'),
            language_preference = COALESCE(language_preference, 'system'),
            learning_mode = COALESCE(learning_mode, 'enabled'),
            autonomy_level = COALESCE(autonomy_level, 'balanced'),
            onboarding_completed = COALESCE(onboarding_completed, 0)
    `);
}

/**
 * Initialize all database tables, indexes, FTS, and run schema migrations.
 * Returns the inverse-relations map that MemoryManager needs.
 */
export function initializeSchema(db: Database.Database): Record<string, string> {
    db.exec(`
        CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            provider TEXT DEFAULT 'gemini',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            conversation_id TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system', 'tool')),
            content TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id)
        )
    `);
    // Issue 040/041 (campanha "sistema não utilizável", 22/09/2026): sem esta coluna, um anexo
    // entregue de verdade (PPTX, áudio) só existia no instante do outbox — recarregar a página,
    // trocar de navegador ou reabrir uma conversa antiga fazia o anexo sumir da tela pra sempre,
    // mesmo com o arquivo real intacto em disco. `CREATE TABLE IF NOT EXISTS` acima não altera
    // tabelas já existentes — mesmo padrão de migração já usado por CaseMemory/GoalStore/
    // OwnerProfileService: ALTER TABLE ADD COLUMN dentro de try/catch, silencioso quando a coluna
    // já existe (SQLite não tem "ADD COLUMN IF NOT EXISTS").
    try { db.exec('ALTER TABLE messages ADD COLUMN attachments TEXT'); } catch { /* já existe */ }

    db.exec(`
        CREATE TABLE IF NOT EXISTS memory_nodes (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL CHECK(type IN ('identity', 'preference', 'project', 'context', 'fact', 'skill', 'infrastructure', 'trait', 'rule', 'strategy', 'knowledge')),
            name TEXT NOT NULL,
            content TEXT NOT NULL,
            metadata TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS memory_edges (
            from_node TEXT NOT NULL,
            to_node TEXT NOT NULL,
            relation TEXT NOT NULL,
            weight REAL DEFAULT 1.0,
            confidence REAL DEFAULT 1.0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (from_node, to_node, relation),
            FOREIGN KEY (from_node) REFERENCES memory_nodes(id),
            FOREIGN KEY (to_node) REFERENCES memory_nodes(id)
        )
    `);

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_memory_nodes_type ON memory_nodes(type);
        CREATE INDEX IF NOT EXISTS idx_memory_nodes_name ON memory_nodes(name);
        CREATE INDEX IF NOT EXISTS idx_memory_edges_from ON memory_edges(from_node);
        CREATE INDEX IF NOT EXISTS idx_memory_edges_to ON memory_edges(to_node);
        CREATE INDEX IF NOT EXISTS idx_memory_edges_relation ON memory_edges(relation);
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS memory_metrics_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            node_id TEXT NOT NULL,
            pagerank REAL DEFAULT 0.0,
            degree INTEGER DEFAULT 0,
            betweenness REAL DEFAULT 0.0,
            closeness REAL DEFAULT 0.0,
            community_id INTEGER DEFAULT 0,
            recorded_at TEXT DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (node_id) REFERENCES memory_nodes(id)
        )
    `);
    safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_metrics_history_node ON memory_metrics_history(node_id)');
    safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_metrics_history_recorded ON memory_metrics_history(recorded_at)');

    safeAddColumn(db, 'memory_nodes', 'pagerank', 'REAL DEFAULT 0.0');
    safeAddColumn(db, 'memory_nodes', 'degree', 'INTEGER DEFAULT 0');
    safeAddColumn(db, 'memory_nodes', 'betweenness', 'REAL DEFAULT 0.0');
    safeAddColumn(db, 'memory_nodes', 'closeness', 'REAL DEFAULT 0.0');
    safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_pagerank ON memory_nodes(pagerank)');
    safeExec(db, 'CREATE INDEX IF NOT EXISTS idx_memory_nodes_degree ON memory_nodes(degree)');

    // FTS5 migration: remove stale fts_rowid column if present
    const currentCols = (db.prepare('PRAGMA table_info(memory_nodes)').all() as PragmaColumnRow[]).map(c => c.name);
    if (currentCols.includes('fts_rowid')) {
        try { db.exec('DROP TRIGGER IF EXISTS memory_nodes_ai'); } catch (e) { log.warn('fts_migration_cleanup_failed', errorMessage(e)); }
        try { db.exec('DROP TRIGGER IF EXISTS memory_nodes_ad'); } catch (e) { log.warn('fts_migration_cleanup_failed', errorMessage(e)); }
        try { db.exec('DROP TRIGGER IF EXISTS memory_nodes_au'); } catch (e) { log.warn('fts_migration_cleanup_failed', errorMessage(e)); }
        try { db.exec('DROP TABLE IF EXISTS memory_nodes_fts'); } catch (e) { log.warn('fts_migration_cleanup_failed', errorMessage(e)); }

        db.pragma('foreign_keys = OFF');
        db.exec(`CREATE TABLE IF NOT EXISTS memory_nodes_v3 (
            id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL,
            metadata TEXT DEFAULT '{}', pagerank REAL DEFAULT 0.0, degree INTEGER DEFAULT 0,
            betweenness REAL DEFAULT 0.0, closeness REAL DEFAULT 0.0, community_id INTEGER DEFAULT 0,
            context_type TEXT, classification_score REAL DEFAULT 0, last_accessed TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        )`);
        db.exec(`INSERT INTO memory_nodes_v3 SELECT id, type, name, content, metadata, pagerank, degree, betweenness, closeness, community_id, context_type, classification_score, last_accessed, created_at, updated_at FROM memory_nodes`);
        db.exec('DROP TABLE memory_nodes');
        db.exec('ALTER TABLE memory_nodes_v3 RENAME TO memory_nodes');
        db.pragma('foreign_keys = ON');
        log.info('[MemorySchema] Migrated: removed fts_rowid column');
    }

    // `CREATE VIRTUAL TABLE IF NOT EXISTS` só checa se JÁ EXISTE uma tabela com esse NOME — não
    // valida se o schema dela bate com o que está sendo pedido. Instâncias cuja `memory_nodes_fts`
    // foi criada ANTES de o código passar a declarar `content='memory_nodes'` (external content
    // table) ficam presas para sempre com uma tabela FTS5 standalone: guarda sua PRÓPRIA cópia de
    // texto, sem nenhum trigger de sincronização com `memory_nodes`, e o `rowid` dela não tem
    // relação garantida com o `rowid` de `memory_nodes` depois de qualquer INSERT/DELETE — o JOIN
    // `f.rowid = n.rowid` usado em toda busca (DashboardMemoryRepository, CognitiveDomains,
    // graphRepository) passa a comparar linhas que não se correspondem mais.
    //
    // Achado real (16/08/2026, banco de produção): buscar "river" devolvia 2 nós sem NENHUMA
    // relação com a palavra (confirmado: nem name nem content continham "river"). `memory_nodes`
    // tinha 86 linhas, `memory_nodes_fts` só 54 — o índice nunca foi repovoado desde que ficou
    // desincronizado. A lógica de rebuild antiga (`ftsCount === 0`) nunca disparava porque a
    // tabela antiga não estava vazia, só desconectada — "vazio" nunca foi a pergunta certa.
    const existingFtsSql = (db.prepare(
        `SELECT sql FROM sqlite_master WHERE type='table' AND name='memory_nodes_fts'`
    ).get() as { sql: string } | undefined)?.sql;
    const hadSchemaMismatch = !!existingFtsSql && !existingFtsSql.includes(`content='memory_nodes'`);
    if (hadSchemaMismatch) {
        log.warn('[MemorySchema] memory_nodes_fts existe com schema antigo (sem content=memory_nodes, standalone) — recriando desconectada do zero.');
        try { db.exec('DROP TABLE memory_nodes_fts'); } catch (e) { log.warn('fts_schema_migration_failed', errorMessage(e)); }
    }

    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memory_nodes_fts USING fts5(name, content, type, content='memory_nodes')`);

    // `SELECT count(*) FROM <fts5 external-content table>` NÃO reflete se o índice de busca já
    // foi construído — numa external-content table, a contagem espelha `memory_nodes` (a tabela
    // de conteúdo), sempre, mesmo com o índice interno (`memory_nodes_fts_data`) vazio logo após
    // o CREATE. Confirmado experimentalmente: `ftsCount === nodeCount` é verdade tanto antes
    // quanto depois de rodar 'rebuild' — nenhum dos dois lados mede a pergunta que importa ("o
    // índice tem as entradas de busca de verdade?").
    //
    // `memory_nodes_fts` não tem NENHUM trigger de sincronização (confirmado:
    // `SELECT * FROM sqlite_master WHERE type='trigger'` vazio) — é uma external-content table
    // pura, sem `INSERT`/`UPDATE`/`DELETE` espelhados automaticamente pelo SQLite nem por código
    // da aplicação a cada `memory_write`. Isso significa que o rebuild em boot é o ÚNICO ponto de
    // sincronização que existe: rodar só "quando a tabela acabou de ser criada" deixaria todo nó
    // escrito ENTRE dois restarts permanentemente de fora do índice até o restart seguinte —
    // mesma classe de bug que motivou esta investigação, só que para nós novos em vez de
    // antigos. Por isso o rebuild roda incondicionalmente em todo boot, não só quando o schema
    // acabou de ser corrigido. Custo: escala com o número de nós (dezenas a poucos milhares
    // nesta aplicação), evento de boot, não de request — não precisa ser incremental para ser
    // barato nesta escala.
    try {
        log.info('[MemorySchema] Rebuilding FTS index...');
        db.exec(`INSERT INTO memory_nodes_fts(memory_nodes_fts) VALUES('rebuild')`);
    } catch (e) {
        log.warn('[MemorySchema] FTS rebuild needed:', errorMessage(e));
        try {
            db.exec('DROP TABLE IF EXISTS memory_nodes_fts');
            db.exec(`CREATE VIRTUAL TABLE memory_nodes_fts USING fts5(name, content, type, content='memory_nodes')`);
            db.exec(`INSERT INTO memory_nodes_fts(memory_nodes_fts) VALUES('rebuild')`);
            log.info('[MemorySchema] FTS index rebuilt successfully');
        } catch (rebuildErr) {
            log.error('[MemorySchema] FTS rebuild failed:', errorMessage(rebuildErr));
        }
    }

    db.exec(`
        CREATE TABLE IF NOT EXISTS graph_snapshots (
            id TEXT PRIMARY KEY,
            label TEXT,
            node_count INTEGER,
            edge_count INTEGER,
            snapshot_data TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS agent_traces (
            id TEXT PRIMARY KEY,
            conversation_id TEXT,
            correlation_id TEXT,
            step INTEGER,
            decision TEXT,
            tool TEXT,
            input TEXT,
            output TEXT,
            provider TEXT,
            duration_ms INTEGER,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS agent_config (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            config_json TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            is_active BOOLEAN DEFAULT 1
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS memory (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            category TEXT DEFAULT 'system',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS user_profile (
            user_id TEXT PRIMARY KEY,
            name TEXT,
            nickname TEXT,
            intent TEXT,
            language_preference TEXT DEFAULT 'pt-BR',
            response_style TEXT DEFAULT 'amigável',
            expertise TEXT,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

    ensureUserProfileSchema(db);
    ensureMemorySchema(db);
    ensureCMISchema(db);
    ensureResultadosSchema(db);

    return { ...INVERSE_RELATIONS };
}

/**
 * Schema para o Conversational Memory Index (CMI).
 * Episódios conversacionais indexados semanticamente.
 * Separado do grafo semântico (memory_nodes) — camada episódica, não factual.
 */
export function ensureCMISchema(db: Database.Database): void {
    try {
        db.exec(`
            CREATE TABLE IF NOT EXISTS conversation_chunks (
                id TEXT PRIMARY KEY,
                session_key TEXT NOT NULL,
                conversation_id TEXT NOT NULL,
                start_seq INTEGER NOT NULL,
                end_seq INTEGER NOT NULL,
                start_timestamp INTEGER NOT NULL,
                end_timestamp INTEGER NOT NULL,
                summary TEXT NOT NULL,
                topics TEXT NOT NULL DEFAULT '[]',
                entities TEXT NOT NULL DEFAULT '[]',
                intent TEXT NOT NULL DEFAULT '',
                messages TEXT NOT NULL DEFAULT '[]',
                embedding BLOB,
                workflow_id TEXT,
                tools_used TEXT NOT NULL DEFAULT '[]',
                chunk_quality REAL NOT NULL DEFAULT 0.5,
                cut_trigger TEXT NOT NULL DEFAULT 'window_size',
                created_at INTEGER NOT NULL,
                last_accessed_at INTEGER,
                access_count INTEGER NOT NULL DEFAULT 0,
                expires_at INTEGER
            )
        `);
        const tryIdx = (sql: string) => { try { db.exec(sql); } catch { /* exists */ } };
        tryIdx('CREATE INDEX IF NOT EXISTS idx_cmi_session_time ON conversation_chunks(session_key, start_timestamp DESC)');
        tryIdx('CREATE INDEX IF NOT EXISTS idx_cmi_quality ON conversation_chunks(chunk_quality DESC)');
        tryIdx('CREATE INDEX IF NOT EXISTS idx_cmi_expires ON conversation_chunks(expires_at)');
        tryIdx('CREATE INDEX IF NOT EXISTS idx_cmi_created ON conversation_chunks(created_at DESC)');
    } catch (e) {
        log.warn('ensureCMISchema', `CMI schema error: ${String(e)}`);
    }
}
