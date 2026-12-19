/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S542 (18/12/2026)
 * Nunca Adivinhar no plano: argumento que depende do resultado de um passo anterior (o número que uma busca vai trazer, o
 * caminho que um comando vai descobrir) não vai fixo no plano — o passo fica sem `toolName` para o AgentLoop preencher com
 * o dado observado. A regra é um texto só (`regraDoValorQueOutroPassoTraz`), nos três prompts que planejam passos: o do
 * plano, o do replano e o reduzido (retry minimal, que socorre os dois).
 *
 * ORIGEM: VPS, 18/12/2026, objetivo da Selic. O plano saiu com step_1 `web_search` "taxa Selic hoje" e step_3
 * `exec_command` "python3 simulacao_selic_40anos.py 15.0 12.0 10.0": o 15% foi escrito antes da busca, que trouxe 13,75%.
 * O replano reaproveitou o 15%, o juiz reprovou o número central e só a terceira geração do plano acertou. A regra de
 * omitir `toolName` já existia, mas só para conteúdo extenso.
 *
 * REGRESSÃO SE: a regra sumir de algum dos três prompts, ou voltar a valer só para conteúdo extenso.
 *
 * Execução: npx ts-node src/__tests__/regression/S542_PlanoNaoChutaValorDeOutroPasso.test.ts
 */
import { GoalPlanner } from '../../loop/GoalPlanner';
import type { Goal, GoalBlocker } from '../../loop/GoalTypes';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}
const quieto = async <T>(fn: () => Promise<T>): Promise<T> => {
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout.write as unknown) = (): boolean => true;
    try { return await fn(); } finally { process.stdout.write = orig; }
};

function goal(): Goal {
    const agora = Date.now();
    return {
        id: 'goal_s542', sessionKey: 't', conversationId: 'c',
        userIntent: 'Se eu investir um valor fixo por mês por 40 anos, quanto terei de patrimônio? Selic',
        objective: 'Simular o patrimônio de aportes mensais por 40 anos à taxa Selic atual',
        status: 'active', currentPlan: [], attempts: [], blockers: [], toolsTried: [], strategiesTried: [],
        successCriteria: [], sentArtifacts: [], retryBudget: 3, replanBudget: 5, confidence: 0.9,
        requiresAuth: false, authorizationScope: [], createdAt: agora, updatedAt: agora, expiresAt: agora + 3_600_000,
    } as unknown as Goal;
}

/** Cabeçalho do bloco (o plano também cita a regra no bloco de conteúdo extenso, só pelo nome). */
const CABECALHO = 'VALOR QUE OUTRO PASSO VAI TRAZER — nunca escreva no plano';

/** O que a regra precisa dizer — cada item reprova uma versão errada (sumiu, só conteúdo extenso, sem a saída). */
function conferir(rotulo: string, prompt: string | undefined): void {
    const p = prompt ?? '';
    const i = p.indexOf(CABECALHO);
    assert(i >= 0, `${rotulo}: tem o bloco da regra VALOR QUE OUTRO PASSO VAI TRAZER`);
    const regra = i >= 0 ? p.slice(i, i + 1500) : '';
    assert(/argumento depende do resultado de um passo anterior/.test(regra) && /busca/.test(regra) && /comando vai descobrir/.test(regra),
        `${rotulo}: vale para qualquer argumento (número de busca, caminho que um comando descobre), não só conteúdo extenso`);
    assert(/SEM toolName e SEM toolArgs/.test(regra) && /AgentLoop executa esse passo em runtime/.test(regra),
        `${rotulo}: diz o que fazer — passo sem toolName, preenchido pelo AgentLoop com o resultado observado`);
    assert(/palpite/.test(regra), `${rotulo}: diz por quê — valor escrito antes é palpite`);
}

async function main(): Promise<void> {
    const prompts: string[] = [];
    let respostaVazia = false;
    const factory = {
        chatWithFallback: async (msgs: Array<{ content: string }>) => {
            prompts.push(msgs[0]?.content ?? '');
            const content = respostaVazia
                ? '{"steps":[],"strategy":"x"}'
                : JSON.stringify({ steps: [{ id: 'step_1', description: 'buscar a taxa', toolName: 'web_search', toolArgs: { query: 'taxa Selic atual' } }], strategy: 's' });
            return { status: 'success', content, attempts: [] };
        },
        getProviderWithModel: () => ({ chat: async () => ({ content: '' }) }),
    } as any;
    const planner = new GoalPlanner(factory, { findBlockerLessons: () => '', findHardConstraints: () => [] } as any);

    console.log('\n=== S542-1 — prompt do plano ===');
    await quieto(() => planner.plan(goal()));
    const doPlano = prompts.find(p => p.startsWith('Você é um planejador de tarefas. Decomponha'));
    assert(!!doPlano, 'o prompt do plano foi capturado', prompts.map(p => p.slice(0, 60)));
    conferir('plano', doPlano);

    console.log('\n=== S542-2 — prompt do replano ===');
    prompts.length = 0;
    const bloqueio: GoalBlocker = { kind: 'goal_incomplete', description: 'juiz sem veredito', suggestedActions: [], detectedAt: Date.now() } as GoalBlocker;
    await quieto(() => planner.replan(goal(), bloqueio));
    const doReplano = prompts.find(p => p.startsWith('Você é um planejador de tarefas. Um blocker'));
    assert(!!doReplano, 'o prompt do replano foi capturado', prompts.map(p => p.slice(0, 60)));
    conferir('replano', doReplano);

    console.log('\n=== S542-3 — prompt reduzido (retry minimal, quando o plano completo volta sem passos) ===');
    prompts.length = 0;
    respostaVazia = true;
    await quieto(() => planner.plan(goal()));
    const reduzido = prompts.find(p => p.startsWith('Objetivo:'));
    assert(!!reduzido, `o retry minimal foi acionado (${prompts.length} chamadas)`, prompts.map(p => p.slice(0, 60)));
    conferir('reduzido', reduzido);

    console.log('\n=== S542-4 — texto num lugar só ===');
    const bloco = (p?: string) => { const i = (p ?? '').indexOf(CABECALHO); return i < 0 ? '' : (p ?? '').slice(i).split('\n').slice(0, 5).join('\n'); };
    assert(!!bloco(doPlano) && bloco(doPlano) === bloco(doReplano) && bloco(doPlano) === bloco(reduzido), 'os três prompts trazem o mesmo texto da regra');

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S542 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error('S542 erro inesperado:', err); process.exit(1); });
