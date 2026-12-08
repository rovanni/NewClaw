/**
 * WebChannelAdapter — ChannelAdapter para o Dashboard web (chat em localhost:3090)
 *
 * O MessageBus é fire-and-forget: processMessage() enfileira e retorna; a resposta real
 * chega depois via adapter.send(). O Dashboard, porém, expõe um endpoint HTTP request/response
 * (POST /api/chat). Este adapter faz a ponte: cada requisição HTTP registra um "pending"
 * por requestId antes de chamar messageBus.processMessage(); send() resolve esse pending
 * quando a resposta chega, permitindo à rota apenas dar `await`.
 *
 * Não há conexão externa a manter (start/stop são no-ops) — o "canal" é a própria requisição HTTP.
 *
 * ── Anexos (send_document / send_audio) ─────────────────────────────────────────────
 * Telegram e Discord entregam anexos via push imediato (a tool manda o arquivo assim que
 * é gerado, no meio do turno). O canal web não tem "push" — só existe UM round-trip HTTP
 * por turno, resolvido pela resposta final de texto (send()). Por isso sendDocument()/
 * sendVoice() aqui NÃO enviam nada sozinhos: acumulam o anexo no pending da sessão (por
 * chatId, que é o mesmo id usado por send_document.setContext) e send() funde esses
 * anexos acumulados na NormalizedResponse final antes de resolver a promise pendente.
 * Isso cobre inclusive o caso comum de deferSendDocument (GoalExecutionLoop adia o
 * send_document pro fim do goal) — o anexo chega perto do texto final de qualquer forma.
 *
 * ── Entrega órfã (texto, anexos, áudio) ─────────────────────────────────────────────
 * O ciclo de vida do Goal e o ciclo de vida da requisição HTTP são independentes: um Goal
 * pode legitimamente levar mais tempo que o teto de espera do HTTP (AGENT_RESPONSE_TIMEOUT_MS
 * em chat.ts) — ele continua rodando em background (fire-and-forget, ver MessageBus.
 * processMessage) mesmo depois do `pending` daquela requisição já ter expirado. Quando isso
 * acontece, `send()`/`sendDocument()`/`sendVoice()` não têm mais nenhum `pending` vivo pra
 * resolver. Em vez de descartar o resultado (perda silenciosa, reproduzida ao vivo em
 * 10-11/07/2026 com o texto final de um goal de .pptx sendo jogado fora depois de 21min),
 * TODA entrega sem `pending` — texto, anexos de documento, áudio — cai numa única fila
 * `orphanedDeliveries` por chatId, e é entregue (mesclada) automaticamente na resposta da
 * PRÓXIMA mensagem dessa mesma sessão, qualquer que seja o assunto dela. Um único mecanismo
 * cobre os dois casos que antes eram tratados de formas diferentes (anexo tinha fallback,
 * texto não tinha nenhum).
 *
 * ── Anexo acumulado ANTES do timeout (gap fechado em 26/07/2026) ────────────────────
 * O caso acima cobre sendDocument()/send() chamados DEPOIS que o timeout já disparou. Havia
 * uma lacuna diferente: send_document chamado enquanto o `pending` AINDA estava vivo (goal
 * em andamento, dentro do teto de 10min) acumulava o buffer em `p.attachments` — mas se o
 * MESMO goal só terminasse (e chamasse send() com o texto final) depois que o timeout já
 * tivesse disparado, o `pending` inteiro — junto com `p.attachments`, que já tinha o arquivo
 * pronto — era descartado no callback do timer, sem que ninguém olhasse seu conteúdo. Perda
 * real reproduzida ao vivo em 26/07/2026: send_document de um aula.pptx teve sucesso ~4min
 * após a requisição (bem dentro do teto de 10min), mas o goal só terminou ~8min depois disso
 * — quando send() finalmente rodou, o texto "arquivo entregue com sucesso" virou entrega órfã
 * (mergeOrphaned, ver acima) normalmente, mas o anexo já tinha sumido junto com o `pending`
 * expirado. Fix: o callback do timeout agora resgata `p.attachments` (se houver) e os enfileira
 * como entrega órfã imediatamente, antes de descartar o `pending` — mesmo mecanismo de sempre,
 * só chamado um passo mais cedo.
 */
import { ChannelAdapter, ChannelType, NormalizedResponse, ResponseAttachment } from './ChannelAdapter';
import type { WorkflowCallbackFn } from '../loop/WorkflowTypes';
import { createLogger } from '../shared/AppLogger';

const log = createLogger('WebChannelAdapter');
// Limite de sessões com entrega órfã acumulada — proteção contra crescimento sem fim caso
// uma sessão nunca mais mande mensagem. Mesma ordem de grandeza do que uma instalação
// local/pequena de VPS suportaria sem preocupação de memória.
const MAX_ORPHANED_SESSIONS = 200;
// Limite de entregas órfãs acumuladas POR sessão — evita que uma única sessão que nunca
// retorna acumule memória sem limite (ex.: goal que chama send_document repetidas vezes
// enquanto está órfão). Descarta a mais antiga dessa sessão ao estourar, mantendo as mais
// recentes — mesma política de eviction usada no cap global acima.
const MAX_ORPHANED_DELIVERIES_PER_SESSION = 10;
// Tempo que o adapter lembra qual chatId pertencia a um requestId que já estourou o timeout
// de waitForResponse — precisa sobreviver o suficiente pra que, quando o Goal finalmente
// terminar (fire-and-forget, sem relação com esse timeout), send() ainda saiba pra qual
// sessão rotear a entrega órfã. TTL generoso só para não vazar caso o Goal nunca chame
// send() de volta (ex.: trava numa exceção não tratada em algum outro ponto).
const TIMED_OUT_REQUEST_TTL_MS = 30 * 60_000;

interface PendingRequest {
    resolve: (response: NormalizedResponse) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
    chatId: string;
    attachments: ResponseAttachment[];
}

interface TimedOutRequest {
    chatId: string;
    cleanupTimer: NodeJS.Timeout;
}

/** Turno que já saiu da espera (assíncrona ou síncrona): a conversa dele e se o cliente já recebeu a resposta final. */
interface TurnoEncerrado {
    chatId: string;
    respondido: boolean;
    cleanupTimer: NodeJS.Timeout;
}

/** ADR-033 §3: quantos relatos de progresso por conversa o contrato do turno devolve. */
const MAX_RELATOS = 20;

export class WebChannelAdapter implements ChannelAdapter {
    readonly channelType: ChannelType = 'web';
    readonly displayName: string = 'Web Dashboard';
    readonly isConnected: boolean = true;

    /**
     * Mesma closure que Telegram/Discord/WhatsApp/Signal recebem de
     * `AgentController.createWorkflowCallback()` — aprovar/rejeitar uma ação perigosa é o mesmo
     * fluxo em todo canal. A diferença é só de onde vem o clique: os outros quatro reconhecem o
     * padrão de texto `auth:<approve|reject>:<txnId>` do botão inline da plataforma; aqui quem
     * dispara é uma rota HTTP do Dashboard (`POST /api/chat/auth-decision`), porque o canal web
     * não tem botão de plataforma. Nenhuma lógica de autorização vive neste adapter.
     */
    workflowCallback?: WorkflowCallbackFn;

    private pending: Map<string, PendingRequest> = new Map();
    // Requisições cujo waitForResponse já expirou, mas cujo Goal correspondente pode ainda
    // terminar e chamar send()/sendDocument()/sendVoice() depois — ver nota de classe.
    private timedOutRequests: Map<string, TimedOutRequest> = new Map();
    // Entregas (texto + anexos) sem requisição HTTP viva pra receber — guardadas por chatId e
    // mescladas na PRÓXIMA resposta dessa mesma sessão. Cobre os clientes do canal web (painel e integrações
    // opcionais pelo contrato do turno), que não têm um canal próprio para entregas assíncronas.
    private orphanedDeliveries: Map<string, NormalizedResponse[]> = new Map();
    // ADR-027: o ÚLTIMO relato de progresso de cada conversa (sendToChat com `progresso`). Não é entrega: o painel o lê
    // pelo mesmo polling do turno (GET /api/chat/active) e ele some quando a resposta final sai. Antes caía em
    // orphanedDeliveries e só aparecia colado na resposta final (teste real, 23/10/2026: 10 relatos de uma vez, no fim).
    // ADR-033 §3: guarda os últimos MAX_RELATOS (do mais antigo ao mais novo); os que saem são contados em `omitidos`.
    private relatosPorConversa: Map<string, { relatos: Array<{ texto: string; em: number }>; omitidos: number }> = new Map();

    /** O último relato de progresso desta conversa, enquanto o trabalho dela roda; undefined se não há. */
    public progressoAtual(chatId: string): { texto: string; em: number } | undefined {
        const r = this.relatosPorConversa.get(chatId);
        return r?.relatos[r.relatos.length - 1];
    }

    /** ADR-033 §3: os últimos relatos desta conversa e quantos mais antigos saíram; undefined se não há. */
    public relatosDaConversa(chatId: string): { relatos: Array<{ texto: string; em: number }>; omitidos: number } | undefined {
        const r = this.relatosPorConversa.get(chatId);
        return r ? { relatos: [...r.relatos], omitidos: r.omitidos } : undefined;
    }

    private outbox: Map<string, NormalizedResponse> = new Map();

    // Turnos que já saíram da espera. O complemento reprocessado depois do turno (MessageBus.reprocessOrphanedSupplements)
    // responde pelo mesmo requestId da mensagem do turno. Depois que o cliente recebeu a resposta final (leu a Outbox ou
    // a requisição síncrona foi resolvida), o que chega por esse requestId é entrega tardia da conversa: ninguém mais lê
    // aquela Outbox. Antes disso, a Outbox junta as respostas em vez de sobrescrever (ver storeOutbox).
    private turnosEncerrados: Map<string, TurnoEncerrado> = new Map();

    private lembrarTurno(requestId: string, chatId: string, respondido: boolean): void {
        const atual = this.turnosEncerrados.get(requestId);
        if (atual) clearTimeout(atual.cleanupTimer);
        const cleanupTimer = setTimeout(() => this.turnosEncerrados.delete(requestId), TIMED_OUT_REQUEST_TTL_MS);
        cleanupTimer.unref?.();
        this.turnosEncerrados.set(requestId, { chatId, respondido: (atual?.respondido ?? false) || respondido, cleanupTimer });
    }

    /**
     * Guarda a resposta do turno até o cliente buscá-la. Se já há uma resposta não provisória esperando, a nova não a apaga:
     * um aviso de fila (`provisoria`) é descartado, e outra resposta é juntada a ela. Antes, a última sobrescrevia: o aviso
     * de "segredo guardado" ou a resposta do turno sumia sob a mensagem seguinte enviada pelo mesmo requestId.
     */
    public storeOutbox(turnId: string, response: NormalizedResponse): void {
        const anterior = this.outbox.get(turnId);
        if (anterior && !anterior.provisoria) {
            if (response.provisoria) {
                log.info('aviso_de_fila_descartado', `turnId=${turnId} motivo=resposta_do_turno_ainda_nao_lida`);
                return;
            }
            const textos = [anterior.text, response.text].filter(t => !!t && t.trim().length > 0);
            const anexos = [...(anterior.attachments ?? []), ...(response.attachments ?? [])];
            const opcoes = [...(anterior.options ?? []), ...(response.options ?? [])];
            response = {
                ...response,
                text: textos.join('\n\n'),
                attachments: anexos.length > 0 ? anexos : undefined,
                options: opcoes.length > 0 ? opcoes : undefined,
                ...(response.resultado ?? anterior.resultado ? { resultado: response.resultado ?? anterior.resultado } : {}),
            };
        }
        this.outbox.set(turnId, response);
    }

    public consumeOutbox(turnId: string): NormalizedResponse | undefined {
        const response = this.outbox.get(turnId);
        if (response) {
            this.outbox.delete(turnId);
            const turno = this.turnosEncerrados.get(turnId);
            if (turno && !response.provisoria) this.lembrarTurno(turnId, turno.chatId, true);
        }
        return response;
    }

    private asyncTurns: Map<string, { chatId: string, attachments: ResponseAttachment[] }> = new Map();

    public registerAsyncTurn(turnId: string, chatId: string): void {
        this.asyncTurns.set(turnId, { chatId, attachments: [] });
    }

    /**
     * S226: um turno fica registrado aqui desde o instante em que `POST /api/chat` é aceito
     * (`registerAsyncTurn`, antes até da mensagem chegar ao GoalExtractor) até `send()` resolvê-lo
     * (delete logo antes de `storeOutbox` — ver `send()`). Cobre exatamente a janela em que
     * `activeTurns`/`GoalStore` ainda não têm nada rastreável para este turno (classificação em
     * andamento, goal ainda não criado) — o sinal que faltava para `/api/chat/active` distinguir
     * "recém-começou" de "não há nada acontecendo".
     */
    public hasPendingAsyncTurn(turnId: string): boolean {
        return this.asyncTurns.has(turnId);
    }

    private findAsyncTurnByChatId(chatId: string): { chatId: string, attachments: ResponseAttachment[] } | undefined {
        let match: { chatId: string, attachments: ResponseAttachment[] } | undefined;
        for (const a of this.asyncTurns.values()) {
            if (a.chatId === chatId) match = a;
        }
        return match;
    }

    async start(): Promise<void> { /* sem conexão externa a iniciar */ }

    async stop(): Promise<void> {
        for (const [, p] of this.pending) {
            clearTimeout(p.timer);
            p.reject(new Error('WebChannelAdapter stopped'));
        }
        this.pending.clear();
        this.asyncTurns.clear();
        for (const [, t] of this.timedOutRequests) clearTimeout(t.cleanupTimer);
        this.timedOutRequests.clear();
        for (const [, t] of this.turnosEncerrados) clearTimeout(t.cleanupTimer);
        this.turnosEncerrados.clear();
        this.orphanedDeliveries.clear();
        this.relatosPorConversa.clear();
    }

    async healthCheck(): Promise<{ ok: boolean; details?: string }> {
        return { ok: true, details: `${this.pending.size} requisição(ões) pendente(s)` };
    }

    /**
     * Aguarda a resposta do MessageBus para uma requisição HTTP específica (rawContext=requestId).
     * Resolve no primeiro send() recebido. Caso o MessageBus dispare um ACK de fila ocupada
     * (duas mensagens simultâneas na mesma sessão) antes da resposta final, o round-trip HTTP
     * retorna o ACK; a resposta final segue sendo persistida na conversa normalmente.
     *
     * chatId (mesmo valor de NormalizedMessage.chatId/sessionId) é guardado no pending para
     * que sendDocument()/sendVoice() — chamados por chatId, não por requestId — encontrem a
     * requisição HTTP em aberto certa e acumulem o anexo nela.
     *
     * Se o timeout disparar antes do Goal terminar, o chatId é preservado em
     * `timedOutRequests` (ver nota de classe) — o Goal não é cancelado, só a esperança de
     * entrega síncrona é.
     */
    waitForResponse(requestId: string, chatId: string, timeoutMs: number): Promise<NormalizedResponse> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const timedOutPending = this.pending.get(requestId);
                this.pending.delete(requestId);
                const cleanupTimer = setTimeout(() => this.timedOutRequests.delete(requestId), TIMED_OUT_REQUEST_TTL_MS);
                cleanupTimer.unref?.();
                this.timedOutRequests.set(requestId, { chatId, cleanupTimer });
                // Anexos já acumulados via sendDocument()/sendVoice() ANTES deste timeout (tool
                // chamada no meio de um goal ainda em execução) não podem se perder junto com o
                // `pending` acima — ver nota de classe "Anexo acumulado ANTES do timeout".
                if (timedOutPending && timedOutPending.attachments.length > 0) {
                    this.queueOrphaned(chatId, { text: '', format: 'plain', attachments: timedOutPending.attachments });
                }
                reject(new Error('Timeout aguardando resposta do agente'));
            }, timeoutMs);
            this.pending.set(requestId, { resolve, reject, timer, chatId, attachments: [] });
        });
    }

    async send(response: NormalizedResponse, context: unknown): Promise<NormalizedResponse | void> {
        const requestId = typeof context === 'string' ? context : String(context);

        // Turno cuja resposta final o cliente já recebeu: o que chega depois por ele é entrega tardia da conversa.
        const encerrado = this.turnosEncerrados.get(requestId);
        if (encerrado?.respondido) {
            if (response.provisoria) {
                // Aviso de fila para um turno já respondido: não há espera a avisar, e a resposta que vem depois chega.
                log.info('aviso_de_fila_de_turno_respondido', `chatId=${encerrado.chatId} requestId=${requestId}`);
                return response;
            }
            this.queueOrphaned(encerrado.chatId, response);
            log.info('response_queued_orphaned', `chatId=${encerrado.chatId} requestId=${requestId} reason=turno_ja_respondido has_attachments=${(response.attachments?.length ?? 0) > 0}`);
            return response;
        }

        // Fluxo Assíncrono (Incremento 2)
        const a = this.asyncTurns.get(requestId);
        if (a) {
            this.asyncTurns.delete(requestId);
            const withTurnAttachments: NormalizedResponse = a.attachments.length > 0
                ? { ...response, attachments: [...(response.attachments ?? []), ...a.attachments] }
                : response;
            const final = this.mergeOrphaned(a.chatId, withTurnAttachments);
            this.lembrarTurno(requestId, a.chatId, false);   // respondido só quando o cliente ler a Outbox
            this.storeOutbox(requestId, final);
            return final;
        }

        // Fluxo Síncrono (Original / Auth-decision)
        const p = this.pending.get(requestId);
        if (p) {
            clearTimeout(p.timer);
            this.pending.delete(requestId);
            const withTurnAttachments: NormalizedResponse = p.attachments.length > 0
                ? { ...response, attachments: [...(response.attachments ?? []), ...p.attachments] }
                : response;
            const final = this.mergeOrphaned(p.chatId, withTurnAttachments);
            this.lembrarTurno(requestId, p.chatId, !final.provisoria);
            p.resolve(final);
            return final;
        }

        // Se timeout do fluxo síncrono (orphaned deliveries)
        const timedOut = this.timedOutRequests.get(requestId);
        if (timedOut) {
            this.handleOrphanedSend(requestId, response);
            return response;
        }

        // Caso 6: sem conexão HTTP original. A resposta ainda deve chegar à Outbox. É também o caminho de toda resposta do
        // turno depois da primeira (aviso de fila, aviso de segredo guardado), enquanto o cliente não leu a Outbox.
        this.storeOutbox(requestId, response);
        return response;
    }

    /**
     * send() sem pending vivo: ou a requisição nunca existiu neste adapter (canal errado —
     * não deveria acontecer em uso normal), ou o waitForResponse dela já estourou o timeout
     * e o Goal só terminou depois (ver nota de classe). Nesse segundo caso, a resposta inteira
     * — texto e anexos — vira uma entrega órfã em vez de ser descartada.
     */
    private handleOrphanedSend(requestId: string, response: NormalizedResponse): void {
        const timedOut = this.timedOutRequests.get(requestId);
        if (!timedOut) {
            log.warn('send_no_pending', `Nenhuma requisição HTTP pendente nem registro de timeout para requestId=${requestId} — resposta descartada`);
            return;
        }
        clearTimeout(timedOut.cleanupTimer);
        this.timedOutRequests.delete(requestId);
        // A requisição HTTP já desistiu: o que vier depois por este requestId também é entrega tardia.
        this.lembrarTurno(requestId, timedOut.chatId, !response.provisoria);
        // A resposta final desta conversa chegou (atrasada): o relato de andamento deixa de valer, como em mergeOrphaned.
        this.relatosPorConversa.delete(timedOut.chatId);
        this.queueOrphaned(timedOut.chatId, response);
        log.info(
            'response_queued_orphaned',
            `chatId=${timedOut.chatId} requestId=${requestId} reason=http_wait_already_timed_out has_attachments=${(response.attachments?.length ?? 0) > 0}`
        );
    }

    /** Acumula uma entrega (texto e/ou anexos) sem HTTP pendente, respeitando os caps de memória. */
    /**
     * Mensagem iniciada pelo sistema, sem requisição HTTP viva (ex.: o aviso "aprendi algo novo" — ADR-017). O canal web não tem
     * push: vira uma entrega órfã da sessão e chega mesclada na próxima resposta, o mesmo caminho das respostas atrasadas.
     */
    async sendToChat(chatId: string, response: NormalizedResponse): Promise<void> {
        // ADR-027: relato de progresso é lido pelo polling do turno — não entra na fila de entregas.
        if (response.progresso) {
            const r = this.relatosPorConversa.get(chatId) ?? { relatos: [], omitidos: 0 };
            r.relatos.push({ texto: response.text, em: Date.now() });
            if (r.relatos.length > MAX_RELATOS) { r.relatos.shift(); r.omitidos++; }
            this.relatosPorConversa.set(chatId, r);
            return;
        }
        this.queueOrphaned(chatId, response);
    }

    private queueOrphaned(chatId: string, response: NormalizedResponse): void {
        let list = this.orphanedDeliveries.get(chatId);
        if (!list) {
            if (this.orphanedDeliveries.size >= MAX_ORPHANED_SESSIONS) {
                const oldestChatId = this.orphanedDeliveries.keys().next().value;
                if (oldestChatId !== undefined) this.orphanedDeliveries.delete(oldestChatId);
            }
            list = [];
            this.orphanedDeliveries.set(chatId, list);
        }
        if (list.length >= MAX_ORPHANED_DELIVERIES_PER_SESSION) {
            list.shift();
        }
        list.push(response);
    }

    /**
     * Antes de resolver uma resposta normal, verifica se essa sessão tem entregas órfãs
     * acumuladas e as funde — texto concatenado (com separador visível) e anexos anexados.
     * Consome a fila (delete) para nunca reentregar a mesma entrega órfã duas vezes.
     */
    private mergeOrphaned(chatId: string, response: NormalizedResponse): NormalizedResponse {
        // A resposta final desta conversa está saindo: os relatos de andamento deixam de valer. O aviso de fila
        // (`provisoria`) não é a resposta final: o trabalho em curso continua e os relatos ficam.
        if (!response.provisoria) this.relatosPorConversa.delete(chatId);
        const queued = this.orphanedDeliveries.get(chatId);
        if (!queued || queued.length === 0) return response;
        this.orphanedDeliveries.delete(chatId);
        log.info('orphaned_deliveries_merged', `chatId=${chatId} count=${queued.length}`);

        const orphanedTexts = queued.map(r => r.text).filter((t): t is string => !!t && t.trim().length > 0);
        const orphanedAttachments = queued.flatMap(r => r.attachments ?? []);
        const orphanedOptions = queued.flatMap(r => r.options ?? []);

        const text = orphanedTexts.length > 0
            ? `📎 *Entrega pendente de uma tarefa anterior:*\n${orphanedTexts.join('\n\n')}\n\n---\n\n${response.text}`
            : response.text;

        return {
            ...response,
            text,
            attachments: orphanedAttachments.length > 0 ? [...(response.attachments ?? []), ...orphanedAttachments] : response.attachments,
            options: orphanedOptions.length > 0 ? [...(response.options ?? []), ...orphanedOptions] : response.options,
        };
    }

    /** Encontra o pending mais recente para um chatId — usado por sendDocument/sendVoice. */
    private findPendingByChatId(chatId: string): PendingRequest | undefined {
        let match: PendingRequest | undefined;
        for (const p of this.pending.values()) {
            if (p.chatId === chatId) match = p; // mais recente vence (Map preserva ordem de inserção)
        }
        return match;
    }

    /** Acumula um documento para entrega junto da resposta final de texto (ver nota de classe). */
    async sendDocument(chatId: string, buffer: Buffer, filename: string, _caption?: string): Promise<void> {
        const p = this.findPendingByChatId(chatId);
        if (p) {
            p.attachments.push({ type: 'document', data: buffer, fileName: filename });
            return;
        }
        
        const a = this.findAsyncTurnByChatId(chatId);
        if (a) {
            a.attachments.push({ type: 'document', data: buffer, fileName: filename });
            return;
        }
            // Canal web puro (dashboard) não tem polling — guarda o anexo pra entregar assim
            // que a mesma sessão mandar a próxima mensagem (ver mergeOrphaned), em vez de
            // descartar.
            this.queueOrphaned(chatId, { text: '', format: 'plain', attachments: [{ type: 'document', data: buffer, fileName: filename }] });
            log.info('send_document_queued_orphaned', `chatId=${chatId} filename=${filename} sem HTTP pendente — entrega adiada pra próxima mensagem da sessão`);
    }

    /** Acumula um áudio/voz para entrega junto da resposta final de texto (ver nota de classe). */
    async sendVoice(chatId: string, buffer: Buffer, filename: string = 'voice.ogg'): Promise<void> {
        const p = this.findPendingByChatId(chatId);
        if (p) {
            p.attachments.push({ type: 'audio', data: buffer, fileName: filename });
            return;
        }

        const a = this.findAsyncTurnByChatId(chatId);
        if (a) {
            a.attachments.push({ type: 'audio', data: buffer, fileName: filename });
            return;
        }

        // Mesma política de sendDocument (generalização, ver nota de classe): antes lançava
        // exceção para evitar falso-sucesso, mas isso descartava o áudio pra sempre mesmo já
        // pronto — agora fica em espera e é entregue na próxima mensagem da mesma sessão.
        this.queueOrphaned(chatId, { text: '', format: 'plain', attachments: [{ type: 'audio', data: buffer, fileName: filename }] });
        log.info('send_voice_queued_orphaned', `chatId=${chatId} filename=${filename} sem HTTP pendente — entrega adiada pra próxima mensagem da sessão`);
    }
}
