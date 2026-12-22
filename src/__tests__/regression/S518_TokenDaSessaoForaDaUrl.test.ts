/**
 * S518 — O token da sessão não é aceito na URL; o download de backup usa um ticket curto (achado A1, ADR-056 Fase 0).
 *
 * Antes, `authMiddleware` aceitava `?token=<token da sessão>`. O token não expira (a assinatura sobrevive ao reinício),
 * e na URL ele fica no histórico, nos logs de proxy e no Referer. O único uso era o link de download de backup do
 * painel. Agora:
 *   - `?token=` não autentica nada;
 *   - `POST /api/auth/download-ticket` (autenticado) emite um ticket só para um caminho de backup;
 *   - o ticket vale um minuto, só para o caminho exato, e não serve como token de sessão.
 *
 * O teste reprova o código antigo: com `req.query.token` aceito, o caso S518.2 passa a 200.
 *
 * Execução: npx ts-node src/__tests__/regression/S518_TokenDaSessaoForaDaUrl.test.ts
 */
process.env.DASHBOARD_PASSWORD = 'senha-do-teste-s518-123';

import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { AddressInfo } from 'net';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const auth = require('../../dashboard/routes/auth') as typeof import('../../dashboard/routes/auth');

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string, detail?: unknown): void {
    if (condition) { console.log(`  OK ${message}`); passed++; }
    else { console.error(`  FALHOU: ${message}`, detail ?? ''); failed++; }
}

interface Resp { status: number; body: any }
function request(port: number, method: string, urlPath: string, headers: Record<string, string>, body?: unknown): Promise<Resp> {
    return new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const req = http.request({
            host: '127.0.0.1', port, method, path: urlPath,
            headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
        }, (res) => {
            let data = '';
            res.on('data', d => data += d);
            res.on('end', () => { let parsed: any = data; try { parsed = JSON.parse(data); } catch { /* texto */ } resolve({ status: res.statusCode || 0, body: parsed }); });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

async function main(): Promise<void> {
    const app = express();
    app.use(express.json());
    app.use(auth.authMiddleware);
    app.use('/api/auth', auth.createAuthRouter());
    app.get('/api/maintenance/backup/:filename', (req, res) => { res.json({ success: true, baixou: req.params.filename }); });
    app.get('/api/config', (_req, res) => { res.json({ success: true, config: 'segredo' }); });
    const server: http.Server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const port = (server.address() as AddressInfo).port;
    const backup = '/api/maintenance/backup/newclaw-backup-teste.zip';

    try {
        console.log('\n=== S518.1 — login devolve o token da sessão; com ele no header, a API responde ===');
        const login = await request(port, 'POST', '/api/auth/login', {}, { password: process.env.DASHBOARD_PASSWORD });
        const token: string = login.body?.token;
        assert(login.status === 200 && typeof token === 'string' && token.length > 0, 'login → token', login);
        const comHeader = await request(port, 'GET', backup, { Authorization: `Bearer ${token}` });
        assert(comHeader.status === 200, 'Bearer no header → 200', comHeader);

        console.log('\n=== S518.2 — o token da sessão na URL não autentica ===');
        const naUrlBackup = await request(port, 'GET', `${backup}?token=${encodeURIComponent(token)}`, {});
        assert(naUrlBackup.status === 401, '?token= no download de backup → 401', naUrlBackup);
        const naUrlConfig = await request(port, 'GET', `/api/config?token=${encodeURIComponent(token)}`, {});
        assert(naUrlConfig.status === 401 && naUrlConfig.body?.config === undefined, '?token= em outra rota → 401', naUrlConfig);
        const tokenComoTicket = await request(port, 'GET', `${backup}?ticket=${encodeURIComponent(token)}`, {});
        assert(tokenComoTicket.status === 401, 'o token da sessão em ?ticket= → 401 (assinaturas de domínios diferentes)', tokenComoTicket);

        console.log('\n=== S518.3 — o ticket só sai para quem está autenticado e só para caminho de backup ===');
        const semLogin = await request(port, 'POST', '/api/auth/download-ticket', {}, { path: backup });
        assert(semLogin.status === 401, 'pedir ticket sem autenticação → 401', semLogin);
        const outroCaminho = await request(port, 'POST', '/api/auth/download-ticket', { Authorization: `Bearer ${token}` }, { path: '/api/config' });
        assert(outroCaminho.status === 400 && /não aceita ticket/.test(outroCaminho.body?.error || ''), 'ticket para /api/config → 400 com o caminho no erro', outroCaminho);
        const prefixoSo = await request(port, 'POST', '/api/auth/download-ticket', { Authorization: `Bearer ${token}` }, { path: '/api/maintenance/backup/' });
        assert(prefixoSo.status === 400, 'ticket para o prefixo sem arquivo → 400', prefixoSo);
        const pedido = await request(port, 'POST', '/api/auth/download-ticket', { Authorization: `Bearer ${token}` }, { path: backup });
        const ticket: string = pedido.body?.ticket;
        assert(pedido.status === 200 && typeof ticket === 'string' && pedido.body?.validadeMs === auth.VALIDADE_DO_TICKET_MS, 'ticket emitido para o backup', pedido);

        console.log('\n=== S518.4 — o ticket abre só aquele arquivo ===');
        const usa = await request(port, 'GET', `${backup}?ticket=${encodeURIComponent(ticket)}`, {});
        assert(usa.status === 200 && usa.body?.baixou === 'newclaw-backup-teste.zip', 'ticket no download certo → 200', usa);
        const outroArquivo = await request(port, 'GET', `/api/maintenance/backup/outro.zip?ticket=${encodeURIComponent(ticket)}`, {});
        assert(outroArquivo.status === 401, 'mesmo ticket em outro arquivo → 401', outroArquivo);
        const outraRota = await request(port, 'GET', `/api/config?ticket=${encodeURIComponent(ticket)}`, {});
        assert(outraRota.status === 401, 'mesmo ticket em outra rota → 401', outraRota);
        const comoSessao = await request(port, 'GET', '/api/config', { Authorization: `Bearer ${ticket}` });
        assert(comoSessao.status === 401, 'ticket no header como se fosse sessão → 401', comoSessao);

        console.log('\n=== S518.5 — o ticket expira e não aceita adulteração ===');
        const agora = Date.now();
        const t = auth.criarTicketDeDownload(backup, agora)!;
        assert(auth.ticketValeParaCaminho(t, backup, agora + auth.VALIDADE_DO_TICKET_MS) === true, 'vale até o fim do prazo');
        assert(auth.ticketValeParaCaminho(t, backup, agora + auth.VALIDADE_DO_TICKET_MS + 1) === false, 'não vale depois do prazo');
        const [carga, assinatura] = t.split('.');
        const cargaTrocada = Buffer.from(JSON.stringify({ p: '/api/maintenance/backup/outro.zip', e: agora + 60_000 }), 'utf8').toString('base64url');
        assert(auth.ticketValeParaCaminho(`${cargaTrocada}.${assinatura}`, '/api/maintenance/backup/outro.zip', agora) === false, 'carga trocada com a assinatura antiga → inválido');
        assert(auth.ticketValeParaCaminho(`${carga}.${'0'.repeat(64)}`, backup, agora) === false, 'assinatura trocada → inválido');
        assert(auth.ticketValeParaCaminho('lixo', backup, agora) === false, 'formato inválido → inválido');
        assert(auth.criarTicketDeDownload('/api/config') === null, 'criar ticket para caminho fora da lista → null');

        console.log('\n=== S518.6 — o painel pede o ticket no clique e não lê mais o token ===');
        const api = fs.readFileSync(path.resolve(__dirname, '../../dashboard/public/config/api.js'), 'utf8');
        const view = fs.readFileSync(path.resolve(__dirname, '../../dashboard/public/config/views/BackupView.js'), 'utf8');
        assert(!/\?token=/.test(api), 'api.js não monta mais ?token=');
        assert(/download-ticket/.test(api) && /\?ticket=/.test(api), 'api.js pede o ticket e monta ?ticket=');
        assert(/data-download=/.test(view) && !/href="\$\{backupDownloadUrl/.test(view), 'BackupView pede o link no clique, não no render');
        const authSrc = fs.readFileSync(path.resolve(__dirname, '../../dashboard/routes/auth.ts'), 'utf8');
        assert(!/req\.query\.token/.test(authSrc), 'auth.ts não lê req.query.token');
    } finally {
        server.close();
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
