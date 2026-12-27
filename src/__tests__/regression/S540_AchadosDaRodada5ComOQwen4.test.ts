/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S540 (18/12/2026): os achados da rodada 5 da validação real com o Qwen4 (main f4b8b8f).
 *
 *   1 — recibo da memória: `Ligou "…" a "Infraestrutura"` — hub que o `MemoryCurator` cria. A tabela de nós do sistema
 *       (`nomeDoNo`) só tinha os da instalação. Aqui: recenseamento — todo nó de id fixo que o código cria (instalação,
 *       hubs do curador, domínios, nós protegidos) está na tabela; um nó novo do sistema sem entrada reprova.
 *   2 — N1, troca de marco: o send_document adiado do marco concluído sumia (plano zerado; os adiados só rodam no fim do
 *       objetivo). De 3 arquivos pedidos, a pessoa recebeu 1 e a resposta dizia 3. Aqui: a troca real
 *       (`runValidationAchievedPhase`) leva o envio adiado ao plano do marco novo.
 *   3 — replano: o prompt de replano não pedia `successCriteria` (10 replanos, nenhum com critério), e sem critério
 *       novo o juiz seguia recebendo os do plano abandonado ("api_request: não verificável" com o plano editando o
 *       arquivo). Aqui: o prompt de replano pede os critérios; sem critério novo, sai o não cumprido de ferramenta que
 *       o plano novo não usa.
 *   4 — N2, sucesso falso no B6: o juiz de conclusão recebia a descrição do passo e a saída ("6 arquivo(s)
 *       copiado(s)"), nunca o comando — um xcopy para uma pasta nova, com o .m3u intacto —, aprovou e escreveu "adicionei
 *       à playlist". Aqui: os argumentos de cada chamada chegam ao juiz, dividindo o orçamento com as saídas.
 *   Code-review (18/12/2026): passo do agente não tira critério por ferramenta; no limite de ciclos, envio levado não
 *       impede a validação final e sai pela conclusão normal.
 *
 * Execução: npx ts-node src/__tests__/regression/S540_AchadosDaRodada5ComOQwen4.test.ts
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { nomeDoNo, IDS_DOS_NOS_DO_SISTEMA, PROTECTED_NODE_IDS } from '../../memory/MemoryFacade';
import { DOMAIN_DEFINITIONS } from '../../memory/DomainRegistry';
import Database from 'better-sqlite3';
import { etapaDeEntrega } from '../../shared/etapaDaVez';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalStore } from '../../loop/GoalStore';
import { ToolRegistry } from '../../core/ToolRegistry';
import { AUTO_DELIVERY_CRITERION_IDS } from '../../loop/planning/ensureDeliverySuccessCriteria';
import { GoalPlanner } from '../../loop/GoalPlanner';
import type { Goal, PlanStep, SuccessCriterion } from '../../loop/GoalTypes';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  OK ${msg}`); passed++; }
    else { console.error(`  FALHOU: ${msg}`, detail ?? ''); failed++; }
}

const SRC = path.resolve(__dirname, '..', '..');

/** Todos os .ts de src/ fora dos testes. */
function fontes(dir: string): string[] {
    const saida: string[] = [];
    for (const entrada of fs.readdirSync(dir, { withFileTypes: true })) {
        const caminho = path.join(dir, entrada.name);
        if (entrada.isDirectory()) {
            if (entrada.name !== '__tests__' && entrada.name !== 'node_modules') saida.push(...fontes(caminho));
        } else if (entrada.name.endsWith('.ts')) saida.push(caminho);
    }
    return saida;
}

async function quieto<T>(f: () => Promise<T>): Promise<T> {
    const orig = { log: console.log, info: console.info, warn: console.warn, debug: console.debug };
    console.log = console.info = console.warn = console.debug = () => undefined;
    try { return await f(); } finally { Object.assign(console, orig); }
}

async function main(): Promise<void> {
    console.log('\n[1] recibo: todo nó de id fixo criado pelo sistema sai pelo que é');
    {
        const criados = new Map<string, string>();
        for (const id of PROTECTED_NODE_IDS) criados.set(id, 'PROTECTED_NODE_IDS');
        for (const d of DOMAIN_DEFINITIONS) criados.set(d.id, 'DOMAIN_DEFINITIONS');
        // Nó criado com id literal: `{ id: 'x', type: ... }` (lista da instalação, addNode) e os hubs `'ctx_…'` do curador.
        const literal = /\{\s*id:\s*'([a-z_]+)',\s*type:/g;
        const hub = /'(ctx_[a-z_]+)'/g;
        for (const arquivo of fontes(SRC)) {
            const texto = fs.readFileSync(arquivo, 'utf-8');
            const rel = path.relative(SRC, arquivo);
            for (const m of texto.matchAll(literal)) criados.set(m[1], rel);
            for (const m of texto.matchAll(hub)) criados.set(m[1], rel);
        }
        assert(criados.has('ctx_infrastructure') && criados.has('core_user') && criados.has('pref_workspace') && criados.has('domain_infra'),
            'o recenseamento acha os nós conhecidos (instalação, curador, domínios)', [...criados.keys()]);
        const faltando = [...criados].filter(([id]) => !IDS_DOS_NOS_DO_SISTEMA.has(id)).map(([id, onde]) => `${id} (${onde})`);
        assert(faltando.length === 0, 'nenhum nó do sistema fora da tabela do recibo', faltando);

        assert(nomeDoNo({ id: 'ctx_infrastructure', name: 'Infraestrutura' }, { comA: true }) === 'às anotações de infraestrutura',
            'o caso da rodada: "Infraestrutura" (hub do curador) depois de "a"', nomeDoNo({ id: 'ctx_infrastructure', name: 'Infraestrutura' }, { comA: true }));
        assert(nomeDoNo({ id: 'domain_infra', name: 'INFRA' }) === 'o assunto Infraestrutura', 'domínio: pelo assunto, não "INFRA"');
        assert(nomeDoNo({ id: 'n_1', name: 'Infraestrutura' }) === '"Infraestrutura"', 'nó da pessoa com o mesmo nome: pelo nome (tabela é por id)');
    }

    console.log('\n[2] N1: na troca de marco, o envio adiado do marco concluído continua no plano');
    {
        const db = new (Database as any)(':memory:');
        const goalStore = new GoalStore(db);
        let marcoPlanejado: string | undefined;
        const planner = {
            getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {},
            plan: async (_g: unknown, _c: unknown, _cap: unknown, marco?: string) => {
                marcoPlanejado = marco;
                return { steps: [{ id: 'm2s1', description: 'Escrever os testes', status: 'pending', fallbackSteps: [] } as PlanStep], strategy: 'marco 2' };
            },
            replan: async () => ({ steps: [], strategy: 'n/a' }),
        } as any;
        const loop = new GoalExecutionLoop(
            {} as any, goalStore, planner,
            { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [], findBlockerLessons: () => '' } as any,
            ToolRegistry, { chatWithFallback: async () => ({ status: 'error', attempts: [] }) } as any, { getDatabase: () => db } as any,
            { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as any,
        );
        (loop as any).contextualize = async () => '';
        const envioAdiado = { id: 'send_s3', description: 'Enviar estoque.py', toolName: 'send_document', toolArgs: { file_path: 'estoque/estoque.py' },
            status: 'pending', fallbackSteps: [], originStepId: 's3' } as PlanStep;
        const goal = goalStore.create({
            sessionKey: 'test:s540', conversationId: 'conv-s540', userIntent: 'sistema de estoque em 2 etapas, me envia o arquivo de cada',
            objective: 'Sistema de estoque', status: 'executing', isConstruction: true, roadmap: ['Marco 1 — código', 'Marco 2 — testes'],
            currentMilestoneIndex: 0,
            currentPlan: [{ id: 's3', description: 'Escrever estoque.py', toolName: 'write', toolArgs: {}, status: 'completed', fallbackSteps: [] } as PlanStep, envioAdiado],
            attempts: [], blockers: [], toolsTried: [], strategiesTried: [], successCriteria: [],
            sentArtifacts: [], retryBudget: 3, replanBudget: 3, confidence: 0.9, requiresAuth: false, authorizationScope: [],
            expiresAt: Date.now() + 3_600_000,
        } as Omit<Goal, 'id' | 'createdAt' | 'updatedAt'>);
        const r = await quieto<any>(() => (loop as any).runValidationAchievedPhase(
            goal, { achieved: true }, 1, 0, undefined, { saidasCompletas: [] }, { channel: 'test', chatId: 'u' }, undefined, new Set<string>(), () => {},
        ));
        const depois = goalStore.getById(goal.id)!;
        assert(r.action === 'continueLoop' && depois.currentMilestoneIndex === 1 && marcoPlanejado === 'Marco 2 — testes', 'a troca de marco aconteceu', { r: r.action, idx: depois.currentMilestoneIndex, marcoPlanejado });
        const envios = depois.currentPlan.filter(s => s.toolName === 'send_document');
        assert(envios.length === 1 && envios[0].toolArgs?.file_path === 'estoque/estoque.py' && envios[0].status === 'pending',
            'o envio adiado do marco 1 está no plano do marco 2, ainda pendente', depois.currentPlan.map(s => `${s.id}:${s.toolName}:${s.status}`));
        assert(depois.currentPlan.some(s => s.id === 'm2s1'), 'os passos do marco novo continuam no plano', depois.currentPlan.map(s => s.id));
        assert(depois.successCriteria.some(c => c.id === AUTO_DELIVERY_CRITERION_IDS.send_document),
            'o critério de entrega do marco novo cobre o envio levado', depois.successCriteria.map(c => c.id));
        // Já entregue antes da troca: não volta ao plano (1 artefato = 1 entrega).
        const goal2 = goalStore.create({ ...goal, sessionKey: 'test:s540b', currentMilestoneIndex: 0, sentArtifacts: ['estoque/estoque.py'] } as any);
        await quieto(() => (loop as any).runValidationAchievedPhase(
            goal2, { achieved: true }, 1, 0, undefined, { saidasCompletas: [] }, { channel: 'test', chatId: 'u' }, undefined, new Set<string>(), () => {},
        ));
        assert(!goalStore.getById(goal2.id)!.currentPlan.some(s => s.toolName === 'send_document'), 'arquivo já entregue: o envio não é levado');
        // Code-review: o envio levado guarda o marco de origem, e o arquivo dele não fecha o marco novo pelo atalho de disco.
        assert(envios[0].levadoDoMarco === 0, 'o envio levado guarda o marco de origem', envios[0]);
        const arquivoDoMarco1 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 's540-')), 'estoque.py');
        fs.writeFileSync(arquivoDoMarco1, '# estoque\n' + 'x = 1\n'.repeat(80));
        const comArquivo = (levadoDoMarco?: number) => ({
            ...depois, blockers: [], attempts: [],
            currentPlan: [
                { id: 'm2s1', description: 'Escrever os testes', status: 'completed', fallbackSteps: [] },
                { ...envios[0], toolArgs: { file_path: arquivoDoMarco1 }, levadoDoMarco },
            ],
            successCriteria: depois.successCriteria.map(c => ({ ...c, status: 'pending' })),
        } as unknown as Goal);
        const doMarcoAnterior = await quieto<any>(() => (loop as any).evaluateCriteria(comArquivo(0)));
        assert(doMarcoAnterior.result !== 'all_met', 'só o envio levado pendente: o atalho de disco não aprova o marco novo (vai ao juiz)', doMarcoAnterior.result);
        const doProprioMarco = await quieto<any>(() => (loop as any).evaluateCriteria(comArquivo(undefined)));
        assert(doProprioMarco.result === 'all_met', 'controle: o envio do próprio marco continua pelo atalho de disco', doProprioMarco.result);
    }

    console.log('\n[3] replano: pede critérios próprios; sem eles, sai o de ferramenta abandonada');
    {
        const prompts: string[] = [];
        const resposta = {
            steps: [{ id: 'step_1', description: 'Editar a playlist', toolName: 'edit', toolArgs: { path: 'Favoritas.m3u', oldText: 'a', newText: 'b' } }],
            strategy: 'editar o .m3u',
            successCriteria: [{ id: 'c1', description: 'A playlist foi editada', check: 'tool_succeeded', tool: 'edit' }],
        };
        const planner = new GoalPlanner(
            { chatWithFallback: async (msgs: Array<{ content?: unknown }>) => { prompts.push(msgs.map(m => String(m.content ?? '')).join('\n')); return { status: 'success', content: JSON.stringify(resposta), attempts: [] }; } } as any,
            { findBlockerLessons: () => '', findHardConstraints: () => [], buildContextHint: () => '' } as any,
            async () => ({ isStub: false }) as any,
        );
        const agora = Date.now();
        const goal = {
            id: 'g_s540', sessionKey: 'test:s540', conversationId: 'c', userIntent: 'adiciona as músicas à playlist', objective: 'Adicionar as músicas',
            status: 'replanning', currentPlan: [], attempts: [], blockers: [], toolsTried: [], strategiesTried: [], successCriteria: [],
            sentArtifacts: [], retryBudget: 3, replanBudget: 3, confidence: 0.9, requiresAuth: false, authorizationScope: [],
            createdAt: agora, updatedAt: agora, expiresAt: agora + 3_600_000,
        } as unknown as Goal;
        const replano = await quieto(() => planner.replan(goal, { kind: 'goal_incomplete', description: 'a API não respondeu', suggestedActions: [], detectedAt: agora } as any, ''));
        const doReplano = prompts.find(p => p.includes('BLOCKER ATUAL')) ?? '';
        assert(doReplano.length > 0, 'o prompt capturado é o do replano', prompts.map(p => p.slice(0, 80)));
        assert(doReplano.includes('"successCriteria": [') && doReplano.includes('CRITÉRIOS DE SUCESSO (successCriteria)'),
            'o prompt de replano pede os critérios, com as mesmas regras do plano', doReplano.slice(-3000));
        assert(doReplano.includes('os do plano anterior deixam de valer'), 'o prompt diz que os critérios são do plano novo');
        assert(replano.successCriteria?.[0]?.tool === 'edit', 'os critérios do replano chegam ao resultado', replano.successCriteria);

        const crit = (id: string, extra: Partial<SuccessCriterion>): SuccessCriterion =>
            ({ id, description: `d-${id}`, check: 'tool_succeeded', status: 'pending', ...extra } as SuccessCriterion);
        const anteriores = [
            crit('c_api', { tool: 'api_request' }),
            crit('c_api_feito', { tool: 'api_request', status: 'met' }),
            crit('c_edit', { tool: 'edit' }),
            crit('c_sem_ferramenta', { check: 'response_produced' } as Partial<SuccessCriterion>),
        ];
        const planoNovo = [{ id: 's1', description: 'Editar', toolName: 'edit', status: 'pending', fallbackSteps: [] } as unknown as PlanStep];
        const ids = GoalExecutionLoop.criteriosDoPlanoNovo(anteriores, [], 'replano', planoNovo).map(c => c.id).join(',');
        assert(ids === 'c_api_feito,c_edit,c_sem_ferramenta', 'sem critério novo: sai só o não cumprido de ferramenta que o plano novo não usa', ids);
        const comNovos = GoalExecutionLoop.criteriosDoPlanoNovo(anteriores, [crit('c1', { tool: 'edit' })], 'replano', planoNovo).map(c => c.id).join(',');
        assert(comNovos === 'c1', 'com critério novo: ficam só os novos (como antes)', comNovos);
        // Code-review: passo do agente escolhe as ferramentas ao executar — as do plano não são conhecidas, nada sai.
        const doAgente = [{ id: 's1', description: 'Edite a playlist', status: 'pending', fallbackSteps: [] } as unknown as PlanStep];
        const comAgente = GoalExecutionLoop.criteriosDoPlanoNovo(anteriores, [], 'replano', doAgente).map(c => c.id).join(',');
        assert(comAgente === 'c_api,c_api_feito,c_edit,c_sem_ferramenta', 'plano com passo do agente: nenhum critério sai por ferramenta', comAgente);
        const comAgenteNomeado = GoalExecutionLoop.criteriosDoPlanoNovo(anteriores, [], 'replano', [{ ...doAgente[0], toolName: 'agentloop' } as PlanStep, planoNovo[0]]).map(c => c.id).join(',');
        assert(comAgenteNomeado === 'c_api,c_api_feito,c_edit,c_sem_ferramenta', 'toolName "agentloop" conta como passo do agente', comAgenteNomeado);
        // O laço passa o plano que vai adotar (o final do replano, já com os envios levados; o do marco novo).
        const fonte = fs.readFileSync(path.join(SRC, 'loop', 'GoalExecutionLoop.ts'), 'utf-8');
        assert(fonte.includes("criteriosDoPlanoNovo(goal.successCriteria ?? [], planResult.successCriteria ?? [], 'replano', finalPlan)")
            && fonte.includes("criteriosDoPlanoNovo(goal.successCriteria ?? [], planResult.successCriteria ?? [], 'marco_novo', initialPlan)"),
            'replano e marco novo comparam com o plano que vão adotar');
        // Code-review: no limite de ciclos, envio adiado pendente não é passo por fazer, e o que sobrou sai pela conclusão normal.
        assert(/const allStepsDone = this\.getPendingSteps\(currentGoal\.currentPlan\)\.every\(etapaDeEntrega\);/.test(fonte)
            && etapaDeEntrega({ toolName: 'send_document' }) && etapaDeEntrega({ toolName: 'send_audio' })
            && !etapaDeEntrega({ toolName: 'exec_command' }) && !etapaDeEntrega({}),
            'limite de ciclos: envio pendente não impede a validação final');
        assert(/if \(isLastMilestone && this\.getPendingSteps\(currentGoal\.currentPlan\)\.length > 0\) \{[\s\S]{0,200}this\.runValidationAchievedPhase\(/.test(fonte),
            'limite de ciclos aprovado com envios pendentes: eles saem pelo caminho da conclusão normal');
    }

    console.log('\n[4] N2: o juiz de conclusão vê o comando de cada chamada, não só a saída');
    {
        const comando = 'xcopy /Y /I /D "sonora\\musicas\\novas" "sonora\\playlists\\Favoritas\\"';
        const goal = {
            planGeneration: 0,
            currentPlan: [{ id: 'step_4', description: 'Adicionar as músicas pelo método real descoberto', toolName: 'exec_command', status: 'completed', fallbackSteps: [] }],
            attempts: [{ planStepId: 'step_4', planGeneration: 0, toolName: 'exec_command', args: { command: comando }, result: 'success', output: '6 arquivo(s) copiado(s)', executedAt: 1 }],
        } as unknown as Goal;
        const r = GoalExecutionLoop.resultadosParaOJuiz(goal, { saidasCompletas: new Map() } as any, 20_000);
        assert(r.ferramentas.includes(JSON.stringify({ command: comando })) && r.ferramentas.includes('6 arquivo(s) copiado(s)'),
            'o comando (com o destino) e a saída chegam ao juiz', r.ferramentas);
        const semArgs = GoalExecutionLoop.resultadosParaOJuiz({ ...goal, attempts: [{ ...(goal.attempts[0] as any), args: {} }] } as unknown as Goal, { saidasCompletas: new Map() } as any, 20_000);
        assert(!semArgs.ferramentas.includes('{}'), 'chamada sem argumentos: sem "{}" no texto', semArgs.ferramentas);
        // Os argumentos contam no orçamento: argumentos grandes apertam a saída, com o corte declarado.
        const grande = { ...goal, attempts: [{ ...(goal.attempts[0] as any), args: { command: 'x'.repeat(5_000) }, output: 'y'.repeat(5_000) }] } as unknown as Goal;
        const apertado = GoalExecutionLoop.resultadosParaOJuiz(grande, { saidasCompletas: new Map() } as any, 6_000);
        assert(apertado.ferramentas.length <= 6_000 + 400 && apertado.ferramentas.includes('cortado para caber'),
            'argumentos entram no orçamento; o corte da saída é declarado', apertado.ferramentas.length);
        // Code-review: o conteúdo de um `write` é o arquivo, que o validador já lê do disco — vai só o tamanho, sem tirar
        // espaço das saídas.
        const saidaGrande = 's'.repeat(40_000);
        const comWrite = {
            ...goal,
            attempts: [
                { planStepId: 's1', planGeneration: 0, toolName: 'write', args: { path: 'relatorio.md', content: 'z'.repeat(40_000) }, result: 'success', output: 'gravado', executedAt: 1 },
                { ...(goal.attempts[0] as any), output: saidaGrande, executedAt: 2 },
            ],
        } as unknown as Goal;
        const doWrite = GoalExecutionLoop.resultadosParaOJuiz(comWrite, { saidasCompletas: new Map() } as any, 30_000);
        assert(doWrite.ferramentas.includes('[conteúdo gravado: 40000 caracteres]') && !doWrite.ferramentas.includes('z'.repeat(100))
            && doWrite.ferramentas.includes('"path":"relatorio.md"'),
            'write: vai o caminho e o tamanho do conteúdo, não o conteúdo', doWrite.ferramentas.slice(0, 300));
        assert(/cortado para caber: mostrando 2\d{4} de 40000 caracteres/.test(doWrite.ferramentas),
            'a saída grande fica com quase todo o orçamento (o conteúdo do write não disputa com ela)', doWrite.ferramentas.match(/mostrando \d+ de 40000/)?.[0]);
        // Argumento grande de outra ferramenta: argumentos e saídas dividem o orçamento, e as pequenas ficam inteiras.
        const comComandoGrande = {
            ...goal,
            attempts: [
                { planStepId: 's1', planGeneration: 0, toolName: 'exec_command', args: { command: 'w'.repeat(40_000) }, result: 'success', output: 'ok', executedAt: 1 },
                { ...(goal.attempts[0] as any), executedAt: 2 },
            ],
        } as unknown as Goal;
        const dividido = GoalExecutionLoop.resultadosParaOJuiz(comComandoGrande, { saidasCompletas: new Map() } as any, 30_000);
        assert(dividido.ferramentas.includes('6 arquivo(s) copiado(s)') && dividido.ferramentas.includes(JSON.stringify({ command: comando })),
            'argumento grande: a saída e o comando das outras chamadas continuam inteiros', dividido.ferramentas.slice(-600));
        assert(dividido.ferramentas.length <= 30_000 && /argumentos cortados para caber: mostrando \d+ de 40\d{3} caracteres/.test(dividido.ferramentas),
            'o argumento grande é cortado, com o corte declarado, dentro do orçamento', dividido.ferramentas.length);
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S540 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
