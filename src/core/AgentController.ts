/**
 * AgentController — Facade principal do NewClaw
 *
 * Orquestra: ChannelAdapter → MessageBus → AgentLoop → ChannelAdapter
 * Arquitetura multi-canal: Telegram ✅, Discord 🟡, Web
 */

import * as path from 'path';
import Database from 'better-sqlite3';
import { ProviderFactory } from './ProviderFactory';
import { ModelRegistryService } from './ModelRegistryService';
import { perfilDoJuizDoProcesso } from '../validation/perfilDoJuiz';
import { medidorDoProcesso } from './medidorDeTrabalho';
import { AgentLoop } from '../loop/AgentLoop';
import type { ChannelContext } from '../loop/agentLoopTypes';
import { MemoryManager } from '../memory/MemoryManager';
import type { MemoryFacade } from '../memory/MemoryFacade';
import { SkillLoader } from '../skills/SkillLoader';
import { SkillLearner } from '../loop/SkillLearner';
import { SyncAgent } from './syncAgent';
import { caminhosDaInstalacao } from './backupDoConhecimento';
import { ExecCommandTool } from '../tools/exec_command';
import { WebSearchTool } from '../tools/web_search';
import { WebNavigateTool } from '../tools/web_navigate';
import { BrowserTool } from '../tools/browser';
import { WriteTool } from '../tools/write_tool';
import { EditTool } from '../tools/edit_tool';
import { ReadTool } from '../tools/read_tool';
import { MemorySearchTool } from '../tools/memory_search';
import { MemoryWriteTool } from '../tools/memory_write';
import { ReadDocumentTool } from '../tools/read_document';
import { ListWorkspaceTool } from '../tools/list_workspace';
import { RefreshWorkspaceTool } from '../tools/refresh_workspace';
import { AnalyzeWorkspaceGroupsTool } from '../tools/analyze_workspace_groups';
import { OrganizeWorkspaceTool } from '../tools/organize_workspace';
import { SendAudioTool } from '../tools/send_audio';
import { SendDocumentTool } from '../tools/send_document';
import { MemoryAdminTool } from '../tools/memory_admin';
import { CryptoAnalysisTool } from '../tools/crypto_analysis';
import { ApiRequestTool } from '../tools/api_request';
import { SshExecTool } from '../tools/ssh_exec';
import { WeatherTool } from '../tools/weather';
import { ToolRegistry, comSegredos, validateToolArgs } from './ToolRegistry';
import { SessionManager } from '../session/SessionManager';
import { composeSessionKey, parseSessionKey, fromFileSafeId, toFileSafeId } from '../session/SessionKeyFactory';
import { SessionContext } from '../session/SessionContext';
import { ClassificationMemory } from '../memory/ClassificationMemory';
import { DecisionMemory } from '../memory/DecisionMemory';
import { SchedulerService, textoDoLembreteNoHorario, pedidoDaTarefaAgendada, rodarDisparo, entregarAvisoDoDisparo } from '../services/SchedulerService';
import { ResponsabilidadesStore } from '../services/ResponsabilidadesStore';
import { VigiaDasFontes } from '../services/VigiaDasFontes';
import { EntregaDosAvisos } from '../services/EntregaDosAvisos';
import { EntregaDosAgendados } from '../services/EntregaDosAgendados';
import { ScheduleTool } from '../tools/schedule_tool';
import { SessionLearner } from '../session/SessionLearner';
import { MemoryGovernor } from '../memory/MemoryGovernor';
import { createLogger } from '../shared/AppLogger';
import { MessageBus, MENSAGEM_JA_GRAVADA } from '../channels/MessageBus';
import type { ChannelAdapter, ChannelType } from '../channels/ChannelAdapter';
import type { WorkflowCallbackFn } from '../loop/WorkflowTypes';
import { falhaDaAcaoAprovada, MENSAGEM_PEDIDO_FECHADO } from '../loop/WorkflowTypes';
import { WebChannelAdapter } from '../channels/WebChannelAdapter';
import { TelegramAdapter } from '../channels/TelegramAdapter';
import { DiscordAdapter } from '../channels/DiscordAdapter';
import { WhatsAppAdapter } from '../channels/WhatsAppAdapter';
import { SignalAdapter } from '../channels/SignalAdapter';
import { AuditorService } from '../services/auditor/AuditorService';
import { eventBus, EventTypes, type AppEvent } from './EventBus';
import { circuitRegistry } from './CircuitBreaker';
import { promptRegistry } from './PromptRegistry';
import { ConfidenceClassifier } from './ConfidenceClassifier';
import { SessionAutoCleaner } from '../session/SessionAutoCleaner';
import { MemoryCurator } from '../memory/MemoryCurator';
import { ResultadosDeFerramenta, registrarDiaDeUso, usarResultadosDeFerramenta } from '../memory/ResultadosDeFerramenta';
import { executarNaConversa, executarNoPasso } from '../shared/turnCancellation';
import { LifecycleManager } from './LifecycleManager';
import { getEventLoopMonitor } from '../shared/EventLoopMonitor';
import type { NewClawConfig } from './agentControllerTypes';
import { openDatabase, buildLanguageDirective, buildSystemPrompt } from './agentControllerSetup';
import { OwnerProfileService } from '../services/OwnerProfileService';
import { AvisosDoDono, PAINEL } from '../services/AvisosDoDono';
import { ReinicioDoProcesso } from './ReinicioDoProcesso';
import * as fs from 'fs';
import { OnboardingService } from '../services/OnboardingService';
import { bootstrapDomains, createDomainClassifierLLM } from '../memory/DomainRegistry';
import { WorkflowEngine } from '../loop/WorkflowEngine';
import { GoalOrchestrator } from '../loop/GoalOrchestrator';
import { GoalStore } from '../loop/GoalStore';
import { getBackgroundQueue } from '../loop/BackgroundCognitionQueue';
import { registerCommands } from './agentControllerCommands';
import { horaLocalComFuso } from '../shared/horaLocal';
import {
    transcribeAttachment,
    handleMediaFileAttachment,
    handleDocumentAttachment,
    handlePhotoAttachment,
    refreshWorkspaceIndex,
} from './agentMediaHandlers';

export type { NewClawConfig };

const log = createLogger('AgentController');

export class AgentController {
    private config: NewClawConfig;
    private agentLoop: AgentLoop;
    private workflowEngine!: WorkflowEngine;
    private goalOrchestrator!: GoalOrchestrator;
    private goalStore!: GoalStore;
    private providerFactory: ProviderFactory;
    private modelRegistryService: ModelRegistryService;
    private memory: MemoryManager;
    private memoryFacade: MemoryFacade;
    private lifecycle = new LifecycleManager();
    private skillLoader: SkillLoader;
    private skillLearner: SkillLearner;
    /** ADR-034: desligado por padrão (SYNC_LIGADO); criado sempre, para o painel ler o estado e sincronizar agora. */
    private syncAgent!: SyncAgent;
    private sessionManager: SessionManager;
    private sessionLearner: SessionLearner;
    private memoryGovernor: MemoryGovernor;
    private scheduler: SchedulerService;
    /** ADR-056: responsabilidades delegadas (RD-1: só dados e estados; o disparo vem na RD-2). */
    private responsabilidades!: ResponsabilidadesStore;
    /** ADR-056, RD-2: nível 0 — relógio por fonte no agendador, consulta sem modelo, ocorrências no banco. */
    private vigia!: VigiaDasFontes;
    /** ADR-056, RD-4: a fila de entrega dos avisos das responsabilidades. */
    private entregas!: EntregaDosAvisos;
    private agendados!: EntregaDosAgendados;
    private messageBus: MessageBus;
    private _eventBus = eventBus;
    private circuitBreakers = circuitRegistry;
    private auditor!: AuditorService;
    private db!: Database.Database;
    private sessionAutoCleaner: SessionAutoCleaner;
    private memoryCurator: MemoryCurator;
    private confidenceClassifier: ConfidenceClassifier;
    private ownerProfileService: OwnerProfileService;
    private avisosDoDono!: AvisosDoDono;
    /** ADR-050: turnos em andamento e ciclos do processo, para avisar no desligamento e na volta. */
    private reinicio!: ReinicioDoProcesso;
    private telegramAdapter: TelegramAdapter | null = null;
    private webAdapter: WebChannelAdapter;
    private discordAdapter: DiscordAdapter | null = null;
    private whatsAppAdapter: WhatsAppAdapter | null = null;
    private signalAdapter: SignalAdapter | null = null;
    private eventBusUnsubscribe: (() => void) | null = null;

    public getMemory(): MemoryManager { return this.memory; }
    public getSkillLearner(): SkillLearner { return this.skillLearner; }
    public getProviderFactory(): ProviderFactory { return this.providerFactory; }
    public getModelRegistryService(): ModelRegistryService { return this.modelRegistryService; }
    public getMemoryGovernor(): MemoryGovernor { return this.memoryGovernor; }
    public getSessionLearner(): SessionLearner { return this.sessionLearner; }
    public getMessageBus(): MessageBus { return this.messageBus; }
    public getSyncAgent(): SyncAgent { return this.syncAgent; }
    public getSessionManager(): SessionManager { return this.sessionManager; }
    public getWebAdapter(): WebChannelAdapter { return this.webAdapter; }
    public getWorkflowEngine(): WorkflowEngine { return this.workflowEngine; }
    public getEventBus() { return this._eventBus; }
    public getCircuitBreakers() { return this.circuitBreakers; }
    public getTelegramAdapter(): TelegramAdapter | null { return this.telegramAdapter; }
    public getDiscordAdapter(): DiscordAdapter | null { return this.discordAdapter; }
    public getWhatsAppAdapter(): WhatsAppAdapter | null { return this.whatsAppAdapter; }
    public getSignalAdapter(): SignalAdapter | null { return this.signalAdapter; }
    public getConfidenceClassifier(): ConfidenceClassifier { return this.confidenceClassifier; }
    public getSessionAutoCleaner(): SessionAutoCleaner { return this.sessionAutoCleaner; }
    public getMemoryCurator(): MemoryCurator { return this.memoryCurator; }
    public getOwnerProfileService(): OwnerProfileService { return this.ownerProfileService; }
    public getResponsabilidades(): ResponsabilidadesStore { return this.responsabilidades; }
    public getEntregaDosAvisos(): EntregaDosAvisos { return this.entregas; }
    public getAvisosDoDono(): AvisosDoDono { return this.avisosDoDono; }
    public getCircuitBreakerStates() { return circuitRegistry.getAllMetrics(); }
    public getPromptRegistry() { return promptRegistry; }

    constructor(config: NewClawConfig) {
        this.config = config;

        const dbPath = './data/newclaw.db';
        this.db = openDatabase(dbPath);
        // ADR-061: antes de qualquer ferramenta rodar.
        usarResultadosDeFerramenta(new ResultadosDeFerramenta(this.db));

        // WorkflowEngine com SQLite — sobrevive a restart, sem transações zumbi
        this.workflowEngine = new WorkflowEngine(this.db);

        // GoalStore: tabela goals no mesmo SQLite
        this.goalStore = new GoalStore(this.db);
        // Antes da varredura abaixo: os objetivos que ela encerra levam o pedido de aprovação junto. O GoalOrchestrator, criado
        // depois, troca esta ligação por uma que também limpa a pendência do AgentLoop (que na partida está vazia).
        this.goalStore.aoEncerrarComPedido(txnId => this.workflowEngine.descartar(txnId));
        // ITEM6: detecta goals em estado não-terminal deixados por shutdown anterior.
        //
        // Issue 045 (23/09/2026, achado ao vivo testando o dashboard real): esta detecção
        // existia desde sempre, mas `recovered=false` no log era literal — nenhuma ação de fato
        // acontecia. Um goal interrompido por restart (deploy, crash, `pm2 restart`) ficava
        // `status='executing'` (ou blocked/replanning) indefinidamente, até seu TTL de 30min
        // expirar via `GoalStore.expireStale()` — que só roda quando uma NOVA mensagem chega
        // (`GoalOrchestrator.ts`). `GET /api/chat/active` continuava reportando esse goal como
        // ativo o tempo todo, e o frontend (`startTurnPolling`) ficava preso mostrando "Trabalhando
        // no seu pedido..." pro usuário, sem nenhuma saída, por até ~30 minutos — reproduzido ao
        // vivo, elapsedMs>1.000.000 (>16min) sem nenhum sinal de progresso possível, já que o
        // processo que executava aquele goal nem existe mais.
        //
        // Diferente do TTL geral (que tolera um goal genuinamente lento), aqui não há ambiguidade
        // nenhuma pra esperar: o processo que poderia estar executando este goal acabou de
        // reiniciar — é IMPOSSÍVEL que ele ainda esteja em andamento. `abandoned` é o único estado
        // terminal alcançável a partir de TODOS os 4 status não-terminais (`active`, `executing`,
        // `blocked`, `replanning` — ver `ALLOWED_TRANSITIONS`), e `setStatus()` já limpa
        // `pending_txn_id`/`requires_auth` ao entrar em qualquer terminal — nenhum código novo além
        // de chamar o que já existe.
        const orphanedGoals = this.goalStore.getAllActive();
        for (const g of orphanedGoals) {
            this.goalStore.markAbandonReason(g.id, 'Goal interrompido: processo reiniciado (deploy ou queda) antes da conclusão.');
            this.goalStore.setStatus(g.id, 'abandoned');
        }
        log.info(
            `[GOAL-RECOVERY] count=${orphanedGoals.length}` +
            ` goal_ids="${orphanedGoals.map(g => g.id).join(',') || '(none)'}"` +
            ` statuses="${orphanedGoals.map(g => g.status).join(',') || '(none)'}"` +
            ` recovered=${orphanedGoals.length > 0}`
        );

        this.memory = new MemoryManager(this.db, config.ollamaUrl);
        this.memoryFacade = this.memory.getFacade();
        bootstrapDomains(this.memory);

        // Build workspace index at startup so the model always has an up-to-date tree
        refreshWorkspaceIndex(this.memory);

        this.ownerProfileService = new OwnerProfileService(this.db);
        if (config.ownerName) {
            this.ownerProfileService.initFromEnv(
                config.ownerName,
                config.ownerUserId || '',
                config.ownerLocked ?? false
            );
        }
        this.providerFactory = new ProviderFactory({
            geminiKey: config.geminiApiKey,
            deepseekKey: config.deepseekApiKey,
            groqKey: config.groqApiKey,
            openrouterKey: config.openrouterApiKey,
            anthropicKey: config.anthropicApiKey,
            ollamaUrl: config.ollamaUrl,
            ollamaModel: config.ollamaModel,
            ollamaApiKey: config.ollamaApiKey,
            defaultProvider: config.defaultProvider,
            customProviders: config.customProviders,
            modelosNativos: config.modelosNativos,
        });
        this.modelRegistryService = new ModelRegistryService(this.providerFactory, () => this.config.customProviders || []);

        // ADR-016 — o juiz descobre o que o provedor DECLARA de cada modelo (ex.: o Ollama devolve `capabilities`) e aprende
        // pelo uso como o modelo se comporta como juiz; o aprendizado fica em disco, entre reinícios.
        perfilDoJuizDoProcesso.persistirEm(path.join(process.cwd(), 'data', 'validation-judge-profile.json'));
        // ADR-024 (etapa 1, sombra): velocidades por modelo e tokens por tipo de chamada, medidos pelo uso, entre reinícios.
        const { leituraDescartada } = medidorDoProcesso.persistirEm(path.join(process.cwd(), 'data', 'medicao-de-tokens.json'));
        if (leituraDescartada > 0) log.info(`[TOKENS-SOMBRA] ${leituraDescartada} amostras de velocidade de LEITURA da regra antiga descartadas (misturavam leituras com e sem cache); a geração e os orçamentos ficam`);
        perfilDoJuizDoProcesso.definirResolvedorDeCapacidades(async (modelo) => {
            const catalogo = await this.modelRegistryService.getCatalog();
            const info = catalogo.find(m => m.id === modelo);
            return info ? { raciocinio: info.capabilities.includes('reasoning') } : undefined;
        });

        this.skillLoader = new SkillLoader(config.skillsDir);
        this.skillLearner = new SkillLearner(this.db, config.skillsDir);

        const languageDirective = buildLanguageDirective(config.language);
        const ownerName = this.ownerProfileService.getOwnerName() || config.ownerName || undefined;
        // Busca apelido preferido do usuário (definido no onboarding) para personalizar o agente
        // Query nickname com fallback — a coluna pode não existir se o DB foi
        // criado antes do OnboardingService rodar sua migration (ex.: primeiro boot
        // com dist desatualizado). O try/catch evita crash fatal no startup.
        let ownerNickname: string | undefined;
        try {
            ownerNickname = (this.db.prepare(
                'SELECT nickname FROM user_profile WHERE onboarding_completed = 1 LIMIT 1'
            ).get() as { nickname: string | null } | undefined)?.nickname || undefined;
        } catch {
            // coluna nickname ainda não existe — OnboardingService criará na sequência
        }
        const systemPrompt = config.systemPrompt || buildSystemPrompt(this.skillLoader, ownerName, ownerNickname);

        const classificationMemory = new ClassificationMemory(this.db);
        const decisionMemory = new DecisionMemory(this.db);

        this.agentLoop = new AgentLoop(
            this.providerFactory,
            this.memory,
            { languageDirective, systemPrompt, modelRouter: config.modelRouter },
            this.skillLearner,
            this.skillLoader,
            classificationMemory,
            decisionMemory
        );

        // Fase 2: injetar WorkflowEngine no loop (habilita callbacks estruturados)
        // Guard: detecta dist/ desatualizado (build parcial ou git pull sem rebuild).
        // Se setWorkflowEngine não existir, o AgentLoop.js no dist é de uma versão antiga.
        if (typeof (this.agentLoop as any).setWorkflowEngine !== 'function') {
            throw new Error(
                '\n[FATAL] dist/ desatualizado — AgentLoop.setWorkflowEngine não existe.\n' +
                'O dist/ foi compilado de uma versão mais antiga que o AgentController.\n' +
                'Solução: npm run build && pm2 restart newclaw\n'
            );
        }
        this.agentLoop.setWorkflowEngine(this.workflowEngine);


        this.sessionManager = new SessionManager(
            { transcriptDir: './data/sessions' },
            this.memory,
            this.providerFactory
        );

        const sessionContext = new SessionContext(this.sessionManager, this.memory);
        this.agentLoop.setSessionContext(sessionContext);

        // Classificação de domínio de memória via LLM (substitui o keyword-scoring de
        // DomainRegistry.classifyDomain() por julgamento semântico real — ver
        // project_session_bugs_jul2026_ai.md parte 6). Usa o mesmo modelo leve/rápido já
        // configurado para classificação (GoalExtractor/ModelProfileRegistry), evitando latência
        // extra desnecessária. Só é possível aqui porque ContextBuilder.buildContext() já é
        // async — outros pontos de classifyDomain() (ex: MemoryManager.addNode(), síncrono,
        // chamado 36x em 12 arquivos) continuam usando o regex diretamente (decisão consciente,
        // não um esquecimento).
        sessionContext.getContextBuilder().setDomainClassifierLLM(
            createDomainClassifierLLM(this.providerFactory, () => this.agentLoop.getClassifierModel())   // issue 071: lido a cada chamada
        );

        this.sessionLearner = new SessionLearner(this.sessionManager, this.memory);

        this.scheduler = new SchedulerService(dbPath, this.db);
        this.responsabilidades = new ResponsabilidadesStore(this.db, {
            auditar: (valor, origem, bloqueado) => this.ownerProfileService.auditarResponsabilidade(valor, origem, bloqueado),
            // Toda mudança de estado ou de especificação acerta o relógio das fontes afetadas.
            aoMudarFontes: (fonteIds) => { for (const id of fonteIds) this.vigia?.sincronizarFonte(id); },
        });
        this.vigia = new VigiaDasFontes({
            store: this.responsabilidades,
            agendador: this.scheduler,
            // Pelo registro, como os outros despachos: ferramenta desligada não roda; argumentos validados pelo esquema;
            // segredos resolvidos só na execução e mascarados na volta (ADR-019). Nunca pelo modelo.
            executarFerramenta: async (nome, argumentos) => {
                const tool = ToolRegistry.get(nome);
                if (!tool) return { success: false, output: '', error: `a ferramenta "${nome}" não está registrada` };
                if (!ToolRegistry.isEnabled(nome)) return { success: false, output: '', error: `a ferramenta "${nome}" está desligada` };
                const recusa = validateToolArgs(tool as unknown as { parameters?: unknown }, argumentos);
                if (recusa) return { success: false, output: '', error: recusa, argumentosRecusados: true };
                return comSegredos(tool).execute(argumentos);
            },
            precisaDeAprovacao: (nome, argumentos) => ToolRegistry.requiresAuthorization(nome, argumentos),
        });

        this.memoryGovernor = new MemoryGovernor(this.memory, {
            decayFactor: 0.98,
            minConfidence: 0.3,
            staleAfterDays: 7,
            usefulBoost: 0.05,
            notUsefulPenalty: 0.02,
            maxConfidence: 0.95,
            diminishingReturns: true,
            protectedNodes: ['core_user', 'user_identity'],
            archiveEnabled: true
        });

        this.messageBus = new MessageBus(this.agentLoop, this.sessionManager);
        this.reinicio = new ReinicioDoProcesso(this.db);
        this.messageBus.setRegistroDeTurnos(this.reinicio);

        // OnboardingService: apresentação única na primeira instalação (banco vazio)
        const onboardingService = new OnboardingService(
            this.db,
            this.memory,
            this.ownerProfileService
        );
        this.messageBus.setOnboardingService(onboardingService);

        // GoalOrchestrator: intercepta mensagens de goal antes do AgentLoop
        this.goalOrchestrator = new GoalOrchestrator(this.agentLoop, this.providerFactory, this.goalStore, this.memory);
        this.goalOrchestrator.setSessionManager(this.sessionManager);
        this.goalOrchestrator.setWorkflowEngine(this.workflowEngine);
        // O juiz de suficiência vê as skills instaladas (ex.: gmail-himalaya) — sem isso, adivinhava se o acesso existia.
        // loadAll() antes do resumo: o cache só era preenchido quando o AgentLoop rodava, e a validação de suficiência roda
        // ANTES dele — recebeu `skills: 0 chars` em 13 chamadas de 15 a 19/10/2026 (inclusive com a skill de e-mail
        // instalada). loadAll() respeita o próprio TTL de 10 s; não relê o disco a cada pedido.
        this.goalOrchestrator.setResumoDasSkills(() => { this.skillLoader.loadAll(); return this.skillLoader.getSkillSummaries(); });
        // ADR-017: skill aprendida com um goal concluído → aviso na mesma conversa (canal e chat saem da chave da sessão do goal).
        this.goalOrchestrator.setAprendizadoDeSkills({
            skillLearner: this.skillLearner,
            diretivaDeIdioma: buildLanguageDirective(config.language),
            avisar: async (sessionKey, texto) => {
                const { channel, userId } = parseSessionKey(sessionKey);
                if (!channel || !userId) return;
                await this.messageBus.sendToChat(channel as import('../channels/ChannelAdapter').ChannelType, userId, { text: texto, format: 'markdown' });
            },
        });
        // ADR-027: relato de progresso de um objetivo longo — mesmo caminho do aviso de skill, marcado como andamento (o canal
        // web o mostra durante o trabalho em vez de juntá-lo à resposta final).
        // ADR-057: 'entrega' (o lembrete da pergunta de um goal parado) vai como mensagem e entra no histórico da conversa.
        this.goalOrchestrator.setAvisoAoUsuario(async (sessionKey, texto, tipo = 'progresso') => {
            const { channel, userId } = parseSessionKey(sessionKey);
            if (!channel || !userId) return;
            const tipoDoCanal = channel as import('../channels/ChannelAdapter').ChannelType;
            if (tipo === 'progresso') {
                await this.messageBus.sendToChat(tipoDoCanal, userId, { text: texto, format: 'markdown', progresso: true });
                return;
            }
            await this.messageBus.sendToChat(tipoDoCanal, userId, { text: texto, format: 'markdown' });
            await this.sessionManager.recordAssistantMessage({ channel: tipoDoCanal, userId }, texto, { model: 'newclaw' }).catch(err =>
                log.warn(`[FALTA-DO-USUARIO] falha ao gravar o lembrete no histórico: ${String(err)}`));
        });
        this.messageBus.setGoalOrchestrator(this.goalOrchestrator);
        this.agentLoop.setGoalOrchestrator(this.goalOrchestrator);
        // ADR-027: relato de progresso do turno de conversa longo — o canal/conversa vêm do contexto do turno.
        this.agentLoop.setAvisoAoUsuario(async (canal, chatId, texto, tipo = 'progresso', userId?: string) => {
            const tipoDoCanal = canal as import('../channels/ChannelAdapter').ChannelType;
            if (tipo === 'progresso') {
                await this.messageBus.sendToChat(tipoDoCanal, chatId, { text: texto, format: 'markdown', progresso: true });
                return;
            }
            // ADR-042: a 2ª mensagem do juiz é uma entrega — vai para a fila de entregas do canal (outbox no web) e para o
            // histórico da conversa, para o modelo saber da correção no turno seguinte.
            await this.messageBus.sendToChat(tipoDoCanal, chatId, { text: texto, format: 'markdown' });
            // Chave do histórico pelo usuário do turno (num grupo, chatId é o grupo); chatId só quando o contexto não trouxe.
            await this.sessionManager.recordAssistantMessage({ channel: tipoDoCanal, userId: userId || chatId }, texto, { model: 'newclaw' }).catch(err =>
                log.warn(`[A3] falha ao gravar a correção posterior no histórico: ${String(err)}`));
        });

        this.auditor = new AuditorService({
            ollamaUrl: config.ollamaUrl || 'http://localhost:11434',
            model: config.ollamaModel || '',   // issue 068: sem modelo embutido
            dbPath: './data/newclaw.db',
            srcPath: './src',
            logsPath: './logs',
            ownerChatId: config.telegramAllowedUserIds[0] || '',
            maxFindingsPerCategory: 20,
        }, this.db);

        registerCommands(this.messageBus, this.memory, this.memoryFacade, this.sessionManager, this.auditor, this.config, this.agentLoop, this.goalOrchestrator, this.skillLearner);

        // ADR-034: skill que chegou ATIVA de outra instalação ganha o aviso com o desfazer — no Telegram do dono, quando ele está
        // configurado (o mesmo de quem recebe o auditor), e sempre no relatório da tela "Sincronização de Conhecimento".
        this.syncAgent = new SyncAgent(undefined, caminhosDaInstalacao(), this.db, (origem, skills) => {
            const dono = this.config.telegramAllowedUserIds[0];
            const texto = `🔄 Chegou da instalação "${origem}": ${skills.join(', ')}.\nPara desfazer: ${skills.map(s => `/skill_desativar ${s}`).join(' · ')}`;
            log.info(`[SYNC] skills ativadas vindas de ${origem}: ${skills.join(', ')}`);
            if (dono) void this.messageBus.sendToChat('telegram', dono, { text: texto, format: 'markdown' }).catch(e => log.warn(`[SYNC] aviso no Telegram falhou: ${(e as Error).message}`));
        });

        eventBus.on('circuit:open', (data) => {
            log.warn(`[CircuitBreaker] ${data.name} OPEN — ${data.failures}/${data.threshold} failures`);
        });
        eventBus.on('circuit:closed', (data) => {
            log.info(`[CircuitBreaker] ${data.name} CLOSED — ${data.successes} consecutive successes`);
        });

        this.confidenceClassifier = new ConfidenceClassifier();

        promptRegistry.load();
        log.info(`   PromptRegistry: ${JSON.stringify(promptRegistry.getStats())}`);

        this.sessionAutoCleaner = new SessionAutoCleaner(this.sessionManager, {
            transcriptDir: './data/sessions',
        });

        // Sprint 0.6, Front D: reaproveita a ReflectionMemory já construída dentro do
        // AgentLoop para que enforceStorageQuotas() também agende reflectionMemory.prune()
        // (antes: reflection_annotations crescia sem limite, prune() nunca era chamado).
        this.memoryCurator = new MemoryCurator(this.memory, undefined, this.agentLoop.getReflectionMemory());

        if (config.telegramBotToken) {
            this.telegramAdapter = new TelegramAdapter({
                enabled: true,
                botToken: config.telegramBotToken,
                allowedUserIds: config.telegramAllowedUserIds,
                tmpDir: config.tmpDir,
            });
            this.telegramAdapter.setBus(this.messageBus);
            this.messageBus.registerAdapter(this.telegramAdapter);

            // Fase 2: injetar workflowCallback nos adapters de canal.
            // Callbacks "auth:approve|reject:<txnId>" chegam aqui diretamente,
            // sem passar pelo MessageBus nem pelo pipeline LLM — é uma ação de UI
            // (clique de botão), não uma mensagem de chat a ser interpretada pelo LLM.
            this.telegramAdapter.workflowCallback = this.createWorkflowCallback(this.telegramAdapter, 'telegram');
            log.info('Telegram adapter registered');
        }

        // Dashboard web (localhost:3090) é apenas mais um canal — mesmo pipeline
        // (NormalizedMessage → ChannelAttachment[] → agentMediaHandlers) do Telegram/Discord/etc.
        this.webAdapter = new WebChannelAdapter();
        this.messageBus.registerAdapter(this.webAdapter);
        // O Dashboard é canal como os outros também para aprovar ação perigosa: mesma closure,
        // mesma fábrica. Antes, só os 4 canais de mensageria recebiam workflowCallback — um goal
        // disparado pelo painel que atingisse `needs_auth` ficava `blocked` esperando uma
        // aprovação que o canal não tinha como entregar, até expirar (gap registrado em
        // docs/ARCHITECTURE.md). Quem dispara a decisão aqui é POST /api/chat/auth-decision.
        this.webAdapter.workflowCallback = this.createWorkflowCallback(this.webAdapter, 'web');

        const { tmpDir } = config;
        this.messageBus.registerMediaHandler('voice', async (msg, attachment) =>
            transcribeAttachment(msg, attachment, this.messageBus, tmpDir));
        this.messageBus.registerMediaHandler('audio', async (msg, attachment) =>
            handleMediaFileAttachment(msg, attachment, this.messageBus, tmpDir, this.memory));
        this.messageBus.registerMediaHandler('video', async (msg, attachment) =>
            handleMediaFileAttachment(msg, attachment, this.messageBus, tmpDir, this.memory));
        this.messageBus.registerMediaHandler('document', async (msg, attachment) => {
            const profile = this.agentLoop.getProfileRegistry().getProfileByCategory('vision');
            return handleDocumentAttachment(msg, attachment, this.messageBus, this.memory, profile ?? null, this.providerFactory);
        });
        this.messageBus.registerMediaHandler('photo', async (msg, attachment) => {
            const profile = this.agentLoop.getProfileRegistry().getProfileByCategory('vision');
            return handlePhotoAttachment(msg, attachment, this.messageBus, profile ?? null, this.providerFactory);
        });

        if (config.discordBotToken) {
            this.discordAdapter = new DiscordAdapter({
                enabled: true,
                botToken: config.discordBotToken,
                allowedGuildIds: config.discordAllowedGuildIds,
                allowedUserIds: config.discordAllowedUserIds,
            });
            this.discordAdapter.setBus(this.messageBus);
            this.messageBus.registerAdapter(this.discordAdapter);
            this.discordAdapter.workflowCallback = this.createWorkflowCallback(this.discordAdapter, 'discord');
            log.info('Discord adapter registered');
        }

        if (config.whatsappPhoneNumber) {
            this.whatsAppAdapter = new WhatsAppAdapter({
                enabled: true,
                phoneNumber: config.whatsappPhoneNumber,
                allowedJids: config.whatsappAllowedJids,
                authDir: config.whatsappAuthDir || './data/whatsapp-auth',
            });
            this.whatsAppAdapter.setBus(this.messageBus);
            this.messageBus.registerAdapter(this.whatsAppAdapter);
            this.whatsAppAdapter.workflowCallback = this.createWorkflowCallback(this.whatsAppAdapter, 'whatsapp');
            log.info('WhatsApp adapter registered');
        }

        if (config.signalPhoneNumber) {
            this.signalAdapter = new SignalAdapter({
                enabled: true,
                phoneNumber: config.signalPhoneNumber,
                allowedNumbers: config.signalAllowedNumbers,
                signalCliPath: config.signalCliPath || 'signal-cli',
                signalCliConfigDir: config.signalCliConfigDir || undefined,
            });
            this.signalAdapter.setBus(this.messageBus);
            this.messageBus.registerAdapter(this.signalAdapter);
            // Signal não renderiza markdown — respostas em texto puro.
            this.signalAdapter.workflowCallback = this.createWorkflowCallback(this.signalAdapter, 'signal', 'plain');
            log.info('Signal adapter registered');
        }

        // ADR-049 (08/12/2026): onde chegam os avisos agendados do dono. Opções e destinos medidos aqui, a cada chamada: os
        // adaptadores registrados com `sendToChat` (o web não avisa sozinho) e as conversas gravadas em data/sessions.
        const pastaDasSessoes = './data/sessions';
        this.avisosDoDono = new AvisosDoDono({
            db: this.db,
            perfil: this.ownerProfileService,
            canaisComPush: () => this.messageBus.listAdapters()
                .filter(a => a.channel !== 'web' && typeof this.messageBus.getAdapter(a.channel)?.sendToChat === 'function')
                .map(a => ({ canal: a.channel, nome: a.name })),
            // A sessão guarda o id de quem escreveu (`msg.userId`), e o envio precisa do id da conversa. Só no Telegram eles
            // coincidem: a conversa privada com o bot tem o mesmo id do usuário. No Discord a conversa é o canal
            // (`message.channelId`), que a sessão não guarda; lá a escolha é feita pela própria conversa (T3).
            conversasDoCanal: (canal) => {
                if (canal !== 'telegram') return [];
                try {
                    return fs.readdirSync(pastaDasSessoes)
                        .filter(f => f.endsWith('.jsonl'))
                        .map(f => parseSessionKey(fromFileSafeId(f.slice(0, -'.jsonl'.length))))
                        .filter(k => k.channel === canal && !!k.userId)
                        .map(k => k.userId);
                } catch (e) {
                    log.warn(`[AVISOS] conversas do canal ${canal} não lidas em ${pastaDasSessoes}: ${(e as Error).message}`);
                    return [];
                }
            },
            usuariosPermitidos: (canal) => canal === 'telegram' ? this.config.telegramAllowedUserIds
                : canal === 'discord' ? (this.config.discordAllowedUserIds ?? []) : [],
            donoConfigurado: () => this.config.ownerUserId || '',
            // ADR-050: a hora da última gravação da conversa (o arquivo da transcrição), medida a cada chamada.
            ultimaAtividade: (canal, conversa) => {
                try {
                    return fs.statSync(path.join(pastaDasSessoes, `${toFileSafeId(composeSessionKey({ channel: canal as ChannelType, userId: conversa }))}.jsonl`)).mtimeMs;
                } catch {
                    return undefined;
                }
            },
        });

        // ADR-056, RD-4: a entrega dos avisos lê as ocorrências do banco (a geração não sabe dela). Destino pelo ADR-049, lido
        // na hora; envio com confirmação do canal; texto = cabeçalho de fatos + turno de nível 2 sem ferramenta (D10, seção 10).
        this.agendados = new EntregaDosAgendados({
            db: this.db,
            canalEnvia: (canal) => typeof this.messageBus.getAdapter(canal as ChannelType)?.sendToChat === 'function',
            enviar: (a) => this.messageBus.sendToChat(a.canal as ChannelType, a.conversa, { text: a.texto, format: 'markdown', options: a.opcoes, confirmarEntrega: true }),
            registrar: (a) => this.registrarAvisoAgendado(a.canal, a.conversa, a.texto),
            gravarNoPainel: (texto, tarefa) => this.avisosDoDono.gravarAvisoDoPainel(texto, tarefa),
        });
        this.entregas = new EntregaDosAvisos({
            db: this.db,
            store: this.responsabilidades,
            destino: (resp) => {
                const e = resp.especificacao?.entrega;
                return this.avisosDoDono.destinoDoDisparo(e?.canal
                    ? { channel: e.canal, chat_id: e.conversa ?? '', segue_aviso_do_dono: 0 }
                    : { channel: resp.canalOrigem, chat_id: resp.conversaOrigem, segue_aviso_do_dono: 1 });
            },
            enviar: (canal, conversa, texto) => this.messageBus.sendToChat(canal as ChannelType, conversa, { text: texto, format: 'markdown', confirmarEntrega: true }),
            gravarNoPainel: (texto) => this.avisosDoDono.gravarAvisoDoPainel(texto),
            // O aviso entra no histórico da conversa onde chegou (no painel, na conversa de origem), como o lembrete do agendador.
            registrarNoHistorico: async (destino, resp, texto) => {
                const alvo = destino.canal === PAINEL ? { channel: resp.canalOrigem, userId: resp.conversaOrigem } : { channel: destino.canal, userId: destino.conversa };
                await this.sessionManager.recordAssistantMessage(alvo as { channel: ChannelType; userId: string }, texto, { model: 'responsabilidade' });
            },
            nivel2: async (pedido) => {
                const conversa = `responsabilidade-${pedido.responsabilidade.id}`;
                const contexto: ChannelContext = {
                    channel: 'responsabilidade', chatId: conversa, userId: conversa,
                    correlationId: `${conversa}-ocorrencia-${pedido.ocorrencia.id}`,
                    ferramentasPermitidas: pedido.ferramentasPermitidas,
                };
                const r = await executarNaConversa(`${contexto.channel}:${conversa}`, () => this.agentLoop.process(conversa, pedido.prompt, conversa, contexto));
                if (typeof r === 'string') return r.trim() ? { ok: true, texto: r } : { ok: false, motivo: 'texto vazio' };
                if (r.providerFailure) return { ok: false, motivo: `provedor sem resposta (${r.providerFailure.status})` };
                if (r.groundingBlock) return { ok: false, motivo: 'a barreira de groundedness não autorizou o texto' };
                if (r.concurrentTurnRejected) return { ok: false, motivo: 'turno concorrente na conversa da responsabilidade' };
                return r.text.trim() ? { ok: true, texto: r.text } : { ok: false, motivo: 'texto vazio' };
            },
            donoOcupado: () => this.reinicio.emAndamento().length > 0,
        });

        // ADR-049, D1: o juiz de suficiência pergunta o canal no primeiro agendamento do dono, como pergunta a hora.
        this.goalOrchestrator.setPreferenciaDosAvisos((origem) => {
            if (!this.avisosDoDono.ehDoDono({ canal: origem.canal, conversa: origem.conversa, usuario: origem.usuario })) return undefined;
            const pref = this.avisosDoDono.preferencia();
            return {
                nome: 'Canal dos avisos agendados',
                texto: pref ? this.avisosDoDono.descrever(pref) : `NÃO ESCOLHIDO. Opções desta instalação: ${this.avisosDoDono.descreverOpcoes()}`,
            };
        });

        this.scheduler.setTriggerHandler(async (task, info) => {
            // ADR-056, RD-2: relógio de fonte não é aviso nem turno; roda o nível 0, sem modelo.
            if (await this.vigia.tratarDisparo(task)) {
                // RD-4: o que a rodada gerou entra na fila de entrega (a passada é única; chamada em curso só marca para repetir).
                void this.entregas.despachar();
                return;
            }
            try {
                // ADR-049, T7: o destino é lido agora, não na criação (D3).
                const destino = this.avisosDoDono.destinoDoDisparo(task);
                if (destino.motivo) log.warn(`[Scheduler] tarefa #${task.id}: ${destino.motivo}; o aviso vai para o painel`);
                const chatId = destino.canal === PAINEL ? task.chat_id : destino.conversa;
                const canalDoDisparo = destino.canal === PAINEL ? (task.channel || 'telegram') : destino.canal;
                let prompt = '';
                if (task.action_type === 'weather') {
                    const params = JSON.parse(task.action_params || '{}');
                    // Sem cidade hardcoded aqui: um default fixo funcionaria só para quem
                    // configurou este deploy especificamente, quebrando para qualquer outro
                    // usuário do projeto (open source, qualquer pessoa pode rodar sua própria
                    // instância). Quando params.city vier vazio, o prompt agendado passa pela
                    // mesma pipeline de um turno normal — que já consulta a memória do usuário
                    // (ContextBuilder/MultiLayerRetriever) por uma preferência de cidade padrão
                    // salva, ou pergunta se não houver nenhuma.
                    prompt = params.city
                        ? `[AGENDADO] Envie a previsão do tempo para ${params.city}. Seja conciso.`
                        : `[AGENDADO] Envie a previsão do tempo. Se houver uma cidade padrão salva na memória do usuário, use-a; caso contrário, pergunte qual cidade. Seja conciso.`;
                } else if (task.action_type === 'crypto') {
                    prompt = `[AGENDADO] Envie cotações atuais de criptomoedas (BTC e ETH). Preço em USD + variação 24h. Seja conciso.`;
                } else {
                    const params = JSON.parse(task.action_params || '{}');
                    prompt = pedidoDaTarefaAgendada(params.message || task.label);
                }
                // ADR-046, D8 (08/12/2026): o lembrete no horário é entregue como foi gravado, sem turno do agente. Um aviso
                // fixo não precisa de modelo nem de ferramenta, e o turno dava ao agente a chance de agir (a tarefa #1 da
                // produção Windows varria o disco todo dia). O atrasado passa pelo agente, que verbaliza o atraso no idioma
                // configurado; o Core não traduz texto fixo (docs/ARCHITECTURE.md, gaps conhecidos).
                const entregaDireta = textoDoLembreteNoHorario(task, info);
                if (info?.atrasadoDe) {
                    // Fato para o modelo verbalizar no idioma configurado (S489, 19/11/2026): o horário previsto passou
                    // com o NewClaw fora do ar, e este disparo é o atrasado.
                    // Horário local com o fuso medido na máquina (etapa 4, 19/11/2026): com só o UTC, o modelo escreveu "11h46 UTC"
                    // para 11h46 locais (14h46 UTC). Os dois instantes vão prontos; o modelo não converte nada.
                    prompt = `[DISPARO ATRASADO: o horário previsto era ${horaLocalComFuso(info.atrasadoDe)} e agora é ${horaLocalComFuso(new Date())}, no horário local desta máquina; o NewClaw estava fora do ar. Diga isso ao usuário] ${prompt}`;
                }
                log.info(`[Scheduler] Triggering task #${task.id}: ${task.label} → chat ${chatId} (${canalDoDisparo})${destino.canal === PAINEL ? ' → avisos do painel' : ''}`);
                this._eventBus.emitAppEvent({
                    type: EventTypes.SCHEDULER_TRIGGER,
                    payload: { chatId, channel: canalDoDisparo, prompt, taskId: task.id, actionType: task.action_type, label: task.label, entregaDireta, paraOPainel: destino.canal === PAINEL },
                    source: 'scheduler',
                    correlationId: `scheduler-${task.id}`,
                });
            } catch (e) {
                log.error(`[Scheduler] Failed to emit scheduled event:`, e);
                this._eventBus.emitAppEvent({
                    type: EventTypes.SCHEDULER_FAILED,
                    payload: { taskId: task.id, error: String(e) },
                    source: 'scheduler',
                });
            }
        });

        this.eventBusUnsubscribe = this._eventBus.onAny(async (event: AppEvent) => {
            if (event.type !== EventTypes.SCHEDULER_TRIGGER) return;
            try {
                const { chatId, channel, prompt, taskId, label, entregaDireta, paraOPainel } = event.payload as {
                    chatId: string; channel: string; prompt: string; taskId: number; actionType: string; label: string; entregaDireta?: string; paraOPainel?: boolean;
                };
                // ADR-049, T8: o painel não tem push; o aviso fica gravado e o painel mostra a notificação do sistema. A
                // conversa (`chatId`/`channel`) é a da própria tarefa: o histórico e o turno do agente continuam nela.
                // Mesmo par do createWorkflowCallback: entrega no canal e grava no histórico, para o agente saber, no próximo
                // turno, que o aviso saiu. Até 28/12/2026 só o lembrete gravava; o aviso escrito pelo agente se perdia.
                const registrar = (texto: string) => this.registrarAvisoAgendado(channel, chatId, texto);
                const entregar = async (texto: string, options?: import('../channels/ChannelAdapter').NormalizedResponse['options']) => {
                    if (paraOPainel) {
                        this.avisosDoDono.gravarAvisoDoPainel(texto, taskId);
                        await registrar(texto).catch(err => log.error('[Scheduler] record_reminder_failed', err));
                        return;
                    }
                    // S593: o canal que falha na hora não perde o aviso; ele entra no histórico quando chega.
                    await this.agendados.entregar({ tarefa: taskId, canal: channel, conversa: chatId, texto, opcoes: options });
                };
                log.info(`[EVENTBUS] Processing scheduler.trigger #${taskId} → chat ${chatId} (${channel})${entregaDireta !== undefined ? ' — lembrete entregue como gravado, sem turno do agente' : ''}`);
                if (entregaDireta !== undefined) {
                    // O lembrete sai como foi gravado, qualquer que seja o texto (ADR-046, D8).
                    await entregar(entregaDireta);
                    this._eventBus.emitAppEvent({
                        type: EventTypes.SCHEDULER_COMPLETED,
                        payload: { taskId, chatId },
                        source: 'scheduler',
                        correlationId: event.correlationId,
                    });
                    return;
                }
                // BUG REAL (microauditoria de continuidade conversacional, 2026-07-08): antes
                // desta correção, process() era chamado SEM ChannelContext — o AgentLoop então
                // caía no fallback 'telegram' pra montar a sessionKey (ver AgentLoop.ts), então
                // um agendamento em qualquer canal != telegram (channel é uma coluna real por
                // tarefa — ver SchedulerService.ts, suporta discord/signal/whatsapp/web) lia e
                // gravava o histórico da conversa sob a identidade ERRADA (telegram:chatId em
                // vez de <canal real>:chatId), quebrando a continuidade do próprio agendamento
                // e arriscando poluir a sessão humana real de outro canal caso o chatId colida.
                // A entrega final (sendToChat abaixo) já usava o channel real corretamente —
                // essa era exatamente a assimetria leitura/escrita que a auditoria pediu pra achar.
                const schedulerContext: ChannelContext = { channel, chatId, userId: chatId, correlationId: event.correlationId };
                // Na fila da conversa, como uma mensagem: dois disparos no mesmo minuto rodam um depois do outro.
                const aceito = this.messageBus.enfileirarNaConversa({ channel, userId: chatId }, async () => {
                  try {
                    const result = await rodarDisparo(prompt, label, pedido =>
                        executarNaConversa(composeSessionKey({ channel, userId: chatId }), () => this.agentLoop.process(chatId, pedido, chatId, schedulerContext)));
                    // Turno que não passa pela fila (objetivo retomado) ainda pode ocupar a trava: a recusa não é um aviso.
                    if (typeof result !== 'string' && result.concurrentTurnRejected) throw new Error('outro turno ocupava a conversa; a tarefa não rodou');
                    const texto = typeof result === 'string' ? result : result.text;
                    const saiu = await entregarAvisoDoDisparo(texto, aviso => entregar(aviso, typeof result === 'string' ? undefined : result.options));
                    if (!saiu) log.info(`[Scheduler] tarefa #${taskId}: disparo sem aviso, nada enviado (resposta="${texto.trim().slice(0, 40)}")`);
                    this._eventBus.emitAppEvent({
                        type: EventTypes.SCHEDULER_COMPLETED,
                        payload: { taskId, chatId },
                        source: 'agent',
                        correlationId: event.correlationId,
                    });
                  } catch (e) {
                    log.error(`[Scheduler] tarefa #${taskId}: disparo falhou`, e);
                  }
                });
                if (!aceito) log.error(`[Scheduler] tarefa #${taskId}: fila da conversa cheia, o disparo não rodou`);
            } catch (e) {
                log.error(`[EVENTBUS] scheduler.trigger handler failed:`, e);
            }
        });

        this.lifecycle.registerTimeout('scheduler.startAll', () => {
            // ADR-056: o relógio das fontes é conferido antes de armar os timers (cria, troca ou pausa as tarefas de fonte).
            this.vigia.sincronizarTodas();
            // S593: antes dos timers, para não confundir um disparo novo com um envio cortado pelo reinício.
            this.agendados.recuperarAposReinicio();
            void this.agendados.despachar();
            this.scheduler.startAll();
            // RD-4: o envio cortado pelo fim do processo volta como reenvio; o que estava pendente sai agora.
            this.entregas.recuperarAposReinicio();
            void this.entregas.despachar();
        }, 5000);
        this.lifecycle.registerService('memory', () => this.memory.close());
        this.lifecycle.registerService('memoryCurator', () => this.memoryCurator.stopAutoCurate());
        this.lifecycle.registerService('sessions', () => this.sessionManager.closeAll());
        this.lifecycle.registerService('sessionAutoCleaner', () => this.sessionAutoCleaner.stop());
        this.lifecycle.registerService('scheduler', () => this.scheduler.stopAll());
        this.lifecycle.registerService('entregaDosAvisos', () => this.entregas.parar());
        this.lifecycle.registerService('entregaDosAgendados', () => this.agendados.parar());
        this.lifecycle.registerService('messageBus', () => this.messageBus.stopAll());
        this.lifecycle.registerService('eventLoopMonitor', () => getEventLoopMonitor().stop());

        this.registerSkills();
    }

    /** O aviso agendado que chegou entra no histórico da conversa, para o agente saber, no próximo turno, o que saiu. */
    private registrarAvisoAgendado(channel: string, chatId: string, texto: string): Promise<unknown> {
        return this.sessionManager.recordAssistantMessage({ channel, userId: chatId }, texto, { model: 'agendador' });
    }

    async start(): Promise<void> {
        log.info('🚀 NewClaw starting...');
        log.info(`   Provider: ${this.providerFactory.getDefaultProvider()}`);
        log.info(`   Available: ${this.providerFactory.getAvailableProviders().join(', ')}`);
        log.info(`   Language: ${this.config.language}`);
        log.info(`   Skills: ${this.skillLoader.getSkillNames().join(', ') || 'none'}`);

        const channels = this.messageBus.listAdapters();
        for (const ch of channels) {
            log.info(`   Channel: ${ch.name} (${ch.connected ? 'connected' : 'not connected'})`);
        }

        try {
            const stats = this.memoryGovernor.runGovernanceCycle();
            log.info(`Boot cycle: ${stats.nodesDecayed} decayed, ${stats.conflictsDetected} conflicts, ${stats.nodesGarbageCollected} GC'd`);
        } catch (err) {
            log.warn('Boot cycle failed:', (err as Error).message);
        }

        this.lifecycle.registerInterval('memory.governance.daily', () => {
            try {
                const stats = this.memoryGovernor.runGovernanceCycle();
                log.info(`Daily cycle: ${JSON.stringify(stats)}`);
            } catch (err) {
                log.warn('Daily cycle failed:', (err as Error).message);
            }
        }, 24 * 60 * 60 * 1000);

        await this.messageBus.startAll();

        // ADR-050: com os canais no ar, avisa que voltou e retoma o pedido que o reinício cortou.
        await this.avisarVoltaERetomar();

        // ADR-024: modelo escolhido ainda sem velocidade medida → uma sonda mínima agora, em segundo plano, para que o primeiro
        // pedido já tenha o prazo pelo trabalho (cada modelo é medido uma vez; a medição fica em data/).
        const mr = this.config.modelRouter;
        this.agentLoop.medirModelosSemVelocidade([mr?.observerModel, mr?.plannerModel, mr?.riskModel, mr?.classifierModel]);

        this.lifecycle.registerInterval('sessions.cleanup', async () => {
            try {
                await this.sessionManager.cleanupInactiveSessions(900_000);
            } catch (e) {
                log.error('periodic_cleanup_failed', e);
            }
        }, 300_000);

        this.sessionAutoCleaner.start();
        this.memoryCurator.startAutoCurate();

        // ── Cognição pós-turno (fire-and-forget) ─────────────────────────────────
        // Após cada resposta entregue, enfileira tarefas de cognição de baixa prioridade.
        // CognitiveReflectionEngine.runReflectionCycle() tem throttle 24h interno —
        // mesmo chamada a cada turno, só executa uma vez por dia.
        const bgQueue = getBackgroundQueue();
        const memGovernor = this.memoryGovernor;
        this.agentLoop.setPostTurnCallback(() => {
            bgQueue.enqueue({
                type: 'cognitive_reflection',
                createdAt: Date.now(),
                timeoutMs: 10_000,
                run: async () => {
                    memGovernor.runGovernanceCycle();
                },
            });
        });

        this.lifecycle.registerInterval('promptHotReload', () => {
            promptRegistry.reloadIfChanged();
        }, 5 * 60_000);

        this.lifecycle.registerInterval('circuitBreakerMonitor', () => {
            const states = circuitRegistry.getAllMetrics();
            for (const cb of states) {
                if (cb.state !== 'closed') {
                    log.warn(`[CircuitBreaker] ${cb.providerName} state=${cb.state} failures=${cb.totalFailures}`);
                }
            }
        }, 60_000);

        this.lifecycle.registerInterval('workflowPurge', () => {
            const removed = this.workflowEngine.purgeExpired();
            if (removed > 0) log.info(`[WF] periodic purge removed=${removed}`);
        }, 60_000);

        this.syncAgent.start();

        log.info('✅ NewClaw running — multi-channel pipeline active');
        log.info('   Modules: EventBus ✅ | CircuitBreaker ✅ | ConfidenceClassifier ✅ | PromptRegistry ✅ | SessionAutoCleaner ✅');
    }

    async stop(reason: string = 'shutdown'): Promise<void> {
        if (this.eventBusUnsubscribe) {
            this.eventBusUnsubscribe();
            this.eventBusUnsubscribe = null;
        }
        // ITEM6: loga goals ativos antes de desligar para detectar perda de estado
        try {
            const activeGoals = this.goalStore.getAllActive();
            log.info(
                `[SHUTDOWN-ACTIVE-GOALS] count=${activeGoals.length}` +
                ` goal_ids="${activeGoals.map(g => g.id).join(',') || '(none)'}"` +
                ` statuses="${activeGoals.map(g => g.status).join(',') || '(none)'}"` +
                ` sessions="${activeGoals.map(g => g.sessionKey).join(',') || '(none)'}"` +
                ` reason=${reason}`
            );
        } catch {
            // GoalStore pode já ter sido destruído; ignorar
        }
        // ADR-050: avisa antes de os canais pararem (lifecycle.shutdown desliga o MessageBus).
        await this.avisarDesligamento(reason);
        this.syncAgent?.stop();
        await this.lifecycle.shutdown(reason);
        log.info('NewClaw stopped');
    }

    /** ADR-050: entrega um aviso do próprio NewClaw — na conversa, ou gravado no painel quando o destino é ele. */
    private async entregarAvisoDoSistema(destino: { canal: string; conversa: string }, texto: string): Promise<void> {
        if (destino.canal === PAINEL) { this.avisosDoDono.gravarAvisoDoPainel(texto); return; }
        await this.messageBus.sendToChat(destino.canal as ChannelType, destino.conversa, { text: texto, format: 'markdown' });
    }

    /** ADR-050: no desligamento normal, grava o fim do ciclo e avisa o dono e cada conversa com pedido no meio. */
    private async avisarDesligamento(reason: string): Promise<void> {
        try {
            const agora = new Date();
            this.reinicio.registrarDesligamento(reason, agora);
            const turnos = this.reinicio.emAndamento();
            const dono = this.avisosDoDono.destinoDoAvisoDoSistema();
            if (dono.motivo) log.warn(`[REINICIO] aviso de desligamento vai para o painel: ${dono.motivo}`);
            const avisos = ReinicioDoProcesso.planoDoDesligamento(reason, agora, dono, turnos);
            const r = await Promise.allSettled(avisos.map(a => this.entregarAvisoDoSistema(a.destino, a.texto)));
            log.info(`[REINICIO] aviso_de_desligamento motivo=${reason} conversas=${avisos.length} turnos_no_meio=${turnos.length} falhas=${r.filter(x => x.status === 'rejected').length}`);
        } catch (e) {
            log.warn(`[REINICIO] aviso de desligamento falhou: ${(e as Error).message}`);
        }
    }

    /**
     * ADR-050 (D1, D2 da dona, 10/12/2026): na volta, avisa sempre (o dono e cada conversa com pedido cortado) e retoma
     * cada pedido cortado uma vez, como pedido novo da mesma conversa, com o fato do reinício para o agente conferir o
     * que já tinha feito. Pedido que já era uma retomada não se repete sozinho.
     */
    private async avisarVoltaERetomar(): Promise<void> {
        try {
            const agora = new Date();
            const anterior = this.reinicio.registrarInicio(agora);
            const interrompidos = this.reinicio.consumirInterrompidos();
            const dono = this.avisosDoDono.destinoDoAvisoDoSistema();
            const { avisos, retomadas } = ReinicioDoProcesso.planoDaVolta(agora, dono, anterior, interrompidos);
            if (avisos.length === 0) { log.info('[REINICIO] primeiro boot desta instalação: nada a avisar'); return; }
            if (dono.motivo) log.warn(`[REINICIO] aviso de volta vai para o painel: ${dono.motivo}`);
            const r = await Promise.allSettled(avisos.map(a => this.entregarAvisoDoSistema(a.destino, a.texto)));
            log.info(`[REINICIO] aviso_de_volta anterior=${anterior ? (anterior.desligadoEm ? `desligado ${anterior.motivo}` : 'sem desligamento registrado') : 'nenhum'} interrompidos=${interrompidos.length} retomados=${retomadas.length} falhas=${r.filter(x => x.status === 'rejected').length}`);
            for (const p of retomadas) {
                await this.messageBus.processMessage({
                    messageId: `retomada-${p.correlationIdOriginal}`,
                    channel: p.canal as ChannelType,
                    userId: p.usuario,
                    chatId: p.conversa,
                    type: 'text',
                    text: p.texto,
                    // O pedido original já está gravado na conversa (não grava de novo).
                    metadata: { ...p.metadata, [MENSAGEM_JA_GRAVADA]: true },
                });
            }
        } catch (e) {
            log.warn(`[REINICIO] aviso de volta/retomada falhou: ${(e as Error).message}`);
        }
    }

    /**
     * Fábrica compartilhada do workflowCallback injetado em cada ChannelAdapter — resume uma
     * transação de autorização pendente (aprovação/rejeição de ferramenta perigosa) e envia a
     * resposta de volta ao canal de origem. Único ponto de implementação para Telegram/Discord/
     * WhatsApp/Signal (antes duplicado 4x, um bloco quase idêntico por canal).
     */
    private createWorkflowCallback(adapter: ChannelAdapter, channel: ChannelType, format: 'markdown' | 'plain' = 'markdown'): WorkflowCallbackFn {
        return async (userId, txnId, decision, rawCtx) => {
            log.info(`[WF] ${channel} callback userId=${userId} txn=${txnId} decision=${decision}`);
            const sessionKey = { channel, userId };
            const sid = composeSessionKey(sessionKey);

            registrarDiaDeUso();   // ADR-061: responder a um pedido de aprovação também é usar o NewClaw
            await this.sessionManager.withMutex(sid, () => this.goalOrchestrator.executarAprovacao(sid, async () => {
                const executar = () => this.workflowEngine.resume(txnId, decision, (name) => ToolRegistry.get(name));
                // ADR-061: o resultado da ação aprovada é do objetivo que a pediu, e a limpeza não o apaga enquanto ele estiver vivo.
                const dono = this.goalOrchestrator.getGoalStore().getByTxnId(txnId)?.id;
                const result = await (dono ? executarNoPasso({ goalId: dono }, executar) : executar());
                // Resolvida ou expirada, a transação acabou: a pendência dela sai do AgentLoop em qualquer caminho (S456).
                this.agentLoop.esquecerAutorizacao(txnId);
                if (!result) {
                    await adapter.send({ text: MENSAGEM_PEDIDO_FECHADO, format: 'plain' }, rawCtx);
                    return;
                }

                // Se há um goal aguardando esta transação, retoma ou aborta conforme a decisão. Lido de novo: a ação pode ter
                // demorado, e o objetivo, sido cancelado enquanto isso.
                const pendingGoal = this.goalOrchestrator.getGoalStore().getByTxnId(txnId);
                if (pendingGoal) {
                    const responseText = decision === 'rejected'
                        ? await this.goalOrchestrator.abortGoalFromAuth(txnId)
                        : await this.goalOrchestrator.resumeFromAuth(txnId, result.output ?? '', result.artifactPaths, result.alteracao, falhaDaAcaoAprovada(result), result.acao);
                    const delivered = await adapter.send({ text: responseText, format }, rawCtx);
                    await this.sessionManager.recordAssistantMessage(sessionKey, responseText, { model: 'workflow' }, delivered?.attachments).catch(err =>
                        log.error('[WF] record_auth_response_failed', err)
                    );
                    return;
                }

                const responseText = await this.agentLoop.resumeFromWorkflow(userId, result);
                const delivered = await adapter.send({ text: responseText, format }, rawCtx);
                await this.sessionManager.recordAssistantMessage(sessionKey, responseText, { model: 'workflow' }, delivered?.attachments).catch(err =>
                    log.error('[WF] record_workflow_response_failed', err)
                );
            }));
        };
    }

    private registerSkills(): void {
        ToolRegistry.register(new ExecCommandTool(), { dangerous: true });
        ToolRegistry.register(new WebSearchTool());
        ToolRegistry.register(new WebNavigateTool());
        // S501: navegador real (Chrome headless). `dangerous: true` — clica e digita, logo envia formulários;
        // mesmo tratamento de exec_command/api_request (aprovação em modo SAFE).
        ToolRegistry.register(new BrowserTool(), { dangerous: true });
        ToolRegistry.register(new WriteTool());
        ToolRegistry.register(new EditTool());
        ToolRegistry.register(new ReadTool());
        ToolRegistry.register(new MemorySearchTool(this.memory));
        const memoryWriteTool = new MemoryWriteTool(this.memory, this.ownerProfileService);
        // Mesma classificação de domínio via LLM injetada no ContextBuilder acima — ver
        // project_session_bugs_jul2026_ai.md parte 6.
        memoryWriteTool.setDomainClassifierLLM(
            createDomainClassifierLLM(this.providerFactory, () => this.agentLoop.getClassifierModel())   // issue 071: lido a cada chamada
        );
        ToolRegistry.register(memoryWriteTool);
        ToolRegistry.register(new ReadDocumentTool(this.providerFactory, this.agentLoop.getProfileRegistry()));
        ToolRegistry.register(new ListWorkspaceTool());
        ToolRegistry.register(new RefreshWorkspaceTool(this.memory));
        ToolRegistry.register(new AnalyzeWorkspaceGroupsTool(this.db));
        ToolRegistry.register(new OrganizeWorkspaceTool(this.db, this.memory));
        ToolRegistry.register(new SendAudioTool(this.messageBus));
        ToolRegistry.register(new SendDocumentTool(this.messageBus));
        ToolRegistry.register(new MemoryAdminTool(this.memory));
        ToolRegistry.register(new SshExecTool(), { dangerous: true });
        ToolRegistry.register(new CryptoAnalysisTool());
        // Achado real (16/08/2026): `api_request` já era referenciado como tool disponível em
        // GoalPlanner.STANDARD_TOOLS, AgentLoop.INFO_TOOLS/INFO_BATCH_TOOLS e
        // GracefulDeliveryOrchestrator — mas nunca tinha sido registrada aqui. `ToolRegistry.get()`
        // sempre devolvia `undefined` para ela; o LLM não tinha como cumprir um plano que a
        // escolhesse, e caía em alternativas frágeis (exec_command com scripts PowerShell/curl
        // dependentes de plataforma) para qualquer necessidade de chamada HTTP genérica que os
        // outros tools não cobrem (ex: taxa de câmbio). `dangerous: true` — mesmo tratamento de
        // exec_command/ssh_exec: é uma tool de requisição HTTP arbitrária (SSRF/exfiltração via
        // URL ou corpo controlado pelo LLM), exige aprovação em modo SAFE por padrão.
        ToolRegistry.register(new ApiRequestTool(), { dangerous: true });
        ToolRegistry.register(new WeatherTool());
        ToolRegistry.register(new ScheduleTool(this.scheduler, this.avisosDoDono));

        for (const tool of ToolRegistry.getEnabled()) {
            this.agentLoop.registerTool(tool);
        }

        log.info(`   Tools: ${ToolRegistry.getStatus().map(t => `${t.name}${t.dangerous ? '⚠️' : ''}${t.enabled ? '' : '❌'}`).join(', ')}`);
    }
}
