/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S595 (28/12/2026, alerta 158 do CodeQL: `js/stack-trace-exposure`)
 *
 * ORIGEM: `POST /api/chat/auth-decision` devolvia ao painel a mensagem do erro interno como veio (caminho da máquina, SQL; e a pilha,
 * quando o erro lançado não era um `Error`) e não registrava nada no log.
 *
 * Real: a rota, o `WebChannelAdapter`, o log em arquivo e HTTP numa porta efêmera. Imitado: o callback de aprovação.
 *
 * REGRESSÃO SE: o conteúdo do erro sair na resposta; o erro não ficar no log; ou a tela não ter o texto da falha nos três idiomas.
 *
 * Execução: npx ts-node src/__tests__/regression/S595_ErroDaDecisaoNaoVazaNoPainel.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';

const PASTA = fs.mkdtempSync(path.join(os.tmpdir(), 'newclaw-s595-'));
const ARQUIVO_DE_LOG = path.join(PASTA, 'auditoria.log');
process.env.LOG_FILE = ARQUIVO_DE_LOG;
// O sinal de vida (30 s) sai logo, para a falha chegar depois dele.
const setIntervalReal = global.setInterval;
global.setInterval = ((fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => setIntervalReal(fn, ms === 30_000 ? 20 : ms, ...a)) as typeof setInterval;

import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { createChatRouter } from '../../dashboard/routes/chat';
import { WebChannelAdapter } from '../../channels/WebChannelAdapter';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}
const esperar = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

async function main(): Promise<void> {
    const adapter = new WebChannelAdapter();
    const app = express();
    app.use(express.json());
    app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false }));
    app.use('/api/chat', createChatRouter({ controller: { getWebAdapter: () => adapter } } as never));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const { port } = server.address() as AddressInfo;
    const decidir = async (sessionId: string) => {
        const r = await fetch(`http://127.0.0.1:${port}/api/chat/auth-decision`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, txnId: 'txn-595', decision: 'approved' }),
        });
        const texto = await r.text();
        return { status: r.status, texto, corpo: JSON.parse(texto) as { success: boolean; code?: string; error?: string } };
    };

    console.log('\n=== S595 — o erro da decisão não vaza no painel ===\n');
    const casos: Array<[string, string, () => unknown, number]> = [
        ['erro comum', 'MARCA-A', () => new Error("ENOENT: no such file, open '/srv/privado/MARCA-A.db'"), 0],
        ['objeto com pilha', 'MARCA-B', () => ({ stack: 'Error\n    at /srv/privado/MARCA-B.js:10:5' }), 0],
        ['texto solto', 'MARCA-C', () => 'SQLITE_ERROR em MARCA-C', 0],
        ['depois do sinal de vida', 'MARCA-D', () => new Error('/srv/privado/MARCA-D'), 120],
    ];
    for (const [nome, marca, erro, espera] of casos) {
        adapter.workflowCallback = async () => { await esperar(espera); throw erro(); };
        const r = await decidir(`s595-${marca}`);
        assert(!r.texto.includes(marca) && !/srv|SQLITE|ENOENT|\bat \//.test(r.texto), `${nome}: nada do erro sai na resposta`, r.texto);
        assert(r.status === (espera ? 200 : 500) && r.corpo.success === false && r.corpo.code === 'erro_interno', '   a falha é dita, com o código', r);
        assert(/pode ter sido executada/.test(r.corpo.error ?? ''), '   e avisa que a ação pode ter rodado', r.corpo.error);
        await esperar(80);
        const linhas = fs.readFileSync(ARQUIVO_DE_LOG, 'utf-8').split('\n').filter(l => l.includes('auth_decision_failed'));
        assert(linhas.some(l => l.includes(marca) && l.includes('txn-595')), '   e o log guarda o erro e o pedido', linhas);
    }
    adapter.workflowCallback = async () => { /* termina sem responder */ };
    const mudo = await decidir('s595-mudo');
    assert(mudo.status === 500 && mudo.corpo.code === 'sem_resposta' && /sem produzir resposta/.test(mudo.corpo.error ?? ''), 'trabalho sem resposta: continua dito como é', mudo);

    const publico = path.join(__dirname, '../../dashboard/public');
    const textos = fs.readFileSync(path.join(publico, 'shared.js'), 'utf-8'), tela = fs.readFileSync(path.join(publico, 'index.html'), 'utf-8');
    for (const chave of ['auth_erro_interno', 'auth_sem_resposta']) {
        assert(textos.split(`${chave}:`).length === 4 && tela.includes(`t('${chave}')`), `a tela traduz ${chave} nos três idiomas`);
    }

    server.close();
    console.log(`\nS595 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
