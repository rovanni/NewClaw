/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S564 (24/12/2026)
 * O que o agente digita numa página (`browser`, action=type, argumento `value`) não fica gravado: pode ser uma senha.
 *
 * ORIGEM: revisão da ADR-061 (PR 136). O pedido guardado em `resultados_de_ferramenta` já saía sem o valor
 * (`argumentosSigilosos`), mas o mesmo valor continuava em claro na tentativa do objetivo (`args`, `mutations`, `inputKey`), no
 * plano, na transação de aprovação de um objetivo encerrado, na transcrição da sessão, no rastro e no log.
 *
 * O que é real aqui: GoalExecutionLoop, AgentLoop (turno inteiro), GoalStore, WorkflowEngine, SessionManager, ToolRegistry, o
 * portão de autorização e a classe BrowserTool. São falsos: o Chrome (`executarAcao`), o modelo, o roteador e os juízes.
 *
 * REGRESSÃO SE: o valor aparecer em qualquer tabela depois do objetivo, com ou sem aprovação; a página deixar de receber o valor
 * verdadeiro; dois valores do mesmo tamanho virarem a mesma chamada; a ação aprovada deixar de ser reconhecida quando o modelo a
 * repete; a chave se adivinhar sem o segredo da instalação; a marca do registro ser digitada no lugar do valor.
 *
 * Execução: npx ts-node src/__tests__/regression/S564_ValorDigitadoNaoFicaNoBanco.test.ts
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { inflateRawSync } from 'zlib';
import Database from 'better-sqlite3';
import { AgentLoop } from '../../loop/AgentLoop';
import { AuthorizationManager } from '../../loop/AuthorizationManager';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';
import { GoalStore } from '../../loop/GoalStore';
import { ProactiveRecovery } from '../../loop/ProactiveRecovery';
import { WorkflowEngine } from '../../loop/WorkflowEngine';
import { falhaDaAcaoAprovada } from '../../loop/WorkflowTypes';
import { StepSemanticValidator } from '../../loop/StepSemanticValidator';
import { montarTrajetoria } from '../../loop/aprendizadoDeSkills';
import { SkillLearner } from '../../loop/SkillLearner';
import { ToolRegistry, comSegredos, validateToolArgs } from '../../core/ToolRegistry';
import { traceManager } from '../../core/ExecutionTrace';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { CaseMemory } from '../../memory/CaseMemory';
import { MemoryManager } from '../../memory/MemoryManager';
import { ResultadosDeFerramenta, usarResultadosDeFerramenta } from '../../memory/ResultadosDeFerramenta';
import { SessionManager } from '../../session/SessionManager';
import { computeToolInputKey } from '../../shared/computeToolInputKey';
import { executarNaConversa } from '../../shared/turnCancellation';
import { CHAVE_DOS_ARGUMENTOS, garantirChaveDosArgumentos, semSigilosos, valoresMarcados } from '../../shared/argumentosDaChamada';
import { BrowserTool } from '../../tools/browser';
import { channelContext, fakeProviderFactory, makeGoal } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const PASTA = fs.mkdtempSync(path.join(os.tmpdir(), 'newclaw-s564-'));
const VALOR = 'Girassol-Falso-7731';
const OUTRO_VALOR = 'Orquidea-Falsa-8842';   // mesmo tamanho de VALOR
const DIGITAR = (value: string) => ({ action: 'type', selector: '#senha', value });
const PASSO = (value: string, id = 'step_1') => ({ id, description: 'Preencher o campo de senha da página', toolName: 'browser', toolArgs: DIGITAR(value), status: 'pending', fallbackSteps: [] });
const ETAPA_DO_AGENTE = { id: 'step_1', description: 'Entrar no site de exemplo', status: 'pending', fallbackSteps: [] };

/** O que a página recebeu, na ordem. */
let recebidos: string[] = [];
let falharAoDigitar = false;
const navegador = new BrowserTool();
Object.assign(navegador, { executarAcao: async (_acao: string, args: Record<string, unknown>) => {
    recebidos.push(String(args.value));
    if (falharAoDigitar) throw new Error('campo não encontrado');
    return { success: true, output: `Digitados ${String(args.value).length} caracteres em #senha. ${'Texto da página de exemplo. '.repeat(20)}` };
} });

/** Onde o valor aparece: `tabela.coluna` de todas as tabelas do banco, e os arquivos da sessão. */
function ondeAparece(db: Database.Database, pastaDaSessao: string, valor: string): string[] {
    const achados = new Set<string>();
    const tabelas = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>;
    for (const { name } of tabelas) {
        for (const linha of db.prepare(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>) {
            for (const [coluna, v] of Object.entries(linha)) {
                let texto = Buffer.isBuffer(v) ? v.toString('latin1') : String(v ?? '');
                if (Buffer.isBuffer(v)) { try { texto += inflateRawSync(v).toString('utf8'); } catch { /* não é texto comprimido */ } }
                if (texto.includes(valor)) achados.add(`${name}.${coluna}`);
            }
        }
    }
    for (const arquivo of fs.readdirSync(pastaDaSessao, { recursive: true }) as string[]) {
        const caminho = path.join(pastaDaSessao, arquivo);
        if (fs.statSync(caminho).isFile() && fs.readFileSync(caminho, 'utf8').includes(valor)) achados.add('transcrição da sessão');
    }
    return [...achados];
}

type Msg = { role: string; content: string };
type Modelo = (mensagens: Msg[], turno: number, noTurno: number) => string | Array<Record<string, unknown>>;

interface Rodada {
    db: Database.Database; goalStore: GoalStore; engine: WorkflowEngine; sessao: string; goal: any; log: string;
    aprovacoes: number; pedidos: string[]; rastros: string; naEspera: string[]; aoJuiz: string; continuar: (decisao: 'approved' | 'rejected') => Promise<void>;
}

let rodadas = 0;
/** Um objetivo do começo ao fim, com banco, sessão e aprovação de verdade. `aprovar: false` para no pedido. */
async function rodar(plano: any[], opcoes: { modo?: OperationalMode; modelo?: Modelo; aprovar?: boolean; json?: boolean } = {}): Promise<Rodada> {
    permissionRegistry.setMode(opcoes.modo ?? OperationalMode.DEVELOPER, 'test-s564');
    recebidos = [];
    const db = new Database(':memory:');
    const memoria = new MemoryManager(db);
    usarResultadosDeFerramenta(new ResultadosDeFerramenta(db));
    const sessao = path.join(PASTA, `sessao-${++rodadas}`);
    const sessoes = new SessionManager({ transcriptDir: sessao }, memoria);
    const goalStore = new GoalStore(db);
    const engine = new WorkflowEngine(db);

    const agente = new AgentLoop(
        { chatWithFallback: async () => ({ status: 'success', content: 'x', attempts: [] }), getProvider: () => ({ name: 'fake' }), getDefaultProvider: () => 'ollama',
            getProviderWithModel: () => ({ chat: async () => ({ status: 'success', content: '{}' }) }) } as any,
        memoria as any, { languageDirective: 'pt-BR', systemPrompt: 'teste S564' } as any,
        { recordPattern: () => {}, getPatterns: () => [] } as any,
        { getSkillContextForQuery: async () => '', getAllSkills: () => [], loadAll: () => [], getSkillParaCarregar: () => undefined } as any,
        { store: () => {} } as any, { store: () => {}, getStats: () => ({}), getToolStats: () => [], recordFromLoop: () => {} } as any,
    ) as any;
    agente.registerTool(navegador);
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
        const r = fase === 'loop' ? (opcoes.modelo ?? (() => 'Pronto.'))(mensagens.map(x => ({ role: x.role, content: String(x.content ?? '') })), turno, ++noTurno) : 'Pronto.';
        const base = { status: 'success', attempts: [], interrupted: false };
        if (typeof r === 'string') return { ...base, content: r };
        if (opcoes.json) return { ...base, content: JSON.stringify({ thought: 'Vou preencher o campo.', action: { type: 'tool', name: 'browser', input: r[0] } }) };
        return { ...base, content: '', toolCalls: r.map((a, n) => ({ id: `t${turno}_${noTurno}_${n}`, name: 'browser', arguments: a })) };
    };

    const provedor = fakeProviderFactory({ achieved: true, summary: 'O campo foi preenchido.' }, { formatoDoMotor: true }) as any;
    const responder = provedor.chatWithFallback;
    provedor.chatWithFallback = async (m: any[], ...resto: unknown[]) => { r.aoJuiz += JSON.stringify(m); return responder(m, ...resto); };
    const loop = new GoalExecutionLoop(
        agente, goalStore,
        { getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {}, replan: async () => ({ steps: [], strategy: 'n/a' }) } as any,
        { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [], findToolFailures: () => '' } as any,
        ToolRegistry, provedor,
        { getDatabase: () => db, semanticSearch: async () => [] } as any,
        { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as any,
    );
    loop.setWorkflowEngine(engine);
    (loop as any).sessionManager = sessoes;
    // A mesma ligação da produção: quem junta o objetivo e o pedido de aprovação é o GoalOrchestrator.
    Object.assign(Object.create(GoalOrchestrator.prototype), { executionLoop: loop, goalStore, agentLoop: agente }).setWorkflowEngine(engine);

    const goal = makeGoal(goalStore, structuredClone(plano), { userIntent: 'Entre no site de exemplo com a minha senha', objective: 'Entrar no site de exemplo' } as any);
    const r: Rodada = { db, goalStore, engine, sessao, goal, log: '', aprovacoes: 0, pedidos: [], rastros: '', naEspera: [], aoJuiz: '', continuar: async () => {} };
    const rastrear = ({ step }: any) => { r.rastros += JSON.stringify(step); };
    const ouvindo = async (fn: () => Promise<void>): Promise<void> => {
        const escrever = process.stdout.write.bind(process.stdout);
        (process.stdout.write as unknown) = (t: unknown): boolean => { r.log += String(t); return true; };
        traceManager.on('trace_step', rastrear);
        try { await executarNaConversa(goal.sessionKey, fn); await new Promise(f => setTimeout(f, 30)); }
        finally { process.stdout.write = escrever; traceManager.off('trace_step', rastrear); r.goal = goalStore.getById(goal.id); }
    };
    r.continuar = decisao => ouvindo(async () => {
        const g = goalStore.getById(goal.id)!;
        r.aprovacoes++;
        const w = (await engine.resume(g.pendingTxnId!, decisao, n => ToolRegistry.get(n)))!;
        // O mesmo repasse de GoalOrchestrator (abortGoalFromAuth e resumeFromAuth).
        if (decisao === 'rejected') goalStore.update(g.id, { status: 'failed', pendingTxnId: undefined, requiresAuth: false });
        else {
            const saida = await loop.resumeGoal(g, channelContext, w.output, undefined, w.artifactPaths, w.alteracao, falhaDaAcaoAprovada(w), w.acao);
            if (goalStore.getById(goal.id)!.status === 'blocked') r.pedidos.push(saida.finalOutput);
        }
    });
    await ouvindo(async () => {
        const saida = await (loop as any).runLoop(goal, channelContext, undefined, 0, 0);
        if (goalStore.getById(goal.id)!.status === 'blocked') r.pedidos.push(saida.finalOutput);
    });
    r.naEspera = ondeAparece(db, sessao, VALOR);
    while (opcoes.aprovar !== false && r.goal.status === 'blocked' && r.goal.pendingTxnId && r.aprovacoes < 5) await r.continuar('approved');
    return r;
}

const limpo = (r: Rodada, valor = VALOR): string[] => ondeAparece(r.db, r.sessao, valor);
const transacoes = (r: Rodada): number => (r.db.prepare('SELECT COUNT(*) AS n FROM workflow_transactions').get() as { n: number }).n;

async function main(): Promise<void> {
    ToolRegistry.register(navegador, { dangerous: true });

    console.log('\n=== S564-1 — passo do plano, sem aprovação ===');
    {
        const r = await rodar([PASSO(VALOR)]);
        assert(r.goal.status === 'completed' && recebidos.join() === VALOR, 'a página recebeu o valor verdadeiro e o objetivo terminou', { status: r.goal.status, recebidos });
        assert(r.goal.attempts.length > 0 && JSON.stringify(r.goal.attempts).includes('#senha'), 'a tentativa continua registrada, com o campo em que se digitou');
        assert(limpo(r).length === 0, 'o valor não está em nenhuma tabela nem na transcrição', limpo(r));
        assert(r.aoJuiz.includes('#senha') && !r.aoJuiz.includes(VALOR), 'os juízes recebem a chamada sem o valor');
        assert(!r.log.includes(VALOR), 'nem no log', r.log.split('\n').filter(l => l.includes(VALOR)));
    }

    console.log('\n=== S564-2 — passo do plano, com aprovação ===');
    {
        const r = await rodar([PASSO(VALOR)], { modo: OperationalMode.SAFE });
        assert(r.aprovacoes === 1 && recebidos.join() === VALOR && r.goal.status === 'completed', 'uma aprovação, e a página recebeu o valor verdadeiro', { aprovacoes: r.aprovacoes, recebidos, status: r.goal.status });
        assert(r.naEspera.sort().join() === 'goals.current_plan,workflow_transactions.params_json', 'à espera da decisão, só o plano e o pedido pendente têm o valor', r.naEspera);
        assert(limpo(r).length === 0 && transacoes(r) === 0, 'depois da decisão, nenhuma tabela', limpo(r));
        assert(!r.log.includes(VALOR) && !r.pedidos.join().includes(VALOR), 'nem no log, nem no texto do pedido');
    }

    {
        const r = await rodar([PASSO(VALOR), PASSO(OUTRO_VALOR, 'step_2')], { modo: OperationalMode.SAFE, aprovar: false });
        await r.continuar('approved');
        assert(r.goal.status === 'blocked' && limpo(r).length === 0 && limpo(r, OUTRO_VALOR).length === 2, 'com o passo seguinte à espera, o que já foi digitado não está mais no plano', { status: r.goal.status, primeiro: limpo(r), segundo: limpo(r, OUTRO_VALOR) });
        await r.continuar('approved');
        assert(recebidos.join() === `${VALOR},${OUTRO_VALOR}` && limpo(r, OUTRO_VALOR).length === 0, 'cada passo digitou o seu valor, e nenhum ficou', recebidos);
    }

    for (const json of [false, true]) {
        const via = json ? 'JSON' : 'chamada nativa';
        console.log(`\n=== S564-3 — a chamada feita por uma etapa do agente (${via}) ===`);
        const sem = await rodar([ETAPA_DO_AGENTE], { json, modelo: (_m, _t, n) => (n === 1 ? [DIGITAR(VALOR)] : 'Entrei no site.') });
        assert(sem.goal.status === 'completed' && recebidos.join() === VALOR, 'sem aprovação: a página recebeu o valor', { status: sem.goal.status, recebidos });
        assert(sem.goal.attempts.some((a: any) => a.subToolHistory?.some((s: any) => s.tool === 'browser')), 'a chamada está no histórico da etapa');
        assert(limpo(sem).length === 0, 'nenhuma tabela nem a transcrição', limpo(sem));
        assert(sem.rastros.includes('#senha') && !sem.rastros.includes(VALOR), 'o rastro que vai ao painel mostra a chamada sem o valor');
        assert(!sem.log.includes(VALOR), 'nem o log', sem.log.split('\n').filter(l => l.includes(VALOR)));

        // O modelo repete a chamada já aprovada: o registro, sem o valor, ainda a reconhece (ADR-005 §9).
        const com = await rodar([ETAPA_DO_AGENTE], { json, modo: OperationalMode.SAFE,
            modelo: m => (m.some(x => x.content.startsWith('[JÁ EXECUTADO NESTE OBJETIVO]')) ? 'Entrei no site.' : [DIGITAR(VALOR)]) });
        assert(com.aprovacoes === 1 && recebidos.length === 1 && com.goal.status === 'completed', 'com aprovação: a repetição da chamada aprovada não pede de novo', { aprovacoes: com.aprovacoes, recebidos, status: com.goal.status });
        assert(limpo(com).length === 0 && transacoes(com) === 0, 'nenhuma tabela', limpo(com));

        // Outro valor, do mesmo tamanho, é outra chamada.
        const outro = await rodar([ETAPA_DO_AGENTE], { json, modo: OperationalMode.SAFE,
            modelo: (_m, t) => (t === 1 ? [DIGITAR(VALOR)] : t === 2 ? [DIGITAR(OUTRO_VALOR)] : 'Entrei no site.') });
        assert(outro.aprovacoes === 2 && recebidos.join() === `${VALOR},${OUTRO_VALOR}`, 'outro valor do mesmo tamanho pede a sua aprovação e é digitado', { aprovacoes: outro.aprovacoes, recebidos });
        assert(limpo(outro).length === 0 && limpo(outro, OUTRO_VALOR).length === 0, 'nenhum dos dois ficou');
    }

    console.log('\n=== S564-4 — recusa, falha e objetivo encerrado à espera ===');
    {
        const recusado = await rodar([PASSO(VALOR)], { modo: OperationalMode.SAFE, aprovar: false });
        await recusado.continuar('rejected');
        assert(recusado.goal.status === 'failed' && recebidos.length === 0 && limpo(recusado).length === 0, 'recusado: nada foi digitado, nada ficou', { status: recusado.goal.status, onde: limpo(recusado) });

        for (const [nome, encerrar] of [
            ['pedido novo', (r: Rodada) => r.goalStore.setStatus(r.goal.id, 'abandoned')],
            ['cancelado por atualização', (r: Rodada) => r.goalStore.update(r.goal.id, { status: 'failed' })],
            ['prazo vencido', (r: Rodada) => { r.goalStore.update(r.goal.id, { expiresAt: 1 }); r.goalStore.expireStale(); }],
        ] as Array<[string, (r: Rodada) => void]>) {
            const r = await rodar([PASSO(VALOR), PASSO(OUTRO_VALOR, 'step_2')], { modo: OperationalMode.SAFE, aprovar: false });
            const pedido = r.goal.pendingTxnId;
            encerrar(r);
            assert(limpo(r).length === 0 && limpo(r, OUTRO_VALOR).length === 0 && transacoes(r) === 0, `${nome}: o pedido pendente e o plano não guardam o valor`, limpo(r));
            assert(await r.engine.resume(pedido, 'approved', n => ToolRegistry.get(n)) === null && recebidos.length === 0, `${nome}: o botão antigo não executa mais a ação`);
        }

        // Um objetivo que não esperava aprovação não mexe no pedido de outra conversa.
        const alheio = await rodar([PASSO(VALOR)]);
        const fica = alheio.engine.createTransaction('outra', 'browser', DIGITAR('x'), { workflow: 'w', step: 's', userGoal: 'g' } as any);
        alheio.goalStore.setStatus(makeGoal(alheio.goalStore, []).id, 'abandoned');
        assert(alheio.engine.getTransaction(fica.id) !== undefined, 'o pedido pendente de outra conversa continua lá');

        falharAoDigitar = true;
        const falhou = await rodar([PASSO(VALOR)]);
        falharAoDigitar = false;
        assert(recebidos.includes(VALOR) && falhou.goal.attempts.some((a: any) => a.result === 'failure') && limpo(falhou).length === 0, 'a digitação falhou: a tentativa fica, o valor não', limpo(falhou));
    }

    console.log('\n=== S564-5 — a chave de repetição ===');
    {
        const chave = (v: string) => computeToolInputKey('browser', DIGITAR(v));
        assert(chave(VALOR) !== chave(OUTRO_VALOR), 'dois valores do mesmo tamanho são chamadas diferentes');
        assert(chave(VALOR) === computeToolInputKey('browser', semSigilosos('browser', DIGITAR(VALOR))), 'os argumentos do registro dão a mesma chave dos verdadeiros');
        const longo = (v: string) => computeToolInputKey('browser', { ...DIGITAR(v), selector: `#${'a'.repeat(400)}` });
        assert(!chave(VALOR).includes(VALOR) && longo(VALOR) !== longo(OUTRO_VALOR), 'sem o valor na chave, também na chave longa');
        const marca = String(semSigilosos('browser', DIGITAR(VALOR)).value);
        const obvios = ['md5', 'sha1', 'sha256', 'sha512'].map(a => createHash(a).update(VALOR).digest('hex').slice(0, 8));
        assert(marca.includes(`${VALOR.length} caracteres`) && !obvios.some(h => marca.includes(h)), 'a marca não é um resumo que se refaz só com o valor', marca);
        assert(computeToolInputKey('exec_command', { command: 'ls', value: VALOR }).includes(VALOR), 'ferramenta que não declara o argumento fica como antes');
        const cofre = { ...DIGITAR('<SEGREDO:site>') };
        assert(semSigilosos('browser', cofre).value === '<SEGREDO:site>', 'o marcador do cofre não é o valor: continua legível');

        const antes = process.env[CHAVE_DOS_ARGUMENTOS];
        const pasta = path.join(PASTA, 'instalacao');
        fs.mkdirSync(pasta);
        delete process.env[CHAVE_DOS_ARGUMENTOS];
        garantirChaveDosArgumentos(pasta);
        assert(!fs.existsSync(path.join(pasta, '.env')) && process.env[CHAVE_DOS_ARGUMENTOS] === undefined, 'sem .env, nenhum arquivo é criado');
        fs.writeFileSync(path.join(pasta, '.env'), 'APP_LANG=pt-BR\n');
        garantirChaveDosArgumentos(pasta);
        const criada = process.env[CHAVE_DOS_ARGUMENTOS] ?? '';
        const daInstalacao = chave(VALOR);
        const env = fs.readFileSync(path.join(pasta, '.env'), 'utf8');
        assert(/^[0-9a-f]{64}$/.test(criada) && env.includes(criada) && env.includes('APP_LANG=pt-BR'), 'com .env, a chave é criada nele, sem mexer no resto');
        garantirChaveDosArgumentos(pasta);
        assert(process.env[CHAVE_DOS_ARGUMENTOS] === criada && fs.readFileSync(path.join(pasta, '.env'), 'utf8') === env, 'na partida seguinte é a mesma: a ação aprovada continua reconhecida');
        process.env[CHAVE_DOS_ARGUMENTOS] = 'f'.repeat(64);
        assert(chave(VALOR) !== daInstalacao, 'outra instalação gera outra marca para o mesmo valor');
        if (antes === undefined) delete process.env[CHAVE_DOS_ARGUMENTOS]; else process.env[CHAVE_DOS_ARGUMENTOS] = antes;
        assert(/garantirChaveDosArgumentos\(process\.cwd\(\)\)/.test(fs.readFileSync(path.join(process.cwd(), 'src', 'index.ts'), 'utf8')), 'o NewClaw garante a chave ao iniciar');
    }

    console.log('\n=== S564-5b — a skill aprendida não cita o valor que a pessoa escreveu no pedido ===');
    {
        // Execução real, 24/12/2026: a skill citava o pedido inteiro, e noutra conversa o modelo digitou o valor dela no lugar da senha.
        const modoAntes = process.env.APRENDIZADO_DE_SKILLS;
        delete process.env.APRENDIZADO_DE_SKILLS;
        const PEDIDO = `Abra a página, digite ${VALOR} no campo Acesso e aperte Entrar`;
        const PROPOSTA = { aprender: true, motivo: 'm', nome: 'preencher-formulario', titulo: 'Preencher formulário', descricao: 'Use para preencher um formulário', gatilhos: ['preencha o formulário'],
            ferramentas: ['browser'], procedimento: 'Abra a página, digite <valor> no campo e clique no botão pelo texto.', cuidados: '', aviso: 'Aprendi a preencher formulários' };
        const aprender = async (attempts: any[], escrita: object = PROPOSTA, pedido = PEDIDO) => {
            const db = new Database(':memory:'), pasta = fs.mkdtempSync(path.join(PASTA, 'skills-'));
            const loja = new GoalStore(db);
            const id = makeGoal(loja, [], { userIntent: pedido, objective: `Digitar ${VALOR} e entrar` } as any).id;
            for (const [n, a] of attempts.entries()) loja.addAttempt(id, { id: `a${n}`, planStepId: 's', result: 'success', durationMs: 1, executedAt: 1, ...a });
            let aoModelo = '', avisado = '';
            const falso = { aprendizado: { skillLearner: new SkillLearner(db, pasta), avisar: async (_s: string, texto: string) => { avisado = texto; } },
                chamarLLMDeAprendizado: async (p: string) => { aoModelo = p; return JSON.stringify(escrita); } };
            (GoalExecutionLoop.prototype as any).aprenderSkill.call(falso, loja.getById(id));
            for (let i = 0; i < 25 && !avisado; i++) await new Promise(ok => setTimeout(ok, 20));
            const arquivos = (fs.readdirSync(pasta, { recursive: true }) as string[]).filter(f => f.endsWith('SKILL.md')).map(f => fs.readFileSync(path.join(pasta, f), 'utf8'));
            return { aoModelo, arquivos, banco: JSON.stringify(db.prepare('SELECT * FROM auto_skills').all()) };
        };
        const abrir = { toolName: 'browser', args: { action: 'open', url: 'http://exemplo.test/' } };
        const rastro = traceManager.startTrace('conversa', 'etapa');
        traceManager.addStep(rastro, 'tool_call', { tool: 'browser', input: DIGITAR(VALOR) });
        traceManager.addStep(rastro, 'tool_result', { tool: 'browser', success: true });
        for (const [onde, digitou] of [['num passo do plano', { toolName: 'browser', args: DIGITAR(VALOR) }], ['numa etapa do agente', { toolName: 'agentloop', args: {}, traceId: rastro.id }]] as const) {
            const s = await aprender([abrir, digitou]);
            assert(s.aoModelo.includes('PEDIDO DO USUÁRIO') && !s.aoModelo.includes(VALOR), `${onde}: o modelo que escreve a skill não recebe o valor`, s.aoModelo.slice(0, 900));
            assert(s.arquivos.length === 1 && s.arquivos[0].includes('digite <SEGREDO> no campo Acesso') && !s.arquivos[0].includes(VALOR) && !s.banco.includes(VALOR), `${onde}: nem o SKILL.md nem o banco o têm`, s.arquivos);
        }
        const seguimento = await aprender([abrir, { toolName: 'browser', args: DIGITAR(VALOR) }], PROPOSTA, 'Agora faça o mesmo com o primeiro código');
        assert(seguimento.aoModelo.includes('OBJETIVO INTERPRETADO: Digitar <SEGREDO>') && !seguimento.aoModelo.includes(VALOR), 'o valor que só aparece no objetivo entendido pela conversa também sai');
        const teimosa = await aprender([abrir, { toolName: 'browser', args: DIGITAR(VALOR) }], { ...PROPOSTA, cuidados: `use ${VALOR}` });
        assert(teimosa.arquivos.length === 0 && !teimosa.banco.includes(VALOR), 'se o modelo escrever o valor, a skill é recusada');

        // A memória de casos mostra o objetivo antigo ao planejador de outra conversa: o mesmo caminho da skill.
        const dbCasos = new Database(':memory:'), lojaCasos = new GoalStore(dbCasos);
        const casos = new CaseMemory({ getDatabase: () => dbCasos, getEmbeddingService: () => ({ embed: async () => [1], cosineSimilarity: () => 1 }) } as any);
        const doCaso = makeGoal(lojaCasos, [], { objective: `Criar um cadastro e digitar ${VALOR} no campo Acesso` } as any).id;
        lojaCasos.addAttempt(doCaso, { id: 'c', planStepId: 's', toolName: 'browser', args: DIGITAR(VALOR), result: 'success', durationMs: 1, executedAt: 1 });
        const concluido = { ...lojaCasos.getById(doCaso)!, sentArtifacts: ['nota.txt'] };
        const registrar = async (goal: any) => {
            (GoalExecutionLoop.prototype as any).registrarAprendizados.call({ goalStore: { getById: () => goal }, caseMemory: casos, aprenderSkill: () => {} }, goal.id);
            await new Promise(ok => setTimeout(ok, 50));
        };
        await registrar(concluido);
        const dica = await casos.buildCaseEvidenceHint('Criar um cadastro e digitar a senha no campo Acesso');
        assert(dica.includes('digitar <SEGREDO> no campo Acesso') && !dica.includes(VALOR), 'o caso mostrado ao planejador de outra conversa não tem o valor', dica);
        assert(concluido.objective.includes(VALOR), 'o objetivo da própria conversa fica como estava');
        const chave = computeToolInputKey('browser', DIGITAR(VALOR));
        await registrar({ ...concluido, id: 'g_reiniciado', attempts: [{ id: 'd', planStepId: 's', toolName: 'agentloop', args: {}, result: 'success', durationMs: 1, executedAt: 1,
            traceId: 'rastro_que_sumiu', subToolHistory: [{ seq: 1, tool: 'browser', inputKey: chave, status: 'success' }] }] });
        const gravado = dbCasos.prepare("SELECT objective FROM cases WHERE goal_id = 'g_reiniciado'").get() as { objective: string } | undefined;
        assert(!!gravado && !gravado.objective.includes(VALOR), 'depois de reiniciar, sem o rastro da etapa do agente, também não', gravado);

        const marcados = (texto: string, valor: string) => valoresMarcados([texto], [semSigilosos('browser', DIGITAR(valor))]);
        assert(marcados(`senha (${VALOR}).`, VALOR).join() === VALOR && marcados(VALOR, VALOR).length === 1, 'acha o valor entre sinais e quando ele é o texto todo');
        assert(marcados(`senha ${OUTRO_VALOR}`, VALOR).length === 0, 'outro texto do mesmo tamanho não é o valor');
        assert(marcados('rua das casas', 'casa').length === 0 && marcados('de SP a RJ', 'SP').length === 0, 'pedaço de palavra e valor curto demais não contam');
        const t0 = Date.now();
        marcados('palavra solta '.repeat(4000), VALOR);
        assert(Date.now() - t0 < 2000, 'um pedido de 56 mil caracteres não trava o processo', `${Date.now() - t0} ms`);
        if (modoAntes === undefined) delete process.env.APRENDIZADO_DE_SKILLS; else process.env.APRENDIZADO_DE_SKILLS = modoAntes;
    }

    console.log('\n=== S564-6 — a marca do registro não é digitada, e o que se mostra não tem o valor ===');
    {
        const marca = String(semSigilosos('browser', DIGITAR(VALOR)).value);
        assert(/não é o valor/.test(validateToolArgs(navegador, DIGITAR(marca)) ?? ''), 'a marca copiada como valor é recusada antes de rodar', validateToolArgs(navegador, DIGITAR(marca)));
        assert(validateToolArgs(navegador, DIGITAR(VALOR)) === null, 'um valor comum passa');

        process.env.SEGREDO_SENHA_7 = VALOR;
        const comNome = validateToolArgs(navegador, DIGITAR('senha_7'));
        assert(/<SEGREDO:senha_7>/.test(comNome ?? '') && !comNome?.includes(VALOR), 'o nome do segredo sem o marcador é recusado, e a recusa mostra o marcador certo', comNome);
        const semMarcador = await rodar([PASSO('senha_7')], { modo: OperationalMode.SAFE });
        assert(recebidos.length === 0 && semMarcador.aprovacoes === 0 && semMarcador.goal.attempts.some((a: any) => a.argumentosRecusados), 'num objetivo: o nome não é digitado nem gera pedido de aprovação', recebidos);
        const pedidoComMarcador = 'Digite a minha senha <SEGREDO:senha_7> no site de exemplo';
        assert(valoresMarcados([pedidoComMarcador], semMarcador.goal.attempts.map((a: any) => a.args)).length === 0, 'o nome recusado não conta como valor digitado: o marcador do pedido chega inteiro à skill e ao caso', semMarcador.goal.attempts.map((a: any) => a.args));
        await rodar([PASSO('<SEGREDO:senha_7>')]);
        assert(recebidos.length === 1 && recebidos[0] === VALOR, 'com o marcador inteiro, a página recebe o valor', recebidos);
        process.env.SEGREDO_GMAIL = VALOR;
        assert(validateToolArgs(navegador, DIGITAR('gmail')) === null && validateToolArgs(navegador, DIGITAR('senha_8')) === null, 'nome escolhido pela pessoa e nome que o cofre não tem são texto comum');
        delete process.env.SEGREDO_SENHA_7; delete process.env.SEGREDO_GMAIL;

        const r = await rodar([PASSO(marca)]);
        assert(recebidos.length === 0 && r.goal.attempts.some((a: any) => a.argumentosRecusados), 'num objetivo: nada é digitado e a tentativa diz que foi recusada', recebidos);

        const emSafe = await rodar([PASSO(marca)], { modo: OperationalMode.SAFE });
        assert(emSafe.aprovacoes === 0 && emSafe.pedidos.length === 0 && recebidos.length === 0 && emSafe.goal.attempts.some((a: any) => a.argumentosRecusados),
            'no modo SAFE a pessoa não aprova uma chamada que será recusada', { aprovacoes: emSafe.aprovacoes, pedidos: emSafe.pedidos, recebidos });
        assert(ToolRegistry.requiresAuthorization('browser', DIGITAR(VALOR)), 'a chamada com o valor continua pedindo aprovação');
        const direto = await comSegredos(navegador).execute(DIGITAR(marca));
        assert(!direto.success && direto.argumentosRecusados === true && recebidos.length === 0, 'por qualquer caminho a marca é recusada na execução', direto);

        const termos: string[] = (new StepSemanticValidator({} as any) as any).extractKeyTerms(PASSO(VALOR));
        assert(termos.includes('#senha') && !termos.some(t => /caracteres|guardados/.test(t)), 'as palavras da marca não contam como prova do passo', termos);
        const naSkill = montarTrajetoria([{ toolName: 'browser', args: semSigilosos('browser', DIGITAR(VALOR)), result: 'success' }], () => undefined)[0].argumentos ?? '';
        assert(naSkill.includes('#senha') && naSkill.includes('<valor>') && !/guardados/.test(naSkill), 'a skill aprendida leva <valor>, não a marca', naSkill);

        const pedido = new AuthorizationManager().formatRequest('browser', { value: VALOR, action: 'type' }, 'txn_x').text;
        assert(pedido.includes('value') && !pedido.includes(VALOR), 'o texto do pedido de aprovação', pedido);

        // O ajuste automático de argumentos de verdade: `edit` só com `content` falha, e a recuperação tenta de novo com `append`.
        const editar = { name: 'edit', description: 'edita', parameters: {}, argumentosSigilosos: ['content'],
            execute: async (a: Record<string, unknown>) => ({ success: a.append === true, output: 'editado', error: 'faltou o modo' }) };
        ToolRegistry.register(editar as any);
        const escrever = process.stdout.write.bind(process.stdout);
        let log = '';
        (process.stdout.write as unknown) = (t: unknown): boolean => { log += String(t); return true; };
        const ajustado = await new ProactiveRecovery().execute('edit', { path: 'nota.txt', content: VALOR }, () => editar, new Set())
            .finally(() => { process.stdout.write = escrever; });
        assert(ajustado.recovered && ajustado.finalArgs.content === VALOR && !!ajustado.recoveryNote && !ajustado.recoveryNote.includes(VALOR) && !log.includes(VALOR),
            'o ajuste automático: a chamada tem o valor; a nota e o log, não', { nota: ajustado.recoveryNote, log });
        const loja = new GoalStore(new Database(':memory:'));
        const g = makeGoal(loja, []);
        loja.addAttempt(g.id, { id: 'a', planStepId: 's', toolName: 'browser', args: DIGITAR(VALOR), result: 'success', durationMs: 1, executedAt: 1,
            mutations: [{ originalTool: 'browser', finalTool: 'browser', originalArgs: DIGITAR(VALOR), finalArgs: DIGITAR(OUTRO_VALOR), kind: 'arg_mutation' }] } as any);
        for (const junto of [true, false]) {
            const alvo = makeGoal(loja, []);
            if (!junto) loja.update(alvo.id, { status: 'failed' });
            loja.update(alvo.id, { ...(junto ? { status: 'failed' as const } : {}), currentPlan: [PASSO(VALOR)] as any });
            const plano = JSON.stringify(loja.getById(alvo.id)!.currentPlan);
            assert(plano.includes('#senha') && !plano.includes(VALOR), `plano gravado ${junto ? 'junto com o' : 'depois do'} fim do objetivo: sem o valor`, plano);
        }
        const gravado = JSON.stringify(loja.getById(g.id));
        assert(gravado.includes('arg_mutation') && !gravado.includes(VALOR) && !gravado.includes(OUTRO_VALOR), 'os argumentos ajustados automaticamente também não', gravado);
    }

    console.log('\n=== S564-7 [estrutural] — nenhum log ou juiz recebe argumentos sem passar por semSigilosos ===');
    {
        const crus: string[] = [];
        for (const arquivo of (fs.readdirSync(path.join(process.cwd(), 'src'), { recursive: true }) as string[]).filter(f => f.endsWith('.ts') && !f.includes('__tests__'))) {
            fs.readFileSync(path.join(process.cwd(), 'src', arquivo), 'utf8').split('\n').forEach((linha, n) => {
                if (/\$\{JSON\.stringify\((?!semSigilosos\()[\w.?]*args\b(?!\.)/i.test(linha) || /argsHash: argsHash\((?!semSigilosos\()/.test(linha)
                    || /descreverArgumentos\((?!semSigilosos\()(?:step\.toolArgs|toolInput)/.test(linha)) crus.push(`${arquivo}:${n + 1}`);
            });
        }
        assert(crus.length === 0, 'nenhum ponto', crus);
    }

    fs.rmSync(PASTA, { recursive: true, force: true });
    console.log(`\n${'─'.repeat(60)}\nS564 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
