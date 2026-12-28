import { Router, Request, Response } from 'express';
import { DashboardContext } from './types';
import { responderErro } from './respostaDeErro';

export function createConversationsRouter(ctx: DashboardContext): Router {
    const router = Router();

    router.get('/', (_req: Request, res: Response) => {
        if (!ctx.memoryManager) return res.status(500).json({ error: 'Memory not available' });
        try {
            const repo = ctx.memoryManager.getDashboardRepository();
            // provider='web' — não userId: cada conversa web é salva com user_id=sessionId (id
            // local gerado no browser), nunca um "usuário" fixo. Ver DashboardMemoryRepository.
            const convs = repo.listWebConversations();
            // `id` da linha é a CHAVE DE SESSÃO composta (`canal:usuário`, ver SessionKeyFactory);
            // `sessionId` é o que o cliente deve mandar de volta em POST /api/chat. São coisas
            // diferentes, e o cliente não deve precisar deduzir a regra de composição para
            // separá-las: o painel usava `id` como sessionId, o servidor compunha de novo, e a
            // conversa passava a viver sob `web:web:<id>` — sessão, transcrição e goals
            // fragmentados a cada retomada (observado ao vivo em 04/08/2026). Campo aditivo:
            // `id` continua valendo para /api/conversations/:id/messages.
            res.json({
                success: true,
                conversations: convs.map(c => ({ ...c, sessionId: c.user_id })),
            });
        } catch (err) {
            responderErro(res, err);
        }
    });

    router.get('/export', (_req: Request, res: Response) => {
        if (!ctx.memoryManager) return res.status(500).json({ error: 'Memory not available' });
        try {
            const repo = ctx.memoryManager.getDashboardRepository();
            const { conversations, messages } = repo.exportAllConversations();
            res.json({ success: true, export: { conversations, messages, exportedAt: new Date().toISOString() } });
        } catch (err) {
            responderErro(res, err);
        }
    });

    router.delete('/', (_req: Request, res: Response) => {
        if (!ctx.memoryManager) return res.status(500).json({ error: 'Memory not available' });
        try {
            const repo = ctx.memoryManager.getDashboardRepository();
            const deleted = repo.deleteAllWebConversations();
            res.json({ success: true, deleted });
        } catch (err) {
            responderErro(res, err);
        }
    });

    router.get('/:id/messages', (req: Request, res: Response) => {
        if (!ctx.memoryManager) return res.status(500).json({ error: 'Memory not available' });
        try {
            const repo = ctx.memoryManager.getDashboardRepository();
            const convId = String(req.params.id);
            const limit = parseInt(String(req.query.limit)) || 50;
            const msgs = repo.getMessagesByConversation(convId, limit);
            res.json({ success: true, messages: msgs });
        } catch (err) {
            responderErro(res, err);
        }
    });

    return router;
}
