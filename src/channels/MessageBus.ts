/**
 * MessageBus — Central de roteamento de mensagens entre canais e o AgentLoop
 * 
 * Recebe mensagens normalizadas de qualquer ChannelAdapter,
 * roteia para o AgentLoop, e devolve a resposta ao canal de origem.
 * 
 * Suporta: text, photo, voice, audio, document, command
 * 
 * Funciona como o Gateway do OpenClaw, mas integrado ao NewClaw.
 */

import crypto from 'crypto';
import { AgentLoop } from '../loop/AgentLoop';
import { SessionManager, type SessionKey } from '../session/SessionManager';
import { composeSessionKey } from '../session/SessionKeyFactory';
import { registrarDiaDeUso } from '../memory/ResultadosDeFerramenta';
import type { OnboardingService } from '../services/OnboardingService';
import {
    ChannelAdapter,
    ChannelType,
    TypingAction,
    NormalizedMessage,
    NormalizedResponse,
    ChannelAttachment,
    MODALIDADE_FALA,
    pedidoFalado,
    ErroDeEnvio,
    DownloadRecusado,
} from './ChannelAdapter';
import { createLogger } from '../shared/AppLogger';
import { errorMessage } from '../shared/errors';
import { protegerEntrada, mascararSegredos, detectarSegredos, avisoDeSegredoGuardado, avisoDeFalhaNoCofre, palavraPodeSerSenha, respostaSobreAPalavra, perguntaSobreAPalavra, avisoDePalavraDescartada, type ContextoDaEntrada } from '../shared/segredos';
import { ConversationQueueManager } from '../core/ConversationQueueManager';
import { DEFAULT_BUDGET, historicoNoOrcamento } from '../loop/ContextBuilder';
import type { GoalOrchestrator } from '../loop/GoalOrchestrator';
import { ehSoUmaDecisao } from '../loop/WorkflowTypes';
import type { ChannelContext } from '../loop/agentLoopTypes';

const log = createLogger('MessageBus');

/** Marca, em `metadata`, a mensagem cujo texto já foi gravado na conversa (complemento órfão reprocessado, ADR-045). */
export const MENSAGEM_JA_GRAVADA = 'mensagemJaGravada';

/**
 * ADR-050: registro durável dos turnos em andamento (ReinicioDoProcesso). O turno entra quando começa e sai quando termina;
 * o que sobra no boot é o que um reinício cortou. Interface, para o MessageBus não conhecer o banco.
 */
export interface RegistroDeTurnos {
    abrir(t: { correlationId: string; canal: string; usuario: string; conversa: string; texto: string; metadata: Record<string, unknown> | undefined }): void;
    fechar(correlationId: string): void;
    /** O complemento que entrou no turno em andamento da pessoa (vai para a retomada, se o turno for cortado). */
    anotarComplemento?(canal: string, usuario: string, texto: string): void;
    /** Arquivo pronto (entrega adiada) ou já entregue no turno — chega do GoalExecutionLoop pelo ChannelContext. */
    anotarArquivo?(correlationId: string, estado: 'pronto' | 'entregue', caminho: string): void;
}

/**
 * Rótulo curto e seguro de um anexo, para compor os fatos que vão ao Core.
 * Sem `fileName` (Telegram não manda em foto), o tipo já identifica o suficiente.
 */
function describeAttachment(attachment: ChannelAttachment): string {
    return attachment.fileName?.trim() || attachment.type;
}

/**
 * Acrescenta um fato observado ao texto da mensagem, preservando o que já existe.
 *
 * Nunca sobrescreve: a legenda do usuário, a transcrição de um áudio anterior e a descrição de
 * uma imagem coexistem na mesma mensagem. É o que permite ao Core ver a pergunta ("explique cada
 * projeto") junto de todos os anexos que a acompanham.
 */
function appendFact(msg: NormalizedMessage, fact: string): void {
    msg.text = msg.text ? `${msg.text}\n${fact}` : fact;
}

/** O `metadata` da mensagem sem o `cliente` do contrato do turno (ADR-033: nenhuma decisão do núcleo depende dele). */
function semCliente(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (!metadata || !('cliente' in metadata)) return metadata;
    const { cliente: _cliente, ...resto } = metadata;
    return Object.keys(resto).length > 0 ? resto : undefined;
}

export class MessageBus {
    /**
     * Teto de anexos pré-processados por mensagem. O excedente não é descartado em silêncio —
     * vira fato no texto, para o Core informar o usuário. Mesmo princípio do MAX_PENDING da
     * ConversationQueueManager: backpressure explícito em vez de fila/custo ilimitado.
     */
    static readonly MAX_ATTACHMENTS_PER_MESSAGE = parseInt(process.env.MAX_ATTACHMENTS_PER_MESSAGE || '10', 10);

    /**
     * Teto de tamanho para um anexo materializado inline (`ChannelAttachment.data`, base64).
     * Autoridade única — issue 032: antes só o upload HTTP do Dashboard (`multer`, mesmo valor
     * 20MB) tinha teto; `agentMediaHandlers.ts` decodificava `attachment.data` de QUALQUER canal
     * sem limite nenhum. Não é uma política do Dashboard nem de um canal específico — vive aqui
     * (a mesma autoridade de `MAX_ATTACHMENTS_PER_MESSAGE`) para que todo consumidor de
     * `attachment.data`, hoje e no futuro, herde o mesmo teto sem precisar redeclará-lo.
     */
    static readonly MAX_ATTACHMENT_BYTES = parseInt(process.env.MAX_ATTACHMENT_BYTES || String(20 * 1024 * 1024), 10);

    private adapters: Map<ChannelType, ChannelAdapter> = new Map();
    private agentLoop: AgentLoop;
    private sessionManager: SessionManager;
    private started: boolean = false;
    /** GoalOrchestrator — quando definido, intercepta mensagens de goal antes do AgentLoop */
    private goalOrchestrator?: GoalOrchestrator;
    /** OnboardingService — intercepta mensagens do primeiro uso para coletar perfil */
    private onboardingService?: OnboardingService;
    /** Custom command handlers (e.g., /clear, /skills) */
    private commandHandlers: Map<string, (msg: NormalizedMessage) => Promise<string | null>> = new Map();
    /** Priority command handlers — executam imediatamente, bypassam a fila (e.g., /cancelar) */
    private priorityCommandHandlers: Map<string, (msg: NormalizedMessage) => Promise<string | null>> = new Map();
    /** Custom media handlers */
    private mediaHandlers: Map<string, (msg: NormalizedMessage, attachment: ChannelAttachment) => Promise<string | null>> = new Map();
    /**
     * Dedup de mensagens por (canal:messageId) com ESTADO — evita reentregas duplicadas do
     * Telegram sem descartar mensagens cujo processamento falhou.
     *
     * Auditoria adversarial 2026-07-12 (achado A3): a versão anterior marcava o messageId como
     * "visto" no momento da ADMISSÃO (antes de processar). Se o turno falhasse sem produzir
     * resposta e o Telegram reentregasse a mesma update dentro da janela de TTL, a reentrega era
     * descartada como duplicata — perda silenciosa de mensagem do usuário, violando a garantia
     * "sem descarte" da ConversationQueueManager.
     *
     * Agora o estado distingue:
     *   - 'in_flight': admitida, ainda processando (ou concluída sem erro fatal). Uma segunda
     *     entrega enquanto in_flight é duplicata real → descartada.
     *   - 'done': processamento concluído. Reentregas continuam sendo duplicatas → descartadas.
     * Em FALHA (exceção não capturada pelo processamento), a entrada é REMOVIDA, permitindo que
     * uma reentrega legítima seja reprocessada em vez de perdida.
     */
    private recentMessageIds: Map<string, { status: 'in_flight' | 'done'; ts: number }> = new Map();
    private readonly MESSAGE_ID_TTL_MS = 5 * 60 * 1000; // 5 minutes
    private cleanupTimer: NodeJS.Timeout | null = null;
    /** Fila serial por conversa — garante processamento em ordem */
    private readonly conversationQueues = new ConversationQueueManager();
    /**
     * Mensagens em sequência viram um turno só (padrão `collect` do OpenClaw, `messages.queue`). Por conversa: a lista de
     * textos que chegaram DEPOIS da última mensagem de texto que ainda espera a vez na fila. Quando a vez dela chega, sai
     * daqui e o turno roda com todos os textos juntos, na ordem. Sem janela de tempo: só junta o que já estava esperando
     * — nada é atrasado. Caso real (VPS, 03/11/2026): "Gera em PowerPoint editável" e "E me envia" chegaram juntas
     * enquanto o turno anterior terminava e viraram dois pedidos, o segundo sem objeto ("O que você gostaria que eu
     * enviasse?").
     */
    // ADR-048: `fala` guarda se alguma mensagem juntada foi falada — o texto junta, e o fato não pode se perder no caminho.
    private readonly textosEmEspera = new Map<string, { textos: string[]; fala: boolean }>();

    /**
     * S586: por conversa, a mensagem de uma palavra só que pode ser a senha pedida, à espera do "sim" ou "não" da pessoa. Só em
     * memória, de propósito: até a resposta, o valor não vai ao log, ao banco nem ao modelo. Um reinício a descarta.
     */
    private readonly palavrasEmDuvida = new Map<string, { msg: NormalizedMessage; seSim: ContextoDaEntrada; seNao: ContextoDaEntrada }>();

    constructor(agentLoop: AgentLoop, sessionManager: SessionManager) {
        this.agentLoop = agentLoop;
        this.sessionManager = sessionManager;
    }

    private startCleanupTimer(): void {
        if (this.cleanupTimer) return;
        this.cleanupTimer = setInterval(() => {
            const now = Date.now();
            for (const [key, entry] of this.recentMessageIds) {
                if (now - entry.ts > this.MESSAGE_ID_TTL_MS) this.recentMessageIds.delete(key);
            }
        }, this.MESSAGE_ID_TTL_MS);
        this.cleanupTimer.unref(); // don't keep the process alive just for cleanup
    }

    /** Registrar um canal */
    registerAdapter(adapter: ChannelAdapter): void {
        this.adapters.set(adapter.channelType, adapter);
        log.info('adapter_registered', `${adapter.displayName} adapter registered`, { channel: adapter.channelType });
    }

    /** Remover um canal */
    unregisterAdapter(channelType: ChannelType): void {
        this.adapters.delete(channelType);
    }

    /** Injetar OnboardingService após construção */
    setOnboardingService(svc: OnboardingService): void {
        this.onboardingService = svc;
        log.info('onboarding_service_registered', 'OnboardingService registered');
    }

    /** Injetar GoalOrchestrator após construção (evita dependência circular) */
    setGoalOrchestrator(orchestrator: GoalOrchestrator): void {
        this.goalOrchestrator = orchestrator;
        log.info('goal_orchestrator_registered', 'GoalOrchestrator registered');
    }

    /** Registrar handler de comando (ex: /clear, /skills) */
    registerCommand(command: string, handler: (msg: NormalizedMessage) => Promise<string | null>): void {
        this.commandHandlers.set(command, handler);
    }

    /**
     * Registrar comando de prioridade máxima (ex: /cancelar).
     * Esses comandos bypassam completamente a fila — executam imediatamente mesmo
     * com uma tarefa longa em andamento e descartam tarefas pendentes na fila.
     */
    registerPriorityCommand(command: string, handler: (msg: NormalizedMessage) => Promise<string | null>): void {
        this.priorityCommandHandlers.set(command, handler);
    }

    /** Registrar handler de mídia (ex: photo → vision, voice → whisper) */
    registerMediaHandler(type: string, handler: (msg: NormalizedMessage, attachment: ChannelAttachment) => Promise<string | null>): void {
        this.mediaHandlers.set(type, handler);
    }

    /** Obter um adapter pelo tipo */
    getAdapter(type: ChannelType): ChannelAdapter | undefined {
        return this.adapters.get(type);
    }

    /** Enviar mensagem diretamente para um chatId no canal especificado (usado pelo Scheduler) */
    async sendToChat(channel: ChannelType, chatId: string, response: NormalizedResponse): Promise<void> {
        const adapter = this.adapters.get(channel);
        if (!adapter) {
            log.warn('send_to_chat_no_adapter', `No adapter registered for channel "${channel}"`);
            // ADR-056, RD-4: quem pediu confirmação precisa do fato, não do silêncio.
            if (response.confirmarEntrega) throw new ErroDeEnvio(`nenhum adaptador registrado para o canal "${channel}"`, 'recusado');
            return;
        }
        if (!adapter.sendToChat) {
            log.warn('send_to_chat_unsupported', `Adapter "${channel}" does not support sendToChat`);
            if (response.confirmarEntrega) throw new ErroDeEnvio(`o canal "${channel}" não envia mensagem sozinho (sem sendToChat)`, 'recusado');
            return;
        }
        await adapter.sendToChat(chatId, response);
    }

    /** Iniciar todos os canais com auto-reconexão */
    async startAll(): Promise<void> {
        if (this.started) return;

        for (const [type, adapter] of this.adapters) {
            try {
                await adapter.start();
                log.info('adapter_started', `${adapter.displayName} started`);
            } catch (error) {
                // Don't crash — schedule background reconnect, EXCETO para adapters que já
                // gerenciam sua própria reconexão internamente (ex.: TelegramAdapter +
                // TelegramPollingSupervisor, que tem seu próprio backoff/cooldown/circuit-breaker).
                // Rodar os dois mecanismos ao mesmo tempo é redundante e descoordenado — o bus
                // acabaria chamando adapter.start() de novo enquanto o supervisor interno já está
                // no meio do próprio ciclo de retry (auditoria adversarial 2026-07-12, achado B1).
                log.error('adapter_start_failed', error, `${type} failed to start — will retry in background`);
                if (adapter.selfHealing) {
                    log.info('adapter_self_healing_skip', `${adapter.displayName} gerencia sua própria reconexão — bus não agendará reconnect redundante`);
                } else {
                    this.scheduleAdapterReconnect(type, adapter, error);
                }
            }
        }

        this.started = true;
        this.startCleanupTimer();
        log.info('bus_started', `MessageBus started with ${this.adapters.size} adapters`);
    }

    /** Agendar reconexão para um adapter que falhou */
    private reconnectTimers: Map<ChannelType, NodeJS.Timeout> = new Map();
    private reconnectAttempts: Map<ChannelType, number> = new Map();

    private scheduleAdapterReconnect(type: ChannelType, adapter: ChannelAdapter, error: unknown): void {
        const attempts = (this.reconnectAttempts.get(type) || 0) + 1;
        this.reconnectAttempts.set(type, attempts);

        // Backoff exponencial: 10s, 20s, 40s, 80s... max 5min
        const delay = Math.min(10 * Math.pow(2, attempts - 1), 300) * 1000;

        log.info('adapter_reconnect_scheduled', `${adapter.displayName} reconnect attempt ${attempts} in ${delay/1000}s`, {
            channel: type,
            attempt: attempts,
            delayMs: delay,
            error: errorMessage(error) || String(error)
        });

        // Limpar timer anterior se existir
        const existing = this.reconnectTimers.get(type);
        if (existing) clearTimeout(existing);

        const timer = setTimeout(async () => {
            log.info('adapter_reconnect_attempt', `Reconnecting ${adapter.displayName} (attempt ${attempts})...`);
            try {
                await adapter.start();
                log.info('adapter_reconnected', `✅ ${adapter.displayName} reconnected successfully after ${attempts} attempts`);
                this.reconnectAttempts.delete(type);
                this.reconnectTimers.delete(type);
            } catch (reconnectError) {
                log.error('adapter_reconnect_failed', `${adapter.displayName} reconnect failed`, errorMessage(reconnectError) || String(reconnectError));
                this.scheduleAdapterReconnect(type, adapter, reconnectError);
            }
        }, delay);

        this.reconnectTimers.set(type, timer);
    }

    /** Parar todos os canais e cancelar reconexões */
    async stopAll(): Promise<void> {
        if (this.cleanupTimer) {
            clearInterval(this.cleanupTimer);
            this.cleanupTimer = null;
        }

        // Cancelar todos os timers de reconexão
        for (const [type, timer] of this.reconnectTimers) {
            clearTimeout(timer);
            log.info('reconnect_cancelled', `Cancelled reconnect timer for ${type}`);
        }
        this.reconnectTimers.clear();
        this.reconnectAttempts.clear();

        for (const key of this.typingIntervals.keys()) {
            this.stopTypingIndicator(key);
        }

        this.conversationQueues.destroy();

        for (const [type, adapter] of this.adapters) {
            try {
                await adapter.stop();
            } catch (error) {
                log.error('adapter_stop_failed', error, `${type} failed to stop`);
            }
        }
        this.started = false;
        log.info('bus_stopped', 'MessageBus stopped');
    }

    /** Intervalo de typing indicator ativo por canal+userId */
    private typingIntervals: Map<string, NodeJS.Timeout> = new Map();

    /**
     * Iniciar indicador de digitação para um canal.
     * Envia imediatamente e depois a cada 4s até stopTypingIndicator().
     */
    private startTypingIndicator(adapter: ChannelAdapter, context: unknown, action: TypingAction = 'typing', key?: string): void {
        if (!adapter.sendTypingIndicator) return;

        const intervalKey = key || 'default';

        // Limpar interval existente se houver
        const existing = this.typingIntervals.get(intervalKey);
        if (existing) clearInterval(existing);

        // Enviar imediatamente
        adapter.sendTypingIndicator(context, action).catch(() => {});

        // Enviar a cada 4s (Telegram expira após ~5s)
        const interval = setInterval(() => {
            adapter.sendTypingIndicator!(context, action).catch(() => {});
        }, 4000);

        this.typingIntervals.set(intervalKey, interval);
    }

    /** Parar indicador de digitação */
    private stopTypingIndicator(key?: string): void {
        const intervalKey = key || 'default';
        const interval = this.typingIntervals.get(intervalKey);
        if (interval) {
            clearInterval(interval);
            this.typingIntervals.delete(intervalKey);
        }
    }

    private registroDeTurnos?: RegistroDeTurnos;

    /** ADR-050: onde ficam registrados os turnos em andamento, para o boot saber o que um reinício cortou. */
    setRegistroDeTurnos(registro: RegistroDeTurnos): void {
        this.registroDeTurnos = registro;
    }

    /** ADR-050: anota no registro os arquivos do turno `correlationId`. Falha ao anotar nunca derruba o turno. */
    private anotadorDoTurno(correlationId: string): NonNullable<ChannelContext['registroDoTurno']> {
        const anotar = (estado: 'pronto' | 'entregue', caminho: string) => {
            try { this.registroDeTurnos?.anotarArquivo?.(correlationId, estado, caminho); }
            catch (err) { log.warn('arquivo_nao_anotado', `${estado} ${caminho}: ${errorMessage(err)}`, { correlationId }); }
        };
        return { arquivoPronto: c => anotar('pronto', c), arquivoEntregue: c => anotar('entregue', c) };
    }

    /**
     * Responde na conversa da mensagem. Com o contexto vivo do canal (o `ctx` do Telegram, o requestId do painel), pelo
     * `send` de sempre. Sem ele — o pedido retomado depois de um reinício (ADR-050) não tem mais o `ctx`, que morreu com
     * o processo —, pela conversa (`sendToChat`), o mesmo caminho do agendador. Antes, o TelegramAdapter.send recebia
     * `undefined` e saía calado (`if (!ctx) return`).
     */
    private async responder(adapter: ChannelAdapter, msg: NormalizedMessage, response: NormalizedResponse): Promise<NormalizedResponse | void> {
        if (msg.rawContext !== undefined && msg.rawContext !== null) return adapter.send(response, msg.rawContext);
        if (adapter.sendToChat) return adapter.sendToChat(msg.chatId || msg.userId, response);
        log.warn('resposta_sem_destino', `o canal ${msg.channel} não tem contexto vivo nem sendToChat; resposta não entregue`, { channel: msg.channel, userId: msg.userId });
    }

    /** O que o cofre precisa saber da conversa. Um comando registrado, ou o "Confirmo" de um pedido, não é senha (S582). */
    private contextoDoCofre(msg: NormalizedMessage): ContextoDaEntrada {
        return {
            ultimaFalaDoAssistente: this.ultimaFalaDoAssistente(msg),
            ehComandoOuResposta: (texto) => {
                const comando = texto.toLowerCase();
                return this.priorityCommandHandlers.has(comando) || this.commandHandlers.has(comando) || ehSoUmaDecisao(texto);
            },
        };
    }

    /**
     * Há dúvida se a mensagem traz uma senha? Então, o contexto que vale se a pessoa disser que sim. Dois casos: a palavra só de
     * letras depois de uma fala sobre senha (S586), e o valor com cara de senha quando uma tarefa parada ainda espera a senha que
     * pediu (S594). Nesse segundo, a pergunta pode ter dias e o assunto pode ser outro: guardar calado erraria tanto quanto deixar passar.
     */
    private contextoSeForSenha(msg: NormalizedMessage, contexto: ContextoDaEntrada): ContextoDaEntrada | undefined {
        if (palavraPodeSerSenha(msg.text, contexto)) return contexto;
        let pergunta: string | undefined;
        try { pergunta = this.goalOrchestrator?.perguntaEmAberto?.(msg.channel, msg.userId); }
        catch (e) { log.warn('pergunta_em_aberto_nao_lida', errorMessage(e), { channel: msg.channel, userId: msg.userId }); }
        if (!pergunta || !msg.text) return undefined;
        const daTarefa: ContextoDaEntrada = { ...contexto, ultimaFalaDoAssistente: pergunta };
        const texto = mascararSegredos(msg.text);
        const certos = detectarSegredos(texto, contexto);
        return detectarSegredos(texto, daTarefa).some(v => !certos.includes(v)) ? daTarefa : undefined;
    }

    /** Contexto do cofre (S460). Falha ao ler o histórico não impede a proteção — só a deixa sem esse contexto. */
    private ultimaFalaDoAssistente(msg: NormalizedMessage): string | null {
        try { return this.sessionManager.ultimaFalaDoAssistente({ channel: msg.channel, userId: msg.userId }); } catch { return null; }
    }

    /**
     * Grava a mensagem do usuário na conversa (transcript e tabela `messages`). Um só lugar para o turno normal e para o
     * complemento de objetivo (ADR-045). ADR-033: `cliente` (informativo, nenhuma decisão depende dele) fica registrado.
     */
    private async gravarMensagemDoUsuario(msg: NormalizedMessage): Promise<void> {
        if (msg.metadata?.[MENSAGEM_JA_GRAVADA] === true) return;
        const cliente = typeof msg.metadata?.cliente === 'string' ? msg.metadata.cliente : undefined;
        await this.sessionManager.recordUserMessage({ channel: msg.channel, userId: msg.userId }, msg.text, cliente ? { cliente } : undefined);
    }

    /**
     * Portão de entrada: deduplica, envia ACK se necessário e enfileira.
     * Retorna imediatamente — o processamento real ocorre em background via ConversationQueueManager.
     */
    async processMessage(msg: NormalizedMessage): Promise<void> {
        // Deduplicate by messageId — Telegram pode re-entregar a mesma atualização.
        // Marca como 'in_flight' na admissão; o estado só vira 'done' ao concluir, e é REMOVIDO
        // em falha para permitir reprocessamento de uma reentrega legítima (achado A3).
        const dedupeKey = msg.messageId ? `${msg.channel}:${msg.messageId}` : null;
        if (dedupeKey) {
            const existing = this.recentMessageIds.get(dedupeKey);
            if (existing) {
                log.warn('duplicate_message_dropped', `messageId=${msg.messageId} status=${existing.status}`, { channel: msg.channel, userId: msg.userId });
                return;
            }
            this.recentMessageIds.set(dedupeKey, { status: 'in_flight', ts: Date.now() });
        }
        // ADR-061: uma pessoa escreveu. O que o sistema reenvia (retomada, mensagens juntadas) não é um uso novo.
        if (msg.metadata?.[MENSAGEM_JA_GRAVADA] !== true) registrarDiaDeUso();
        const markDone = () => { if (dedupeKey) this.recentMessageIds.set(dedupeKey, { status: 'done', ts: Date.now() }); };
        const markFailed = () => { if (dedupeKey) this.recentMessageIds.delete(dedupeKey); };

        const correlationId = crypto.randomUUID();
        const adapter = this.adapters.get(msg.channel);
        // Chave da fila: por canal + usuário — preserva independência entre usuários
        const queueId = composeSessionKey({ channel: msg.channel, userId: msg.userId });

        // S586: "Obrigada" ou "Flamengo" depois de uma fala sobre senha. Antes de qualquer log, a pessoa diz o que é.
        const reenviada = msg.metadata?.[MENSAGEM_JA_GRAVADA] === true;
        const emDuvida = reenviada ? undefined : this.palavrasEmDuvida.get(queueId);
        const resposta = emDuvida ? respostaSobreAPalavra(msg.text) : undefined;
        if (emDuvida) {
            this.palavrasEmDuvida.delete(queueId);
            // A mensagem volta com o contexto vivo da resposta: no painel, o turno da pergunta já terminou.
            if (resposta) msg = { ...emDuvida.msg, messageId: msg.messageId, rawContext: msg.rawContext };
            else if (adapter) await this.responder(adapter, msg, { text: avisoDePalavraDescartada(), format: 'plain' }).catch(() => {});
            log.info('palavra_em_duvida_resolvida', resposta ?? 'descartada', { channel: msg.channel, userId: msg.userId });
        }
        // O contexto é o de quando a palavra chegou: um "sim" depois da janela da fala anterior ainda responde àquela pergunta.
        const contextoDoCofre: ContextoDaEntrada = { ...(resposta && emDuvida ? (resposta === 'senha' ? emDuvida.seSim : emDuvida.seNao) : this.contextoDoCofre(msg)), palavraNaoESenha: reenviada || resposta === 'conversa' };
        const seForSenha = resposta || reenviada ? undefined : this.contextoSeForSenha(msg, contextoDoCofre);
        if (seForSenha && adapter) {
            this.palavrasEmDuvida.set(queueId, { msg, seSim: seForSenha, seNao: contextoDoCofre });
            log.info('palavra_em_duvida', 'pode ser a senha pedida: perguntei à pessoa', { channel: msg.channel, userId: msg.userId });
            try {
                await this.responder(adapter, msg, { text: perguntaSobreAPalavra(), format: 'plain' });
                markDone();
            } catch (e) {
                // Sem a pergunta entregue, a próxima mensagem não seria uma resposta a ela.
                this.palavrasEmDuvida.delete(queueId);
                markFailed();
                log.warn('pergunta_nao_entregue', errorMessage(e), { channel: msg.channel, userId: msg.userId });
            }
            return;
        }

        // ADR-019: antes de qualquer log ou processamento, o valor de uma senha sai do texto e vai para o cofre. Daqui em
        // diante — log, sessão, banco, goal, prompts — circula só o marcador <SEGREDO:nome>. Se o cofre não puder gravar,
        // o valor é removido mesmo assim (nunca segue em claro) e o usuário é avisado.
        let guardados: string[] = [];
        let falhaNoCofre = '';
        try {
            const protegida = protegerEntrada(msg.text, undefined, contextoDoCofre);
            msg = { ...msg, text: protegida.texto };
            guardados = protegida.guardados;
        } catch (e) {
            falhaNoCofre = errorMessage(e);
            let texto = mascararSegredos(msg.text);
            for (const v of detectarSegredos(texto, contextoDoCofre)) texto = texto.split(v).join('<SEGREDO:nao_guardado>');
            msg = { ...msg, text: texto };
        }
        if ((guardados.length > 0 || falhaNoCofre) && adapter) {
            const aviso = falhaNoCofre ? avisoDeFalhaNoCofre(falhaNoCofre) : avisoDeSegredoGuardado(guardados);
            await this.responder(adapter, msg, { text: aviso, format: 'plain' }).catch(() => {});
            log.info('segredo_guardado', `nomes=${guardados.join(',') || '(falha)'}`, { channel: msg.channel, userId: msg.userId });
        }

        log.info('message_received', msg.text.slice(0, 50), {
            channel: msg.channel,
            userId: msg.userId,
            type: msg.type,
            correlationId
        });

        // Comandos de prioridade máxima (ex: /cancelar) bypassam a fila completamente.
        // Executam imediatamente, cancelam a operação em curso e descartam tarefas pendentes.
        if (msg.text.startsWith('/')) {
            const commandName = msg.text.split(' ')[0].toLowerCase();
            const priorityHandler = this.priorityCommandHandlers.get(commandName);
            if (typeof priorityHandler === 'function') {
                const cleared = this.conversationQueues.clearQueue(queueId);
                this.textosEmEspera.delete(queueId); // o que esperava a vez foi descartado junto
                // A falha chega à pessoa: um /cancelar que não funcionou e não avisa deixa a tarefa rodando sem ninguém saber.
                let falhou = false;
                let response: string | null;
                try {
                    response = await priorityHandler(msg);
                } catch (e) {
                    falhou = true;
                    log.error('priority_command_failed', e, `cmd=${commandName}`, { queueId, correlationId });
                    response = `⚠️ Não consegui executar ${commandName}: ${errorMessage(e)}`;
                }
                if (response && adapter) {
                    await this.responder(adapter, msg, { text: response, format: 'plain' })
                        .catch((e) => log.warn('priority_command_reply_failed', errorMessage(e), { queueId, correlationId }));
                }
                if (!falhou) log.info('priority_command_executed', `cmd=${commandName} clearedPending=${cleared}`, { queueId, correlationId });
                markDone(); // comando prioritário concluído — reentrega deve ser tratada como duplicata
                return;
            }
        }

        // Complemento a um Goal já em execução: mensagem de TEXTO comum (não comando, sem
        // anexo) chegando enquanto já existe um goal ativo nesta sessão — desvia para
        // GoalOrchestrator.trySupplementActiveGoal() em vez de enfileirar como um turno
        // totalmente novo (que só começaria a ser processado depois que o goal atual
        // terminasse POR COMPLETO). Ver nota do método lá — GoalExecutionLoop.ts consome isso
        // a cada ciclo e ajusta o raciocínio em andamento, em vez de só responder "aguarde".
        // Anexos (voz/foto/documento) sempre seguem o fluxo normal — não têm pipeline
        // mid-flight equivalente (whisper/vision rodam só no início de um turno).
        if (this.goalOrchestrator && msg.type === 'text' && !msg.text.startsWith('/') && msg.text.trim()) {
            const capturedGoal = this.goalOrchestrator.trySupplementActiveGoal(msg.channel, msg.userId, msg.text);
            // Turno rodando mas goal ainda não criado (extração/roteador/suficiência): o texto fica guardado para o goal
            // desse turno — sem isto ele virava um pedido separado (ver GoalOrchestrator.complementosAntesDoGoal).
            const guardadoNoTurno = !capturedGoal
                && this.goalOrchestrator.guardarComplementoDoTurnoEmAndamento(msg.channel, msg.userId, msg.text);
            if (capturedGoal || guardadoNoTurno) {
                // ADR-050: se um reinício cortar o turno, a retomada recebe também este complemento (VPS, 10/12/2026 19:18).
                try { this.registroDeTurnos?.anotarComplemento?.(msg.channel, msg.userId, msg.text); }
                catch (err) { log.warn('complemento_nao_anotado', errorMessage(err), { queueId, correlationId }); }
                // ADR-045 (achado 2): o complemento é mensagem do usuário como outra qualquer e entra no histórico da
                // conversa. Antes, só o objetivo daquele momento o via; um link mandado assim sumia para os turnos
                // seguintes (VPS, 29/11/2026 23:58). Falha ao gravar não derruba o complemento: o objetivo já o tem.
                // Sem await: gravar pode compactar a conversa (chamada de modelo), e o "Anotado" não espera por isso.
                void this.gravarMensagemDoUsuario(msg).catch(err =>
                    log.warn('complemento_nao_gravado', `${errorMessage(err)}`, { queueId, correlationId }));
                if (adapter) {
                    await this.responder(adapter, msg, { text: '📎 Anotado — vou considerar isso no que já está em andamento.', format: 'plain' }).catch(() => {});
                }
                if (capturedGoal) log.info('message_supplemented_active_goal', `goal=${capturedGoal.id}`, { queueId, correlationId });
                else log.info('message_supplemented_turn_before_goal', 'goal ainda não criado', { queueId, correlationId });
                markDone();
                return;
            }
        }

        // ADR-042 (D3): o pedido novo interrompe já na chegada a conferência em segundo plano da resposta anterior — antes só
        // no começo do run(), depois do classificador de objetivo e do roteador. Depois do desvio acima: complemento de um
        // objetivo em andamento não é pedido novo e não corta a validação dos passos dele. ?.: objetos parciais de teste.
        this.agentLoop?.interromperValidacoesDaConversa?.(msg.userId);

        // Mensagens em sequência viram um turno só (ver `textosEmEspera`): texto comum chegando enquanto outra mensagem de
        // texto ainda espera a vez na fila entra junto com ela, em vez de virar um pedido separado. Anexos e comandos
        // seguem sozinhos e encerram o agrupamento — juntar o que vem depois deles inverteria a ordem da conversa.
        const juntavel = msg.type === 'text' && !msg.text.startsWith('/') && !!msg.text.trim() && !(msg.attachments && msg.attachments.length > 0);
        const emEspera = juntavel ? this.textosEmEspera.get(queueId) : undefined;
        if (emEspera) {
            emEspera.textos.push(msg.text);
            if (pedidoFalado(msg.metadata)) emEspera.fala = true;
            if (adapter) {
                await this.responder(adapter, msg, { text: '📎 Anotado — vai junto com a mensagem anterior, que ainda está na fila.', format: 'plain' }).catch(() => {});
            }
            log.info('message_collected', `juntas=${emEspera.textos.length + 1}`, { queueId, correlationId });
            markDone();
            return;
        }
        if (!juntavel) this.textosEmEspera.delete(queueId);
        const juntadas = { textos: [] as string[], fala: false };

        const result = this.conversationQueues.enqueue(
            queueId,
            async () => {
                try {
                    // A vez chegou: o que se juntou a esta mensagem enquanto ela esperava entra no mesmo turno.
                    if (this.textosEmEspera.get(queueId) === juntadas) this.textosEmEspera.delete(queueId);
                    if (juntadas.textos.length > 0) {
                        msg = { ...msg, text: [msg.text, ...juntadas.textos].join('\n') };
                        // ADR-048: se qualquer mensagem do grupo foi falada, a pessoa vai ouvir a resposta do turno junto.
                        if (juntadas.fala && !pedidoFalado(msg.metadata)) msg = { ...msg, metadata: { ...msg.metadata, modalidade: MODALIDADE_FALA } };
                        log.info('message_collected_turn', `mensagens=${juntadas.textos.length + 1}`, { queueId, correlationId });
                    }
                    await this.processMessageCore(msg, correlationId);
                    markDone();
                    await this.reprocessOrphanedSupplements(msg, queueId, correlationId);
                } catch (err) {
                    // processMessageCore captura seus próprios erros e responde ao usuário no caminho
                    // normal; só chega aqui uma exceção realmente inesperada (sem resposta enviada).
                    // Remover a marca de dedup permite que a reentrega da mesma update seja
                    // reprocessada em vez de descartada silenciosamente (achado A3). NÃO relança: a
                    // task da fila não é aguardada, então um throw viraria unhandledRejection sem
                    // nenhum handler a jusante — o log abaixo é o registro adequado.
                    markFailed();
                    log.error('message_processing_unexpected_error', err instanceof Error ? err : undefined, msg.text.slice(0, 50), { channel: msg.channel, userId: msg.userId, correlationId });
                }
            }
        );

        if ('rejected' in result) {
            markFailed(); // não foi processada — permite reprocessar quando houver capacidade
            log.warn('queue_backpressure', `Rejected message for ${queueId}`, { queueId });
            if (adapter) {
                await this.responder(adapter, msg, {
                        text: '⚠️ Muitas mensagens pendentes nesta conversa.\nAguarde a conclusão das tarefas atuais antes de enviar mais.',
                        format: 'plain'
                    }).catch(() => {});
            }
            return;
        }

        // Envia ACK apenas no primeiro enqueue extra de cada burst
        if (result.sendAck && adapter) {
            await this.responder(adapter, msg, {
                    text: '🧠 Estou concluindo a tarefa anterior.\nSua mensagem já foi adicionada à sequência de processamento. Por favor, aguarde um momento.',
                    format: 'plain',
                    provisoria: true,
                }).catch(() => {});
        }

        // Esperando a vez: as próximas mensagens de texto desta conversa se juntam a esta.
        if (juntavel && result.queued) this.textosEmEspera.set(queueId, juntadas);

        log.debug('message_queued', `queued=${result.queued} position=${result.position}`, { queueId, correlationId });
    }

    /**
     * Roda na fila da conversa um trabalho que não veio de mensagem (o disparo agendado). Fora da fila, dois disparos no mesmo
     * minuto, ou um disparo durante uma conversa, batiam na trava de turno: a tarefa não rodava e a pessoa recebia "Ainda estou
     * processando sua mensagem anterior" sem ter mandado nada (produção, 28/12/2026 11:00). Não espera o fim: `/cancelar` pode
     * tirar da fila o que ainda não começou. Devolve false com a fila cheia.
     */
    enfileirarNaConversa(alvo: { channel: string; userId: string }, trabalho: () => Promise<void>): boolean {
        return !('rejected' in this.conversationQueues.enqueue(composeSessionKey(alvo), trabalho, false));
    }

    /**
     * Rede de segurança para complemento "órfão": um complemento capturado por
     * GoalOrchestrator.trySupplementActiveGoal() só é lido no próximo checkpoint de ciclo do
     * goal (GoalExecutionLoop.ts). Se o goal terminar (completed/failed/abandoned) ANTES desse
     * checkpoint rodar de novo — ex: o usuário mandou o complemento bem quando o goal já estava
     * no último ciclo — o texto ficaria preso para sempre num Map que ninguém mais vai ler.
     * Chamado sempre depois que processMessageCore() resolve (mesma task da fila, então
     * serializado corretamente): olha o goal mais recente da sessão e, se ele acabou de virar
     * terminal com complemento ainda não consumido, reprocessa como se fosse uma mensagem nova
     * — nunca perde silenciosamente o que o usuário mandou.
     *
     * NUNCA deve lançar: é chamado depois de markDone() já ter marcado a mensagem ORIGINAL
     * (msg, não o complemento órfão) como concluída — um erro daqui vazando pro try/catch do
     * chamador chamaria markFailed() e desfaria esse markDone() por engano, arriscando
     * reprocessar msg inteira (side effects duplicados) por causa de uma falha na rede de
     * segurança de uma mensagem totalmente diferente.
     */
    private async reprocessOrphanedSupplements(msg: NormalizedMessage, queueId: string, correlationId: string): Promise<void> {
        try {
            if (!this.goalOrchestrator) return;
            const sessionKey = composeSessionKey({ channel: msg.channel, userId: msg.userId });
            const goalStore = this.goalOrchestrator.getGoalStore();
            const [recentGoal] = goalStore.getRecentBySession(sessionKey, 1);
            const doGoal = recentGoal && goalStore.hasSupplements(recentGoal.id) ? goalStore.consumeSupplements(recentGoal.id) : [];
            // Guardados enquanto o turno não tinha goal e que nenhum goal herdou (o turno virou conversa ou esclarecimento).
            const semGoal = this.goalOrchestrator.consumirComplementosSemGoal(msg.channel, msg.userId);
            const orphaned = [...doGoal, ...semGoal];
            if (orphaned.length === 0) return;

            log.info('orphaned_supplement_reprocessed', `goal=${doGoal.length > 0 ? recentGoal!.id : '(nenhum)'} count=${orphaned.length} sem_goal=${semGoal.length}`, { queueId, correlationId });
            const syntheticMsg: NormalizedMessage = {
                messageId: crypto.randomUUID(),
                channel: msg.channel,
                userId: msg.userId,
                type: 'text',
                text: orphaned.join('\n'),
                // O complemento veio desta mesma conversa: responde pelo contexto da mensagem do turno (o `ctx` do
                // Telegram, o canal do Discord, o jid do WhatsApp, o número do Signal). Antes era um UUID inventado, que
                // só o painel entendia: no Telegram, `ctx.reply` falhava e a resposta ao complemento se perdia (VPS,
                // 01–08/12/2026). No painel, o turno já respondido trata o que chega depois como entrega tardia
                // (WebChannelAdapter.turnosEncerrados), sem sobrescrever a resposta original na Outbox.
                rawContext: msg.rawContext,
                chatId: msg.chatId,
                // ADR-045: cada complemento já foi gravado na conversa quando chegou; reprocessar não grava de novo.
                metadata: { [MENSAGEM_JA_GRAVADA]: true },
            };
            await this.processMessage(syntheticMsg);
        } catch (err) {
            log.error('orphaned_supplement_reprocess_failed', err instanceof Error ? err : undefined, undefined, { queueId, correlationId });
        }
    }

    /**
     * Processamento real da mensagem — executado serialmente pela ConversationQueueManager.
     * Inclui: comandos, mídia (Whisper/vision/docs), AgentLoop, resposta ao usuário.
     */
    private async processMessageCore(msg: NormalizedMessage, correlationId: string): Promise<void> {
        const sessionKey: SessionKey = { channel: msg.channel, userId: msg.userId };
        const typingKey = composeSessionKey(sessionKey);
        const adapter = this.adapters.get(msg.channel);
        let turnoRegistrado = false;

        // Typing indicator só começa quando a tarefa realmente inicia (não durante espera na fila).
        // Sempre "digitando…" — o indicador diz o que o assistente está fazendo (trabalhando na resposta), não o tipo da
        // mensagem que chegou. Antes, áudio recebido virava "gravando voz" (e foto, "enviando foto") pelo atendimento inteiro —
        // 34 minutos de "gravando voz" enquanto ele pesquisava e montava slides (Telegram, 15/10/2026).
        if (adapter?.sendTypingIndicator) {
            this.startTypingIndicator(adapter, msg.rawContext, 'typing', typingKey);
        }

        try {
            // 1. Handle commands
            if (msg.type === 'command' || msg.text.startsWith('/')) {
                const commandName = msg.text.split(' ')[0].toLowerCase();
                const handler = this.commandHandlers.get(commandName);
                if (handler) {
                    const result = await handler(msg);
                    if (result !== null) {
                        if (adapter) {
                            await this.responder(adapter, msg, { text: result, format: 'markdown' });
                        }
                        return;
                    }
                }
                // Comando sem handler registrado — cai para o AgentLoop
            }

            // 2. Handle media attachments (photo, voice, audio, document)
            // O preprocessamento (Whisper, vision, download) ocorre dentro da fila,
            // garantindo que a ordem lógica da conversa seja preservada.
            //
            // Não há mais saída antecipada aqui: o pré-processamento só acrescenta fatos à
            // mensagem — inclusive sobre o que falhou — e o turno SEMPRE segue para o Core, que
            // decide o que responder e em qual idioma (RFC-004, Princípio 2).
            if (msg.attachments && msg.attachments.length > 0) {
                await this.processAttachments(msg, sessionKey);
            }

            // 3. Text processing through AgentLoop
            // ADR-033: `cliente` (informativo, nenhuma decisão depende dele) fica registrado na mensagem da conversa.
            await this.gravarMensagemDoUsuario(msg);
            const startTime = Date.now();
            log.info('processing_start', `User: ${msg.text.slice(0, 80)}`, { channel: msg.channel, userId: msg.userId, correlationId });
            // ADR-050: o turno fica registrado até terminar (finally abaixo). Falha ao registrar não derruba o turno.
            try {
                this.registroDeTurnos?.abrir({
                    correlationId, canal: msg.channel, usuario: msg.userId, conversa: msg.chatId || msg.userId,
                    texto: msg.text, metadata: semCliente(msg.metadata),
                });
                turnoRegistrado = !!this.registroDeTurnos;
            } catch (err) {
                log.warn('turno_nao_registrado', errorMessage(err), { correlationId });
            }

            // Snapshot das últimas mensagens REAIS da sessão (role user/assistant — nunca
            // tool_call/tool_result/checkpoint, ver SessionManager.buildContext), excluindo a
            // mensagem atual (que acabou de ser gravada acima — slice(0,-1) descarta o último
            // elemento). Usado por três consumidores hoje (o 3º é o juiz de suficiência, ADR-015/029): (1) GoalExtractor, pra avaliar se a
            // mensagem atual é resposta a um menu/lista do assistente (uso original, inalterado);
            // (2) UnifiedIntentRouter.llmClassify via ChannelContext.recentMessages, pra
            // classificar mensagens curtas/elípticas ("continue", "isso", "faça") considerando o
            // que o assistente acabou de propor, em vez de classificar o texto isolado
            // (microauditoria de continuidade conversacional, 08/07/2026). Antes só era computado
            // quando GoalOrchestrator estava ativo — agora incondicional, porque o consumidor (2)
            // roda mesmo quando GoalOrchestrator está desativado (AgentLoop direto).
            let recentSessionMessages: Array<{ role: string; content: string }> = [];
            try {
                const { messages: transcriptEntries } = await this.sessionManager.buildContext(sessionKey, '');
                // As mesmas mensagens, pela mesma regra, que o agente recebe (ContextBudget) — antes, as 4 últimas
                // cortadas em 400 caracteres sem aviso: o pedido de uma ementa de 1.584 caracteres terminava em
                // "poderia criar a aula 01" e chegava ao juiz de suficiência sem ele (VPS, 03/11/2026, S468).
                // Complemento órfão reprocessado (ADR-045): o texto já estava gravado antes da resposta do turno anterior,
                // então a última entrada NÃO é a mensagem atual — cortá-la tiraria do contexto essa resposta.
                const atualFoiGravadaAgora = msg.metadata?.[MENSAGEM_JA_GRAVADA] !== true;
                const conversaGravada = transcriptEntries.filter(m => m.role === 'user' || m.role === 'assistant');
                recentSessionMessages = historicoNoOrcamento(
                    (atualFoiGravadaAgora ? conversaGravada.slice(0, -1) : conversaGravada) // sem a mensagem atual
                        .map(m => ({ role: m.role as string, content: m.content })),
                    DEFAULT_BUDGET,
                );
            } catch { /* continua sem contexto */ }

            const channelCtx = {
                channel: msg.channel,
                chatId: msg.chatId || msg.userId,
                userId: msg.userId,
                // ADR-033 §4: `cliente` é só informativo; fica gravado na conversa e não chega a quem decide.
                metadata: semCliente(msg.metadata),
                correlationId,
                recentMessages: recentSessionMessages,
                // ADR-050: o que o turno produz e entrega fica no registro, para a retomada não refazer nem repetir.
                ...(turnoRegistrado ? { registroDoTurno: this.anotadorDoTurno(correlationId) } : {}),
            };

            // Onboarding: primeira instalação — banco vazio, pede nome e apelido uma única vez.
            // Dashboard web é interface do operador (onboarding já concluído via canal principal) — nunca redireciona.
            if (msg.channel !== 'web' && this.onboardingService?.isOnboardingRequired()) {
                const ob = await this.onboardingService.processMessage(msg.userId, msg.text);
                if (adapter) await this.responder(adapter, msg, { text: ob.reply, format: 'markdown' });
                await this.sessionManager.recordAssistantMessage(sessionKey, ob.reply);
                if (!ob.completed) return;
                // completed → cai no agentLoop para a primeira resposta real
            }

            const response = this.goalOrchestrator
                ? await this.goalOrchestrator.process(msg.userId, msg.text, msg.userId, channelCtx, recentSessionMessages)
                : await this.agentLoop.process(msg.userId, msg.text, msg.userId, channelCtx);
            const duration = Date.now() - startTime;

            const responseText = typeof response === 'string' ? response : response.text;
            const responseOptions = typeof response === 'string' ? undefined : response.options;
            const responseResultado = typeof response === 'string' ? undefined : response.resultado;

            log.info('processing_done', `Duration: ${duration}ms`, {
                responseLength: responseText?.length || 0,
                channel: msg.channel,
                correlationId
            });

            // 4. Envia resposta antes de gravar no DB — erro de DB nunca bloqueia o usuário
            // Issue 040/041: alguns adapters (WebChannelAdapter) só sabem quais anexos foram
            // realmente mesclados na entrega DEPOIS de send() resolver (sendDocument/sendVoice
            // chamados durante a execução do goal ficam acumulados dentro do adapter até esse
            // ponto) — captura o retorno pra persistir o mesmo anexo que o usuário recebeu, não
            // só o texto. Adapters que não mesclam nada (Telegram/Discord/WhatsApp/Signal)
            // retornam void — deliveredAttachments fica undefined, comportamento inalterado.
            let deliveredAttachments: NormalizedResponse['attachments'];
            if (adapter) {
                // H1 observabilidade: correlaciona mensagem recebida com resposta enviada
                log.info(`[USER-MESSAGE] message_id=${msg.messageId} session=${composeSessionKey(sessionKey)} correlationId=${correlationId} response_len=${responseText?.length ?? 0} duration_ms=${duration}`);
                const normalizedResponse: NormalizedResponse = {
                    text: responseText || 'Desculpe, não consegui gerar uma resposta.',
                    format: 'markdown',
                    options: responseOptions,
                    ...(responseResultado ? { resultado: responseResultado } : {}),
                };
                const delivered = await this.responder(adapter, msg, normalizedResponse);
                deliveredAttachments = delivered?.attachments;
            }

            // ADR-042: a marca "conferindo" é só para a pessoa; o histórico guarda a resposta sem ela.
            await this.sessionManager.recordAssistantMessage(sessionKey, AgentLoop.semMarcaConferindo(responseText || ''), { model: 'newclaw' }, deliveredAttachments).catch(err => {
                log.error('record_assistant_message_failed', err, 'Failed to persist assistant message; response already sent');
            });

        } catch (error) {
            this.stopTypingIndicator(typingKey);

            const isTimeout = errorMessage(error)?.includes('Timeout') || errorMessage(error)?.includes('abort');
            const userMessage = isTimeout
                ? '⏱️ O modelo demorou mais que o esperado. Tente novamente em alguns instantes.'
                : '⚠️ Erro ao processar mensagem. Tente novamente.';

            log.error('message_processing_failed', error, msg.text.slice(0, 50));
            log.error('error_details', undefined, 'Processing failure details', {
                channel: msg.channel,
                userId: msg.userId,
                correlationId,
                errorMessage: error instanceof Error ? errorMessage(error) : (typeof error === 'object' ? JSON.stringify(error) : String(error)),
                errorStack: error instanceof Error ? error.stack?.split('\n').slice(0, 15).join(' | ') : 'No stack trace'
            });

            if (adapter) {
                await this.responder(adapter, msg, { text: userMessage, format: 'plain' }).catch(() => {});
            }

            // MICROAUDITORIA (continuidade conversacional, 2026-07-08): o caminho de sucesso
            // sempre grava a resposta do assistente na transcript (linha ~457 acima); este
            // catch mandava a mensagem de erro/timeout pro usuário mas NUNCA a persistia. Se o
            // turno seguinte for uma confirmação curta ("sim"), o modelo lê a transcript e vê
            // a pergunta do usuário sem NENHUMA resposta do assistente depois dela — não hávia
            // como saber que o turno anterior tinha falhado (o humano viu o erro; o histórico
            // que o modelo lê, não). Grava a mesma mensagem de erro mostrada ao usuário para
            // que o próximo turno tenha o antecedente correto.
            await this.sessionManager.recordAssistantMessage(sessionKey, userMessage, { model: 'newclaw', status: 'error' }).catch(() => {});
        } finally {
            this.stopTypingIndicator(typingKey);
            if (turnoRegistrado) {
                try { this.registroDeTurnos?.fechar(correlationId); }
                catch (err) { log.warn('turno_nao_fechado', errorMessage(err), { correlationId }); }
            }
        }
    }

    /**
     * Pré-processa TODOS os anexos, registrando na própria mensagem o que foi observado e o que
     * não foi. Não decide, não responde, não encerra o turno — quem faz isso é o Core.
     *
     * RFC-004, Princípio 2 ("ingestão produz fatos, não decisões"). O que existia aqui antes:
     *
     *   - o laço dava `return` no PRIMEIRO anexo processado com sucesso. Doze imagens numa
     *     mensagem viravam uma imagem analisada e onze descartadas em silêncio — sem log, sem
     *     aviso ao usuário, sem nada no texto que indicasse a perda (incidente de 04/08/2026);
     *   - quando um anexo falhava, devolvia uma mensagem PRONTA que o canal enviava crua e
     *     encerrava o turno. Além de o canal decidir pelo Core, a mensagem saía sempre em
     *     português: texto fixo emitido aqui nunca passa por `buildLanguageDirective`, então um
     *     usuário en-US/es-ES recebia erro em pt-BR.
     *
     * A falha agora é um FATO como qualquer outro — vai para `msg.text`, o turno segue, e quem
     * verbaliza (no idioma configurado) é o LLM. Cobertura: S197, S198, S199.
     */
    private async processAttachments(msg: NormalizedMessage, _sessionKey: SessionKey): Promise<void> {
        const attachments = msg.attachments || [];
        if (attachments.length === 0) return;

        const limit = MessageBus.MAX_ATTACHMENTS_PER_MESSAGE;
        const accepted = attachments.slice(0, limit);
        const overflow = attachments.length - accepted.length;

        let processed = 0;
        let failed = 0;

        for (const attachment of accepted) {
            const label = describeAttachment(attachment);
            const handler = this.mediaHandlers.get(attachment.type);

            if (!handler) {
                failed++;
                appendFact(msg, `[ANEXO NÃO PROCESSADO: ${label} — nenhum processador de mídia registrado para este tipo neste canal]`);
                continue;
            }

            try {
                // Contrato do handler (inalterado): null = processou e já anexou o resultado a
                // msg.text; string = motivo da falha, hoje tratado como fato e não como resposta.
                const failureReason = await handler(msg, attachment);
                if (failureReason === null) {
                    processed++;
                } else {
                    failed++;
                    appendFact(msg, `[ANEXO NÃO PROCESSADO: ${label} — ${failureReason}]`);
                }
            } catch (err) {
                // Um anexo que explode não pode derrubar os outros nem a conversa.
                failed++;
                log.error('attachment_handler_threw', err instanceof Error ? err : undefined, `type=${attachment.type}`);
                appendFact(msg, `[ANEXO NÃO PROCESSADO: ${label} — erro inesperado: ${errorMessage(err)}]`);
            }
        }

        if (overflow > 0) {
            // Backpressure explícito, nunca descarte silencioso — mesmo princípio do
            // MAX_PENDING da ConversationQueueManager.
            appendFact(msg, `[${overflow} ANEXO(S) NÃO PROCESSADO(S): o limite é ${limit} por mensagem — peça ao usuário para reenviar os restantes]`);
        }

        log.info(
            'attachments_processed',
            `total=${attachments.length} ok=${processed} falhou=${failed} excedente=${overflow}`,
            { channel: msg.channel, userId: msg.userId },
        );
    }

    /** Baixar arquivo por fileId no canal especificado */
    async downloadFile(channel: ChannelType, fileId: string): Promise<Buffer> {
        const adapter = this.adapters.get(channel);
        if (!adapter?.downloadFile) throw new DownloadRecusado(`O conteúdo do arquivo não chegou pelo canal ${channel}.`);
        return adapter.downloadFile(fileId);
    }

    /** Enviar áudio/voz para um chatId via o adapter do canal */
    async sendVoice(channel: ChannelType, chatId: string, buffer: Buffer, filename?: string): Promise<void> {
        const adapter = this.adapters.get(channel);
        if (!adapter?.sendVoice) {
            // Lança em vez de retornar silenciosamente: um warn+return aqui fazia send_audio.ts
            // acreditar que o áudio foi entregue quando na verdade nenhum canal real o recebeu
            // (achado real: goal marcado completed sem áudio nenhum ter chegado ao usuário).
            throw new Error(`Adapter "${channel}" does not support sendVoice`);
        }
        await adapter.sendVoice(chatId, buffer, filename);
    }

    /** Enviar documento para um chatId via o adapter do canal */
    async sendDocument(channel: ChannelType, chatId: string, buffer: Buffer, filename: string, caption?: string): Promise<void> {
        const adapter = this.adapters.get(channel);
        if (!adapter?.sendDocument) {
            // Lança em vez de retornar silenciosamente: mesma correção já aplicada a sendVoice()
            // acima, replicada aqui (issue 033) — um warn+return fazia send_document.ts acreditar
            // que o documento foi entregue quando nenhum canal real o recebeu.
            throw new Error(`Adapter "${channel}" does not support sendDocument`);
        }
        await adapter.sendDocument(chatId, buffer, filename, caption);
    }

    /** Health check de todos os canais */
    async healthCheck(): Promise<Record<ChannelType, { ok: boolean; details?: string }>> {
        const results: Record<string, { ok: boolean; details?: string }> = {};
        for (const [type, adapter] of this.adapters) {
            results[type] = await adapter.healthCheck();
        }
        return results as Record<ChannelType, { ok: boolean; details?: string }>;
    }

    /** Listar canais registrados */
    listAdapters(): Array<{ channel: ChannelType; name: string; connected: boolean }> {
        return Array.from(this.adapters.entries()).map(([type, adapter]) => ({
            channel: type,
            name: adapter.displayName,
            connected: adapter.isConnected
        }));
    }
}
