/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S579
 *
 * Caso real (teste em instância isolada, 26/12/2026): a ação aprovada pelo painel, somada ao resto do objetivo, passou de 10
 * minutos. `POST /api/chat/auth-decision` esperava com um teto de relógio: a promessa era rejeitada enquanto a rota ainda
 * aguardava o callback (rejeição sem dono no processo), o painel recebia 500 e a resposta certa só aparecia na mensagem
 * seguinte. A espera passa a durar o que o trabalho durar (ADR-027).
 *
 * Real: a rota, o `WebChannelAdapter`, HTTP numa porta efêmera e o cliente público (`turn-client.js`). Imitado: o callback de
 * aprovação (só a duração e o desfecho importam). O relógio dos módulos sob teste anda 1.000 vezes mais rápido: 10 min = 600 ms.
 *
 * Execução: npx ts-node src/__tests__/regression/S579_DecisaoDoPainelEsperaOTrabalho.test.ts
 */

import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import type { AddressInfo } from 'net';

const setTimeoutReal = global.setTimeout;
const setIntervalReal = global.setInterval;
const acelerado = (ms?: number): number => (ms ?? 0) >= 5_000 ? (ms as number) / 1_000 : (ms ?? 0);
global.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => setTimeoutReal(fn, acelerado(ms), ...a)) as typeof setTimeout;
const sinaisAbertos = new Set<unknown>();   // os relógios de 30 s da rota
global.setInterval = ((fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
    const t = setIntervalReal(fn, acelerado(ms), ...a);
    if (ms === 30_000) sinaisAbertos.add(t);
    return t;
}) as typeof setInterval;
const clearIntervalReal = global.clearInterval;
global.clearInterval = ((t?: NodeJS.Timeout) => { sinaisAbertos.delete(t); clearIntervalReal(t); }) as typeof clearInterval;
const passar = (ms: number): Promise<void> => new Promise(r => setTimeoutReal(r, ms));

const semDono: unknown[] = [];
process.on('unhandledRejection', (e) => { semDono.push(e); });

/* eslint-disable @typescript-eslint/no-var-requires */
const { createChatRouter } = require('../../dashboard/routes/chat') as typeof import('../../dashboard/routes/chat');
const { WebChannelAdapter } = require('../../channels/WebChannelAdapter') as typeof import('../../channels/WebChannelAdapter');
/* eslint-enable @typescript-eslint/no-var-requires */

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string, detail?: unknown): void {
    if (condition) { console.log(`  ✅ ${message}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${message}`, detail ?? ''); failed++; }
}

const importEsm = new Function('u', 'return import(u)') as (u: string) => Promise<any>;

async function main(): Promise<void> {
    const adapter = new WebChannelAdapter();
    const app = express();
    app.use(express.json());
    app.use(rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false }));
    app.use('/api/chat', createChatRouter({ config: {}, controller: { getWebAdapter: () => adapter } } as any));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const cliente = await importEsm('data:text/javascript;base64,' + Buffer.from(fs.readFileSync(path.join(__dirname, '../../dashboard/public/turn-client.js'), 'utf-8')).toString('base64'));
    const turnos = cliente.createTurnClient({ baseUrl: base });
    const decidir = (sessionId: string) => turnos.decide({ sessionId, txnId: 'txn-1', decision: 'approved' });
    const cru = (sessionId: string) => fetch(`${base}/api/chat/auth-decision`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, txnId: 'txn-1', decision: 'approved' }) });
    const filaDe = (c: string) => (adapter as any).orphanedDeliveries.get(c);
    const abertas = () => (adapter as any).pending.size as number;

    try {
        console.log('\n=== S579-1 — trabalho de 15 min (900 ms no relógio do teste): a resposta chega a quem aprovou ===');
        adapter.workflowCallback = async (userId, _txn, _d, ctx) => {
            await passar(300);
            await adapter.sendDocument(userId, Buffer.from('x'), 'relatorio.txt');
            await passar(600);
            await adapter.send({ text: 'Feito, "tudo" certo.', format: 'markdown' }, ctx);
        };
        const longa = await decidir('s579-longa');
        assert(longa.kind === 'decided' && longa.text === 'Feito, "tudo" certo.', 'o cliente recebe o texto que o trabalho produziu', longa);
        assert(longa.attachments?.length === 1 && longa.attachments[0].fileName === 'relatorio.txt', 'o anexo feito no meio do trabalho vem junto', longa.attachments);
        assert(!filaDe('s579-longa'), 'nada fica para a próxima mensagem', filaDe('s579-longa'));

        console.log('\n=== S579-2 — a conexão não fica muda, e o corpo continua sendo JSON ===');
        const res = await cru('s579-viva');
        const corpo = await res.text();
        assert(res.status === 200 && /^application\/json/.test(res.headers.get('content-type') ?? ''), 'status 200 e tipo JSON', [res.status, res.headers.get('content-type')]);
        assert(/^ {5,}\{/.test(corpo), 'saíram sinais de vida durante a espera (um a cada 30 s)', corpo.slice(0, 60));
        assert(JSON.parse(corpo).success === true, 'o corpo com os espaços é JSON válido');

        console.log('\n=== S579-3 — trabalho curto: resposta comum, sem espaço na frente ===');
        adapter.workflowCallback = async (_u, _t, _d, ctx) => { await adapter.send({ text: 'rápido', format: 'plain' }, ctx); };
        const curta = await (await cru('s579-curta')).text();
        assert(curta.startsWith('{') && JSON.parse(curta).response === 'rápido', 'nada muda para quem responde logo', curta);

        console.log('\n=== S579-4 — falhas ===');
        adapter.workflowCallback = async () => { throw new Error('quebrou'); };
        const cedo = await cru('s579-cedo');
        assert(cedo.status === 500 && ((await cedo.json()) as any).code === 'erro_interno', 'falha logo no início → 500 com o código da falha (o motivo vai para o log: S595)', cedo.status);
        adapter.workflowCallback = async (userId) => { await adapter.sendDocument(userId, Buffer.from('x'), 'parcial.txt'); await passar(200); throw new Error('quebrou depois'); };
        const tarde = await decidir('s579-tarde');
        assert(tarde.kind === 'rejected' && /erro interno/.test(tarde.error), 'falha depois do primeiro sinal de vida → o cliente recebe a falha', tarde);
        assert(filaDe('s579-tarde')?.[0]?.attachments?.[0]?.fileName === 'parcial.txt', 'o arquivo já pronto não se perde: vai na próxima resposta', filaDe('s579-tarde'));
        adapter.workflowCallback = async () => { /* termina sem responder */ };
        const mudo = await cru('s579-mudo');
        assert(mudo.status === 500 && /sem produzir resposta/.test(((await mudo.json()) as any).error), 'trabalho que acaba sem responder → 500 na hora, sem espera eterna', mudo.status);

        console.log('\n=== S579-5 — quem aprovou fecha a página no meio ===');
        let terminou = false;
        adapter.workflowCallback = async (_u, _t, _d, ctx) => { await passar(400); await adapter.send({ text: 'fim', format: 'plain' }, ctx); terminou = true; };
        const corpoReq = JSON.stringify({ sessionId: 's579-saiu', txnId: 'txn-1', decision: 'approved' });
        const req = http.request({ host: '127.0.0.1', port, path: '/api/chat/auth-decision', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(corpoReq) } });
        req.on('error', () => { /* derrubada de propósito */ });
        req.end(corpoReq);
        await passar(100);
        req.destroy();
        await passar(600);
        assert(terminou, 'o trabalho segue até o fim');
        assert((await decidir('s579-depois')).kind === 'decided', 'o servidor continua respondendo');

        assert(abertas() === 0, 'nenhuma espera ficou aberta', abertas());
        assert(sinaisAbertos.size === 0, 'nenhum sinal de vida continua depois da resposta', sinaisAbertos.size);
        assert(semDono.length === 0, 'nenhuma rejeição sem dono no processo', semDono.map(String));
    } finally {
        await adapter.stop();
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S579 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error('S579 erro inesperado:', err); process.exit(1); });
