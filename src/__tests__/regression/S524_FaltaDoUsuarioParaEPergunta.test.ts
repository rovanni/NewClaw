/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S524 (ADR-057, 14/12/2026)
 *
 * Caso real (VPS de produção, goal_1797282630307_1ecih): "consegue ver quais músicas já tem em: Navidrome http://…
 * navidrome/navidrome". A senha foi recusada (HTTP 401 / Subsonic código 40). O juiz `conclusao_do_objetivo` escreveu duas
 * vezes "credencial rejeitada", e cada reprovação virou replanejamento: 14 ciclos, ~85 chamadas, o planejador tentando
 * adivinhar a senha, a cota de sessão do Ollama Cloud quase toda gasta.
 *
 * Correção: o mesmo juiz diz, como campo estruturado (`falta_do_usuario` + `pergunta_ao_usuario`), quando o que falta só o
 * usuário pode dar. O laço então para SEM replanejar, entrega o que ficou pronto, grava a pergunta no goal parado e a devolve;
 * lembra uma vez na metade da janela de espera; a resposta retoma o MESMO goal.
 *
 * S524-1 — contrato: o juiz pede os dois campos; o adaptador só os devolve quando reprovado e com o que falta.
 * S524-2 — o caso real no laço real: senha recusada → 0 replanejamentos, 1 pergunta, goal 'blocked' com a pergunta.
 *          REPROVA o código anterior (lá o replanejador era chamado).
 * S524-3 — lembrete único na metade da janela, com a mesma pergunta; nenhum lembrete se o goal já saiu da espera.
 * S524-4 — a resposta retoma o MESMO goal: um replanejamento com a pergunta e a resposta, pergunta limpa, goal concluído.
 * S524-5 — orquestrador e contrato: o goal parado não captura complemento, a resposta retoma o goal (após o veredito
 *          "responde ao esclarecimento?"), a pergunta volta sem resultado final; estado público `aguardando_resposta`.
 *
 * Execução: npx ts-node src/__tests__/regression/S524_FaltaDoUsuarioParaEPergunta.test.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalStore } from '../../loop/GoalStore';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';
import type { Goal, PlanStep } from '../../loop/GoalTypes';
import { descritorConclusaoDoObjetivo, adaptarConclusaoDoObjetivo } from '../../validation/tipos/demaisTipos';
import { estadoDoTrabalho, projetarTrabalho } from '../../shared/contratoDoTurno';
import { detectarSegredos } from '../../shared/segredos';
import { tipoDaPerguntaDoMotor, orcamentoDeTeste, vereditoPasso, vereditoRisco } from './_fixtures/veredito';
import { emptyState, channelContext } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}
const esperar = (ms: number) => new Promise(r => setTimeout(r, ms));

const PERGUNTA = 'A senha "navidrome" foi recusada pelo seu Navidrome (HTTP 401). Qual é a senha correta da conta navidrome?';
const FALTA = 'A senha correta da conta navidrome do servidor Navidrome';
const RESPOSTA = 'a senha certa é {{segredo:navidrome}}';

/** O veredito do juiz de conclusão no formato do motor: reprovado com o que falta do usuário, ou aprovado. */
function vereditoDoJuiz(modo: 'falta_do_usuario' | 'aprovado'): string {
    return JSON.stringify(modo === 'aprovado'
        ? { estado: 'aprovado', itens: [], confianca: 0.9, motivo: 'listei as músicas', resposta_ao_usuario: 'Seu Navidrome tem 120 músicas.', sugestoes: '' }
        : {
            estado: 'reprovado', itens: [], confianca: 0.9,
            motivo: 'a credencial navidrome/navidrome foi rejeitada (HTTP 401 / Subsonic código 40); a biblioteca não foi lida',
            resposta_ao_usuario: '', sugestoes: 'Pedir a senha correta ao usuário',
            falta_do_usuario: FALTA, pergunta_ao_usuario: PERGUNTA,
        });
}

function montar() {
    const juiz = { modo: 'falta_do_usuario' as 'falta_do_usuario' | 'aprovado', chamadas: 0 };
    const factory = {
        chatWithFallback: async (msgs: Array<{ content?: unknown }>) => {
            const tipo = tipoDaPerguntaDoMotor(msgs);
            if (tipo === 'conclusao') { juiz.chamadas++; return { status: 'success', content: vereditoDoJuiz(juiz.modo), attempts: [] }; }
            if (tipo === 'passo') return { status: 'success', content: vereditoPasso('relevant'), attempts: [] };
            if (tipo === 'risco') return { status: 'success', content: vereditoRisco([]), attempts: [] };
            return { status: 'success', content: '{}', attempts: [] };
        },
        getBudgetAuxiliar: orcamentoDeTeste,
        getProvider: () => undefined,
        getProviderWithModel: () => ({ chat: async () => ({ status: 'success', content: '{}' }) }),
    } as never;
    const db = new (Database as any)(':memory:');
    const goalStore = new GoalStore(db);
    const replans: Array<{ kind: string; description: string }> = [];
    const proximoPlano: { passos: PlanStep[] } = { passos: [] };
    const planner = {
        getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {},
        replan: async (_g: Goal, blocker: { kind: string; description: string }) => {
            replans.push({ kind: blocker.kind, description: blocker.description });
            return { steps: proximoPlano.passos, strategy: 'teste' };
        },
    } as never;
    const loop = new GoalExecutionLoop(
        { process: async () => 'não deveria ser chamado' } as never, goalStore, planner,
        { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [], findToolFailures: () => '', findBlockerLessons: () => '' } as never,
        ToolRegistry, factory, { getDatabase: () => db, semanticSearch: async () => [] } as never,
        { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [], buildCaseEvidenceHint: async () => '' } as never,
    );
    const avisos: Array<{ sessionKey: string; texto: string; tipo?: string }> = [];
    loop.setAvisoAoUsuario(async (sessionKey, texto, tipo) => { avisos.push({ sessionKey, texto, tipo }); });
    return { loop, goalStore, juiz, replans, proximoPlano, avisos };
}

/** O goal do caso real, no ponto da validação: a consulta à API rodou e voltou 401. */
function goalDoNavidrome(goalStore: GoalStore): Goal {
    return goalStore.create({
        sessionKey: 'telegram:s524', conversationId: 's524',
        userIntent: 'consegue ver quais musicas já tem em: Navidrome http://192.0.2.10:4533 navidrome/navidrome',
        objective: 'Listar as músicas do servidor Navidrome', status: 'executing',
        currentPlan: [{ id: 'step_1', description: 'Consultar a API Subsonic do Navidrome', toolName: 'api_request', toolArgs: {}, status: 'completed', fallbackSteps: [], result: 'HTTP 401 — {"subsonic-response":{"status":"failed","error":{"code":40,"message":"Wrong username or password"}}}' }],
        attempts: [{ id: 'a1', planStepId: 'step_1', toolName: 'api_request', args: {}, result: 'success', output: 'HTTP 401 — Subsonic código 40: Wrong username or password', durationMs: 5, executedAt: Date.now() }],
        blockers: [], toolsTried: ['api_request'], strategiesTried: [], successCriteria: [], sentArtifacts: [],
        retryBudget: 3, replanBudget: 3, confidence: 0.9, requiresAuth: false, authorizationScope: [],
        expiresAt: Date.now() + 3_600_000,
    } as Omit<Goal, 'id' | 'createdAt' | 'updatedAt'>);
}

async function main(): Promise<void> {
    console.log('\n=== S524-1 — contrato do juiz de conclusão ===');
    {
        const nomes = (descritorConclusaoDoObjetivo.camposExtras ?? []).map(c => c.nome);
        assert(nomes.includes('falta_do_usuario') && nomes.includes('pergunta_ao_usuario'), 'o juiz pede falta_do_usuario e pergunta_ao_usuario', nomes);
        const instrucao = descritorConclusaoDoObjetivo.camposExtras?.find(c => c.nome === 'falta_do_usuario')?.instrucao ?? '';
        assert(/senha/.test(instrucao) && /autoriza/.test(instrucao) && /escolha pessoal/.test(instrucao) && /nenhuma ferramenta, memória ou cofre/.test(instrucao),
            'D2-a: credencial, autorização, escolha pessoal e dado que nenhuma ferramenta obtém');
        assert(/vazio quando o próprio assistente ainda pode resolver/.test(instrucao), 'vazio quando o assistente ainda resolve sozinho');
        const base = { itens: [], confianca: 0.9 } as never as Record<string, unknown>;
        const r1 = adaptarConclusaoDoObjetivo({ ...base, estado: 'reprovado', motivo: 'senha recusada', extras: { falta_do_usuario: FALTA, pergunta_ao_usuario: PERGUNTA } } as never);
        assert(r1.achieved === false && r1.faltaDoUsuario === FALTA && r1.perguntaAoUsuario === PERGUNTA, 'reprovado + falta → os dois campos', r1);
        const r2 = adaptarConclusaoDoObjetivo({ ...base, estado: 'reprovado', motivo: 'x', extras: { falta_do_usuario: FALTA } } as never);
        assert(r2.perguntaAoUsuario === FALTA, 'sem a pergunta escrita, o que falta vira a pergunta (o Core não redige)', r2);
        const r3 = adaptarConclusaoDoObjetivo({ ...base, estado: 'reprovado', motivo: 'faltou o gráfico', extras: { falta_do_usuario: '  ' } } as never);
        assert(r3.faltaDoUsuario === undefined && r3.perguntaAoUsuario === undefined, 'reprovado sem falta do usuário → como antes (replaneja)', r3);
        const r4 = adaptarConclusaoDoObjetivo({ ...base, estado: 'aprovado', motivo: 'ok', extras: { resposta_ao_usuario: 'feito', falta_do_usuario: FALTA } } as never);
        assert(r4.achieved === true && r4.faltaDoUsuario === undefined, 'aprovado ignora o campo', r4);
    }

    permissionRegistry.setMode(OperationalMode.DEVELOPER, 'test-s524', true);
    const limiteAntes = process.env.LIMITE_DO_OBJETIVO_MIN;
    try {
        console.log('\n=== S524-2 — o caso real: senha recusada → 1 pergunta, sem replanejamento ===');
        const m = montar();
        const goal = goalDoNavidrome(m.goalStore);
        const res: any = await (m.loop as any).runLoopInternal(goal, channelContext, undefined, 4, 0, undefined, emptyState(goal.id));
        const depois = m.goalStore.getById(goal.id)!;
        assert(m.replans.length === 0, 'REGRESSÃO: nenhum replanejamento (antes: goal_incomplete → new_strategy)', m.replans.map(r => r.kind));
        assert(m.juiz.chamadas === 1, 'o juiz de conclusão rodou uma vez só', m.juiz.chamadas);
        assert(res.success === false && res.finalOutput.includes(PERGUNTA), 'a saída é a pergunta escrita pelo juiz', res.finalOutput);
        assert(depois.status === 'blocked' && depois.perguntaPendente === PERGUNTA, 'goal parado (blocked) com a pergunta gravada', { status: depois.status, p: depois.perguntaPendente });
        assert(depois.blockers.some(b => b.kind === 'context_insufficient' && b.userSummary === FALTA), 'bloqueio context_insufficient com o que falta');
        assert(!depois.blockers.some(b => b.kind === 'goal_incomplete'), 'nenhum goal_incomplete (que levaria ao replano)');
        assert(depois.expiresAt > Date.now() + 60_000, 'a janela de espera conta a partir da pergunta (renovada ao sair do laço)');
        assert(projetarTrabalho(depois).estado === 'aguardando_resposta', 'estado público: aguardando_resposta', projetarTrabalho(depois).estado);
        const relido = new GoalStore((m.goalStore as any).db).getById(goal.id)!;
        assert(relido.perguntaPendente === PERGUNTA, 'a pergunta está no banco (sobrevive a reinício — D1-a)');

        console.log('\n=== S524-3 — lembrete único na metade da janela, com a mesma pergunta ===');
        {
            process.env.LIMITE_DO_OBJETIVO_MIN = String(0.2 / 60);   // janela de 200 ms → lembrete aos 100 ms
            const l = montar();
            const g = goalDoNavidrome(l.goalStore);
            await (l.loop as any).runLoopInternal(g, channelContext, undefined, 4, 0, undefined, emptyState(g.id));
            assert(l.avisos.length === 0, 'nada antes da metade da janela', l.avisos);
            await esperar(250);
            assert(l.avisos.length === 1 && l.avisos[0].texto === PERGUNTA && l.avisos[0].sessionKey === 'telegram:s524',
                'um lembrete, na mesma conversa, com a mesma pergunta', l.avisos);
            assert(l.avisos[0]?.tipo === 'entrega', 'o lembrete é entrega (mensagem e histórico), não relato de progresso', l.avisos[0]);
            await esperar(150);
            assert(l.avisos.length === 1, 'só uma vez');

            const l2 = montar();
            const g2 = goalDoNavidrome(l2.goalStore);
            await (l2.loop as any).runLoopInternal(g2, channelContext, undefined, 4, 0, undefined, emptyState(g2.id));
            l2.goalStore.setStatus(g2.id, 'abandoned');
            await esperar(250);
            assert(l2.avisos.length === 0, 'goal que saiu da espera não recebe lembrete', l2.avisos);
            assert(l2.goalStore.getById(g2.id)!.perguntaPendente === undefined, 'estado terminal limpa a pergunta');
            if (limiteAntes === undefined) delete process.env.LIMITE_DO_OBJETIVO_MIN; else process.env.LIMITE_DO_OBJETIVO_MIN = limiteAntes;
        }

        console.log('\n=== S524-4 — a resposta retoma o MESMO goal ===');
        {
            const TOOL = '__s524_lista__';
            ToolRegistry.register({ name: TOOL, description: 'test', parameters: {}, execute: async () => ({ success: true, output: '120 músicas: …' }) });
            m.proximoPlano.passos = [{ id: 'step_r', description: 'Listar as músicas com a senha nova', toolName: TOOL, toolArgs: {}, status: 'pending', fallbackSteps: [] }];
            m.juiz.modo = 'aprovado';
            const parado = m.goalStore.getById(goal.id)!;
            const r: any = await m.loop.retomarComResposta(parado, channelContext, RESPOSTA);
            const fim = m.goalStore.getById(goal.id)!;
            assert(m.replans.length === 1 && m.replans[0].kind === 'user_supplement', 'um replanejamento, com a resposta como fato novo (user_supplement)', m.replans);
            assert(m.replans[0]?.description.includes(PERGUNTA) && m.replans[0]?.description.includes(RESPOSTA), 'o replanejador recebe a pergunta e a resposta');
            assert(r.goal.id === goal.id && fim.status === 'completed' && r.success === true, 'o MESMO goal conclui', { status: fim.status, success: r.success });
            assert(fim.perguntaPendente === undefined, 'a pergunta foi limpa');
            assert(fim.attempts.some(a => a.id === 'a1'), 'o histórico anterior continua no goal');
            await esperar(50);
            assert(m.avisos.length === 0, 'nenhum lembrete depois da retomada');
        }
    } finally {
        permissionRegistry.setMode(OperationalMode.SAFE, 'test-s524-restore');
        if (limiteAntes === undefined) delete process.env.LIMITE_DO_OBJETIVO_MIN; else process.env.LIMITE_DO_OBJETIVO_MIN = limiteAntes;
    }

    console.log('\n=== S524-5 — orquestrador e contrato do turno ===');
    {
        assert(estadoDoTrabalho('blocked', false, true) === 'aguardando_resposta', 'blocked + pergunta → aguardando_resposta');
        assert(estadoDoTrabalho('blocked', true, true) === 'aguardando_aprovacao', 'aprovação pendente continua tendo precedência');
        assert(estadoDoTrabalho('blocked', false) === 'executando', 'blocked sem nada pendente: como antes');

        const db = new (Database as any)(':memory:');
        const goalStore = new GoalStore(db);
        const orq = Object.create(GoalOrchestrator.prototype) as any;
        orq.goalStore = goalStore;
        orq.recentCompletedGoals = new Map();
        orq.pendingClarifications = new Map();
        const chamadas: Array<{ goalId: string; resposta: string; ctx: any }> = [];
        orq.executionLoop = {
            retomarComResposta: async (g: Goal, ctx: unknown, resposta: string) => {
                chamadas.push({ goalId: g.id, resposta, ctx });
                goalStore.update(g.id, { status: 'executing', perguntaPendente: undefined });
                goalStore.setStatus(g.id, 'completed');
                return { goal: goalStore.getById(g.id)!, success: true, finalOutput: 'Seu Navidrome tem 120 músicas.', totalCycles: 2, totalAttempts: 2, totalReplans: 1 };
            },
        };
        const g = goalStore.create({
            sessionKey: 'telegram:5', conversationId: '5', userIntent: 'ver as músicas', objective: 'ver as músicas', status: 'executing',
            currentPlan: [], attempts: [], blockers: [], toolsTried: [], strategiesTried: [], successCriteria: [],
            retryBudget: 3, replanBudget: 3, confidence: 0.9, requiresAuth: false, authorizationScope: [], expiresAt: Date.now() + 60_000,
            modalidade: 'fala',
        } as Omit<Goal, 'id' | 'createdAt' | 'updatedAt'>);
        goalStore.update(g.id, { status: 'blocked', perguntaPendente: PERGUNTA });

        assert(orq.trySupplementActiveGoal('telegram', '5', 'a senha é x') === null, 'goal parado com pergunta NÃO captura a mensagem como complemento');
        assert(orq.goalAguardandoResposta('telegram:5')?.id === g.id, 'o goal parado é achado pela sessão');
        const parado = orq.parouParaPerguntar(g.id, { success: false, finalOutput: PERGUNTA });
        assert(parado && parado.text === PERGUNTA && parado.resultado === undefined, 'parado: só a pergunta, sem resultado final (não terminou)', parado);

        const r = await orq.retomarGoalComResposta(goalStore.getById(g.id), RESPOSTA, { channel: 'telegram', chatId: '5', userId: '5' }, new AbortController().signal);
        assert(chamadas.length === 1 && chamadas[0].goalId === g.id && chamadas[0].resposta === RESPOSTA, 'a resposta retoma o MESMO goal', chamadas);
        assert(chamadas[0]?.ctx?.metadata?.modalidade === 'fala', 'ADR-048: a modalidade do pedido original vale na retomada', chamadas[0]?.ctx);
        assert(r.text === 'Seu Navidrome tem 120 músicas.' && r.resultado?.estado === 'concluido', 'a retomada devolve a resposta e o resultado final', r);

        const src = fs.readFileSync(path.join(process.cwd(), 'src', 'loop', 'GoalOrchestrator.ts'), 'utf-8');
        const inicio = src.indexOf('// ── Resolver clarificação pendente');
        const fim = src.indexOf('// Fase 3 da migração GoalExtractor → UnifiedIntentRouter');
        const bloco = inicio >= 0 && fim > inicio ? src.slice(inicio, fim) : '';
        assert(bloco.length > 0, 'trecho da resolução do esclarecimento até o roteador encontrado');
        assert(/pergunta: goalAguardando\.perguntaPendente/.test(bloco), 'o goal parado vira esclarecimento pendente (mesma junção do S466)');
        const desvio = bloco.indexOf('return this.retomarGoalComResposta(');
        assert(desvio > bloco.indexOf('const classificationMs') && /classification\.respondeAoEsclarecimento !== false/.test(bloco.slice(0, desvio + 200)),
            'a retomada vem DEPOIS do veredito "responde ao esclarecimento?" e só quando ele não é false');
        const aposOGoal = src.slice(src.indexOf('[USER-MESSAGE] goal=${goal.id}'));
        assert(/const paradoNaPergunta = this\.parouParaPerguntar\(goal\.id, result\);\s*if \(paradoNaPergunta\) return comAviso\(paradoNaPergunta\);/.test(aposOGoal)
            && aposOGoal.indexOf('const paradoNaPergunta') < aposOGoal.indexOf('this.recentCompletedGoals.set(sessionKey'),
            'goal novo que parou para perguntar não é registrado como concluído');
    }

    // ── S524-6: a senha dada na RESPOSTA à pergunta vai ao cofre (etapa 4 com o Qwen4, 15/12/2026) ─────────────────────
    // Caso real: a pergunta (e o lembrete) pediam a senha; a resposta "Desculpa, errei a senha. A certa é certa456, mesmo
    // usuário teste." ficou em claro no histórico e no log — o ponto depois de "senha" encerrava o rótulo, e o valor não era
    // a resposta inteira.
    {
        const pergunta = { ultimaFalaDoAssistente: "O Navidrome recusou o login (código 40). Você pode me enviar de novo a senha?" };
        const real = 'Desculpa, errei a senha. A certa é certa456, mesmo usuário teste.';
        assert(detectarSegredos(real, pergunta).includes('certa456'), 'o caso real: a senha da resposta vai ao cofre', detectarSegredos(real, pergunta));
        assert(detectarSegredos(real).includes('certa456'), 'mesmo sem a fala anterior: "senha." não encerra o rótulo', detectarSegredos(real));
        assert(detectarSegredos('A certa é Xk9#mP2v', pergunta).includes('Xk9#mP2v'), 'depois do pedido, o rótulo vem da pergunta ("a certa é X")');
        assert(detectarSegredos('é Xk9#mP2v', pergunta).includes('Xk9#mP2v'), 'depois do pedido, a resposta que começa pelo verbo ("é X")');
        assert(detectarSegredos('Nova: Pa55word!x', pergunta).includes('Pa55word!x'), 'depois do pedido, "nova: X"');
        assert(detectarSegredos('o usuário é teste', pergunta).length === 0, 'valor sem cara de senha continua fora');
        assert(detectarSegredos('o servidor é http://127.0.0.1:4533/rest', pergunta).length === 0, 'link depois do verbo não é senha');
        assert(detectarSegredos('A certa é Xk9#mP2v').length === 0, 'sem pedido e sem rótulo na frase, nada vai ao cofre');
        assert(detectarSegredos('já te mandei, é <SEGREDO:senha_1>', pergunta).length === 0, 'o marcador do cofre não é guardado de novo');
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S524 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    if (failed > 0) process.exitCode = 1;
}
main().catch((err) => { console.error('S524 erro inesperado:', err); process.exitCode = 1; });
