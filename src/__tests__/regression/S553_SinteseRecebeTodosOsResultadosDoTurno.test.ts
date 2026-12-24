/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S553 (23/12/2026): quem escreve a resposta final recebe tudo o que o turno obteve.
 *
 * Teste real numa instalação em uso: conferir uma playlist de 73 faixas contra a biblioteca do servidor de música. A comparação
 * terminou (23 faltantes), mas o turno acabou pelo limite de passos e a síntese recebia só o ÚLTIMO resultado, até 1.200
 * caracteres — o de outro comando. A resposta disse "a comparação não foi executada", o juiz reprovou e o objetivo recomeçou.
 * No mesmo turno: o que rodava na fase de entrega não ia para o registro (o juiz não via), e um texto de 307 mil caracteres que
 * acompanhou uma chamada de ferramenta entrou inteiro no histórico (contexto de 19 mil para 97 mil tokens).
 *
 *   1 — síntese: resultado do meio do turno inteiro, com a chamada que o gerou; falha marcada; ordem do turno.
 *   2 — janela pequena: tudo presente, cortado por igual e com o corte declarado, dentro do teto.
 *   3 — finalização (síntese vazia): a mesma regra.
 *   4 — fase de entrega: o que rodou ali entra no registro do turno.
 *   5 — texto junto da chamada nativa: contido e declarado; o normal passa igual; o repetitivo é descartado.
 *   6 — provedores: resultado sem a chamada no histórico vai como texto; Anthropic e OpenAI recusavam a requisição (HTTP 400).
 *
 * Execução: npx ts-node src/__tests__/regression/S553_SinteseRecebeTodosOsResultadosDoTurno.test.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { AgentLoop } from '../../loop/AgentLoop';
import { resultadoNoRastro } from '../../loop/agentLoopTypes';
import { OpenAIProvider } from '../../core/OpenAIProvider';
import { AnthropicProvider } from '../../core/AnthropicProvider';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  OK ${msg}`); passed++; }
    else { console.error(`  FALHOU: ${msg}`, detail ?? ''); failed++; }
}

type Msg = { role: string; content?: string; toolCalls?: unknown[] };
type Passo = { type: string; data: Record<string, unknown> };
const passo = (tool: string, input: unknown, output: string, success = true): Passo[] => [
    { type: 'tool_call', data: { tool, input } },
    { type: 'tool_result', data: { tool, success, ...(success ? { output } : { error: output }) } },
];

const FALTANTES = Array.from({ length: 73 }, (_, i) => `FALTA | Música inventada ${i + 1} — Banda ${i + 1}`).join('\n');
const STEPS = [
    ...passo('exec_command', { command: 'python3 compara.py' }, `TOTAL_FALTANTES=73\n${FALTANTES}`),
    ...passo('exec_command', { command: 'ls /pasta/que/nao/existe' }, 'No such file or directory', false),
    ...passo('exec_command', { command: 'echo fim' }, 'fim'),
];
const HISTORICO = [1, 2, 3].map(step => ({ step, tool: 'exec_command', input: '{}', status: step === 2 ? 'error' : 'success' }));

async function sintetizar(teto: number, respostas: string[], steps: Passo[] = STEPS, entregues: string[] = []): Promise<Msg[][]> {
    const chamadas: Msg[][] = [];
    const fake: any = Object.create((AgentLoop as any).prototype);
    fake.ts = () => 'T';
    fake.getTurnState = () => ({});
    fake.providerFactory = { tetoDeEntrada: async () => ({ chars: teto, origem: 'teste' }) };
    fake.profileRegistry = { getProfileByCategory: () => ({ category: 'execution', model: 'm', provider: 'ollama' }) };
    fake.callLLMWithFallback = async (m: Msg[]) => { chamadas.push(m); return { status: 'success', content: respostas[chamadas.length - 1] ?? '', attempts: [] }; };
    fake.commitResponse = async (t: string) => { entregues.push(t); return t; };
    fake.persistTrace = () => undefined;
    const mensagens: Msg[] = [
        { role: 'system', content: 'SISTEMA' }, { role: 'user', content: 'quais músicas faltam?' },
        ...steps.filter(s => s.type === 'tool_result').map(s => ({ role: 'tool', content: String(s.data.output ?? s.data.error) })),
    ];
    await (AgentLoop as any).prototype.runSynthesisAndFallbackPhase.call(fake, 'conv', 'quais músicas faltam?', HISTORICO, mensagens,
        '', false, '', { category: 'chat', model: 'm' }, new AbortController().signal,
        { id: 't', steps, startTime: Date.now() }, undefined, 17, 15, 0, () => undefined, true, false);
    return chamadas;
}
const ferramentas = (m: Msg[]): string[] => m.filter(x => x.role === 'tool').map(x => x.content ?? '');
const tamanho = (m: Msg[]): number => m.reduce((n, x) => n + (x.content?.length ?? 0), 0);

async function entregar(resultado: Record<string, unknown>): Promise<{ trace: { steps: Passo[] }; mensagens: Msg[]; turno: { alteracoes?: string[] } }> {
    const trace = { id: 't', steps: [] as Passo[], startTime: Date.now(), status: 'running' };
    const mensagens: Msg[] = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }];
    let n = 0;
    const fake: any = Object.create((AgentLoop as any).prototype);
    fake.ts = () => 'T';
    const turno: { alteracoes?: string[] } = {};
    fake.getTurnState = () => turno;
    fake.ferramentaDoTurno = () => ({ name: 'exec_command' });
    fake.callLLMWithFallback = async () => (n++ === 0
        ? { status: 'success', content: 'x'.repeat(50_000), toolCalls: [{ id: 'c1', name: 'exec_command', arguments: { command: 'python gera.py' } }] }
        : { status: 'success', content: '' });
    fake.proactiveRecovery = { execute: async () => ({ finalToolName: 'exec_command', finalArgs: { command: 'python gera.py' }, recovered: false, result: resultado }) };
    await (AgentLoop as any).prototype.runDeliveryGuardPhase.call(fake, 'conv',
        [{ step: 1, tool: 'write', input: '{"path":"gera.py"}', status: 'success' }], mensagens, [], { category: 'chat', model: 'm' },
        new AbortController().signal, trace, undefined, new Set<string>(), 15, 15, () => undefined);
    return { trace, mensagens, turno };
}

async function main(): Promise<void> {
    console.log('\n=== S553-0 — o que a fase de entrega muda entra no recibo do turno (S448) ===');
    {
        const ok = await entregar({ success: true, output: 'feito', alteracao: 'Guardou: "lista"' });
        assert(JSON.stringify(ok.turno.alteracoes) === JSON.stringify(['Guardou: "lista"']), 'mudança feita na entrega vai para o recibo', ok.turno);
        const ruim = await entregar({ success: false, output: '', error: 'x', alteracao: 'Guardou: "lista"' });
        assert(!ruim.turno.alteracoes?.length, 'chamada que falhou não entra no recibo', ruim.turno);
    }

    console.log('\n=== S553-1 — REPRODUÇÃO: o resultado está no meio do turno ===');
    {
        const [m] = await sintetizar(200_000, ['As 73 músicas que faltam estão listadas aqui, na ordem da playlist.']);
        const t = ferramentas(m);
        assert(t.length === 3, 'os três resultados do turno chegam à síntese', t.length);
        assert(t[0].includes(FALTANTES), 'a lista de 73 faltantes vai inteira (antes: só o último resultado, até 1.200 caracteres)');
        assert(t[0].includes('compara.py'), 'cada resultado diz de que chamada veio');
        assert(t[1].includes('FALHOU') && !t[0].includes('FALHOU') && !t[2].includes('FALHOU'), 'só o que falhou vai marcado como falha', t.map(x => x.slice(0, 60)));
        assert(t[2].includes('fim') && t[2].includes('3 de 3'), 'na ordem do turno', t[2]);
        assert(!m.some(x => /cortado para caber/.test(x.content ?? '')), 'nada é cortado quando cabe');
    }

    console.log('\n=== S553-1b — a síntese que inventa um resultado de ferramenta é pedida de novo (24/12/2026) ===');
    {
        const inventado = '[Resultado 4 de 4 — read_document]\nChamada: {"filename":"x.txt"}\nSeção 1081: linha que nenhuma ferramenta devolveu.';
        const entregues: string[] = [];
        const m = await sintetizar(200_000, [inventado, 'Faltam 73 músicas da playlist.'], STEPS, entregues);
        assert(m.length === 2 && entregues.join() === 'Faltam 73 músicas da playlist.', 'a resposta entregue é a da segunda síntese', entregues);
        const nenhuma: string[] = [];
        await sintetizar(200_000, [inventado, inventado], STEPS, nenhuma);
        assert(nenhuma.length === 1 && !nenhuma[0].includes('1081') && !nenhuma[0].includes('[Resultado'), 'inventou de novo: sai só o que se sabe que aconteceu', nenhuma);
    }

    console.log('\n=== S553-2 — janela pequena: corte por igual, declarado, dentro do teto ===');
    {
        const [m] = await sintetizar(4_000, ['Resposta parcial, com o corte dito ao usuário no texto.']);
        const t = ferramentas(m);
        assert(t.length === 3, 'nenhum resultado some', t.length);
        assert(/cortado para caber: mostrando \d+ de \d+/.test(t[0]), 'o corte do maior é declarado', t[0].slice(-120));
        assert(t[2].includes('fim') && !/cortado/.test(t[2]), 'o pequeno vai inteiro');
        assert(tamanho(m) <= 4_000, 'o prompt cabe no teto do modelo', tamanho(m));
    }

    console.log('\n=== S553-3 — finalização depois de síntese vazia ===');
    {
        const c = await sintetizar(200_000, ['', 'Resposta da finalização com as músicas que faltam.']);
        assert(c.length === 2, 'a finalização foi chamada', c.length);
        assert(ferramentas(c[1] ?? []).some(x => x.includes(FALTANTES)), 'ela também recebe todos os resultados');
        const p = await sintetizar(4_000, ['', 'Resposta da finalização com as músicas que faltam.']);
        assert(tamanho(p[1] ?? []) <= 4_000 && ferramentas(p[1] ?? []).length === 3, 'e respeita o teto', tamanho(p[1] ?? []));
    }

    console.log('\n=== S553-4 — fase de entrega entra no registro do turno ===');
    {
        const { trace, mensagens } = await entregar({ success: true, output: 'RELATORIO PRONTO' });
        const ev = (AgentLoop as any).evidencesFromTrace(trace) as Array<{ tool: string; input?: string; output: string; falhou?: true }>;
        assert(ev.length === 1 && ev[0].output === 'RELATORIO PRONTO', 'o juiz e a resposta veem o que rodou na entrega', ev);
        assert(!!ev[0]?.input?.includes('gera.py'), 'com os argumentos');
        assert((mensagens.find(x => x.role === 'assistant')?.content?.length ?? 0) < 21_000, 'o texto gigante junto da chamada não entra inteiro');
        const erro = await entregar({ success: false, output: '', error: 'script quebrou' });
        const evErro = (AgentLoop as any).evidencesFromTrace(erro.trace);
        assert(evErro.length === 1 && evErro[0].falhou === true && evErro[0].output === 'script quebrou', 'a falha entra como falha', evErro);
    }

    console.log('\n=== S553-4b — fato da entrega (ADR-007) chega à resposta final e ao juiz ===');
    {
        const FATO = 'A voz foi sintetizada por um serviço de terceiros.';
        const { trace } = await entregar({ success: true, output: 'texto falado', deliveryFacts: [FATO] });
        const [m] = await sintetizar(200_000, ['Enviei o áudio com o resumo; a voz veio de um serviço de terceiros.'], trace.steps);
        assert(ferramentas(m).some(x => x.includes('texto falado') && x.includes(FATO)), 'o fato vai junto do conteúdo', ferramentas(m));
        assert(trace.steps.some(s => s.type === 'tool_result' && s.data.output === 'texto falado'), 'no registro, o conteúdo segue separado do fato', trace.steps);
        const fonte = fs.readFileSync(path.join(__dirname, '../../loop/AgentLoop.ts'), 'utf-8');
        // Os despachos gravam por uma função só: basta que ela leve o fato e que ninguém volte a montar o registro à mão.
        const registro = resultadoNoRastro('send_audio', { success: true, output: 'texto falado', deliveryFacts: [FATO] });
        assert(JSON.stringify(registro.deliveryFacts) === JSON.stringify([FATO]), 'o registro do rastro leva o fato', registro);
        assert((fonte.match(/addStep\(trace, 'tool_result', resultadoNoRastro\(/g) ?? []).length === 5
            && (fonte.match(/addStep\(trace, 'tool_result', \{/g) ?? []).length === 1, 'os cinco despachos gravam por ela; à mão, só o envio adiado, que não tem resultado');
    }

    console.log('\n=== S553-5 — texto que acompanha a chamada nativa ===');
    {
        const conter = (t: string, capacidade = 2_359_296): string => (AgentLoop as any).textoJuntoDaChamada(t, capacidade);
        assert(conter('Vou ler o arquivo antes de comparar.') === 'Vou ler o arquivo antes de comparar.', 'texto normal passa igual');
        const variado = Array.from({ length: 40_000 }, (_, i) => `palavra${i}`).join(' ');
        const c = conter(variado);
        assert(c.length < 61_000 && c.includes(`de ${variado.length} caracteres`), 'texto gigante é cortado e o corte é dito', c.length);
        const relatorio = variado.slice(0, 12_000);
        assert(conter(relatorio) === relatorio, 'um relatório de 12 mil caracteres vai inteiro numa janela grande');
        assert(conter(relatorio, 73_728) === relatorio, 'e também na janela padrão');
        assert(conter(relatorio, 12_000).includes('mostrando 4000 de 12000'), 'numa janela pequena, o limite acompanha a janela');
        const fimRepetido = conter(relatorio + ' ' + 'vou tentar de novo '.repeat(20_000));
        assert(fimRepetido.length < 9_000 && fimRepetido.startsWith(relatorio.slice(0, 7_000)), 'repetição só no fim: fica o começo, sem a repetição', fimRepetido.length);
        const repetido = conter('vou tentar de novo '.repeat(20_000));
        assert(repetido.length < 200 && repetido.includes('descartado'), 'texto em repetição não volta ao modelo', repetido.slice(0, 80));
        const fonte = fs.readFileSync(path.join(__dirname, '../../loop/AgentLoop.ts'), 'utf-8');
        assert(/content: hasNativeToolCalls \? AgentLoop\.textoJuntoDaChamada\(/.test(fonte), 'o laço principal usa a contenção só com chamada nativa');
    }

    console.log('\n=== S553-6 — resultado sem a chamada no histórico, no corpo enviado a cada provedor ===');
    {
        const historico = [
            { role: 'system', content: 's' }, { role: 'user', content: 'u' }, { role: 'tool', content: 'ORFAO' },
            { role: 'assistant', content: '', toolCalls: [{ id: 'c9', name: 'read', arguments: {} }] }, { role: 'tool', content: 'PAREADO', tool_call_id: 'c9' },
        ] as any[];
        const real = globalThis.fetch;
        const enviar = async (provedor: { chat: (m: any[]) => Promise<unknown> }): Promise<any[]> => {
            let corpo: any = {};
            (globalThis as any).fetch = async (_u: string, init?: { body?: string }) => {
                // Anthropic consulta antes o limite de saída do modelo (sem corpo).
                if (!init?.body) return new Response(JSON.stringify({ max_tokens: 1000 }), { status: 200 });
                corpo = JSON.parse(init.body); return new Response('{}', { status: 400 });
            };
            try { await provedor.chat(historico); } catch { /* a resposta não importa: o que se confere é o corpo enviado */ } finally { globalThis.fetch = real; }
            return corpo.messages ?? [];
        };
        const oa = await enviar(new OpenAIProvider('k', 'm', 'http://127.0.0.1:9/v1') as any);
        assert(oa.some(m => m.role === 'user' && m.content === '[resultado de ferramenta]\nORFAO'), 'OpenAI: o sem chamada vai como texto', oa);
        assert(oa.filter(m => m.role === 'tool').length === 1 && oa.some(m => m.role === 'tool' && m.content === 'PAREADO' && m.tool_call_id === 'c9'), 'OpenAI: o que tem chamada segue como resultado', oa);
        const an = await enviar(new AnthropicProvider('k', 'm') as any);
        const blocos = an.flatMap(m => (Array.isArray(m.content) ? m.content : []));
        assert(an.some(m => m.role === 'user' && m.content === '[resultado de ferramenta]\nORFAO'), 'Anthropic: o sem chamada vai como texto', an);
        assert(blocos.filter(b => b.type === 'tool_result').length === 1 && blocos.some(b => b.type === 'tool_result' && b.tool_use_id === 'c9'), 'Anthropic: o que tem chamada segue como resultado', an);
    }

    console.log(`\nS553: ${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
