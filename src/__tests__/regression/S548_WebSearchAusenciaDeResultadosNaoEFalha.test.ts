/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S548 (Bug C: web_search classificando ausência de resultados como falha)
 *
 * Cobre os 8 cenários obrigatórios:
 * 1. Busca com resultados → success: true
 * 2. Busca sem resultados (fontes válidas com 0 itens) → success: true informando claramente
 * 3. Todas as fontes indisponíveis → success: false
 * 4. Falha parcial de fontes (com e sem resultados) → success: true informando limitações
 * 5. Rate-limit (HTTP 429 total → success: false; parcial → success: true citando HTTP 429)
 * 6. Respostas HTTP 200 inválidas ou malformadas → tratadas como falha da fonte, nunca 0 resultados
 * 7. Integração com AgentLoop → web_search com 0 resultados grava success: true no trace (sem subToolFailures)
 * 8. Integração com GoalExecutionLoop → passo web_search com 0 resultados conclui em 1 ciclo sem retry/replan
 *
 * Execução: npx ts-node src/__tests__/regression/S548_WebSearchAusenciaDeResultadosNaoEFalha.test.ts
 */

import { WebSearchTool } from '../../tools/web_search';
import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { makeLoop, makeGoal, channelContext } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) {
        console.log(`  ✅ ${msg}`);
        passed++;
    } else {
        console.error(`  ❌ FALHOU: ${msg}`, detail ?? '');
        failed++;
    }
}

type Resposta = { status: number; body: string } | { erro: Error };

const RSS_VAZIO = '<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel><title>Bing</title></channel></rss>';
const RSS_ITEM = '<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel><item><title>Notícia</title><link>https://exemplo.test/n1</link><description>Resumo</description></item></channel></rss>';
const WIKI_VAZIO = JSON.stringify({ batchcomplete: '', query: { search: [] } });
const WIKI_ITEM = JSON.stringify({ batchcomplete: '', query: { search: [{ title: 'Sapientia', snippet: 'termo latino' }] } });

function ehDoDominio(url: string, dominio: string): boolean {
    const host = new URL(url).hostname;
    return host === dominio || host.endsWith(`.${dominio}`);
}

function instalarFetch(rotear: (url: string) => Resposta): () => void {
    const original = global.fetch;
    (global as any).fetch = async (input: unknown) => {
        const r = rotear(String(input));
        if ('erro' in r) throw r.erro;
        return {
            ok: r.status >= 200 && r.status < 300,
            status: r.status,
            headers: { get: () => 'application/json; charset=utf-8' },
            text: async () => r.body,
            json: async () => JSON.parse(r.body),
        };
    };
    return () => { (global as any).fetch = original; };
}

async function main(): Promise<void> {
    const envOrig = {
        SEARXNG_URL: process.env.SEARXNG_URL,
        GOOGLE_SEARCH_API_KEY: process.env.GOOGLE_SEARCH_API_KEY,
        GOOGLE_SEARCH_CX: process.env.GOOGLE_SEARCH_CX,
    };
    delete process.env.GOOGLE_SEARCH_API_KEY;
    delete process.env.GOOGLE_SEARCH_CX;
    delete process.env.SEARXNG_URL;

    const tool = new WebSearchTool();

    try {
        console.log('\n=== S548-1 — Busca com resultados ===');
        {
            const restore = instalarFetch((url) => ehDoDominio(url, 'bing.com') ? { status: 200, body: RSS_ITEM } : { status: 200, body: WIKI_VAZIO });
            try {
                const r = await tool.execute({ query: 'noticia teste', read_pages: false });
                assert(r.success === true && r.output.includes('Notícia'), 'busca com resultados retorna success=true', r);
            } finally { restore(); }
        }

        console.log('\n=== S548-2 — Busca sem resultados (fontes válidas com 0 itens) ===');
        {
            const restore = instalarFetch((url) => ehDoDominio(url, 'bing.com') ? { status: 200, body: RSS_VAZIO } : { status: 200, body: WIKI_VAZIO });
            try {
                const r = await tool.execute({ query: 'sapientia-inexistente-xyz', read_pages: false });
                assert(r.success === true && !r.error, 'busca sem resultados legítima retorna success=true', r);
                assert(r.output.includes('Resultados agregados: 0') && r.output.includes('Nenhum resultado para "sapientia-inexistente-xyz"'),
                    'saída informa claramente que nada foi encontrado', r.output);
            } finally { restore(); }
        }

        console.log('\n=== S548-3 — Todas as fontes indisponíveis ===');
        {
            const restore = instalarFetch(() => ({ erro: new Error('ECONNREFUSED') }));
            try {
                const r = await tool.execute({ query: 'qualquer', read_pages: false });
                assert(r.success === false && /indisponível/i.test(r.error ?? ''), 'todas indisponíveis retorna success=false', r);
            } finally { restore(); }
        }

        console.log('\n=== S548-4 — Falha parcial de fontes (com e sem resultados) ===');
        {
            const restore1 = instalarFetch((url) => ehDoDominio(url, 'bing.com') ? { status: 502, body: 'Bad Gateway' } : { status: 200, body: WIKI_ITEM });
            try {
                const r = await tool.execute({ query: 'sapientia', read_pages: false });
                assert(r.success === true && r.output.includes('Fonte falhou: Bing News: HTTP 502'), 'falha parcial com resultados retorna success=true + observação', r);
            } finally { restore1(); }

            const restore2 = instalarFetch((url) => ehDoDominio(url, 'bing.com') ? { status: 502, body: 'Bad Gateway' } : { status: 200, body: WIKI_VAZIO });
            try {
                const r = await tool.execute({ query: 'termo-raro', read_pages: false });
                assert(r.success === true && r.output.includes('Fonte falhou: Bing News: HTTP 502') && r.output.includes('nas fontes que responderam (Wikipedia)'),
                    'falha parcial sem resultados retorna success=true informando limitações', r);
            } finally { restore2(); }
        }

        console.log('\n=== S548-5 — Rate-limit (HTTP 429) ===');
        {
            process.env.SEARXNG_URL = 'http://searx.local:8888';
            const restoreAll429 = instalarFetch(() => ({ status: 429, body: 'Too Many Requests' }));
            try {
                const r = await tool.execute({ query: 'rate limit', read_pages: false });
                assert(r.success === false && /HTTP 429/.test(r.error ?? ''), 'HTTP 429 em todas as fontes retorna success=false com HTTP 429', r);
            } finally { restoreAll429(); }

            const restorePartial429 = instalarFetch((url) => {
                if (ehDoDominio(url, 'searx.local')) return { status: 429, body: 'Too Many Requests' };
                if (ehDoDominio(url, 'bing.com')) return { status: 200, body: RSS_VAZIO };
                return { status: 200, body: WIKI_VAZIO };
            });
            try {
                const r = await tool.execute({ query: 'rate limit parcial', read_pages: false });
                assert(r.success === true && /SearXNG: HTTP 429/.test(r.output), 'HTTP 429 parcial informa limitação do SearXNG', r);
            } finally { restorePartial429(); delete process.env.SEARXNG_URL; }
        }

        console.log('\n=== S548-6 — Respostas HTTP 200 inválidas ou malformadas ===');
        {
            process.env.SEARXNG_URL = 'http://searx.local:8888';
            const restoreInvalid = instalarFetch((url) => {
                if (ehDoDominio(url, 'bing.com')) return { status: 200, body: '<html><body>Captcha challenge</body></html>' };
                if (ehDoDominio(url, 'wikipedia.org')) return { status: 200, body: JSON.stringify({ error: { code: 'badquery', info: 'Invalid' } }) };
                if (ehDoDominio(url, 'searx.local')) return { status: 200, body: '{not-valid-json' };
                return { status: 200, body: '{}' };
            });
            try {
                const r = await tool.execute({ query: 'malformado', read_pages: false });
                assert(r.success === false && /indisponível/i.test(r.error ?? ''), 'HTTP 200 inválido em todas as fontes retorna success=false (nunca 0 resultados válidos)', r);
                assert(/não é RSS\/XML/.test(r.error ?? '') && /Wikipedia API error/.test(r.error ?? ''),
                    'mensagem diagnostica payloads HTTP 200 inválidos por fonte', r.error);
            } finally { restoreInvalid(); delete process.env.SEARXNG_URL; }

            // SearXNG HTTP 200 sem campo `results` não conta como resposta válida (demais fontes retornam 0 resultados válidos)
            process.env.SEARXNG_URL = 'http://searx.local:8888';
            const restoreMissingResults = instalarFetch((url) => {
                if (ehDoDominio(url, 'searx.local')) return { status: 200, body: JSON.stringify({ ok: true }) };
                if (ehDoDominio(url, 'bing.com')) return { status: 200, body: RSS_VAZIO };
                return { status: 200, body: WIKI_VAZIO };
            });
            try {
                const r = await tool.execute({ query: 'missing results', read_pages: false });
                assert(r.success === true && /SearXNG: Resposta HTTP 200 inválida/.test(r.output),
                    'SearXNG HTTP 200 sem results[] é tratado como falha da fonte', r);
            } finally { restoreMissingResults(); delete process.env.SEARXNG_URL; }

            // Google Custom Search HTTP 200 inválido (sem estrutura e com error)
            process.env.GOOGLE_SEARCH_API_KEY = 'test-key';
            process.env.GOOGLE_SEARCH_CX = 'test-cx';
            const restoreGoogleInvalid = instalarFetch((url) => {
                if (ehDoDominio(url, 'googleapis.com')) return { status: 200, body: JSON.stringify({ ok: true }) };
                if (ehDoDominio(url, 'bing.com')) return { status: 200, body: RSS_VAZIO };
                return { status: 200, body: WIKI_VAZIO };
            });
            try {
                const r = await tool.execute({ query: 'google invalid', read_pages: false });
                assert(r.success === true && /Google Custom Search: Resposta HTTP 200 inválida/.test(r.output),
                    'Google Search HTTP 200 sem estrutura esperada é tratado como falha da fonte', r);
            } finally { restoreGoogleInvalid(); }

            const restoreGoogleApiErr = instalarFetch((url) => {
                if (ehDoDominio(url, 'googleapis.com')) return { status: 200, body: JSON.stringify({ error: { code: 403, message: 'Quota exceeded' } }) };
                if (ehDoDominio(url, 'bing.com')) return { status: 200, body: RSS_VAZIO };
                return { status: 200, body: WIKI_VAZIO };
            });
            try {
                const r = await tool.execute({ query: 'google api error', read_pages: false });
                assert(r.success === true && /Google Search API error: Quota exceeded/.test(r.output),
                    'Google Search HTTP 200 com data.error é tratado como falha da fonte', r);
            } finally {
                restoreGoogleApiErr();
                delete process.env.GOOGLE_SEARCH_API_KEY;
                delete process.env.GOOGLE_SEARCH_CX;
            }
        }

        console.log('\n=== S548-7 — Integração com AgentLoop / ObserverValidator (sem falha no trace nem bloqueio) ===');
        {
            const { AgentLoop } = require('../../loop/AgentLoop');
            const { ObserverValidator } = require('../../loop/ObserverValidator');
            const trace = {
                id: 'trace_s548',
                sessionId: 'sess_s548',
                userInput: 'verificar nome inventado',
                startTime: Date.now(),
                steps: [] as any[],
                status: 'running',
            };
            const restore = instalarFetch((url) => ehDoDominio(url, 'bing.com') ? { status: 200, body: RSS_VAZIO } : { status: 200, body: WIKI_VAZIO });
            try {
                const res = await tool.execute({ query: 'veritas-nexus-9988', read_pages: false });
                trace.steps.push({ step: 1, type: 'tool_call', timestamp: Date.now(), data: { tool: 'web_search', input: { query: 'veritas-nexus-9988' } } });
                trace.steps.push({ step: 1, type: 'tool_result', timestamp: Date.now(), data: { tool: 'web_search', success: res.success, output: res.output, error: res.error } });
                const evidences = (AgentLoop as any).evidencesFromTrace(trace);
                const pfFake = { getBudgetAuxiliar: () => ({ timeoutMs: 30_000, origem: 'padrao', latenciaTipicaMs: null }), chatWithFallback: async () => ({ status: 'success', content: '{}', attempts: [] }) } as any;
                const obs = new ObserverValidator(pfFake);
                const commit = await obs.validateResponseCommit(
                    'verificar nome inventado',
                    'web_search',
                    res.output,
                    'Não encontrei nenhum resultado existente para veritas-nexus-9988 nas fontes consultadas.',
                );
                assert(res.success === true && evidences.length === 1 && evidences[0].tool === 'web_search' && commit.valid === true && commit.blocked === false,
                    'AgentLoop/ObserverValidator tratam web_search com 0 resultados como execução válida sem falha', { res, evidences, commit });
            } finally { restore(); }
        }

        console.log('\n=== S548-8 — Integração com GoalExecutionLoop (sem retry/replan em 0 resultados) ===');
        {
            permissionRegistry.setMode(OperationalMode.DEVELOPER, 'test-s548', true);
            const restore = instalarFetch((url) => ehDoDominio(url, 'bing.com') ? { status: 200, body: RSS_VAZIO } : { status: 200, body: WIKI_VAZIO });
            try {
                ToolRegistry.register(tool);
                const { loop, goalStore } = makeLoop({ achieved: true, summary: 'Nenhum conflito encontrado para o nome.' }, { formatoDoMotor: true });
                let replanCalls = 0;
                (loop as any).planner.replan = async () => { replanCalls++; return { steps: [], strategy: 'x' }; };
                (loop as any).semanticValidator = {
                    validate: async () => ({ result: 'relevant', confidence: 0.95, shouldDowngradeToPartial: false, shouldPromoteToConfidentSuccess: true }),
                };

                const g = makeGoal(goalStore, [
                    { id: 'step_1', description: 'Pesquisar se o nome veritas-nexus-9988 já existe', toolName: 'web_search', toolArgs: { query: 'veritas-nexus-9988', read_pages: false }, status: 'pending', fallbackSteps: [] },
                ]);
                const res: any = await (loop as any).runLoop(g, channelContext, undefined, 0, 0);
                const finalGoal = goalStore.getById(g.id)!;
                assert(res.success === true && finalGoal.status === 'completed', 'GoalExecutionLoop conclui com sucesso quando web_search retorna 0 resultados', res);
                assert(res.totalReplans === 0 && replanCalls === 0 && finalGoal.attempts.length === 1,
                    'nenhum retry ou replan disparado para ausência legítima de resultados', { totalReplans: res.totalReplans, replanCalls, attempts: finalGoal.attempts.length });
            } finally {
                restore();
                permissionRegistry.setMode(OperationalMode.SAFE, 'test-s548-restore');
            }
        }
    } finally {
        if (envOrig.SEARXNG_URL) process.env.SEARXNG_URL = envOrig.SEARXNG_URL;
        if (envOrig.GOOGLE_SEARCH_API_KEY) process.env.GOOGLE_SEARCH_API_KEY = envOrig.GOOGLE_SEARCH_API_KEY;
        if (envOrig.GOOGLE_SEARCH_CX) process.env.GOOGLE_SEARCH_CX = envOrig.GOOGLE_SEARCH_CX;
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S548 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    if (failed > 0) process.exitCode = 1;
}

main().catch(err => {
    console.error('S548 erro inesperado:', err);
    process.exitCode = 1;
});
