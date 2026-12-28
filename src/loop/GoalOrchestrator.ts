/**
 * GoalOrchestrator — Camada de coordenação entre mensagem do usuário e execução.
 *
 * Responsabilidades:
 *   1. Classificar se a mensagem é um Goal ou conversa simples
 *   2. Criar e persistir o goal no GoalStore
 *   3. Executar via GoalExecutionLoop (ciclo iterativo plan→execute→evaluate→replan)
 *   4. Fallback para AgentLoop quando não é goal
 *
 * Bounded autonomy garantida:
 *   - Um goal ativo por sessão (goal anterior é abandonado)
 *   - Goals sempre iniciados por mensagem explícita do usuário
 *   - TTL de 30 minutos por goal
 *   - Retries e replans limitados por budget
 */

import { createLogger } from '../shared/AppLogger';
import { AgentLoop, ProcessedResult } from './AgentLoop';
import { GoalStore } from './GoalStore';
import type { SemanticStatusEvent } from '../shared/SemanticStatus';
import type { Goal, GoalResult } from './GoalTypes';
import { MOTIVO_CANCELADO_PELO_USUARIO, type IntentCategory } from '../shared/domainTypes';
import { GoalExtractor, type ObjetivoParado } from './GoalExtractor';
import { GoalPlanner } from './GoalPlanner';
import { GoalExecutionLoop, type ProgressCallback } from './GoalExecutionLoop';
import { avaliarGoal, KERNEL_ESCALATION_PREFIX } from './CognitiveKernelGate';
import { ProviderFactory } from '../core/ProviderFactory';
import { MemoryManager, descreverNoDaMemoria } from '../memory/MemoryManager';
import { ContextBuilder } from './ContextBuilder';
import { obterMotor } from '../validation/motorPadrao';
import { executarNoPasso, executarNoTurno, conversaDoTurno } from '../shared/turnCancellation';
import { formatarAchadosNaConversa } from '../memory/conversationRepository';
import { dataLocal, resultadosDeFerramenta } from '../memory/ResultadosDeFerramenta';
import { horaLocalComFuso } from '../shared/horaLocal';
import { resultadoDaTarefa } from '../shared/contratoDoTurno';
import type { ValidationEngine } from '../validation/ValidationEngine';
import { TIPO_SUFICIENCIA_DO_PEDIDO, type DecisaoDeSuficiencia } from '../validation/tipos/suficienciaDoPedido';
import { ReflectionMemory } from '../memory/ReflectionMemory';
import { CaseMemory } from '../memory/CaseMemory';
import { OperationalKnowledge } from '../memory/OperationalKnowledge';
import { ToolRegistry } from '../core/ToolRegistry';
import { CapabilityRegistry } from '../core/CapabilityRegistry';
import { GOAL_LIMITS } from './GoalLimits';
import { ChannelContext } from './agentLoopTypes';
import { MODALIDADE_FALA, pedidoFalado } from '../channels/ChannelAdapter';
import type { SessionManager } from '../session/SessionManager';
import { composeSessionKey, parseSessionKey } from '../session/SessionKeyFactory';
import type { WorkflowEngine } from './WorkflowEngine';
import { decisaoEscrita, falhaDaAcaoAprovada, MENSAGEM_ACAO_APROVADA_RODANDO, MENSAGEM_PEDIDO_FECHADO, MENSAGEM_TAREFA_CANCELADA, mensagemDaAcaoCancelada, soRespondeAoPedido, type AcaoAprovada, type AuthDecision, type WorkflowStepResult } from './WorkflowTypes';

const log = createLogger('GoalOrchestrator');

const CLARIFICATION_TTL_MS = 10 * 60 * 1000; // 10 min
// Janela de follow-up: se um goal foi concluído há menos de RECENT_GOAL_TTL_MS, a próxima
// mensagem pode ser uma refinamento/clarificação — passar o contexto ao GoalExtractor LLM.
const RECENT_GOAL_TTL_MS = 5 * 60 * 1000; // 5 min

interface RecentCompletedGoal {
    intent: string;
    objective: string;
    /** Output final do goal (máx. 1000 chars) — injetado no contexto de follow-ups/refinamentos */
    finalOutput: string;
    completedAt: number;
    success: boolean;
    /** true = roteado pelo GoalExecutionLoop; false = resposta direta do AgentLoop (não-goal) */
    isGoal: boolean;
}

/** Resposta do pedido que o usuário interrompeu (botão "Parar" / /cancelar) antes de o trabalho terminar. */
export const MENSAGEM_PEDIDO_INTERROMPIDO = '⏹ Pedido interrompido.';

export class GoalOrchestrator {
    private readonly goalStore: GoalStore;
    /**
     * Um token de cancelamento por TURNO em andamento, da chegada da mensagem até a resposta — não só do goal. Achado real
     * (10/10/2026, log de produção): o botão "Parar" chegou como /cancelar 4 s depois do pedido, ainda na extração/roteador/
     * suficiência — fase em que não existe goal nem turno do agente. cancelActiveGoal e agentLoop.cancel não acharam nada,
     * a resposta foi "nada em andamento" e o pedido seguiu, criou o goal e rodou por minutos.
     */
    private readonly turnosAtivos = new Map<string, AbortController>();
    /**
     * O que roda por um clique de aprovação (a ação e o que vem depois dela), por sessão, e desde quando. Fica fora de `turnosAtivos` porque só o
     * cancelamento interessa: uma mensagem que chega nessa hora não é complemento de um turno, e o MessageBus não a buscaria de volta.
     */
    private readonly aprovacoesEmAndamento = new Map<string, Map<AbortController, number>>();
    /**
     * Complementos chegados enquanto o turno da sessão ainda NÃO tem goal (extração/roteador/suficiência). Achado real
     * (24/11/2026, log de produção): o link do TikTok chegou sozinho e, 17 s depois, "Baixe e me envie esse vídeo". A
     * segunda mensagem caiu entre os dois desvios do MessageBus — a primeira já estava rodando (o `collect` só junta com
     * quem ESPERA na fila) e o goal só nasceu 31 s após o início do turno (trySupplementActiveGoal não achou goal). Virou
     * turno novo, e o vídeo foi baixado e enviado duas vezes. Ao criar o goal, os textos daqui viram complementos dele
     * (mesmo caminho de trySupplementActiveGoal); se o turno acabar sem goal, o MessageBus os reprocessa como mensagem nova
     * (consumirComplementosSemGoal) — nada se perde.
     */
    private readonly complementosAntesDoGoal = new Map<string, string[]>();
    private readonly extractor: GoalExtractor;
    /** ADR-014/015: motor único de validação, com os tipos registrados em validation/motorPadrao. */
    private readonly motorDeValidacao: ValidationEngine;
    private readonly executionLoop: GoalExecutionLoop;
    /** Tracks sessions waiting for clarification: sessionKey → { originalMessage, timestamp } */
    private readonly pendingClarifications = new Map<string, { originalMessage: string; timestamp: number; pergunta?: string }>();
    /**
     * Rastreia o último goal concluído (com sucesso ou falha) por sessão.
     * Usado para detectar mensagens de follow-up/clarificação enviadas logo após um goal completar.
     * Sem este rastreamento, mensagens contextuais como "o curso abrange X, Y e Z" são
     * classificadas como novos goals independentes, gerando um ciclo de replan desnecessário.
     */
    private readonly recentCompletedGoals = new Map<string, RecentCompletedGoal>();
    private workflowEngine?: WorkflowEngine;
    /** ADR-049, D1: diz ao juiz de suficiência onde chegam os avisos do dono (ou que ainda não foi escolhido). */
    private preferenciaDosAvisos?: (origem: { canal: string; conversa: string; usuario?: string }) => { nome: string; texto: string } | undefined;

    constructor(
        private readonly agentLoop: AgentLoop,
        private readonly providerFactory: ProviderFactory,
        goalStore: GoalStore,
        private readonly memory: MemoryManager,
    ) {
        this.goalStore = goalStore;
        this.extractor = new GoalExtractor(providerFactory, agentLoop.getClassifierModel());
        // O motor ÚNICO desta fábrica (ADR-014), onde mora o modelo do juiz trocado no painel (S451).
        this.motorDeValidacao = obterMotor(providerFactory);

        const reflectionMemory = new ReflectionMemory(memory);
        const caseMemory = new CaseMemory(memory);
        const operationalKnowledge = new OperationalKnowledge(memory);
        // ADR-059, incremento 4: o planejador escolhe skills pelo nome — na mesma pasta de skills do agente que vai usá-las.
        const planner = new GoalPlanner(providerFactory, reflectionMemory, undefined, operationalKnowledge, caseMemory, agentLoop.getSkillLoader?.());

        this.executionLoop = new GoalExecutionLoop(
            agentLoop,
            goalStore,
            planner,
            reflectionMemory,
            ToolRegistry,
            providerFactory,
            memory,
            caseMemory,
            operationalKnowledge,
        );

        // Aquece o CapabilityRegistry em background — não bloqueia a inicialização.
        CapabilityRegistry.getInstance().bootstrap().catch(err => {
            log.warn('[GoalOrchestrator] CapabilityRegistry bootstrap failed:', String(err));
        });
    }

    /** Conecta SessionManager ao executionLoop para telemetria e artefatos. */
    setSessionManager(sm: SessionManager): void {
        this.executionLoop.setSessionManager(sm);
    }

    /** Propaga mudanças de modelo interno do dashboard sem precisar reiniciar. */
    /** ADR-017: aprendizado de skills com o que funcionou + aviso ao usuário no canal da conversa. */
    setAvisoAoUsuario(avisar: Parameters<GoalExecutionLoop['setAvisoAoUsuario']>[0]): void {
        this.executionLoop.setAvisoAoUsuario(avisar);
    }

    setAprendizadoDeSkills(aprendizado: Parameters<GoalExecutionLoop['setAprendizadoDeSkills']>[0]): void {
        this.executionLoop.setAprendizadoDeSkills(aprendizado);
    }

    updateInternalModels(plannerModel?: string, riskModel?: string, classifierModel?: string): void {
        this.executionLoop.updateInternalModels(plannerModel, riskModel);
        if (classifierModel) this.extractor.setClassifierModel(classifierModel);
    }

    /**
     * Injeta WorkflowEngine para resolução de auth por texto (sem clique no botão) e — desde a
     * ADR-005 — também para o executionLoop, que precisa dele para CRIAR a transação quando barra
     * um step perigoso. Sem repassar, o gate do caminho de goal não teria como oferecer
     * aprovação nenhuma (o defeito que motivou a remoção do pre-flight antigo).
     */
    setPreferenciaDosAvisos(fn: (origem: { canal: string; conversa: string; usuario?: string }) => { nome: string; texto: string } | undefined): void {
        this.preferenciaDosAvisos = fn;
    }

    setWorkflowEngine(engine: WorkflowEngine): void {
        this.workflowEngine = engine;
        this.executionLoop.setWorkflowEngine(engine);
        this.goalStore.aoEncerrarComPedido(txnId => this.encerrarPedido(txnId));
    }

    /** Pedido de aprovação sem decisão que não vale mais (ADR-005 §11): nem o botão, nem o cartão do painel, nem um "sim" o encontram. */
    private encerrarPedido(txnId: string): void {
        this.workflowEngine?.descartar(txnId);
        this.agentLoop.esquecerAutorizacao(txnId);
    }

    /** Resumo das skills instaladas ("- nome: descrição" por linha), lido a cada pedido — skill nova vale na hora. */
    private resumoDasSkills: () => string = () => '';
    setResumoDasSkills(fonte: () => string): void {
        this.resumoDasSkills = fonte;
    }

    /**
     * Processa uma mensagem do usuário.
     *
     * Fluxo:
     *   1. Expira goals antigos (TTL)
     *   2. Classifica se é goal ou conversa
     *   3. Se goal: cria no store, executa via GoalExecutionLoop
     *   4. Se conversa: passa direto para AgentLoop
     */
    async process(
        conversationId: string,
        message: string,
        userId: string,
        context?: ChannelContext,
        recentMessages?: Array<{ role: string; content: string }>,
        options?: { onStatus?: (event: SemanticStatusEvent) => void }
    ): Promise<string | ProcessedResult> {
        const chaveDoTurno = composeSessionKey(
            context ? { channel: context.channel, userId: context.userId ?? userId } : { channel: 'unknown', userId }
        );
        const turno = new AbortController();
        this.turnosAtivos.set(chaveDoTurno, turno);
        try {
            return await executarNoTurno(turno.signal, () => this.processarTurno(conversationId, message, userId, context, recentMessages, options, turno.signal), chaveDoTurno);
        } finally {
            if (this.turnosAtivos.get(chaveDoTurno) === turno) this.turnosAtivos.delete(chaveDoTurno);
        }
    }

    /**
     * Cancela TUDO que a sessão tem em andamento: o turno (qualquer fase — extração, roteador, suficiência, planejamento),
     * a chamada em curso do agente, o goal ativo e o pedido de aprovação feito fora de um goal. `turno` = havia um turno
     * rodando; `goal` = o goal abandonado, se existia; `pedidos` = quantos pedidos fora de goal foram cancelados;
     * `mensagem` = a resposta do cancelamento. Com o goal parado à espera da pessoa, nenhum laço vai escrever a mensagem final
     * dele, então o que ele fez sai aqui (ADR-028). Rodando, quem conta é a mensagem final do laço. A ação aprovada que está
     * rodando recebe a ordem de parar, pelo botão ou por texto, e a resposta diz isso: o que ela fez chega quando ela para.
     */
    cancelarTurno(channel: string, userId: string): { turno: boolean; goal: Goal | null; pedidos: number; mensagem: string } {
        const chave = composeSessionKey({ channel, userId });
        const ctrl = this.turnosAtivos.get(chave);
        if (ctrl && !ctrl.signal.aborted) {
            ctrl.abort();
            log.info(`[GoalOrchestrator] turno da sessão ${chave} cancelado pelo usuário (trigger=user_cancel)`);
        }
        const aprovacao = this.interromperAprovacao(chave);
        // O que chegou junto com o turno cancelado é descartado com ele (mesma regra do MessageBus para `textosEmEspera`).
        this.complementosAntesDoGoal.delete(chave);
        const goal = this.cancelActiveGoal(channel, userId);
        // O do goal já saiu com ele. Fora de goal, a conversa do pedido é a do usuário (a mesma chave de `agentLoop.cancel`).
        const pedidos = this.workflowEngine?.getPendingByConversation(userId) ?? [];
        for (const { id } of pedidos) this.encerrarPedido(id);
        const acaoRodando = !!this.workflowEngine?.acaoRodando(userId, goal?.pendingTxnId);
        const fato = ctrl || goal || pedidos.length || (aprovacao && !acaoRodando)
            ? (acaoRodando ? MENSAGEM_TAREFA_CANCELADA : '⏹ Operação cancelada.')
            : (acaoRodando ? MENSAGEM_ACAO_APROVADA_RODANDO : '⏹ Nada em andamento para cancelar.');
        const doGoalParado = goal && !this.executionLoop.estaExecutando(goal.id) ? goal.attempts : [];
        return { turno: !!ctrl || aprovacao, goal, pedidos: pedidos.length, mensagem: AgentLoop.reciboDoObjetivo(fato, doGoalParado, true) };
    }

    /** Roda o que um clique de aprovação dispara com um sinal que o cancelamento da sessão alcança (ADR-005 §11). */
    async executarAprovacao<T>(chave: string, fn: () => Promise<T>): Promise<T> {
        const ctrl = new AbortController();
        const daSessao = this.aprovacoesEmAndamento.get(chave) ?? new Map<AbortController, number>();
        this.aprovacoesEmAndamento.set(chave, daSessao.set(ctrl, Date.now()));
        try {
            return await executarNoTurno(ctrl.signal, fn, chave);
        } finally {
            daSessao.delete(ctrl);
            if (daSessao.size === 0) this.aprovacoesEmAndamento.delete(chave);
        }
    }

    /** O que roda agora por um clique de aprovação, por conversa: trabalho em andamento, que a interface mostra e deixa parar. */
    getAprovacoesEmAndamento(): Array<{ conversationId: string; elapsedMs: number }> {
        return [...this.aprovacoesEmAndamento].map(([chave, inicios]) => ({
            conversationId: parseSessionKey(chave).userId,
            elapsedMs: Date.now() - Math.min(...inicios.values()),
        }));
    }

    /** Manda parar o que roda por um clique de aprovação nesta sessão; `true` = havia algo ainda não cancelado. */
    private interromperAprovacao(chave: string): boolean {
        const vivas = [...(this.aprovacoesEmAndamento.get(chave)?.keys() ?? [])].filter(c => !c.signal.aborted);
        for (const c of vivas) c.abort();
        if (vivas.length > 0) log.info(`[GoalOrchestrator] aprovação em andamento da sessão ${chave} cancelada pelo usuário (trigger=user_cancel)`);
        return vivas.length > 0;
    }

    /** Entrega ao AgentLoop — a menos que o turno já tenha sido cancelado (o cancelamento nunca se perde entre as fases). */
    private async entregarAoAgente(
        signal: AbortSignal, conversationId: string, message: string, userId: string, context?: ChannelContext,
    ): Promise<string | ProcessedResult> {
        if (signal.aborted) return MENSAGEM_PEDIDO_INTERROMPIDO;
        return this.agentLoop.process(conversationId, message, userId, context);
    }

    private async processarTurno(
        conversationId: string,
        message: string,
        userId: string,
        context: ChannelContext | undefined,
        recentMessages: Array<{ role: string; content: string }> | undefined,
        options: { onStatus?: (event: SemanticStatusEvent) => void } | undefined,
        signal: AbortSignal,
    ): Promise<string | ProcessedResult> {
        const sessionKey = composeSessionKey(
            context ? { channel: context.channel, userId: context.userId ?? userId } : { channel: 'unknown', userId }
        );
        const esperavaAprovacao = this.goalStore.getActiveBySession(sessionKey)?.pendingTxnId;
        // TTL cleanup a cada processamento (query lightweight) — só dos goals parados à espera; o que está executando nunca
        // vence (ADR-027).
        this.goalStore.expireStale(id => this.executionLoop.estaExecutando(id));

        // ── Resolver clarificação pendente ──────────────────────────────────
        // A mensagem como chegou: se o classificador disser que ela não responde ao esclarecimento, é com ela que o turno
        // segue (ver logo depois da classificação).
        const mensagemDoUsuario = message;
        let juntouAoEsclarecimento = false;
        // ADR-057: um goal parado à espera do usuário (pergunta gravada nele, sobrevive a reinício) conta como esclarecimento
        // pendente — a mesma junção e o mesmo veredito "responde ao esclarecimento?" (S466). Se responder, o MESMO goal retoma.
        const goalAguardando = this.pendingClarifications.has(sessionKey) ? undefined : this.goalAguardandoResposta(sessionKey);
        const pending = this.pendingClarifications.get(sessionKey)
            ?? (goalAguardando ? { originalMessage: goalAguardando.userIntent, timestamp: Date.now(), pergunta: goalAguardando.perguntaPendente } : undefined);
        if (pending) {
            this.pendingClarifications.delete(sessionKey);
            if (Date.now() - pending.timestamp < CLARIFICATION_TTL_MS) {
                log.info(`[GoalOrchestrator] [GOAL] clarification pending found — session=${sessionKey}`);
                // ADR-015: a resposta chega dizendo O QUE foi perguntado — sem isso o agente não sabia a que ela respondia
                // (teste real 09/10: "Florianópolis" virou "a cidade já estava salva na memória" e o tempo nem foi consultado).
                message = pending.pergunta
                    ? `${pending.originalMessage}\n\n[ESCLARECIMENTO — o assistente perguntou: "${pending.pergunta}"; o usuário respondeu: "${message}". Atenda o pedido acima usando esta resposta.]`
                    : `${pending.originalMessage}\n\n[RESPOSTA DO USUÁRIO]: ${message}`;
                juntouAoEsclarecimento = Boolean(pending.pergunta);
                log.info(`[GoalOrchestrator] [GOAL] user response attached to existing goal context`);
                log.info(`[GoalOrchestrator] [GOAL] resuming goal execution with combined context`);
            } else {
                log.info(`[GoalOrchestrator] [GOAL] clarification expired — treating as new request`);
            }
        }

        // ── Verificar se há goal ativo aguardando retomada ──────────────────
        const activeGoal = this.goalStore.getActiveBySession(sessionKey);
        // ADR-057, emenda: a tarefa que parou à espera da pessoa. Com outra em andamento, a mensagem é dessa outra.
        const parado = activeGoal ? undefined : this.objetivoParado(sessionKey);

        // O prazo venceu agora, com esta mensagem: o "sim" era para o pedido que acabou de sair, não um pedido novo. Se a tarefa
        // pode continuar, quem lê o "sim" é o classificador: retomar pede uma aprovação nova, nunca usa a antiga.
        const decisaoTardia = esperavaAprovacao && !activeGoal ? decisaoEscrita(message) : undefined;
        if (decisaoTardia && soRespondeAoPedido(message) && !(parado && decisaoTardia === 'approved')) {
            log.info(`[GoalOrchestrator] [AUTH-DETECTED] txn=${esperavaAprovacao} vencido — pedido não está mais aberto`);
            return MENSAGEM_PEDIDO_FECHADO;
        }

        if (activeGoal?.status === 'blocked' && activeGoal.pendingTxnId) {
            log.info(`[GoalOrchestrator] goal=${activeGoal.id} blocked waiting auth txn=${activeGoal.pendingTxnId}`);

            const decision = decisaoEscrita(message);
            if (decision) {
                const txnId = activeGoal.pendingTxnId;
                log.info(`[GoalOrchestrator] [AUTH-DETECTED] goal=${activeGoal.id} txn=${txnId} decision=${decision} source=text channel=${context?.channel ?? 'unknown'}`);

                // Goal pausado pelo Cognitive Kernel Gate (ESCALATE), não por uma tool call
                // bloqueada — não existe transação de WorkflowEngine nenhuma para retomar aqui.
                if (txnId.startsWith(KERNEL_ESCALATION_PREFIX)) {
                    const contexto: ChannelContext = context ?? { channel: 'unknown', chatId: conversationId, userId };
                    // ADR-048: a resposta é ao pedido original; a modalidade dele (gravada no goal) vale, não a da confirmação.
                    const { modalidade: _daConfirmacao, ...outros } = contexto.metadata ?? {};
                    const metadata = activeGoal.modalidade === MODALIDADE_FALA ? { ...outros, modalidade: MODALIDADE_FALA } : outros;
                    const contextoDoGoal: ChannelContext = { ...contexto, metadata: Object.keys(metadata).length > 0 ? metadata : undefined };
                    return decision === 'approved'
                        ? this.resumeFromKernelEscalation(activeGoal, contextoDoGoal)
                        : this.abortFromKernelEscalation(activeGoal.id);
                }

                const motor = this.workflowEngine;
                if (motor) {
                    const wfResult = await resolverPedido(motor, this.goalStore, txnId, decision);
                    if (wfResult) {
                        log.info(`[GoalOrchestrator] [AUTH-RESUMED] goal=${activeGoal.id} txn=${txnId} source=text decision=${decision} — [GOAL-EXTRACTION-SKIPPED]`);
                        if (decision === 'rejected') {
                            return this.abortGoalFromAuth(txnId);
                        }
                        return this.resumeFromAuth(txnId, wfResult.output ?? '', wfResult.artifactPaths, wfResult.alteracao, falhaDaAcaoAprovada(wfResult), wfResult.acao);
                    }
                    log.warn(`[GoalOrchestrator] [AUTH-DETECTED] workflowEngine.resume=null txn=${txnId} — pedido não está mais aberto`);
                    this.agentLoop.esquecerAutorizacao(txnId);
                    // O objetivo ainda está aberto (a ação aprovada pelo botão pode estar rodando agora): a recusa vale para os dois.
                    if (decision === 'rejected') {
                        this.interromperAprovacao(activeGoal.sessionKey);
                        const { channel, userId: dono } = parseSessionKey(activeGoal.sessionKey);
                        const encerrado = this.cancelActiveGoal(channel, dono);
                        return AgentLoop.reciboDoObjetivo(MENSAGEM_TAREFA_CANCELADA, encerrado?.attempts ?? [], true);
                    }
                    if (soRespondeAoPedido(message)) return MENSAGEM_PEDIDO_FECHADO;
                    // Só começa como um "sim": é uma mensagem nova, classificada abaixo como qualquer outra.
                } else {
                    log.info(`[GoalOrchestrator] [AUTH-DETECTED] workflowEngine not set — delegating to AgentLoop`);
                    return this.entregarAoAgente(signal, conversationId, message, userId, context);
                }
            }
        }

        // ── Classificar a mensagem ──────────────────────────────────────────
        // Se há um goal recente concluído para esta sessão dentro da janela de follow-up,
        // injeta seu intent como contexto adicional para o GoalExtractor LLM.
        // Isso permite que o LLM identifique "esta mensagem é uma clarificação do
        // que o usuário pediu há 2 minutos" em vez de tratá-la como goal novo.
        const recentGoal = this.recentCompletedGoals.get(sessionKey);
        const isWithinFollowUpWindow = recentGoal &&
            (Date.now() - recentGoal.completedAt) < RECENT_GOAL_TTL_MS;

        let classifyMessages = recentMessages;
        // Fatos de apoio (goal recente, preferências) — o GoalExtractor os lê como mensagens marcadas; o roteador NÃO: para ele
        // são contexto de apoio rotulado (RouterContext.contextoDeApoio), nunca voltas do assistente.
        const apoioDoRoteador: string[] = [];
        if (isWithinFollowUpWindow && recentGoal) {
            const elapsedSec = Math.round((Date.now() - recentGoal.completedAt) / 1000);
            // Sugestão 3: injeta o output anterior no contexto do GoalExtractor LLM.
            // Permite que o LLM saiba o que foi gerado e identifique "esta mensagem refina aquilo".
            const outputSnippet = recentGoal.finalOutput
                ? ` — output: "${recentGoal.finalOutput.slice(0, 300)}"`
                : '';
            // O pedido entendido pela conversa (ADR-029), não o literal — "goal concluído: "Pode fazer?"" não diz qual (S461).
            const pedidoAnterior = recentGoal.objective || recentGoal.intent;
            const followUpContext = {
                role: 'assistant',
                content: `[${elapsedSec}s atrás — goal concluído: "${pedidoAnterior.slice(0, 200)}" — sucesso: ${recentGoal.success}${outputSnippet}]`,
            };
            classifyMessages = [followUpContext, ...(recentMessages ?? [])];
            apoioDoRoteador.push(followUpContext.content);
            log.info(`[GoalOrchestrator] recent goal context injected for classification (${elapsedSec}s ago): "${pedidoAnterior.slice(0, 80)}"`);
        }

        // Preferências salvas relevantes à mensagem — mesma técnica já usada e validada em
        // GoalExecutionLoop.contextualize() (MultiLayerRetriever.keywordSearch, reuso da
        // classe do ContextBuilder). Sem isso, a classificação de ambiguidade (abaixo) nunca
        // via preferências como "cidade padrão para previsão do tempo" e pedia clarificação
        // mesmo com o dado já salvo. Evidência: 2026-07-05 audit log — pedido de previsão do
        // tempo por áudio sem cidade foi marcado is_ambiguous=true e pediu a cidade, apesar de
        // existir uma preferência salva de cidade padrão para previsão do tempo (encontrada com
        // score alto via camada KEYWORD quando consultada depois, dentro do turno de AgentLoop
        // — tarde demais aqui).
        // Roda ANTES da classificação (não depois, como contextualize()) porque a pergunta de
        // clarificação retorna e encerra o turno antes de qualquer goal/planner ser criado.
        // Campanha 069 (09/10/2026): todas as preferências ativas, da fonte única (MemoryManager.getPreferences) e no
        // mesmo formato do bloco de memória do agente — antes, só as que a busca por palavra-chave achava (3 primeiras),
        // e "Vai chover amanhã?" não achava "Clima padrão". Quem decide se alguma se aplica é o LLM classificador.
        try {
            const preferencias = this.memory.getPreferences();
            const bloco = ContextBuilder.blocoDePreferencias(
                preferencias.map(p => ({ nome: p.name, texto: p.content })), ContextBuilder.MAX_MEMORY_CHARS_COMPLETO);
            if (bloco) {
                classifyMessages = [{ role: 'assistant', content: bloco }, ...(classifyMessages ?? [])];
                apoioDoRoteador.unshift(bloco);
                log.info(`[GoalOrchestrator] preference memory injected for classification: ${preferencias.length} node(s)`);
            }
        } catch (err) {
            log.warn('[GoalOrchestrator] preference memory search for classification failed:', String(err));
        }

        const classifyStart = Date.now();
        // Com a resposta juntada ao esclarecimento, a classificação vai sempre ao modelo: só ele dá o veredito abaixo.
        let classification = await this.extractor.classify(
            message,
            context ?? { channel: 'unknown', chatId: conversationId },
            classifyMessages,
            { semAtalhos: juntouAoEsclarecimento, ...(parado && !juntouAoEsclarecimento ? { objetivoParado: fatosDoObjetivoParado(parado) } : {}) },
        );
        // A resposta pendente não responde à pergunta (uma saudação, um assunto novo): quem decide é o classificador, que leu
        // o pedido, a pergunta e a resposta inteiros. O turno segue com a mensagem como chegou, como pedido novo, e é
        // classificado de novo por ela. Sem veredito, fica tudo como antes. Caso real (30/10/2026, interface de voz):
        // "Olá, tudo bem?" foi juntado a um esclarecimento sobre "Romântica básica." e respondido como se fosse sobre ela.
        if (juntouAoEsclarecimento && classification.respondeAoEsclarecimento === false) {
            log.info(`[GoalOrchestrator] [GOAL] resposta não responde ao esclarecimento pendente — segue como pedido novo: "${mensagemDoUsuario.slice(0, 80)}"`);
            message = mensagemDoUsuario;
            classification = await this.extractor.classify(
                message,
                context ?? { channel: 'unknown', chatId: conversationId },
                classifyMessages,
                parado ? { objetivoParado: fatosDoObjetivoParado(parado) } : undefined,
            );
        }
        const classificationMs = Date.now() - classifyStart;

        // ADR-057: a mensagem responde à pergunta do goal parado (ou não há veredito — como no esclarecimento de sempre) → o MESMO
        // goal retoma com o histórico. Sem goal novo, sem roteador e sem suficiência: o pedido já foi aceito antes da pergunta.
        if (goalAguardando && juntouAoEsclarecimento && classification.respondeAoEsclarecimento !== false) {
            // A espera pode ter acabado enquanto o classificador lia a resposta: ela chegou a tempo, e o objetivo volta.
            const vivo = this.goalStore.reabrir(goalAguardando.id, Date.now() + GOAL_LIMITS.MAX_GOAL_TTL_MS) ?? goalAguardando;
            return this.retomarGoalComResposta(vivo, mensagemDoUsuario, context ?? { channel: 'unknown', chatId: conversationId, userId }, signal);
        }

        if (parado && classification.objetivoParado && classification.objetivoParado !== 'nao') {
            const retomada = await this.retomarObjetivoParado(parado, classification.objetivoParado, message, context ?? { channel: 'unknown', chatId: conversationId, userId }, signal);
            if (retomada !== undefined) return retomada;
        }
        // Sem veredito para continuar, o "sim" atrasado segue sendo a resposta a um pedido que fechou, não um pedido novo.
        if (decisaoTardia && soRespondeAoPedido(message)) return MENSAGEM_PEDIDO_FECHADO;

        // Fase 3 da migração GoalExtractor → UnifiedIntentRouter (ver
        // docs/Auditorias/2026-07-26/REVISAO_ADVERSARIAL_GOALEXTRACTOR_2026-07-25.md, "Arquitetura Final"). Validado
        // com tráfego real (skill verify, 2026-07-26, instância isolada/LLM real): em 5 mensagens
        // testadas ("Oi tudo bem... manda um áudio...", "A previsão do tempo, em áudio." sem
        // verbo, "Weather forecast as audio please.", "Hola, envíame el clima en audio."), o
        // UnifiedIntentRouter acertou 5/5; o GoalExtractor (heurística de regex + lista de verbos
        // em PT) errou 3/5 — sempre que a mensagem não tinha verbo reconhecido em PT ou começava
        // com saudação (bug de regex sem âncora de fim, GoalExtractor.ts NOT_GOAL_SIGNALS).
        // `routerRequiresGoal` passa a decidir o roteamento. `classification` continua sendo
        // computado por inteiro logo acima — `objective`/`isAmbiguous`/`isConstruction`/
        // `isRefinement`/`requiredTools` não têm equivalente no router hoje e continuam vindo
        // dele (usados abaixo); só o papel de decidir `isGoal` foi substituído. Reaproveita a
        // MESMA instância de UnifiedIntentRouter já usada por AgentLoop
        // (this.agentLoop.getIntentRouter()), sem criar uma segunda nem uma chamada de LLM extra.
        // `requiresPlanning` — e não `requiresTools` — é o campo que responde "isto precisa do
        // ciclo de goal?". Ver o contrato em IntentDecision.requiresPlanning. `requiresTools` é
        // verdadeiro para qualquer mensagem que POSSA usar uma tool, incluindo toda pergunta
        // capaz de disparar memory_search — e o AgentLoop também executa tools, então isso nunca
        // separou os dois caminhos. Evidência real (02/08/2026): "Explique melhor scaffolding
        // (andaime pedagógico)?" caiu no ciclo completo de goal 5 vezes; uma delas
        // (goal_1785682989222_q7r69) rodou 38min31s, 5 ciclos, 2 replans, e terminou em falha.
        let routerRequiresGoal: boolean;
        let routerCategory = 'unknown';
        let routerRequiresTools = false;
        try {
            const routerDecision = await this.agentLoop.getIntentRouter().route(message, {
                sessionId: sessionKey,
                recentMessages,
                contextoDeApoio: apoioDoRoteador,
            });
            routerRequiresGoal = routerDecision.requiresPlanning;
            routerRequiresTools = routerDecision.requiresTools;
            routerCategory = routerDecision.category;
        } catch (err) {
            // Fail-open: se o router falhar, volta ao sinal do GoalExtractor (comportamento
            // vigente antes desta migração) em vez de introduzir um novo ponto único de falha.
            log.warn('[GOAL-ROUTING] UnifiedIntentRouter falhou — fail-open para GoalExtractor.isGoal:', String(err));
            routerRequiresGoal = classification.isGoal;
        }
        log.info(
            `[GOAL-ROUTING-COMPARISON] extractor_isGoal=${classification.isGoal}` +
            ` router_requiresPlanning=${routerRequiresGoal}` +
            ` router_requiresTools=${routerRequiresTools}` +
            ` router_category=${routerCategory}` +
            ` agree=${routerRequiresGoal === classification.isGoal}` +
            ` message="${message.slice(0, 80)}"`
        );

        // Cancelamento: depois da classificação e do roteador (a parte lenta e sem goal ainda), antes de qualquer outra fase.
        if (signal.aborted) return MENSAGEM_PEDIDO_INTERROMPIDO;

        // ── ADR-015: suficiência do pedido — antes de qualquer ferramenta, nos DOIS caminhos (goal e agente) ──
        // Falta um dado do usuário e nem a memória o tem → a pergunta é obrigatória; a resposta volta junto do pedido
        // original (pendingClarifications). Quando este tipo decide, ele é a autoridade única de "perguntar ou não".
        let suficienciaDecidiu = false;
        // ADR-029: o pedido entendido pela conversa ("Pode fazer?" → o que ela pediu antes), escrito pelo mesmo juiz.
        let pedidoCompleto: string | undefined;
        if ((routerRequiresTools || routerRequiresGoal) && process.env.VALIDACAO_SUFICIENCIA !== 'off') {
            const decisao = await this.verificarSuficiencia(message, recentMessages, conversationId, signal,
                context ? { canal: context.channel, conversa: context.chatId || conversationId, usuario: context.userId || userId } : undefined);
            if (signal.aborted) return MENSAGEM_PEDIDO_INTERROMPIDO;
            if (decisao.acao !== 'sem_veredito') suficienciaDecidiu = true;
            pedidoCompleto = decisao.pedidoCompleto;
            if (decisao.acao === 'perguntar') {
                log.info(`[SUFICIENCIA] faltando=[${decisao.faltando.join(' | ')}] — pergunta ao usuário; pedido guardado para session=${sessionKey}`);
                // Escrita pelo modelo no idioma do pedido. O juiz às vezes deixa o campo vazio, e o nome interno do dado virava a
                // pergunta ("Recorte geográfico dos estaduais (PR/SC/SP)?", produção 28/12/2026): aí outra chamada a escreve.
                const pergunta = decisao.pergunta?.trim() || await this.escreverPergunta(message, decisao.faltando, signal);
                if (signal.aborted) return MENSAGEM_PEDIDO_INTERROMPIDO;
                return this.guardarEsclarecimento(sessionKey, message, pergunta);
            }
        }

        // O pedido entendido pela conversa, só quando o juiz o REESCREVEU. Quando ele só copiou (o pedido já se entendia sozinho
        // — é o que a instrução dele manda), a cópia não acrescenta nada e não deve apagar o objetivo que o classificador
        // escreveu (S461, achado do review do PR #18). Vale para os três registros de objetivo abaixo (agente, inline, goal).
        const pedidoEntendido = pedidoCompleto && pedidoCompleto.trim().toLowerCase() !== message.trim().toLowerCase()
            ? pedidoCompleto : undefined;

        // P0.2 — Fail-open: GoalExtractor timeout ou conteúdo não-JSON (thinking recuperado).
        // Em vez de aceitar uma classificação arbitrária, roteamos para AgentLoop
        // que demonstrou resolver tarefas de criação sem GoalPlanner.
        if (classification.timedOut) {
            log.warn(
                `[GOAL-ROUTING] route=agentloop reason=${classification.reason ?? 'goal_extractor_timeout'}` +
                ` classificationMs=${classificationMs} timedOut=true usedFastPath=false`
            );
            return this.entregarAoAgente(signal, conversationId, message, userId, context);
        }

        // P1 — Telemetria de roteamento: emitida em TODAS as decisões de routing.
        const route = routerRequiresGoal ? 'goal_orchestrator' : 'agentloop';
        log.info(
            `[GOAL-ROUTING] route=${route}` +
            ` reason=${classification.reason ?? 'none'}` +
            ` classificationMs=${classificationMs}` +
            ` timedOut=false` +
            ` usedFastPath=${classification.usedFastPath ?? false}` +
            ` confidence=${classification.confidence}`
        );

        if (!routerRequiresGoal) {
            log.debug(`[GoalOrchestrator] not-goal reason=${classification.reason}`);
            const roiStart = Date.now();
            const agentResult = await this.entregarAoAgente(signal, conversationId, message, userId, context);

            // Registra intent mesmo para mensagens não-goal (heuristic_negative),
            // para que follow-ups recebam o tópico correto como contexto.
            // Sem isso, "Busque os dados do river?" (termina em '?') vai pelo AgentLoop,
            // e "Quero dados atuais!" chega sem saber que o assunto era RIVER.
            // PRESERVAÇÃO: não sobrescreve se há um GOAL FALHO recente na janela — sem isso, a
            // resposta ao texto secundário apaga o contexto do goal falho e o follow-up
            // ("Conseguiu criar os slides?") perde a referência ao goal anterior.
            // Restrito a success===false (antes cobria "sucesso ou falha" indiscriminadamente):
            // log real 2026-07-08 mostrou um goal BEM-SUCEDIDO (aula IPv4/IPv6, arquivo já
            // entregue) travando essa entrada por até 5 min inteiros, mesmo depois de um turno
            // AgentLoop inteiramente novo (pedido de fundo branco, com pergunta de confirmação
            // pendente) já ter acontecido. Quando "sim" chegou 21s depois desse turno, o
            // classificador recebeu como contexto o goal antigo de 177s atrás em vez da
            // pergunta real que estava sendo confirmada. Um goal já entregue não tem mais nada
            // pendente a preservar — deixar o AgentLoop mais recente atualizar a entrada é o
            // comportamento correto nesse caso.
            const existingGoal = this.recentCompletedGoals.get(sessionKey);
            const existingIsRecentGoal = existingGoal?.isGoal && existingGoal.success === false &&
                (Date.now() - existingGoal.completedAt) < RECENT_GOAL_TTL_MS;
            const agentOutputText = typeof agentResult === 'string'
                ? agentResult
                : (agentResult as ProcessedResult)?.text ?? '';
            if (!existingIsRecentGoal) {
                this.recentCompletedGoals.set(sessionKey, {
                    intent: message,
                    objective: (pedidoEntendido || message).slice(0, 200),
                    finalOutput: agentOutputText.slice(0, 500),
                    completedAt: Date.now(),
                    success: true,
                    isGoal: false,
                });
            }

            log.info(
                `[GOAL-ROI]` +
                ` route=agentloop` +
                ` category=${classification.reason ?? 'heuristic'}` +
                ` success=true` +
                ` durationMs=${Date.now() - roiStart}` +
                ` replans=0` +
                ` validatorFailures=0` +
                ` filesCreated=0`
            );
            return agentResult;
        }

        // ── Item 3: Ambiguity Detection — perguntar antes de criar goal ──────
        // Objetivos ambíguos ("essa versão não consigo editar", "não está funcionando")
        // viram perguntas de clarificação em vez de goals, evitando ciclos de replan
        // que nunca convergem por falta de contexto.
        log.info(
            `[TOOL-ROUTING] intent="${message.slice(0, 80)}" isGoal=${classification.isGoal} isAmbiguous=${classification.isAmbiguous ?? false} reason=${classification.reason ?? 'none'} confidence=${classification.confidence}`
        );
        if (classification.isAmbiguous && suficienciaDecidiu) {
            log.info(`[TOOL-ROUTING] isAmbiguous=true ignorado — a validação de suficiência (ADR-015) já decidiu que o pedido basta`);
        } else if (classification.isAmbiguous) {
            log.info(`[TOOL-ROUTING] action=clarification_requested intent="${message.slice(0, 80)}"`);
            log.info(`[GoalOrchestrator] goal ambiguous — clarification stored for session=${sessionKey}`);
            return this.guardarEsclarecimento(sessionKey, message, classification.clarificationQuestion
                ?? 'Para ajudar melhor, pode dar mais detalhes sobre o que precisa exatamente?');
        }

        log.info(`[GoalOrchestrator] goal confidence=${classification.confidence} message="${message.slice(0, 80)}"`);

        // ── Validar evidência explícita do objetivo ───────────────────────
        const evidenceFound = classification.hasExplicitEvidence !== false;
        log.info(`[GoalOrchestrator] [PLANNER] inferred objective="${(classification.objective ?? '').slice(0, 80)}"`);
        log.info(`[GoalOrchestrator] [PLANNER] explicit evidence found=${evidenceFound}`);
        if (!evidenceFound) {
            log.warn(`[GoalOrchestrator] [PLANNER] objective inferred from data without explicit user request — proceeding with caution`);
            if (classification.confidence < 0.85) {
                return this.guardarEsclarecimento(sessionKey, message, 'Recebi os dados, mas não ficou claro o que você gostaria que eu fizesse com eles. Pode me dizer?');
            }
        }

        // ── Sugestão 2: texto puro sem formato de arquivo → AgentLoop direto ─────
        // Objetivos de geração de conteúdo textual (discurso, carta, e-mail, poema...)
        // sem formato de arquivo especificado são respondidos inline pelo AgentLoop.
        // Isso elimina o ciclo write(stub)→DESTRUCTIVE-WRITE-BLOCK que acontece quando
        // o GoalExecutionLoop planeja write + send_document para tarefas que o usuário
        // espera receber como texto no chat, não como arquivo anexo.
        if (this.isPlainTextGoal(message)) {
            log.info(`[GOAL-ROUTING] route=agentloop_inline reason=plain_text_goal intent="${message.slice(0, 80)}"`);
            const inlineResult = await this.entregarAoAgente(signal, conversationId, message, userId, context);
            // Registra como goal concluído para Sugestão 3: follow-ups recebem o output anterior.
            // isGoal=true porque passou pela classificação de goal (mesmo que roteado inline).
            this.recentCompletedGoals.set(sessionKey, {
                intent: message,
                objective: pedidoEntendido || classification.objective || message,
                finalOutput: (typeof inlineResult === 'string' ? inlineResult : '').slice(0, 1000),
                completedAt: Date.now(),
                success: true,
                isGoal: true,
            });
            return inlineResult;
        }

        // ── Abandonar goal anterior ───────────────────────────────────────
        // Re-check after the async classify() — another concurrent request may have created
        // a goal in the gap between the first getActiveBySession() and now.
        const currentActiveGoal = this.goalStore.getActiveBySession(sessionKey);
        if (currentActiveGoal && !['completed', 'failed', 'abandoned'].includes(currentActiveGoal.status)) {
            log.info(`[GoalOrchestrator] abandoning goal=${currentActiveGoal.id}`);
            if (currentActiveGoal.status === 'blocked' && currentActiveGoal.pendingTxnId) {
                log.warn(`[GoalOrchestrator] goal=${currentActiveGoal.id} was awaiting auth — abandoning due to new request`);
            }
            this.goalStore.setStatus(currentActiveGoal.id, 'abandoned');
        }

        // ── Criar novo goal ───────────────────────────────────────────────
        // Aviso inline: se havia goal com auth pendente, será anexado à resposta final
        const acaoDoAnteriorRodando = !!currentActiveGoal?.pendingTxnId && !!this.workflowEngine?.acaoRodando(currentActiveGoal.conversationId, currentActiveGoal.pendingTxnId);
        const avisoDoAnterior = GoalOrchestrator.avisoDoObjetivoEncerrado(currentActiveGoal, acaoDoAnteriorRodando);
        // O objetivo anterior já foi encerrado: daqui em diante, toda saída leva o aviso.
        const comAviso = (r: string | ProcessedResult): string | ProcessedResult =>
            !avisoDoAnterior ? r : typeof r === 'string' ? `${avisoDoAnterior}\n\n${r}` : { ...r, text: `${avisoDoAnterior}\n\n${r.text}` };

        if (signal.aborted) return comAviso(MENSAGEM_PEDIDO_INTERROMPIDO);   // cancelado antes de existir o goal: nada é criado
        // ADR-029: o objetivo é o pedido entendido pela conversa; `userIntent` continua o texto literal (o planejador lê os
        // dois — o literal protege contra uma reescrita errada). Sem o pedido completo (juiz sem veredito ou desligado): como antes.
        const objetivo = pedidoEntendido || classification.objective || message;
        if (pedidoCompleto) log.info(`[PEDIDO-COMPLETO] cru="${message.slice(0, 120)}" completo="${pedidoCompleto.slice(0, 300)}"`);
        const goal = this.goalStore.create({
            sessionKey,
            conversationId,
            userIntent: message,
            objective: objetivo,
            status: 'active',
            currentPlan: [],
            attempts: [],
            blockers: [],
            toolsTried: [],
            strategiesTried: [],
            retryBudget: GOAL_LIMITS.MAX_RETRY_BUDGET,
            replanBudget: GOAL_LIMITS.MAX_REPLAN_BUDGET,
            confidence: GOAL_LIMITS.INITIAL_CONFIDENCE,
            requiresAuth: false,
            authorizationScope: classification.requiredTools ?? [],
            expiresAt: Date.now() + GOAL_LIMITS.MAX_GOAL_TTL_MS,
            isConstruction: classification.isConstruction ?? false,
            allowRoadmapAdjustment: classification.isConstruction ?? false,
            successCriteria: [],   // preenchido pelo GoalPlanner no plan inicial
            // ADR-048: o fato do turno fica no goal, para a retomada depois de uma aprovação ainda saber que é fala.
            ...(pedidoFalado(context?.metadata) ? { modalidade: MODALIDADE_FALA } : {}),
        });
        this.herdarComplementosAntesDoGoal(sessionKey, goal.id);

        // ── Cognitive Kernel Gate (COGNITIVE_KERNEL_ENABLED, default off) ───────────
        // Único ponto onde a Decision do Cognitive Kernel pode mudar o comportamento real
        // de um Goal — ver CognitiveKernelGate.ts. Com a flag desligada (default) ou
        // qualquer falha do Kernel, `gate.action` é sempre 'proceed' e nada muda abaixo.
        const gate = await avaliarGoal(goal, this.goalStore);
        if (gate.action === 'escalate') {
            // active→blocked não é uma transição direta permitida (ALLOWED_TRANSITIONS) —
            // passa por 'executing' primeiro, mesmo destino que todo goal alcançaria de
            // qualquer forma ao começar a rodar.
            this.goalStore.setStatus(goal.id, 'executing');
            this.goalStore.update(goal.id, {
                status: 'blocked',
                pendingTxnId: `${KERNEL_ESCALATION_PREFIX}${goal.id}`,
                requiresAuth: true,
            });
            log.info(`[GoalOrchestrator] [KERNEL-ESCALATION] goal=${goal.id} aguardando confirmação`);
            return comAviso({ text: gate.message, options: gate.authOptions });
        }
        if (gate.action === 'ask_info' || gate.action === 'defer') {
            // Goal recém-criado não prossegue nesta rodada — mesmo mecanismo de
            // pendingClarifications já usado para classification.isAmbiguous (linha ~382):
            // a próxima mensagem do usuário reclassifica o texto combinado do zero, então
            // este goal específico (sem execução alguma) é abandonado, não reaproveitado.
            this.goalStore.setStatus(goal.id, 'abandoned');
            log.info(`[GoalOrchestrator] [KERNEL-${gate.action.toUpperCase()}] goal=${goal.id} abandonado, aguardando contexto`);
            return comAviso(this.guardarEsclarecimento(sessionKey, message, gate.message));
        }

        log.info(`[GoalOrchestrator] executing goal=${goal.id}`);
        log.info(`[GOAL-LIFECYCLE] goal=${goal.id} session=${sessionKey} state=created intent_chars=${message.length} intent="${message.slice(0, 80)}" timestamp=${Date.now()}`);
        if (process.env.TRACE_CONTENT === 'true') {
            log.info(`[GOAL-INTENT] goal=${goal.id} chars=${message.length} text=${JSON.stringify(message.slice(0, 4000))}`);
        }

        // ── Limpar o contexto de skill do planejador deixado pelo goal anterior ──
        // ADR-059, incremento 4: saiu daqui o texto das skills casadas por gatilho no pedido ("INSTRUÇÕES DE SKILL ATIVAS"). O
        // planejador escolhe as skills na lista de títulos (campo `skills` do plano) e o texto delas vai em cada passo. Fica só
        // a limpeza: as dicas do RiskAnalyzer de um goal anterior (`setSkillContext` no GoalExecutionLoop) não valem para este.
        this.executionLoop.setSkillContext('');

        // ── Executar via GoalExecutionLoop ────────────────────────────────
        // routerCategory vem do UnifiedIntentRouter já chamado acima (linha ~307) — mesma
        // classificação, sem chamada de LLM nova. 'unknown' (fail-open do router) vira
        // undefined: ensureResponseContractCriterion não injeta sem uma categoria real (ver
        // NUNCA_ADIVINHAR.md — não inventa categoria, só deixa de reforçar).
        const goalRoiStart = Date.now();
        const result = await this.executionLoop.executeGoal(
            goal,
            context ?? { channel: 'unknown', chatId: conversationId, userId },
            async (update) => {
                log.debug(`[GoalOrchestrator] progress goal=\${update.goalId} cycle=\${update.cycle} event=\${update.event}`);
                if (options?.onStatus) {
                    // GoalExecutionLoop triggers status changes mainly via store, but we can relay active state.
                    // Precise state mapping can be added if executeGoal's update.event becomes typed.
                }
            },
            routerCategory !== 'unknown' ? (routerCategory as IntentCategory) : undefined
        );

        // Fase 3 — ROI audit: métricas de execução via GoalOrchestrator.
        const goalRoiDurationMs = Date.now() - goalRoiStart;
        const roiFilesCreated = result.goal.attempts.filter(
            a => a.result === 'success' && a.toolName === 'write'
        ).length;
        const roiValidatorFailures = result.goal.blockers.filter(
            b => b.kind === 'goal_incomplete'
        ).length;
        const roiCategory = result.goal.isConstruction ? 'construction' : 'goal';
        log.info(
            `[GOAL-ROI]` +
            ` route=goal` +
            ` category=${roiCategory}` +
            ` success=${result.success}` +
            ` durationMs=${goalRoiDurationMs}` +
            ` replans=${result.totalReplans}` +
            ` validatorFailures=${roiValidatorFailures}` +
            ` filesCreated=${roiFilesCreated}`
        );

        log.info(`[GoalOrchestrator] goal=${goal.id} success=${result.success} cycles=${result.totalCycles} replans=${result.totalReplans}`);
        log.info(`[USER-MESSAGE] goal=${goal.id} session=${sessionKey} source=${result.success ? 'goal_success' : 'goal_failure'} output_len=${result.finalOutput.length}`);

        // ADR-057: parou para perguntar — o goal não terminou: nem "goal concluído" para o próximo turno, nem resultado final.
        const paradoNaPergunta = this.parouParaPerguntar(goal.id, result);
        if (paradoNaPergunta) return comAviso(paradoNaPergunta);

        // Registra o goal concluído para detecção de follow-up na próxima mensagem.
        // A limpeza de entradas expiradas ocorre passivamente: sobrescrita pelo próximo goal.
        this.recentCompletedGoals.set(sessionKey, {
            intent: goal.userIntent,
            objective: goal.objective,
            finalOutput: result.finalOutput.slice(0, 1000),
            completedAt: Date.now(),
            success: result.success,
            isGoal: true,
        });

        // Auth pendente: preserva o texto E os botões do inline keyboard
        // (sem isso os botões são descartados e o usuário não vê a confirmação)
        if (!result.success && result.authOptions?.length) {
            return comAviso({ text: result.finalOutput, options: result.authOptions });
        }

        // ADR-033: o contrato do turno devolve na outbox o resultado que o núcleo já decidiu (estado e etapas).
        const resultado = resultadoDaTarefa(this.goalStore.getById(goal.id) ?? result.goal);

        // Retorna o output final como texto
        if (result.success) {
            return comAviso({ text: result.finalOutput, resultado });
        }

        // Falhou — retorna a explicação gerada pelo GoalEvaluator
        // e deixa AgentLoop dar uma resposta mais rica se possível
        if (result.totalCycles > 0) {
            return comAviso({ text: result.finalOutput, resultado });
        }

        // Nunca chegou a executar — cai para AgentLoop normal
        return comAviso(await this.entregarAoAgente(signal, conversationId, message, userId, context));
    }

    /**
     * Um pedido novo encerra o objetivo que estava parado à espera da pessoa. Ela fica sabendo se havia uma aprovação pendente e
     * o que o objetivo já tinha rodado (ADR-028): a mensagem em que ele parou não dizia, porque ele ainda não tinha terminado.
     * `acaoRodando`: a aprovação já foi dada e a ação está rodando agora. Ela não foi cancelada, e o aviso não pode dizer que foi.
     */
    private static avisoDoObjetivoEncerrado(goal: Goal | null | undefined, acaoRodando = false): string {
        if (goal?.status !== 'blocked') return '';
        const esperavaAprovacao = !!goal.pendingTxnId;
        if (!esperavaAprovacao && !goal.attempts.some(a => a.execucoes?.length)) return '';
        const fato = acaoRodando
            ? 'o pedido anterior foi encerrado ao iniciar esta nova tarefa. A ação que você aprovou nele já tinha começado e pode ir até o fim, mas nada mais será feito depois dela.'
            : esperavaAprovacao
            ? 'havia uma solicitação pendente de autorização que foi cancelada ao iniciar esta nova tarefa.'
            : 'o pedido anterior esperava uma resposta sua e foi encerrado ao iniciar esta nova tarefa.';
        return AgentLoop.reciboDoObjetivo(`⚠️ *Atenção:* ${fato}`, goal.attempts, true, 'no pedido anterior');
    }

    /**
     * Sugestão 2: detecta se o objetivo é geração de texto puro (discurso, carta, e-mail, etc.)
     * sem pedido explícito de formato de arquivo. Nesses casos o AgentLoop responde inline —
     * sem write + send_document — eliminando o ciclo stub→DESTRUCTIVE-WRITE-BLOCK.
     *
     * Regras:
     * - Se a mensagem pede pdf/pptx/docx/arquivo/slide → false (GoalExecutionLoop cuida)
     * - Se contém palavras de conteúdo textual puro → true (AgentLoop inline)
     */
    /** ADR-057: o goal desta sessão parado à espera de uma resposta do usuário, se houver. */
    private goalAguardandoResposta(sessionKey: string): Goal | undefined {
        const goal = this.goalStore.getActiveBySession(sessionKey);
        return goal?.status === 'blocked' && goal.perguntaPendente && !goal.pendingTxnId ? goal : undefined;
    }

    /**
     * A pergunta que uma tarefa desta conversa fez e segue sem resposta, também depois de vencer a espera (ADR-057, emenda). O cofre
     * precisa dela: a fala do assistente deixa de contar em 30 minutos, e a senha pedida pode chegar depois (S594).
     */
    perguntaEmAberto(channel: string, userId: string): string | undefined {
        const sessionKey = composeSessionKey({ channel, userId });
        const ativo = this.goalStore.getActiveBySession(sessionKey);
        return (ativo ? this.goalAguardandoResposta(sessionKey) : this.objetivoParado(sessionKey))?.perguntaPendente ?? undefined;
    }

    /** ADR-057, D6 e D7: o objetivo desta conversa que parou à espera da pessoa e ainda está no prazo de ser retomado. */
    private objetivoParado(sessionKey: string): Goal | undefined {
        const goal = this.goalStore.getRetomavelDaSessao(sessionKey);
        const venceu = goal?.parada && resultadosDeFerramenta()?.passouDoPrazo(dataLocal(new Date(goal.parada.venceuEm)));
        return venceu ? undefined : goal;
    }

    /**
     * ADR-057, D5: reabre o MESMO objetivo. Sem mudança, segue o plano gravado (quem esperava aprovação) ou repete a pergunta que
     * ficou sem resposta; com mudança ou com a resposta, replaneja nele. `undefined` = não deu para reabrir: a mensagem segue.
     */
    private async retomarObjetivoParado(
        goal: Goal, modo: 'continuar' | 'continuar_com_mudanca', mensagem: string, contexto: ChannelContext, signal: AbortSignal,
    ): Promise<string | ProcessedResult | undefined> {
        if (signal.aborted) return MENSAGEM_PEDIDO_INTERROMPIDO;
        const reaberto = this.goalStore.reabrir(goal.id, Date.now() + GOAL_LIMITS.MAX_GOAL_TTL_MS);
        if (!reaberto) return undefined;
        log.info(`[OBJETIVO-RETOMADO] goal=${goal.id} modo=${modo} esperava=${reaberto.perguntaPendente ? 'resposta' : 'aprovacao'}`);
        this.executionLoop.setSkillContext('');   // as dicas deixadas por outro goal não valem para este
        if (modo === 'continuar_com_mudanca') return this.retomarGoalComResposta(reaberto, mensagem, contexto, signal);
        const pergunta = reaberto.perguntaPendente;
        return this.executarRetomada(reaberto, contexto, async (canal, onProgress) => pergunta
            ? this.executionLoop.esperarResposta(reaberto, pergunta)
            : this.executionLoop.continuarDoPlano(reaberto, canal, onProgress));
    }

    /** ADR-057: o goal parou para perguntar — devolve só a pergunta (sem resultado final: ele não terminou). */
    private parouParaPerguntar(goalId: string, result: GoalResult): ProcessedResult | undefined {
        if (result.success) return undefined;
        const atual = this.goalStore.getById(goalId);
        if (atual?.status !== 'blocked' || !atual.perguntaPendente) return undefined;
        log.info(`[FALTA-DO-USUARIO] goal=${goalId} aguardando a resposta do usuário — session=${atual.sessionKey}`);
        return { text: result.finalOutput };
    }

    /**
     * ADR-057: retoma o goal parado com a resposta do usuário. A modalidade é a do pedido original (ADR-048), gravada no goal,
     * como na retomada depois de uma aprovação.
     */
    private async retomarGoalComResposta(
        goal: Goal, resposta: string, contexto: ChannelContext, signal: AbortSignal,
    ): Promise<string | ProcessedResult> {
        if (signal.aborted) return MENSAGEM_PEDIDO_INTERROMPIDO;
        log.info(`[FALTA-DO-USUARIO] goal=${goal.id} resposta recebida — retomando o mesmo goal`);
        return this.executarRetomada(goal, contexto, (canal, onProgress) => this.executionLoop.retomarComResposta(goal, canal, resposta, onProgress));
    }

    /** Roda a retomada de um goal e devolve ao turno o que ela produziu: pergunta, pedido de aprovação ou resultado. */
    private async executarRetomada(
        goal: Goal, contexto: ChannelContext, rodar: (canal: ChannelContext, onProgress: ProgressCallback) => Promise<GoalResult>,
    ): Promise<ProcessedResult> {
        const { modalidade: _daResposta, ...outros } = contexto.metadata ?? {};
        const metadata = goal.modalidade === MODALIDADE_FALA ? { ...outros, modalidade: MODALIDADE_FALA } : outros;
        const contextoDoGoal: ChannelContext = { ...contexto, metadata: Object.keys(metadata).length > 0 ? metadata : undefined };
        const result = await rodar(contextoDoGoal, async (update) => {
            log.debug(`[GoalOrchestrator] retomada goal=${update.goalId} cycle=${update.cycle} event=${update.event}`);
        });
        log.info(`[GoalOrchestrator] goal=${goal.id} retomado success=${result.success} cycles=${result.totalCycles} replans=${result.totalReplans}`);
        const paradoDeNovo = this.parouParaPerguntar(goal.id, result);
        if (paradoDeNovo) return paradoDeNovo;
        // Parou num pedido de aprovação: o goal não terminou, e o pedido precisa chegar com os botões.
        if (!result.success && result.authOptions?.length) return { text: result.finalOutput, options: result.authOptions };
        this.recentCompletedGoals.set(goal.sessionKey, {
            intent: goal.userIntent, objective: goal.objective, finalOutput: result.finalOutput.slice(0, 1000),
            completedAt: Date.now(), success: result.success, isGoal: true,
        });
        return { text: result.finalOutput, resultado: resultadoDaTarefa(this.goalStore.getById(goal.id) ?? result.goal) };
    }

    /**
     * ADR-015 — monta as entradas da validação `suficiencia_do_pedido` e a executa pelo motor único. Entradas inteiras
     * (princípio Informação Completa para Decidir): o pedido, TODAS as preferências (fonte única), a memória próxima do
     * pedido (fonte única), a conversa recente e as ferramentas com os dados que cada uma exige. Qualquer falha aqui
     * vira `sem_veredito` — não bloqueia o pedido (ADR-015, Fase 2).
     */
    /** Guarda o pedido à espera do esclarecimento JUNTO com a pergunta feita (ver a resolução no início de process()). */
    private guardarEsclarecimento(sessionKey: string, originalMessage: string, pergunta: string): string {
        this.pendingClarifications.set(sessionKey, { originalMessage, timestamp: Date.now(), pergunta });
        return pergunta;
    }

    /**
     * A pergunta ao usuário quando o juiz disse o que falta e não a escreveu. Sem modelo que responda, os dados que faltam (o
     * Core não tem texto de interface em idioma fixo).
     */
    private async escreverPergunta(pedido: string, faltando: string[], signal?: AbortSignal): Promise<string> {
        const semModelo = `${faltando.join('? ')}?`;
        try {
            const r = await this.providerFactory.chatWithFallback([{
                role: 'user',
                content: `O usuário fez o pedido abaixo e faltam dados que só ele sabe. Escreva a pergunta que pede exatamente esses dados: curta, cordial, em palavras comuns e no MESMO IDIOMA do pedido. Um valor entre parênteses ao lado do dado é uma suposição: ofereça-o como opção, não o afirme. Responda só com a pergunta.\n\nPEDIDO: ${pedido}\n\nDADOS QUE FALTAM:\n${faltando.map(f => `- ${f}`).join('\n')}`,
            }], undefined, undefined, 30_000, signal, undefined, { diag: { component: 'GoalOrchestrator', phase: 'pergunta-ao-usuario' } });
            const texto = r.status === 'success' ? r.content?.trim() : '';
            if (texto) return texto;
            log.warn(`[SUFICIENCIA] a pergunta não foi escrita (status=${r.status}) — vão os dados que faltam`);
        } catch (err) {
            log.warn(`[SUFICIENCIA] a pergunta não foi escrita — vão os dados que faltam: ${String(err).slice(0, 160)}`);
        }
        return semModelo;
    }

    private async verificarSuficiencia(
        pedido: string,
        recentMessages: Array<{ role: string; content: string }> | undefined,
        conversationId: string,
        signal?: AbortSignal,
        origem?: { canal: string; conversa: string; usuario?: string },
    ): Promise<DecisaoDeSuficiencia> {
        try {
            // ADR-049, D1: o canal dos avisos é preferência do dono, lida do perfil dele (não da memória).
            const doAviso = origem && this.preferenciaDosAvisos ? this.preferenciaDosAvisos(origem) : undefined;
            const preferencias = ContextBuilder.blocoDePreferencias(
                [...this.memory.getPreferences().map(p => ({ nome: p.name, texto: p.content })), ...(doAviso ? [doAviso] : [])], ContextBuilder.MAX_MEMORY_CHARS_COMPLETO);
            const memoria = this.memory.memoriaProximaDoPedido(pedido, 5).map(descreverNoDaMemoria).join('\n');
            const conversa = (recentMessages ?? [])
                .filter(m => m.role === 'user' || m.role === 'assistant')
                .map(m => `${m.role === 'user' ? 'Usuário' : 'Assistente'}: ${m.content}`).join('\n');
            // ADR-045 (D4): o que foi dito antes e já saiu da conversa recente, pela mesma busca do memory_search. Fora de um
            // turno não há conversa conhecida, e a entrada fica vazia (nunca busca em outra conversa).
            const chaveDaConversa = conversaDoTurno();
            let conversaAnterior = '';
            if (chaveDaConversa) {
                // 5 achados, como a memória próxima do pedido logo acima: este juiz roda em todo pedido (custo, ADR-038).
                try { conversaAnterior = formatarAchadosNaConversa(pedido, this.memory.searchMessages(chaveDaConversa, pedido, 5)); }
                catch (e) { log.warn(`[SUFICIENCIA] busca na conversa anterior falhou — segue sem ela: ${String(e).slice(0, 160)}`); }
            }
            const ferramentas = ToolRegistry.getEnabled().map(t => {
                const schema = (t as unknown as { parameters?: { required?: string[]; properties?: Record<string, { description?: string }> } }).parameters;
                const exige = (schema?.required ?? []).map(r => `${r}${schema?.properties?.[r]?.description ? ` (${schema.properties[r].description})` : ''}`);
                return `- ${t.name}: ${(t.description || '').replace(/\s+/g, ' ').slice(0, 200)}${exige.length ? ` | exige: ${exige.join('; ')}` : ''}`;
            }).join('\n');
            let skills = '';
            try { skills = this.resumoDasSkills(); } catch { /* sem skills: o juiz decide com o resto, como antes */ }
            const r = await this.motorDeValidacao.validar<DecisaoDeSuficiencia>(TIPO_SUFICIENCIA_DO_PEDIDO,
                { pedido, preferencias, memoria, conversa, conversa_anterior: conversaAnterior, ferramentas, skills }, { conversationId, phase: 'suficiencia', signal });
            const d = r.adaptado;
            log.info(`[SUFICIENCIA] acao=${d.acao} faltando=[${d.faltando.join(' | ')}] resolvidos=[${d.resolvidos.map(x => `${x.dado}=${x.valor ?? '?'}`).join(' | ')}]${d.motivo ? ` motivo="${d.motivo.slice(0, 120)}"` : ''}`);
            return d;
        } catch (err) {
            log.warn(`[SUFICIENCIA] falhou — segue sem bloquear: ${String(err).slice(0, 160)}`);
            return { acao: 'sem_veredito', faltando: [], resolvidos: [], motivo: String(err).slice(0, 160) };
        }
    }

    private isPlainTextGoal(message: string): boolean {
        const hasFileFormat = /\b(pdf|pptx|docx|xlsx|arquivo|documento|slide|apresenta[cç][aã]o|planilha|exportar|salvar\s+em)\b/i.test(message);
        if (hasFileFormat) return false;
        return /\b(discurso|carta|e-mail|email|mensagem\s+(de\s+)?(texto|whatsapp)|redação|redac[aã]o|poema|hist[oó]ria|roteiro|script\s+(de\s+)?fala|comunicado|par[aá]grafo|conto|haiku|cr[oô]nica)\b/i.test(message);
    }

    /**
     * Retoma um goal bloqueado após auth aprovada via WorkflowEngine, sem replanejar. Passo de ferramenta: a ação
     * aprovada era o passo — fica concluído com o output do workflow. Etapa do agente: a ação era uma chamada dentro da
     * etapa — ela vira fato da etapa, que roda de novo para terminar a própria tarefa (ADR-005 §8).
     */
    async resumeFromAuth(
        txnId: string, workflowOutput: string, workflowArtifactPaths?: string[], workflowAlteracao?: string,
        /** ADR-047: a ação aprovada falhou — o passo não está concluído; segue o caminho de falha do laço. */
        falhaDaAcaoAprovada?: { error: string; argumentosRecusados?: true },
        /** ADR-005 §8: a chamada aprovada (ferramenta e argumentos) — a etapa do agente que a pediu precisa saber o que rodou. */
        acaoAprovada?: AcaoAprovada,
    ): Promise<string> {
        const goal = this.goalStore.getByTxnId(txnId);
        if (!goal) {
            // Cancelado enquanto a ação aprovada rodava: o recibo do /cancelar saiu antes de ela terminar, então o dela sai aqui (ADR-028).
            log.warn(`[GoalOrchestrator] resumeFromAuth: no goal for txn=${txnId}`);
            return AgentLoop.reciboDoObjetivo(mensagemDaAcaoCancelada(!falhaDaAcaoAprovada), [{
                ...(workflowAlteracao ? { alteracoes: [workflowAlteracao] } : {}),
                ...(acaoAprovada?.execucao ? { execucoes: [acaoAprovada.execucao] } : {}),
            }], true, 'no pedido anterior');
        }

        log.info(`[GoalOrchestrator] resuming goal=${goal.id} after auth txn=${txnId}`);

        // Reconstrói channelContext a partir do sessionKey do goal (ex: "telegram:userId")
        const { channel, userId: sessionUserId } = parseSessionKey(goal.sessionKey);
        const channelContext: ChannelContext = {
            channel: channel || 'unknown',
            chatId: goal.conversationId,
            userId: sessionUserId,
            // ADR-048: o metadata do turno original não existe mais aqui; a modalidade vem do goal.
            ...(goal.modalidade === MODALIDADE_FALA ? { metadata: { modalidade: MODALIDADE_FALA } } : {}),
        };

        const result = await this.executionLoop.resumeGoal(
            goal,
            channelContext,
            workflowOutput,
            async (update) => {
                log.debug(`[GoalOrchestrator] resume goal=${update.goalId} cycle=${update.cycle} event=${update.event}`);
            },
            workflowArtifactPaths,
            workflowAlteracao,
            falhaDaAcaoAprovada,
            acaoAprovada,
        );

        log.info(`[GoalOrchestrator] goal=${goal.id} resumed success=${result.success} cycles=${result.totalCycles}`);
        return result.finalOutput;
    }

    /**
     * Aborta um goal bloqueado quando o usuário rejeitou a autorização.
     * Marca o goal como falho e limpa o pendingTxnId — sem replanejar.
     */
    async abortGoalFromAuth(txnId: string): Promise<string> {
        const goal = this.goalStore.getByTxnId(txnId);
        if (!goal) {
            log.warn(`[GoalOrchestrator] abortGoalFromAuth: no goal for txn=${txnId}`);
            return '❌ Ação cancelada.';
        }
        log.info(`[GoalOrchestrator] [AUTH-REJECTED] goal=${goal.id} txn=${txnId} — aborting goal`);
        // requiresAuth: false — Sprint 0.11, ver nota em GoalExecutionLoop.ts (branch 'needs_auth').
        this.goalStore.update(goal.id, { status: 'failed', pendingTxnId: undefined, requiresAuth: false });
        // ADR-028: a lista do que foi alterado sai em qualquer mensagem final do objetivo — esta também encerra um.
        return AgentLoop.reciboDoObjetivo('❌ Ação cancelada. O objetivo foi encerrado sem executar essa ação.', goal.attempts, true);
    }

    /**
     * Retoma um goal pausado pelo Cognitive Kernel Gate (ESCALATE) após aprovação do
     * usuário. Ao contrário de resumeFromAuth() (que retoma uma tool call bloqueada via
     * WorkflowEngine), aqui não existe execução parcial nenhuma para retomar — o goal
     * nunca chegou a rodar um step — então chama executionLoop.executeGoal() diretamente,
     * igual a um goal novo.
     */
    private async resumeFromKernelEscalation(goal: Goal, channelContext: ChannelContext): Promise<string> {
        log.info(`[GoalOrchestrator] [KERNEL-ESCALATION-APPROVED] goal=${goal.id}`);
        this.goalStore.update(goal.id, { status: 'executing', pendingTxnId: undefined, requiresAuth: false });
        const result = await this.executionLoop.executeGoal(
            goal,
            channelContext,
            async (update) => {
                log.debug(`[GoalOrchestrator] progress goal=${update.goalId} cycle=${update.cycle} event=${update.event}`);
            }
        );
        return result.finalOutput;
    }

    /**
     * Aborta um goal pausado pelo Cognitive Kernel Gate (ESCALATE) quando o usuário
     * rejeita — mesmo padrão de abortGoalFromAuth(), sem depender de WorkflowEngine.
     */
    private abortFromKernelEscalation(goalId: string): string {
        log.info(`[GoalOrchestrator] [KERNEL-ESCALATION-REJECTED] goal=${goalId}`);
        this.goalStore.update(goalId, { status: 'failed', pendingTxnId: undefined, requiresAuth: false });
        return '❌ Ação cancelada. O objetivo foi encerrado sem executar.';
    }

    /**
     * Goals em andamento agora, para a interface mostrar que há trabalho rodando e oferecer como
     * pará-lo.
     *
     * Complementa `AgentLoop.getActiveTurns()`: uma mensagem pode ser roteada para o
     * GoalOrchestrator em vez do AgentLoop, e nesse caso não existe "turno ativo" nenhum — só um
     * goal, que é justamente o caso que mais demora. Olhar apenas os turnos deixava a tela
     * dizendo "ocioso" com um goal de minutos em execução (relatado em 02/08/2026).
     */
    /** ADR-033: o objetivo em andamento desta conversa (a parte do usuário da chave de sessão), se houver. */
    getActiveGoalForConversation(conversationId: string): Goal | undefined {
        return this.goalStore.getAllActive().find(g => (g.sessionKey ?? '').split(':').pop() === conversationId);
    }

    getActiveGoals(): Array<{ id: string; sessionKey: string; status: string; createdAt: number; statusEvent?: import('../shared/SemanticStatus').SemanticStatusEvent }> {
        const mapGoalStatusToSemanticStatus = (status: import('./GoalTypes').GoalStatus): import('../shared/SemanticStatus').SemanticStatus => {
            switch (status) {
                case 'active': return 'active';
                case 'executing': return 'executing';
                case 'blocked': return 'blocked';
                case 'replanning': return 'replanning';
                case 'completed': return 'completed';
                case 'failed': return 'failed';
                case 'abandoned': return 'abandoned';
            }
            const _exhaustiveCheck: never = status;
            return _exhaustiveCheck;
        };

        // Com a ação aprovada rodando, o objetivo continua gravado como `blocked` até ela acabar. Ele não espera mais ninguém:
        // dizer "parado" escondia o trabalho e o botão "Parar" (teste real, 26/12/2026: ação de 11 min).
        return this.goalStore.getAllActive().map(g => {
            const status = g.status === 'blocked' && this.workflowEngine?.pedidoRodando(g.pendingTxnId) ? 'executing' : g.status;
            return {
                id: g.id,
                sessionKey: g.sessionKey,
                status,
                createdAt: g.createdAt,
                statusEvent: { status: mapGoalStatusToSemanticStatus(status as import('./GoalTypes').GoalStatus) }
            };
        });
    }

    /**
     * Cancela explicitamente o goal ativo da sessão (comandos /cancelar, /cancel, /stop, /pare
     * — ver agentControllerCommands.ts, canal-agnóstico: Telegram/Discord/WhatsApp/Signal/Web
     * chegam aqui pelo mesmo caminho). Marca o goal como 'abandoned' para que o checkpoint em
     * GoalExecutionLoop.ts (goal.status==='abandoned', reavaliado entre ciclos) encerre o loop
     * de verdade. Sem isso, `AgentLoop.cancel()` sozinho só aborta a chamada de LLM/tool em
     * curso — o GoalExecutionLoop pode simplesmente tratar isso como uma falha comum de step e
     * replanejar/continuar o MESMO goal, tornando "⏹ Operação cancelada." uma mensagem
     * enganosa (achado real, 26/07/2026: usuário sem nenhuma forma de parar um goal de vários
     * minutos no Dashboard web).
     *
     * Retorna o goal cancelado, ou null se não havia nenhum goal ativo (não-terminal) na sessão
     * — permite ao chamador diferenciar "cancelei algo" de "não havia nada rodando".
     */
    cancelActiveGoal(channel: string, userId: string): Goal | null {
        const sessionKey = composeSessionKey({ channel, userId });
        const goal = this.goalStore.getActiveBySession(sessionKey);
        if (!goal || ['completed', 'failed', 'abandoned'].includes(goal.status)) return null;
        this.goalStore.markAbandonReason(goal.id, MOTIVO_CANCELADO_PELO_USUARIO);
        this.goalStore.setStatus(goal.id, 'abandoned');
        log.info(`[GoalOrchestrator] goal=${goal.id} cancelado explicitamente pelo usuário (trigger=user_cancel)`);
        return goal;
    }

    /**
     * Desvia uma mensagem comum (não-comando) para o goal ativo da sessão, em vez de criar um
     * goal novo na fila — ver MessageBus.ts. Achado real (26/07/2026): hoje, se o usuário manda
     * um complemento/detalhe adicional ENQUANTO o goal anterior ainda está rodando, a fila
     * serial só processa a segunda mensagem depois que a primeira termina POR COMPLETO, como um
     * goal totalmente novo — o complemento nunca chega a influenciar o raciocínio do goal em
     * andamento. Isso captura o texto e devolve o goal capturado (para o chamador responder na
     * hora, sem esperar a fila); GoalExecutionLoop.ts consome esses complementos a cada ciclo
     * (ver runLoopInternal()) e dispara um replan levando a informação nova em conta.
     *
     * Não se aplica quando o goal está 'blocked' aguardando aprovação de uma ação perigosa —
     * esse caso já tem seu próprio caminho de resposta curta sim/não (ver linha ~170 acima) e
     * misturar os dois desviaria uma aprovação/rejeição para o caminho errado.
     *
     * Retorna o goal capturado, ou null se não havia goal ativo capturável (o chamador segue o
     * fluxo normal: cria um goal novo via fila, como sempre foi).
     */
    trySupplementActiveGoal(channel: string, userId: string, message: string): Goal | null {
        const sessionKey = composeSessionKey({ channel, userId });
        const goal = this.goalStore.getActiveBySession(sessionKey);
        if (!goal || ['completed', 'failed', 'abandoned'].includes(goal.status)) return null;
        if (goal.status === 'blocked' && goal.pendingTxnId) return null;
        // ADR-057: parado com pergunta pendente, ninguém consumiria o complemento — a resposta segue como turno, que retoma o goal.
        if (goal.status === 'blocked' && goal.perguntaPendente) return null;
        if (pareceNovaSolicitacao(message)) {
            log.info(`[GoalOrchestrator] goal=${goal.id} — mensagem parece nova solicitação durante execução; enviando para a fila`);
            return null;
        }
        this.goalStore.addSupplement(goal.id, message);
        log.info(`[GoalOrchestrator] goal=${goal.id} recebeu complemento do usuário durante execução`);
        return goal;
    }

    /**
     * Segundo desvio do MessageBus, para quando trySupplementActiveGoal() não achou goal: se a sessão tem um turno em
     * andamento (ainda sem goal — extração, roteador, suficiência), guarda o texto para o goal que esse turno criar. Retorna
     * true se guardou. Sem turno em andamento (ou turno já cancelado) retorna false e o MessageBus segue o fluxo normal.
     */
    guardarComplementoDoTurnoEmAndamento(channel: string, userId: string, message: string): boolean {
        const sessionKey = composeSessionKey({ channel, userId });
        const turno = this.turnosAtivos.get(sessionKey);
        if (!turno || turno.signal.aborted) return false;
        if (pareceNovaSolicitacao(message)) {
            log.info(`[GoalOrchestrator] sessão ${sessionKey} — mensagem parece nova solicitação durante turno ativo; enviando para a fila`);
            return false;
        }
        const lista = this.complementosAntesDoGoal.get(sessionKey) ?? [];
        lista.push(message);
        this.complementosAntesDoGoal.set(sessionKey, lista);
        log.info(`[GoalOrchestrator] sessão ${sessionKey} recebeu complemento antes de o goal existir (${lista.length} guardado(s))`);
        return true;
    }

    /**
     * Chamado logo após criar o goal do turno: os complementos que chegaram antes de o goal existir passam a ser dele — o
     * GoalExecutionLoop os consome no próximo checkpoint de ciclo, como qualquer complemento (ver complementosAntesDoGoal).
     */
    private herdarComplementosAntesDoGoal(sessionKey: string, goalId: string): void {
        const antesDoGoal = this.complementosAntesDoGoal.get(sessionKey);
        if (!antesDoGoal) return;
        this.complementosAntesDoGoal.delete(sessionKey);
        for (const texto of antesDoGoal) this.goalStore.addSupplement(goalId, texto);
        log.info(`[GoalOrchestrator] goal=${goalId} herdou ${antesDoGoal.length} complemento(s) chegados antes de o goal existir`);
    }

    /**
     * Devolve (e remove) os complementos que o turno guardou mas não chegou a entregar a um goal — o turno virou conversa,
     * pedido de esclarecimento ou falhou antes do goal. O MessageBus chama depois que o turno termina e os reprocessa como
     * mensagem nova. Enquanto o turno ainda roda, devolve vazio (eles ainda podem ir para o goal).
     */
    consumirComplementosSemGoal(channel: string, userId: string): string[] {
        const sessionKey = composeSessionKey({ channel, userId });
        if (this.turnosAtivos.has(sessionKey)) return [];
        const lista = this.complementosAntesDoGoal.get(sessionKey) ?? [];
        this.complementosAntesDoGoal.delete(sessionKey);
        return lista;
    }

    getGoalStore(): GoalStore { return this.goalStore; }
}

/** O que o classificador lê do objetivo parado. Só fatos gravados, inteiros. */
function fatosDoObjetivoParado(goal: Goal): ObjetivoParado {
    const { desde, venceuEm } = goal.parada!;
    const etapas = (prontas: boolean): string => goal.currentPlan.filter(s => (s.status === 'completed') === prontas).map(s => `  - ${s.description}`).join('\n') || '  (nada)';
    const proxima = goal.currentPlan.find(s => s.status === 'pending');
    const fatos = [
        `Pedido original do usuário: "${goal.userIntent}"`,
        ...(goal.objective !== goal.userIntent ? [`Entendido como: "${goal.objective}"`] : []),
        `Já ficou pronto:\n${etapas(true)}`,
        `Faltava:\n${etapas(false)}`,
        goal.perguntaPendente ? `Parou à espera da resposta a esta pergunta: "${goal.perguntaPendente}"` : `Parou à espera da aprovação do usuário para: "${proxima?.description ?? ''}"`,
        `Parado desde ${horaLocalComFuso(new Date(desde))}; a espera acabou em ${horaLocalComFuso(new Date(venceuEm))}; agora é ${horaLocalComFuso(new Date())}.`,
    ].join('\n');
    return { fatos, esperava: goal.perguntaPendente ? 'resposta' : 'aprovacao' };
}

/**
 * Aprova ou recusa um pedido, pelo botão ou por um "sim" escrito. O resultado da ação aprovada é do objetivo que a pediu
 * (ADR-061), e o início dela fica gravado nele antes de rodar (ADR-057, emenda): o motor só procura a ferramenta depois de tomar
 * o pedido, então um pedido já fechado não registra nada.
 */
export function resolverPedido(motor: WorkflowEngine, objetivos: GoalStore, txnId: string, decisao: AuthDecision): Promise<WorkflowStepResult | null> {
    const dono = objetivos.getByTxnId(txnId)?.id;
    if (!dono) return motor.resume(txnId, decisao, nome => ToolRegistry.get(nome));
    const args = motor.getTransaction(txnId)?.params ?? {};
    return executarNoPasso({ goalId: dono }, () => motor.resume(txnId, decisao, nome => {
        const ferramenta = ToolRegistry.get(nome);
        if (ferramenta) objetivos.registrarInicioDaAcao(txnId, nome, args);
        return ferramenta;
    }));
}

/**
 * Distingue uma nova solicitação independente de um complemento/dado para o objetivo em andamento.
 * Quando retorna `true`, a mensagem deve ir para a fila normal em vez de ser anexada como complemento.
 */
export function pareceNovaSolicitacao(message: string): boolean {
    const t = (message ?? '').trim();
    if (!t || t.length < 10) return false;
    if (/^(?:e\s+|tamb[eé]m\b|al[eé]m\s+disso\b|mas\s+|na\s+verdade\b|obs\b|ah[,!\s]|s[oó]\s+|esqueci\b|usa\s+|use\s+|tenta\s+|tente\s+|pronto\b|ok\b|sim\b|n[aã]o\b|certo\b)/i.test(t)) {
        return false;
    }
    if (/^(?:pode\s+)?(?:mandar|enviar|salvar|gerar)\s+(?:em|como|no)\s+(?:pdf|[aá]udio|audio|markdown|md|texto|voz)\b/i.test(t)) {
        return false;
    }
    return /^(?:(?:voc[eê]\s+)?consegue\s+|poderia\s+|pode\s+(?:fazer|criar|baixar|ver|verificar|checar|buscar|gerar|montar|abrir)\b|faz\s+ess[ae]\b|fa[cç]a\s+ess[ae]\b|cria\s+|crie\s+|qual\s+|quais\s+|como\s+fa[cç]o\b|o\s+que\s+(?:estava|voc[eê])\b|me\s+(?:ajuda|diz|explica|mostra)\b|preciso\s+que\s+)/i.test(t);
}
