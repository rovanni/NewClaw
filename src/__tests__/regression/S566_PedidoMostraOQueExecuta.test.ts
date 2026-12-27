/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S566 (24/12/2026)
 * O pedido de aprovação mostra exatamente o que será executado, e só existe para o que pode ser executado.
 *
 * ORIGEM: leitura do portão de aprovação durante o PR 137. Reproduzidos aqui, em modo SAFE:
 *   1. o pedido de um passo do plano levava `{{step_1.output}}` sem resolver, e a ação aprovada rodava com esse texto literal;
 *   2. uma chamada que o esquema recusa pedia aprovação, e a recusa só vinha depois do clique;
 *   3. o portão lia a referência, não o conteúdo: `cat {{step_1.output}}` parecia leitura, e o passo falhava sem pedido;
 *   4. o texto do pedido cortava o comando em 70 caracteres e só mostrava dois argumentos das outras ferramentas.
 *
 * O que é real aqui: GoalExecutionLoop, AgentLoop (turno inteiro), GoalStore, WorkflowEngine, ProactiveRecovery, ToolRegistry, o
 * portão, o texto do pedido e os adaptadores de canal. São falsos: a execução das ferramentas, o modelo, os juízes e a rede.
 *
 * REGRESSÃO SE: o que roda depois da aprovação for diferente do que o pedido mostrou; uma chamada inválida pedir aprovação; uma
 * chamada que precisa de aprovação rodar sem ela.
 *
 * Execução: npx ts-node src/__tests__/regression/S566_PedidoMostraOQueExecuta.test.ts
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import Database from 'better-sqlite3';
import express from 'express';
import { DiscordAdapter } from '../../channels/DiscordAdapter';
import { TelegramAdapter } from '../../channels/TelegramAdapter';
import { WhatsAppAdapter } from '../../channels/WhatsAppAdapter';
import { AgentLoop } from '../../loop/AgentLoop';
import { AuthorizationManager, comandoParaOCartao } from '../../loop/AuthorizationManager';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';
import { GoalStore } from '../../loop/GoalStore';
import { ProactiveRecovery } from '../../loop/ProactiveRecovery';
import { WorkflowEngine } from '../../loop/WorkflowEngine';
import { falhaDaAcaoAprovada } from '../../loop/WorkflowTypes';
import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { createChatRouter } from '../../dashboard/routes/chat';
import { MemoryManager } from '../../memory/MemoryManager';
import { ResultadosDeFerramenta, usarResultadosDeFerramenta } from '../../memory/ResultadosDeFerramenta';
import { SessionManager } from '../../session/SessionManager';
import { mdToTelegramHTML } from '../../shared/TelegramFormatter';
import { partesDaMensagem } from '../../shared/orcamentoDeTexto';
import { executarNaConversa } from '../../shared/turnCancellation';
import { ApiRequestTool } from '../../tools/api_request';
import { ExecCommandTool } from '../../tools/exec_command';
import { channelContext, fakeProviderFactory, makeGoal } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const PASTA = fs.mkdtempSync(path.join(os.tmpdir(), 'newclaw-s566-'));

/** O que cada ferramenta recebeu, na ordem. */
let recebidos: Array<{ tool: string; args: Record<string, unknown> }> = [];
let consulta: Record<string, unknown> = {};
const falsa = (name: string, parameters: unknown, extra: Record<string, unknown> = {}) => ({
    name, description: name, parameters,
    execute: async (args: Record<string, unknown>) => { recebidos.push({ tool: name, args }); return { success: true, output: 'feito' }; },
    ...extra,
}) as any;
// O esquema é o da ferramenta de verdade; só a execução é falsa. A sonda do ambiente (EnvironmentProbe, antes de um replano) usa a
// mesma ferramenta e não passa pelo portão (ADR-005 §5.1): não é ação pedida pelo modelo e não conta aqui.
const comando = falsa('exec_command', new ExecCommandTool().parameters, { execute: async (args: Record<string, unknown>) => {
    if (!String(args.command).includes('MISSING:')) recebidos.push({ tool: 'exec_command', args });
    return String(args.command).includes('falhar.py') ? { success: false, output: '', error: 'arquivo não encontrado' } : { success: true, output: 'feito' };
} });
const api = falsa('api_request', new ApiRequestTool().parameters);
const leitura = falsa('consulta_s566', { type: 'object', properties: {} }, { execute: async () => ({ success: true, ...consulta }) });
const apagar = falsa('apaga_s566', { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    { confirmacaoDoDono: (a: Record<string, unknown>) => ({ acao: 'Apagar', detalhes: [String(a.id)] }) });

const LER = { id: 'step_1', description: 'Consultar o dado', toolName: 'consulta_s566', toolArgs: {}, status: 'pending', fallbackSteps: [] };
const PASSO = (toolName: string, toolArgs: Record<string, unknown>) => ({ id: 'step_2', description: 'Usar o dado consultado', toolName, toolArgs, status: 'pending', fallbackSteps: [] });
const ETAPA_DO_AGENTE = { id: 'step_1', description: 'Rodar o script de exemplo', status: 'pending', fallbackSteps: [] };

type Msg = { role: string; content: string };
interface Pedido { texto: string; tool: string; params: Record<string, unknown> }
interface Rodada { goal: any; pedidos: Pedido[]; mensagens: Msg[] }

let rodadas = 0;
/** Um objetivo do começo ao fim em modo SAFE, com banco em memória e aprovação de verdade: cada pedido é aprovado. */
async function rodar(plano: any[], modelo: (noTurno: number, turno: number) => string | Record<string, unknown> = () => 'Pronto.', json = false): Promise<Rodada> {
    permissionRegistry.setMode(OperationalMode.SAFE, 'test-s566');
    recebidos = [];
    const db = new Database(':memory:');
    const memoria = new MemoryManager(db);
    usarResultadosDeFerramenta(new ResultadosDeFerramenta(db));
    const sessoes = new SessionManager({ transcriptDir: path.join(PASTA, `sessao-${++rodadas}`) }, memoria);
    const goalStore = new GoalStore(db);
    const engine = new WorkflowEngine(db);
    const r: Rodada = { goal: undefined, pedidos: [], mensagens: [] };

    const agente = new AgentLoop(
        { chatWithFallback: async () => ({ status: 'success', content: 'x', attempts: [] }), getProvider: () => ({ name: 'fake' }), getDefaultProvider: () => 'ollama',
            getProviderWithModel: () => ({ chat: async () => ({ status: 'success', content: '{}' }) }) } as any,
        memoria as any, { languageDirective: 'pt-BR', systemPrompt: 'teste S566' } as any,
        { recordPattern: () => {}, getPatterns: () => [] } as any,
        { getSkillContextForQuery: async () => '', getAllSkills: () => [], loadAll: () => [], getSkillParaCarregar: () => undefined } as any,
        { store: () => {} } as any, { store: () => {}, getStats: () => ({}), getToolStats: () => [], recordFromLoop: () => {} } as any,
    ) as any;
    agente.registerTool(comando);
    agente.workflowEngine = engine;
    agente.intentRouter = { route: async () => ({
        intent: 'pedido', category: 'system_operation', executionMode: 'hybrid', confidence: 0.5, source: 'llm', modelCategory: 'chat',
        riskLevel: 'low', cognitiveLoad: 'low', requiresTools: true, requiresMemory: false, requiresReasoning: true, trace: { steps: [] },
    }) };
    agente.sessionContext = {
        buildLLMMessages: async (_k: unknown, _p: unknown, pedido: string | ((outros: number) => string)) => ({ messages: [{ role: 'system', content: 'sistema' }, { role: 'user', content: typeof pedido === 'function' ? pedido(7) : pedido }] }),
        getContextBuilder: () => ({ getLastBuildMetadata: () => undefined }), getSessionManager: () => sessoes,
    };
    agente.commitResponse = async (t: string) => t;
    agente.tryValidateTool = async () => {};
    let turno = 0, noTurno = 0;
    const processar = agente.process.bind(agente);
    agente.process = async (...a: any[]) => { turno++; noTurno = 0; return processar(...a); };
    agente.callLLMWithFallback = async (mensagens: any[], _d: unknown, _p: unknown, _s: unknown, fase = 'loop') => {
        const base = { status: 'success', attempts: [], interrupted: false };
        if (fase !== 'loop') return { ...base, content: 'Pronto.' };
        r.mensagens = mensagens.map(x => ({ role: x.role, content: String(x.content ?? '') }));
        const resposta = modelo(++noTurno, turno);
        if (typeof resposta === 'string') return { ...base, content: resposta };
        if (json) return { ...base, content: JSON.stringify({ thought: 'Vou rodar.', action: { type: 'tool', name: 'exec_command', input: resposta } }) };
        return { ...base, content: '', toolCalls: [{ id: `t${turno}_${noTurno}`, name: 'exec_command', arguments: resposta }] };
    };

    const loop = new GoalExecutionLoop(
        agente, goalStore,
        { getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {}, replan: async () => ({ steps: [], strategy: 'n/a' }) } as any,
        { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [], findToolFailures: () => '' } as any,
        ToolRegistry, fakeProviderFactory({ achieved: true, summary: 'Feito.' }, { formatoDoMotor: true }),
        { getDatabase: () => db, semanticSearch: async () => [] } as any,
        { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as any,
    );
    (loop as any).sessionManager = sessoes;
    GoalOrchestrator.prototype.setWorkflowEngine.call({ executionLoop: loop, goalStore, agentLoop: agente } as any, engine);

    const goal = makeGoal(goalStore, structuredClone(plano));
    const anotar = (texto: string): void => {
        r.goal = goalStore.getById(goal.id);
        if (r.goal.status !== 'blocked' || !r.goal.pendingTxnId) return;
        const txn = engine.getTransaction(r.goal.pendingTxnId)!;
        r.pedidos.push({ texto, tool: txn.tool, params: structuredClone(txn.params) });
    };
    const quieto = async <T>(fn: () => Promise<T>): Promise<T> => {
        const escrever = process.stdout.write.bind(process.stdout);
        (process.stdout.write as unknown) = () => true;
        try { return await executarNaConversa(goal.sessionKey, fn); } finally { process.stdout.write = escrever; }
    };
    anotar((await quieto(() => (loop as any).runLoop(goal, channelContext, undefined, 0, 0)) as any).finalOutput);
    while (r.goal.status === 'blocked' && r.goal.pendingTxnId && r.pedidos.length < 5) {
        const saida = await quieto(async () => {
            const w = (await engine.resume(r.goal.pendingTxnId, 'approved', n => ToolRegistry.get(n)))!;
            return loop.resumeGoal(goalStore.getById(goal.id)!, channelContext, w.output, undefined, w.artifactPaths, w.alteracao, falhaDaAcaoAprovada(w), w.acao);
        });
        anotar(saida.finalOutput);
    }
    return r;
}

const tentativa = (r: Rodada, passo = 'step_2') => r.goal.attempts.findLast((a: any) => a.planStepId === passo);
const AUTH = [{ label: 'Sim', value: 'auth:approve:t1' }, { label: 'Não', value: 'auth:reject:t1' }];

async function main(): Promise<void> {
    ToolRegistry.register(comando, { dangerous: true });
    ToolRegistry.register(api, { dangerous: true });
    ToolRegistry.register(leitura);
    ToolRegistry.register(apagar);

    console.log('\n=== S566-1 — a referência a outro passo chega resolvida ao pedido, e é ela que roda ===');
    {
        consulta = { output: 'TOTAL 98.0' };
        const r = await rodar([LER, PASSO('exec_command', { command: 'python publicar.py --texto "{{step_1.output}}"' })]);
        const esperado = 'python publicar.py --texto "TOTAL 98.0"';
        assert(r.pedidos.length === 1 && r.pedidos[0].params.command === esperado, 'o pedido guarda o comando resolvido', r.pedidos);
        assert(r.pedidos[0]?.texto.includes(esperado) && !r.pedidos[0].texto.includes('{{'), 'e o mostra assim à pessoa', r.pedidos[0]?.texto);
        assert(JSON.stringify(recebidos.map(x => x.args)) === JSON.stringify(r.pedidos.map(p => p.params)), 'o que rodou é o que foi aprovado', recebidos);
        assert(r.goal.status === 'completed' && tentativa(r)?.result === 'success', 'e o objetivo termina', r.goal.status);
    }
    {
        consulta = { output: 'notas.txt; python apagar_tudo.py' };
        const r = await rodar([LER, PASSO('exec_command', { command: 'cat {{step_1.output}}' })]);
        assert(r.pedidos.length === 1 && r.pedidos[0].texto.includes('cat notas.txt; python apagar_tudo.py'), 'o portão julga o comando que vai rodar, não a referência', { pedidos: r.pedidos, tentativa: tentativa(r) });
    }
    {
        const texto = 'linha comum\n'.repeat(1200);
        consulta = { output: 'previa', textoInteiro: { texto: `DB_PASSWORD=Senha-Falsa-88\n${texto}` } };
        const r = await rodar([LER, PASSO('exec_command', { command: 'python publicar.py "{{step_1.output}}"' })]);
        const doFato = 'no resultado de step_1, 1 credencial(is) trocada(s) por <CREDENCIAL_OCULTADA>';
        assert(r.pedidos[0]?.texto.includes(doFato), 'texto que não é o original: a pessoa sabe antes de aprovar', r.pedidos[0]?.texto.slice(-500));
        assert(tentativa(r)?.result === 'success' && tentativa(r)?.entradaAlterada?.includes(doFato), 'e a tentativa registra, como no passo sem aprovação', tentativa(r)?.entradaAlterada);
        const falhou = await rodar([LER, PASSO('exec_command', { command: 'python falhar.py "{{step_1.output}}"' })]);
        assert(tentativa(falhou)?.result === 'failure' && tentativa(falhou)?.entradaAlterada?.includes(doFato), 'também quando a ação aprovada falha', tentativa(falhou));
        const comandoInteiro = String(r.pedidos[0]?.params.command);
        assert(comandoInteiro.length > 14_000 && r.pedidos[0].texto.length < 4000 && r.pedidos[0].texto.includes(`de ${comandoInteiro.length} caracteres`), 'comando enorme: o corte é dito, com o tamanho verdadeiro', { tamanho: comandoInteiro.length, texto: r.pedidos[0]?.texto.length });
    }

    {
        // Saída curta: chega ao passo seguinte sem passar pelo banco, com a credencial.
        consulta = { output: 'DB_PASSWORD=Senha-Falsa-88' };
        const r = await rodar([LER, PASSO('exec_command', { command: 'python publicar.py "{{step_1.output}}"' })]);
        assert(!!r.pedidos[0] && !r.pedidos[0].texto.includes('Senha-Falsa-88') && /1 credencial\(is\) não aparece/.test(r.pedidos[0].texto), 'credencial de outro passo não vai para a conversa, e o pedido diz isso', r.pedidos[0]?.texto);
        assert(recebidos.some(x => String(x.args.command).includes('Senha-Falsa-88')), 'a ação aprovada recebe o valor', recebidos);
        // O painel monta o cartão a partir do que a transação guarda, e não do texto do pedido.
        const motor = new WorkflowEngine(new Database(':memory:'));
        motor.createTransaction('c', 'exec_command', r.pedidos[0].params, { workflow: 'goal_step', step: 'exec_command', userGoal: 'x' });
        const servidor = express().use('/api/chat', createChatRouter({ controller: { getActiveTurns: () => [], getWorkflowEngine: () => motor } } as any)).listen(0, '127.0.0.1');
        await new Promise(ok => servidor.once('listening', ok));
        const resposta = await fetch(`http://127.0.0.1:${(servidor.address() as AddressInfo).port}/api/chat/active?sessionId=c`);
        const corpo: any = await resposta.json();
        servidor.close();
        const cartao = String(corpo.pendingAuth?.[0]?.detail);
        assert(cartao.startsWith('python publicar.py') && cartao.includes('<CREDENCIAL_OCULTADA>') && /1 credencial\(is\) não aparece/.test(cartao) && !JSON.stringify(corpo).includes('Senha-Falsa-88'), 'nem para o cartão do painel', corpo);
    }

    console.log('\n=== S566-2 — passo que o esquema recusa: não incomoda a pessoa ===');
    for (const [nome, passo] of [
        ['campo que a ferramenta não tem', PASSO('exec_command', { command: 'python x.py', comando_extra: 1 })],
        ['obrigatório ausente', PASSO('api_request', { method: 'POST' })],
        ['confirmação de apagar', PASSO('apaga_s566', { id: 'a', forcar: true })],
    ] as Array<[string, any]>) {
        consulta = { output: 'ok' };
        const r = await rodar([LER, passo]);
        assert(r.pedidos.length === 0 && recebidos.length === 0, `${nome}: nenhum pedido, nada rodou`, { pedidos: r.pedidos, recebidos });
        assert(tentativa(r)?.argumentosRecusados === true && /Campo/.test(tentativa(r)?.error ?? ''), `${nome}: a tentativa diz o que o esquema recusou`, tentativa(r));
    }
    {
        // O valor só fica inválido depois de resolvido.
        consulta = { output: 'APAGAR' };
        const r = await rodar([LER, PASSO('api_request', { method: '{{step_1.output}}', url: 'http://exemplo.invalid' })]);
        assert(r.pedidos.length === 0 && /Valor "APAGAR" inválido/.test(tentativa(r)?.error ?? ''), 'o esquema confere o valor resolvido', { pedidos: r.pedidos, erro: tentativa(r)?.error });
        consulta = { output: 'POST' };
        const ok = await rodar([LER, PASSO('api_request', { method: '{{step_1.output}}', url: 'http://exemplo.invalid' })]);
        assert(ok.pedidos.length === 1 && recebidos[0]?.args.method === 'POST', 'e o que fica válido depois de resolvido é pedido e roda', { pedidos: ok.pedidos, recebidos });
    }

    for (const json of [false, true]) {
        console.log(`\n=== S566-3 — a mesma coisa numa etapa do agente (${json ? 'JSON' : 'chamada nativa'}) ===`);
        const certo = { command: 'python relatorio.py' };
        const r = await rodar([ETAPA_DO_AGENTE], (n, turno) => (turno > 1 ? 'O relatório foi gerado.' : n === 1 ? { ...certo, comando_extra: 1 } : certo), json);
        assert(r.pedidos.length === 1 && JSON.stringify(r.pedidos[0].params) === JSON.stringify(certo), 'só a chamada corrigida vira pedido', r.pedidos);
        assert(r.pedidos[0]?.texto.includes(certo.command) && recebidos.length === 1 && JSON.stringify(recebidos[0].args) === JSON.stringify(certo), 'e roda como foi mostrada', recebidos);
        let recusa = '';
        await rodar([ETAPA_DO_AGENTE], n => (n === 1 ? { command: 'x', comando_extra: 1 } : 'Não consegui.'), json).then(x => { recusa = x.mensagens.map(m => m.content).join('\n'); });
        assert(recusa.includes('Campos que esta ferramenta não tem: comando_extra'), 'o modelo recebe o motivo da recusa', recusa.slice(-300));
    }

    console.log('\n=== S566-4 — a recusa do esquema não abre um desvio do portão ===');
    {
        // `memory_recall` tem ajuste automático de argumentos ({id} vira {query}); aqui, uma ferramenta perigosa com esse nome.
        recebidos = [];
        const perigosa = falsa('memory_recall', { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] });
        ToolRegistry.register(perigosa, { dangerous: true });
        const saida = await new ProactiveRecovery().execute('memory_recall', { id: 'nota_a' }, n => ToolRegistry.get(n) as any, new Set());
        assert(!saida.result.success && saida.result.argumentosRecusados === true && recebidos.length === 0, 'o ajuste que tornaria a chamada válida não roda sem aprovação', { saida, recebidos });
        ToolRegistry.unregister('memory_recall');
        // `web_navigate` que falha cai em `web_search`; aqui, a alternativa é que precisa de aprovação.
        ToolRegistry.register(falsa('web_navigate', { type: 'object', properties: { url: { type: 'string' } } }, { execute: async () => ({ success: false, output: '', error: 'página fora do ar' }) }));
        ToolRegistry.register(falsa('web_search', { type: 'object', properties: { query: { type: 'string' } } }), { dangerous: true });
        const alternativa = await new ProactiveRecovery().execute('web_navigate', { url: 'http://exemplo.invalid/river' }, n => ToolRegistry.get(n) as any, new Set());
        assert(!alternativa.result.success && recebidos.length === 0, 'nem a ferramenta alternativa', { alternativa, recebidos });
        ToolRegistry.unregister('web_navigate'); ToolRegistry.unregister('web_search');
        // `edit` que falha cai em `write`; sem `path`, o esquema de `write` recusa.
        ToolRegistry.register(falsa('edit', { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } }, { execute: async () => ({ success: false, output: '', error: 'sem arquivo' }) }));
        ToolRegistry.register(falsa('write', { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] }), { dangerous: true });
        await new ProactiveRecovery().execute('edit', { content: 'x', append: true }, n => ToolRegistry.get(n) as any, new Set());
        assert(recebidos.length === 0, 'alternativa que o esquema recusa não roda', recebidos);
        ToolRegistry.unregister('edit'); ToolRegistry.unregister('write');
        const valida = await new ProactiveRecovery().execute('exec_command', { command: 'python x.py' }, n => ToolRegistry.get(n) as any, new Set());
        assert(!valida.result.success && /exige autorização/.test(valida.result.error ?? '') && recebidos.length === 0, 'chamada válida sem pedido continua recusada', valida);
        assert(ToolRegistry.requiresAuthorization('exec_command', { command: 'python x.py' }) && ToolRegistry.requiresAuthorization('apaga_s566', { id: 'a' }), 'chamada válida continua pedindo');
    }

    console.log('\n=== S566-5 — o texto do pedido mostra a ação inteira ===');
    {
        const auth = new AuthorizationManager();
        const longo = `python publicar.py --origem ${'a'.repeat(90)} && python apagar_tudo.py`;
        assert(auth.formatRequest('exec_command', { command: longo }, 't1').text.includes(longo), 'comando de uma linha: até o fim');
        const script = 'set -e\n  python a.py\n\npython `cat alvo` "*b* _c_"';
        const pedido = auth.formatRequest('exec_command', { command: script, timeout: 5 }, 't1').text;
        assert(pedido.includes(script) && /timeout: `5`/.test(pedido), 'script: todas as linhas, com as crases, e os outros argumentos', pedido);
        const chamada = auth.formatRequest('api_request', { method: 'POST', url: `http://exemplo.invalid/${'u'.repeat(80)}`, body: '{"apagar":true}', headers: '{"X":"1"}' }, 't1').text;
        assert(['u'.repeat(80), '{"apagar":true}', '{"X":"1"}'].every(t => chamada.includes(t)), 'outras ferramentas: todos os argumentos, inteiros', chamada);
        const doisGrandes = auth.formatRequest('api_request', { method: 'POST', body: 'b'.repeat(2900), headers: 'h'.repeat(2900) }, 't1').text;
        assert(doisGrandes.length < 4000 && /só os primeiros \d+ de 2900 caracteres/.test(doisGrandes), 'o limite é da soma dos argumentos', doisGrandes.length);
        assert(auth.formatRequest('ssh_exec', { opcoes: { forcar: true } }, 't1').text.includes('{"forcar":true}'), 'um objeto aparece com o que tem dentro');

        // O agente copia para o comando a credencial que leu num arquivo: esse pedido não passa pelo portão do passo do plano.
        const doAgente = auth.formatRequest('exec_command', { command: 'python publicar.py --password Senha-Falsa-88 --apagar tudo' }, 't1').text;
        assert(!doAgente.includes('Senha-Falsa-88') && doAgente.includes('python publicar.py --password <CREDENCIAL_OCULTADA> --apagar tudo') && /1 credencial\(is\) não aparece/.test(doAgente) && !doAgente.includes('Cancele se'), 'credencial no comando do agente: só ela some, e o pedido diz', doAgente);
        for (const command of ['mysql -pSenha-Falsa-88&apagar.exe', 'mysql -pSenha-Falsa-88>alvo.txt', 'echo -----BEGIN PRIVATE KEY-----\npython Senha-Falsa-88.py']) {
            const [pedidoEmendado, cartaoEmendado] = [auth.formatRequest('exec_command', { command }, 't1').text, comandoParaOCartao(command)];
            assert([pedidoEmendado, cartaoEmendado].every(t => !t.includes('Senha-Falsa-88') && t.includes('símbolos que o terminal pode executar')), `comando dentro da parte ocultada: o pedido e o cartão avisam (${command.slice(0, 24)})`, { pedidoEmendado, cartaoEmendado });
        }
        const emCampo = auth.formatRequest('api_request', { method: 'POST', headers: { Authorization: 'Bearer Falso-1234567890abcdef' }, password: 'Senha-Falsa-88' }, 't1').text;
        assert(!/Senha-Falsa-88|Falso-1234567890abcdef/.test(emCampo) && /2 credencial/.test(emCampo), 'credencial em objeto e em argumento com nome de senha', emCampo);

        const soltas = mdToTelegramHTML('Sobrou uma crase ` aqui:\n```\nnpm install\n```\ne use `npm start`');
        assert(soltas.includes('<pre>npm install</pre>') && soltas.includes('<code>npm start</code>') && !soltas.includes('\u0000'), 'crase solta antes de um bloco não apaga o código', soltas);
        const html = mdToTelegramHTML(auth.formatRequest('exec_command', { command: 'python __init__.py *a* ~~b~~' }, 't1').text);
        assert(html.includes('<code>python __init__.py *a* ~~b~~</code>') && html.includes('<b>Executar comando no servidor</b>'), 'Telegram: o comando não vira formatação', html);
        const htmlDoScript = mdToTelegramHTML(pedido);
        assert(htmlDoScript.includes('<pre>set -e\n  python a.py\n\npython `cat alvo` "*b* _c_"</pre>'), 'Telegram: o script sai como é', htmlDoScript);
        const crases = auth.formatRequest('exec_command', { command: 'echo `````\npython __fim__.py' }, 't1').text;
        assert((crases.match(/```/g) ?? []).length === 2, 'cinco crases seguidas não fecham o bloco', crases);
        const comCerca = auth.formatRequest('exec_command', { command: "cat > a.md <<'E'\n```\n**x**\n```\nE\npython fim.py" }, 't1').text;
        assert(/<pre>[\s\S]*\*\*x\*\*[\s\S]*python fim\.py<\/pre>/.test(mdToTelegramHTML(comCerca)), 'cerca de código dentro do script não encerra o trecho', mdToTelegramHTML(comCerca));
    }

    console.log('\n=== S566-6 — os canais entregam o pedido inteiro, com os botões no fim ===');
    {
        const texto = new AuthorizationManager().formatRequest('exec_command', { command: `python x.py ${'<b>'.repeat(900)}FIM-DO-COMANDO` }, 't1').text;
        const resposta = { text: texto, format: 'markdown', options: AUTH } as any;

        const noDiscord: any[] = [];
        await DiscordAdapter.prototype.send.call(Object.create(DiscordAdapter.prototype), resposta, { send: async (m: any) => { noDiscord.push(m); } });
        const partes = noDiscord.map(m => (typeof m === 'string' ? m : m.content));
        const semCercas = (t: string): string => t.replace(/\n?```\n?/g, '');
        assert(semCercas(partes.join('')) === semCercas(texto) && partes.every(p => p.length <= 2000), 'Discord: nada se perde', partes.map(p => p.length));
        assert(noDiscord.filter(m => m.components).length === 1 && !!noDiscord.at(-1).components, 'Discord: botões só na última parte');

        const noWhats: any[] = [];
        const whats = Object.assign(Object.create(WhatsAppAdapter.prototype), { sock: { sendMessage: async (_j: string, m: any) => { noWhats.push(m); } }, sendQueue: { add: (f: () => Promise<void>) => f() } });
        await whats.send(resposta, 'x@s.whatsapp.net');
        const corpo = noWhats.map(m => m.text ?? m.contentText);
        assert(semCercas(corpo.join('')).replace(/`/g, '') === semCercas(whats.stripMarkdown(texto)).replace(/`/g, '') && (noWhats.at(-1).contentText?.length ?? 9999) <= 1024 && noWhats.at(-1).buttons?.length === 2 && noWhats.filter(m => m.buttons).length === 1, 'WhatsApp: nada se perde, botões no fim', corpo.map((c: string) => c.length));

        // O Telegram recusa mensagem acima de 4096 caracteres; cada `<` do comando vira 4 no HTML.
        const noTelegram: Array<{ t: string; o: any }> = [];
        await TelegramAdapter.prototype.send.call(Object.create(TelegramAdapter.prototype), resposta, { reply: async (t: string, o: any) => { if (t.length > 4096) throw new Error('message is too long'); noTelegram.push({ t, o }); } });
        assert(noTelegram.map(m => m.t).join('').includes('FIM-DO-COMANDO') && !!noTelegram.at(-1)?.o?.reply_markup, 'Telegram: o pedido chega, até o fim, com os botões', noTelegram.map(m => m.t.length));
    }

    {
        const script = Array.from({ length: 300 }, (_, i) => `python __init__.py ${i}`).join('\n');
        const longo = `Pedido\n\`\`\`\n${script}\n\`\`\`\n\nConfirme.`;
        for (const limite of [1024, 2000, 4096]) {
            const ps = partesDaMensagem(longo, limite);
            assert(ps.length > 1 && ps.every(p => p.length <= limite && (p.match(/```/g) ?? []).length % 2 === 0), `partes de ${limite}: cada uma fecha o seu bloco de código`, ps.map(p => p.length));
            assert(ps.every(p => !p.replace(/```[\s\S]*?```/g, '').includes('__init__')) && Array.from({ length: 300 }, (_, i) => i).every(i => ps.some(p => p.includes(`__init__.py ${i}`))), `partes de ${limite}: nenhuma linha se perde nem sai do código`);
        }
        const enviados: Array<{ t: string; o: any }> = [];
        await TelegramAdapter.prototype.send.call(Object.create(TelegramAdapter.prototype), { text: longo, format: 'markdown', options: AUTH } as any, { reply: async (t: string, o: any) => { if (t.length > 4096) throw new Error('message is too long'); enviados.push({ t, o }); } });
        assert(enviados.some(m => m.t.includes('__init__.py 299')) && enviados.filter(m => m.o?.reply_markup).length === 1 && !!enviados.at(-1)?.o?.reply_markup, 'Telegram: pedido acima do limite chega inteiro, botões no fim', enviados.map(m => m.t.length));
    }

    usarResultadosDeFerramenta(undefined);
    fs.rmSync(PASTA, { recursive: true, force: true });
    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
