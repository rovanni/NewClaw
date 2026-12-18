/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S533 (COMMUNICATION-EXCELLENCE, etapa 1, 18/12/2026)
 *
 * Caso real (VPS, 17/12/2026 22:36–23:16): "Como faço para adicionar as músicas à playlist?" virou um objetivo de 40 min,
 * a 1ª mensagem saiu só aos 5 min, juízes de qualidade rodaram em 5 passos internos (239 s), o recibo da memória veio com
 * 7 linhas (4 do mesmo nó, com alias SSH e comandos) e a resposta à pergunta ficou no 3º bloco.
 * Auditoria: docs/analises-arquiteturais/COMMUNICATION_EXCELLENCE_AUDITORIA_2026-12-17.md
 *
 *   1 — E1: o roteador diz ao modelo que "como faço…?" é `information`, salvo pedido para fazer.
 *   2 — D4: recibo só com o nome do nó; a mesma alteração conta uma vez; "Atualizou X" some se X foi guardado no turno.
 *   3 — E4: passo de objetivo não chama o juiz de qualidade por LLM; o cheque determinístico continua bloqueando.
 *   4 — E2: o planejador escreve o aviso de início; ele sai antes do trabalho; sem aviso do planejador, nada sai.
 *   5 — E3: a etapa do agente depois da qual só há entregas recebe "responda primeiro ao pedido".
 *   6 — avisos de reinício: "por causa de", tempo fora, "nenhum pedido ficou pela metade".
 *   7 — o trace da decisão do juiz de evidência leva as afirmações não sustentadas, com segredo mascarado.
 *
 * Execução: npx ts-node src/__tests__/regression/S533_ComunicacaoEtapa1.test.ts
 */
// Antes de qualquer import (como no S445): a lista de segredos fica em cache (5 s) desde a 1ª linha de log. Um valor do
// cofre (SEGREDO_*) — mascararSegredos troca os valores conhecidos, não adivinha o que parece senha.
process.env.SEGREDO_S533 = 'hunter2-s533-valor';
import Database from 'better-sqlite3';
import { buildClassificationMessages } from '../../loop/UnifiedIntentRouter';
import { AgentLoop } from '../../loop/AgentLoop';
import { ObserverValidator, type GroundedClaim } from '../../loop/ObserverValidator';
import { MemoryManager } from '../../memory/MemoryManager';
import { EmbeddingService } from '../../memory/EmbeddingService';
import { MemoryWriteTool } from '../../tools/memory_write';
import { nomeDoNo } from '../../memory/MemoryFacade';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalPlanner } from '../../loop/GoalPlanner';
import { GoalStore } from '../../loop/GoalStore';
import { ToolRegistry } from '../../core/ToolRegistry';
import { textoDoAvisoDeInicio } from '../../loop/relatoDeProgresso';
import { ReinicioDoProcesso, type TurnoEmAndamento } from '../../core/ReinicioDoProcesso';
import { fusoLocal, quandoParaOUsuario } from '../../shared/horaLocal';
import type { Goal, PlanStep } from '../../loop/GoalTypes';
import { vereditoConclusao, vereditoPasso, tipoDaPerguntaDoMotor, orcamentoDeTeste } from './_fixtures/veredito';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}
async function quieto<T>(f: () => T | Promise<T>): Promise<T> {
    const [l, w, i] = [console.log, console.warn, console.info];
    console.log = console.warn = console.info = () => { /* silêncio */ };
    try { return await f(); } finally { console.log = l; console.warn = w; console.info = i; }
}

(globalThis as any).fetch = async () => { throw new Error('sem rede no teste'); };
const SEGREDO = process.env.SEGREDO_S533!;

const FERRAMENTA = '__s533_ferramenta__';
let execucoesDaFerramenta = 0;
ToolRegistry.register({
    name: FERRAMENTA, description: 'Ferramenta de teste que sempre dá certo.', parameters: {},
    execute: async () => { execucoesDaFerramenta++; return { success: true, output: 'conferido: 305 arquivos na pasta, playlist com 305 faixas' }; },
});

function provedor(chat: (msgs: Array<{ content?: unknown }>) => Promise<unknown>) {
    return { chatWithFallback: chat, getBudgetAuxiliar: orcamentoDeTeste, getProvider: () => undefined } as any;
}

/** Juízes do motor sempre aprovam; qualquer outra chamada devolve um texto simples. Conta as chamadas por tipo. */
function provedorQueAprova(contagem: Record<string, number>) {
    return provedor(async (msgs) => {
        const tipo = tipoDaPerguntaDoMotor(msgs) ?? 'outro';
        contagem[tipo] = (contagem[tipo] ?? 0) + 1;
        if (tipo === 'conclusao') return { status: 'success', content: vereditoConclusao(true, { summary: 'Pronto.' }) };
        if (tipo === 'passo') return { status: 'success', content: vereditoPasso('relevant') };
        if (tipo === 'qualidade') return { status: 'success', content: JSON.stringify({ estado: 'aprovado', itens: [], confianca: 0.9, motivo: '' }) };
        return { status: 'success', content: JSON.stringify({ achieved: true, summary: 'Pronto.' }) };
    });
}

function montarLoop(plano: () => Record<string, unknown>, agentLoop: unknown, providerFactory: any) {
    const db = new (Database as any)(':memory:');
    const goalStore = new GoalStore(db);
    const planner = {
        getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {},
        plan: async () => plano(),
        replan: async () => ({ steps: [], strategy: 'n/a' }),
    } as any;
    const loop = new GoalExecutionLoop(
        agentLoop as any, goalStore, planner,
        { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [], findBlockerLessons: () => '' } as any,
        ToolRegistry, providerFactory, { getDatabase: () => db } as any,
        { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as any,
    );
    return { loop, goalStore };
}

function novoGoal(store: GoalStore, userIntent: string): Goal {
    return store.create({
        sessionKey: 'test:s533', conversationId: 'conv-s533', userIntent, objective: userIntent,
        status: 'executing', currentPlan: [], attempts: [], blockers: [], toolsTried: [], strategiesTried: [],
        successCriteria: [], sentArtifacts: [], retryBudget: 3, replanBudget: 0, confidence: 0.9,
        requiresAuth: false, authorizationScope: [], expiresAt: Date.now() + 3_600_000,
    } as Omit<Goal, 'id' | 'createdAt' | 'updatedAt'>);
}

const passo = (id: string, toolName?: string): PlanStep => ({ id, description: `passo ${id}`, ...(toolName ? { toolName, toolArgs: {} } : {}), status: 'pending', fallbackSteps: [] } as PlanStep);

async function main(): Promise<void> {
    console.log('\n=== S533-1 — E1: o roteador distingue "como faço" de "faça" ===');
    {
        const sys = buildClassificationMessages('Como faço para adicionar as músicas à playlist?').find(m => m.role === 'system')?.content ?? '';
        const info = sys.split('\n').find(l => l.startsWith('- information:')) ?? '';
        const op = sys.split('\n').find(l => l.startsWith('- system_operation:')) ?? '';
        assert(/how do I/i.test(info) && /como faço para/i.test(info) && /cómo hago para/i.test(info), 'information cobre "como faço…?" nos 3 idiomas', info);
        assert(/even about the user's own services/i.test(info), 'vale também para serviços do próprio usuário', info);
        assert(/also asks you to do it/i.test(info), 'pedido para fazer junto continua sendo a categoria da ação', info);
        assert(/asks you to act \(not how to act\)/.test(op), 'system_operation é quando pedem para agir', op);
        assert(/emails, inboxes, gmail/.test(op), 'S386 preservado: checagem de e-mail continua em system_operation', op);
    }

    console.log('\n=== S533-2 — D4: recibo curto, pelo nome, sem repetição ===');
    {
        assert(nomeDoNo({ name: '  servidor   de música ' }) === '"servidor de música"', 'nomeDoNo: só o nome, espaços normalizados');
        assert(nomeDoNo({}) === '"(sem nome)"', 'nomeDoNo: sem nome declarado');
        // O caso real de 17/12, já com os textos novos do memory_write.
        const real = [
            'Guardou: "status da playlist"', 'Atualizou: "status da playlist"', 'Atualizou: "servidor de música"',
            'Atualizou: "status da playlist"', 'Atualizou: "status da playlist"', 'Guardou: "playlist Michael Jackson"',
            'Ligou "servidor de música" a "playlist Michael Jackson"',
        ];
        const r = AgentLoop.comAlteracoes('Pronto!', real, 'neste objetivo');
        const linhas = r.split('\n').filter(l => l.startsWith('• '));
        assert(linhas.length === 5, `7 alterações viram 5 linhas (foram ${linhas.length})`, r);
        assert(r.includes('Atualizou: "status da playlist" (3 vezes)'), 'as 3 atualizações iguais viram uma linha com a contagem', r);
        assert(r.includes('• Atualizou: "servidor de música"\n'), 'alteração única fica sem contagem', r);
        // Medição de 18/12: linha sem caractere de formatação sai como texto (crase virava fonte de código no Telegram).
        assert(!/`/.test(r), 'nomes comuns: o recibo sai sem crases', r);
        const comFormatacao = AgentLoop.comAlteracoes('Ok.', ['Guardou: "senha_do_wifi em *config*"', 'Guardou: "a<b"', 'Apagou: "rascunho"']);
        assert(comFormatacao.includes('• `Guardou: "senha_do_wifi em *config*"`') && comFormatacao.includes('• `Guardou: "a<b"`') && comFormatacao.includes('• Apagou: "rascunho"'),
            'só a linha com caractere de formatação continua entre crases', comFormatacao);
        assert(linhas[0].includes('Guardou: "status da playlist"') && linhas[1].includes('Atualizou: "status') && linhas[4].includes('Ligou'), 'a ordem da 1ª ocorrência é mantida', linhas);
        assert(AgentLoop.comAlteracoes('Ok.', []) === 'Ok.', 'sem alteração, sem recibo');
        const repetida = AgentLoop.comAlteracoes('Ok.', ['Atualizou: "servidor"', 'Atualizou: "servidor"', 'Apagou: "rascunho"']);
        assert(repetida.split('\n').filter(l => l.startsWith('• ')).length === 2 && repetida.includes('Atualizou: "servidor" (2 vezes)'), 'a mesma linha repetida vira uma, com a contagem', repetida);
        // Dois nós DIFERENTES de mesmo nome (o caso do S448): a contagem mostra as duas criações, nada some.
        const homonimos = AgentLoop.comAlteracoes('Ok.', ['Guardou: "Slides da aula"', 'Guardou: "Slides da aula"', 'Atualizou: "Slides da aula"']);
        assert(homonimos.includes('Guardou: "Slides da aula" (2 vezes)') && homonimos.includes('• Atualizou: "Slides da aula"'), 'nós de mesmo nome: nenhuma alteração some do recibo', homonimos);

        const db = new (Database as any)(':memory:');
        new EmbeddingService(db);
        const mm = new MemoryManager(db, 'http://mock-ollama:11434');
        const escrita = new MemoryWriteTool(mm);
        const conteudo = 'ssh vm-teste; python3 sqlite3 read-only em /home/usuario/x.db — 305 faixas';
        const criou = await quieto(() => escrita.execute({ action: 'create', id: 'n_s533', type: 'fact', name: 'playlist de teste', content: conteudo }));
        assert(criou.alteracao === 'Guardou: "playlist de teste"', 'create: recibo só com o nome', criou.alteracao);
        const atualizou = await quieto(() => escrita.execute({ action: 'update', id: 'n_s533', content: `${conteudo} (v2)` }));
        assert(atualizou.alteracao === 'Atualizou: "playlist de teste"', 'update: recibo só com o nome', atualizou.alteracao);
        assert(![criou.alteracao, atualizou.alteracao].some(a => /ssh|sqlite|home/.test(a ?? '')), 'o conteúdo interno não chega ao recibo');
    }

    console.log('\n=== S533-3 — E4: passo de objetivo sem juiz de qualidade por LLM ===');
    {
        const contagem: Record<string, number> = {};
        const obs = new ObserverValidator(provedorQueAprova(contagem), 'modelo-teste');
        const resposta = 'Conferi a pasta e a playlist: as 305 músicas já estão lá, nenhuma ficou de fora.';
        // ssh_exec: fora da lista de ferramentas que o cheque determinístico aprova sozinho — o caminho chega ao juiz.
        const ferramentas = [{ tool: 'ssh_exec', output: 'total 305 arquivos' }];
        const noPasso = await quieto(() => obs.validateResponseCommit('pedido', 'ssh_exec', 'total 305 arquivos', resposta, undefined, ferramentas, { semJuizDeQualidade: true }));
        assert((contagem.qualidade ?? 0) === 0, 'no passo de objetivo o juiz de qualidade não é chamado', contagem);
        assert(noPasso.valid && !noPasso.blocked && noPasso.juizDeQualidade === 'pulado_no_passo_de_objetivo', 'o commit passa e registra que o juiz foi pulado', noPasso);
        await quieto(() => obs.validateResponseCommit('pedido', 'ssh_exec', 'total 305 arquivos', resposta, undefined, ferramentas));
        assert(contagem.qualidade === 1, 'fora de objetivo o juiz de qualidade continua rodando', contagem);
        const falso = 'Pronto, a playlist foi atualizada com todas as músicas novas.';
        const comErro = await quieto(() => obs.validateResponseCommit('pedido', 'ssh_exec', 'Error: connection refused', falso, undefined, undefined, { semJuizDeQualidade: true }));
        assert(comErro.blocked === true, 'no passo de objetivo, sucesso afirmado sobre ferramenta com erro continua bloqueado (determinístico)', comErro);
    }

    console.log('\n=== S533-3b — no commitResponse real: a opção vai ao validador e o trace diz o que caiu ===');
    {
        const db = new (Database as any)(':memory:');
        const loop = new AgentLoop(
            { chatWithFallback: async () => ({ status: 'success', content: 'x', attempts: [] }), getProvider: () => ({ name: 'fake' }) } as any,
            { semanticSearch: async () => [], addMessage: async () => {}, getDatabase: () => db } as any,
            { languageDirective: 'pt-BR', systemPrompt: 'teste S533' } as any,
            { recordPattern: () => {}, getPatterns: () => [] } as any,
            { getSkillContextForQuery: async () => '', getAllSkills: () => [], loadAll: () => [] } as any,
            { store: () => {} } as any, { store: () => {}, getStats: () => ({}) } as any,
        );
        const opcoesVistas: unknown[] = [];
        (loop as any).observer = {
            validateResponseCommit: async (...args: unknown[]) => { opcoesVistas.push(args[6]); return { valid: true, hallucinationRisk: 0, blocked: false, validationMs: 1 }; },
            validateGrounding: async () => ({
                state: 'REJECTED', reason: 'r', elapsedMs: 1, budgetMs: 30000, budgetOrigin: 'padrao',
                claims: [
                    { claim: 'A pasta tem 305 arquivos', evidence: ['e1'], verdict: 'SUPPORTED' },
                    { claim: 'A biblioteca inteira tem 807 faixas', evidence: [], verdict: 'NOT_SUPPORTED', contradicaoApontada: true },
                ],
            }),
        };
        const registros: unknown[] = [];
        (loop as any).reflectionMemory = { record: (r: unknown) => { registros.push(r); }, findToolFailures: () => null };
        (loop as any).trySynthesizePartialResponse = async () => null;
        const trace = { id: 'trace-s533', steps: [{ type: 'tool_call', data: { tool: 'read', input: { path: 'a.md' } } }, { type: 'tool_result', data: { tool: 'read', success: true, output: 'conteúdo lido' } }] };
        const commit = async (cid: string, goalTrace?: object, resposta = 'A pasta tem 305 arquivos e a biblioteca 807 faixas.'): Promise<string[]> => {
            (loop as any).getTurnState(cid).lastToolExecution = { toolName: 'read', toolOutput: 'conteúdo lido', intent: 'x', category: 'information' };
            const linhas: string[] = [];
            const [l, w, i, e] = [console.log, console.warn, console.info, console.error];
            const outW = process.stdout.write.bind(process.stdout);
            const pega = (...a: unknown[]) => { linhas.push(a.map(String).join(' ')); };
            console.log = console.warn = console.info = console.error = pega;
            (process.stdout as any).write = (c: unknown) => { linhas.push(String(c)); return true; };
            try {
                await (loop as any).commitResponse(resposta, 'pedido', trace, cid, undefined, 0,
                    { channel: 'test', chatId: cid, ...(goalTrace ? { goalTrace } : {}) });
            } finally {
                console.log = l; console.warn = w; console.info = i; console.error = e; (process.stdout as any).write = outW;
            }
            return linhas.filter(x => x.includes('[GROUNDING-TRACE]') && x.includes('"phase":"decision"'));
        };
        // No passo de objetivo o juiz de evidência roda; na conversa ele vem desligado por padrão (S494).
        const decisao = await commit('conv-s533-a', { goalId: 'g1', stepId: 's1' });
        await commit('conv-s533-b');
        assert((opcoesVistas[0] as any)?.semJuizDeQualidade === true, 'passo de objetivo (goalTrace) pede o commit sem juiz de qualidade', opcoesVistas);
        assert((opcoesVistas[1] as any)?.semJuizDeQualidade === false, 'turno de conversa mantém o juiz de qualidade', opcoesVistas);
        await commit('conv-s533-c', { goalId: 'g1', stepId: 's2', respostaFinal: true });
        assert((opcoesVistas[2] as any)?.semJuizDeQualidade === false, 'o passo que escreve a resposta final mantém o juiz de qualidade', opcoesVistas);
        await commit('conv-s533-d', { goalId: 'g1', stepId: 's3' }, 'Vou buscar as informações atualizadas agora.');
        assert((opcoesVistas[3] as any)?.semJuizDeQualidade === false, 'passo interno que só promete a ação mantém o juiz (2º sinal da guarda de promessa)', opcoesVistas);
        // Sem veredito, nada vai à ReflectionMemory: o "aprovado" fixo do pulo não pode contar como acerto da ferramenta.
        const doQ4 = () => registros.filter((r: any) => r.pattern === 'commit_approved' || r.pattern === 'hallucination_blocked_pre_commit').length;
        const n = doQ4();
        (loop as any).observer.validateResponseCommit = async () => ({ valid: true, hallucinationRisk: 0, blocked: false, validationMs: 1, juizDeQualidade: 'pulado_no_passo_de_objetivo' });
        await commit('conv-s533-e', { goalId: 'g1', stepId: 's4' });
        assert(doQ4() === n && n === 4, 'commit sem julgamento não é registrado; os 4 julgados são', { n, depois: doQ4() });
        const linha = decisao.join('\n');
        assert(/"naoSustentadas":\[\{"afirmacao":"A biblioteca inteira tem 807 faixas","veredito":"NOT_SUPPORTED","contradicao":true\}\]/.test(linha),
            'o [GROUNDING-TRACE] da decisão diz qual afirmação não foi sustentada (e só ela)', linha.slice(0, 600));
    }

    console.log('\n=== S533-4 — E2: aviso de início escrito pelo planejador ===');
    {
        assert(textoDoAvisoDeInicio('  Vou conferir   a playlist. ') === 'Vou conferir a playlist.', 'espaços normalizados');
        assert(textoDoAvisoDeInicio('') === undefined && textoDoAvisoDeInicio(undefined) === undefined && textoDoAvisoDeInicio(42) === undefined, 'vazio ou não-texto = sem aviso (nada inventado)');
        const comSegredo = textoDoAvisoDeInicio(`Vou entrar com a senha ${SEGREDO} no servidor`) ?? '';
        assert(!comSegredo.includes(SEGREDO) && comSegredo.includes('<SEGREDO:s533>'), 'segredo do cofre mascarado no aviso', comSegredo);
        // Segredo na borda do corte (400): mascarar antes de cortar, senão o começo dele sai em claro.
        const naBorda = textoDoAvisoDeInicio(`${'a'.repeat(390)} ${SEGREDO} fim`) ?? '';
        assert(!naBorda.includes(SEGREDO.slice(0, 6)) && naBorda.length <= 400, 'segredo na borda do corte não sai pela metade', naBorda.slice(380));

        // O planejador pede o campo e o devolve (plan → parsePlanResponse).
        const prompts: string[] = [];
        const planner = new GoalPlanner(provedor(async (msgs) => {
            prompts.push(String(msgs[0]?.content ?? ''));
            return { status: 'success', content: JSON.stringify({ steps: [{ id: 'step_1', description: 'Responder', toolName: 'agentloop' }], strategy: 's', avisoDeInicio: ' Vou conferir a playlist no servidor. ' }), attempts: [] };
        }), { findBlockerLessons: () => '', findHardConstraints: () => [] } as any, async () => ({ isStub: false }) as any);
        const g0 = { id: 'g_s533', sessionKey: 'test:s533', conversationId: 'c', userIntent: 'como faço?', objective: 'como faço?', currentPlan: [], attempts: [], blockers: [], toolsTried: [], strategiesTried: [], successCriteria: [], sentArtifacts: [] } as unknown as Goal;
        const plano = await quieto(() => planner.plan(g0, ''));
        assert(prompts.some(p => p.includes('"avisoDeInicio"')), 'o prompt do plano pede o avisoDeInicio');
        assert(plano.avisoDeInicio === 'Vou conferir a playlist no servidor.', 'plan() devolve o aviso conferido', plano.avisoDeInicio);

        for (const comAviso of [true, false]) {
            const enviados: Array<{ texto: string; tipo?: string; quando: number }> = [];
            execucoesDaFerramenta = 0;
            const { loop, goalStore } = montarLoop(() => ({
                steps: [passo('stepA', FERRAMENTA)], strategy: 'teste', successCriteria: [],
                ...(comAviso ? { avisoDeInicio: 'Vou conferir as músicas e a playlist.' } : {}),
            }), {}, provedorQueAprova({}));
            loop.setAvisoAoUsuario(async (_s, texto, tipo) => { enviados.push({ texto, tipo, quando: execucoesDaFerramenta }); });
            await quieto(() => loop.executeGoal(novoGoal(goalStore, 'como faço para adicionar as músicas?'), { channel: 'test', chatId: 'u' }, undefined));
            const execucoes = execucoesDaFerramenta;
            const avisos = enviados.filter(e => e.texto === 'Vou conferir as músicas e a playlist.');
            if (comAviso) {
                assert(avisos.length === 1 && avisos[0].tipo === 'progresso', 'o aviso do planejador sai uma vez, como progresso', enviados);
                assert(avisos[0]?.quando === 0 && execucoes >= 1, 'sai antes da 1ª ferramenta rodar', { avisos, execucoes });
            } else {
                assert(enviados.length === 0, 'sem aviso do planejador, nenhuma mensagem de início', enviados);
            }
        }
    }

    console.log('\n=== S533-5 — E3: a etapa que escreve a resposta final ===');
    {
        const plano = [passo('s1', 'memory_search'), passo('s2'), passo('s3', 'send_audio')];
        assert(GoalExecutionLoop.etapaEscreveARespostaFinal(plano, plano[1]), 'agente seguido só de entrega escreve a resposta final');
        assert(!GoalExecutionLoop.etapaEscreveARespostaFinal(plano, plano[0]), 'etapa de ferramenta não');
        const meio = [passo('a'), passo('b', 'exec_command')];
        assert(!GoalExecutionLoop.etapaEscreveARespostaFinal(meio, meio[0]), 'etapa do agente com trabalho depois não');
        const ultimo = [passo('a', 'exec_command'), passo('b', 'agentloop')];
        assert(GoalExecutionLoop.etapaEscreveARespostaFinal(ultimo, ultimo[1]), 'última etapa com toolName agentloop sim');
        assert(!GoalExecutionLoop.etapaEscreveARespostaFinal(ultimo, passo('fora')), 'etapa fora do plano não');
        const d = GoalExecutionLoop.diretivaDaRespostaFinal('Como faço\n para adicionar?');
        assert(d.includes('«Como faço para adicionar?»') && /Comece respondendo/.test(d) && /comandos, consultas/.test(d), 'a diretiva traz o pedido e o que fica de fora', d);

        // No caminho real: o prompt do passo final leva a diretiva; o do passo do meio não.
        const prompts: string[] = [];
        const contextos: any[] = [];
        const agente = { process: async (_c: string, prompt: string, _u: string, ctx: any) => { prompts.push(prompt); contextos.push(ctx); return 'As 305 músicas já estão na playlist; nada a fazer à mão.'; } };
        const { loop, goalStore } = montarLoop(() => ({ steps: [passo('m1'), passo('m2', 'send_audio')], strategy: 'teste', successCriteria: [] }), agente, provedorQueAprova({}));
        await quieto(() => loop.executeGoal(novoGoal(goalStore, 'como faço para adicionar as músicas?'), { channel: 'test', chatId: 'u' }, undefined).catch(() => undefined));
        assert(prompts.length >= 1 && prompts[0].includes('[RESPOSTA AO USUÁRIO]'), 'o passo do agente antes do áudio recebe a diretiva', prompts[0]?.slice(0, 300));
        assert(contextos[0]?.goalTrace?.respostaFinal === true, 'e o goalTrace diz que é a resposta final (o juiz de qualidade roda)', contextos[0]?.goalTrace);
        const prompts2: string[] = [];
        const contextos2: any[] = [];
        const agente2 = { process: async (_c: string, prompt: string, _u: string, ctx: any) => { prompts2.push(prompt); contextos2.push(ctx); return 'Conferido.'; } };
        const m2 = montarLoop(() => ({ steps: [passo('m1'), passo('m2', FERRAMENTA)], strategy: 'teste', successCriteria: [] }), agente2, provedorQueAprova({}));
        await quieto(() => m2.loop.executeGoal(novoGoal(m2.goalStore, 'confira'), { channel: 'test', chatId: 'u' }, undefined).catch(() => undefined));
        assert(prompts2.length >= 1 && !prompts2[0].includes('[RESPOSTA AO USUÁRIO]'), 'o passo do agente com trabalho depois não recebe', prompts2[0]?.slice(0, 300));
        assert(contextos2[0]?.goalTrace && contextos2[0].goalTrace.respostaFinal === undefined, 'e o goalTrace não o marca como resposta final', contextos2[0]?.goalTrace);
    }

    console.log('\n=== S533-6 — avisos de reinício ===');
    {
        // Hora LOCAL (construtor por campos): o aviso formata na hora desta máquina; um instante fixo em -03:00 dava
        // 02:32 no CI, que roda em UTC (PR #114, 18/12/2026).
        const desligou = new Date(2026, 11, 17, 23, 32);
        const voltou = new Date(2026, 11, 17, 23, 33, 10);
        const v = ReinicioDoProcesso.avisoDeVolta(voltou, { iniciadoEm: new Date(2026, 11, 17, 20, 0), desligadoEm: desligou, motivo: 'SIGINT' }, 0);
        assert(!/\bpor o\b|\bde o\b/.test(v) && /porque recebi um pedido para desligar \(sinal SIGINT\)\./.test(v), 'sem "por o": "porque recebi um pedido para desligar (sinal SIGINT)"', v);
        // Medição de 18/12: sem parêntese dentro de parêntese, sem data no mesmo dia, o fuso uma vez, no fim.
        assert(v === '▶️ Voltei às 23:33, depois de 1 min fora. Desliguei às 23:32, porque recebi um pedido para desligar (sinal SIGINT). Nenhum pedido ficou pela metade. Horário desta máquina: ' + fusoLocal(voltou) + '.',
            'o aviso de volta inteiro, legível', v);
        assert(!/\([^()]*\(/.test(v) && (v.match(/UTC/g) ?? []).length === 1 && !/2026/.test(v), 'nenhum parêntese aninhado, fuso uma vez, sem data repetida', v);
        const outroDia = ReinicioDoProcesso.avisoDeVolta(new Date(2026, 11, 18, 8, 0), { iniciadoEm: desligou, desligadoEm: desligou, motivo: 'SIGTERM' }, 0);
        assert(/^▶️ Voltei às 08:00, depois de 8 h 28 min fora\. Desliguei em 17\/12 às 23:32, porque recebi um pedido para desligar \(sinal SIGTERM\)\./.test(outroDia), 'em outro dia, a data sem o ano', outroDia);
        assert(quandoParaOUsuario(new Date(2025, 11, 31, 23, 40), voltou) === 'em 31/12/2025 às 23:40', 'em outro ano, com o ano');
        const semMotivo = ReinicioDoProcesso.avisoDeVolta(voltou, { iniciadoEm: desligou, desligadoEm: desligou }, 0);
        assert(/\(motivo não registrado\)\./.test(semMotivo), 'sem motivo registrado, diz isso', semMotivo);
        assert(/depois de 1 min fora/.test(v), 'diz o tempo fora', v);
        assert(/Nenhum pedido ficou pela metade\./.test(v), 'diz que nada ficou pela metade', v);
        assert(/pedido para desligar \(sinal SIGINT\)/.test(v), 'S513 preservado: o sinal e o pedido', v);
        const semRegistroTexto = ReinicioDoProcesso.avisoDeVolta(voltou, { iniciadoEm: new Date(2026, 11, 17, 20, 0) }, 0);
        assert(/desligamento normal\. Tinha ligado às 20:00\./.test(semRegistroTexto) && !/\([^()]*\(/.test(semRegistroTexto), 'sem registro: quando tinha ligado, sem parêntese aninhado', semRegistroTexto);
        const comPedido = ReinicioDoProcesso.avisoDeVolta(voltou, { iniciadoEm: desligou, desligadoEm: desligou, motivo: 'SIGINT' }, 1);
        assert(!/Nenhum pedido/.test(comPedido), 'com pedido no meio, não diz que nada ficou', comPedido);
        const semRegistro = ReinicioDoProcesso.avisoDeVolta(voltou, { iniciadoEm: desligou }, 0);
        assert(!/fora\./.test(semRegistro.split('.')[0]) && !/depois de/.test(semRegistro), 'sem desligamento registrado, sem tempo fora (não adivinha)', semRegistro);
        assert(ReinicioDoProcesso.tempoFora(desligou, new Date(desligou.getTime() + 20_000)) === 'menos de 1 min', 'menos de 1 min');
        assert(ReinicioDoProcesso.tempoFora(desligou, new Date(desligou.getTime() + 125 * 60_000)) === '2 h 5 min', '2 h 5 min');
        assert(ReinicioDoProcesso.tempoFora(desligou, new Date(desligou.getTime() - 60_000)) === '', 'relógio para trás = sem duração');

        const dono = { canal: 'telegram', conversa: 'dono' };
        const semTurno = ReinicioDoProcesso.planoDoDesligamento('SIGINT', desligou, dono, []);
        assert(semTurno.length === 1 && /Nenhum pedido está em andamento\./.test(semTurno[0].texto), 'desligamento sem pedido diz que nada está em andamento', semTurno);
        const turno: TurnoEmAndamento = { correlationId: 'c1', canal: 'telegram', usuario: 'dono', conversa: 'dono', texto: 'atualize a playlist', metadata: undefined, iniciadoEm: desligou, retomadas: 0 };
        const comTurno = ReinicioDoProcesso.planoDoDesligamento('SIGINT', desligou, dono, [turno]);
        assert(comTurno.some(a => /Ficou no meio/.test(a.texto)) && !comTurno.some(a => /Nenhum pedido/.test(a.texto)), 'com pedido no meio, só o aviso do pedido', comTurno);
        const volta = ReinicioDoProcesso.planoDaVolta(voltou, dono, { iniciadoEm: desligou, desligadoEm: desligou, motivo: 'SIGINT' }, [turno]);
        assert(volta.avisos.length === 1 && !/Nenhum pedido/.test(volta.avisos[0].texto) && /Fui reiniciado/.test(volta.avisos[0].texto), 'a volta com pedido cortado não diz "nada ficou"', volta.avisos);
        assert((volta.avisos[0].texto.match(/UTC/g) ?? []).length === 1 && /pedido feito às 23:32: «atualize a playlist»/.test(volta.avisos[0].texto),
            'volta + retomada na mesma mensagem: o fuso uma vez só', volta.avisos[0].texto);
        const desligamento = ReinicioDoProcesso.planoDoDesligamento('SIGINT', desligou, dono, [turno])[0].texto;
        assert(/^⏸️ Vou desligar agora, às 23:32, porque recebi um pedido para desligar \(sinal SIGINT\)\./.test(desligamento) && /Horário desta máquina: UTC/.test(desligamento),
            'aviso de desligamento no mesmo formato', desligamento);
        const outraConversa: TurnoEmAndamento = { ...turno, correlationId: 'c2', conversa: 'outra', usuario: 'outra' };
        const soRetomada = ReinicioDoProcesso.planoDaVolta(voltou, dono, { iniciadoEm: desligou, desligadoEm: desligou, motivo: 'SIGINT' }, [outraConversa])
            .avisos.find(x => x.destino.conversa === 'outra')!.texto;
        assert(/Fui reiniciado/.test(soRetomada) && (soRetomada.match(/UTC/g) ?? []).length === 1, 'conversa só com retomada também recebe o fuso, uma vez', soRetomada);
        const fato = ReinicioDoProcesso.planoDaVolta(voltou, dono, { iniciadoEm: desligou, desligadoEm: desligou, motivo: 'SIGINT' }, [turno]).retomadas[0].texto;
        assert(!/\([^()]*\(/.test(fato) && /motivo: um pedido para desligar \(sinal SIGINT\);/.test(fato), 'o fato da retomada para o agente, sem parêntese aninhado', fato);
        // Pedido feito no painel (canal web): o aviso dele vai a outro destino; o do dono não pode dizer que nada ficou.
        const doPainel: TurnoEmAndamento = { ...turno, correlationId: 'c2', canal: 'web', conversa: 'sessao-web' };
        const voltaPainel = ReinicioDoProcesso.planoDaVolta(voltou, dono, { iniciadoEm: desligou, desligadoEm: desligou, motivo: 'SIGINT' }, [doPainel]);
        const doDono = voltaPainel.avisos.find(a => a.destino.canal === 'telegram')?.texto ?? '';
        assert(/Voltei/.test(doDono) && !/Nenhum pedido/.test(doDono), 'pedido cortado no painel: o aviso do dono não diz "nada ficou"', voltaPainel.avisos);
        const desligaPainel = ReinicioDoProcesso.planoDoDesligamento('SIGINT', desligou, dono, [doPainel]);
        assert(!desligaPainel.some(a => /Nenhum pedido/.test(a.texto)), 'pedido em andamento no painel: o desligamento não diz "nada em andamento"', desligaPainel);
    }

    console.log('\n=== S533-7 — o trace do juiz diz o que não foi sustentado ===');
    {
        const claims: GroundedClaim[] = [
            { claim: 'A pasta tem 305 arquivos', evidence: ['e1'], verdict: 'SUPPORTED' },
            { claim: `Biblioteca total: 807 faixas, senha ${SEGREDO}`, evidence: [], verdict: 'NOT_EVALUABLE' as any },
            { claim: 'A playlist tem 0 referências quebradas', evidence: ['e2'], verdict: 'NOT_SUPPORTED' as any, contradicaoApontada: true },
            { claim: 'x'.repeat(500), evidence: [], verdict: 'NOT_SUPPORTED' as any },
        ];
        const r = AgentLoop.afirmacoesNaoSustentadasParaOLog(claims);
        assert(r.length === 3 && !r.some(x => x.afirmacao.includes('305 arquivos')), 'só as não sustentadas', r);
        assert(!JSON.stringify(r).includes(SEGREDO) && r[0].afirmacao.includes('<SEGREDO:s533>'), 'segredo do cofre mascarado', r);
        assert(r[1].contradicao === true && r[0].contradicao === undefined, 'marca a contradição apontada', r);
        assert(r[2].afirmacao.length === 200, 'trecho curto (200)', r[2].afirmacao.length);
        assert(AgentLoop.afirmacoesNaoSustentadasParaOLog(claims, 1).length === 1, 'teto de itens');
    }

    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
