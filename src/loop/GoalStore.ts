/**
 * GoalStore — Persistência de goals em SQLite.
 *
 * Goals sobrevivem a restarts. Um usuário tem no máximo 1 goal ativo por sessão
 * (bounded autonomy). Goals expirados são limpos automaticamente via expireStale().
 *
 * Segue o mesmo padrão do WorkflowEngine: recebe SqliteDb no construtor
 * e cria a tabela na inicialização.
 */

import { createLogger } from '../shared/AppLogger';
import { podeMudarOAmbiente } from '../tools/exec_command';
import { argumentosParaMostrar, linhaDaExecucao, semSigilosos } from '../shared/argumentosDaChamada';
import { quandoParaOUsuario } from '../shared/horaLocal';
import { Goal, GoalStatus, GoalBlocker, GoalAttempt, PlanStep, SuccessCriterion } from './GoalTypes';

const log = createLogger('GoalStore');

/** Vale na gravação e na correção posterior: a ação autoaprovada entra como `failure` e só depois vira `success`. */
const marcarMudanca = (a: GoalAttempt): GoalAttempt =>
    a.result !== 'failure' && podeMudarOAmbiente(a.toolName, a.args ?? {}) ? { ...a, podeTerMudadoOAmbiente: true } : a;

/** A tentativa como fica no banco: o que já foi feito não precisa mais do valor sigiloso. */
const tentativaParaGravar = (a: GoalAttempt): GoalAttempt => ({
    ...a,
    args: semSigilosos(a.toolName, a.args),
    ...(a.mutations ? { mutations: a.mutations.map(m => ({
        ...m, originalArgs: semSigilosos(m.originalTool, m.originalArgs), finalArgs: semSigilosos(m.finalTool, m.finalArgs),
    })) } : {}),
});

/** O plano como fica no banco: o passo por fazer guarda o valor de que precisa; o concluído, ou o de um objetivo encerrado, não. */
function planoParaGravar(plano: PlanStep[], encerrado: boolean): PlanStep[] {
    const limpar = (s: PlanStep): PlanStep => ({
        ...s,
        ...(s.toolName && s.toolArgs ? { toolArgs: semSigilosos(s.toolName, s.toolArgs) } : {}),
        ...(s.fallbackSteps ? { fallbackSteps: s.fallbackSteps.map(limpar) } : {}),
    });
    return plano.map(s => (encerrado || s.status === 'completed' ? limpar(s) : s));
}

const ESTADOS_FINAIS: readonly string[] = ['completed', 'failed', 'abandoned'];
const VIVOS = `status IN ('active', 'executing', 'blocked', 'replanning')`;
/** O objetivo que parou de esperar a pessoa e ainda não foi retomado (ADR-057, emenda). */
const RETOMAVEL = `status = 'abandoned' AND json_extract(parada, '$.venceuEm') IS NOT NULL AND json_extract(parada, '$.retomadoEm') IS NULL`;

type SqliteDb = {
    prepare(sql: string): {
        run(...params: unknown[]): { changes: number };
        get(...params: unknown[]): unknown;
        all(...params: unknown[]): unknown[];
    };
    exec(sql: string): void;
    transaction(fn: any): any;
};

interface GoalRow {
    id: string;
    session_key: string;
    conversation_id: string;
    user_intent: string;
    objective: string;
    status: string;
    current_plan: string | null;
    attempts: string | null;
    blockers: string | null;
    tools_tried: string | null;
    strategies_tried: string | null;
    next_action: string | null;
    cycle_focus: string | null;
    retry_budget: number;
    replan_budget: number;
    confidence: number;
    requires_auth: number;
    authorization_scope: string | null;
    pending_txn_id: string | null;
    created_at: number;
    updated_at: number;
    expires_at: number;
    completed_at: number | null;
    is_construction: number;
    roadmap: string | null;
    current_milestone_index: number;
    allow_roadmap_adjustment: number;
    success_criteria: string | null;
    sent_artifacts: string | null;
    plan_generation: number;
    delivery_tools_ever_promised: string | null;
    modalidade: string | null;
    marco_iniciado_em: number | null;
    pergunta_pendente: string | null;
    skills_do_plano: string | null;
    parada: string | null;
    acao_em_curso: string | null;
}

export class GoalStore {
    private readonly db: SqliteDb;

    // Motivo (texto livre) da última transição para 'abandoned' de cada goal — efêmero, nunca
    // persistido (mesma natureza de cache-de-processo de GoalOrchestrator.recentCompletedGoals).
    // O checkpoint em GoalExecutionLoop.ts (goal.status==='abandoned', entre ciclos) só sabia
    // mostrar UMA mensagem fixa ("nova mensagem do usuário"), mesmo quando o motivo real era
    // outro (ex: /cancelar explícito — ver GoalOrchestrator.cancelActiveGoal). A janela entre
    // setStatus('abandoned') e o checkpoint do mesmo ciclo é de milissegundos, no mesmo
    // processo — não precisa sobreviver a um restart.
    private readonly abandonReasons = new Map<string, string>();

    // Mensagens comuns (não-comando) enviadas pelo usuário ENQUANTO o goal já estava em
    // execução — ver GoalOrchestrator.trySupplementActiveGoal() / MessageBus.ts (desvia a
    // mensagem para cá em vez de criar um goal novo na fila). Efêmero, mesma natureza de
    // abandonReasons acima: só precisa sobreviver dentro do mesmo processo, entre o instante em
    // que a mensagem chega e o próximo checkpoint de ciclo de GoalExecutionLoop.runLoopInternal()
    // ler. Se o goal terminar antes de alguém consumir, MessageBus.ts detecta a sobra (goal
    // recém-terminado com supplements não-lidos) e reprocessa como mensagem nova — nunca perde
    // silenciosamente o que o usuário mandou.
    private readonly supplements = new Map<string, string[]>();

    constructor(db: SqliteDb) {
        this.db = db;
        this.initSchema();
    }

    private initSchema(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS goals (
                id                 TEXT PRIMARY KEY,
                session_key        TEXT NOT NULL,
                conversation_id    TEXT NOT NULL,
                user_intent        TEXT NOT NULL,
                objective          TEXT NOT NULL,
                status             TEXT NOT NULL DEFAULT 'active',
                current_plan       TEXT,
                attempts           TEXT,
                blockers           TEXT,
                tools_tried        TEXT,
                strategies_tried   TEXT,
                next_action        TEXT,
                cycle_focus        TEXT,
                retry_budget       INTEGER NOT NULL DEFAULT 5,
                replan_budget      INTEGER NOT NULL DEFAULT 3,
                confidence         REAL NOT NULL DEFAULT 0.85,
                requires_auth      INTEGER NOT NULL DEFAULT 0,
                authorization_scope TEXT,
                pending_txn_id     TEXT,
                created_at         INTEGER NOT NULL,
                updated_at         INTEGER NOT NULL,
                expires_at         INTEGER NOT NULL,
                completed_at       INTEGER,
                is_construction    INTEGER NOT NULL DEFAULT 0,
                roadmap            TEXT,
                current_milestone_index INTEGER NOT NULL DEFAULT 0,
                allow_roadmap_adjustment INTEGER NOT NULL DEFAULT 1,
                success_criteria       TEXT,
                plan_generation    INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_goals_session ON goals(session_key, status);
            CREATE INDEX IF NOT EXISTS idx_goals_conversation ON goals(conversation_id, status);
            CREATE INDEX IF NOT EXISTS idx_goals_expires ON goals(expires_at, status);
        `);
        // Migração retrocompatível: adiciona colunas em bancos existentes
        try { this.db.exec('ALTER TABLE goals ADD COLUMN cycle_focus TEXT'); } catch { /* já existe */ }
        try { this.db.exec('ALTER TABLE goals ADD COLUMN is_construction INTEGER NOT NULL DEFAULT 0'); } catch { /* já existe */ }
        try { this.db.exec('ALTER TABLE goals ADD COLUMN roadmap TEXT'); } catch { /* já existe */ }
        try { this.db.exec('ALTER TABLE goals ADD COLUMN current_milestone_index INTEGER NOT NULL DEFAULT 0'); } catch { /* já existe */ }
        try { this.db.exec('ALTER TABLE goals ADD COLUMN allow_roadmap_adjustment INTEGER NOT NULL DEFAULT 1'); } catch { /* já existe */ }
        try { this.db.exec('ALTER TABLE goals ADD COLUMN success_criteria TEXT'); } catch { /* já existe */ }
        try { this.db.exec('ALTER TABLE goals ADD COLUMN sent_artifacts TEXT'); } catch { /* já existe */ }
        // Sprint de Provenance: DEFAULT 0 preenche goals já existentes com geração única (0) —
        // idêntico ao comportamento anterior a esta migração para eles (nenhuma distinção de
        // geração existia, então tratar tudo como "a mesma geração" não muda nada observável).
        try { this.db.exec('ALTER TABLE goals ADD COLUMN plan_generation INTEGER NOT NULL DEFAULT 0'); } catch { /* já existe */ }
        // Campanha "O8 — Contrato de Modalidade": mesmo padrão de sent_artifacts (TEXT, JSON,
        // sem DEFAULT — goal legado sem a coluna vira `[]` via parseJson em rowToGoal()).
        try { this.db.exec('ALTER TABLE goals ADD COLUMN delivery_tools_ever_promised TEXT'); } catch { /* já existe */ }
        // ADR-048: pedido falado. NULL = texto (goal legado ou pedido escrito).
        try { this.db.exec('ALTER TABLE goals ADD COLUMN modalidade TEXT'); } catch { /* já existe */ }
        // Quando o marco atual começou (epoch ms). NULL = 1º marco ou goal sem roteiro: valem todas as tentativas.
        try { this.db.exec('ALTER TABLE goals ADD COLUMN marco_iniciado_em INTEGER'); } catch { /* já existe */ }
        // ADR-057: a pergunta de um goal parado à espera do usuário (senha recusada, autorização, uma escolha).
        try { this.db.exec('ALTER TABLE goals ADD COLUMN pergunta_pendente TEXT'); } catch { /* já existe */ }
        // ADR-059, incremento 4: as skills que o plano vigente escolheu (JSON). NULL = nenhuma (goal legado ou plano sem skill).
        try { this.db.exec('ALTER TABLE goals ADD COLUMN skills_do_plano TEXT'); } catch { /* já existe */ }
        // ADR-057, emenda de 24/12/2026 (JSON). `parada`: quando o objetivo parou de esperar a pessoa; NULL = nunca parou assim.
        // `acao_em_curso`: a ação aprovada que começou e ainda não teve o resultado registrado.
        try { this.db.exec('ALTER TABLE goals ADD COLUMN parada TEXT'); } catch { /* já existe */ }
        try { this.db.exec('ALTER TABLE goals ADD COLUMN acao_em_curso TEXT'); } catch { /* já existe */ }
        log.info('[GoalStore] schema ready');
    }

    // ── Criação ───────────────────────────────────────────────────────────────

    create(params: Omit<Goal, 'id' | 'createdAt' | 'updatedAt'>): Goal {
        const now = Date.now();
        const rand = Math.random().toString(36).slice(2, 7);
        const goal: Goal = {
            ...params,
            id: `goal_${now}_${rand}`,
            createdAt: now,
            updatedAt: now,
            // Normaliza para o mesmo default (0) já gravado no INSERT abaixo — sem isso, o
            // objeto em memória devolvido por create() divergia do que uma leitura subsequente
            // via getById() (que sempre passa por rowToGoal()'s `row.plan_generation ?? 0`)
            // devolveria, quebrando a invariante documentada em domainTypes.ts ("em runtime,
            // todo Goal sempre tem um número real aqui, nunca undefined").
            planGeneration: params.planGeneration ?? 0,
        };

        this.db.prepare(`
            INSERT INTO goals (
                id, session_key, conversation_id, user_intent, objective,
                status, current_plan, attempts, blockers, tools_tried, strategies_tried,
                next_action, cycle_focus, retry_budget, replan_budget, confidence,
                requires_auth, authorization_scope, pending_txn_id,
                created_at, updated_at, expires_at, completed_at,
                is_construction, roadmap, current_milestone_index, allow_roadmap_adjustment,
                success_criteria, plan_generation, sent_artifacts, delivery_tools_ever_promised, modalidade, marco_iniciado_em
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(
            goal.id,
            goal.sessionKey,
            goal.conversationId,
            // O pedido do usuário é gravado ÍNTEGRO. Ele era cortado em 300 chars aqui (desde o primeiro
            // commit, sem motivo registrado), e como todo replan relê o goal do banco, o Planner passava
            // a planejar sobre um pedido truncado — a frase decisiva de um pedido longo ("...me envio o
            // arquivo .py", no fim de 1.509 chars) desaparecia do replan (issue 048, S-E). O primeiro plano
            // já usa o texto integral (objeto em memória) e cada consumidor que precisa de uma versão curta
            // (logs, mensagem de falha) corta no ponto de uso; a coluna é TEXT, sem limite. Cortar aqui de
            // novo, mesmo com um teto "generoso", seria voltar a perder pedido em silêncio.
            goal.userIntent,
            goal.objective.slice(0, 500),
            goal.status,
            JSON.stringify(planoParaGravar(goal.currentPlan ?? [], ESTADOS_FINAIS.includes(goal.status))),
            JSON.stringify((goal.attempts ?? []).map(tentativaParaGravar)),
            JSON.stringify(goal.blockers ?? []),
            JSON.stringify(goal.toolsTried ?? []),
            JSON.stringify(goal.strategiesTried ?? []),
            goal.nextAction ?? null,
            goal.cycleFocus ?? null,
            goal.retryBudget,
            goal.replanBudget,
            goal.confidence,
            goal.requiresAuth ? 1 : 0,
            JSON.stringify(goal.authorizationScope ?? []),
            goal.pendingTxnId ?? null,
            goal.createdAt,
            goal.updatedAt,
            goal.expiresAt,
            goal.completedAt ?? null,
            goal.isConstruction ? 1 : 0,
            JSON.stringify(goal.roadmap ?? []),
            goal.currentMilestoneIndex ?? 0,
            goal.allowRoadmapAdjustment !== false ? 1 : 0,
            JSON.stringify(goal.successCriteria ?? []),
            goal.planGeneration ?? 0,
            // Issue 035 (H1): estas duas colunas ficavam fora do INSERT — um Goal criado já com sentArtifacts ou
            // deliveryToolsEverPromised perdia o valor em silêncio (o objeto em memória tinha, a leitura seguinte
            // não). Achado pela auditoria "campos aceitos × campos gravados" que a issue pediu.
            JSON.stringify(goal.sentArtifacts ?? []),
            JSON.stringify(goal.deliveryToolsEverPromised ?? []),
            goal.modalidade ?? null,
            goal.marcoIniciadoEm ?? null,
        );

        log.info(`[GoalStore] created goal=${goal.id} session=${goal.sessionKey}`);
        return goal;
    }

    // ── Leitura ───────────────────────────────────────────────────────────────

    getById(id: string): Goal | null {
        const row = this.db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as GoalRow | undefined;
        return row ? this.rowToGoal(row) : null;
    }

    /** Retorna o goal ativo mais recente da sessão. Máximo 1 ativo por sessão. */
    getActiveBySession(sessionKey: string): Goal | null {
        const row = this.db.prepare(`
            SELECT * FROM goals
            WHERE session_key = ? AND status IN ('active', 'executing', 'blocked', 'replanning')
            ORDER BY created_at DESC LIMIT 1
        `).get(sessionKey) as GoalRow | undefined;
        return row ? this.rowToGoal(row) : null;
    }

    getByTxnId(txnId: string): Goal | null {
        const row = this.db.prepare(`
            SELECT * FROM goals
            WHERE pending_txn_id = ?
            AND status IN ('active', 'executing', 'blocked', 'replanning')
        `).get(txnId) as GoalRow | undefined;
        return row ? this.rowToGoal(row) : null;
    }

    /** Retorna todos os goals não-terminais (para log de shutdown e recovery). */
    getAllActive(): Goal[] {
        const rows = this.db.prepare(`
            SELECT * FROM goals
            WHERE status IN ('active', 'executing', 'blocked', 'replanning')
            ORDER BY created_at DESC
        `).all() as GoalRow[];
        return rows.map(r => this.rowToGoal(r));
    }

    /**
     * Retorna os goals mais recentes de uma sessão (qualquer status), mais recente primeiro.
     * Usado para recuperar `sentArtifacts` de goals passados da mesma sessão — esse campo é
     * persistido em SQLite por goal, então sobrevive tanto à limpeza de sessões inativas em
     * memória (SessionManager.deliveredArtifacts, apagado após 10-15min sem atividade) quanto
     * a reinícios do processo.
     */
    getRecentBySession(sessionKey: string, limit = 5): Goal[] {
        const rows = this.db.prepare(`
            SELECT * FROM goals
            WHERE session_key = ?
            ORDER BY created_at DESC
            LIMIT ?
        `).all(sessionKey, limit) as GoalRow[];
        return rows.map(r => this.rowToGoal(r));
    }

    /**
     * Estatísticas de precedente da sessão antes de um timestamp — quantos goals terminais
     * (completed/failed/abandoned) já existiram nesta sessão, e quantos deles tiveram sucesso.
     * Mesma query de `newclaw-kernel-adapter/src/runtime/NewClawReadOnlyClient.ts`
     * (`precedenteStats`), reaproveitando a conexão já aberta pelo GoalStore em vez de abrir uma
     * segunda conexão sqlite só para o Cognitive Kernel Gate calcular `GoalLike.precedente`.
     */
    getPrecedentStats(sessionKey: string, beforeTimestamp: number): { completados: number; terminais: number } {
        const rows = this.db.prepare(`
            SELECT status, COUNT(*) as n
            FROM goals
            WHERE session_key = ?
              AND created_at < ?
              AND status IN ('completed', 'failed', 'abandoned')
            GROUP BY status
        `).all(sessionKey, beforeTimestamp) as { status: string; n: number }[];
        let completados = 0;
        let terminais = 0;
        for (const row of rows) {
            terminais += row.n;
            if (row.status === 'completed') completados += row.n;
        }
        return { completados, terminais };
    }

    // ── Atualização ───────────────────────────────────────────────────────────

    /**
     * Sprint 0.10 (achado L04): `update()` grava qualquer campo do patch, incluindo `status`,
     * sem validar a transição — só `setStatus()` validava, mas a maioria dos call sites reais
     * (`GoalExecutionLoop`/`GoalOrchestrator`) grava `status` via `update()` diretamente, nunca
     * passando por `setStatus()`. `update()` agora valida `status` (quando presente no patch)
     * contra a MESMA `ALLOWED_TRANSITIONS` usada por `setStatus()` — nenhuma segunda tabela,
     * nenhuma segunda regra. Transição inválida: `status` é descartado do patch (log de aviso),
     * o resto do patch (currentPlan, blockers, etc.) continua sendo aplicado normalmente — um
     * `update()` real frequentemente combina `status` com outros campos no mesmo patch, e
     * rejeitar a chamada inteira por causa só do `status` derrubaria escritas legítimas.
     */
    update(id: string, patch: Partial<Goal>): void {
        const now = Date.now();
        const sets: string[] = ['updated_at = ?'];
        const values: unknown[] = [now];

        let statusToWrite = patch.status;
        let encerrado = false;
        if (statusToWrite !== undefined || patch.currentPlan !== undefined) {
            const current = (this.db.prepare('SELECT status FROM goals WHERE id = ?').get(id) as { status: string } | undefined)?.status;
            if (statusToWrite !== undefined && current !== undefined && !GoalStore.isTransitionAllowed(current, statusToWrite)) {
                log.warn(`[GoalStore] blocked invalid transition: ${current} → ${statusToWrite} for goal=${id} (update())`);
                statusToWrite = undefined;
            }
            encerrado = ESTADOS_FINAIS.includes(statusToWrite ?? current ?? '');
            if (encerrado && statusToWrite !== undefined) this.limparAoEncerrar(id);
        }

        if (statusToWrite !== undefined)           { sets.push('status = ?');             values.push(statusToWrite); }
        if (patch.currentPlan !== undefined)       { sets.push('current_plan = ?');       values.push(JSON.stringify(planoParaGravar(patch.currentPlan, encerrado))); }
        if (patch.attempts !== undefined)          { sets.push('attempts = ?');           values.push(JSON.stringify(patch.attempts.map(tentativaParaGravar))); }
        if (patch.blockers !== undefined)          { sets.push('blockers = ?');           values.push(JSON.stringify(patch.blockers)); }
        if (patch.toolsTried !== undefined)        { sets.push('tools_tried = ?');        values.push(JSON.stringify(patch.toolsTried)); }
        if (patch.strategiesTried !== undefined)   { sets.push('strategies_tried = ?');   values.push(JSON.stringify(patch.strategiesTried)); }
        if (patch.nextAction !== undefined)        { sets.push('next_action = ?');        values.push(patch.nextAction); }
        if (patch.cycleFocus !== undefined)         { sets.push('cycle_focus = ?');         values.push(patch.cycleFocus ?? null); }
        if (patch.isConstruction !== undefined)    { sets.push('is_construction = ?');    values.push(patch.isConstruction ? 1 : 0); }
        if (patch.roadmap !== undefined)           { sets.push('roadmap = ?');           values.push(JSON.stringify(patch.roadmap)); }
        if (patch.currentMilestoneIndex !== undefined) { sets.push('current_milestone_index = ?'); values.push(patch.currentMilestoneIndex); }
        if (patch.marcoIniciadoEm !== undefined)   { sets.push('marco_iniciado_em = ?');   values.push(patch.marcoIniciadoEm); }
        if (patch.allowRoadmapAdjustment !== undefined) { sets.push('allow_roadmap_adjustment = ?'); values.push(patch.allowRoadmapAdjustment ? 1 : 0); }
        if (patch.successCriteria !== undefined)       { sets.push('success_criteria = ?');       values.push(JSON.stringify(patch.successCriteria)); }
        if (patch.sentArtifacts !== undefined)         { sets.push('sent_artifacts = ?');         values.push(JSON.stringify(patch.sentArtifacts)); }
        if (patch.planGeneration !== undefined)        { sets.push('plan_generation = ?');        values.push(patch.planGeneration); }
        if (patch.deliveryToolsEverPromised !== undefined) { sets.push('delivery_tools_ever_promised = ?'); values.push(JSON.stringify(patch.deliveryToolsEverPromised)); }
        if (patch.skillsDoPlano !== undefined)     { sets.push('skills_do_plano = ?');    values.push(JSON.stringify(patch.skillsDoPlano)); }
        if (patch.retryBudget !== undefined)       { sets.push('retry_budget = ?');       values.push(patch.retryBudget); }
        if (patch.replanBudget !== undefined)      { sets.push('replan_budget = ?');      values.push(patch.replanBudget); }
        if (patch.confidence !== undefined)        { sets.push('confidence = ?');         values.push(patch.confidence); }
        if (patch.requiresAuth !== undefined)      { sets.push('requires_auth = ?');      values.push(patch.requiresAuth ? 1 : 0); }
        if (patch.authorizationScope !== undefined){ sets.push('authorization_scope = ?'); values.push(JSON.stringify(patch.authorizationScope)); }
        // 'pendingTxnId' in patch (não !== undefined): Sprint 0.10 (achado L04, bug B) —
        // resumeGoal()/abortGoalFromAuth() passam `{pendingTxnId: undefined}` para LIMPAR a
        // transação pendente; `!== undefined` nunca é true para um valor literal `undefined`,
        // então o campo nunca era de fato limpo (pending_txn_id ficava órfão no banco depois de
        // resume/abort). `in` distingue "chave ausente do patch" (não mexer) de "chave presente
        // com valor undefined" (limpar para NULL).
        if ('pendingTxnId' in patch)                { sets.push('pending_txn_id = ?');     values.push(patch.pendingTxnId ?? null); }
        // Quem limpa o pedido já registrou o que a ação aprovada fez (ou vai registrar em seguida, na mesma função).
        if ('pendingTxnId' in patch && !patch.pendingTxnId) sets.push('acao_em_curso = NULL');
        // ADR-057: mesma regra do pendingTxnId — `{ perguntaPendente: undefined }` LIMPA a pergunta.
        if ('perguntaPendente' in patch)            { sets.push('pergunta_pendente = ?');  values.push(patch.perguntaPendente ?? null); }
        if (patch.completedAt !== undefined)       { sets.push('completed_at = ?');       values.push(patch.completedAt); }
        // ADR-024 etapa 6: prorrogação do prazo no modo experimental de aviso.
        if (patch.expiresAt !== undefined)         { sets.push('expires_at = ?');         values.push(patch.expiresAt); }

        values.push(id);
        this.db.prepare(`UPDATE goals SET ${sets.join(', ')} WHERE id = ?`).run(...values);

        // Loga mudança de status inline (update() é usado tanto quanto setStatus)
        if (statusToWrite !== undefined) {
            log.info(`[GoalStore] goal=${id} → ${statusToWrite}`);
        }
        if (patch.replanBudget !== undefined) {
            log.debug(`[GoalStore] goal=${id} replanBudget=${patch.replanBudget}`);
        }
        if (patch.retryBudget !== undefined) {
            log.debug(`[GoalStore] goal=${id} retryBudget=${patch.retryBudget}`);
        }
    }

    // ── Máquina de estados explícita ─────────────────────────────────────────
    // Cada estado lista exatamente quais transições são permitidas.
    // Estados terminais (completed, failed, abandoned) não permitem saída.
    //
    // Sprint 0.10 (achado L04): tabela corrigida contra o comportamento REAL do runtime, não
    // só a intenção original — auditoria empírica de todo call site que grava `status` em
    // GoalExecutionLoop.ts/GoalOrchestrator.ts encontrou 2 pares legítimos e recorrentes que
    // faltavam:
    //   - active→replanning: todo goal, sem exceção, vai de 'active' (criado por
    //     GoalOrchestrator) direto para 'replanning' no planejamento inicial
    //     (GoalExecutionLoop.ts, início de executeGoal/runLoop) — nunca passa por 'executing'
    //     antes de planejar pela primeira vez.
    //   - replanning→blocked: quando Q2 (RiskAnalyzer) bloqueia um replan, ou quando um bonus
    //     replan é concedido, o código grava 'replanning' e, na sequência, addBlocker() força
    //     'blocked' — um encadeamento real e intencional (registrar o blocker do replan que
    //     falhou), não um bug de sequenciamento.
    //   - replanning→completed (issue 065c, 06/10/2026): um plano rejeitado na admissão (issue 059; e o caminho
    //     antigo CR#3 do Q2) deixa o goal em 'replanning' com plano vazio, e o loop segue para a validação — que
    //     pode concluir que o objetivo JÁ foi atingido pelas etapas anteriores. Recusar a transição deixava o goal
    //     preso em 'replanning' para sempre: produção, goal_1791338195216_r6ppm (ENADE) concluído às 23:12, mas o
    //     painel (que pergunta "há goal ativo?" a cada 1,5 s) mostrou "Ajustando o plano..." indefinidamente e
    //     nunca buscou a resposta já pronta. Mesmo critério da Sprint 0.10: par legítimo observado no runtime real.
    private static readonly ALLOWED_TRANSITIONS: Record<string, GoalStatus[]> = {
        active:      ['executing', 'replanning', 'abandoned'],
        executing:   ['blocked', 'replanning', 'completed', 'failed', 'abandoned'],
        blocked:     ['executing', 'replanning', 'failed', 'abandoned'],
        replanning:  ['executing', 'blocked', 'completed', 'failed', 'abandoned'],
        completed:   [],  // terminal — sem saída
        failed:      [],  // terminal — sem saída
        abandoned:   [],  // terminal — sem saída
    };

    /**
     * Self-transição (`from === to`) é sempre permitida — vários call sites reescrevem o
     * `status` atual como parte de um patch maior (ex: `update(id, {currentPlan, status:
     * 'executing'})` enquanto o goal já está `'executing'`); isso não é uma transição de
     * estado real, é uma reafirmação redundante do mesmo estado, e recusá-la derrubaria
     * escritas legítimas sem nenhum ganho de segurança.
     */
    private static isTransitionAllowed(from: string, to: GoalStatus): boolean {
        if (from === to) return true;
        return (GoalStore.ALLOWED_TRANSITIONS[from] ?? []).includes(to);
    }

    private aoEncerrar?: (txnId: string) => void;
    /** Quem cuida do pedido de aprovação que um objetivo encerrado deixou sem decisão (o `WorkflowEngine`, ligado pelo `GoalOrchestrator`). */
    aoEncerrarComPedido(fn: (txnId: string) => void): void {
        this.aoEncerrar = fn;
    }

    /** O objetivo vai terminar: o plano perde o valor sigiloso e o pedido de aprovação sem decisão acaba. Antes de limpar `pending_txn_id`. */
    private limparAoEncerrar(id: string): void {
        const row = this.db.prepare('SELECT current_plan, pending_txn_id FROM goals WHERE id = ?').get(id) as Pick<GoalRow, 'current_plan' | 'pending_txn_id'> | undefined;
        if (!row) return;
        const limpo = JSON.stringify(planoParaGravar(this.parseJson<PlanStep[]>(row.current_plan, []), true));
        if (row.current_plan && limpo !== row.current_plan) this.db.prepare('UPDATE goals SET current_plan = ? WHERE id = ?').run(limpo, id);
        if (row.pending_txn_id) this.aoEncerrar?.(row.pending_txn_id);
    }

    setStatus(id: string, status: GoalStatus): void {
        const now = Date.now();
        const prev = (this.db.prepare('SELECT status FROM goals WHERE id = ?').get(id) as { status: string } | undefined)?.status ?? '?';

        // Validação da máquina de estados — mesmo predicate usado por update() (isTransitionAllowed)
        if (prev !== '?' && !GoalStore.isTransitionAllowed(prev, status)) {
            log.warn(`[GoalStore] blocked invalid transition: ${prev} → ${status} for goal=${id}`);
            return;
        }

        const isTerminal = ESTADOS_FINAIS.includes(status);
        if (isTerminal) this.limparAoEncerrar(id);
        const completedAt = isTerminal ? now : null;
        // Sprint 005 (achado de código, não hipotético): resumeGoal() (GoalExecutionLoop.ts) e
        // abortGoalFromAuth() (GoalOrchestrator.ts) já limpam pending_txn_id/requires_auth
        // (Sprint 0.11) — mas são só 2 dos muitos caminhos que levam um goal a estado terminal.
        // 'blocked' permite transição direta para 'failed'/'abandoned' (ALLOWED_TRANSITIONS
        // acima) através de 14 call sites de setStatus() em GoalExecutionLoop.ts/
        // GoalOrchestrator.ts, nenhum deles passando por resumeGoal()/abortGoalFromAuth() — um
        // goal 'blocked' com pendingTxnId+requiresAuth=true vira 'failed'/'abandoned' por
        // qualquer um deles e fica com esses dois campos travados para sempre num goal que já
        // não pode mais transicionar (estado terminal, ALLOWED_TRANSITIONS[terminal] = []).
        // Limpar aqui, incondicionalmente ao entrar em QUALQUER estado terminal, fecha a classe
        // inteira do problema numa única função — nunca faz sentido um goal terminal ainda
        // "aguardar autorização".
        const terminalClause = isTerminal ? ', pending_txn_id = NULL, requires_auth = 0, pergunta_pendente = NULL, acao_em_curso = NULL' : '';
        this.db.prepare(`UPDATE goals SET status = ?, updated_at = ?, completed_at = COALESCE(completed_at, ?)${terminalClause} WHERE id = ?`)
            .run(status, now, completedAt, id);
        log.info(`[GoalStore] goal=${id} ${prev} → ${status}`);
    }

    /**
     * Registra o motivo de uma transição para 'abandoned' que está prestes a acontecer —
     * chamar ANTES de setStatus(id, 'abandoned'). Consumido uma única vez por
     * consumeAbandonReason() (GoalExecutionLoop.ts); nunca persistido em disco.
     */
    markAbandonReason(id: string, reason: string): void {
        this.abandonReasons.set(id, reason);
    }

    /** Lê e remove o motivo registrado — nunca deve "vazar" para uma abandonagem futura do mesmo id. */
    consumeAbandonReason(id: string): string | undefined {
        const reason = this.abandonReasons.get(id);
        this.abandonReasons.delete(id);
        return reason;
    }

    /** Registra um complemento do usuário chegado durante a execução do goal — ver nota de classe. */
    addSupplement(id: string, text: string): void {
        const list = this.supplements.get(id) ?? [];
        list.push(text);
        this.supplements.set(id, list);
    }

    /** Lê e remove TODOS os complementos pendentes de um goal — nunca reentrega os mesmos duas vezes. */
    consumeSupplements(id: string): string[] {
        const list = this.supplements.get(id);
        if (!list || list.length === 0) return [];
        this.supplements.delete(id);
        return list;
    }

    /** Existe complemento pendente ainda não consumido para este goal? Usado pela rede de
     * segurança em MessageBus.ts para detectar complemento "órfão" (goal terminou antes de
     * alguém ler) sem precisar consumir/descartar como side effect. */
    hasSupplements(id: string): boolean {
        return (this.supplements.get(id)?.length ?? 0) > 0;
    }

    /**
     * Registra a tentativa. Não mexe em `retryBudget`: quem gasta o orçamento é quem decide repetir a etapa
     * (`GoalExecutionLoop.handlePartialOutcome`). O desconto aqui valia para toda tentativa gravada — etapa concluída, pausa para
     * aprovação e ação aprovada incluídas — e zerava o orçamento sem nenhuma repetição (S558).
     */
    addAttempt(goalId: string, attempt: GoalAttempt): void {
        this.db.transaction(() => {
            const goal = this.getById(goalId);
            if (!goal) return;
            const attempts = [...goal.attempts, marcarMudanca(attempt)];
            // Sprint 0.11 (achado do Laboratório Cognitivo, newclaw-cortex/C1.5): `goals.confidence`
            // era gravado só em create() (GOAL_LIMITS.INITIAL_CONFIDENCE, sempre 0.85) e nunca mais
            // atualizado — nenhum dos ~35 call sites de update()/setStatus() em GoalExecutionLoop
            // tocava este campo, apesar de update() já validá-lo (linha 265). Em produção real,
            // isso tornava `confidence` uma constante sem informação (desvio padrão = 0 em 442/442
            // goals observados), o que por sua vez anulava as regras de decisão do Cortex baseadas
            // em `uncertainty = 1 - confidence`. `attempt.evaluation.confidence` já é o único sinal
            // de confiança real, calculado por tentativa, disponível neste ponto — propagá-lo para
            // o goal é o menor fechamento possível do sinal já existente, sem inventar uma fórmula
            // nova de agregação (ex: EMA) que ninguém pediu.
            const confidence = attempt.evaluation?.confidence !== undefined
                ? attempt.evaluation.confidence
                : goal.confidence;
            this.update(goalId, { attempts, confidence });
            log.debug(`[GoalStore] goal=${goalId} attempt: tool=${attempt.toolName} result=${attempt.result} durationMs=${attempt.durationMs}${attempt.error ? ` error="${attempt.error.slice(0, 80)}"` : ''}`);
        })();
    }

    addBlocker(goalId: string, blocker: GoalBlocker): void {
        this.db.transaction(() => {
            const goal = this.getById(goalId);
            if (!goal) return;
            const blockers = [...goal.blockers, blocker];
            this.update(goalId, { blockers, status: 'blocked' });
            log.info(`[GoalStore] goal=${goalId} blocker: kind=${blocker.kind} tool=${blocker.toolName ?? 'none'} dep=${blocker.missingDependency ?? 'none'} desc="${blocker.description.slice(0, 100)}"`);
        })();
    }

    /**
     * Registra um blocker SEM forçar `status='blocked'` — ao contrário de `addBlocker()`
     * (que sempre muda o status, correto no branch 'blocked', onde o goal de fato pausa para
     * replan). Usada nos branches onde o blocker já foi classificado por
     * `GoalEvaluator.evaluate()` mas o outcome real é outro: 'partial' (retryável — o goal
     * continua 'executing', virar 'blocked' seria transformar uma falha recuperável em bloqueio
     * permanente falso) ou 'failed'/entrega diferida (o goal já está terminando com seu status
     * final correto — `addBlocker` sobrescreveria para 'blocked' incorretamente, já que
     * `update()` não valida transição de estado). Sprint 0.6, Front B — causa raiz do
     * `blockers=[]` observado em goals `failed` reais (ex: goal_...ykpko, Sprint 0.5).
     */
    recordBlocker(goalId: string, blocker: GoalBlocker): void {
        this.db.transaction(() => {
            const goal = this.getById(goalId);
            if (!goal) return;
            const blockers = [...goal.blockers, blocker];
            this.update(goalId, { blockers });
            log.info(`[GoalStore] goal=${goalId} blocker recorded (status inalterado): kind=${blocker.kind} tool=${blocker.toolName ?? 'none'} dep=${blocker.missingDependency ?? 'none'} desc="${blocker.description.slice(0, 100)}"`);
        })();
    }

    /**
     * Corrige em vigor (read-modify-write) o attempt mais recente de um `planStepId` que
     * satisfaça `predicate`, sem criar um segundo `GoalAttempt` para a mesma execução lógica.
     * Base comum de `downgradeLastAttemptToPartial()`, `finalizeLastAttemptAsSuccess()` e
     * `promoteLastAttemptToSuccess()` — todas precisam do mesmo find-mais-recente-e-substitua,
     * só o predicate/patch mudam.
     */
    private updateLastAttempt(
        goalId: string,
        planStepId: string,
        patch: Partial<Pick<GoalAttempt, 'result' | 'output' | 'error' | 'vereditoDoPasso'>>,
        predicate: (a: GoalAttempt) => boolean,
    ): void {
        this.db.transaction(() => {
            const goal = this.getById(goalId);
            if (!goal) return;
            // Sprint de Provenance: uma correção retroativa (promote/downgrade) só pode acertar
            // um attempt da geração VIGENTE do plano — sem isso, `planStepId` colidindo entre
            // P1/P2 deixaria esta busca corrigir, por engano, um attempt de uma estratégia já
            // abandonada.
            //
            // Fechamento de compatibilidade (achado da Validação Holística): `planGeneration
            // === undefined` (attempt legado, anterior à Sprint de Provenance) significa
            // semanticamente "geração 0", nunca "sempre elegível" — mesmo motivo e mesma
            // correção aplicados a `buildResult()`/`resolveStepRefs()`. `?? 0` preserva goals
            // legados nunca replanejados (0 contra 0) e fecha a exceção para os que replanejam.
            const currentGeneration = goal.planGeneration ?? 0;
            const realIdx = goal.attempts.findLastIndex(a =>
                a.planStepId === planStepId &&
                (a.planGeneration ?? 0) === currentGeneration &&
                // ADR-005 §8: a ação aprovada é fato do WorkflowEngine, não o resultado da etapa — o juiz do passo
                // julga a resposta da etapa (a tentativa do agente), nunca a regradua.
                !a.acaoAprovada &&
                predicate(a)
            );
            if (realIdx === -1) return;
            const attempts = goal.attempts.map((a, i) => i === realIdx ? marcarMudanca({ ...a, ...patch }) : a);
            this.update(goalId, { attempts });
            log.info(`[GoalStore] goal=${goalId} attempt updated: step=${planStepId} attemptId=${attempts[realIdx].id} patch=${JSON.stringify(patch)}`);
        })();
    }

    /**
     * Corrige o `result` do attempt mais recente de um step, já persistido como 'success',
     * para 'partial' — usado quando uma validação posterior (ex: mismatch semântico) rebaixa
     * a confiança na conclusão depois que o attempt original já foi gravado via addAttempt().
     * `veredito` (18/11/2026): o motivo do juiz do passo fica na tentativa — o juiz de conclusão o recebe junto do efeito.
     */
    downgradeLastAttemptToPartial(goalId: string, planStepId: string, veredito?: GoalAttempt['vereditoDoPasso']): void {
        this.updateLastAttempt(goalId, planStepId, { result: 'partial', ...(veredito ? { vereditoDoPasso: veredito } : {}) }, a => a.result === 'success');
    }

    /**
     * ARCH-013: contraparte positiva de `downgradeLastAttemptToPartial()` — corrige o `result`
     * do attempt mais recente de um step, já persistido como 'partial' (sucesso não-confirmado
     * pela heurística determinística), para 'success' quando uma validação posterior
     * (`StepSemanticValidator.shouldPromoteToConfidentSuccess`) confirma relevância com
     * confiança suficiente. Só o `result` muda — `output`/`error` já estão corretos, essa
     * correção não é sobre um desfecho novo, é sobre reclassificar a confiança de um desfecho
     * já conhecido.
     */
    promoteLastAttemptToSuccess(goalId: string, planStepId: string): void {
        this.updateLastAttempt(goalId, planStepId, { result: 'success' }, a => a.result === 'partial');
    }

    /**
     * Corrige o `result` do attempt mais recente de um step, gravado como 'failure' (ex: bloqueio
     * de permissão detectado por `executeStep()`), para 'success' com o output real do desfecho —
     * usado quando uma decisão posterior no mesmo ciclo (ex: auto-aprovação `needs_auth` em modo
     * DEVELOPER/GOD) resolve retroativamente o bloqueio, sem que uma segunda execução real e
     * distinta do step tenha ocorrido. Evita gravar um segundo `GoalAttempt` contraditório
     * (`'failure'` + `'success'`) para a mesma execução lógica — Sprint 0.8.3, achado residual 2.
     */
    finalizeLastAttemptAsSuccess(goalId: string, planStepId: string, output: string): void {
        // error:undefined limpa o texto de erro do bloqueio original — um attempt 'success'
        // com `error` de uma falha que deixou de existir seria incoerente para consumidores
        // que inspecionam `attempt.error` independente de `result`.
        this.updateLastAttempt(goalId, planStepId, { result: 'success', output: output.slice(0, 300), error: undefined }, a => a.result === 'failure');
    }

    addToolTried(goalId: string, toolName: string): void {
        this.db.transaction(() => {
            const goal = this.getById(goalId);
            if (!goal) return;
            if (!goal.toolsTried.includes(toolName)) {
                this.update(goalId, { toolsTried: [...goal.toolsTried, toolName] });
            }
        })();
    }

    addStrategyTried(goalId: string, strategy: string): void {
        this.db.transaction(() => {
            const goal = this.getById(goalId);
            if (!goal) return;
            this.update(goalId, { strategiesTried: [...goal.strategiesTried, strategy.slice(0, 200)] });
        })();
    }

    // ── TTL cleanup ───────────────────────────────────────────────────────────

    /**
     * Marca como abandoned os goals vencidos que estão PARADOS à espera (autorização, esclarecimento, resto de execução
     * interrompida). ADR-027: `estaExecutando` diz quais um laço deste processo está executando agora — esses nunca vencem:
     * o objetivo não para por tempo. Também não vence o que tem uma ação aprovada em curso: ele já não espera ninguém. O que
     * esperava aprovação ou resposta fica marcado e pode ser retomado (ADR-057, emenda). Retorna count.
     */
    expireStale(estaExecutando: (goalId: string) => boolean = () => false): number {
        const now = Date.now();
        // O motivo real fica registrado para quem ainda está executando o goal (GoalExecutionLoop lê consumeAbandonReason).
        // Sem isso, um goal em execução que vencia o prazo era relatado como "nova mensagem do usuário recebida durante
        // execução" — produção, 18/10/2026: o objetivo do Telegram expirou aos 31 min, e a varredura foi disparada pela
        // chegada de uma mensagem em OUTRO canal.
        const expirando = (this.db.prepare(`
            SELECT id FROM goals WHERE expires_at < ? AND acao_em_curso IS NULL AND ${VIVOS}
        `).all(now) as Array<{ id: string }>).filter(({ id }) => !estaExecutando(id));
        let changes = 0;
        // Uma transação só: as N escritas viram um commit (isto roda a cada mensagem recebida).
        this.db.transaction(() => {
            for (const { id } of expirando) {
                this.markAbandonReason(id, 'O pedido ficou parado à espera por mais tempo que o permitido e foi encerrado.');
                changes += this.encerrarParado(id, now);
            }
        })();
        if (changes > 0) {
            log.info(`[GoalStore] expired ${changes} stale goals (parados à espera)`);
        }
        return changes;
    }

    /**
     * Na partida do processo, nenhum objetivo aberto está sendo executado (issue 045): todos se encerram. O que esperava a
     * pessoa fica marcado e pode ser retomado; o que executava, não (o pedido dele é retomado pela ADR-050).
     */
    encerrarNaPartida(id: string): void {
        this.markAbandonReason(id, 'Goal interrompido: processo reiniciado (deploy ou queda) antes da conclusão.');
        this.db.transaction(() => this.encerrarParado(id, Date.now()))();
        log.info(`[GoalStore] goal=${id} → abandoned (partida do processo)`);
    }

    /**
     * Encerra um objetivo parado. SQL próprio, e não `setStatus`, porque só aqui a marca `parada` é gravada: cancelar, recusar ou
     * substituir continua definitivo. A pergunta fica (a retomada precisa dela) e o pedido de aprovação sai (nunca volta a valer).
     */
    private encerrarParado(id: string, agora: number): number {
        const goal = this.getById(id);
        if (!goal) return 0;
        this.limparAoEncerrar(id);
        // Sem etapa por fazer não há de onde seguir (ex.: o pedido do Cognitive Kernel, feito antes de existir plano).
        const esperavaAPessoa = !!goal.perguntaPendente || (!!goal.pendingTxnId && goal.currentPlan.some(s => s.status === 'pending'));
        const parada: Goal['parada'] = esperavaAPessoa ? { desde: goal.updatedAt, venceuEm: agora } : undefined;
        return this.db.prepare(`
            UPDATE goals SET status = 'abandoned', updated_at = ?, completed_at = COALESCE(completed_at, ?), pending_txn_id = NULL, requires_auth = 0, parada = ?
            WHERE id = ? AND ${VIVOS}
        `).run(agora, agora, parada ? JSON.stringify(parada) : null, id).changes;
    }

    // ── Retomada (ADR-057, emenda de 24/12/2026) ──────────────────────────────

    /** O objetivo desta conversa que parou de esperar a pessoa mais recentemente e ainda não foi retomado. */
    getRetomavelDaSessao(sessionKey: string): Goal | undefined {
        const row = this.db.prepare(`
            SELECT * FROM goals WHERE session_key = ? AND ${RETOMAVEL} ORDER BY json_extract(parada, '$.venceuEm') DESC LIMIT 1
        `).get(sessionKey) as GoalRow | undefined;
        return row ? this.rowToGoal(row) : undefined;
    }

    /**
     * A única saída de um estado final, e só para o objetivo marcado: volta parado ('blocked'), com o plano, as tentativas e a
     * pergunta que tinha, e sem pedido de aprovação. Um UPDATE condicionado: dois pedidos de continuar não o reabrem duas vezes.
     * A ação aprovada que começou e não teve resultado vira uma tentativa, para a etapa saber que ela pode ter acontecido.
     */
    reabrir(id: string, expiraEm: number): Goal | undefined {
        const agora = Date.now();
        return this.db.transaction(() => {
            const goal = this.getById(id);
            if (!goal?.parada) return undefined;
            const reaberto = this.db.prepare(`
                UPDATE goals SET status = 'blocked', completed_at = NULL, updated_at = ?, expires_at = ?, parada = ?, acao_em_curso = NULL
                WHERE id = ? AND ${RETOMAVEL}
            `).run(agora, expiraEm, JSON.stringify({ ...goal.parada, retomadoEm: agora }), id).changes === 1;
            if (!reaberto) return undefined;
            this.abandonReasons.delete(id);
            const passo = goal.currentPlan.find(s => s.status === 'pending');
            if (goal.acaoEmCurso && passo) {
                const { ferramenta, args, iniciadaEm, pedidoId } = goal.acaoEmCurso;
                this.addAttempt(id, {
                    id: `att_${agora}_${Math.random().toString(36).slice(2, 5)}`, planStepId: passo.id, toolName: ferramenta, args,
                    result: 'failure', acaoAprovada: true, semResultado: true, pedidoId, planGeneration: goal.planGeneration ?? 0,
                    error: `a ação foi aprovada e começou ${quandoParaOUsuario(new Date(iniciadaEm), new Date(agora))}, mas o NewClaw parou antes de receber o resultado: ela pode ter acontecido`,
                    // ADR-028: ela começou; o recibo do objetivo conta o que pode ter alterado algo.
                    execucoes: [linhaDaExecucao(ferramenta, argumentosParaMostrar(ferramenta, args), 'começou e ficou sem resultado')],
                    durationMs: 0, executedAt: iniciadaEm,
                });
            }
            log.info(`[GoalStore] goal=${id} reaberto (parado desde ${new Date(goal.parada.desde).toISOString()})`);
            return this.getById(id) ?? undefined;
        })();
    }

    /** A ação aprovada deste pedido vai rodar agora. Gravado antes dela: se o processo cair no meio, o objetivo sabe que começou. */
    registrarInicioDaAcao(pedidoId: string, ferramenta: string, args: Record<string, unknown>): void {
        const acao: Goal['acaoEmCurso'] = { ferramenta, args: semSigilosos(ferramenta, args), iniciadaEm: Date.now(), pedidoId };
        this.db.prepare(`UPDATE goals SET acao_em_curso = ? WHERE pending_txn_id = ? AND ${VIVOS}`).run(JSON.stringify(acao), pedidoId);
    }

    // ── Conversão ─────────────────────────────────────────────────────────────

    private rowToGoal(row: GoalRow): Goal {
        return {
            id: row.id,
            sessionKey: row.session_key,
            conversationId: row.conversation_id,
            userIntent: row.user_intent,
            objective: row.objective,
            status: row.status as GoalStatus,
            currentPlan: this.parseJson<PlanStep[]>(row.current_plan, []),
            attempts: this.parseJson<GoalAttempt[]>(row.attempts, []),
            blockers: this.parseJson<GoalBlocker[]>(row.blockers, []),
            toolsTried: this.parseJson<string[]>(row.tools_tried, []),
            strategiesTried: this.parseJson<string[]>(row.strategies_tried, []),
            nextAction: row.next_action ?? undefined,
            cycleFocus: row.cycle_focus ?? undefined,
            isConstruction: row.is_construction === 1,
            roadmap: this.parseJson<string[]>(row.roadmap, []),
            currentMilestoneIndex: row.current_milestone_index ?? 0,
            allowRoadmapAdjustment: row.allow_roadmap_adjustment === 1,
            successCriteria: this.parseJson<SuccessCriterion[]>(row.success_criteria, []),
            planGeneration: row.plan_generation ?? 0,
            retryBudget: row.retry_budget,
            replanBudget: row.replan_budget,
            confidence: row.confidence,
            requiresAuth: row.requires_auth === 1,
            authorizationScope: this.parseJson<string[]>(row.authorization_scope, []),
            pendingTxnId: row.pending_txn_id ?? undefined,
            ...(row.pergunta_pendente ? { perguntaPendente: row.pergunta_pendente } : {}),
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            expiresAt: row.expires_at,
            completedAt: row.completed_at ?? undefined,
            sentArtifacts: this.parseJson<string[]>(row.sent_artifacts, []),
            deliveryToolsEverPromised: this.parseJson<string[]>(row.delivery_tools_ever_promised, []),
            skillsDoPlano: this.parseJson<string[]>(row.skills_do_plano, []),
            ...(row.modalidade === 'fala' ? { modalidade: 'fala' as const } : {}),
            ...(row.marco_iniciado_em ? { marcoIniciadoEm: row.marco_iniciado_em } : {}),
            ...(row.parada ? { parada: this.parseJson<Goal['parada']>(row.parada, undefined) } : {}),
            ...(row.acao_em_curso ? { acaoEmCurso: this.parseJson<Goal['acaoEmCurso']>(row.acao_em_curso, undefined) } : {}),
        };
    }

    private parseJson<T>(raw: string | null, fallback: T): T {
        if (!raw) return fallback;
        try { return JSON.parse(raw) as T; } catch { return fallback; }
    }

    // ── Stats para dashboard ──────────────────────────────────────────────────

    getStats(): { active: number; completed: number; failed: number; abandoned: number } {
        const rows = this.db.prepare(`
            SELECT status, COUNT(*) as count FROM goals GROUP BY status
        `).all() as Array<{ status: string; count: number }>;

        const result = { active: 0, completed: 0, failed: 0, abandoned: 0 };
        for (const row of rows) {
            if (['active', 'executing', 'blocked', 'replanning'].includes(row.status)) result.active += row.count;
            else if (row.status === 'completed') result.completed = row.count;
            else if (row.status === 'failed') result.failed = row.count;
            else if (row.status === 'abandoned') result.abandoned = row.count;
        }
        return result;
    }
}
