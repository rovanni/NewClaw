/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S594 (28/12/2026, ADR-019 e ADR-057)
 *
 * ORIGEM: revisão do S567. Uma tarefa para e pede uma senha; a pessoa responde depois que a espera venceu (30 minutos). A fala do
 * assistente também deixa de contar em 30 minutos, então a senha seguia em claro para o classificador, o banco e o log.
 *
 * O que é real: MessageBus, GoalOrchestrator (perguntaEmAberto), GoalStore e o banco em memória. O turno é só anotado.
 *
 * REGRESSÃO SE: a senha enviada a uma tarefa parada chegar ao turno ou ao log sem a pessoa responder; o "sim" não a guardar; o "não"
 * perder a mensagem; ou uma tarefa que não pediu senha, já retomada ou de outra conversa, gerar a pergunta.
 *
 * Execução: npx ts-node src/__tests__/regression/S594_SenhaDepoisQueATarefaVenceu.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const PASTA = fs.mkdtempSync(path.join(os.tmpdir(), 'newclaw-s594-'));
process.env.LOG_FILE = path.join(PASTA, 'auditoria.log');
process.env.LOG_LEVEL = 'debug';
process.env.APP_LANG = 'pt-BR';
const cwd = process.cwd();
process.chdir(PASTA);

import Database from 'better-sqlite3';
import { MessageBus } from '../../channels/MessageBus';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';
import { GoalStore } from '../../loop/GoalStore';
import { composeSessionKey } from '../../session/SessionKeyFactory';
import { perguntaSobreAPalavra } from '../../shared/segredos';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

/** Sintética e nova a cada cena: o cofre lembra por instantes o que já guardou, e a repetida nem chegaria à pergunta. */
let cenas = 0;
const novaSenha = (): string => `Xk9#mP2v${++cenas}L`;
const PEDE_SENHA = 'A senha do servidor foi recusada. Qual é a senha correta?';
const PERGUNTA = perguntaSobreAPalavra();
const cofre = (): string => fs.readFileSync(path.join(PASTA, '.env'), 'utf-8');

function cena(perguntaDaTarefa: string, estado: 'esperando' | 'vencida' | 'retomada' | 'cancelada', dono = 'u') {
    fs.writeFileSync(path.join(PASTA, '.env'), '');
    for (const k of Object.keys(process.env)) if (k.startsWith('SEGREDO_')) delete process.env[k];
    const store = new GoalStore(new Database(':memory:') as never);
    const sessionKey = composeSessionKey({ channel: 'web', userId: dono });
    const goal = store.create({ sessionKey, conversationId: dono, userIntent: 'atualize o servidor', objective: 'atualizar o servidor', status: 'executing', successCriteria: [], currentPlan: [], attempts: [], blockers: [], toolsTried: [], strategiesTried: [], retryBudget: 3, replanBudget: 3, confidence: 0.9, requiresAuth: false, authorizationScope: [], expiresAt: Date.now() + 60_000 } as never);
    store.setStatus(goal.id, 'blocked');
    store.update(goal.id, { perguntaPendente: perguntaDaTarefa } as never);
    if (store.getById(goal.id)?.status !== 'blocked') throw new Error('o teste não conseguiu montar a tarefa à espera');
    if (estado === 'cancelada') store.setStatus(goal.id, 'abandoned');
    if (estado === 'vencida' || estado === 'retomada') {
        const real = Date.now;
        Date.now = () => real() + 120_000;
        try { store.expireStale(); } finally { Date.now = real; }
        if (!store.getRetomavelDaSessao(sessionKey)) throw new Error('o teste não conseguiu montar a tarefa vencida');
    }
    if (estado === 'retomada') { store.reabrir(goal.id, Date.now() + 60_000); store.update(goal.id, { perguntaPendente: undefined } as never); store.setStatus(goal.id, 'executing'); }

    const orq = Object.create(GoalOrchestrator.prototype) as GoalOrchestrator;
    Object.assign(orq, { goalStore: store, trySupplementActiveGoal: () => undefined, guardarComplementoDoTurnoEmAndamento: () => false });
    const bus = new MessageBus({} as never, { ultimaFalaDoAssistente: () => null } as never);
    bus.setGoalOrchestrator(orq);
    const respostas: string[] = [], noTurno: string[] = [];
    const interno = bus as unknown as { adapters: Map<string, unknown>; processMessageCore: unknown; reprocessOrphanedSupplements: unknown };
    interno.adapters.set('web', { channelType: 'web', send: async (r: { text: string }) => { respostas.push(r.text); } });
    interno.processMessageCore = async (m: { text: string }) => { noTurno.push(m.text); };
    interno.reprocessOrphanedSupplements = async () => {};
    let n = 0;
    const diz = async (text: string): Promise<void> => {
        await bus.processMessage({ channel: 'web', userId: 'u', text, type: 'text', messageId: `m${++n}`, rawContext: `c${n}` } as never);
        await new Promise(r => setTimeout(r, 5));
    };
    return { diz, respostas, noTurno };
}

async function main(): Promise<void> {
    console.log('\n=== S594 — a senha que chega depois que a tarefa venceu ===\n');
    const saida: string[] = [];
    const escrever = process.stdout.write.bind(process.stdout);
    const calado = async (f: () => Promise<void>): Promise<void> => {
        process.stdout.write = ((t: string) => { saida.push(String(t)); return true; }) as never;
        try { await f(); } finally { process.stdout.write = escrever as never; }
    };

    for (const estado of ['vencida', 'esperando'] as const) for (const antes of ['', 'a certa é ']) {
        const SENHA = novaSenha(), texto = antes + SENHA;
        const c = cena(PEDE_SENHA, estado);
        saida.length = 0;
        await calado(() => c.diz(texto));
        assert(c.respostas.join() === PERGUNTA && c.noTurno.length === 0 && cofre() === '', `tarefa ${estado}, "${texto.replace(SENHA, '…')}": pergunta antes de seguir`, c);
        await calado(() => c.diz('sim'));
        assert(cofre().includes(SENHA) && c.noTurno.length === 1 && c.noTurno[0].includes('<SEGREDO:senha_1>'), '   "sim": vai ao cofre, e o turno recebe o marcador', c);
        assert(!saida.join('').includes(SENHA) && !c.noTurno.join('').includes(SENHA), '   e a senha não aparece no log nem no turno', saida.filter(l => l.includes(SENHA)));
    }
    {
        const c = cena(PEDE_SENHA, 'vencida');
        await c.diz('relatorio.pdf'); await c.diz('não');
        assert(c.respostas.join() === PERGUNTA && c.noTurno.join() === 'relatorio.pdf' && cofre() === '', '"não": a mensagem segue inteira', c);
    }
    for (const texto of ['pode continuar de onde parou', 'que horas são?', 'https://exemplo.test/pagina']) {
        const c = cena(PEDE_SENHA, 'vencida');
        await c.diz(texto);
        assert(c.noTurno.join() === texto && c.respostas.length === 0, `"${texto}": sem pergunta`, c);
    }
    for (const [nome, c] of [
        ['a tarefa perguntou outra coisa', cena('Qual é a cidade?', 'vencida')], ['a tarefa já foi retomada', cena(PEDE_SENHA, 'retomada')],
        ['a tarefa foi cancelada', cena(PEDE_SENHA, 'cancelada')], ['a tarefa é de outra conversa', cena(PEDE_SENHA, 'vencida', 'outra')],
    ] as Array<[string, ReturnType<typeof cena>]>) {
        await c.diz('relatorio.pdf');
        assert(c.noTurno.join() === 'relatorio.pdf' && c.respostas.length === 0, `sem pergunta quando ${nome}`, c);
    }

    console.log(`\nS594 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.chdir(cwd);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
