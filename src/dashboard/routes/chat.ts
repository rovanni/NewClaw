import { Router, Request, Response } from 'express';
import multer from 'multer';
import crypto from 'crypto';
import { errorMessage } from '../../shared/errors';
import { createLogger } from '../../shared/AppLogger';
import { TrabalhoSemResposta } from '../../channels/WebChannelAdapter';
import { DashboardContext } from './types';
import type { ChannelAttachment, NormalizedMessage } from '../../channels/ChannelAdapter';
import { MODALIDADE_FALA, mimeTypeForFile, serializeAttachment } from '../../channels/ChannelAdapter';
import { MessageBus } from '../../channels/MessageBus';
import { ToolRegistry } from '../../core/ToolRegistry';
import { comandoParaOCartao } from '../../loop/AuthorizationManager';
import { VERSAO_DO_CONTRATO, projetarTrabalho, revisaoDoTrabalho, clienteValido, modeloQueRespondeu } from '../../shared/contratoDoTurno';
import { composeSessionKey, parseSessionKey } from '../../session/SessionKeyFactory';
import type { Goal } from '../../loop/GoalTypes';

// Reexportados para não quebrar call sites externos (ex: S14 test) — implementação real mora em
// channels/ChannelAdapter.ts desde a issue 040/041 (ver comentário lá: Core também precisa desta
// serialização pra persistir anexos entregues, e Core não pode importar de dashboard/).
export { mimeTypeForFile, serializeAttachment };

/**
 * Versão do contrato público do turno (`docs/CONTRATO_DO_TURNO.md`) que as rotas deste arquivo cumprem — anunciada em
 * `GET /api/status` → `status.contracts.turn`. Mudança incompatível nas rotas abaixo (campo removido, status ou fase com outro
 * significado) exige subir este número junto com o documento e o teste de conformidade S457; campo novo não exige. O cliente
 * público (`public/turn-client.js`) declara a mesma versão, e o S457 confere que as duas coincidem.
 */
export const TURN_CONTRACT_VERSION = VERSAO_DO_CONTRATO;

const log = createLogger('ChatRoutes');

/**
 * O que o painel recebe quando a decisão falha. O erro cru (caminho da máquina, SQL, pilha) vai só para o log. A ação pode já ter
 * rodado quando a falha aconteceu, e o texto diz isso. `code` é o que a tela traduz.
 */
const FALHA_NA_DECISAO = {
    sem_resposta: 'O trabalho terminou sem produzir resposta.',
    erro_interno: 'Um erro interno interrompeu esta ação. Ela pode ter sido executada, inteira ou em parte: confira antes de repetir. O detalhe está no log do NewClaw.',
} as const;

const chatRateLimit = new Map<string, number[]>();
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 10;

// A decisão de aprovação responde na própria requisição e espera o trabalho aprovado acabar, dure o que durar (ADR-027). Uma
// conexão muda por minutos é derrubada por navegador ou proxy: enquanto espera, sai um espaço em branco, que o JSON aceita.
const SINAL_DE_VIDA_MS = 30_000;

// Middleware multipart isolado desta rota — não substitui nem afeta o express.json() global
// usado pelas demais rotas do dashboard.
//
// O teto de arquivos é o MESMO da ingestão (MessageBus.MAX_ATTACHMENTS_PER_MESSAGE): aceitar aqui
// mais do que o Core processa só produziria upload desperdiçado e anexo virando fato de excedente.
// Antes eram dois números literais independentes — 5 aqui e 5 na interface — que podiam divergir
// numa edição e ninguém perceberia (RFC-004, Correção 5).
export const MAX_UPLOAD_FILES = MessageBus.MAX_ATTACHMENTS_PER_MESSAGE;
// Mesma autoridade única de MAX_UPLOAD_FILES acima (issue 032) — antes era um literal 20MB próprio
// deste arquivo; agora é o mesmo teto que agentMediaHandlers.ts aplica a QUALQUER canal que entregue
// bytes inline via attachment.data, não uma política exclusiva do upload HTTP do Dashboard.
export const MAX_UPLOAD_BYTES = MessageBus.MAX_ATTACHMENT_BYTES;

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_UPLOAD_FILES },
    // O navegador manda o nome do arquivo em UTF-8; o padrão do multer é latin1, e "Canção.mp3" chegava como "CanÃ§Ã£o.mp3".
    defParamCharset: 'utf8',
});

/**
 * Envolve o multer para que uma recusa vire JSON com código estável, e não a página HTML de erro
 * padrão do Express.
 *
 * O que acontecia antes: enviar mais arquivos que o limite produzia `HTTP 500` com corpo
 * `<!DOCTYPE html>…MulterError: Too many files…`. A interface faz `res.json()` nessa resposta,
 * o parse explode e o usuário vê "Unexpected token '<'" — mensagem sem nenhuma relação com o que
 * ele fez. O código (`too_many_files`) é traduzido no cliente, nos três idiomas; o backend não
 * emite texto de usuário, que sairia sempre em português.
 */
export function uploadFiles(req: Request, res: Response, next: (err?: unknown) => void): void {
    upload.array('files', MAX_UPLOAD_FILES)(req, res, (err: unknown) => {
        if (err instanceof multer.MulterError) {
            const code = err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE'
                ? 'too_many_files'
                : err.code === 'LIMIT_FILE_SIZE' ? 'file_too_large' : 'upload_failed';
            res.status(400).json({
                success: false,
                error: code,
                max: MAX_UPLOAD_FILES,
                maxBytes: MAX_UPLOAD_BYTES,
            });
            return;
        }
        if (err) {
            res.status(400).json({ success: false, error: 'upload_failed' });
            return;
        }
        next();
    });
}

function classifyAttachmentType(mimeType: string): ChannelAttachment['type'] {
    if (mimeType.startsWith('image/')) return 'photo';
    if (mimeType.startsWith('audio/')) return 'audio';
    if (mimeType.startsWith('video/')) return 'video';
    return 'document';
}

export function createChatRouter(ctx: DashboardContext): Router {
    const router = Router();

    /**
     * Conversas processando agora — GET /api/chat/active.
     *
     * A interface consulta isto ao carregar para restaurar o indicador de progresso e o botão de
     * parar. Sem isso, o estado "processando" existia só na aba que enviou a mensagem: recarregar
     * a página, trocar de tela ou reiniciar o servidor deixava o usuário sem indicação nenhuma e
     * sem como interromper, com o turno seguindo em execução e o modelo ocupando a GPU.
     *
     * Leitura de memória, sem I/O: pode ser chamado no polling do dashboard.
     */
    router.get('/active', (_req: Request, res: Response) => {
        const controller = ctx.controller as unknown as {
            agentLoop?: { getActiveTurns?: () => Array<{ conversationId: string; elapsedMs: number }> };
            goalOrchestrator?: {
                getActiveGoals?: () => Array<{ id: string; sessionKey: string; status: string; createdAt: number }>;
                getAprovacoesEmAndamento?: () => Array<{ conversationId: string; elapsedMs: number }>;
            };
        };

        const active: Array<{ conversationId: string; elapsedMs: number; kind: 'turn' | 'goal'; status?: string }> = [];
        const now = Date.now();
        const activeGoals = controller?.goalOrchestrator?.getActiveGoals?.() ?? [];
        // O tempo que a interface mostra ("já faz N min") é o da ESPERA do usuário. Durante um goal, cada
        // passo é um turno novo do AgentLoop cujo `elapsedMs` recomeça do zero; mostrar só o do turno fazia a
        // tela dizer "2 min" depois de 1 hora (issue 048, achado no navegador em 26/09/2026). Quando há um
        // goal para a MESMA conversa, vale o maior dos dois: a idade do goal.
        const goalAgeByConversation = new Map<string, number>();
        for (const g of activeGoals) {
            if (g.status === 'blocked') continue; // parado esperando decisão: não é espera em andamento (ver abaixo)
            const goalConversationId = (g.sessionKey ?? '').split(':').pop() || g.id;
            const age = g.createdAt ? now - g.createdAt : 0;
            goalAgeByConversation.set(goalConversationId, Math.max(goalAgeByConversation.get(goalConversationId) ?? 0, age));
        }
        for (const t of controller?.agentLoop?.getActiveTurns?.() ?? []) {
            active.push({ ...t, elapsedMs: Math.max(t.elapsedMs, goalAgeByConversation.get(t.conversationId) ?? 0), kind: 'turn' });
        }

        // Goals TAMBÉM contam, e são o caso que mais demora: uma pergunta pode ser roteada para o
        // GoalOrchestrator em vez do AgentLoop, e aí `activeTurns` fica vazio enquanto o trabalho
        // continua por minutos. Foi exatamente o que aconteceu em 02/08/2026 (route=goal, 189s de
        // execução) — olhar só os turnos deixaria a tela dizendo "ocioso" com o goal rodando.
        for (const g of activeGoals) {
            // sessionKey costuma ser "canal:usuário"; a interface web usa a parte do usuário como
            // id de conversa. Sem a chave, o goal ainda aparece — o essencial é o usuário saber
            // que existe algo em andamento.
            // Goal `blocked` NÃO é trabalho em andamento: ele está parado esperando uma decisão
            // humana (autorização) ou um replan. Reportá-lo como ativo fazia a interface exibir
            // "processando" e manter o botão de enviar em modo "Parar" — o usuário não conseguia
            // nem responder à autorização que o próprio sistema estava pedindo (observado ao
            // dirigir o painel em 04/08/2026). Quem representa esse estado é `pendingAuth` abaixo.
            if (g.status === 'blocked') continue;
            const conversationId = (g.sessionKey ?? '').split(':').pop() || g.id;
            if (active.some(a => a.conversationId === conversationId)) continue;  // já contado como turno
            active.push({
                conversationId,
                elapsedMs: g.createdAt ? now - g.createdAt : 0,
                kind: 'goal',
                status: g.status,
            });
        }
        // Ação aprovada fora de um objetivo: não há turno nem goal, só o clique que a pôs para rodar.
        for (const a of controller?.goalOrchestrator?.getAprovacoesEmAndamento?.() ?? []) {
            if (!active.some(x => x.conversationId === a.conversationId)) active.push({ ...a, kind: 'turn' });
        }

        // Ações perigosas esperando decisão do usuário NESTA conversa. Vive aqui, e não num
        // endpoint próprio, porque é a mesma pergunta que a tela já faz ("o que está acontecendo
        // com a minha conversa?") no mesmo polling — um goal em `needs_auth` está justamente
        // PARADO, então nunca apareceria na lista `active` acima.
        const conversationId = typeof _req.query.sessionId === 'string' ? _req.query.sessionId : undefined;
        const workflowEngine = (ctx.controller as unknown as {
            getWorkflowEngine?: () => { getPendingByConversation?: (id: string) => Array<{ id: string; tool: string; params: Record<string, unknown>; createdAt: number }>; pedidoRodando?: (txnId?: string) => boolean };
        }).getWorkflowEngine?.();
        const pendingAuth = (conversationId && workflowEngine?.getPendingByConversation)
            ? workflowEngine.getPendingByConversation(conversationId).map(t => {
                // ADR-028: o que seria apagado, descrito pela própria tool (nome e conteúdo, não ids).
                const confirmacao = ToolRegistry.confirmacaoDoDono(t.tool, t.params ?? {});
                return {
                    txnId: t.id,
                    tool: t.tool,
                    // Só o comando/alvo, para a interface poder mostrar o que está sendo aprovado.
                    // Nunca o objeto inteiro de params: pode conter conteúdo grande de arquivo.
                    // A credencial que veio do resultado de outro passo não aparece, como no texto do pedido (ADR-005 §13).
                    detail: typeof t.params?.command === 'string' ? comandoParaOCartao(t.params.command)
                        : confirmacao ? [confirmacao.acao, ...confirmacao.detalhes.map(d => `• ${d}`)].join('\n')
                        : undefined,
                    createdAt: t.createdAt,
                };
            })
            : [];

        // S226: janela entre o 202 de POST /api/chat e o goal/turn existir em algo rastreável
        // (activeTurns/GoalStore) — classificação (GoalExtractor/UnifiedIntentRouter) sozinha já
        // leva alguns segundos, e até ela terminar `active` acima está corretamente vazio. Sem
        // este campo, um polling que caia nessa janela conclui "terminou" antes de ter começado
        // (incidente observado 12/08/2026: resposta computada em 13s pelo backend, nunca exibida
        // — o polling desistiu do turnId nos primeiros ~2,5s). turnId é opcional e só informado
        // pelo polling que já tem um turno em mãos (ver startTurnPolling no front, S227).
        const turnId = typeof _req.query.turnId === 'string' ? _req.query.turnId : undefined;
        const pending = !!(turnId && ctx.controller?.getWebAdapter().hasPendingAsyncTurn(turnId));

        // ADR-027: o último relato de progresso desta conversa (objetivo longo), lido no mesmo polling que já mostra o
        // status — o canal web não tem push. Some quando a resposta final sai (WebChannelAdapter.mergeOrphaned).
        const webAdapter = (ctx.controller as { getWebAdapter?: () => {
            progressoAtual?: (id: string) => { texto: string; em: number } | undefined;
            relatosDaConversa?: (id: string) => { relatos: Array<{ texto: string; em: number }>; omitidos: number } | undefined;
        } } | undefined)?.getWebAdapter?.();
        const progresso = conversationId ? webAdapter?.progressoAtual?.(conversationId) : undefined;

        // ADR-033 §2–§3 (contrato v2, aditivo): as etapas reais do objetivo desta conversa e os últimos relatos. Só projeção
        // do que o núcleo já tem: descrição de etapa e estados, nunca toolArgs, resultados ou vereditos. Com `desdeRevisao`
        // igual à revisão atual, etapas e relatos ficam de fora e a consulta frequente fica leve.
        const goalDaConversa = conversationId
            ? (controller?.goalOrchestrator as { getActiveGoalForConversation?: (id: string) => Goal | undefined } | undefined)?.getActiveGoalForConversation?.(conversationId)
            : undefined;
        const relatosDaConversa = conversationId ? webAdapter?.relatosDaConversa?.(conversationId) : undefined;
        const desdeRevisao = typeof _req.query.desdeRevisao === 'string' ? Number(_req.query.desdeRevisao) : undefined;
        let v2: Record<string, unknown> = {};
        if (goalDaConversa) {
            const publico = projetarTrabalho(goalDaConversa, workflowEngine?.pedidoRodando?.(goalDaConversa.pendingTxnId));
            const revisao = revisaoDoTrabalho(goalDaConversa.id, { publico, relatos: relatosDaConversa });
            const semMudanca = desdeRevisao === revisao;
            const { etapas, ...semEtapas } = publico;
            v2 = {
                trabalho: semMudanca ? { ...semEtapas, revisao } : { ...semEtapas, revisao, etapas },
                ...(!semMudanca && relatosDaConversa ? { relatos: relatosDaConversa.relatos, relatosOmitidos: relatosDaConversa.omitidos } : {}),
            };
        } else if (relatosDaConversa) {
            v2 = { relatos: relatosDaConversa.relatos, relatosOmitidos: relatosDaConversa.omitidos };
        }

        res.json({ success: true, active, pendingAuth, pending, ...(progresso ? { progresso } : {}), ...v2 });
    });

    /**
     * Decisão de autorização vinda do Dashboard — POST /api/chat/auth-decision.
     *
     * Telegram/Discord/WhatsApp/Signal entregam essa decisão pelo botão inline da plataforma
     * (texto `auth:<approve|reject>:<txnId>`), e os quatro chamam a MESMA closure de
     * `AgentController.createWorkflowCallback()`. O canal web não tem botão de plataforma — esta
     * rota é o equivalente dele, e chama exatamente a mesma closure. Nenhuma regra de
     * autorização, de goal ou de sessão é reimplementada aqui: a rota só traduz "o usuário
     * clicou" para a chamada que já existe, e devolve à tela o texto que o callback produziu
     * (`waitForResponse`, encerrada quando o callback termina).
     */
    router.post('/auth-decision', async (req: Request, res: Response) => {
        const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
        const txnId = typeof req.body?.txnId === 'string' ? req.body.txnId.trim() : '';
        const decision = req.body?.decision === 'approved' ? 'approved'
            : req.body?.decision === 'rejected' ? 'rejected' : null;

        if (!sessionId || !txnId || !decision) {
            return res.status(400).json({ success: false, error: 'sessionId, txnId e decision ("approved"|"rejected") são obrigatórios' });
        }

        if (!ctx.controller) {
            return res.status(503).json({ success: false, error: 'Agente não inicializado' });
        }

        let sinalDeVida: NodeJS.Timeout | undefined;
        // Depois do primeiro sinal de vida o status 200 já saiu: a falha chega só no corpo (`success: false`).
        const responder = (status: number, corpo: Record<string, unknown>) => {
            clearInterval(sinalDeVida);
            if (res.headersSent) res.end(JSON.stringify(corpo)); else res.status(status).json(corpo);
        };
        try {
            const webAdapter = ctx.controller.getWebAdapter();
            if (!webAdapter.workflowCallback) {
                return res.status(503).json({ success: false, error: 'Canal web sem callback de autorização registrado' });
            }

            const requestId = crypto.randomUUID();
            const resposta = webAdapter.waitForResponse(requestId, sessionId);
            sinalDeVida = setInterval(() => {
                if (res.destroyed) return;   // quem pediu já saiu; a resposta fica no histórico
                if (!res.headersSent) res.status(200).type('json');
                res.write(' ');
            }, SINAL_DE_VIDA_MS);
            try {
                await webAdapter.workflowCallback(sessionId, txnId, decision, requestId);
            } finally {
                webAdapter.encerrarEspera(requestId);
            }
            const response = await resposta;

            responder(200, {
                success: true,
                response: response.text,
                attachments: (response.attachments ?? []).map(serializeAttachment),
            });
        } catch (err) {
            log.error('auth_decision_failed', err, undefined, { sessionId, txnId, decision });
            const code = err instanceof TrabalhoSemResposta ? 'sem_resposta' : 'erro_interno';
            responder(500, { success: false, code, error: FALHA_NA_DECISAO[code] });
        }
    });

    router.post('/', uploadFiles, async (req: Request, res: Response) => {
        const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
        const now = Date.now();
        const timestamps = chatRateLimit.get(clientIp) || [];
        const recent = timestamps.filter(t => now - t < RATE_LIMIT_WINDOW_MS);

        if (recent.length >= RATE_LIMIT_MAX) {
            const retryAfter = Math.ceil((recent[0] + RATE_LIMIT_WINDOW_MS - now) / 1000);
            res.set('Retry-After', String(retryAfter));
            return res.status(429).json({ error: `Rate limit exceeded. Try again in ${retryAfter}s.` });
        }

        recent.push(now);
        chatRateLimit.set(clientIp, recent);

        if (chatRateLimit.size > 100) {
            for (const [ip, ts] of chatRateLimit) {
                if (ts.every(t => now - t > RATE_LIMIT_WINDOW_MS)) chatRateLimit.delete(ip);
            }
        }

        if (!ctx.controller) {
            return res.status(500).json({ error: 'AgentController not initialized' });
        }

        try {
            const message: string = req.body?.message || '';
            const sessionId: string = req.body?.sessionId || 'web-session';
            const files = (req.files as Express.Multer.File[] | undefined) || [];

            if (!message && files.length === 0) {
                return res.status(400).json({ error: 'Message or attachment required' });
            }

            const attachments: ChannelAttachment[] = files.map(f => ({
                type: classifyAttachmentType(f.mimetype),
                data: f.buffer.toString('base64'),
                fileName: f.originalname,
                mimeType: f.mimetype,
            }));

            const messageBus = ctx.controller.getMessageBus();
            const webAdapter = ctx.controller.getWebAdapter();
            const requestId = crypto.randomUUID();

            const metadata: Record<string, unknown> = {};
            // ADR-033 §4: `client` (opcional, até 64 de [a-z0-9._-]) só identifica quem mandou; nenhuma decisão depende dele.
            const cliente = clienteValido(req.body?.client);
            if (cliente) metadata.cliente = cliente;
            // ADR-048: `modalidade: "fala"` diz que o pedido foi falado e a resposta vai ser ouvida. Só esse valor
            // existe; qualquer outro, ou ausente, é texto (o de sempre).
            if (req.body?.modalidade === MODALIDADE_FALA) metadata.modalidade = MODALIDADE_FALA;

            const normalizedMsg: NormalizedMessage = {
                messageId: requestId,
                channel: 'web',
                userId: sessionId,
                type: attachments.length > 0 ? attachments[0].type : 'text',
                text: message,
                attachments: attachments.length > 0 ? attachments : undefined,
                rawContext: requestId,
                chatId: sessionId,
                metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
            };

            // Fluxo assíncrono (Incremento 2): O WebChannelAdapter não cria timer nem prende requisição HTTP.
            webAdapter.registerAsyncTurn(requestId, sessionId);

            messageBus.processMessage(normalizedMsg).catch(err => {
                console.error('processMessage_failed_async', err, 'Background processing failed for outbox flow');
            });

            res.status(202).json({
                success: true,
                turnId: requestId,
                sessionId
            });
        } catch (err) {
            res.status(500).json({ error: errorMessage(err) });
        }
    });

    /**
     * Incremento 2: GET /api/chat/outbox
     * Endpoint determinístico para consultar a Outbox pelo turnId.
     */
    router.get('/outbox', async (req: Request, res: Response) => {
        const turnId = req.query.turnId as string;
        if (!turnId) {
            return res.status(400).json({ success: false, error: 'turnId obrigatorio' });
        }

        if (!ctx.controller) {
            return res.status(503).json({ success: false, error: 'Agente não inicializado' });
        }

        const webAdapter = ctx.controller.getWebAdapter();
        const response = webAdapter.consumeOutbox(turnId);

        if (!response) {
            // A resposta não está pronta ou o turnId é inválido
            return res.status(404).json({ success: false, error: 'not_ready_or_not_found' });
        }

        const outAttachments = (response.attachments ?? []).map(serializeAttachment);

        res.json({
            success: true,
            response: response.text,
            options: response.options,
            attachments: outAttachments.length > 0 ? outAttachments : undefined,
            // ADR-033 §5: o resultado que o núcleo decidiu (só quando a entrega vem de um objetivo) e o aviso de fila.
            ...(response.resultado ? { resultado: response.resultado } : {}),
            ...(response.provisoria ? { provisoria: true } : {}),
        });
    });

    /**
     * ADR-033 §4: GET /api/chat/context?sessionId= — o que o núcleo sabe da conversa: versão do contrato, a conversa, o canal
     * (da chave de sessão), o cliente que a trouxe e o modelo da última resposta. Campo que não se sabe fica ausente.
     */
    router.get('/context', async (req: Request, res: Response) => {
        const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
        if (!sessionId) return res.status(404).json({ success: false, error: 'conversa_nao_encontrada' });
        if (!ctx.controller || !ctx.memoryManager) {
            return res.status(503).json({ success: false, error: 'Agente não inicializado' });
        }
        try {
            const chave = { channel: 'web', userId: sessionId };
            const conversa = ctx.memoryManager.getDashboardRepository().infoDaConversa(composeSessionKey(chave));
            if (!conversa) return res.status(404).json({ success: false, error: 'conversa_nao_encontrada' });
            const cliente = await ctx.controller.getSessionManager().clienteDaConversa(chave);
            const modelo = modeloQueRespondeu(conversa.id);
            res.json({
                success: true,
                contrato: VERSAO_DO_CONTRATO,
                conversa: { sessionId, ...conversa },
                canal: parseSessionKey(conversa.id).channel,
                ...(cliente ? { cliente } : {}),
                ...(modelo ? { modelo } : {}),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: errorMessage(err) });
        }
    });

    return router;
}
