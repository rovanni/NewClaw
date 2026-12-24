/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S543 (19/12/2026)
 * Modo SAFE: a aprovação de uma ação pedida DENTRO de uma etapa do agente não pode virar novos pedidos da mesma aprovação
 * (ADR-005 §8).
 *
 * ORIGEM: validação real do PR #117 (instância isolada, modo SAFE, pergunta da Selic). Plano: step_1 web_search,
 * step_2 write do script, step_3 (agente) "Executar via exec_command o script", step_4 (agente) "Com o resultado do step_3
 * e a taxa obtida no step_1, apresentar a resposta final". A pessoa aprovou o script no step_3 e recebeu o mesmo pedido
 * mais duas vezes. Três causas, todas no código:
 *   1. A etapa seguinte recebia o resultado do step_3 (276 caracteres, inteiro) marcado "o resultado completo não está
 *      mais disponível": a nota saía sempre que a execução não tinha a saída inteira — o caso de toda retomada.
 *   2. "apresentar" casava o padrão de ação observável, e a regra mandava "chame obrigatoriamente uma ferramenta" mesmo
 *      com o dado nos resultados anteriores. As duas etapas que a receberam rodaram o script de novo.
 *   3. Aprovado o segundo pedido, a retomada marcou a etapa final "concluída" com a saída crua do script, sem a resposta
 *      que era a tarefa dela; o juiz recusou e o replano pediu a aprovação uma terceira vez.
 *
 * REGRESSÃO SE: a nota de corte voltar a sair para saída que coube no registro; a regra voltar a exigir ferramenta quando
 * o dado já existe; a retomada voltar a concluir a etapa do agente com a saída da ação aprovada; a ação aprovada deixar de
 * chegar à etapa (ferramenta, argumentos e saída); o WorkflowEngine ou os dois caminhos de aprovação deixarem de repassá-la.
 *
 * Execução: npx ts-node src/__tests__/regression/S543_AprovacaoNaEtapaDoAgenteNaoRepede.test.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalStore } from '../../loop/GoalStore';
import { WorkflowEngine } from '../../loop/WorkflowEngine';
import { ToolRegistry } from '../../core/ToolRegistry';
import { fakeProviderFactory, makeGoal, channelContext } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const raiz = path.resolve(__dirname, '..', '..', '..');
const ler = (...p: string[]) => fs.readFileSync(path.join(raiz, ...p), 'utf-8');

/** A saída real do script na rodada (números da projeção; nada pessoal). */
const SAIDA_DO_SCRIPT = [
    'Taxa Selic anual considerada: 13.75% a.a.',
    'Taxa mensal equivalente: 1.0794% a.m.',
    'Aporte mensal: R$ 951.63',
    'Total de aportes: 480 (40 anos)',
    'Total investido (sem juros): R$ 456782.40',
    'Patrimonio final apos 40 anos: R$ 15164493.32',
    'Rendimento (juros acumulados): R$ 14707710.92',
].join('\r\n');
const COMANDO = { command: 'py -3 selic_calc.py 13.75' };
const PEDIDO_DE_AUTORIZACAO = '🖥️ **Executar comando no servidor**\n\n• `py -3 selic_calc.py 13.75`\n\n_Confirme para autorizar. Se cancelar, esta ação não é feita._';
const MARCA_NOTA_FALSA = 'o resultado completo não está mais disponível';
const MARCA_DA_ACAO = '[AÇÃO DESTA ETAPA JÁ APROVADA PELO USUÁRIO E EXECUTADA';
const RESPOSTA_DO_AGENTE = 'Investindo R$ 951,63 por mês durante 40 anos com a Selic de 13,75% a.a., você terá cerca de R$ 15.164.493,32.';

function montarLoop(agentLoop: any) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    const goalStore = new GoalStore(db);
    const loop = new GoalExecutionLoop(
        agentLoop, goalStore,
        { getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {}, replan: async () => ({ steps: [], strategy: 'n/a' }) } as any,
        { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [], findToolFailures: () => '' } as any,
        ToolRegistry, fakeProviderFactory({ achieved: true, summary: 'Pergunta respondida com o patrimônio projetado.' }, { formatoDoMotor: true }),
        { getDatabase: () => db, semanticSearch: async () => [] } as any,
        { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as any,
    );
    return { loop, goalStore };
}

/** O plano da rodada, no instante em que o step_3 parou na aprovação. */
function planoDaRodada(): any[] {
    return [
        { id: 'step_1', toolName: 'web_search', toolArgs: { query: 'taxa Selic hoje' }, description: 'Pesquisar na web a taxa Selic vigente hoje', status: 'completed', fallbackSteps: [] },
        { id: 'step_2', toolName: 'write', toolArgs: { path: 'selic_calc.py', content: 'print(1)' }, description: 'Criar o script selic_calc.py', status: 'completed', fallbackSteps: [] },
        { id: 'step_3', description: 'Executar via exec_command o script criado no step_2, passando a taxa obtida no step_1', status: 'pending', fallbackSteps: [] },
        { id: 'step_4', description: 'Com o resultado do step_3 e a taxa obtida no step_1, apresentar a resposta final ao usuário', status: 'pending', fallbackSteps: [] },
    ];
}
function tentativasAteOBloqueio(): any[] {
    const agora = Date.now();
    return [
        { id: 'a1', planStepId: 'step_1', toolName: 'web_search', args: { query: 'taxa Selic hoje' }, result: 'success', output: 'Selic mantida em 13,75% ao ano.', durationMs: 1, executedAt: agora, planGeneration: 0 },
        { id: 'a2', planStepId: 'step_2', toolName: 'write', args: { path: 'selic_calc.py' }, result: 'success', output: 'Criado: selic_calc.py', durationMs: 1, executedAt: agora, planGeneration: 0 },
        { id: 'a3', planStepId: 'step_3', toolName: 'agentloop', args: {}, result: 'failure', output: PEDIDO_DE_AUTORIZACAO, durationMs: 1, executedAt: agora, planGeneration: 0 },
    ];
}

async function main(): Promise<void> {
    console.log('\n=== S543 — aprovação dentro da etapa do agente não vira novo pedido ===\n');

    console.log('--- S543.1 — resultado que coube no registro não chega como "não está mais disponível" ---');
    {
        const goal: any = { planGeneration: 0, currentPlan: planoDaRodada(), attempts: [
            ...tentativasAteOBloqueio(),
            // O que a retomada antiga gravava para o step_3: a saída crua, como tentativa da etapa do agente.
            { id: 'a4', planStepId: 'step_3', toolName: 'agentloop', args: {}, result: 'success', output: SAIDA_DO_SCRIPT, durationMs: 0, executedAt: Date.now(), planGeneration: 0 },
        ] };
        goal.currentPlan[2].status = 'completed';
        // A retomada cria um estado novo: nenhuma saída inteira na memória.
        const secao = GoalExecutionLoop.secaoDoPlanoParaEtapa(goal, goal.currentPlan[3], { saidasCompletas: new Map() } as any, 60000);
        const doStep3 = secao.slice(secao.indexOf('--- step_3'), secao.indexOf('[FIM DOS RESULTADOS ANTERIORES]'));
        assert(doStep3.includes('Patrimonio final apos 40 anos: R$ 15164493.32'), 'o resultado do step_3 chega à etapa seguinte', doStep3);
        assert(!doStep3.includes(MARCA_NOTA_FALSA) && !doStep3.includes('ficaram guardados'),
            `saída de ${SAIDA_DO_SCRIPT.length} caracteres, inteira no registro: sem nota de corte`, doStep3);

        // Controle: o trecho guardado no limite do registro (web_search guarda 300) segue com o corte declarado.
        const cheio: any = { planGeneration: 0, currentPlan: planoDaRodada(), attempts: [
            { id: 'b1', planStepId: 'step_1', toolName: 'web_search', args: {}, result: 'success', output: 'x'.repeat(300), durationMs: 1, executedAt: Date.now(), planGeneration: 0 },
        ] };
        const secaoCheia = GoalExecutionLoop.secaoDoPlanoParaEtapa(cheio, cheio.currentPlan[3], { saidasCompletas: new Map() } as any, 60000);
        assert(secaoCheia.includes('só os primeiros 300 caracteres ficaram guardados'), 'trecho no limite do registro: o corte continua declarado', secaoCheia.slice(0, 300));
    }

    console.log('\n--- S543.2 — "apresentar" com o dado já obtido: a regra não manda executar de novo ---');
    {
        const prompts: string[] = [];
        const agente = { process: async (_c: string, prompt: string) => { prompts.push(prompt); return RESPOSTA_DO_AGENTE; } } as any;
        const { loop, goalStore } = montarLoop(agente);
        const plano = planoDaRodada();
        plano[2].status = 'completed';
        const goal = makeGoal(goalStore, plano as any, { attempts: [
            ...tentativasAteOBloqueio(),
            { id: 'a4', planStepId: 'step_3', toolName: 'exec_command', args: COMANDO, result: 'success', output: SAIDA_DO_SCRIPT, durationMs: 0, executedAt: Date.now(), planGeneration: 0 },
        ] } as any);
        await (loop as any).runLoop(goal, channelContext, undefined, 0, 0);
        const daEtapa = prompts.find(p => p.includes('apresentar a resposta final')) ?? '';
        assert(daEtapa.includes('[REGRA DE EXECUÇÃO]'), 'a etapa que pede "apresentar" continua recebendo a regra de dado real', daEtapa.slice(0, 200));
        assert(!/Chame obrigatoriamente uma ferramenta/.test(daEtapa), 'a regra não obriga a chamar ferramenta', daEtapa.slice(0, 600));
        assert(/já estão nos resultados dos passos anteriores[\s\S]*use-os — não execute de novo/.test(daEtapa),
            'a regra manda usar o resultado já obtido e não executar de novo o que já rodou', daEtapa.slice(0, 600));
        assert(/e nada feito depois os mudou/.test(daEtapa) && /se um passo posterior pode tê-los mudado, chame a ferramenta/.test(daEtapa),
            'resultado que um passo posterior pode ter mudado não vale como dado pronto (review: read → edit → mostrar)', daEtapa.slice(0, 700));
        assert(daEtapa.includes('Patrimonio final apos 40 anos'), 'o resultado do script está no mesmo prompt');
    }

    console.log('\n--- S543.3 — aprovação numa etapa do agente: a etapa roda de novo com a ação aprovada como fato ---');
    {
        const prompts: string[] = [];
        const agente = { process: async (_c: string, prompt: string) => { prompts.push(prompt); return RESPOSTA_DO_AGENTE; } } as any;
        const { loop, goalStore } = montarLoop(agente);
        const plano = planoDaRodada();
        plano[3].description = 'Executar o script com a taxa do step_1 e apresentar a resposta final ao usuário';
        plano.splice(2, 1); // a etapa final é quem pede o comando
        const goal = makeGoal(goalStore, plano as any, { status: 'blocked', attempts: [
            ...tentativasAteOBloqueio().slice(0, 2),
            { id: 'a3', planStepId: 'step_4', toolName: 'agentloop', args: {}, result: 'failure', output: PEDIDO_DE_AUTORIZACAO, durationMs: 1, executedAt: Date.now(), planGeneration: 0 },
        ] } as any);

        const resultado = await loop.resumeGoal(goal, channelContext, SAIDA_DO_SCRIPT, undefined, undefined, undefined, undefined,
            { tool: 'exec_command', args: COMANDO });
        const guardado = goalStore.getById(goal.id)!;
        const daEtapa = prompts.find(p => p.includes('apresentar a resposta final')) ?? '';
        assert(daEtapa !== '', 'a etapa do agente rodou de novo depois da aprovação', prompts.length);
        assert(daEtapa.includes(MARCA_DA_ACAO) && daEtapa.includes(JSON.stringify(COMANDO)) && daEtapa.includes('Patrimonio final apos 40 anos'),
            'a etapa vê a ação aprovada: ferramenta, argumentos e saída', daEtapa.slice(daEtapa.indexOf('[AÇÃO'), daEtapa.indexOf('[AÇÃO') + 400));
        const aprovada = guardado.attempts.find(a => a.acaoAprovada);
        assert(!!aprovada && aprovada.toolName === 'exec_command' && JSON.stringify(aprovada.args) === JSON.stringify(COMANDO)
            && aprovada.output === SAIDA_DO_SCRIPT && aprovada.planStepId === 'step_4',
            'a ação aprovada fica registrada na etapa, com o que rodou e o que voltou', aprovada);
        // 'partial' é o normal de uma etapa do agente sem rastro de sub-ferramentas (aqui, o agente falso): a promoção vem
        // do juiz do passo. O que importa é QUAL saída a etapa registrou.
        const daEtapaFinal = [...guardado.attempts].reverse().find(a => a.planStepId === 'step_4' && (a.result === 'success' || a.result === 'partial') && !a.acaoAprovada);
        assert(daEtapaFinal?.output === RESPOSTA_DO_AGENTE, 'a etapa termina com a resposta que ela escreveu, não com a saída do script', daEtapaFinal?.output);
        assert(!guardado.attempts.some(a => a.planStepId === 'step_4' && a.toolName === 'agentloop' && a.output === SAIDA_DO_SCRIPT),
            'nenhuma tentativa da etapa do agente com a saída crua do script como se fosse a resposta dela');
        assert(resultado.success === true, 'o objetivo termina', resultado.finalOutput.slice(0, 200));
        assert(guardado.currentPlan.find(s => s.id === 'step_4')?.status === 'completed', 'a etapa fica concluída depois de rodar de novo');
    }

    console.log('\n--- S543.3b — saída aprovada maior que o trecho de evidência (300): guardada inteira para a etapa ---');
    {
        const longa = (SAIDA_DO_SCRIPT + '\r\n').repeat(6) + 'FIM-DA-SAIDA';
        const prompts: string[] = [];
        const agente = { process: async (_c: string, prompt: string) => { prompts.push(prompt); return RESPOSTA_DO_AGENTE; } } as any;
        const { loop, goalStore } = montarLoop(agente);
        const goal = makeGoal(goalStore, [
            { id: 'step_1', description: 'Executar o script com as três taxas e apresentar a comparação ao usuário', status: 'pending', fallbackSteps: [] },
        ] as any, { status: 'blocked', attempts: [
            { id: 'p1', planStepId: 'step_1', toolName: 'agentloop', args: {}, result: 'failure', output: PEDIDO_DE_AUTORIZACAO, durationMs: 1, executedAt: Date.now(), planGeneration: 0 },
        ] } as any);
        await loop.resumeGoal(goal, channelContext, longa, undefined, undefined, undefined, undefined, { tool: 'exec_command', args: COMANDO });
        const aprovada = goalStore.getById(goal.id)!.attempts.find(a => a.acaoAprovada);
        assert(aprovada?.output === longa, `os ${longa.length} caracteres da ação aprovada ficam no registro`, aprovada?.output?.length);
        const daEtapa = prompts[0] ?? '';
        const bloco = daEtapa.slice(daEtapa.indexOf(MARCA_DA_ACAO), daEtapa.indexOf('[FIM DA AÇÃO APROVADA]'));
        assert(bloco.includes('FIM-DA-SAIDA') && !bloco.includes('ficaram guardados'), 'a etapa recebe a saída inteira, sem nota de corte', bloco.slice(0, 300));
    }

    console.log('\n--- S543.6 — o que vem depois da reexecução enxerga a ação aprovada do jeito certo ---');
    {
        const plano: any[] = [
            { id: 'step_4', description: 'Executar o script e apresentar o resultado', status: 'completed', fallbackSteps: [] },
            { id: 'step_5', description: 'Salvar o resumo na memória', status: 'pending', fallbackSteps: [] },
        ];
        const tentativas: any[] = [
            { id: 'c1', planStepId: 'step_4', toolName: 'agentloop', args: {}, result: 'failure', output: PEDIDO_DE_AUTORIZACAO, durationMs: 1, executedAt: 1, planGeneration: 0 },
            { id: 'c2', planStepId: 'step_4', toolName: 'exec_command', args: COMANDO, result: 'success', output: SAIDA_DO_SCRIPT, durationMs: 0, executedAt: 2, planGeneration: 0, acaoAprovada: true },
            { id: 'c3', planStepId: 'step_4', toolName: 'agentloop', args: {}, result: 'success', output: 'Script executado com sucesso.', durationMs: 1, executedAt: 3, planGeneration: 0 },
        ];
        const goal: any = { planGeneration: 0, currentPlan: plano, attempts: tentativas };
        // A reexecução guardou a resposta da etapa como saída inteira do passo.
        const estado: any = { saidasCompletas: new Map([['0:step_4', 'Script executado com sucesso.']]) };
        const juiz = GoalExecutionLoop.resultadosParaOJuiz(goal, estado, 60000).ferramentas;
        const linhaDoExec = juiz.split('\n- ').find(l => l.includes('exec_command')) ?? '';
        assert(linhaDoExec.includes('Patrimonio final apos 40 anos') && !linhaDoExec.includes('Script executado com sucesso.'),
            'o juiz vê a saída do comando aprovado, não a resposta da etapa no lugar dela', linhaDoExec.slice(0, 200));

        const secao = GoalExecutionLoop.secaoDoPlanoParaEtapa(goal, plano[1], estado, 60000);
        assert(secao.includes('Script executado com sucesso.') && secao.includes('ação aprovada pelo usuário e executada no step_4')
            && secao.includes('Patrimonio final apos 40 anos') && secao.includes(JSON.stringify(COMANDO)),
            'o passo seguinte vê a resposta da etapa E a saída do comando aprovado nela', secao.slice(0, 900));

        // O juiz do passo rebaixa a resposta da etapa — nunca a ação aprovada (fato do WorkflowEngine).
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const Database = require('better-sqlite3');
        const store = new GoalStore(new Database(':memory:'));
        const g = makeGoal(store, plano as any, { attempts: [tentativas[1], { ...tentativas[2], result: 'partial' }] } as any);
        store.downgradeLastAttemptToPartial(g.id, 'step_4', { motivo: 'não responde', confianca: 0.9 });
        const depois = store.getById(g.id)!.attempts;
        assert(depois[0].result === 'success' && !depois[0].vereditoDoPasso, 'rebaixar o passo não regradua a ação aprovada', depois.map(a => [a.toolName, a.result]));
        store.promoteLastAttemptToSuccess(g.id, 'step_4');
        assert(store.getById(g.id)!.attempts[1].result === 'success', 'promover acerta a tentativa da etapa');
    }

    console.log('\n--- S543.7 — a reexecução sabe o que a etapa já gravou antes de pedir a aprovação ---');
    {
        const prompts: string[] = [];
        const agente = { process: async (_c: string, prompt: string) => { prompts.push(prompt); return RESPOSTA_DO_AGENTE; } } as any;
        const { loop, goalStore } = montarLoop(agente);
        const goal = makeGoal(goalStore, [
            { id: 'step_1', description: 'Salvar o plano na memória, rodar o script e apresentar o resultado', status: 'pending', fallbackSteps: [] },
        ] as any, { status: 'blocked', attempts: [
            { id: 'p1', planStepId: 'step_1', toolName: 'agentloop', args: {}, result: 'failure', output: PEDIDO_DE_AUTORIZACAO, durationMs: 1, executedAt: Date.now(), planGeneration: 0,
                alteracoes: ['memória: criado o nó "plano_de_investimento"'], subToolWrites: ['notas_selic.md'] },
        ] } as any);
        await loop.resumeGoal(goal, channelContext, SAIDA_DO_SCRIPT, undefined, undefined, undefined, undefined, { tool: 'exec_command', args: COMANDO });
        const daEtapa = prompts[0] ?? '';
        assert(/esta etapa já tinha feito \(não repita\)[\s\S]*criado o nó "plano_de_investimento"[\s\S]*arquivo gravado: notas_selic\.md/.test(daEtapa),
            'a etapa vê a memória criada e o arquivo gravado antes do pedido', daEtapa.slice(daEtapa.indexOf('[AÇÃO'), daEtapa.indexOf('[AÇÃO') + 700));
        const gel = ler('src', 'loop', 'GoalExecutionLoop.ts');
        assert(/recordFailedAttempt\(goal, step, cycle, startMs, \{ output: text\.slice\(0, 300\), alteracoes: alteracoesDoPasso, subToolWrites: agentloopSubToolWrites, subToolHistory: agentloopSubToolHistory \}\);\s*return \{ earlyReturn: true, cycleResult: \{ outcome: 'needs_auth'/.test(gel),
            'o turno que para na aprovação registra os arquivos que gravou');
    }

    console.log('\n--- S543.4 — controle: passo de ferramenta aprovado continua concluído com a saída, sem rodar o agente ---');
    {
        let chamadas = 0;
        const agente = { process: async () => { chamadas++; return 'não deveria rodar'; } } as any;
        const { loop, goalStore } = montarLoop(agente);
        const goal = makeGoal(goalStore, [
            { id: 's1', toolName: 'exec_command', toolArgs: COMANDO, description: 'Rodar o script', status: 'pending', fallbackSteps: [] },
        ] as any, { status: 'blocked', attempts: [
            { id: 'p1', planStepId: 's1', toolName: 'exec_command', args: COMANDO, result: 'failure', error: 'aguardando autorização', durationMs: 1, executedAt: Date.now(), planGeneration: 0 },
        ] } as any);
        await loop.resumeGoal(goal, channelContext, SAIDA_DO_SCRIPT, undefined, undefined, undefined, undefined, { tool: 'exec_command', args: COMANDO });
        const guardado = goalStore.getById(goal.id)!;
        assert(chamadas === 0, 'nenhuma etapa do agente roda: a ação aprovada era o passo', chamadas);
        assert(guardado.currentPlan[0].status === 'completed' && !guardado.attempts.some(a => a.acaoAprovada),
            'o passo fica concluído pela saída aprovada, como antes', guardado.attempts.map(a => [a.result, a.acaoAprovada]));
    }

    console.log('\n--- S543.5 — o WorkflowEngine devolve a chamada aprovada, e os dois caminhos de aprovação a repassam ---');
    {
        const engine = new WorkflowEngine();
        const txn = engine.createTransaction('s543-conv', 'ferramenta_s543', { command: 'echo ok' }, { workflow: 'exec-command', step: 'ferramenta_s543', userGoal: 'teste' });
        const r = await engine.resume(txn.id, 'approved', () => ({ name: 'ferramenta_s543', description: 'teste', parameters: {}, execute: async () => ({ success: true, output: 'ok' }) }) as any);
        assert(r?.acao?.tool === 'ferramenta_s543' && JSON.stringify(r?.acao?.args) === JSON.stringify({ command: 'echo ok' }),
            'resume() aprovado devolve ferramenta e argumentos da transação', r?.acao);
        const recusa = engine.createTransaction('s543-conv', 'ferramenta_s543', { command: 'echo ok' }, { workflow: 'exec-command', step: 'ferramenta_s543', userGoal: 'teste' });
        const r2 = await engine.resume(recusa.id, 'rejected', () => undefined);
        assert(r2 !== null && r2.acao === undefined, 'na recusa da pessoa não há ação executada', r2?.acao);

        const controller = ler('src', 'core', 'AgentController.ts');
        const orchestrator = ler('src', 'loop', 'GoalOrchestrator.ts');
        assert(/resumeFromAuth\([^;]*falhaDaAcaoAprovada\(result\), result\.acao\)/.test(controller), 'botão do canal / painel: repassa a ação aprovada');
        assert(/resumeFromAuth\([^;]*falhaDaAcaoAprovada\(wfResult\), wfResult\.acao\)/.test(orchestrator), 'aprovação por texto ("sim"): repassa a ação aprovada');
        assert(/falhaDaAcaoAprovada,\s*acaoAprovada,\s*\)/.test(orchestrator), 'resumeFromAuth entrega a ação ao resumeGoal');
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S543 RESULTADO: ${passed} passou | ${failed} falhou`);
    if (failed > 0) process.exit(1);
}

main().catch(err => { console.error('ERRO NÃO TRATADO:', err); process.exit(1); });
