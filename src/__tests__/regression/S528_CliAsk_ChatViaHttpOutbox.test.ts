/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S528 (Agent Network CLI)
 * `newclaw perguntar` (pt-BR), `newclaw ask` (en) e `newclaw preguntar` (es) conversam com o NewClaw
 * pelo contrato oficial do turno (/api/chat + /api/chat/active + /api/chat/outbox), respeitando APP_LANG.
 *
 * Cobre:
 * 1. Português (`APP_LANG=pt-BR`): `newclaw perguntar` posicional síncrono, `--arquivo`, `--sessao`, `--cliente`, `--assincrono`, `--aguardar`, `--senha`, `--intervalo`, `--ajuda`.
 * 2. Sem mistura de idiomas em `pt-BR`: `newclaw help` e `newclaw perguntar --ajuda` exibem `newclaw perguntar` e NÃO exibem `newclaw ask`.
 * 3. Inglês (`APP_LANG=en-US`): `newclaw ask` com flags em inglês e `newclaw help` exibindo `newclaw ask`.
 * 4. Espanhol (`APP_LANG=es-ES`): `newclaw preguntar` com flags em espanhol e `newclaw help` exibindo `newclaw preguntar`.
 * 5. `--json` devolve payload JSON estruturado válido no stdout.
 * 6. Entrega `provisoria: true` seguida da entrega final no mesmo `turnId` não encerra prematuramente.
 * 7. Autenticação protegida (HTTP 401): login automático e falha sem senha.
 * 8. Uso inválido (mensagem vazia, arquivo inexistente) sai com código 2.
 * 9. Servidor offline em 127.0.0.1 sai com código 1 e mensagem clara no stderr.
 *
 * Execução: npx ts-node src/__tests__/regression/S528_CliAsk_ChatViaHttpOutbox.test.ts
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) {
        console.log(`  ✅ ${m}`);
        passed++;
    } else {
        console.error(`  ❌ FALHOU: ${m}`, d ?? '');
        failed++;
    }
}

const CLI_PATH = path.resolve(__dirname, '..', '..', '..', 'bin', 'newclaw');

interface RecordedPost {
    message: string;
    sessionId: string;
    client?: string;
    auth?: string;
}

interface TurnEntry {
    sessionId: string;
    activePollsLeft: number;
    queue: Array<{
        response: string;
        attachments?: Array<{ fileName: string }>;
        provisoria?: boolean;
        resultado?: { estado: string; etapas: { total: number; concluidas: number } };
    }>;
}

function runCliAsync(
    args: string[],
    envOverrides: Record<string, string | undefined> = {},
    stdinText?: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
        const env: Record<string, string | undefined> = { ...process.env, ...envOverrides };
        for (const k of Object.keys(env)) {
            if (env[k] === undefined) delete env[k];
        }
        const child = spawn(process.execPath, [CLI_PATH, ...args], {
            env: env as NodeJS.ProcessEnv,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => { stdout += String(c); });
        child.stderr.on('data', (c) => { stderr += String(c); });
        if (stdinText !== undefined) {
            child.stdin.write(stdinText);
        }
        child.stdin.end();
        child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
        req.on('end', () => {
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}'));
            } catch {
                resolve({});
            }
        });
    });
}

async function main(): Promise<void> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's528-'));
    const posts: RecordedPost[] = [];
    const turns = new Map<string, TurnEntry>();
    let seq = 0;
    let requireAuth = false;
    const validToken = 'tok-s528-valid';
    const expectedPassword = 'segredo-s528';
    let loginAttempts = 0;

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');

        if (req.method === 'POST' && url.pathname === '/api/auth/login') {
            loginAttempts++;
            const body = await readJsonBody(req);
            if (body.password === expectedPassword) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, token: validToken }));
            } else {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Invalid password' }));
            }
            return;
        }

        if (requireAuth && req.headers.authorization !== `Bearer ${validToken}`) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Unauthorized' }));
            return;
        }

        if (req.method === 'POST' && url.pathname === '/api/chat') {
            const body = await readJsonBody(req);
            posts.push({
                message: body.message,
                sessionId: body.sessionId,
                client: body.client,
                auth: req.headers.authorization,
            });
            seq++;
            const turnId = `turn-${seq}`;

            if (String(body.message).includes('PROVISORIA')) {
                turns.set(turnId, {
                    sessionId: body.sessionId,
                    activePollsLeft: 0,
                    queue: [
                        { response: 'Turno recebido na fila.', provisoria: true },
                        { response: 'Resposta definitiva após fila!' },
                    ],
                });
            } else if (String(body.message).includes('JSON_TEST')) {
                turns.set(turnId, {
                    sessionId: body.sessionId,
                    activePollsLeft: 0,
                    queue: [
                        {
                            response: 'Diagnóstico concluído.',
                            attachments: [{ fileName: 'relatorio.md' }],
                            resultado: { estado: 'concluido', etapas: { total: 2, concluidas: 2 } },
                        },
                    ],
                });
            } else {
                turns.set(turnId, {
                    sessionId: body.sessionId,
                    activePollsLeft: 1,
                    queue: [{ response: `Eco: ${body.message}` }],
                });
            }

            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, turnId, sessionId: body.sessionId }));
            return;
        }

        if (req.method === 'GET' && url.pathname === '/api/chat/active') {
            const turnId = url.searchParams.get('turnId') || '';
            const sessionId = url.searchParams.get('sessionId') || '';
            const entry = turns.get(turnId);
            if (entry && entry.activePollsLeft > 0) {
                entry.activePollsLeft--;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    active: [{ conversationId: sessionId, kind: 'chat', status: 'running', elapsedMs: 50 }],
                    pendingAuth: [],
                    pending: false,
                }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ active: [], pendingAuth: [], pending: false }));
            return;
        }

        if (req.method === 'GET' && url.pathname === '/api/chat/outbox') {
            const turnId = url.searchParams.get('turnId') || '';
            const entry = turns.get(turnId);
            if (!entry || entry.queue.length === 0) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'not_ready_or_not_found' }));
                return;
            }
            const next = entry.queue.shift()!;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                success: true,
                response: next.response,
                attachments: next.attachments || [],
                provisoria: next.provisoria,
                resultado: next.resultado,
            }));
            return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
    });

    try {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const baseUrl = `http://127.0.0.1:${port}`;
        const ptEnv = { APP_LANG: 'pt-BR', DASHBOARD_PASSWORD: undefined, NEWCLAW_TOKEN: undefined, NEWCLAW_URL: undefined };
        const enEnv = { APP_LANG: 'en-US', DASHBOARD_PASSWORD: undefined, NEWCLAW_TOKEN: undefined, NEWCLAW_URL: undefined };
        const esEnv = { APP_LANG: 'es-ES', DASHBOARD_PASSWORD: undefined, NEWCLAW_TOKEN: undefined, NEWCLAW_URL: undefined };

        console.log('\n=== S528-1 — Português (pt-BR): newclaw perguntar síncrono ===');
        const r1 = await runCliAsync(['perguntar', '--url', baseUrl, '--intervalo', '30', 'Olá NewClaw'], ptEnv);
        assert(r1.code === 0, 'exit code 0 na conversa síncrona em pt-BR', r1);
        assert(r1.stdout.trim() === 'Eco: Olá NewClaw', 'stdout traz resposta final limpa', r1.stdout);
        assert(posts[0]?.sessionId === 'cli' && posts[0]?.client === 'cli', 'sessionId e client padrão são cli', posts[0]);

        console.log('\n=== S528-2 — Português (pt-BR): --arquivo, --sessao, --cliente, --assincrono, --aguardar ===');
        const msgFile = path.join(tmpDir, 'handoff.md');
        const multilineMsg = 'Linha 1: ação\nLinha 2: coração & café';
        fs.writeFileSync(msgFile, multilineMsg, 'utf-8');
        const r2 = await runCliAsync(
            ['perguntar', '--url', baseUrl, '--intervalo', '30', '--arquivo', msgFile, '--sessao', 'hermes', '--cliente', 'hermes'],
            ptEnv
        );
        assert(r2.code === 0, 'exit code 0 com --arquivo em pt-BR', r2);
        assert(posts[1]?.message === multilineMsg, 'conteúdo UTF-8 multilinha preservado no POST /api/chat', posts[1]);
        assert(posts[1]?.sessionId === 'hermes' && posts[1]?.client === 'hermes', 'sessao e cliente customizados enviados', posts[1]);

        const r2Async = await runCliAsync(['perguntar', '--url', baseUrl, '--assincrono', 'tarefa longa'], ptEnv);
        const turnIdPt = r2Async.stdout.trim();
        assert(r2Async.code === 0 && /^turn-\d+$/.test(turnIdPt), '--assincrono retorna turnId e sai com 0', r2Async);
        const r2Poll = await runCliAsync(['perguntar', '--url', baseUrl, '--intervalo', '30', '--consultar', turnIdPt, '--sessao', 'cli'], ptEnv);
        assert(r2Poll.code === 0 && r2Poll.stdout.trim() === 'Eco: tarefa longa', '--consultar recupera resposta final', r2Poll);
        const r2PollAlias = await runCliAsync(['perguntar', '--url', baseUrl, '--intervalo', '30', '--aguardar', turnIdPt, '--sessao', 'cli'], ptEnv);
        assert(r2PollAlias.code === 1 && /outbox/i.test(r2PollAlias.stderr), '--aguardar alias também funciona (outbox já consumida)', r2PollAlias);

        console.log('\n=== S528-3 — Português (pt-BR): sem mistura de inglês no help ===');
        const rHelpPt = await runCliAsync(['help'], ptEnv);
        assert(rHelpPt.code === 0 && rHelpPt.stdout.includes('newclaw perguntar'), 'help em pt-BR inclui newclaw perguntar', rHelpPt.stdout);
        assert(!rHelpPt.stdout.includes('newclaw ask'), 'help em pt-BR NÃO mistura newclaw ask', rHelpPt.stdout);
        const rAskHelpPt = await runCliAsync(['perguntar', '--ajuda'], ptEnv);
        assert(
            rAskHelpPt.code === 0 &&
            rAskHelpPt.stdout.includes('--arquivo') &&
            rAskHelpPt.stdout.includes('--consultar') &&
            !rAskHelpPt.stdout.includes('newclaw ask'),
            'newclaw perguntar --ajuda totalmente em português',
            rAskHelpPt.stdout
        );

        console.log('\n=== S528-4 — Inglês (en-US): newclaw ask + flags em inglês ===');
        const r4Async = await runCliAsync(
            ['ask', '--url', baseUrl, '--async', '--message-file', msgFile, '--session', 'en-agent', '--client', 'en-agent'],
            enEnv
        );
        const turnIdEn = r4Async.stdout.trim();
        assert(r4Async.code === 0 && /^turn-\d+$/.test(turnIdEn), 'newclaw ask --async funciona em en-US', r4Async);
        const r4Poll = await runCliAsync(['ask', '--url', baseUrl, '--interval', '30', '--poll', turnIdEn, '--session', 'en-agent'], enEnv);
        assert(r4Poll.code === 0 && r4Poll.stdout.trim() === `Eco: ${multilineMsg}`, 'newclaw ask --poll recupera resposta em en-US', r4Poll);
        const rHelpEn = await runCliAsync(['help'], enEnv);
        assert(rHelpEn.code === 0 && rHelpEn.stdout.includes('newclaw ask'), 'help em en-US inclui newclaw ask', rHelpEn.stdout);

        console.log('\n=== S528-5 — Espanhol (es-ES): newclaw preguntar + flags em espanhol ===');
        const r5Async = await runCliAsync(
            ['preguntar', '--url', baseUrl, '--asincrono', '--archivo', msgFile, '--sesion', 'es-agent', '--cliente', 'es-agent'],
            esEnv
        );
        const turnIdEs = r5Async.stdout.trim();
        assert(r5Async.code === 0 && /^turn-\d+$/.test(turnIdEs), 'newclaw preguntar --asincrono funciona em es-ES', r5Async);
        const r5Poll = await runCliAsync(['preguntar', '--url', baseUrl, '--intervalo', '30', '--esperar', turnIdEs, '--sesion', 'es-agent'], esEnv);
        assert(r5Poll.code === 0 && r5Poll.stdout.trim() === `Eco: ${multilineMsg}`, 'newclaw preguntar --esperar recupera resposta em es-ES', r5Poll);
        const rHelpEs = await runCliAsync(['help'], esEnv);
        assert(rHelpEs.code === 0 && rHelpEs.stdout.includes('newclaw preguntar'), 'help em es-ES inclui newclaw preguntar', rHelpEs.stdout);

        console.log('\n=== S528-6 — --json estruturado ===');
        const r6 = await runCliAsync(['perguntar', '--url', baseUrl, '--intervalo', '30', '--json', 'JSON_TEST'], ptEnv);
        let parsedJson: any = null;
        try { parsedJson = JSON.parse(r6.stdout); } catch { /* ignore */ }
        assert(r6.code === 0 && parsedJson && parsedJson.ok === true, '--json retorna JSON válido com ok=true', r6.stdout);
        assert(
            parsedJson?.response === 'Diagnóstico concluído.' &&
            parsedJson?.attachments?.[0]?.fileName === 'relatorio.md' &&
            parsedJson?.outcome?.state === 'concluido',
            '--json inclui response, attachments e outcome',
            parsedJson
        );

        console.log('\n=== S528-7 — Entrega provisória não encerra antes da final ===');
        const r7 = await runCliAsync(['perguntar', '--url', baseUrl, '--intervalo', '30', 'PROVISORIA'], ptEnv);
        assert(r7.code === 0, 'exit code 0 após resposta provisória + final', r7);
        assert(r7.stdout.trim() === 'Resposta definitiva após fila!', 'stdout contém apenas a resposta definitiva', r7.stdout);
        assert(r7.stderr.includes('fila'), 'stderr informa estado em fila', r7.stderr);

        console.log('\n=== S528-8 — Autenticação protegida (401 + login automático) ===');
        requireAuth = true;
        const r8SemSenha = await runCliAsync(['perguntar', '--url', baseUrl, '--intervalo', '30', 'sem senha'], ptEnv);
        assert(r8SemSenha.code === 1 && /401|senha|token/i.test(r8SemSenha.stderr), '401 sem senha sai com código 1 em pt-BR', { code: r8SemSenha.code, stderr: r8SemSenha.stderr });

        const r8WithPass = await runCliAsync(['perguntar', '--url', baseUrl, '--intervalo', '30', '--senha', expectedPassword, 'autenticado'], ptEnv);
        assert(r8WithPass.code === 0 && r8WithPass.stdout.trim() === 'Eco: autenticado', 'login automático com --senha funciona em pt-BR', r8WithPass);
        assert(loginAttempts === 1, 'login chamado uma única vez', loginAttempts);
        requireAuth = false;

        console.log('\n=== S528-9 — Uso inválido e erros localizados nos 3 idiomas (código 2) e servidor offline (código 1) ===');
        const r9EmptyPt = await runCliAsync(['perguntar', '--url', baseUrl], ptEnv, '');
        assert(r9EmptyPt.code === 2 && /Mensagem vazia/i.test(r9EmptyPt.stderr), 'mensagem vazia em pt-BR sai com código 2 e erro em português', r9EmptyPt);
        const r9EmptyEn = await runCliAsync(['ask', '--url', baseUrl], enEnv, '');
        assert(r9EmptyEn.code === 2 && /Empty message/i.test(r9EmptyEn.stderr), 'mensagem vazia em en-US sai com código 2 e erro em inglês', r9EmptyEn);
        const r9EmptyEs = await runCliAsync(['preguntar', '--url', baseUrl], esEnv, '');
        assert(r9EmptyEs.code === 2 && /Mensaje vacío/i.test(r9EmptyEs.stderr), 'mensagem vazia em es-ES sai com código 2 e erro em espanhol', r9EmptyEs);
        const missingFile = path.join(tmpDir, 'nao-existe.md');
        const r9Missing = await runCliAsync(['perguntar', '--url', baseUrl, '--arquivo', missingFile], ptEnv);
        assert(r9Missing.code === 2 && /não encontrado/i.test(r9Missing.stderr), '--arquivo inexistente sai com código 2', r9Missing);

        const deadServer = http.createServer();
        await new Promise<void>((resolve) => deadServer.listen(0, '127.0.0.1', () => resolve()));
        const deadPort = (deadServer.address() as any).port;
        await new Promise<void>((resolve) => deadServer.close(() => resolve()));
        const r9Offline = await runCliAsync(['perguntar', '--url', `http://127.0.0.1:${deadPort}`, '--intervalo', '30', 'oi'], ptEnv);
        assert(r9Offline.code === 1 && /Não foi possível conectar/i.test(r9Offline.stderr), 'servidor offline sai com código 1 e mensagem clara', r9Offline);
    } finally {
        server.close();
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S528 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
