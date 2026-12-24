/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S556 (23/12/2026)
 * Modo SAFE: a etapa do agente não pede sem fim a aprovação da MESMA chamada que já foi aprovada e deu certo (ADR-005 §9).
 *
 * ORIGEM: rodada real com modelo local (instância isolada, modo SAFE). Pedido: "Rode python relatorio.py e me diga o total; se
 * der erro, corrija o script e rode de novo". O comando devolveu `TOTAL 98.0` e a etapa pediu a mesma aprovação mais 7 vezes. O
 * modelo via que o comando já tinha rodado ("já rodou, mas vou conferir") e pedia assim mesmo.
 *
 * CAUSA: dentro de um turno, a chamada idêntica é reconhecida (`usedToolInputs`, TOOL-DEDUP). A pausa para aprovação encerra o
 * turno, e a etapa recomeça com essa memória vazia; os contadores do objetivo também recomeçam a cada retomada. O pedido tem
 * ID (`txn_…`), mas a transação é apagada depois da decisão e ninguém consultava se aquela chamada já tinha sido aprovada.
 *
 * O que é real aqui: AgentLoop (turno inteiro), GoalExecutionLoop, GoalStore, WorkflowEngine e o portão de autorização. São
 * falsos: o modelo, o roteador de intenção, a sessão e os juízes.
 *
 * REGRESSÃO SE: a repetição sem nada ter mudado voltar a virar pedido; o resultado guardado for usado depois de algo que pode
 * tê-lo mudado; o corte da saída guardada não for declarado; qualquer comando rodar sem aprovação.
 *
 * Execução: npx ts-node src/__tests__/regression/S556_AcaoJaAprovadaNaoViraNovoPedido.test.ts
 */
import Database from 'better-sqlite3';
import { AgentLoop } from '../../loop/AgentLoop';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalStore } from '../../loop/GoalStore';
import { WorkflowEngine } from '../../loop/WorkflowEngine';
import { falhaDaAcaoAprovada } from '../../loop/WorkflowTypes';
import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { fakeProviderFactory, makeGoal, channelContext } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

type Msg = { role: string; content: string };
type Pedido = { name: string; input: Record<string, unknown> };
/** O que o modelo faz: texto (resposta final) ou chamadas nativas. Recebe as mensagens do turno e o número da chamada nele. */
type Modelo = (mensagens: Msg[], chamadaNoTurno: number, turno: number) => string | Pedido[];

const COMANDO: Pedido = { name: 'exec_command', input: { command: 'python relatorio.py' } };
const RESPOSTA = 'O total das vendas é 98.0.';
const MARCA = '[JÁ EXECUTADO NESTE OBJETIVO]';
const LIMITE_DO_ROTEIRO = 8;

interface Rodada {
    aprovacoes: number; execucoes: string[]; status: string; texto: string; goal: any;
    /** Mensagens que o modelo recebeu, por turno e por chamada. */
    vistas: Msg[][];
    pedidos: string[];
    /** O que o juiz do passo recebeu, por julgamento. */
    julgamentos: string[];
}

/** Roda um objetivo de uma etapa do agente, aprovando tudo o que for pedido, até terminar ou até o limite do roteiro. */
async function rodar(modelo: Modelo, opcoes: { saida?: (n: number) => string; json?: boolean; plano?: any[]; replano?: any[]; tentativas?: any[]; limite?: number; falhar?: (n: number) => boolean } = {}): Promise<Rodada> {
    const db = new (Database as any)(':memory:');
    const execucoes: string[] = [];
    let nComando = 0;
    const ferramentas: Record<string, any> = {
        exec_command: { name: 'exec_command', description: 'roda comando', parameters: { type: 'object', properties: { command: { type: 'string' } } },
            execute: async (a: any) => {
                execucoes.push(`exec:${a.command}`); nComando++;
                if (opcoes.falhar?.(nComando)) return { success: false, output: '', error: 'ValueError: linha 4' };
                return { success: true, output: (opcoes.saida ?? (() => 'TOTAL 98.0'))(nComando) };
            } },
        write: { name: 'write', description: 'grava', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
            execute: async (a: any) => { execucoes.push(`write:${a.path}`); return { success: true, output: `Criado: ${a.path}` }; } },
        // Pede aprovação e não muda o que um comando encontra: isola a mudança que veio ANTES dela no mesmo turno.
        esquecer: { name: 'esquecer', description: 'apaga lembrança', parameters: { type: 'object', properties: { nome: { type: 'string' } } },
            execute: async (a: any) => { execucoes.push(`esquecer:${a.nome}`); return { success: true, output: 'apagado' }; } },
        organize_workspace: { name: 'organize_workspace', description: 'move arquivos', parameters: { type: 'object', properties: {} },
            execute: async () => { execucoes.push('organize_workspace'); return { success: true, output: 'movidos' }; } },
        listar: { name: 'listar', description: 'lista', parameters: { type: 'object', properties: {} },
            execute: async () => { execucoes.push('listar'); return { success: true, output: 'a.csv' }; } },
        read: { name: 'read', description: 'lê', parameters: { type: 'object', properties: { path: { type: 'string' } } },
            execute: async (a: any) => { execucoes.push(`read:${a.path}`); return { success: true, output: `conteúdo de ${a.path}` }; } },
    };
    const agente = new AgentLoop(
        { chatWithFallback: async () => ({ status: 'success', content: 'x', attempts: [] }), getProvider: () => ({ name: 'fake' }), getDefaultProvider: () => 'ollama',
            getProviderWithModel: () => ({ chat: async () => ({ status: 'success', content: '{}' }) }) } as any,
        { semanticSearch: async () => [], addMessage: async () => {}, getDatabase: () => db } as any,
        { languageDirective: 'pt-BR', systemPrompt: 'teste S556' } as any,
        { recordPattern: () => {}, getPatterns: () => [] } as any,
        { getSkillContextForQuery: async () => '', getAllSkills: () => [], loadAll: () => [], getSkillParaCarregar: () => undefined } as any,
        { store: () => {} } as any, { store: () => {}, getStats: () => ({}), getToolStats: () => [], recordFromLoop: () => {} } as any,
    ) as any;
    for (const f of Object.values(ferramentas)) agente.registerTool(f);
    const engine = new WorkflowEngine();
    agente.workflowEngine = engine;
    agente.intentRouter = { route: async () => ({
        intent: 'pedido', category: 'system_operation', executionMode: 'hybrid', confidence: 0.5, source: 'llm', modelCategory: 'chat',
        riskLevel: 'low', cognitiveLoad: 'low', requiresTools: true, requiresMemory: false, requiresReasoning: true, trace: { steps: [] },
    }) };
    agente.sessionContext = {
        // O pedido da etapa chega como função (S559): o contexto real a chama com o tamanho dos outros blocos.
        buildLLMMessages: async (_k: unknown, _p: unknown, pedido: string | ((outros: number) => string)) => ({ messages: [{ role: 'system', content: 'sistema' }, { role: 'user', content: typeof pedido === 'function' ? pedido(7) : pedido }] }),
        getContextBuilder: () => ({ getLastBuildMetadata: () => undefined }),
        getSessionManager: () => ({ recordToolCall: async () => {} }),
    };
    agente.commitResponse = async (t: string) => t;
    agente.tryValidateTool = async () => {};
    const vistas: Msg[][] = [];
    let turno = 0, noTurno = 0;
    const processar = agente.process.bind(agente);
    agente.process = async (...a: any[]) => { turno++; noTurno = 0; return processar(...a); };
    agente.callLLMWithFallback = async (mensagens: any[], _d: unknown, _p: unknown, _s: unknown, fase = 'loop') => {
        if (fase !== 'loop') return { status: 'success', content: RESPOSTA, attempts: [], interrupted: false };
        const m: Msg[] = mensagens.map(x => ({ role: x.role, content: String(x.content ?? '') }));
        vistas.push(m);
        const r = modelo(m, ++noTurno, turno);
        if (typeof r === 'string') return { status: 'success', content: r, attempts: [], interrupted: false };
        if (opcoes.json) {
            return { status: 'success', attempts: [], interrupted: false,
                content: JSON.stringify({ thought: 'Vou confirmar o resultado antes de responder.', action: { type: 'tool', name: r[0].name, input: r[0].input } }) };
        }
        return { status: 'success', content: '', toolCalls: r.map((t, n) => ({ id: `t${turno}_${noTurno}_${n}`, name: t.name, arguments: t.input })), attempts: [], interrupted: false };
    };

    const julgamentos: string[] = [];
    const provedor = fakeProviderFactory({ achieved: true, summary: RESPOSTA }, { formatoDoMotor: true }) as any;
    const responder = provedor.chatWithFallback;
    provedor.chatWithFallback = async (m: any[], ...resto: unknown[]) => {
        const t = m.map(x => String(x.content ?? '')).join('\n');
        if (t.includes('Fatos da execução')) julgamentos.push(t);
        return responder(m, ...resto);
    };
    const goalStore = new GoalStore(db);
    const loop = new GoalExecutionLoop(
        agente, goalStore,
        { getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {}, replan: async () => ({ steps: opcoes.replano ? structuredClone(opcoes.replano) : [], strategy: 'n/a' }) } as any,
        { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [], findToolFailures: () => '' } as any,
        ToolRegistry, provedor,
        { getDatabase: () => db, semanticSearch: async () => [] } as any,
        { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as any,
    );
    const goal = makeGoal(goalStore, (opcoes.plano ?? [
        { id: 'step_1', description: 'Rodar o relatório e dizer o total das vendas', status: 'pending', fallbackSteps: [] },
    ]) as any, { userIntent: 'Rode python relatorio.py e me diga o total das vendas', ...(opcoes.tentativas ? { attempts: opcoes.tentativas } : {}) } as any);

    const saida = process.stdout.write.bind(process.stdout);
    (process.stdout.write as unknown) = (): boolean => true;
    let aprovacoes = 0;
    const pedidos: string[] = [];
    try {
        let r = await (loop as any).runLoop(goal, channelContext, undefined, 0, 0);
        for (;;) {
            const g = goalStore.getById(goal.id)!;
            if (g.status !== 'blocked' || !g.pendingTxnId || aprovacoes >= (opcoes.limite ?? LIMITE_DO_ROTEIRO)) return { aprovacoes, execucoes, status: g.status, texto: r.finalOutput, goal: g, vistas, pedidos, julgamentos };
            aprovacoes++;
            pedidos.push(r.finalOutput);
            const w = (await engine.resume(g.pendingTxnId, 'approved', n => ferramentas[n]))!;
            // O mesmo repasse de GoalOrchestrator.resumeFromAuth.
            r = await loop.resumeGoal(g, channelContext, w.output, undefined, w.artifactPaths, w.alteracao, falhaDaAcaoAprovada(w), w.acao);
        }
    } finally { process.stdout.write = saida; }
}

/** Mensagens do turno que trazem o resultado guardado. */
const avisos = (m: Msg[]) => m.filter(x => x.content.startsWith(MARCA));
const execucoesDoComando = (r: Rodada) => r.execucoes.filter(e => e === 'exec:python relatorio.py').length;

/** O modelo da rodada real: ignora o bloco do prompt e pede de novo; só para quando a própria chamada devolve o resultado. */
const repeteAteVerOResultado: Modelo = m => (avisos(m).length > 0 ? RESPOSTA : [COMANDO]);

async function main(): Promise<void> {
    permissionRegistry.setMode(OperationalMode.SAFE, 'test-s556');
    ToolRegistry.register({ name: 'exec_command', description: 'x', parameters: {}, execute: async () => ({ success: true, output: '' }) } as any, { dangerous: true });
    ToolRegistry.register({ name: 'esquecer', description: 'x', parameters: {}, execute: async () => ({ success: true, output: '' }) } as any, { dangerous: true });

    console.log('\n=== S556 — ação já aprovada e executada não vira novo pedido ===');
    for (const json of [false, true]) {
        console.log(`\n--- S556.1 — o ciclo da rodada real (${json ? 'protocolo JSON' : 'chamada nativa'}) ---`);
        const r = await rodar(repeteAteVerOResultado, { json });
        assert(r.aprovacoes === 1 && execucoesDoComando(r) === 1, 'uma aprovação, uma execução', { aprovacoes: r.aprovacoes, execucoes: r.execucoes });
        assert(r.status === 'completed' && r.texto.includes('98.0'), 'o objetivo termina com o total', { status: r.status, texto: r.texto.slice(0, 200) });
        const aviso = avisos(r.vistas[r.vistas.length - 1])[0]?.content ?? '';
        assert(aviso.includes('TOTAL 98.0') && /\d{2}:\d{2}:\d{2}/.test(aviso), 'o modelo recebe a saída inteira e a hora em que rodou', aviso);
    }

    const RODAR = (r: Rodada) => ({ aprovacoes: r.aprovacoes, execucoes: r.execucoes, status: r.status });
    const GRAVAR: Pedido = { name: 'write', input: { path: 'vendas.csv', content: 'x' } };
    const ETAPA = [{ id: 'step_1', description: 'Corrigir e rodar o relatório de novo', status: 'pending', fallbackSteps: [] }];
    const ESQUECER: Pedido = { name: 'esquecer', input: { nome: 'x' } };
    /** Roda sem aprovação (a 1ª palavra é de leitura) e pode mudar o ambiente. */
    const SEM_PEDIR: Pedido = { name: 'exec_command', input: { command: 'cat dados.csv | python ajustar.py' } };
    const OUTRO: Pedido = { name: 'exec_command', input: { command: 'python conferir.py' } };

    console.log('\n--- S556.2 — o que rodou fica ligado ao pedido aprovado, pelo ID ---');
    {
        const r = await rodar(repeteAteVerOResultado);
        const aprovadas = r.goal.attempts.filter((a: any) => a.acaoAprovada);
        assert(aprovadas.length === 1 && /^txn_/.test(aprovadas[0].pedidoId ?? ''), 'a tentativa aprovada guarda o ID do pedido', aprovadas);
    }

    for (const json of [false, true]) {
        const via = json ? 'JSON' : 'nativa';
        console.log(`\n--- S556.3 — mudou alguma coisa: o resultado velho não vale (${via}) ---`);
        // O arquivo muda no mesmo turno em que o modelo pede de novo.
        const noTurno = await rodar((m, n, turno) => turno === 1 ? [COMANDO] : turno === 2 ? (n === 1 ? [GRAVAR] : [COMANDO]) : RESPOSTA, { json });
        assert(noTurno.aprovacoes === 2 && execucoesDoComando(noTurno) === 2 && avisos(noTurno.vistas.flat()).length === 0,
            'arquivo gravado no turno: pede de novo e roda', RODAR(noTurno));
        // O arquivo muda num turno que parou em outra aprovação: a mudança vem do registro do objetivo.
        const antes = await rodar((m, n, turno) => turno === 1 ? [COMANDO] : turno === 2 ? (n === 1 ? [SEM_PEDIR] : [ESQUECER]) : turno === 3 ? [COMANDO] : RESPOSTA, { json });
        assert(antes.aprovacoes === 3 && execucoesDoComando(antes) === 2 && antes.execucoes.includes('exec:cat dados.csv | python ajustar.py'), 'mudança num turno interrompido: pede de novo e roda', RODAR(antes));
        const outro = await rodar((m, n, turno) => turno === 1 ? [COMANDO] : turno === 2 ? [OUTRO] : turno === 3 ? [COMANDO] : RESPOSTA, { json });
        assert(outro.aprovacoes === 3 && execucoesDoComando(outro) === 2, 'outro comando aprovado, que pode ter mudado algo: pede de novo', RODAR(outro));
        const leitura = await rodar((m, n, turno) => turno === 1 ? [COMANDO] : avisos(m).length ? RESPOSTA : n === 1 ? [{ name: 'read', input: { path: 'relatorio.py' } }] : [COMANDO], { json });
        assert(leitura.aprovacoes === 1 && execucoesDoComando(leitura) === 1, 'só leitura no meio: não pede de novo', RODAR(leitura));
    }

    {
        const r = await rodar((m, n, turno) => turno === 1 ? [COMANDO] : avisos(m).length ? RESPOSTA : n === 1 ? [{ name: 'listar', input: undefined as any }] : [COMANDO]);
        assert(r.aprovacoes === 1 && r.execucoes.includes('listar') && avisos(r.vistas.flat()).length > 0 && r.status === 'completed', 'chamada sem argumentos no meio não derruba o turno', RODAR(r));
    }

    console.log('\n--- S556.4 — argumentos diferentes são outra chamada ---');
    {
        const r = await rodar((m, n, turno) => turno === 1 ? [COMANDO] : turno === 2 ? [OUTRO] : RESPOSTA);
        assert(r.aprovacoes === 2 && r.execucoes.includes('exec:python conferir.py') && r.status === 'completed', 'cada comando pede a sua aprovação', RODAR(r));
    }

    console.log('\n--- S556.5 — modelo teimoso: nunca aceita o resultado ---');
    for (const json of [false, true]) {
        const r = await rodar(() => [COMANDO], { json });
        assert(r.aprovacoes === 1 && execucoesDoComando(r) === 1 && r.status !== 'blocked', `uma aprovação só, e o turno termina (${json ? 'JSON' : 'nativa'})`, RODAR(r));
    }

    console.log('\n--- S556.6 — dois comandos que se alternam com as mesmas saídas têm fim ---');
    {
        const r = await rodar((m, n, turno) => avisos(m).length ? RESPOSTA : [turno % 2 ? COMANDO : OUTRO]);
        const dito = avisos(r.vistas[r.vistas.length - 1])[0]?.content ?? '';
        assert(dito.includes('mais de uma vez, com a mesma saída') && !dito.includes('nada registrado depois dela'), 'o texto não afirma que nada rodou depois', dito);
        assert(r.aprovacoes === 4 && r.status === 'completed', 'cada um roda de novo uma vez; a terceira repetição recebe o resultado', RODAR(r));
        const comGravacao = await rodar((m, n, turno) => turno >= 6 ? RESPOSTA : turno === 5 && n === 1 ? [GRAVAR] : [turno % 2 ? COMANDO : OUTRO]);
        assert(execucoesDoComando(comGravacao) === 3, 'arquivo gravado depois disso: o comando volta a poder rodar', RODAR(comGravacao));
        const cortadas = await rodar((m, n, turno) => avisos(m).length || turno >= 6 ? RESPOSTA : [turno % 2 ? COMANDO : OUTRO], { saida: n => 'S'.repeat(9000) + n });
        assert(execucoesDoComando(cortadas) === 3, 'saídas que só diferem depois do corte não contam como iguais', RODAR(cortadas));
        const comMovimento = await rodar((m, n, turno) => turno >= 6 ? RESPOSTA : turno === 5 && n === 1 ? [{ name: 'organize_workspace', input: {} }] : [turno % 2 ? COMANDO : OUTRO]);
        assert(execucoesDoComando(comMovimento) === 3, 'o mesmo, com arquivos movidos', RODAR(comMovimento));
        const gravacaoAntes = await rodar((m, n, turno) => turno >= 6 ? RESPOSTA : turno === 4 ? [n === 1 ? GRAVAR : ESQUECER] : [turno % 2 ? COMANDO : OUTRO]);
        assert(execucoesDoComando(gravacaoAntes) === 3, 'o mesmo, com o arquivo gravado num turno que parou em outra aprovação', RODAR(gravacaoAntes));
    }

    console.log('\n--- S556.7 — a saída inteira, ou o corte declarado ---');
    {
        const longa = 'L'.repeat(5000) + ' FIM';
        const r = await rodar(repeteAteVerOResultado, { saida: () => longa });
        const aviso = avisos(r.vistas[r.vistas.length - 1])[0]?.content ?? '';
        assert(aviso.includes(longa) && !aviso.includes('só os primeiros'), 'saída de 5 mil caracteres chega inteira', aviso.length);
        const enorme = await rodar(repeteAteVerOResultado, { saida: () => 'E'.repeat(20000) });
        const avisoE = avisos(enorme.vistas[enorme.vistas.length - 1])[0]?.content ?? '';
        assert(avisoE.includes('só os primeiros 8000 caracteres'), 'saída acima do limite do registro: o corte é declarado', avisoE.slice(0, 500));
    }

    console.log('\n--- S556.8 — ação aprovada que falhou: corrigir e rodar de novo continua possível ---');
    {
        const r = await rodar((m, n, turno) => turno === 1 ? [COMANDO] : turno === 2 ? (n === 1 ? [GRAVAR] : [COMANDO]) : RESPOSTA, { falhar: n => n === 1, replano: ETAPA });
        assert(r.aprovacoes === 2 && execucoesDoComando(r) === 2 && r.status === 'completed', 'falhou, corrigiu, rodou', RODAR(r));
        const sempre = await rodar(() => [COMANDO], { falhar: () => true, limite: 30, replano: ETAPA });
        assert(sempre.status === 'failed' && sempre.aprovacoes < 10, 'comando que sempre falha: o limite de replanos do objetivo encerra', RODAR(sempre));
    }

    console.log('\n--- S556.10 — o juiz do passo vê o que a etapa executou antes e depois do pedido ---');
    {
        // Descrição sem termos em comum com a resposta: o caminho rápido não decide e o juiz é consultado.
        const plano = [{ id: 'step_1', description: 'Corrigir relatorio.py e executar novamente', status: 'pending', fallbackSteps: [] }];
        const r = await rodar((m, n, turno) => turno === 1 ? (n === 1 ? [GRAVAR] : [COMANDO]) : RESPOSTA, { plano });
        const visto = r.julgamentos[0] ?? '';
        const chamadas = /Ferramentas chamadas: (.*)/.exec(visto)?.[1] ?? '';
        assert(chamadas.includes('exec_command') && chamadas.includes('write'), 'as ferramentas da etapa, não "nenhuma"', visto.slice(0, 900));
        assert(/aprovada pela pessoa: exec_command .*python relatorio\.py.*\n\s*Saída: TOTAL 98\.0/.test(visto), 'o comando aprovado e a saída dele', visto.slice(0, 900));
        assert(/Arquivos gravados\/produzidos: .*vendas\.csv/.test(visto), 'o arquivo gravado antes do pedido', visto.slice(0, 900));
        const alheia = await rodar(() => RESPOSTA, { plano, tentativas: [{ id: 'a1', planStepId: 'step_1', toolName: 'exec_command', args: COMANDO.input, result: 'success', output: 'TOTAL 1.0',
            durationMs: 1, executedAt: Date.now(), planGeneration: 7, acaoAprovada: true }] });
        assert(/Ferramentas chamadas: nenhuma/.test(alheia.julgamentos[0] ?? '') && !alheia.julgamentos[0].includes('aprovada pela pessoa'), 'controle: ação de outro plano não conta como desta etapa', (alheia.julgamentos[0] ?? '').slice(0, 900));
        // 24/12/2026 (S562-17): a etapa recebe o resultado do plano anterior, então o juiz também o vê, com a marca de que é dele.
        assert(/Obtido por outras etapas[^\n]*\n  - \[obtido antes de o plano mudar[^\n]*TOTAL 1\.0/.test(alheia.julgamentos[0] ?? ''), 'e aparece marcado como do plano anterior', (alheia.julgamentos[0] ?? '').slice(-900));
    }

    console.log('\n--- S556.9 — o registro é da etapa e do plano vigentes ---');
    {
        const feita = (extra: Record<string, unknown>) => ({ id: 'a1', planStepId: 'step_1', toolName: 'exec_command', args: COMANDO.input, result: 'success', output: 'TOTAL 1.0',
            durationMs: 1, executedAt: Date.now(), planGeneration: 0, acaoAprovada: true, ...extra });
        for (const [nome, extra] of [['de outra etapa', { planStepId: 'step_0' }], ['de outro plano', { planGeneration: 7 }], ['que falhou', { result: 'failure' }]] as const) {
            const r = await rodar(repeteAteVerOResultado, { tentativas: [feita(extra)] });
            assert(r.aprovacoes === 1 && execucoesDoComando(r) === 1 && r.texto.includes('98.0'), `aprovação ${nome} não dispensa o pedido`, RODAR(r));
        }
        const r = await rodar(repeteAteVerOResultado, { tentativas: [feita({})] });
        assert(r.aprovacoes === 0 && r.execucoes.length === 0, 'controle: a da própria etapa dispensa', RODAR(r));
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S556 RESULTADO: ${passed} passou | ${failed} falhou`);
    if (failed > 0) process.exit(1);
}

main().catch(err => { console.error('ERRO NÃO TRATADO:', err); process.exit(1); });
