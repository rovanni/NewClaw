/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S555 (o replanejamento reconhece avanço, correção e ferramenta que funciona)
 *
 * Revisão de 23/12/2026 do PR #118. Três regras tratavam como travamento o que era trabalho:
 *  A. `assinaturaDeProgresso` só via arquivo, entrega, alteração e critério: consulta NOVA que deu certo não contava, e o
 *     objetivo parava no 3º replano. No histórico das duas instalações, 8 objetivos concluídos teriam sido interrompidos.
 *  B. `isDiverse` bloqueava "corrigir o script e rodar o mesmo comando": a correção no meio não zerava as falhas.
 *  C. `extractExhaustedTools` contava falhas sem olhar os acertos: 137 das 205 ferramentas "esgotadas" do histórico tinham
 *     funcionado no mesmo objetivo, e o passo forçado mandava não usá-las.
 *
 * Cada caso tem o par que continua valendo: repetir a mesma coisa, sem nada mudar, segue barrado.
 *
 * Execução: npx ts-node src/__tests__/regression/S555_ReplanoContaAvancoEMudanca.test.ts
 */
import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { StrategyDiversityGuard } from '../../shared/StrategyDiversityGuard';
import { computeToolInputKey } from '../../shared/computeToolInputKey';
import { GoalExecutionLoop, subToolHistoryFromTrace } from '../../loop/GoalExecutionLoop';
import { GoalEvaluator } from '../../loop/GoalEvaluator';
import { podeMudarOAmbiente } from '../../tools/exec_command';
import { makeLoop, makeGoal, emptyState, channelContext } from './_fixtures/goalLoopHarness';
import type { Goal, GoalAttempt, PlanStep, SubToolExecution } from '../../shared/domainTypes';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  ✅ ${msg}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${msg}`, detail ?? ''); failed++; }
}

let n = 0;
type Tentativa = Partial<GoalAttempt> & { toolName: string };
function tentativa(t: Tentativa): GoalAttempt {
    n++;
    return { id: `a${n}`, planStepId: `s${n}`, args: {}, result: 'success', durationMs: 1, executedAt: n, ...t };
}
function objetivo(attempts: Tentativa[], over: Partial<Goal> = {}): Goal {
    return {
        id: 'goal_s555', conversationId: 'c', sessionKey: 'test:s555', userIntent: 'x', objective: 'x', status: 'executing',
        currentPlan: [], attempts: attempts.map(tentativa), blockers: [], toolsTried: [], strategiesTried: [], successCriteria: [],
        requiresAuth: false, authorizationScope: [], retryBudget: 5, replanBudget: 5, confidence: 0.8,
        createdAt: 1, updatedAt: 1, expiresAt: Date.now() + 600_000, ...over,
    } as Goal;
}
const passo = (toolName: string | undefined, toolArgs: Record<string, unknown> = {}, id = `p${++n}`): PlanStep =>
    ({ id, description: `passo ${toolName ?? 'do agente'}`, ...(toolName ? { toolName, toolArgs } : {}), status: 'pending', fallbackSteps: [] });

const RODAR = { command: 'python relatorio.py' };
const falhaAoRodar = (over: Partial<GoalAttempt> = {}): Tentativa => ({ toolName: 'exec_command', args: RODAR, result: 'failure', error: 'SyntaxError', ...over });
const sub = (seq: number, tool: string, args: unknown, status: SubToolExecution['status'], over: Partial<SubToolExecution> = {}): SubToolExecution =>
    ({ seq, tool, inputKey: computeToolInputKey(tool, args), status, ...over });
/** Estratégia sem nenhuma palavra em comum com a anterior: o caminho em que só as chamadas repetidas decidem. */
const FOCO = 'gerar relatorio pelo script';
const OUTRA = 'abordagem inteiramente nova agora';
const diverso = (attempts: Tentativa[], plano: PlanStep[], over: Partial<Goal> = {}, estrategia = OUTRA): boolean =>
    StrategyDiversityGuard.isDiverse(plano, objetivo(attempts, { cycleFocus: FOCO, currentPlan: plano, ...over }), estrategia,
        s => !s.toolName || podeMudarOAmbiente(s.toolName, s.toolArgs ?? {}));

/** `exec_command` de teste: cada cenário troca o comportamento (o registro mantém a primeira tool de cada nome). */
let aoRodar: (command: string) => { success: boolean; output: string; error?: string } = () => ({ success: true, output: '' });

/** Objetivo dirigido pelo laço real, com planos ditados pelo teste. */
async function rodar(plano: PlanStep[], replanos: (i: number) => { strategy: string; steps: PlanStep[] }, over: Partial<Goal> = {}) {
    const { loop, goalStore } = makeLoop({ achieved: true, summary: 'Concluído.' }, { formatoDoMotor: true });
    let replans = 0;
    const executados: string[] = [];
    (loop as any).planner = {
        getModel: () => '', getAvailableSkills: () => [], setSkillContext: () => {},
        replan: async () => replanos(++replans),
    };
    (loop as any).agentLoop = { process: async (_c: string, prompt: string) => { executados.push(prompt); return 'resposta do agente'; } };
    (loop as any).riskAnalyzer = { analyze: async (_g: any, p: any) => ({ blocked: false, planAdjusted: false, adjustedPlan: p, risks: [] }) };
    (loop as any).semanticValidator = { validate: async () => ({ result: 'relevant', confidence: 0.95, shouldDowngradeToPartial: false, shouldPromoteToConfidentSuccess: true }) };
    const g = makeGoal(goalStore, plano, { replanBudget: 5, retryBudget: 1, ...over });
    const res: any = await (loop as any).runLoop(g, channelContext, undefined, 0, 0);
    return { res, final: goalStore.getById(g.id)!, replans, executados };
}

async function main(): Promise<void> {
    permissionRegistry.setMode(OperationalMode.DEVELOPER, 'test-s555', true);

    console.log('\n=== S555-A — consulta nova que deu certo é avanço ===');
    {
        const assinatura = (as: Tentativa[]) => GoalExecutionLoop.assinaturaDeProgresso(objetivo(as), emptyState('g'), new Set());
        const base: Tentativa[] = [{ toolName: 'web_search', args: { query: 'a' } }];
        assert(assinatura(base) !== assinatura([...base, { toolName: 'web_search', args: { query: 'b' } }]), 'A1: pesquisa com outra pergunta muda a assinatura');
        assert(assinatura(base) === assinatura([...base, { toolName: 'web_search', args: { query: 'a' }, output: 'texto diferente' }]), 'A2: repetir a mesma pesquisa não muda, nem com outra saída');
        assert(assinatura(base) === assinatura([...base, { toolName: 'web_search', args: { query: 'b' }, result: 'failure' }]), 'A3: consulta que falhou não é avanço');
        assert(assinatura(base) === assinatura([...base, { toolName: 'web_search', args: { query: 'b' }, result: 'partial' }]), 'A4: consulta que o juiz do passo não confirmou não é avanço');
        assert(assinatura(base) === assinatura([...base, { toolName: 'agentloop', output: 'só texto' }]), 'A5: etapa do agente sem ferramenta não é avanço');
        const etapa = (...h: SubToolExecution[]): Tentativa => ({ toolName: 'agentloop', result: 'partial', subToolHistory: h });
        assert(assinatura(base) !== assinatura([...base, etapa(sub(1, 'read', { path: 'x' }, 'ok'))]), 'A6: leitura nova dentro da etapa do agente conta');
        assert(assinatura(base) === assinatura([...base, etapa(sub(1, 'read', { path: 'x' }, 'error'), sub(2, 'read', { path: 'y' }, 'incomplete'))]), 'A7: subchamada com erro ou sem resultado não conta');
        assert(assinatura(base) === assinatura([...base, etapa(sub(1, 'web_search', { query: 'a' }, 'ok'))]), 'A8: a mesma pesquisa, agora dentro da etapa do agente, não conta de novo');

        const CONSULTA = '__s555_consulta__';
        const QUEBRA = '__s555_quebra__';
        ToolRegistry.register({ name: CONSULTA, description: 'c', parameters: {}, execute: async (a: any) => ({ success: true, output: `dados de ${a.q}` }) });
        ToolRegistry.register({ name: QUEBRA, description: 'q', parameters: {}, execute: async () => ({ success: false, output: '', error: 'fora do ar' }) });
        const par = (q: string, i: number): PlanStep[] => [passo(CONSULTA, { q }, `c${i}`), passo(QUEBRA, { i }, `q${i}`)];
        const avanca = await rodar([passo(QUEBRA, { i: 0 }, 'q0')], i => i < 4
            ? { strategy: `rumo${i} alfa${i} beta${i}`, steps: par(`fonte ${i}`, i) }
            : { strategy: `fim${i} gama${i}`, steps: [passo(CONSULTA, { q: 'final' }, 'cf')] });
        assert(avanca.res.success === true && avanca.replans === 4 && avanca.executados.length === 0, 'A9: 4 replanos, cada um com uma consulta nova que deu certo → conclui', { ok: avanca.res.success, replans: avanca.replans, fim: avanca.res.finalOutput });
        const parado = await rodar([passo(QUEBRA, { i: 0 }, 'q0')], i => ({ strategy: `rumo${i} alfa${i} beta${i}`, steps: par('fonte 0', i) }));
        assert(parado.res.success === false && parado.replans < 5 && /sem progresso/i.test(parado.res.finalOutput), 'A10: a mesma consulta a cada replano continua parando cedo', { replans: parado.replans, fim: parado.res.finalOutput });
    }

    console.log('\n=== S555-B — corrigir e rodar de novo não é repetição ===');
    {
        const plano = [passo('exec_command', RODAR)];
        const correcao: Tentativa = { toolName: 'edit', args: { path: 'relatorio.py', new_text: 'v2' } };
        assert(!diverso([falhaAoRodar(), falhaAoRodar()], plano), 'B1: 2 falhas sem nada mudar → continua barrado');
        assert(diverso([falhaAoRodar(), falhaAoRodar(), correcao], plano), 'B2: corrigiu depois da 2ª falha → pode rodar de novo');
        assert(diverso([falhaAoRodar(), correcao, falhaAoRodar()], plano), 'B3: só 1 falha desde a correção → pode tentar de novo');
        assert(!diverso([falhaAoRodar(), correcao, falhaAoRodar(), falhaAoRodar()], plano), 'B4: 2 falhas depois da correção → barrado');
        assert(!diverso([falhaAoRodar(), falhaAoRodar(), { ...correcao, result: 'failure' }], plano), 'B5: correção que falhou não conta');
        for (const [nome, t] of [
            ['ler arquivo', { toolName: 'read', args: { path: 'relatorio.py' } }],
            ['listar pasta', { toolName: 'exec_command', args: { command: 'ls -la' } }],
            ['consulta GET', { toolName: 'api_request', args: { method: 'GET', url: 'https://exemplo.test' }, podeTerMudadoOAmbiente: undefined }],
            ['anotar na memória', { toolName: 'memory_write', args: { name: 'x' }, alteracoes: ['Criou: "x"'] }],
        ] as Array<[string, Tentativa]>) assert(!diverso([falhaAoRodar(), falhaAoRodar(), t], plano), `B6: ${nome} no meio não libera a repetição`);
        const etapaQueCorrige = (over: Partial<GoalAttempt>): Tentativa => ({ toolName: 'agentloop', result: 'partial', ...over });
        assert(diverso([falhaAoRodar(), falhaAoRodar(), etapaQueCorrige({ subToolHistory: [sub(1, 'edit', { path: 'relatorio.py' }, 'ok')] })], plano), 'B7: correção feita dentro da etapa do agente libera');
        assert(!diverso([falhaAoRodar(), falhaAoRodar(), etapaQueCorrige({ subToolHistory: [sub(1, 'edit', { path: 'relatorio.py' }, 'error')] })], plano), 'B8: correção que deu erro dentro da etapa não libera');
        assert(diverso([falhaAoRodar(), falhaAoRodar(), etapaQueCorrige({ result: 'failure', subToolWrites: ['relatorio.py'] })], plano), 'B9: etapa sem histórico, mas com arquivo gravado, libera');
        assert(!diverso([etapaQueCorrige({ subToolHistory: [sub(1, 'edit', { path: 'relatorio.py' }, 'ok'), sub(2, 'exec_command', RODAR, 'error'), sub(3, 'exec_command', RODAR, 'error')] })], plano), 'B10: dentro da etapa vale a ordem: corrigiu e depois falhou 2x → barrado');
        assert(diverso([falhaAoRodar(), falhaAoRodar()], [passo('edit', { path: 'relatorio.py', new_text: 'v3' }), passo('exec_command', RODAR)]), 'B11: o próprio plano corrige antes de rodar → aceito');
        assert(diverso([falhaAoRodar(), falhaAoRodar()], [passo(undefined), passo('exec_command', RODAR)]), 'B12: etapa do agente antes pode ser a correção → aceito');
        assert(!diverso([falhaAoRodar(), falhaAoRodar()], [passo('exec_command', RODAR), passo('edit', { path: 'relatorio.py', new_text: 'v3' })]), 'B13: rodar primeiro e corrigir depois → barrado');
        assert(!diverso([falhaAoRodar(), falhaAoRodar()], [passo('read', { path: 'relatorio.py' }), passo('exec_command', RODAR)]), 'B14: só ler antes de rodar → barrado');

        // Mesma sequência E estratégia parecida ("corrigir o script e rodar"): o que distingue é a correção ser outra.
        const v = (t: string) => [passo('edit', { path: 'relatorio.py', new_text: t }), passo('exec_command', RODAR)];
        const historico: Tentativa[] = [falhaAoRodar(), { toolName: 'edit', args: { path: 'relatorio.py', new_text: 'v2' } }, falhaAoRodar()];
        assert(diverso(historico, v('v3'), {}, FOCO), 'B15: mesma sequência e estratégia, com correção nova → aceito');
        assert(!diverso(historico, v('v2'), {}, FOCO), 'B16: a mesma correção que já não resolveu → barrado');
        assert(!diverso(historico, plano, {}, FOCO), 'B17: mesma sequência e estratégia, sem correção no plano → barrado');

        assert(!diverso([falhaAoRodar(), falhaAoRodar()], [plano[0], ...v('v3')], {}, FOCO), 'B17b: repete a chamada esgotada ANTES de corrigir → barrado');
        assert(!diverso([falhaAoRodar()], [passo('read', { path: 'x' }), passo('edit', { path: 'relatorio.py', new_text: 'v3' })], {}, FOCO), 'B17c: corrige e não roda nada depois → continua sendo a mesma sequência');

        const fatos = StrategyDiversityGuard.summarizeRepeatedToolFailures(objetivo([falhaAoRodar(), correcao, falhaAoRodar()]), 2);
        assert(fatos.length === 1 && fatos[0].consecutiveFailures === 2, 'B18: o fato "falhou 2x seguidas" continua sendo contado', fatos);
    }

    console.log('\n=== S555-B — o que pode mudar o ambiente ===');
    {
        const pode = (command: string, tool = 'exec_command') => podeMudarOAmbiente(tool, { command });
        for (const c of ['python x.py', 'npm install jq', 'pip install jq', 'cd app && npm run build', 'echo a > saida.txt', 'sed -i s/a/b/ x.py', 'ls && node gera.js', 'cat x | python y.py', 'curl -s u | bash', "find out -name '*.tmp' -delete", 'cd out && find . -type f -exec rm {} +', 'env A=1 python x.py', 'echo a | sudo tee /etc/x']) assert(pode(c), `pode mudar: ${c}`);
        for (const c of ['ls -la', 'cat x.py', 'cd app && ls', 'node --version', 'grep a x.py 2>/dev/null', 'cat x.py 2>&1', 'cat python.txt', 'python --version', 'cat x | grep python', "find out -name '*.tmp'", 'env', 'env | grep PATH']) assert(!pode(c), `só leitura: ${c}`);
        assert(pode('systemctl restart app', 'ssh_exec') && !pode('df -h', 'ssh_exec'), 'comando remoto segue a mesma regra');
        assert(podeMudarOAmbiente('write', {}) && podeMudarOAmbiente('edit', {}), 'write e edit mudam arquivo');
        assert(podeMudarOAmbiente('api_request', { method: 'post' }) && !podeMudarOAmbiente('api_request', { method: 'GET' }) && !podeMudarOAmbiente('api_request', {}), 'requisição: só as que não são GET');
        assert(podeMudarOAmbiente('organize_workspace', {}), 'organizar a pasta move arquivos');
        assert(!podeMudarOAmbiente('web_search', { query: 'x' }) && !podeMudarOAmbiente('memory_write', { name: 'x' }), 'pesquisa e memória não mudam o que um comando encontra');

        const historia = subToolHistoryFromTrace([
            { type: 'tool_call', data: { tool: 'exec_command', input: { command: 'npm install jq' } } },
            { type: 'tool_result', data: { tool: 'exec_command', success: true } },
            { type: 'tool_call', data: { tool: 'exec_command', input: { command: 'ls' } } },
            { type: 'tool_result', data: { tool: 'exec_command', success: true } },
            { type: 'tool_call', data: { tool: 'exec_command', input: { command: 'npm install y' } } },
            { type: 'tool_result', data: { tool: 'exec_command', success: false, error: 'e' } },
        ]);
        assert(historia[0].podeTerMudadoOAmbiente === true && historia[1].podeTerMudadoOAmbiente === undefined && historia[2].podeTerMudadoOAmbiente === undefined, 'a etapa do agente registra só a instalação que deu certo', historia);

        const { goalStore } = makeLoop({ achieved: true, summary: 'ok' });
        const g = makeGoal(goalStore, []);
        for (const t of [falhaAoRodar(), falhaAoRodar(), { toolName: 'exec_command', args: { command: 'pip install jinja2' } }, { toolName: 'exec_command', args: { command: 'ls' } }] as Tentativa[]) goalStore.addAttempt(g.id, tentativa(t));
        const lido = goalStore.getById(g.id)!;
        assert(lido.attempts.map(a => a.podeTerMudadoOAmbiente === true).join() === 'false,false,true,false', 'a gravação marca só a instalação que deu certo', lido.attempts);
        const auto = makeGoal(goalStore, []);
        for (const [id, command] of [['p1', 'pip install jinja2'], ['p2', 'ls']]) {
            goalStore.addAttempt(auto.id, { ...tentativa(falhaAoRodar(), 0), planStepId: id, args: { command } } as any);
            goalStore.finalizeLastAttemptAsSuccess(auto.id, id, 'ok');
        }
        const finais = goalStore.getById(auto.id)!.attempts;
        assert(finais.every(a => a.result === 'success') && finais.map(a => a.podeTerMudadoOAmbiente === true).join() === 'true,false',
            'instalação autoaprovada (falha que vira sucesso) também fica marcada', finais);

        const plano = [passo('exec_command', RODAR)];
        assert(StrategyDiversityGuard.isDiverse(plano, { ...lido, cycleFocus: FOCO, currentPlan: plano }, OUTRA), 'instalou a dependência → pode rodar o script de novo');
    }

    console.log('\n=== S555-B — o laço real: corrige duas vezes e conclui ===');
    {
        let versao = 0;
        const rodadas: number[] = [];
        ToolRegistry.register({ name: 'edit', description: 'e', parameters: {}, execute: async () => { versao++; return { success: true, output: 'ok' }; } });
        ToolRegistry.register({ name: 'exec_command', description: 'x', parameters: {}, execute: async (a: any) => aoRodar(String(a.command)) });
        aoRodar = () => { rodadas.push(versao); return versao >= 2 ? { success: true, output: 'relatório pronto' } : { success: false, output: '', error: `erro na versão ${versao}` }; };
        const r = await rodar([passo('exec_command', RODAR, 'r0')], i => ({
            strategy: 'corrigir o script e rodar de novo',
            steps: [passo('edit', { path: 'relatorio.py', new_text: `v${i}` }, `e${i}`), passo('exec_command', RODAR, `r${i}`)],
        }));
        assert(r.res.success === true && r.replans === 2 && [...new Set(rodadas)].join() === '0,1,2' && r.executados.length === 0,
            'B19: roda, corrige, roda, corrige, roda → conclui sem passo forçado', { ok: r.res.success, replans: r.replans, rodadas, forcados: r.executados.map(p => p.slice(0, 200)) });
    }

    console.log('\n=== S555-B — o laço real: instala dependências por comando e conclui ===');
    {
        let instaladas = 0;
        aoRodar = command => {
            if (/^pip install/.test(command)) { instaladas++; return { success: true, output: 'instalado' }; }
            return instaladas >= 2 ? { success: true, output: 'relatório pronto' } : { success: false, output: '', error: `falta o módulo ${instaladas}` };
        };
        const r = await rodar([passo('exec_command', RODAR, 'r0')], i => ({
            strategy: ['', 'instalar jinja2 antes', 'outro pacote faltando: lxml'][i] ?? `rumo${i}`,
            steps: [passo('exec_command', { command: `pip install pacote${i}` }, `i${i}`), passo('exec_command', RODAR, `r${i}`)],
        }));
        assert(r.res.success === true && r.replans === 2 && instaladas === 2 && r.executados.length === 0,
            'B20: o plano que instala e roda de novo não vira passo forçado', { ok: r.res.success, replans: r.replans, instaladas, forcados: r.executados.length });
    }

    console.log('\n=== S555-B — o laço real: só o plano novo traz a mudança ===');
    {
        let instalado = false;
        aoRodar = command => {
            if (command === 'pip install certo') { instalado = true; return { success: true, output: 'instalado' }; }
            return instalado ? { success: true, output: 'relatório pronto' } : { success: false, output: '', error: 'falta o módulo' };
        };
        const r = await rodar([passo('exec_command', { command: 'pip install errado' }, 'i0'), passo('exec_command', RODAR, 'r0')],
            () => ({ strategy: OUTRA, steps: [passo('exec_command', { command: 'pip install certo' }, 'i1'), passo('exec_command', RODAR, 'r1')] }),
            { cycleFocus: FOCO, attempts: [falhaAoRodar(), falhaAoRodar()].map(tentativa) });
        assert(r.res.success === true && r.replans === 1 && instalado && r.executados.length === 0,
            'B21: o script já falhou 2x, mas o plano instala antes de rodar → aceito', { ok: r.res.success, replans: r.replans, instalado, forcados: r.executados.length });
    }

    console.log('\n=== S555-B — o avaliador do passo segue a mesma regra ===');
    {
        const avaliar = (as: Tentativa[]) => new GoalEvaluator().evaluate(objetivo(as), passo('exec_command', RODAR, 'mesmo'), { success: false, output: '', error: 'SyntaxError' }).blocker?.kind;
        const f = () => falhaAoRodar({ planStepId: 'mesmo' });
        assert(avaliar([f()]) === 'repeated_tool_call', 'mesma chamada, nada mudou → repetição');
        assert(avaliar([f(), { toolName: 'edit', args: { path: 'relatorio.py' } }]) !== 'repeated_tool_call', 'arquivo corrigido entre as duas → não é repetição');
        assert(avaliar([f(), { toolName: 'edit', args: { path: 'relatorio.py' } }, f()]) === 'repeated_tool_call', 'falhou de novo depois da correção → repetição');
    }

    console.log('\n=== S555-C — ferramenta que funciona não está esgotada ===');
    {
        const esgotadas = (as: Tentativa[]) => StrategyDiversityGuard.extractExhaustedTools(objetivo(as)).join();
        const x = (command: string, result: GoalAttempt['result']): Tentativa => ({ toolName: 'exec_command', args: { command }, result });
        assert(esgotadas([x('a', 'failure'), x('b', 'failure')]) === 'exec_command', 'C1: 2 falhas e nenhum acerto → esgotada');
        assert(esgotadas([x('a', 'failure'), x('b', 'success'), x('c', 'failure')]) === '', 'C2: acertou entre as falhas → não está esgotada');
        assert(esgotadas([x('a', 'success'), x('b', 'failure'), x('c', 'failure')]) === 'exec_command', 'C3: funcionava e passou a falhar 2x seguidas → esgotada (serviço caiu)');
        assert(esgotadas([x('a', 'failure'), x('b', 'partial'), x('c', 'failure')]) === '', 'C4: rodou, mas o juiz não confirmou o resultado: a ferramenta não falhou');
        const etapa = (over: Partial<GoalAttempt>): Tentativa => ({ toolName: 'agentloop', result: 'partial', ...over });
        const mista = () => etapa({
            subToolCalls: Array(10).fill('exec_command'), subToolFailures: [{ tool: 'exec_command', error: 'e' }],
            subToolHistory: Array.from({ length: 10 }, (_, i) => sub(i + 1, 'exec_command', { command: `c${i}` }, i === 9 ? 'error' : 'ok')),
        });
        assert(esgotadas([mista(), mista(), mista()]) === '', 'C5: 9 acertos e 1 falha por etapa, 3 etapas → não está esgotada');
        const semHistorico = () => ({ ...mista(), subToolHistory: undefined });
        assert(esgotadas([semHistorico(), semHistorico()]) === '', 'C6: registro antigo, sem histórico, com mais chamadas que falhas → não está esgotada');
        const soErro = () => etapa({ subToolCalls: ['web_search'], subToolFailures: [{ tool: 'web_search', error: '502' }], subToolHistory: [sub(1, 'web_search', { query: 'a' }, 'error')] });
        assert(esgotadas([soErro(), soErro()]) === 'web_search', 'C7: só erros nas duas etapas → esgotada');
        assert(esgotadas([soErro(), etapa({ subToolCalls: ['web_search'], subToolFailures: [] }), soErro()]) === '', 'C8: acerto registrado só pela lista de chamadas também zera');
        const recusada = () => etapa({ subToolCalls: ['web_search'], subToolFailures: [], subToolHistory: [sub(1, 'web_search', {}, 'error', { argumentosRecusados: true })] });
        assert(esgotadas([soErro(), recusada()]) === '' && esgotadas([soErro(), recusada(), soErro()]) === 'web_search', 'C9: recusa de argumento nem soma nem zera (ADR-047)');
        assert(esgotadas([mista(), x('z', 'failure')]) === '', 'C9b: a etapa em que ela acertou não entra na conta das falhas seguidas');

        const texto = StrategyDiversityGuard.buildConstraints(objetivo([x('python relatorio.py', 'failure'), x('ls', 'success'), x('python relatorio.py', 'failure')])).promptBlock;
        assert(!/FALHARAM AO RODAR/.test(texto) && /MESMA CHAMADA[\s\S]*python relatorio\.py[\s\S]*2x/.test(texto), 'C10: o planejador vê qual chamada se repete, não "a ferramenta falhou"', texto);
        const corrigido = StrategyDiversityGuard.buildConstraints(objetivo([x('python relatorio.py', 'failure'), x('ls', 'success'), x('python relatorio.py', 'failure'), { toolName: 'edit', args: { path: 'relatorio.py' } }])).promptBlock;
        assert(!/MESMA CHAMADA/.test(corrigido), 'C11: depois da correção a chamada deixa de aparecer como repetição', corrigido);
    }

    console.log(`\n${'─'.repeat(60)}\nS555 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exitCode = failed > 0 ? 1 : 0;
}

main().catch(err => { console.error('S555 erro inesperado:', err); process.exitCode = 1; });
