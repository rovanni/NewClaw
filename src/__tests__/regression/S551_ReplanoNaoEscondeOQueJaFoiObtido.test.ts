/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S551 (23/12/2026)
 * Depois de um replano, a etapa do agente e o juiz da resposta continuam vendo o que as estratégias anteriores já obtiveram.
 *
 * ORIGEM: conversa real com um modelo local (MuseGlimmer), em instância isolada. O plano consultou o tempo de duas cidades e um
 * comando; faltou escrever a resposta, e o replano criou a etapa "responda com os dados já coletados". Os ids de passo se repetem
 * a cada replano, e por isso `secaoDoPlanoParaEtapa` e a evidência do juiz só olhavam a geração atual: a etapa não recebeu dado
 * nenhum. Primeira resposta: "Curitiba: valor não registrado". Segunda: a umidade de Curitiba (48%) no lugar da de Londrina
 * (64%), copiada do texto do plano — e o juiz aprovou, porque também não tinha o resultado para comparar.
 *
 * REGRESSÃO SE: um resultado de estratégia anterior deixar de chegar à etapa ou ao juiz; o rascunho de resposta recusado virar
 * evidência; a mesma consulta aparecer duas vezes; a ação aprovada na própria etapa ficar fora da evidência do juiz.
 *
 * Execução: npx ts-node src/__tests__/regression/S551_ReplanoNaoEscondeOQueJaFoiObtido.test.ts
 */
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalStore } from '../../loop/GoalStore';
import { ToolRegistry } from '../../core/ToolRegistry';
import { ObserverValidator, type EvidenceItem } from '../../loop/ObserverValidator';
import { vereditoGrounding, trechoDaFonte, orcamentoDeTeste } from './_fixtures/veredito';
import { fakeProviderFactory, makeGoal, channelContext } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const CURITIBA = 'Curitiba agora: Nublado | 32.2°C | Umidade: 48%';
const LONDRINA = 'Londrina agora: Nublado | 30.8°C | Umidade: 64%';
const RASCUNHO = 'Curitiba: valor não registrado no histórico.';
const RESPOSTA = 'Curitiba: 32,2 °C, umidade 48%. Londrina: 30,8 °C, umidade 64%. São 425 processos.';
const COMANDO = { command: 'contar-processos' };

const tentativa = (id: string, geracao: number, passo: string, toolName: string, args: Record<string, unknown>, output: string, extra: Record<string, unknown> = {}) =>
    ({ id, planStepId: passo, toolName, args, result: 'success', output, durationMs: 1, executedAt: Date.now(), planGeneration: geracao, ...extra });
/** O registro do objetivo depois do 1º plano (três ferramentas) e de um 2º plano cuja resposta foi recusada. */
const registro = (): any[] => [
    tentativa('a1', 0, 'step_1', 'weather', { city: 'Curitiba' }, CURITIBA),
    tentativa('a2', 0, 'step_2', 'exec_command', COMANDO, '425'),
    tentativa('a3', 0, 'step_3', 'weather', { city: 'Londrina' }, LONDRINA),
    tentativa('a4', 1, 'step_1', 'agentloop', {}, RASCUNHO, { respostaAoUsuario: true }),
];
const etapaFinal = (): any => ({ id: 'step_1', description: 'Entregar ao usuário a resposta com os dados já coletados', status: 'pending', fallbackSteps: [] });
const vazio = (): any => ({ saidasCompletas: new Map() });
const vezes = (t: string, x: string) => t.split(x).length - 1;

function montar(agente: any) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    const goalStore = new GoalStore(db);
    const loop = new GoalExecutionLoop(
        agente, goalStore,
        { getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {}, replan: async () => ({ steps: [], strategy: 'n/a' }) } as any,
        { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [], findToolFailures: () => '' } as any,
        ToolRegistry, fakeProviderFactory({ achieved: true, summary: 'Respondido.' }, { formatoDoMotor: true }),
        { getDatabase: () => db, semanticSearch: async () => [] } as any,
        { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as any,
    );
    return { loop, goalStore };
}
function agenteQueAnota() {
    const vistos: Array<{ prompt: string; evidencia: Array<{ tool: string; output: string }> }> = [];
    return { vistos, agente: { process: async (_c: string, prompt: string, _u: string, canal: any) => {
        vistos.push({ prompt, evidencia: canal?.priorStepEvidence ?? [] });
        return RESPOSTA;
    } } as any };
}

const MARCA = GoalExecutionLoop.MARCA_DE_ESTRATEGIA_ANTERIOR;

async function main(): Promise<void> {
    console.log('\n=== S551-1 — a etapa criada pelo replano recebe os resultados do plano anterior ===');
    {
        const { vistos, agente } = agenteQueAnota();
        const { loop, goalStore } = montar(agente);
        const goal = makeGoal(goalStore, [etapaFinal()], { planGeneration: 2, attempts: registro() } as any);
        await (loop as any).runLoop(goal, channelContext, undefined, 0, 2);
        const { prompt, evidencia } = vistos[0] ?? { prompt: '', evidencia: [] };
        for (const [nome, saida] of [['Curitiba', CURITIBA], ['Londrina', LONDRINA]] as const) {
            assert(prompt.includes(saida) && prompt.includes(JSON.stringify({ city: nome })), `a etapa lê o resultado de ${nome}, com os argumentos da consulta`, prompt.slice(-1500));
            assert(evidencia.some(e => e.tool === 'weather' && e.output === `${MARCA}\n${saida}`), `o juiz da resposta recebe o resultado de ${nome} como evidência`, evidencia);
        }
        assert(evidencia.some(e => e.tool === 'exec_command' && e.output === `${MARCA}\n425`), 'e o do comando');
        assert(prompt.includes(RASCUNHO) && /rascunho de resposta que não concluiu o objetivo/.test(prompt), 'o rascunho recusado chega à etapa marcado como rascunho', prompt.slice(-900));
        assert(!evidencia.some(e => e.output.includes(RASCUNHO)), 'o rascunho recusado nunca é evidência para o juiz', evidencia);
        const gravada = goalStore.getById(goal.id)!.attempts.filter(a => a.output === RESPOSTA);
        assert(gravada.length > 0 && gravada.every(a => a.respostaAoUsuario === true), 'a tentativa da etapa que escreve a resposta fica marcada no registro', gravada);
    }

    console.log('\n=== S551-2 — sem repetição: a chamada refeita vale pela última execução ===');
    {
        const goal: any = { planGeneration: 2, currentPlan: [{ id: 'step_1', toolName: 'weather', toolArgs: { city: 'Londrina' }, description: 'Consultar de novo', status: 'completed' }, { ...etapaFinal(), id: 'step_2' }], attempts: [
            ...registro(),
            tentativa('a5', 1, 'step_2', 'weather', { city: 'Curitiba' }, 'Curitiba agora: 33°C'),
            tentativa('a6', 2, 'step_1', 'weather', { city: 'Londrina' }, 'Londrina agora: 31°C'),
        ] };
        const secao = GoalExecutionLoop.secaoDoPlanoParaEtapa(goal, goal.currentPlan[1], vazio(), 60000);
        assert(secao.includes('Curitiba agora: 33°C') && !secao.includes(CURITIBA), 'consulta repetida em estratégias anteriores: só a última', secao);
        assert(vezes(secao, 'Londrina agora') === 1 && secao.includes('Londrina agora: 31°C'), 'consulta refeita na estratégia atual: a anterior sai', secao);
        const ids = GoalExecutionLoop.resultadosDeEstrategiasAnteriores(goal).map(a => a.id).join();
        assert(ids === 'a2,a4,a5', 'ficam o comando, o rascunho e a última consulta de Curitiba, na ordem', ids);
    }

    console.log('\n=== S551-3 — o que não é resultado fica de fora; o que é, cabe no orçamento ===');
    {
        const goal: any = { planGeneration: 1, currentPlan: [etapaFinal()], attempts: [
            { ...tentativa('b1', 0, 'step_1', 'read', { path: 'x' }, 'conteudo'), result: 'failure', error: 'não existe' },
            tentativa('b2', 0, 'step_2', 'write', { path: 'nota.txt', content: 'SEGREDO-GRANDE '.repeat(3000) }, 'Criado: nota.txt'),
            tentativa('b3', 0, 'step_3', 'read', { path: 'y' }, 'z'.repeat(40000)),
            { ...tentativa('b4', 0, 'step_4', 'weather', { city: 'Lapa' }, 'Lapa agora: 20°C'), result: 'partial', vereditoDoPasso: { motivo: 'cidade homônima', confianca: 0.9 } },
        ] };
        const secao = GoalExecutionLoop.secaoDoPlanoParaEtapa(goal, goal.currentPlan[0], vazio(), 8000);
        assert(!secao.includes('conteudo'), 'tentativa que falhou não entra como resultado');
        assert(secao.includes('conteúdo gravado: 45000 caracteres') && !secao.includes('SEGREDO-GRANDE'), 'o conteúdo de um write entra só como tamanho');
        assert(secao.length <= 8000 && /cortado para caber: mostrando \d+ de 40000/.test(secao), 'cabe no orçamento, com o corte declarado', secao.length);
        assert(secao.includes('resultado não confirmado: cidade homônima'), 'resultado que o juiz do passo rebaixou chega com o motivo', secao.slice(-600));
        assert(GoalExecutionLoop.secaoDoPlanoParaEtapa({ planGeneration: 0, currentPlan: [etapaFinal()], attempts: [] } as any, etapaFinal(), vazio(), 8000) === '', 'sem histórico, nada é acrescentado');
    }

    console.log('\n=== S551-4 — a ação aprovada na própria etapa é evidência para o juiz da resposta dela ===');
    {
        const { vistos, agente } = agenteQueAnota();
        const { loop, goalStore } = montar(agente);
        const goal = makeGoal(goalStore, [etapaFinal()], { status: 'blocked', attempts: [
            { ...tentativa('c1', 0, 'step_1', 'agentloop', {}, 'pedido de autorização'), result: 'failure' },
        ] } as any);
        await loop.resumeGoal(goal, channelContext, '425', undefined, undefined, undefined, undefined, { tool: 'exec_command', args: COMANDO });
        const evidencia = vistos[0]?.evidencia ?? [];
        assert(evidencia.length === 1 && evidencia[0].tool === 'exec_command' && evidencia[0].output === '425', 'o juiz recebe a saída do comando aprovado, e só ela', evidencia);
    }
    {
        const { vistos, agente } = agenteQueAnota();
        const { loop, goalStore } = montar(agente);
        const goal = makeGoal(goalStore, [{ ...etapaFinal(), description: 'Contar os processos' }, { ...etapaFinal(), id: 'step_2' }], { status: 'blocked', attempts: [
            { ...tentativa('d1', 0, 'step_1', 'agentloop', {}, 'pedido de autorização'), result: 'failure' },
        ] } as any);
        await loop.resumeGoal(goal, channelContext, '425', undefined, undefined, undefined, undefined, { tool: 'exec_command', args: COMANDO });
        const doComando = (vistos[1]?.evidencia ?? []).filter(e => e.tool === 'exec_command').map(e => e.output);
        assert(vistos.length === 2 && doComando.join() === '425', 'na etapa seguinte, a evidência do comando é a saída dele, não a resposta da etapa que o pediu', vistos[1]?.evidencia);
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log('\n=== S551-5 — valor antigo e valor novo do mesmo dado: a etapa e o juiz sabem qual vale ===');
    {
        const { vistos, agente } = agenteQueAnota();
        const { loop, goalStore } = montar(agente);
        const plano = [{ ...etapaFinal(), description: 'Consultar o preço', status: 'completed' }, { ...etapaFinal(), id: 'step_2' }];
        const goal = makeGoal(goalStore, plano as any, { planGeneration: 1, attempts: [
            tentativa('v1', 0, 'step_1', 'agentloop', {}, 'Preço do item: 3,10'),
            tentativa('v2', 1, 'step_1', 'agentloop', {}, 'Preço do item: 2,69'),
        ] } as any);
        await (loop as any).runLoop(goal, channelContext, undefined, 0, 1);
        const { prompt, evidencia } = vistos[0] ?? { prompt: '', evidencia: [] };
        assert(evidencia.some(e => e.output === 'Preço do item: 2,69'), 'o valor do plano atual é evidência sem marca', evidencia);
        assert(evidencia.some(e => e.output === `${MARCA}\nPreço do item: 3,10`) && /vale o outro/.test(MARCA), 'o do plano anterior vai marcado: o atual prevalece', evidencia);
        assert(/ANTES DE O PLANO MUDAR[^\]]*vale o do plano atual/.test(prompt), 'a etapa lê a mesma regra', prompt.slice(-900));
    }

    console.log('\n=== S551-6 — comando que deu certo sem imprimir nada também foi executado ===');
    {
        const calado = (g: number) => tentativa('k', g, 'step_1', 'exec_command', { command: 'cat a >> b' }, '');
        const deAntes: any = { planGeneration: 1, currentPlan: [{ ...etapaFinal(), id: 'step_9' }], attempts: [calado(0)] };
        const atual: any = { planGeneration: 0, currentPlan: [{ ...etapaFinal(), status: 'completed' }, { ...etapaFinal(), id: 'step_9' }], attempts: [calado(0)] };
        for (const [nome, g] of [['de antes do replano', deAntes], ['do plano atual', atual]] as const) {
            const secao = GoalExecutionLoop.secaoDoPlanoParaEtapa(g, g.currentPlan.at(-1), vazio(), 8000);
            assert(secao.includes('cat a >> b') && secao.includes('(sem output)'), `${nome}: aparece na lista do que já foi feito`, secao);
        }
    }

    console.log('\n=== S551-7 — os argumentos contam no orçamento da etapa ===');
    {
        const script = { command: 'x'.repeat(40_000) };
        const naEtapa: any = { planGeneration: 0, currentPlan: [etapaFinal()], attempts: [tentativa('p', 0, 'step_1', 'exec_command', script, 'feito', { acaoAprovada: true })] };
        const antes: any = { planGeneration: 0, currentPlan: [{ ...etapaFinal(), status: 'completed' }, { ...etapaFinal(), id: 'step_2' }], attempts: [tentativa('p', 0, 'step_1', 'exec_command', script, 'feito')] };
        for (const [nome, g] of [['ação aprovada na etapa', naEtapa], ['passo anterior', antes]] as const) {
            const secao = GoalExecutionLoop.secaoDoPlanoParaEtapa(g, g.currentPlan.at(-1), vazio(), 8000);
            assert(secao.length <= 8000 && /argumentos cortados: mostrando \d+ de 4\d{4} caracteres/.test(secao) && secao.includes('feito'), `${nome}: cabe, com o corte declarado e o resultado junto`, secao.length);
        }
    }

    console.log('\n=== S551-8 — o histórico de antes do replano não tira a conferência da resposta ===');
    {
        const julgar = async (evidencias: EvidenceItem[]) => {
            const prompts: string[] = [];
            const v = new ObserverValidator({ getBudgetAuxiliar: orcamentoDeTeste, chatWithFallback: async (m: Array<{ content: string }>) => {
                prompts.push(m[0].content);
                return { status: 'success', content: vereditoGrounding([{ afirmacao: 'x', confere: 'sim', evidencia: 'E1', trecho: trechoDaFonte(m) }]), attempts: [] };
            } } as any, 'm');
            return { estado: (await v.validateGrounding('Resposta.', evidencias)).state, prompt: prompts[0] ?? '' };
        };
        const velha = (id: string, letra: string, n: number): EvidenceItem => ({ id, tool: 'read', output: letra.repeat(n), deEstrategiaAnterior: true });
        const atual: EvidenceItem = { id: 'E1', tool: 'weather', output: LONDRINA };
        const r = await julgar([atual, velha('E2', 'Q', 35_000), velha('E3', 'W', 70_000), velha('E4', 'Z', 35_000)]);
        assert(r.estado === 'VALIDATED' && r.prompt.length <= 60_000 && r.prompt.includes(LONDRINA), 'com histórico demais, a resposta continua sendo conferida', { e: r.estado, n: r.prompt.length });
        assert(r.prompt.includes('Z'.repeat(35_000)) && !/WWWW|QQQQ/.test(r.prompt), 'entra o mais novo que cabe, inteiro; o que não cabe sai inteiro', r.prompt.length);
        assert(/NÃO COUBERAM nesta conferência 2 resultado\(s\)/.test(r.prompt) && /E2 read/.test(r.prompt) && /E3 read/.test(r.prompt), 'e o juiz sabe o que ficou de fora', r.prompt.slice(-300));
        const cabe = await julgar([atual, velha('E2', 'Q', 100)]);
        assert(cabe.prompt.includes('Q'.repeat(100)) && !/NÃO COUBERAM/.test(cabe.prompt), 'cabendo tudo, vai tudo, sem aviso');
        const semVez = await julgar([{ ...atual, output: 'k'.repeat(70_000) }, velha('E2', 'Q', 100)]);
        assert(semVez.estado === 'UNVALIDATED' && semVez.prompt === '', 'evidência do plano atual nunca é cortada: não coube, não é julgada', semVez.estado);
        const { vistos, agente } = agenteQueAnota();
        const { loop, goalStore } = montar(agente);
        const goal = makeGoal(goalStore, [etapaFinal()], { planGeneration: 2, attempts: registro() } as any);
        await (loop as any).runLoop(goal, channelContext, undefined, 0, 2);
        const ev = (vistos[0]?.evidencia ?? []) as EvidenceItem[];
        assert(ev.length === 3 && ev.every(e => e.deEstrategiaAnterior === true), 'o objetivo diz ao juiz quais resultados são de antes do replano', ev);
    }

    console.log('\n=== S551-9 — plano só de consultas: a mensagem final traz todas, não só a última (Qwen4, 23/12/2026) ===');
    {
        const juntas = 'Curitiba 32 °C, 425 processos, Londrina 30 °C.';
        const { loop } = montar({ process: async () => '' } as any);
        const escolher = (attempts: any[], resumo?: string) => (loop as any).pickBestAvailableContent({ planGeneration: 0, currentPlan: [], attempts }, resumo);
        const [c, e, l] = registro();
        const generico = 'Todos os critérios do checklist foram satisfeitos.';
        assert(escolher([c, e, l], juntas) === juntas, 'consulta + comando + consulta: sai a resposta que junta tudo', escolher([c, e, l], juntas));
        assert(escolher([c, l], juntas) === `${CURITIBA}\n\n${LONDRINA}`, 'só textos prontos: saem os dois, na ordem', escolher([c, l], juntas));
        assert(escolher([c, e, l], generico) === `${CURITIBA}\n\n${LONDRINA}`, 'sem resposta escrita: os textos prontos, todos', escolher([c, e, l], generico));
        assert(escolher([c, { ...l, result: 'partial' }], juntas) === juntas, 'uma consulta não confirmada: não sai só a outra, calada', escolher([c, { ...l, result: 'partial' }], juntas));
        assert(escolher([e], generico) === undefined, 'saída crua de comando nunca vira resposta', escolher([e], generico));
        const memoria = tentativa('m', 0, 'step_4', 'memory_write', {}, 'Nó atualizado.');
        const agendado = tentativa('g', 0, 'step_5', 'schedule', {}, 'Agendado.', { alteracoes: ['agendamento criado'] });
        assert(escolher([l, memoria, agendado], juntas) === LONDRINA, 'gravação depois da consulta não muda a resposta (S247)', escolher([l, memoria, agendado], juntas));
        const refeita = { ...l, id: 'a9', output: 'Londrina agora: 31°C' };
        assert(escolher([l, refeita], juntas) === 'Londrina agora: 31°C', 'passo refeito: vale a última execução', escolher([l, refeita], juntas));
        const doAgente = tentativa('r', 0, 'step_4', 'agentloop', {}, RESPOSTA);
        assert(escolher([c, e, l, doAgente], juntas) === RESPOSTA, 'com etapa de resposta, continua valendo a dela');
    }

    console.log(`S551 RESULTADO: ${passed} passou | ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(e => { console.error('ERRO NÃO TRATADO:', e); process.exit(1); });
