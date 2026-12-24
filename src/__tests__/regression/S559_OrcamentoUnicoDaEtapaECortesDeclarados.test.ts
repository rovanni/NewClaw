/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S559
 * Uma medida só da janela para montar a etapa e para parar o agente; e nenhum corte calado na saída das ferramentas.
 *
 * ORIGEM (revisão de 23/12/2026, dois defeitos com a mesma causa — tetos que não se falavam):
 *   1. A etapa de um objetivo era montada até a capacidade inteira do MODEL_CHAT, e o agente parava ao passar da mesma
 *      capacidade: com as instruções, as ferramentas e a conversa por cima, a etapa já começava acima do limite.
 *   2. O teto total do contexto era sempre o num_ctx − 4.000 (28.768 tokens), também para um modelo de nuvem com 1.048.576:
 *      na VPS, 6 de 1.100 montagens de um objetivo longo jogaram fora quase toda a conversa.
 * E a auditoria dos cortes: exec_command, ssh_exec, read_document e a leitura de páginas cortavam sem dizer.
 *
 * REGRESSÃO SE: a etapa voltar a ser medida sem o resto do contexto ou por outro modelo; as ferramentas ou os argumentos das
 * chamadas saírem da conta; a janela grande voltar a ser cortada no num_ctx; ou uma ferramenta cortar sem declarar.
 *
 * Execução: npx ts-node src/__tests__/regression/S559_OrcamentoUnicoDaEtapaECortesDeclarados.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';

const PASTA = fs.mkdtempSync(path.join(os.tmpdir(), 'newclaw-s559-'));
process.env.WORKSPACE_DIR = PASTA;
delete process.env.OLLAMA_NUM_CTX;

import { avisoDoTrecho } from '../../loop/agentLoopTypes';
import { AgentLoop } from '../../loop/AgentLoop';
import { WorkflowEngine } from '../../loop/WorkflowEngine';
import { PlanStep } from '../../loop/GoalTypes';
import { caracteresQueCabem } from '../../core/providerTypes';
import { SessionManager } from '../../session/SessionManager';
import { SessionContext } from '../../session/SessionContext';
import { MemoryManager } from '../../memory/MemoryManager';
import { ExecCommandTool } from '../../tools/exec_command';
import { SshExecTool } from '../../tools/ssh_exec';
import { ReadDocumentTool } from '../../tools/read_document';
import { WebNavigateTool } from '../../tools/web_navigate';
import { WebSearchTool } from '../../tools/web_search';
import { extractStaticContent } from '../../shared/pageContentReader';
import { makeLoop, makeGoal, emptyState } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const TAREFA = 'Resumir o inventário fictício';
const FIM = 'O inventário tem 3 itens.';
interface Vista { mensagens: Array<{ role: string; content: string; toolCalls?: unknown }>; ferramentas: number; total: number; nomes: string[] }
interface Opcoes {
    /** Janela do modelo do turno; ausente = não medida. */
    janela?: number;
    /** Capacidade que o GoalExecutionLoop mede (a do MODEL_CHAT). */
    tetoDoChat: number;
    resultadoAnterior: number;
    /** Tamanho do que cada chamada de ferramenta da etapa devolve, na ordem. */
    saidas: number[];
    descricaoDaFerramenta?: number;
    argumento?: number;
    /** ADR-061: o que vem no fim da primeira saída da ferramenta (a nota do corte), e o `read_document` registrado. */
    notaDaSaida?: string;
    comLeitor?: boolean;
    permitidas?: string[];
}

/** Uma etapa real: GoalExecutionLoop → AgentLoop → SessionContext → ContextBudget. Só o modelo e o roteador são falsos. */
async function etapa(o: Opcoes) {
    const db = new (Database as any)(':memory:');
    const memoria = new MemoryManager(db);
    const sm = new SessionManager({ transcriptDir: fs.mkdtempSync(path.join(PASTA, 'sessao-')) }, memoria);
    const agente = new AgentLoop(
        { chatWithFallback: async () => ({ status: 'success', content: 'x', attempts: [] }), getProvider: () => ({ name: 'fake' }), getDefaultProvider: () => 'ollama',
            getProviderWithModel: () => ({ chat: async () => ({ status: 'success', content: '{}' }) }),
            janelaMedida: async () => (o.janela ? { tokens: o.janela, origem: 'teste' } : undefined) } as any,
        memoria as any,
        { languageDirective: 'pt-BR', systemPrompt: 'teste S559' } as any,
        { recordPattern: () => {}, getPatterns: () => [] } as any,
        { getSkillContextForQuery: async () => '', getAllSkills: () => [], loadAll: () => [], getSkillParaCarregar: () => undefined } as any,
        { store: () => {} } as any, { store: () => {}, getStats: () => ({}), getToolStats: () => [], recordFromLoop: () => {} } as any,
    ) as any;
    let executadas = 0;
    agente.registerTool({
        name: 'consultar', description: 'consulta'.padEnd(o.descricaoDaFerramenta ?? 0, ' x'),
        parameters: { type: 'object', properties: { alvo: { type: 'string' } } },
        execute: async () => ({ success: true, output: `lote ${++executadas} `.padEnd(o.saidas[executadas - 1] ?? 10, 'dado ') + (executadas === 1 ? o.notaDaSaida ?? '' : '') }),
    });
    if (o.comLeitor) agente.registerTool({ name: 'read_document', description: 'lê documento', parameters: { type: 'object', properties: { filename: { type: 'string' } } }, execute: async () => ({ success: true, output: 'x' }) });
    agente.workflowEngine = new WorkflowEngine();
    agente.intentRouter = { route: async () => ({
        intent: 'pedido', category: 'information', executionMode: 'hybrid', confidence: 0.5, source: 'llm', modelCategory: 'chat',
        riskLevel: 'low', cognitiveLoad: 'low', requiresTools: true, requiresMemory: false, requiresReasoning: true, trace: { steps: [] },
    }) };
    agente.sessionContext = new SessionContext(sm, memoria);
    agente.commitResponse = async (t: string) => t;
    agente.tryValidateTool = async () => {};
    const vistas: Vista[] = [];
    agente.callLLMWithFallback = async (mensagens: any[], defs: unknown[], _p: unknown, _s: unknown, fase = 'loop') => {
        if (fase !== 'loop') return { status: 'success', content: FIM, attempts: [], interrupted: false };
        const ferramentas = defs.reduce((n: number, d) => n + JSON.stringify(d).length, 0);
        const total = ferramentas + mensagens.reduce((n, m) => n + String(m.content ?? '').length + (m.toolCalls ? JSON.stringify(m.toolCalls).length : 0), 0);
        vistas.push({ mensagens: mensagens.map(m => ({ ...m })), ferramentas, total, nomes: defs.map((d: any) => d.name) });
        const n = vistas.length;
        if (n > o.saidas.length) return { status: 'success', content: FIM, attempts: [], interrupted: false };
        return { status: 'success', content: '', toolCalls: [{ id: `c${n}`, name: 'consultar', arguments: { alvo: `alvo ${n} `.padEnd(o.argumento ?? 0, 'z') } }], attempts: [], interrupted: false };
    };

    const { loop, goalStore } = makeLoop({ achieved: true, summary: 'ok' });
    (loop as any).providerFactory.tetoDeEntrada = async () => ({ chars: o.tetoDoChat, origem: 'teste' });
    (loop as any).agentLoop = agente;
    const plano: PlanStep[] = [
        { id: 's1', description: 'ler o inventário', toolName: 'read', toolArgs: { path: 'inventario.txt' }, status: 'completed', fallbackSteps: [] },
        { id: 's2', description: TAREFA, status: 'pending', fallbackSteps: [] },
    ];
    const anterior = 'INICIO-ANTERIOR ' + 'linha '.repeat(Math.ceil(o.resultadoAnterior / 6)).slice(0, o.resultadoAnterior - 32) + ' FIM-ANTERIOR...';
    const goal = makeGoal(goalStore, plano, { attempts: [{
        id: 'a1', planStepId: 's1', planGeneration: 0, toolName: 'read', args: { path: 'inventario.txt' }, result: 'success',
        output: anterior, durationMs: 1, executedAt: 1,
    }] } as any);
    // Ferramenta já carregada pelo objetivo: vai com a definição inteira (as outras vão só no catálogo, com a descrição curta).
    (loop as any).ferramentasCarregadasDoGoal(goal.id).add('consultar');
    // A conversa que já existia: a mesma chave que o turno usa (canal do contexto + conversa do objetivo).
    const chave = { channel: 'test', userId: goal.conversationId };
    const t = await sm.getOrCreateSession(chave);
    for (let i = 1; i <= 4; i++) { await sm.recordUserMessage(chave, `CONVERSA-${i} ${'fala '.repeat(60)}`); await sm.recordAssistantMessage(chave, `certo ${i}`); }
    await t.flush();
    const saida = process.stdout.write.bind(process.stdout);
    let log = '';
    (process.stdout.write as unknown) = (s: string): boolean => { log += s; return true; };
    try {
        await (loop as any).dispatchAgentloopStep(goal, plano[1], { channel: 'test', chatId: 'c', ...(o.permitidas ? { ferramentasPermitidas: o.permitidas } : {}) }, 1,
            { ...emptyState(goal.id), saidasCompletas: new Map([['0:s1', anterior]]) }, Date.now(), new Map(), []);
        await t.flush();
    } finally { process.stdout.write = saida; }
    await sm.closeSession(chave);
    db.close();
    const primeira = vistas[0];
    return { vistas, primeira, executadas, log, pedido: primeira?.mensagens.filter(m => m.role === 'user').pop()?.content ?? '', anterior, agente };
}

const conversaInteira = (v: Vista) => [1, 2, 3, 4].every(i => v.mensagens.some(m => m.content.includes(`CONVERSA-${i} `)));

async function main(): Promise<void> {
    const C32 = caracteresQueCabem(32768);
    const C1M = caracteresQueCabem(1048576);

    console.log('\n=== S559-1 — janela de 32 mil: a etapa começa com um terço livre e trabalha ===');
    {
        const r = await etapa({ janela: 32768, tetoDoChat: C32, resultadoAnterior: 200_000, saidas: [8000, 8000, 10] });
        assert(!!r.primeira && r.primeira.total <= Math.ceil(C32 * 2 / 3), `mensagens + ferramentas começam em até 2/3 da capacidade (${r.primeira?.total} de ${C32}; antes: acima da capacidade)`);
        assert(r.primeira.total > C32 / 2, 'e o espaço é usado: a etapa não fica menor que o necessário', r.primeira.total);
        assert(r.executadas === 3 && !/SAFETY-GUARD\] type=context_growth/.test(r.log), `as três consultas rodam sem o agente ser mandado parar (${r.executadas})`);
        assert(/cortado para caber: mostrando \d+ de 200000 caracteres/.test(r.pedido), 'o resultado anterior é encurtado com aviso');
        assert(r.pedido.startsWith('[GOAL STEP]') && r.pedido.includes(TAREFA) && r.pedido.includes('Gerar um relatório de teste') && !r.pedido.includes('[corte do sistema'),
            'a tarefa e o objetivo ficam inteiros', r.pedido.slice(0, 200));
        assert(conversaInteira(r.primeira), 'a conversa fica inteira');
        assert(/\[ORCAMENTO-ETAPA\] model=\S+ capacidade=73728 outros_blocos=\d+ ferramentas=\d+ espaco=\d+ pedido=\d+/.test(r.log), 'o log registra modelo, capacidade, ocupação e tamanho do pedido');
        assert(!r.log.includes('INICIO-ANTERIOR'), 'e não o conteúdo');
    }

    console.log('\n=== S559-2 — janela de 1 milhão: nada é cortado no num_ctx ===');
    {
        const r = await etapa({ janela: 1048576, tetoDoChat: C1M, resultadoAnterior: 200_000, saidas: [10] });
        assert(r.pedido.includes(r.anterior), 'o resultado anterior de 200 mil caracteres vai inteiro (antes: cortado em 28.768 tokens)', r.pedido.length);
        assert(conversaInteira(r.primeira) && !/Context overflow/.test(r.log), 'a conversa vai inteira, sem estouro');
        assert(r.log.includes(`/ ${786_432 - Math.ceil(r.primeira.ferramentas / 3)} max`), 'o turno desconta as próprias ferramentas do teto total', r.log.match(/SessionContext: .* max/)?.[0]);
    }

    console.log('\n=== S559-3 — quem manda é o modelo do turno, não o MODEL_CHAT ===');
    {
        const r = await etapa({ janela: 32768, tetoDoChat: C1M, resultadoAnterior: 200_000, saidas: [8000] });
        assert(r.primeira.total <= Math.ceil(C32 * 2 / 3) && r.executadas === 1, `MODEL_CHAT de 1 milhão, turno num modelo de 32 mil: cabe no de 32 mil (${r.primeira.total})`);
        assert(/cortado para caber/.test(r.pedido) && !r.pedido.includes('[corte do sistema'), 'e o corte é o dos resultados, não o do pedido inteiro');
        const semMedida = await etapa({ tetoDoChat: 60_000, resultadoAnterior: 200_000, saidas: [8000] });
        assert(semMedida.primeira.total <= Math.ceil(C32 * 2 / 3), `janela não medida: vale o num_ctx (${semMedida.primeira.total})`);
    }

    console.log('\n=== S559-4 — as ferramentas e os argumentos das chamadas contam ===');
    {
        const leve = await etapa({ janela: 32768, tetoDoChat: C32, resultadoAnterior: 200_000, saidas: [10] });
        const pesada = await etapa({ janela: 32768, tetoDoChat: C32, resultadoAnterior: 200_000, saidas: [10], descricaoDaFerramenta: 15_000 });
        const diferenca = leve.pedido.length - pesada.pedido.length;
        const acrescimo = pesada.primeira.ferramentas - leve.primeira.ferramentas;
        assert(acrescimo > 14_000 && Math.abs(diferenca - acrescimo) < 200, `15 mil caracteres a mais de ferramenta tiram o mesmo do pedido (${diferenca} de ${acrescimo})`);
        assert(pesada.primeira.total <= Math.ceil(C32 * 2 / 3), `e o total continua em 2/3 (${pesada.primeira.total})`);
        // 49 mil de começo (15 mil de ferramentas) + 30 mil de resultados: só passa de 73.728 com as ferramentas na conta.
        const cheia = await etapa({ janela: 32768, tetoDoChat: C32, resultadoAnterior: 200_000, saidas: [15_000, 15_000, 10], descricaoDaFerramenta: 15_000 });
        assert(/SAFETY-GUARD\] type=context_growth/.test(cheia.log) && cheia.vistas.every(v => v.total <= C32),
            'as ferramentas contam para o limite: nenhuma chamada sai acima da capacidade', cheia.vistas.map(v => v.total));
        // Cada chamada leva 15 mil caracteres de argumentos: na terceira volta o contexto real passou da capacidade.
        const args = await etapa({ janela: 32768, tetoDoChat: C32, resultadoAnterior: 200_000, saidas: [10, 10, 10, 10], argumento: 15_000 });
        assert(/SAFETY-GUARD\] type=context_growth/.test(args.log) && args.vistas.every(v => v.total <= C32),
            'argumentos grandes contam para o limite: nenhuma chamada sai acima da capacidade', args.vistas.map(v => v.total));
    }

    console.log('\n=== S559-6 — diante de um resultado cortado, a ferramenta que lê o resto está na lista (ADR-061) ===');
    {
        const nota = `\n${avisoDoTrecho(10, { id: 'resultado:20260101-0123456789', tamanho: 5000, completo: true })}`;
        const base = { janela: 32768, tetoDoChat: C32, resultadoAnterior: 400, saidas: [10, 10], comLeitor: true };
        const com = await etapa({ ...base, notaDaSaida: nota });
        assert(!com.vistas[0].nomes.includes('read_document') && com.vistas.slice(1).every(v => v.nomes.filter(n => n === 'read_document').length === 1), 'entra quando a nota do corte aparece, uma vez só', com.vistas.map(v => v.nomes));
        const sem = await etapa(base);
        assert(sem.vistas.length === 3 && sem.vistas.every(v => !v.nomes.includes('read_document')), 'sem corte, continua só no catálogo (a economia de hoje fica)', sem.vistas.map(v => v.nomes));
        const barrada = await etapa({ ...base, notaDaSaida: nota, permitidas: ['consultar'] });
        assert(barrada.vistas.length === 3 && barrada.vistas.every(v => !v.nomes.includes('read_document')), 'e o turno que não pode usá-la não a recebe', barrada.vistas.map(v => v.nomes));
    }

    console.log('\n=== S559-5 — a conta do espaço, e o turno que não é etapa ===');
    {
        assert(AgentLoop.espacoDoPedido(90_000, 20_000) === 40_000, 'capacidade menos o ocupado menos um terço');
        assert(AgentLoop.espacoDoPedido(90_000, 80_000) === 30_000, 'resto grande demais: o pedido ainda recebe um terço');
        const memoria = new MemoryManager(new (Database as any)(':memory:'));
        const sm = new SessionManager({ transcriptDir: fs.mkdtempSync(path.join(PASTA, 'sessao-')) }, memoria);
        const sc = new SessionContext(sm, memoria);
        const max = async (tokens?: number, ferramentas?: number) => (await sc.buildLLMMessages({ channel: 'test', userId: 'u' }, 'P', 'oi, tudo bem?', undefined, undefined, undefined,
            tokens ? { tokens, origem: 'teste' } : undefined, undefined, ferramentas));
        const padrao = await max();
        assert(padrao.stats.budgetMax === 28_768 && padrao.messages[padrao.messages.length - 1].content === 'oi, tudo bem?', 'sem janela medida: o padrão de sempre, e o texto como veio', padrao.stats.budgetMax);
        assert((await max(8192)).stats.budgetMax === 28_768 && (await max(32768)).stats.budgetMax === 28_768, 'janela até o num_ctx: o padrão de sempre (S514-9)');
        assert((await max(1048576, 12_000)).stats.budgetMax === 786_432 - 4000, 'janela grande: a parte de entrada, menos as ferramentas', (await max(1048576, 12_000)).stats.budgetMax);
        await sm.closeSession({ channel: 'test', userId: 'u' });
    }

    console.log('\n=== S559-6 — comando com saída grande: começo, fim e o tamanho original ===');
    {
        const script = (nome: string, corpo: string) => { const p = path.join(PASTA, nome); fs.writeFileSync(p, corpo); return `node "${p}"`; };
        const grande = `process.stdout.write('PRIMEIRA-LINHA\\n' + 'x'.repeat(40000) + '\\nULTIMA-LINHA');`;
        const exec = new ExecCommandTool();
        const ok = await exec.execute({ command: script('ok.js', grande) });
        assert(ok.success && ok.output.length <= 16_000 && ok.output.includes('PRIMEIRA-LINHA') && ok.output.includes('ULTIMA-LINHA') && /\d+ de 40028 caracteres/.test(ok.output),
            'sucesso: o corte diz quanto foi mostrado e o total', ok.output.length);
        const erro = await exec.execute({ command: script('erro.js', `${grande} process.exitCode = 3;`) });
        assert(!erro.success && erro.output.includes('ULTIMA-LINHA') && /\[exit code: 3\]/.test(erro.output) && /corte do sistema/.test(erro.output),
            'falha: o fim e o código de saída chegam ao agente (antes: sumiam)', erro.output.slice(-120));
        const pequeno = await exec.execute({ command: script('pequeno.js', `process.stdout.write('só isto');`) });
        assert(pequeno.output === 'só isto', 'saída que cabe vai como veio', pequeno.output);
        // Um node no lugar do ssh: sem rede, com o processo e a mensagem de erro de verdade.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const cp = require('child_process'), original = cp.execFile;
        for (const [nome, fim] of [['sucesso', ''], ['falha', ' process.exitCode = 3;']]) {
            cp.execFile = (_f: string, a: string[], o: unknown, cb: unknown) => original(process.execPath, ['-e', grande + fim, '--', ...a], o, cb);
            try {
                const remoto = await new SshExecTool().execute({ host: 'teste@exemplo', command: 'listar' });
                const visto = remoto.output;
                assert(remoto.success === !fim && visto.length <= 8000 && visto.includes('PRIMEIRA-LINHA') && visto.includes('ULTIMA-LINHA') && /\d+ de 400\d\d caracteres/.test(visto) && visto.includes('[exit code: 3]') === !!fim,
                    `ssh_exec, ${nome}: começo, fim e o corte declarado`, visto.slice(-200));
            } finally { cp.execFile = original; }
        }
    }

    console.log('\n=== S559-7 — documento e página cortados dizem o tamanho original ===');
    {
        const doc = path.join(PASTA, 'grande.txt');
        fs.writeFileSync(doc, 'Linha do documento.\n'.repeat(4000));
        const lido = await new ReadDocumentTool().execute({ filename: doc });
        assert(lido.success && lido.output.length <= 50_000 && /\d+ de 80000 caracteres mostrados/.test(lido.output), 'read_document (texto): corte com o total', { fim: lido.output.slice(-200), erro: lido.error });
        const extraido = (new ReadDocumentTool() as any).formatOutput('y'.repeat(41_000), 'a.pdf', 'teste', { inicio: 0, avisos: [] }).output as string;
        assert(/\d+ de 41000 caracteres mostrados/.test(extraido), 'read_document (extraído): corte com o total', extraido.slice(-200));

        const linha = (i: number) => `Parágrafo número ${i} com texto suficiente para não ser menu de navegação.`;
        const html = `<title>T</title>${Array.from({ length: 60 }, (_, i) => `<p>${linha(i)}</p>`).join('')}${Array.from({ length: 20 }, (_, i) => `<a href="https://exemplo.test/${i}">n${i}</a>\n`).join('')}`;
        const inteiro = Array.from({ length: 60 }, (_, i) => linha(i)).join('\n').length;
        const porLinhas = extractStaticContent(html, { maxChars: 9000, minLineLength: 30, maxLines: 10 });
        assert(porLinhas.includes(linha(9)) && !porLinhas.includes(linha(10)) && porLinhas.includes(`de ${inteiro} caracteres`), 'página cortada pelo número de linhas: declarado com o total', porLinhas.slice(-200));
        const porTamanho = extractStaticContent(html, { maxChars: 700, minLineLength: 30, maxLines: 18 });
        assert(porTamanho.length <= 700 && porTamanho.includes(`de ${inteiro} caracteres`), 'página cortada pelo tamanho: idem', porTamanho.slice(-200));
        const cabe = extractStaticContent(`<p>${linha(1)}</p>`, { maxChars: 700, minLineLength: 30, maxLines: 18 });
        assert(cabe === linha(1), 'página que cabe: sem aviso', cabe);

        const fetchReal = globalThis.fetch;
        globalThis.fetch = (async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch;
        try {
            const pagina = await (new (WebSearchTool as any)()).readPage({ url: 'https://exemplo.test/', title: 'x', source: 'teste' });
            assert(pagina.excerpt.includes(linha(5)) && pagina.excerpt.includes(`de ${inteiro} caracteres`), 'web_search: o trecho lido diz que a página continua', pagina.excerpt);
            const nav = Object.create(WebNavigateTool.prototype) as any;
            nav.dumpUrlWithTextBrowser = async () => null;
            const aberta = (await nav.openUrl('https://exemplo.test/', 12_000)).visto as string;
            assert(aberta.includes(`de ${inteiro} caracteres`) && aberta.includes('(os primeiros 12 de 20)'), 'web_navigate: texto e lista de links declaram o que ficou de fora', aberta.slice(0, 300));
            // Página que enche o limite: a página seguida por um link diz o mesmo tamanho que ela diz aberta sozinha.
            const tamanhoDito = (t: string) => Number([...t.matchAll(/de (\d+) caracteres mostrados/g)].pop()?.[1]);
            const seguida = (await nav.followLink('https://exemplo.test/', 'n3', 1000)).visto as string;
            const original = ((await nav.openUrl('https://exemplo.test/3', 1_000_000)).visto as string).length;
            assert(seguida.length <= 1000 && seguida.startsWith('Link seguido: n3') && tamanhoDito(seguida) > 1100 && tamanhoDito(seguida) <= original,
                'web_navigate: seguir um link corta uma vez só e diz o tamanho da página, não o do texto já cortado', { dito: tamanhoDito(seguida), original });
        } finally { globalThis.fetch = fetchReal; }
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S559 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
}

main()
    .catch(err => { console.error('S559 erro inesperado:', err); failed++; })
    .finally(() => { try { fs.rmSync(PASTA, { recursive: true, force: true }); } catch { /* o Windows pode segurar um arquivo */ } process.exit(failed > 0 ? 1 : 0); });
