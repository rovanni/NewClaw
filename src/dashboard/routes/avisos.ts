/**
 * Avisos agendados no painel (ADR-049, 08/12/2026).
 *
 * GET  /api/avisos?depois=<id>   avisos gravados para o painel (sem `depois`: os não vistos)
 * POST /api/avisos/:id/visto     marca um aviso como visto
 * GET  /api/avisos/canal         onde os avisos chegam hoje e as opções desta instalação
 * PUT  /api/avisos/canal         troca o canal { canal, conversa? } (D2; o painel é do dono, T5)
 */
import { Router, Request, Response } from 'express';
import { errorMessage } from '../../shared/errors';
import { DashboardContext } from './types';

export function createAvisosRouter(ctx: DashboardContext): Router {
    const router = Router();

    const servico = (res: Response) => {
        if (!ctx.avisosDoDono) { res.status(503).json({ error: 'Os avisos ainda não estão disponíveis (o NewClaw está iniciando).' }); return undefined; }
        return ctx.avisosDoDono;
    };

    router.get('/', (req: Request, res: Response) => {
        try {
            const avisos = servico(res); if (!avisos) return;
            const bruto = req.query.depois;
            const depois = typeof bruto === 'string' && /^\d+$/.test(bruto) ? Number(bruto) : undefined;
            if (bruto !== undefined && depois === undefined) return res.status(400).json({ error: '"depois" precisa ser um número inteiro.' });
            res.json({ success: true, avisos: avisos.avisos(depois) });
        } catch (err) {
            res.status(500).json({ error: errorMessage(err) });
        }
    });

    router.post('/:id/visto', (req: Request, res: Response) => {
        try {
            const avisos = servico(res); if (!avisos) return;
            const id = String(req.params.id);
            if (!/^\d+$/.test(id)) return res.status(400).json({ error: 'id inválido.' });
            res.json({ success: true, marcado: avisos.marcarVisto(Number(id)) });
        } catch (err) {
            res.status(500).json({ error: errorMessage(err) });
        }
    });

    router.get('/canal', (_req: Request, res: Response) => {
        try {
            const avisos = servico(res); if (!avisos) return;
            const preferencia = avisos.preferencia();
            res.json({ success: true, preferencia, descricao: preferencia ? avisos.descrever(preferencia) : null, opcoes: avisos.opcoes() });
        } catch (err) {
            res.status(500).json({ error: errorMessage(err) });
        }
    });

    router.put('/canal', (req: Request, res: Response) => {
        try {
            const avisos = servico(res); if (!avisos) return;
            const { canal, conversa } = req.body || {};
            if (typeof canal !== 'string' || !canal) return res.status(400).json({ error: '"canal" é obrigatório.' });
            if (conversa !== undefined && typeof conversa !== 'string') return res.status(400).json({ error: '"conversa" precisa ser texto.' });
            const r = avisos.trocar(canal, conversa || undefined, { canal: 'web', conversa: 'painel' }, 'painel');
            if (!r.ok) return res.status(400).json({ error: r.erro });
            res.json({ success: true, preferencia: r.preferencia, descricao: avisos.descrever(r.preferencia) });
        } catch (err) {
            res.status(500).json({ error: errorMessage(err) });
        }
    });

    return router;
}
