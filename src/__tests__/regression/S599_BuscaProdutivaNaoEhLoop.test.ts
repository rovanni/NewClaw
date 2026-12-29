/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S599 (28/12/2026)
 *
 * INCIDENTE (produção, vigilantes agendados, 28/12/2026):
 *  - 17:00 e 19:00: 8 e 9 buscas diferentes, todas com páginas novas, foram cortadas na 6ª pela trava de grupo, que contava toda
 *    chamada. Na resposta final o modelo pediu ferramenta em vez de escrever, duas vezes, e saiu "Execução interrompida pela trava
 *    de segurança (group:search:loop)…".
 *  - 19:30: o modelo escreveu três avisos de e-mail inventados sem rodar o script. O juiz barrou, e a rodada se perdeu.
 *
 * REGRESSÃO SE: busca que traz página nova voltar a contar como loop; busca vazia, repetida ou com falha deixar de contar; o modelo
 * que pede ferramenta na resposta final não for avisado disso; o aviso à pessoa citar trava ou ferramenta; o disparo que não
 * executou nada não for refeito, ou o que executou algo for refeito.
 *
 * Execução: npx ts-node src/__tests__/regression/S599_BuscaProdutivaNaoEhLoop.test.ts
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { AgentLoop, SameToolLoopTracker, avisoDeFerramentaNaSintese } from '../../loop/AgentLoop';
import type { ProcessedResult } from '../../loop/agentLoopTypes';
import { traceManager } from '../../core/ExecutionTrace';
import { rodarDisparo } from '../../services/SchedulerService';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const LIMITE = 6; // MAX_GROUP_CALLS
const achou = (q: string, ...urls: string[]) => `Consulta: ${q}\nConsultado em: ${new Date().toISOString()}\n${urls.map(u => `URL: ${u}`).join('\n')}`;

/** O turno real, com um modelo que faz `buscas` buscas (três por passo, como na produção) e depois responde como `final` mandar. */
async function turno(buscas: number, saida: (n: number) => string, final: (n: number, mensagens: string) => { content: string; toolCalls?: unknown[] }) {
    let feitas = 0;
    let finais = 0;
    const ok = (r: object) => ({ status: 'success', content: '', attempts: [{ provider: 'fake', model: 'fake', duration: 1, status: 'success' }], ...r });
    const pf = {
        chatWithFallback: async (mensagens: unknown, defs: Array<{ name: string }> | undefined) => {
            const temBusca = (defs?.length ?? 0) > 0; // no laço do turno; o roteador e a resposta final vão sem lista
            if (temBusca && feitas < buscas) return ok({ toolCalls: [0, 1, 2].map(i => ({ id: `c${feitas + i}`, name: 'web_search', arguments: { query: `consulta ${feitas + i}` } })) });
            if (feitas === 0) return ok({ content: 'ok' });
            return ok(final(++finais, JSON.stringify(mensagens)));
        },
        getProvider: () => ({ name: 'fake' }), getDefaultProvider: () => 'ollama',
        getProviderWithModel: () => ({ chat: async () => ({ status: 'success', content: '{}' }) }),
    } as never;
    const db = new Database(':memory:');
    const loop = new AgentLoop(pf, { semanticSearch: async () => [], addMessage: async () => {}, getDatabase: () => db, getPreferences: () => [] } as never,
        { languageDirective: 'pt-BR', systemPrompt: 'teste' } as never, { recordPattern: () => {}, getPatterns: () => [] } as never,
        { getAllSkills: () => [], loadAll: () => [] } as never, { store: () => {} } as never,
        { store: () => {}, getStats: () => ({}), recordFromLoop: () => {}, getToolStats: () => [] } as never);
    loop.setSessionContext({
        buildLLMMessages: async () => ({ messages: [{ role: 'user', content: 'pesquise concursos na web' }], stats: { fromCheckpoint: false, recentMessages: 0, totalTranscriptEntries: 0, semanticContextUsed: false, tokenEstimate: 0, budgetUsed: 0, budgetMax: 4000 } }),
        getContextBuilder: () => ({ getLastBuildMetadata: () => ({}) }),
        getSessionManager: () => ({ recordToolCall: async () => {} }),
    } as never);
    loop.registerTool({ name: 'web_search', description: 'busca', parameters: {}, execute: async () => ({ success: true, output: saida(feitas++) }) } as never);
    (loop as never as { commitResponse: (t: string) => Promise<string> }).commitResponse = async t => t; // o juiz não é o assunto aqui
    const r = await loop.run('conv_s599', 'pesquise concursos na web', 'u', { channel: 'web', chatId: 'conv_s599', userId: 'u' } as never);
    return { feitas, r: (typeof r === 'string' ? { text: r } : r) as ProcessedResult };
}

(async () => {
    console.log('\n🧪 S599 — busca que traz página nova não é loop\n');

    console.log('=== 1. O que conta como improdutivo no grupo ===');
    {
        const t = new SameToolLoopTracker();
        const n = Array.from({ length: 9 }, (_, i) => t.recordGroup('search', 'web_search', undefined, true, achou(`q${i}`, `https://ex.test/${i}`)));
        assert(n.every(x => x === 0), '9 buscas com página nova: nenhuma conta', n);
        assert(t.recordGroup('search', 'web_search', undefined, true, achou('outra', 'https://ex.test/1', 'https://ex.test/2')) === 1, 'só páginas já vistas, com consulta e hora diferentes: conta');
        assert(t.recordGroup('search', 'web_search', undefined, true, 'Consulta: z\nResultados agregados: 0') === 2, 'busca vazia: conta');
        assert(t.recordGroup('search', 'web_navigate', 'open', false, '') === 3, 'falha: conta, e a contagem é do grupo');
        assert(t.recordGroup('search', 'web_navigate', 'open', true, 'URL: https://ex.test/1') === 3, 'abrir a página que a busca listou é novo');
        assert(t.recordGroup('search', 'web_navigate', 'open', true, 'URL: https://ex.test/1') === 4, 'abrir a mesma página de novo: conta');
        assert(t.record('web_search', true, 'x') === 0, 'a contagem por ferramenta não se mistura com a do grupo');
    }

    console.log('=== 2. O turno real ===');
    {
        const ok = await turno(9, i => achou(`q${i}`, `https://ex.test/${i}`), () => ({ content: 'Achei dois concursos abertos para o seu perfil.' }));
        assert(ok.feitas === 9 && ok.r.text.startsWith('Achei dois concursos'), '9 buscas produtivas terminam, com a resposta', ok);
        const vazio = await turno(12, i => `Consulta: q${i}\nResultados agregados: 0`, () => ({ content: 'Não encontrei nenhum concurso nas fontes consultadas.' }));
        assert(vazio.feitas === LIMITE && vazio.r.text.startsWith('Não encontrei'), 'buscas sempre vazias param no limite', vazio);
    }

    console.log('=== 3. O modelo pede ferramenta na resposta final ===');
    {
        const pede = { content: '', toolCalls: [{ id: 'f', name: 'web_search', arguments: { query: 'mais' } }] };
        let segunda = '';
        const r = await turno(12, () => 'Resultados agregados: 0', (n, msgs) => n === 1 ? pede : (segunda = msgs, { content: '[SEM_AVISO]' }));
        assert(/Você acabou de pedir web_search em vez de responder/.test(segunda), 'a segunda tentativa diz que o pedido não rodou', segunda.slice(-600));
        assert(r.r.text.trim() === '[SEM_AVISO]' && !r.r.naoConcluido, 'e a resposta curta do disparo passa inteira', r.r);
        const nunca = await turno(12, () => 'Resultados agregados: 0', () => pede);
        assert(nunca.r.naoConcluido === 'sem_resposta' && /^Parei antes de concluir/.test(nunca.r.text) && !/trava|web_search|group:/.test(nunca.r.text), 'pediu de novo: aviso em palavras comuns, com o sinal', nunca.r);
        assert(avisoDeFerramentaNaSintese({ toolCalls: undefined }) === '', 'sem pedido de ferramenta, nada a dizer');
    }

    console.log('=== 4. Nada executado: o turno devolve o sinal ===');
    {
        const reprovado = { validar: async () => ({ veredito: { estado: 'reprovado', extras: { tipo_de_falha: 'claimed_without_execution', mensagem_ao_usuario: 'O script não rodou.' } } }) };
        const julgar = async (comFerramenta: boolean, estado: string) => {
            const st: Record<string, unknown> = { lastToolExecution: null, exigeFerramenta: true };
            const a = Object.assign(Object.create(AgentLoop.prototype), { getTurnState: () => st, memory: { getPreferences: () => [] },
                motorDeValidacao: estado === 'reprovado' ? reprovado : { validar: async () => ({ veredito: { estado, extras: {} } }) } });
            const tr = traceManager.startTrace('s599', 'x');
            if (comFerramenta) traceManager.addStep(tr, 'tool_call', { tool: 'exec_command', input: {} });
            const texto = await a.commitResponse('📩 E-mail inventado', 'rode o script', tr, 'c', undefined, 0, undefined);
            return { texto, sinal: st.naoConcluido };
        };
        const inventou = await julgar(false, 'reprovado');
        assert(inventou.texto === 'O script não rodou.' && inventou.sinal === 'sem_execucao', 'reprovada e sem ferramenta: sem_execucao', inventou);
        assert((await julgar(true, 'reprovado')).sinal === undefined, 'com ferramenta já pedida: sem sinal, para não repetir efeito');
        assert((await julgar(false, 'aprovado')).sinal === undefined, 'aprovada: sem sinal');
    }

    console.log('=== 5. O disparo é refeito uma vez ===');
    {
        const disparo = async (...rs: Array<string | ProcessedResult>) => {
            const pedidos: string[] = [];
            const r = await rodarDisparo('PEDIDO', 'Vigilante', async p => { pedidos.push(p); return rs[pedidos.length - 1]; });
            return { pedidos, texto: typeof r === 'string' ? r : r.text };
        };
        const nada: ProcessedResult = { text: 'O script não rodou.', naoConcluido: 'sem_execucao' };
        const boa = await disparo(nada, 'E-mail de verdade');
        assert(boa.pedidos.length === 2 && boa.pedidos[1].startsWith('PEDIDO') && boa.texto === 'E-mail de verdade', 'não executou nada: tenta de novo, e o aviso certo sai limpo', boa);
        const ruim = await disparo(nada, nada, 'não deveria chegar aqui');
        assert(ruim.pedidos.length === 2 && ruim.texto === '⚠️ Tarefa agendada "Vigilante": O script não rodou.', 'duas vezes sem executar: para e diz qual tarefa', ruim);
        const semResposta = await disparo({ text: 'Parei.', naoConcluido: 'sem_resposta' });
        assert(semResposta.pedidos.length === 1 && semResposta.texto.includes('"Vigilante"'), 'ferramentas já rodaram: não refaz, só identifica', semResposta);
        assert((await disparo('[SEM_AVISO]')).pedidos.length === 1, 'disparo normal roda uma vez');
        const fonte = fs.readFileSync(path.join(__dirname, '../../core/AgentController.ts'), 'utf-8');
        assert(/const result = await rodarDisparo\(prompt, label, pedido =>/.test(fonte), 'o agendador usa rodarDisparo');
        const laco = fs.readFileSync(path.join(__dirname, '../../loop/AgentLoop.ts'), 'utf-8');
        assert((laco.match(/sameToolTracker\.recordGroup\(/g) ?? []).length === 2 && !/(gCount|agCount) >= MAX_GROUP_CALLS/.test(laco), 'os dois caminhos (nativo e JSON) usam a mesma regra');
    }

    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
