/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S529 (16/12/2026, D1 da operadora: uma resposta só, validada, em texto e em áudio)
 *
 * ORIGEM: VPS (Linux), 16/12/2026 19:21–19:58, goal_1797459698933_5z9lh ("Como ficou o navdrome?"), resposta por áudio no
 * Telegram. O agente chamou `send_audio` com um texto (1706 caracteres) e depois escreveu a resposta em texto. O juiz de
 * grounding RECUSOU o texto (2 de 16 afirmações sem base) e a resposta parcial revalidada (1199 caracteres) virou a saída
 * da etapa. Mesmo assim:
 *   - o áudio falou o texto de 1706 caracteres, que nenhum juiz viu;
 *   - a mensagem escrita foi a cópia GUARDADA do `send_audio` (o último passo do objetivo desde o 8625888), cortada em 300
 *     caracteres: terminava em "Agora, a playlist", seguida do recibo "📝 O que foi alterado".
 * Diagnóstico: docs/analises-arquiteturais/UX_TEXTO_DURANTE_OBJETIVOS_DIAGNOSTICO_2026-12-16.md (R3, R4).
 *
 * REGRESSÃO SE: a mensagem escrita voltar a sair cortada; o áudio voltar a falar o texto que o agente pôs no send_audio em
 * vez da resposta validada; o texto escrito e o falado divergirem; o plano só com send_audio deixar de ter o texto falado
 * como resposta (S462); ou o agente deixar de ser avisado de que o áudio fala a resposta final em texto.
 *
 * Fluxo real do GoalExecutionLoop (runLoop → etapa do agente → validação → entrega do áudio adiado → buildResult). O
 * AgentLoop é falso: devolve o texto que o juiz liberou e registra o áudio adiado, como o real (ver S269 para o juiz).
 *
 * Execução: npx ts-node src/__tests__/regression/S529_RespostaUnicaTextoEAudio.test.ts
 */
import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { MENSAGEM_DO_AUDIO_ADIADO } from '../../loop/AgentLoop';
import { GoalStore } from '../../loop/GoalStore';
import { sanitizePlanSteps } from '../../loop/planning/sanitizePlanSteps';
import { detectMissingRequiredArgs } from '../../loop/GoalPlanner';
import { fakeProviderFactory, makeGoal, channelContext } from './_fixtures/goalLoopHarness';
import { montarPedidoDeAprendizado, REGRA_DO_AUDIO_NA_SKILL } from '../../loop/aprendizadoDeSkills';
import { SkillLearner } from '../../loop/SkillLearner';
import { CONTENT_STUB_PATTERNS } from '../../shared/contentStubPatterns';
import * as fs from 'fs';
import * as path from 'path';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

// O texto que o agente pôs no send_audio — com o mesmo começo do caso real, cujos primeiros 300 caracteres terminam
// exatamente em "Agora, a playlist" (o nome da pessoa foi trocado por um marcador do mesmo tamanho).
const FALA_DO_AGENTE =
    'Usuário, fiz a checagem completa agora e trouxe os números confirmados, direto do servidor! 🎵\n\n' +
    'Primeiro, o essencial: o Navidrome está funcionando perfeitamente. O serviço responde no ar, o container rodando há ' +
    '26 horas, e a biblioteca inteira tem 468 faixas registradas no banco.\n\n' +
    'Agora, a playlist Internacional: das 71 faixas, 36 estão no disco. Além das 6 citadas, há mais 30 faltantes, ' +
    'somando 36 que ainda precisam ser baixadas. '.repeat(12);
// A resposta que o juiz liberou (parcial revalidada no caso real): outro texto, maior que 300 caracteres.
const RESPOSTA_VALIDADA =
    'O Navidrome está no ar: o container roda há 26 horas e a biblioteca tem 468 músicas. O download parou: nenhum processo ' +
    'do yt-dlp ativo e nenhum arquivo novo na última hora. Da playlist Internacional, 36 das 71 faixas estão no disco; ' +
    'faltam 35. A lista das faltantes ficou salva para baixar quando você pedir.\n\n' +
    '⚠️ Não consegui confirmar nas fontes a conta de faltantes que eu tinha feito antes (6 + 30), por isso não a repito aqui.';

/** AgentLoop falso, no lugar do real: registra o áudio adiado (como o real faz) e devolve o texto que o juiz liberou. */
function agenteQueRespondeEmAudio(textoDoAudio: string, respostaLiberada: string) {
    return {
        process: async (_conv: string, _prompt: string, _user: string, ctx: any) => {
            ctx?.deliveryTracking?.deferSendAudio?.({ text: textoDoAudio });
            return respostaLiberada;
        },
    } as any;
}

function montarLoop(agentLoop: any, passosDoReplano: any[] = []) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    const goalStore = new GoalStore(db);
    const loop = new GoalExecutionLoop(
        agentLoop, goalStore,
        { getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {},
            replan: async () => ({ steps: passosDoReplano.map(p => ({ ...p })), strategy: 'n/a' }) } as any,
        { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [], findToolFailures: () => '' } as any,
        ToolRegistry, fakeProviderFactory({ achieved: true, summary: 'Objetivo concluído: status verificado e resposta entregue.' }, { formatoDoMotor: true }),
        { getDatabase: () => db, semanticSearch: async () => [] } as any,
        { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as any,
    );
    return { loop, goalStore };
}

/** send_audio falso: guarda o que seria falado e devolve o texto entregue (contrato de FERRAMENTAS_DE_ENTREGA). */
function comSendAudioFalso<T>(falados: string[], corpo: () => Promise<T>, argumentos: Array<Record<string, unknown>> = []): Promise<T> {
    const original = ToolRegistry.get('send_audio');
    ToolRegistry.unregister('send_audio');
    ToolRegistry.register({
        name: 'send_audio', description: 'send_audio falso (S529)', parameters: {},
        execute: async (args: Record<string, unknown>) => {
            const texto = String(args.text ?? '');
            falados.push(texto);
            argumentos.push({ ...args });
            return { success: true, output: texto };
        },
    });
    permissionRegistry.setMode(OperationalMode.DEVELOPER, 'test-s528', true);
    return corpo().finally(() => {
        ToolRegistry.unregister('send_audio');
        if (original) ToolRegistry.register(original);
        permissionRegistry.setMode(OperationalMode.SAFE, 'test-s528-restore');
    });
}

const etapaDoAgente = (id: string) => ({ id, description: 'Responder ao usuário com o estado do servidor de música', status: 'pending', fallbackSteps: [] } as any);

async function main(): Promise<void> {
    console.log('\n=== S529 — uma resposta só, validada, em texto e em áudio ===\n');

    // Guarda do próprio caso: o corte de 300 caracteres do texto do áudio cai exatamente em "Agora, a playlist".
    assert(FALA_DO_AGENTE.slice(0, 300).endsWith('Agora, a playlist'), 'fixture: os 300 primeiros caracteres da fala terminam em "Agora, a playlist"',
        JSON.stringify(FALA_DO_AGENTE.slice(280, 300)));
    assert(RESPOSTA_VALIDADA.length > 300, `fixture: a resposta validada tem mais de 300 caracteres (${RESPOSTA_VALIDADA.length})`);

    console.log('\n--- S529.1 — caso real: o agente adia o áudio com um texto e o juiz libera outro ---');
    {
        const falados: string[] = [];
        const res: any = await comSendAudioFalso(falados, async () => {
            const { loop, goalStore } = montarLoop(agenteQueRespondeEmAudio(FALA_DO_AGENTE, RESPOSTA_VALIDADA));
            const g = makeGoal(goalStore, [etapaDoAgente('step_3')], { userIntent: 'Como ficou o navdrome?', objective: 'Estado do Navidrome' });
            return (loop as any).runLoop(g, channelContext, undefined, 0, 0);
        });
        const texto: string = res.finalOutput ?? '';
        assert(res.success === true, 'o objetivo conclui', res.finalOutput);
        assert(!texto.includes('Agora, a playlist\n') && !/Agora, a playlist\s*$/.test(texto.split('📝')[0]),
            'a mensagem escrita NÃO termina cortada em "Agora, a playlist"', texto.slice(0, 400));
        assert(texto.startsWith(RESPOSTA_VALIDADA), 'a mensagem escrita é a resposta validada, inteira', texto.slice(0, 200));
        assert(falados.length === 1, `o áudio sai uma vez (${falados.length})`, falados.map(f => f.length));
        assert(falados[0] === RESPOSTA_VALIDADA, 'o áudio fala a resposta validada, não o texto que o agente pôs no send_audio', falados[0]?.slice(0, 120));
        assert(!falados.some(f => f.includes('6 citadas')), 'a afirmação que o juiz recusou não é falada');
        assert(texto.split('\n\n📝')[0] === falados[0], 'texto escrito e texto falado são o MESMO conteúdo');
        assert(res.goal.sentArtifacts.includes('__send_audio_delivered__'), 'o áudio conta como entregue', res.goal.sentArtifacts);
    }

    console.log('\n--- S529.2 — resposta maior que 300 caracteres no fluxo com áudio: nada é cortado ---');
    {
        const longa = 'Resposta longa e validada sobre o pedido. '.repeat(40).trim();
        const falados: string[] = [];
        const res: any = await comSendAudioFalso(falados, async () => {
            const { loop, goalStore } = montarLoop(agenteQueRespondeEmAudio('Resumo curto que o agente quis falar.', longa));
            const g = makeGoal(goalStore, [etapaDoAgente('step_1')]);
            return (loop as any).runLoop(g, channelContext, undefined, 0, 0);
        });
        assert(longa.length > 1000, `fixture: ${longa.length} caracteres`);
        assert((res.finalOutput ?? '').startsWith(longa), 'mensagem escrita com a resposta inteira', (res.finalOutput ?? '').length);
        assert(falados[0] === longa, 'áudio com a resposta inteira', falados[0]?.length);
        const tentativaDoAudio = res.goal.attempts.find((a: any) => a.toolName === 'send_audio');
        assert(tentativaDoAudio?.output === longa, `a tentativa do send_audio guarda o texto entregue inteiro (${tentativaDoAudio?.output?.length})`);
    }

    console.log('\n--- S529.2b — consultas de tipos diferentes e nenhuma etapa que responda: o áudio fala a resposta redigida (23/12/2026) ---');
    {
        const PROMESSA = 'Aqui está o resultado das consultas.';
        const feito = (id: string, tool: string, output: string) => ({ passo: { id, description: id, toolName: tool, toolArgs: { q: id }, status: 'completed', fallbackSteps: [] } as any,
            tentativa: { id: `a_${id}`, planStepId: id, planGeneration: 0, toolName: tool, args: { q: id }, result: 'success', output, timestamp: 1 } as any });
        for (const [nome, feitos, esperado] of [
            ['tempo, comando e tempo', [feito('s1', 'weather', 'Curitiba: 32 °C'), feito('s2', 'exec_command', '402'), feito('s3', 'weather', 'Londrina: 31 °C')], 'Objetivo concluído: status verificado e resposta entregue.'],
            ['só um comando', [feito('s1', 'exec_command', '402')], PROMESSA],
        ] as Array<[string, Array<ReturnType<typeof feito>>, string]>) {
            const falados: string[] = [];
            const res: any = await comSendAudioFalso(falados, async () => {
                const { loop, goalStore } = montarLoop({ process: async () => 'não deveria ser chamado' });
                const g = makeGoal(goalStore, [...feitos.map(f => f.passo), { id: 'sa', description: 'Enviar áudio', toolName: 'send_audio', toolArgs: { text: PROMESSA }, status: 'pending', fallbackSteps: [] } as any], { attempts: feitos.map(f => f.tentativa) } as any);
                return (loop as any).runLoop(g, channelContext, undefined, 0, 0);
            });
            assert(falados[0] === esperado && (res.finalOutput ?? '').startsWith(esperado), `${nome}: áudio e texto`, { falados, texto: res.finalOutput });
        }
    }

    console.log('\n--- S529.3 — plano só com send_audio (S462): o texto falado é a resposta, inteiro ---');
    {
        const falado = 'Texto que o próprio passo de áudio traz, maior que trezentos caracteres. '.repeat(8).trim();
        const falados: string[] = [];
        const res: any = await comSendAudioFalso(falados, async () => {
            const { loop, goalStore } = montarLoop({ process: async () => 'não deveria ser chamado' });
            const g = makeGoal(goalStore, [{ id: 'sa', description: 'Enviar áudio', toolName: 'send_audio', toolArgs: { text: falado }, status: 'pending', fallbackSteps: [] } as any]);
            return (loop as any).runLoop(g, channelContext, undefined, 0, 0);
        });
        assert(falados[0] === falado, 'o áudio fala o texto do passo');
        assert((res.finalOutput ?? '').startsWith(falado), 'a mensagem escrita é esse texto, inteiro', (res.finalOutput ?? '').length);
        assert(!(res.finalOutput ?? '').includes('Objetivo concluído'), 'o parecer do avaliador não vira a mensagem');
    }

    console.log('\n--- S529.4 — a fonte única, isolada (respostaDoObjetivo) ---');
    {
        const base = (attempts: any[], geracao = 1) => ({ planGeneration: geracao, attempts } as any);
        assert(GoalExecutionLoop.respostaDoObjetivo(base([
            { planStepId: 'step_3', toolName: 'agentloop', result: 'success', output: 'validada', planGeneration: 1 },
            { planStepId: 'sa', toolName: 'send_audio', result: 'success', output: 'cópia do áudio', planGeneration: 1 },
        ])) === 'validada', 'a tentativa do send_audio nunca é a resposta quando há etapa aprovada');
        assert(GoalExecutionLoop.respostaDoObjetivo(base([
            { planStepId: 'step_1', toolName: 'agentloop', result: 'success', output: 'de outro plano', planGeneration: 0 },
        ])) === undefined, 'resposta de outra geração do plano não vale');
        assert(GoalExecutionLoop.respostaDoObjetivo(base([
            { planStepId: 'step_2', toolName: 'agentloop', result: 'partial', output: 'liberada pelo juiz do turno', planGeneration: 1 },
        ]), 'step_2') === 'liberada pelo juiz do turno', 'sem aprovada: a saída não reprovada da etapa que pediu o áudio');
        assert(GoalExecutionLoop.respostaDoObjetivo(base([
            { planStepId: 'step_2', toolName: 'agentloop', result: 'failure', output: 'erro', planGeneration: 1 },
        ]), 'step_2') === undefined, 'etapa reprovada não vira resposta');
        assert(GoalExecutionLoop.respostaDoObjetivo(base([
            { planStepId: 'step_2', toolName: 'agentloop', result: 'partial', output: 'parcial', planGeneration: 1 },
        ])) === undefined, 'sem aprovada e sem áudio: ausência, nunca palpite');
    }

    console.log('\n--- S529.5 — a mensagem final vem da resposta validada, não da cópia do send_audio (origem, não só o limite) ---');
    {
        const proto = GoalExecutionLoop.prototype as any;
        const fakeThis = { pickBestAvailableContent: proto.pickBestAvailableContent, gracefulDelivery: {}, goalStore: undefined };
        const goal: any = {
            id: 'g', userIntent: 'Como ficou o navdrome?', objective: 'x', planGeneration: 1, blockers: [], strategiesTried: [],
            sentArtifacts: ['__send_audio_delivered__'], createdAt: Date.now(),
            currentPlan: [{ id: 'sa', description: 'Enviar resposta em áudio ao usuário', toolName: 'send_audio', status: 'completed', originStepId: 'step_3', fallbackSteps: [] }],
            attempts: [
                { planStepId: 'step_3', toolName: 'agentloop', result: 'success', output: RESPOSTA_VALIDADA, planGeneration: 1 },
                { planStepId: 'sa', toolName: 'send_audio', result: 'success', output: FALA_DO_AGENTE.slice(0, 300), planGeneration: 1 },
            ],
        };
        const out: string = proto.buildResult.call(fakeThis, goal, true, 7, 1, 'Objetivo concluído.').finalOutput;
        assert(out.startsWith(RESPOSTA_VALIDADA), 'com a cópia do áudio cortada no histórico, a mensagem continua sendo a resposta validada', out.slice(0, 120));
    }

    console.log('\n--- S529.6 — o agente sabe que o áudio fala a resposta final em texto ---');
    {
        assert(/vai falar a sua resposta final em texto/.test(MENSAGEM_DO_AUDIO_ADIADO) && /no formato que o usuário pediu \(completa, resumo/.test(MENSAGEM_DO_AUDIO_ADIADO),
            'a mensagem do áudio adiado pede a resposta em texto no formato pedido (completa, resumo...), que é o que será falado');
        assert(!/COMPLETA/.test(MENSAGEM_DO_AUDIO_ADIADO), 'não empurra o resumo pedido para uma resposta longa ("COMPLETA" fora)');
        const fonte = fs.readFileSync(path.join(process.cwd(), 'src', 'loop', 'AgentLoop.ts'), 'utf-8');
        assert((fonte.match(/content: MENSAGEM_DO_AUDIO_ADIADO/g) ?? []).length === 2 && !fonte.includes("'[DIFERIDO] Áudio registrado para entrega após validação do objetivo. Não gere"),
            'os dois caminhos do áudio adiado (nativo e ação JSON) usam a mesma mensagem');
    }

    // ── D1 complementar (opção A, 16/12/2026): o áudio criado pelo PLANEJADOR também fala uma resposta validada ─────────
    const registro = { get: (n: string) => (['send_audio', 'weather'].includes(n) ? {} : undefined) };
    let chamadasDoClassificador = 0;
    const classificador = async () => { chamadasDoClassificador++; return { isStub: false, reason: 'teste' }; };
    const sanitizar = async (passos: any[]) => (await sanitizePlanSteps(passos.map(p => ({ ...p, toolArgs: p.toolArgs ? { ...p.toolArgs } : undefined })),
        registro, '[S529]', detectMissingRequiredArgs, classificador as any)).steps;
    const MARCA_DA_ETAPA = 'Escrever a resposta que o usuário vai receber em texto e em áudio';
    /** AgentLoop falso que distingue as etapas pelo prompt: a de conteúdo do áudio devolve `doAudio`; as demais, `outras`. */
    const agentePorEtapa = (doAudio: string, outras: string) => ({
        process: async (_c: string, prompt: string) => (prompt.includes(MARCA_DA_ETAPA) ? doAudio : outras),
    } as any);

    console.log('\n--- S529.7 — resposta completa pedida em áudio: o áudio do planejador fala a resposta completa, validada ---');
    {
        const completa = 'Resposta completa sobre o tema pedido, com todos os detalhes que o usuário quis ouvir. '.repeat(10).trim();
        const plano = await sanitizar([{ id: 'step_1', toolName: 'send_audio', description: 'Enviar áudio com a explicação completa',
            toolArgs: { text: 'Texto que o planejador escreveu na hora de planejar.' } }]);
        const falados: string[] = [];
        const res: any = await comSendAudioFalso(falados, async () => {
            const { loop, goalStore } = montarLoop(agentePorEtapa(completa, 'não deveria ser chamado'));
            return (loop as any).runLoop(makeGoal(goalStore, plano as any), channelContext, undefined, 0, 0);
        });
        assert(falados.length === 1 && falados[0] === completa, `o áudio fala a resposta completa da etapa do agente (${falados[0]?.length} chars)`, falados[0]?.slice(0, 80));
        assert((res.finalOutput ?? '').startsWith(completa), 'a mensagem escrita é a mesma resposta completa');
        assert(!falados.some(f => f.includes('planejador escreveu')), 'o texto do planejador não é falado');
    }

    console.log('\n--- S529.8 — resumo pedido em áudio: o resumo é escrito, validado e é ele nos dois canais (não a resposta longa) ---');
    {
        const longa = 'Pesquisa detalhada, longa, com dados de várias fontes sobre o assunto. '.repeat(30).trim();
        const resumo = 'Resumo: o assunto tem três pontos principais, e o mais importante é o primeiro.';
        const plano = await sanitizar([
            { id: 'step_1', description: 'Pesquisar o assunto em detalhe' },
            { id: 'step_2', toolName: 'send_audio', description: 'Enviar um resumo em áudio', toolArgs: { text: 'Resumo curto que o planejador imaginou.' } },
        ]);
        assert(plano.length === 3 && !plano[1].toolName && plano[2].toolName === 'send_audio', 'plano: pesquisa → etapa do agente que escreve o resumo → envio', plano.map((p: any) => `${p.id}:${p.toolName ?? 'agente'}`));
        assert(plano[1].description.includes('Enviar um resumo em áudio') && plano[1].description.includes('resumo'),
            'a etapa recebe a intenção do planejador (resumo) e o pedido de respeitar o formato', plano[1].description.slice(0, 160));
        assert(plano[2].toolArgs?.text === `{{${plano[1].id}.output}}`, 'o envio aponta para a etapa que escreve o conteúdo', plano[2].toolArgs);
        const falados: string[] = [];
        const res: any = await comSendAudioFalso(falados, async () => {
            const { loop, goalStore } = montarLoop(agentePorEtapa(resumo, longa));
            return (loop as any).runLoop(makeGoal(goalStore, plano as any), channelContext, undefined, 0, 0);
        });
        assert(falados[0] === resumo, 'o áudio fala o resumo validado', falados[0]?.slice(0, 80));
        assert((res.finalOutput ?? '').split('\n\n📝')[0] === resumo, 'a mensagem escrita é o mesmo resumo', (res.finalOutput ?? '').slice(0, 80));
        assert(!falados.some(f => f.includes('Pesquisa detalhada')), 'a resposta longa não substitui o resumo pedido');
        assert(!falados.some(f => f.includes('planejador imaginou')), 'o resumo que o planejador escreveu sem conferir não é falado');
    }

    console.log('\n--- S529.9 — conteúdo específico criado pelo planejador (casos reais da VPS) passa por uma etapa do agente ---');
    {
        chamadasDoClassificador = 0;
        const reais = [
            { pedido: 'ditado', text: 'Teste de voz do NewClaw, usando o Kokoro local.' },
            { pedido: 'explicação', text: 'Oi, meu amor! Você gosta muito de gelatina, né? Então hoje eu vou te explicar passo a passo como a gente faz.' },
            { pedido: 'marcador', text: 'Previsão do tempo para amanhã em Cornélio Procópio, Paraná: [inserir dados reais obtidos no passo 1]' },
        ];
        for (const r of reais) {
            const plano = await sanitizar([{ id: 'step_1', toolName: 'send_audio', description: `Enviar áudio (${r.pedido})`, toolArgs: { text: r.text } }]);
            assert(plano.length === 2 && !plano[0].toolName && plano[1].toolName === 'send_audio' && plano[1].toolArgs?.text === `{{${plano[0].id}.output}}`,
                `${r.pedido}: o texto do planejador vira rascunho de uma etapa do agente antes do envio`, plano.map((p: any) => p.toolArgs));
            assert(plano[0].description.includes(r.text) && plano[0].description.includes('ninguém conferiu'),
                `${r.pedido}: o rascunho chega inteiro à etapa, marcado como não conferido`);
        }
        assert(chamadasDoClassificador === 0, 'o texto do áudio não vai mais ao classificador de content-stub (uma chamada de LLM a menos)', chamadasDoClassificador);
        const ditado = 'Teste de voz do NewClaw, usando o Kokoro local.';
        const falados: string[] = [];
        const res: any = await comSendAudioFalso(falados, async () => {
            const plano = await sanitizar([{ id: 'step_1', toolName: 'send_audio', description: 'Enviar áudio falando a frase pedida', toolArgs: { text: ditado } }]);
            const { loop, goalStore } = montarLoop(agentePorEtapa(ditado, 'não deveria ser chamado'));
            return (loop as any).runLoop(makeGoal(goalStore, plano as any), channelContext, undefined, 0, 0);
        });
        assert(falados[0] === ditado && (res.finalOutput ?? '').startsWith(ditado), 'ditado: a frase exata pedida, escrita pela etapa do agente, nos dois canais');

        const comClima = await sanitizar([
            { id: 'step_1', toolName: 'weather', toolArgs: { city: 'Londrina' }, description: 'Consultar o clima' },
            { id: 'step_2', toolName: 'send_audio', toolArgs: { text: '{{step_1.output}}' }, description: 'Enviar a previsão em áudio' },
        ]);
        assert(comClima.length === 3 && !comClima[1].toolName, 'saída crua de ferramenta (weather) também passa por uma etapa do agente antes de ser falada', comClima.map((p: any) => p.toolName ?? 'agente'));
        const doAgente = await sanitizar([
            { id: 'step_1', description: 'Responder à pergunta' },
            { id: 'step_2', toolName: 'send_audio', toolArgs: { text: '{{step_1.output}}' }, description: 'Enviar a resposta em áudio' },
        ]);
        assert(doAgente.length === 2 && doAgente[1].toolArgs?.text === '{{step_1.output}}', 'áudio que já aponta para uma etapa do agente fica como está (sem etapa extra)');
        const deNovo = await sanitizar(comClima);
        assert(deNovo.length === comClima.length, 'idempotente: sanitizar de novo (RiskAnalyzer) não insere outra etapa', deNovo.map((p: any) => p.id));
    }

    console.log('\n--- S529.10 — reprovação e nova validação: o áudio fala só a resposta que passou no juiz ---');
    {
        const reprovada = 'Resposta com uma afirmação que as fontes não sustentam: o servidor tem 900 faixas.';
        const aprovada = 'Resposta corrigida: o servidor tem 468 faixas, como mostram as fontes.';
        let chamada = 0;
        const agente = {
            process: async (_c: string, _p: string, _u: string, ctx: any) => {
                chamada++;
                ctx?.deliveryTracking?.deferSendAudio?.({ text: chamada === 1 ? reprovada : 'Texto do áudio da segunda tentativa, nunca conferido.' });
                if (chamada === 1) {
                    return { text: 'Não consegui confirmar a resposta.', groundingBlock: { state: 'REJECTED', unconfirmedClaims: [{ claim: 'o servidor tem 900 faixas', verdict: 'NOT_SUPPORTED', trecho: '468' }] } };
                }
                return aprovada;
            },
        } as any;
        const falados: string[] = [];
        const res: any = await comSendAudioFalso(falados, async () => {
            const { loop, goalStore } = montarLoop(agente, [etapaDoAgente('step_1')]);
            return (loop as any).runLoop(makeGoal(goalStore, [etapaDoAgente('step_1')]), channelContext, undefined, 0, 0);
        });
        assert(chamada >= 2, `a resposta reprovada foi refeita (${chamada} chamadas ao agente)`);
        assert(res.goal.attempts.some((a: any) => a.result === 'failure' && /grounding_blocked/.test(a.error ?? '')), 'a reprovação do juiz ficou registrada como falha da tentativa');
        assert(falados.length === 1 && falados[0] === aprovada, 'o áudio fala a resposta que passou na nova validação', falados);
        assert(!falados.some(f => f.includes('900 faixas') || f.includes('nunca conferido')), 'nem a resposta reprovada nem o texto do agente no send_audio são falados');
        assert((res.finalOutput ?? '').startsWith(aprovada), 'a mensagem escrita é a mesma resposta aprovada');
    }

    console.log('\n--- S529.11 — identidade integral entre texto e áudio (markdown, link, emoji, aviso parcial, várias linhas) ---');
    {
        const rica = '**Situação do servidor** 🎵\n\n- Biblioteca: 468 faixas\n- Painel: https://exemplo.invalid/painel\n\n' +
            '| Item | Valor |\n|---|---|\n| Playlist | 36/71 |\n\n⚠️ Não consegui confirmar nas fontes: a data do último download.';
        const falados: string[] = [];
        const res: any = await comSendAudioFalso(falados, async () => {
            const { loop, goalStore } = montarLoop(agenteQueRespondeEmAudio('outro texto', rica));
            return (loop as any).runLoop(makeGoal(goalStore, [etapaDoAgente('step_1')]), channelContext, undefined, 0, 0);
        });
        const corpo = (res.finalOutput ?? '').split('\n\n📝')[0];
        assert(falados[0] === rica, 'o texto entregue ao send_audio é byte a byte a resposta validada');
        assert(corpo === falados[0], 'a mensagem escrita é byte a byte o mesmo texto entregue ao áudio', { corpo: corpo.length, falado: falados[0]?.length });
    }

    console.log('\n--- S529.12 — voz e TTS preservados: só o texto muda; voz e demais argumentos seguem como o agente pediu ---');
    {
        const falados: string[] = [];
        const argumentos: Array<Record<string, unknown>> = [];
        await comSendAudioFalso(falados, async () => {
            const agente = { process: async (_c: string, _p: string, _u: string, ctx: any) => {
                ctx?.deliveryTracking?.deferSendAudio?.({ text: 'texto do agente', voice: 'pf_dora' });
                return RESPOSTA_VALIDADA;
            } } as any;
            const { loop, goalStore } = montarLoop(agente);
            return (loop as any).runLoop(makeGoal(goalStore, [etapaDoAgente('step_1')]), channelContext, undefined, 0, 0);
        }, argumentos);
        assert(argumentos.length === 1 && argumentos[0].voice === 'pf_dora', 'a voz escolhida chega ao send_audio', argumentos[0]);
        assert(Object.keys(argumentos[0]).sort().join(',') === 'text,voice' && argumentos[0].text === RESPOSTA_VALIDADA,
            'nenhum argumento novo, nenhum removido: só o text troca para a resposta validada', argumentos[0]);
        const raiz = process.cwd();
        const fonteDoAudio = fs.readFileSync(path.join(raiz, 'src', 'tools', 'send_audio.ts'), 'utf-8');
        assert(/const fala = textoParaFala\(textoEscrito\);/.test(fonteDoAudio),
            'a fala continua derivada do texto escrito por textoParaFala (ADR-044) dentro do send_audio — conversão de voz não mudou de lugar');
    }

    console.log('\n--- S529.13 — resposta maior que o registro (12.000 caracteres): sai INTEIRA nos dois canais; o registro continua limitado ---');
    {
        const enorme = Array.from({ length: 200 }, (_, k) => `Linha ${String(k).padStart(3, '0')} da resposta longa e validada, com conteúdo distinto.`).join('\n');
        const falados: string[] = [];
        const res: any = await comSendAudioFalso(falados, async () => {
            const { loop, goalStore } = montarLoop(agenteQueRespondeEmAudio('texto curto do agente', enorme));
            return (loop as any).runLoop(makeGoal(goalStore, [etapaDoAgente('step_1')]), channelContext, undefined, 0, 0);
        });
        assert(enorme.length > 12000, `fixture: ${enorme.length} caracteres`);
        assert(falados[0] === enorme, `o áudio recebe a resposta inteira (${falados[0]?.length} de ${enorme.length})`);
        assert((res.finalOutput ?? '').split('\n\n📝')[0] === enorme, `a mensagem escrita é a resposta inteira (${(res.finalOutput ?? '').length})`);
        const guardada = res.goal.attempts.find((a: any) => a.toolName === 'agentloop');
        assert(guardada?.output?.length === 8000, `o registro do goal continua guardando só o começo (${guardada?.output?.length}) — armazenamento limitado, entrega inteira`);
    }

    console.log('\n--- S529.14 — sem a saída inteira (goal retomado após reinício): o corte é declarado, igual nos dois canais ---');
    {
        const inteira = 'x'.repeat(9000);
        const goal: any = { planGeneration: 0, attempts: [{ planStepId: 'step_1', toolName: 'agentloop', result: 'success', output: inteira.slice(0, 8000), planGeneration: 0 }] };
        const semEstado = GoalExecutionLoop.respostaDoObjetivo(goal) ?? '';
        assert(semEstado.startsWith(inteira.slice(0, 8000)) && /passava de 8000 caracteres/.test(semEstado), 'sem o estado da execução, a resposta cortada vem com o aviso do corte (nunca como se fosse inteira)', semEstado.slice(-140));
        const comEstado = GoalExecutionLoop.respostaDoObjetivo(goal, undefined, new Map([['0:step_1', inteira]]));
        assert(comEstado === inteira, 'com o estado da execução, a resposta inteira, sem aviso');
        const deOutra = GoalExecutionLoop.respostaDoObjetivo(goal, undefined, new Map([['0:step_1', 'y'.repeat(9000)]])) ?? '';
        assert(deOutra.startsWith('x') && /passava de/.test(deOutra), 'saída inteira de OUTRA tentativa do passo (não começa pelo trecho guardado) não é usada');
        const curta: any = { planGeneration: 0, attempts: [{ planStepId: 'step_1', toolName: 'agentloop', result: 'success', output: 'resposta curta', planGeneration: 0 }] };
        assert(GoalExecutionLoop.respostaDoObjetivo(curta) === 'resposta curta', 'resposta abaixo do limite: sem aviso nenhum');
    }

    console.log('\n--- S529.15 — a etapa que escreve o texto do áudio não é obrigada a chamar ferramenta (E2E real, 17/12) ---');
    {
        // Descrições reais da E2E com o Qwen4: "Gerar e enviar o áudio..." caía no padrão de ação observável e o agente
        // inventou `exec_command Write-Output "..."` só para cumprir a regra — parado na aprovação do modo SAFE.
        const REGRA = '[REGRA DE EXECUÇÃO]';
        const plano = await sanitizar([
            { id: 'step_1', toolName: 'send_audio', description: 'Gerar e enviar o áudio narrando EXATAMENTE a frase pedida, em português.',
                toolArgs: { text: 'Teste de voz do NewClaw, resposta unica validada.' } },
        ]);
        const prompts: string[] = [];
        const agente = { process: async (_c: string, prompt: string) => { prompts.push(prompt); return 'Teste de voz do NewClaw, resposta unica validada.'; } } as any;
        const falados: string[] = [];
        await comSendAudioFalso(falados, async () => {
            const { loop, goalStore } = montarLoop(agente);
            return (loop as any).runLoop(makeGoal(goalStore, plano as any), channelContext, undefined, 0, 0);
        });
        const daEtapa = prompts.find(p => p.includes(MARCA_DA_ETAPA)) ?? '';
        assert(daEtapa !== '' && !daEtapa.includes(REGRA), 'a etapa que escreve o texto do send_audio não recebe a regra de chamar ferramenta', daEtapa.slice(0, 200));
        assert(falados[0] === 'Teste de voz do NewClaw, resposta unica validada.', 'o ditado é falado como escrito', falados[0]);

        // Controle: uma etapa do agente que NÃO alimenta o áudio e pede ação observável continua recebendo a regra.
        const prompts2: string[] = [];
        const agente2 = { process: async (_c: string, prompt: string) => { prompts2.push(prompt); return 'Arquivos: a.txt, b.txt'; } } as any;
        const { loop: loop2, goalStore: store2 } = montarLoop(agente2);
        await (loop2 as any).runLoop(makeGoal(store2, [{ id: 'step_1', description: 'Listar os arquivos do workspace', status: 'pending' }] as any), channelContext, undefined, 0, 0);
        assert(prompts2.some(p => p.includes(REGRA)), 'etapa comum que manda listar segue com a regra (a exceção é só para quem escreve o texto do áudio)', prompts2[0]?.slice(0, 200));

        // Controle (review 17/12): etapa ESCRITA PELO PLANEJADOR que alimenta o áudio e manda listar dados — continua com a regra.
        const plano3 = await sanitizar([
            { id: 'step_1', description: 'Liste os compromissos de hoje e mostre ao usuário' },
            { id: 'step_2', toolName: 'send_audio', description: 'Enviar a lista em áudio', toolArgs: { text: '{{step_1.output}}' } },
        ]);
        assert(!(plano3 as any[]).some(s => s.escreveOTextoDoAudio), 'nenhuma etapa inserida quando o áudio já fala a saída de uma etapa do planejador');
        const prompts3: string[] = [];
        const agente3 = { process: async (_c: string, prompt: string) => { prompts3.push(prompt); return 'Reunião às 14h.'; } } as any;
        await comSendAudioFalso([], async () => {
            const { loop: loop3, goalStore: store3 } = montarLoop(agente3);
            return (loop3 as any).runLoop(makeGoal(store3, plano3 as any), channelContext, undefined, 0, 0);
        });
        assert(prompts3.some(p => p.includes(REGRA)), 'etapa do planejador que alimenta o áudio segue obrigada a mostrar ferramenta', prompts3[0]?.slice(0, 200));
        // A marca da etapa inserida sobrevive a uma nova sanitização (RiskAnalyzer sanitiza o plano ajustado de novo).
        const resanitizado = await sanitizar(plano as any);
        assert((resanitizado as any[]).filter(s => s.escreveOTextoDoAudio).length === 1, 'a marca sobrevive à nova sanitização, sem etapa duplicada', JSON.stringify(resanitizado.map((s: any) => s.id)));
    }

    // Caso real da E2E (17/12, "resumo curto em áudio"): um .mp3 entregue como documento junto do áudio.
    const RESUMO_REAL = 'A fotossíntese é como a planta fabrica alimento usando luz. A equação geral: água, gás carbônico e luz solar viram ' +
        'glicose e oxigênio. Na fase clara, nos tilacoides, a luz divide a água e gera ATP e NADPH; no ciclo de Calvin, no estroma, ' +
        'essa energia fixa o carbono e forma a glicose.';

    console.log('\n--- S529.16 — áudio + arquivo no mesmo objetivo: a mensagem é a resposta falada, não o parecer do juiz ---');
    {
        const plano = await sanitizar([{ id: 'step_1', toolName: 'send_audio', description: 'Enviar o resumo curto em áudio', toolArgs: { text: 'Resumo que o planejador imaginou.' } }]);
        const falados: string[] = [];
        const res: any = await comSendAudioFalso(falados, async () => {
            const { loop, goalStore } = montarLoop(agentePorEtapa(RESUMO_REAL, 'não deveria ser chamado'));
            return (loop as any).runLoop(makeGoal(goalStore, plano as any, { sentArtifacts: ['resumo_fotossintese.mp3'] } as any), channelContext, undefined, 0, 0);
        });
        assert(falados[0] === RESUMO_REAL, 'o áudio fala o resumo validado', falados[0]?.slice(0, 80));
        const escrito = (res.finalOutput ?? '').split('\n\n📝')[0];
        assert(escrito === falados[0], 'com um arquivo entregue junto, a mensagem escrita é o MESMO texto falado', escrito.slice(0, 120));
        assert(!escrito.includes('Objetivo concluído'), 'o parecer do juiz não vira a mensagem quando houve áudio');
    }
    {
        // Controle: arquivo SEM áudio — o parecer segue como nota que acompanha o arquivo (regra antiga intacta).
        const { loop, goalStore } = montarLoop(agentePorEtapa('não usado', 'Relatório gerado.'));
        const res: any = await (loop as any).runLoop(makeGoal(goalStore, [etapaDoAgente('step_1')], { sentArtifacts: ['relatorio.pdf'] } as any), channelContext, undefined, 0, 0);
        assert((res.finalOutput ?? '').startsWith('Objetivo concluído'), 'sem áudio, com arquivo, o parecer continua sendo a nota do arquivo', (res.finalOutput ?? '').slice(0, 80));
    }

    console.log('\n--- S529.17 — o juiz sabe que o áudio só sai depois do veredito e que ele fala a resposta julgada ---');
    {
        const plano = await sanitizar([{ id: 'step_1', toolName: 'send_audio', description: 'Enviar o resumo curto em áudio', toolArgs: { text: 'Resumo que o planejador imaginou.' } }]);
        const entradasDoJuiz: string[] = [];
        const falados: string[] = [];
        await comSendAudioFalso(falados, async () => {
            const { loop, goalStore } = montarLoop(agentePorEtapa(RESUMO_REAL, 'não usado'));
            const fabrica = (loop as any).providerFactory;
            const original = fabrica.chatWithFallback;
            fabrica.chatWithFallback = async (msgs: Array<{ content?: unknown }>, ...resto: unknown[]) => {
                entradasDoJuiz.push(msgs.map(m => String(m.content ?? '')).join('\n'));
                return original(msgs, ...resto);
            };
            return (loop as any).runLoop(makeGoal(goalStore, plano as any), channelContext, undefined, 0, 0);
        });
        const doJuiz = entradasDoJuiz.find(e => e.includes('ENTREGAS DEPOIS DESTE VEREDITO')) ?? '';
        assert(doJuiz !== '', 'a entrada do juiz de conclusão traz as entregas que vêm depois do veredito', entradasDoJuiz.length);
        assert(/send_audio — fala, palavra por palavra, a resposta final em texto que você está julgando/.test(doJuiz)
            && /a falta desse resultado não é falta de entrega/.test(doJuiz), 'o fato diz o que o áudio vai falar e que a falta do resultado não é falha');
        const semAudio: string[] = [];
        const { loop: l2, goalStore: s2 } = montarLoop(agentePorEtapa('não usado', 'Resposta só em texto.'));
        const f2 = (l2 as any).providerFactory; const o2 = f2.chatWithFallback;
        f2.chatWithFallback = async (msgs: Array<{ content?: unknown }>, ...resto: unknown[]) => { semAudio.push(msgs.map(m => String(m.content ?? '')).join('\n')); return o2(msgs, ...resto); };
        await (l2 as any).runLoop(makeGoal(s2, [etapaDoAgente('step_1')]), channelContext, undefined, 0, 0);
        assert(semAudio.length > 0 && !semAudio.some(e => e.includes('ENTREGAS DEPOIS DESTE VEREDITO')), 'sem envio pendente no plano, o bloco não aparece');

        // Review 17/12: áudio com texto literal (não veio de uma etapa) — o juiz vê o texto, e não a afirmação de que ele
        // fala a resposta julgada.
        const literal: string[] = [];
        await comSendAudioFalso([], async () => {
            const { loop: l3, goalStore: s3 } = montarLoop(agentePorEtapa('não usado', 'Resposta escrita.'));
            const f3 = (l3 as any).providerFactory; const o3 = f3.chatWithFallback;
            f3.chatWithFallback = async (msgs: Array<{ content?: unknown }>, ...resto: unknown[]) => { literal.push(msgs.map(m => String(m.content ?? '')).join('\n')); return o3(msgs, ...resto); };
            return (l3 as any).runLoop(makeGoal(s3, [etapaDoAgente('step_1'),
                { id: 'step_2', toolName: 'send_audio', description: 'Enviar áudio', toolArgs: { text: 'Texto fixo do plano.' }, status: 'pending', fallbackSteps: [] }] as any),
                channelContext, undefined, 0, 0);
        });
        const doJuiz3 = literal.find(e => e.includes('ENTREGAS DEPOIS DESTE VEREDITO')) ?? '';
        assert(doJuiz3.includes('fala este texto, escrito sem passar por você: «Texto fixo do plano.»') && !doJuiz3.includes('palavra por palavra'),
            'áudio de texto literal: o juiz recebe o texto que será falado, sem a afirmação de que é a resposta julgada', doJuiz3.slice(0, 120));
    }

    console.log('\n--- S529.19 — o áudio fala a etapa que ele referencia, não a última etapa aprovada (review 17/12) ---');
    {
        const RESUMO = 'Resumo curto pedido em áudio.';
        const RELATORIO = 'Relatório completo, longo, que vai em documento. '.repeat(5).trim();
        const agente = { process: async (_c: string, prompt: string) => (prompt.includes('[GOAL STEP] Responder ao usuário com o relatório') ? RELATORIO : RESUMO) } as any;
        const plano = [
            { id: 'step_1', description: 'Responder ao usuário com o resumo do tema', status: 'pending', fallbackSteps: [] },
            { id: 'step_2', toolName: 'send_audio', description: 'Enviar o resumo em áudio', toolArgs: { text: '{{step_1.output}}' }, status: 'pending', fallbackSteps: [] },
            { id: 'step_3', description: 'Responder ao usuário com o relatório completo', status: 'pending', fallbackSteps: [] },
        ];
        const falados: string[] = [];
        const res: any = await comSendAudioFalso(falados, async () => {
            const { loop, goalStore } = montarLoop(agente);
            return (loop as any).runLoop(makeGoal(goalStore, plano as any), channelContext, undefined, 0, 0);
        });
        assert(falados[0] === RESUMO, 'o áudio fala a saída da etapa que ele referencia ({{step_1.output}}), não a do relatório posterior', falados[0]?.slice(0, 80));
        const escrito = (res.finalOutput ?? '').split('\n\n📝')[0];
        assert(escrito === falados[0], 'a mensagem escrita é exatamente o texto falado', escrito.slice(0, 80));
    }

    console.log('\n--- S529.18 — o aprendizado de skills não ensina mais um texto à parte para o áudio ---');
    {
        // Caso real (VPS, 7 skills + 1 no Windows): "responder com send_audio", "resumo falado via send_audio", MP3 próprio.
        const pedido = montarPedidoDeAprendizado({
            pedido: 'Como ficou o navidrome? me responde em áudio', objetivo: 'checar o Navidrome e responder em áudio', plataforma: 'linux',
            trajetoria: [{ ferramenta: 'exec_command', argumentos: 'ssh://servidor-exemplo/uptime', ok: true }, { ferramenta: 'send_audio', argumentos: '{"text":"O servidor está no ar."}', ok: true }],
            skillsExistentes: [], segredos: [],
        } as any);
        assert(pedido.includes(REGRA_DO_AUDIO_NA_SKILL), 'o pedido de aprendizado leva a regra do áudio (a mesma resposta final, sem texto à parte)');
        assert(/não ensine a escrever um texto à parte para o áudio/.test(REGRA_DO_AUDIO_NA_SKILL) && /TTS por exec_command/.test(REGRA_DO_AUDIO_NA_SKILL) && /fixar uma voz/.test(REGRA_DO_AUDIO_NA_SKILL),
            'a regra cobre os três desvios vistos: texto à parte, áudio por outro caminho e voz fixa');
        const modelo = (SkillLearner as any).SKILL_DEFS.audio_request.prompt as string;
        assert(!modelo.includes('conteúdo gerado pelo assistente'), 'o modelo de áudio embutido não traz mais o exemplo copiado ao pé da letra (incidente de 05/07, S50)', modelo);
        assert(/resposta final em texto/.test(modelo) && !CONTENT_STUB_PATTERNS.some(p => p.test(modelo)), 'o modelo diz que o áudio fala a resposta final e não casa com os padrões de conteúdo-stub', modelo);
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S529 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error('S529 erro inesperado:', err); process.exit(1); });
