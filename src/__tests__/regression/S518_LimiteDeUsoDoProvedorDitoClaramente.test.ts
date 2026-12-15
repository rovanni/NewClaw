/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S518 (14/12/2026)
 *
 * ORIGEM: VPS de produção, 14/12/2026 22:34. A cota de sessão do Ollama Cloud acabou: o servidor respondeu HTTP 429
 * ("you (…) have reached your session usage limit…"). Depois de 5 recusas o circuito do provedor abriu e as chamadas
 * seguintes nem chegavam ao servidor — a usuária recebeu duas vezes "Todos os providers estão temporariamente
 * indisponíveis" e "serviço indisponível ou limite de uso atingido", sem saber que era o limite.
 *
 * CORREÇÃO: o OllamaProvider entrega o status HTTP e a explicação do servidor como campos do erro; o ProviderFactory, pelo
 * status (nunca pelo texto), devolve `fallbackReason: 'usage_limit'` com uma mensagem que começa por ⚠️ e diz o limite —
 * na recusa direta e também com o circuito já aberto pelo 429. Sem refação sem streaming depois do 429 (mesma conta). A
 * mensagem de falha do objetivo ganha a manchete ⚠️ no topo.
 *
 * REGRESSÃO SE: o 429 virar "indisponível"; o circuito aberto pelo 429 esconder o limite; a refação sem streaming ir à
 * mesma conta; outra falha (ex.: 500) ser chamada de limite; ou a mensagem do objetivo perder a manchete.
 *
 * Execução: npx ts-node src/__tests__/regression/S518_LimiteDeUsoDoProvedorDitoClaramente.test.ts
 */
import { ProviderFactory } from '../../core/ProviderFactory';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GracefulDeliveryOrchestrator } from '../../loop/GracefulDeliveryOrchestrator';
import type { Goal, PlanStep, GoalAttempt } from '../../loop/GoalTypes';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

async function capturando<T>(fn: () => Promise<T>): Promise<{ r: T; saida: string }> {
    // stdout e stderr: `log.error` (o [LIMITE-DE-USO], o circuito aberto) sai no stderr.
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    let saida = '';
    const guardar = (chunk: unknown): boolean => { saida += String(chunk); return true; };
    (process.stdout.write as unknown) = guardar;
    (process.stderr.write as unknown) = guardar;
    try { return { r: await fn(), saida }; } finally { process.stdout.write = origOut; process.stderr.write = origErr; }
}

const CORPO_429 = JSON.stringify({ error: 'you (fulana) have reached your session usage limit, upgrade for higher limits: https://ollama.com/upgrade or add usage credits: https://ollama.com/settings (ref: 00000000-0000-0000-0000-000000000000)' });

interface Contagem { streaming: number; naoStreaming: number }

/** Servidor Ollama falso: responde `status` com `corpo` a todo /api/chat, contando por transporte. */
function fetchQueRecusa(status: number, corpo: string, contagem: Contagem): typeof fetch {
    return (async (url: string, init?: { body?: string }) => {
        if (!String(url).endsWith('/api/chat')) return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.stream === false) contagem.naoStreaming++; else contagem.streaming++;
        return { ok: false, status, text: async () => corpo } as unknown as Response;
    }) as unknown as typeof fetch;
}

async function chamar(pf: ProviderFactory, status: number, corpo: string): Promise<{ r: any; saida: string; contagem: Contagem }> {
    const contagem: Contagem = { streaming: 0, naoStreaming: 0 };
    const original = global.fetch;
    global.fetch = fetchQueRecusa(status, corpo, contagem);
    try {
        const { r, saida } = await capturando(() => pf.chatWithFallback([{ role: 'user', content: 'quais músicas faltam?' }], undefined, 'ollama'));
        return { r, saida, contagem };
    } finally {
        global.fetch = original;
    }
}

function novaFabrica(): ProviderFactory {
    const pf = new ProviderFactory({ defaultProvider: 'ollama', ollamaUrl: 'http://fake-ollama.invalid', ollamaModel: 'glm-falso:cloud' } as any);
    pf.circuitBreakers.getOrCreate({ name: 'ollama' }).reset();
    return pf;
}

async function main(): Promise<void> {
    console.log('\n=== S518-1 — HTTP 429 direto: limite de uso dito com todas as letras ===');
    {
        const pf = novaFabrica();
        const { r, saida, contagem } = await chamar(pf, 429, CORPO_429);
        assert(r?.status === 'error' && r?.fallbackReason === 'usage_limit', `fallbackReason usage_limit (status=${r?.status}, reason=${r?.fallbackReason})`);
        assert(typeof r?.fallbackMessage === 'string' && r.fallbackMessage.startsWith('⚠️'), 'a mensagem começa pelo ícone de atenção', r?.fallbackMessage);
        assert(/Limite de uso do provedor "ollama" atingido/.test(r?.fallbackMessage ?? ''), 'diz o limite e o provedor', r?.fallbackMessage);
        assert(/HTTP 429/.test(r?.fallbackMessage ?? ''), 'diz o status HTTP observado', r?.fallbackMessage);
        assert(/reached your session usage limit/.test(r?.fallbackMessage ?? ''), 'leva a explicação do servidor, extraída do JSON', r?.fallbackMessage);
        assert(!/\{"error"/.test(r?.fallbackMessage ?? ''), 'sem o JSON cru', r?.fallbackMessage);
        assert(contagem.streaming === 1 && contagem.naoStreaming === 0, `uma tentativa, sem refação sem streaming (streaming=${contagem.streaming}, sem streaming=${contagem.naoStreaming})`);
        assert(/sem refação sem streaming \(mesma conta\)/.test(saida), 'registra no log por que não refez');
        assert(r?.attempts?.[0]?.httpStatus === 429, 'a tentativa registra o status HTTP como campo', r?.attempts);
    }

    console.log('\n=== S518-2 — circuito aberto pelo 429: continua dizendo limite, não "indisponível" ===');
    {
        const pf = novaFabrica();
        for (let i = 0; i < 5; i++) await chamar(pf, 429, CORPO_429);
        const { r, saida, contagem } = await chamar(pf, 429, CORPO_429);
        assert(contagem.streaming === 0, `o circuito está aberto: a chamada não chegou ao servidor (streaming=${contagem.streaming})`);
        assert(/ALL_PROVIDERS_CIRCUIT_OPEN/.test(saida), 'passou pelo caminho do circuito aberto');
        assert(r?.fallbackReason === 'usage_limit', `fallbackReason usage_limit (reason=${r?.fallbackReason})`, r);
        assert((r?.fallbackMessage ?? '').startsWith('⚠️') && /Limite de uso/.test(r?.fallbackMessage ?? ''), 'mensagem de limite com ⚠️', r?.fallbackMessage);
        assert(!/temporariamente indisponíveis/.test(r?.fallbackMessage ?? ''), 'não diz mais "temporariamente indisponíveis"', r?.fallbackMessage);
        pf.circuitBreakers.getOrCreate({ name: 'ollama' }).reset();
    }

    console.log('\n=== S518-3 — circuito aberto por outra falha (HTTP 500): segue "indisponível", sem afirmar limite ===');
    {
        const pf = novaFabrica();
        const direto = await chamar(pf, 500, 'internal error');
        assert(direto.r?.fallbackReason !== 'usage_limit' && !/Limite de uso/.test(direto.r?.fallbackMessage ?? ''), 'HTTP 500 não vira limite', direto.r?.fallbackMessage);
        for (let i = 0; i < 5; i++) await chamar(pf, 500, 'internal error');
        const { r } = await chamar(pf, 500, 'internal error');
        assert(r?.fallbackReason === 'unavailable' && /temporariamente indisponíveis/.test(r?.fallbackMessage ?? ''), `circuito aberto por 500 segue "indisponível" (reason=${r?.fallbackReason})`, r?.fallbackMessage);
        pf.circuitBreakers.getOrCreate({ name: 'ollama' }).reset();
    }

    console.log('\n=== S518-4 — mensagem de falha do objetivo: manchete ⚠️ no topo e "O que faltou" sem "ou" ===');
    {
        const limite = ProviderFactory.mensagemLimiteDeUso('ollama', 'you have reached your session usage limit');
        const step = { id: 'step_2', description: 'Corrigir as tags das faixas' } as PlanStep;
        const prior = [{ planStepId: 'step_2', toolName: 'agentloop', result: 'failure', error: 'provider_unavailable:error:usage_limit' } as GoalAttempt];
        const goal = { id: 'goal_s518', userIntent: 'corrigir as tags vazias das 8 faixas', retryBudget: 3, currentPlan: [step], attempts: prior, planGeneration: 0, blockers: [], toolsTried: [], sentArtifacts: [] } as unknown as Goal;
        const loop = Object.create(GoalExecutionLoop.prototype) as GoalExecutionLoop;
        (loop as any).goalStore = { addAttempt: () => {} };
        const res = await capturando(async () => (loop as any).handleProviderFailure(goal, step, 2, Date.now(), { status: 'error', reason: 'usage_limit' }, limite));
        const r = res.r;
        assert(r.outcome === 'failed' && r.blocker.kind === 'environment_limit', 'segunda falha seguida encerra com environment_limit', r);
        assert(r.blocker.alerta === 'LIMITE DE USO DO PROVEDOR DE IA ATINGIDO', 'o bloqueio leva a manchete', r.blocker);
        assert(/limite de uso/.test(r.blocker.userSummary) && !/ ou /.test(r.blocker.userSummary), 'userSummary diz o limite, sem "ou"', r.blocker.userSummary);

        (goal as any).blockers = [r.blocker];
        const msg = (await capturando(async () => new GracefulDeliveryOrchestrator().buildFailureMessage(goal, undefined, r.output))).r;
        const linhas = msg.split('\n');
        assert(linhas[0] === '⚠️ **LIMITE DE USO DO PROVEDOR DE IA ATINGIDO**', 'primeira linha é a manchete', linhas[0]);
        assert(msg.includes(`**O que aconteceu:** ${limite}`), '"O que aconteceu" traz a mensagem do ProviderFactory', msg);

        const indisponivel = await capturando(async () => (loop as any).handleProviderFailure(
            { ...goal, attempts: prior.map(a => ({ ...a, error: 'provider_unavailable:error:unavailable' })) }, step, 2, Date.now(), { status: 'error', reason: 'unavailable' }, 'x'));
        assert(indisponivel.r.blocker.alerta === undefined, 'falha que não é limite não ganha manchete', indisponivel.r.blocker);
    }

    console.log(`\n=== RESULTADO: ${passed} ok, ${failed} falhas ===`);
    if (failed > 0) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
