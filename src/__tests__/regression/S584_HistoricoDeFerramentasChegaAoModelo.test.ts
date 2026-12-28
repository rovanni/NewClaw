/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S584 (27/12/2026): o histórico de ferramentas chega inteiro ao modelo, em todo provedor
 *
 * O OllamaProvider mandava só papel, texto e imagens de cada mensagem. A chamada que o modelo fez não ia, e o resultado ia sem
 * dizer de quem era. O renderizador do gemma4 (ollama v0.40.26, model/renderers/gemma4.go) só escreve as mensagens `tool` coladas
 * numa mensagem com `tool_calls` e descarta as outras em silêncio. Medido com o gemma4 local: 0 de 32 respostas usaram o
 * resultado, o modelo pedia a mesma ferramenta de novo; com a correção, 32 de 32. Nos modelos em que o resultado aparecia (GLM,
 * DeepSeek), ele chegava sem a chamada.
 *
 * REGRESSÃO SE: (a) o corpo enviado ao Ollama, com ou sem streaming, perder `tool_calls` ou `tool_name`; (b) algum provedor mandar
 * chamada sem o resultado logo depois, ou resultado sem chamada; (c) um aviso do sistema entre os dois se perder; (d) o tamanho do
 * prompt deixar de contar as chamadas; (e) a etapa de entrega deixar uma chamada sem resposta.
 *
 * (f) Um resultado de ferramenta voltar a ir ao Ollama como mensagem do usuário quando se sabe quem o produziu: o modelo toma por
 * pedido o que uma página lida diz (medido: 20 de 20 sem a chamada, 2 de 20 com ela).
 *
 * (g) O marcador de controle que o modelo escreve no lugar da resposta (`<|tool_response>`, um token só) ser entregue ao usuário, em vez
 * de contar como resposta vazia, que é pedida de novo.
 *
 * Execução: npx ts-node src/__tests__/regression/S584_HistoricoDeFerramentasChegaAoModelo.test.ts
 */
import { OllamaProvider, paraMensagensDoOllama } from '../../core/OllamaProvider';
import { ProviderFactory } from '../../core/ProviderFactory';
import { OpenAIProvider } from '../../core/OpenAIProvider';
import { AnthropicProvider } from '../../core/AnthropicProvider';
import { converterParaGemini } from '../../core/GeminiProvider';
import { historicoDeFerramentas, caracteresDasMensagens, CHAMADA_SEM_RESULTADO, type LLMMessage } from '../../core/providerTypes';
import { prazoDoPrimeiroPedaco } from '../../core/streamVigiado';
import { computeDynamicTimeout } from '../../shared/dynamicTimeout';
import { mascararProfundo } from '../../shared/segredos';
import { AgentLoop } from '../../loop/AgentLoop';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d === undefined ? '' : JSON.stringify(d)); failed++; }
}

type Msg = Record<string, any>;

/** Um turno real do AgentLoop: duas chamadas juntas, um aviso entre os resultados, uma chamada bloqueada sem resultado. */
const turno: LLMMessage[] = [
    { role: 'system', content: 'Você é um assistente.' },
    { role: 'user', content: 'Compare as salas.' },
    { role: 'assistant', content: 'Vou ler.', toolCalls: [
        { id: 'c1', name: 'ler_sensor', arguments: { sala: 'A' } },
        { id: 'c2', name: 'ler_sensor', arguments: { sala: 'B' } },
        { id: 'c3', name: 'ler_arquivo', arguments: { path: 'x.txt' } },
    ] },
    { role: 'system', content: 'AVISO 1' },
    { role: 'tool', content: 'leitura A', tool_call_id: 'c1' },
    { role: 'system', content: 'AVISO 2' },
    { role: 'tool', content: 'leitura B', tool_call_id: 'c2' },
    { role: 'assistant', content: 'Pronto.' },
];
const orfao: LLMMessage[] = [{ role: 'user', content: 'oi' }, { role: 'tool', content: 'resultado solto' }, { role: 'tool', content: 'de outra conversa', tool_call_id: 'nao-existe' }];

/** Captura o corpo de cada requisição e responde o que o provedor sabe ler. */
async function corpoEnviado(responder: () => Response, chamar: () => Promise<unknown>): Promise<{ messages: Msg[] }> {
    const real = globalThis.fetch;
    let corpo: { messages: Msg[] } | null = null;
    globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
        if (init?.body) { const j = JSON.parse(init.body); if (j.messages) corpo = j; }
        return responder();
    }) as unknown as typeof fetch;
    try { await chamar().catch(() => undefined); } finally { globalThis.fetch = real; }
    return corpo ?? { messages: [] };
}
const respostaOllama = (): Response => new Response('{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}\n', { status: 200 });

async function main(): Promise<void> {
    console.log('\n=== S584-1 — a forma do histórico: cada chamada seguida do resultado dela ===');
    {
        const h = historicoDeFerramentas(turno);
        assert(h.map(m => m.role).join(',') === 'system,user,assistant,tool,tool,tool,system,system,assistant', 'os três resultados colados na chamada; os avisos depois deles', h.map(m => m.role));
        assert(h[3].content === 'leitura A' && h[4].content === 'leitura B', 'na ordem das chamadas', h.slice(3, 5));
        assert(h[5].content === CHAMADA_SEM_RESULTADO && h[5].tool_call_id === 'c3', 'a chamada sem resultado diz isso', h[5]);
        assert(h[6].content === 'AVISO 1' && h[7].content === 'AVISO 2', 'nenhum aviso se perde e a ordem entre eles não muda', h.slice(6, 8));
        assert(turno.length === 8 && turno[3].content === 'AVISO 1', 'a lista de quem chamou não é alterada');

        const invertido = historicoDeFerramentas([turno[2], turno[6], turno[4]]);
        assert(invertido[1].content === 'leitura A' && invertido[2].content === 'leitura B', 'resultados fora de ordem voltam à ordem das chamadas', invertido);

        const o = historicoDeFerramentas(orfao);
        assert(o.length === 3 && o.slice(1).every(m => m.role === 'user' && m.content.startsWith('[resultado de ferramenta]\n')), 'resultado sem chamada vai como texto declarado', o);
        assert(o[1].content.endsWith('resultado solto') && o[2].content.endsWith('de outra conversa'), 'com o conteúdo inteiro', o);

        const antes = historicoDeFerramentas([{ role: 'tool', content: 'cedo', tool_call_id: 'c1' }, turno[2]]);
        assert(antes[0].role === 'user' && antes[2].content === CHAMADA_SEM_RESULTADO, 'resultado que veio antes da chamada não é casado com ela', antes);

        const repetido = historicoDeFerramentas([
            { role: 'assistant', content: '', toolCalls: [{ id: 'r', name: 'a', arguments: {} }] }, { role: 'tool', content: '1º', tool_call_id: 'r' },
            { role: 'assistant', content: '', toolCalls: [{ id: 'r', name: 'b', arguments: {} }] }, { role: 'tool', content: '2º', tool_call_id: 'r' },
        ]);
        assert(repetido.map(m => m.content).join('|') === '|1º||2º', 'mesmo id em duas voltas: cada resultado fica na sua', repetido);
        const semOPrimeiro = historicoDeFerramentas([
            { role: 'assistant', content: '', toolCalls: [{ id: 'r', name: 'a', arguments: {} }] },
            { role: 'assistant', content: '', toolCalls: [{ id: 'r', name: 'b', arguments: {} }] }, { role: 'tool', content: 'de b', tool_call_id: 'r' },
        ]);
        assert(semOPrimeiro.map(m => m.content).join('|') === `|${CHAMADA_SEM_RESULTADO}||de b`, 'mesmo id, a primeira sem resultado: ela não fica com o da segunda', semOPrimeiro);
        const juntas = historicoDeFerramentas([
            { role: 'assistant', content: '', toolCalls: [{ id: 'r', name: 'a', arguments: {} }, { id: 'r', name: 'b', arguments: {} }] },
            { role: 'tool', content: 'de a', tool_call_id: 'r' }, { role: 'tool', content: 'de b', tool_call_id: 'r' },
        ]);
        assert(juntas.map(m => m.content).join('|') === '|de a|de b', 'mesmo id na mesma mensagem: um resultado para cada, na ordem', juntas);
        const simples: LLMMessage[] = [{ role: 'system', content: 's' }, { role: 'user', content: 'u', images: ['aa'] }, { role: 'assistant', content: 'r', toolCalls: [] }];
        assert(JSON.stringify(historicoDeFerramentas(simples)) === JSON.stringify(simples), 'conversa sem ferramenta sai igual');
    }

    console.log('\n=== S584-2 — o corpo que vai ao Ollama, com e sem streaming ===');
    {
        const p = new OllamaProvider('http://127.0.0.1:11434', 'modelo-de-teste');
        for (const [nome, chamar] of [
            ['com streaming', () => p.chat(turno)],
            ['sem streaming', () => p.fallbackNonStreaming(turno)],
        ] as Array<[string, () => Promise<unknown>]>) {
            const { messages } = await corpoEnviado(respostaOllama, chamar);
            const a = messages.find(m => m.role === 'assistant');
            assert(a?.tool_calls?.length === 3 && a.tool_calls[1].function.name === 'ler_sensor' && a.tool_calls[1].id === 'c2', `${nome}: a mensagem do assistente leva as chamadas`, a);
            assert(a?.tool_calls?.[0].function.arguments?.sala === 'A', `${nome}: argumentos em objeto, não em texto`, a?.tool_calls?.[0]);
            assert(a?.tool_calls?.map((t: Msg) => t.function.index).join() === '0,1,2', `${nome}: índice de cada chamada`, a?.tool_calls);
            const r = messages.filter(m => m.role === 'tool');
            assert(r.map(m => m.tool_name).join() === 'ler_sensor,ler_sensor,ler_arquivo' && r.map(m => m.tool_call_id).join() === 'c1,c2,c3', `${nome}: cada resultado diz a ferramenta e a chamada`, r);
            assert(messages.indexOf(r[0]) === messages.indexOf(a as Msg) + 1, `${nome}: o resultado vem colado na chamada`, messages.map(m => m.role));
            assert(messages.every(m => !('toolCalls' in m)), `${nome}: o nome interno do campo não vai`);
            const solto = await corpoEnviado(respostaOllama, () => (nome === 'com streaming' ? p.chat(orfao) : p.fallbackNonStreaming(orfao)));
            assert(solto.messages.length === 3 && solto.messages.every(m => m.role === 'user'), `${nome}: resultado sem chamada vai como texto`, solto.messages);
        }
        const img = paraMensagensDoOllama([{ role: 'user', content: 'veja', images: ['aa'] }]);
        assert((img[0].images as string[])[0] === 'aa' && !('tool_calls' in img[0]) && !('tool_name' in img[0]), 'mensagem comum: imagem mantida, nenhum campo de ferramenta', img[0]);
        for (const [rotulo, args] of [['lista', [1, 2]], ['texto que não é JSON', 'abc'], ['número em texto', '5'], ['null', null]] as Array<[string, unknown]>) {
            const m = paraMensagensDoOllama([{ role: 'assistant', content: '', toolCalls: [{ id: 'z', name: 'f', arguments: args as Record<string, unknown> }] }]);
            assert(JSON.stringify((m[0].tool_calls as Msg[])[0].function.arguments) === '{}', `argumentos inválidos (${rotulo}) viram objeto: o Ollama recusa a chamada com outra forma`, m[0]);
        }
    }

    console.log('\n=== S584-3 — OpenAI, Anthropic e Gemini: nenhuma chamada sem resultado, nada entre os dois ===');
    {
        const oa = await corpoEnviado(() => new Response('{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
            () => new OpenAIProvider('', 'm', 'http://127.0.0.1:8080/v1', 'local').chat(turno));
        const ia = oa.messages.findIndex(m => m.tool_calls);
        assert(ia >= 0 && oa.messages.slice(ia + 1, ia + 4).map(m => m.tool_call_id).join() === 'c1,c2,c3', 'OpenAI: os três resultados logo depois da chamada', oa.messages.map(m => m.role));
        assert(oa.messages.filter(m => /AVISO [12]/.test(String(m.content))).length === 2, 'OpenAI: os avisos seguem no histórico', oa.messages);

        const an = await corpoEnviado(() => new Response('{"id":"m","max_tokens":1000}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
            () => new AnthropicProvider('k', 'modelo-s584').chat(turno));
        const ib = an.messages.findIndex(m => Array.isArray(m.content) && m.content.some((b: Msg) => b.type === 'tool_use'));
        const seguinte = an.messages[ib + 1]?.content as Msg[] | undefined;
        assert(ib >= 0 && Array.isArray(seguinte) && seguinte.map(b => b.tool_use_id).join() === 'c1,c2,c3', 'Anthropic: um só bloco com os três resultados', seguinte);

        const g = converterParaGemini(turno);
        const ig = g.contents.findIndex(c => c.parts.some(p => 'functionCall' in p));
        const partes = g.contents[ig + 1]?.parts as Msg[];
        assert(partes?.length === 3 && partes.map(p => p.functionResponse?.name).join() === 'ler_sensor,ler_sensor,ler_arquivo', 'Gemini: três respostas para três chamadas', partes);
    }

    console.log('\n=== S584-4 — o tamanho do prompt conta as chamadas; segredo nos argumentos não sai ===');
    {
        const grande: LLMMessage[] = [{ role: 'assistant', content: '', toolCalls: [{ id: 'w', name: 'write', arguments: { content: 'x'.repeat(40_000) } }] }];
        assert(caracteresDasMensagens(grande) > 40_000 && caracteresDasMensagens([{ role: 'user', content: 'abc' }]) === 3, 'texto + chamadas', caracteresDasMensagens(grande));
        assert(prazoDoPrimeiroPedaco(grande, 'm-s584').tokensDeEntrada > 10_000, 'prazo do primeiro pedaço considera as chamadas', prazoDoPrimeiroPedaco(grande, 'm-s584'));
        assert(computeDynamicTimeout(grande).totalChars > 40_000, 'prazo dinâmico considera as chamadas');
        const m = mascararProfundo(paraMensagensDoOllama([{ role: 'assistant', content: '', toolCalls: [{ id: 'w', name: 'f', arguments: { chave: 'valor-secreto-s584' } }] }]), [{ nome: 'TESTE', valor: 'valor-secreto-s584' }] as never);
        assert(!JSON.stringify(m).includes('valor-secreto-s584'), 'o valor do cofre nos argumentos é ocultado antes de sair', m);
    }

    console.log('\n=== S584-5 — etapa de entrega: ferramenta que não existe também recebe resposta ===');
    {
        const loop = Object.create(AgentLoop.prototype) as Msg;
        const vistas: LLMMessage[][] = [];
        loop.ferramentaDoTurno = () => undefined;
        loop.callLLMWithFallback = async (msgs: LLMMessage[]) => {
            vistas.push([...msgs]);
            return vistas.length === 1
                ? { status: 'success', content: '', attempts: [], toolCalls: [{ id: 'd1', name: 'enviar_por_pombo', arguments: {} }] }
                : { status: 'success', content: 'Não consegui enviar.', attempts: [] };
        };
        const msgs: LLMMessage[] = [{ role: 'user', content: 'gere o relatório' }];
        await loop.runDeliveryGuardPhase('conv', [{ step: 1, tool: 'write', input: JSON.stringify({ path: 'tmp/relatorio.pdf' }), status: 'success' }],
            msgs, [], { model: '' }, new AbortController().signal, { id: 't', steps: [] }, undefined, new Set<string>(), 4, 1, () => undefined);
        const resposta = vistas[1]?.find(m => m.role === 'tool' && m.tool_call_id === 'd1');
        assert(vistas.length === 2 && !!resposta && resposta.content.includes('enviar_por_pombo'), 'o modelo lê que a ferramenta não existe', vistas[1]);
    }

    console.log('\n=== S584-6 — resultado sem id cuja ferramenta é conhecida: ligado à chamada, nunca como fala do usuário ===');
    {
        const json: LLMMessage[] = [
            { role: 'user', content: 'que horas abre?' }, { role: 'assistant', content: '{"action":{}}' },
            { role: 'tool', content: 'página', ferramenta: 'web_navigate' }, { role: 'system', content: 'AVISO' }, { role: 'tool', content: 'arquivo', ferramenta: 'read' },
        ];
        const j = paraMensagensDoOllama(json) as Msg[];
        assert(j.map(m => m.role).join() === 'user,assistant,tool,tool,system', 'ação em JSON: os resultados vêm colados na mensagem que pediu', j);
        assert(j[1].content === '{"action":{}}' && j[1].tool_calls.map((t: Msg) => t.function.name).join() === 'web_navigate,read', 'mensagem que não diz qual ferramenta pediu: ganha as chamadas e mantém o texto', j[1]);
        assert(j[2].tool_name === 'web_navigate' && j[3].tool_name === 'read' && j[2].tool_call_id !== j[3].tool_call_id, 'cada resultado com a sua chamada', j.slice(2, 4));
        assert(!('toolCalls' in json[1]) && !json[2].tool_call_id, 'o histórico do turno não é alterado');
        assert(j.every(m => !('ferramenta' in m)), 'o campo interno não vai no corpo');

        // Com o JSON no texto E a chamada, o gemma4 respondia vazio: o Ollama escreve o texto depois do resultado.
        const acao = (name: string, input: object) => ({ type: 'tool', name, input });
        const pede = (corpo: object, ...resultados: LLMMessage[]) => paraMensagensDoOllama([{ role: 'user', content: 'u' }, { role: 'assistant', content: '```json\n' + JSON.stringify({ thought: 'vou ler', ...corpo }) + '\n```' }, ...resultados]) as Msg[];
        const uma = pede({ action: acao('read', { path: 'a.txt' }) }, { role: 'tool', content: 'texto', ferramenta: 'read' });
        assert(uma[1].content === '' && JSON.stringify(uma[1].tool_calls.map((t: Msg) => t.function)) === '[{"index":0,"name":"read","arguments":{"path":"a.txt"}}]', 'ação em JSON: a chamada, com os argumentos, fica no lugar do texto', uma[1]);
        const lista = pede({ action: [acao('read', { path: 'a' }), acao('read', { path: 'b' }), acao('write', { path: 'c' })] },
            { role: 'tool', content: 'ra', ferramenta: 'read' }, { role: 'tool', content: 'rb', ferramenta: 'read' }, { role: 'system', content: '[NÃO EXECUTADAS] write' }, { role: 'tool', content: 'extra', ferramenta: 'read' });
        assert(lista.map(m => m.role).join() === 'user,assistant,tool,tool,tool,tool,system' && lista[1].tool_calls.map((t: Msg) => t.function.arguments.path ?? '-').join() === 'a,b,c,-', 'lista de ações: todas as pedidas viram chamadas, na ordem', lista);
        assert(lista.slice(2, 6).map(m => m.content).join('|') === `ra|rb|${CHAMADA_SEM_RESULTADO}|extra` && new Set(lista.slice(2, 6).map(m => m.tool_call_id)).size === 4, 'cada resultado na sua chamada; a que não rodou diz que não tem resultado', lista.slice(2, 6));
        const trocada = pede({ action: acao('read', { path: 'a' }) }, { role: 'tool', content: 'x1', ferramenta: 'outra' }, { role: 'tool', content: 'x2', ferramenta: 'outra' });
        assert(trocada[1].tool_calls.map((t: Msg) => t.function.name).join() === 'read,outra,outra' && trocada.slice(2).map(m => m.content).join('|') === `${CHAMADA_SEM_RESULTADO}|x1|x2`, 'resultado de ferramenta que o JSON não pediu: chamada própria, nunca a de outro', trocada);
        const comThink = paraMensagensDoOllama([{ role: 'assistant', content: '<think>vou usar {path</think>' + JSON.stringify({ thought: 't', action: acao('read', { path: 'a' }) }) }, { role: 'tool', content: 'r', ferramenta: 'read' }]) as Msg[];
        assert(comThink[0].content === '' && comThink[0].tool_calls.length === 1 && comThink[0].tool_calls[0].function.arguments.path === 'a', 'raciocínio em <think> antes da ação: lida como o AgentLoop lê', comThink[0]);
        const semResultado = pede({ action: acao('read', { path: 'a' }) }, { role: 'system', content: 'AVISO' });
        assert(!semResultado[1].tool_calls && semResultado[1].content.includes('"read"'), 'ação sem resultado nenhum: o texto fica como o modelo escreveu', semResultado[1]);
        const doisModos = paraMensagensDoOllama([{ role: 'assistant', content: JSON.stringify({ thought: 't', action: acao('read', { path: 'a' }) }), toolCalls: [{ id: 'n1', name: 'read', arguments: { path: 'a' } }] }, { role: 'tool', content: 'r', tool_call_id: 'n1' }]) as Msg[];
        assert(doisModos[0].content === '' && doisModos[0].tool_calls.length === 1, 'chamada nativa com o mesmo pedido em JSON no texto: só a chamada', doisModos[0]);
        const comTexto = paraMensagensDoOllama([{ role: 'assistant', content: 'Vou ler o arquivo.', toolCalls: [{ id: 'n1', name: 'read', arguments: {} }] }, { role: 'tool', content: 'r', tool_call_id: 'n1' }]) as Msg[];
        assert(comTexto[0].content === 'Vou ler o arquivo.', 'texto comum junto da chamada fica', comTexto[0]);

        const s = paraMensagensDoOllama([{ role: 'user', content: 'u' }, { role: 'tool', content: 'r1', ferramenta: 'a' }, { role: 'tool', content: 'r2', ferramenta: 'b' }, { role: 'system', content: 'SÍNTESE' }]) as Msg[];
        assert(s.map(m => m.role).join() === 'user,assistant,tool,tool,system' && s[1].tool_calls.length === 2, 'síntese: uma mensagem só com as chamadas, depois os resultados', s);

        const outro = paraMensagensDoOllama([{ role: 'assistant', content: 'resposta antiga' }, { role: 'user', content: 'novo pedido' }, { role: 'tool', content: 'r', ferramenta: 'a' }]) as Msg[];
        assert(!outro[0].tool_calls && outro[2].tool_calls.length === 1, 'a resposta de um pedido anterior não ganha a chamada deste', outro);
        const nativo = paraMensagensDoOllama([...turno.slice(0, 7), { role: 'tool', content: 'r', ferramenta: 'a' }]) as Msg[];
        assert(nativo.find(m => m.role === 'assistant')?.tool_calls.length === 3, 'mensagem com chamadas nativas fica como o modelo a fez', nativo);

        const oa = await corpoEnviado(() => new Response('{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
            () => new OpenAIProvider('', 'm', 'http://127.0.0.1:8080/v1', 'local').chat(json));
        assert(oa.messages.length === 5 && oa.messages.every(m => !('ferramenta' in m)), 'OpenAI: segue como texto declarado, sem o campo interno', oa.messages);
    }

    console.log('\n=== S584-7 — o AgentLoop diz de qual ferramenta veio cada resultado ===');
    {
        const loop = Object.create(AgentLoop.prototype) as Msg;
        loop.getTurnState = () => ({});
        loop.textoQueFechaOTurno = () => null;
        loop.dispatchSingleJsonAction = async (d: Msg) => {
            msgs.push({ role: 'system', content: 'aviso' }, { role: 'tool', content: `saída de ${d.action.name}` });
            return { action: 'continueLoop' };
        };
        const msgs: LLMMessage[] = [{ role: 'user', content: 'u' }, { role: 'tool', content: 'de antes' }];
        const acoes = [{ type: 'tool', name: 'list_workspace', input: {} }, { type: 'tool', name: 'read', input: {} }];
        const args: unknown[] = Array(24).fill(undefined);
        args[0] = { actions: acoes }; args[7] = new AbortController().signal; args[15] = msgs;
        await loop.runJsonActionDispatch(...args);
        assert(msgs.filter(m => m.role === 'tool').map(m => m.ferramenta ?? '-').join() === '-,list_workspace,read', 'ação em JSON: cada resultado novo leva o nome da ferramenta pedida', msgs);

        const sintese = (AgentLoop as unknown as { resultadosParaSintese(t: unknown, m: LLMMessage[], n: number): LLMMessage[] }).resultadosParaSintese(
            { steps: [{ type: 'tool_call', data: { tool: 'web_search', input: { q: 'x' } } }, { type: 'tool_result', data: { tool: 'web_search', success: true, output: 'achado' } }] }, [], 100_000);
        assert(sintese.length === 1 && sintese[0].ferramenta === 'web_search' && sintese[0].content.includes('achado'), 'síntese: o resultado leva o nome da ferramenta', sintese);
    }

    console.log('\n=== S584-8 — marcador de controle no lugar da resposta é resposta vazia ===');
    {
        // Cada chamada recebe o próximo texto do roteiro; devolve o que chegou a quem pediu e quantas chamadas houve.
        const pedir = async (roteiro: Array<[string, number, string?]>): Promise<{ content: string; chamadas: number }> => {
            const real = globalThis.fetch;
            let chamadas = 0;
            globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
                if (!String(url).endsWith('/api/chat')) return new Response('{}', { status: 200 });
                const [content, eval_count, thinking] = roteiro[Math.min(chamadas++, roteiro.length - 1)];
                const fim = { done: true, done_reason: 'stop', eval_count };
                // Por streaming o Ollama manda o raciocínio e o texto em pedaços separados; sem streaming, juntos.
                const linhas = JSON.parse(init?.body ?? '{}').stream === false ? [{ message: { role: 'assistant', content, thinking }, ...fim }]
                    : [...(thinking ? [{ message: { role: 'assistant', content: '', thinking } }] : []), { message: { role: 'assistant', content } }, { message: { role: 'assistant', content: '' }, ...fim }];
                return new Response(linhas.map(l => JSON.stringify(l) + '\n').join(''), { status: 200 });
            }) as unknown as typeof fetch;
            try {
                const pf = new ProviderFactory({ defaultProvider: 'ollama', ollamaUrl: 'http://127.0.0.1:11434', ollamaModel: 'm' } as unknown as ConstructorParameters<typeof ProviderFactory>[0]);
                const r = await pf.chatWithFallback([{ role: 'user', content: 'oi' }], undefined, 'ollama');
                return { content: r.content, chamadas };
            } finally { globalThis.fetch = real; }
        };
        for (const marcador of ['<|tool_response>', '<|im_end|>', '<tool_call|>', ' <|im_end|>\n<|im_end|> ']) {
            const r = await pedir([[marcador, 1], ['Marina.', 3]]);
            assert(r.content === 'Marina.' && r.chamadas === 2, `${JSON.stringify(marcador)} sozinho: a resposta é pedida de novo`, r);
        }
        const sempre = await pedir([['<|tool_response>', 1]]);
        assert(!sempre.content.includes('tool_response') && sempre.chamadas === 3, 'só marcador em todas, com e sem streaming: nunca é entregue', sempre);
        const pensou = await pedir([['<|tool_response>', 301, 'preciso ler o arquivo'], ['Marina.', 3]]);
        assert(pensou.content === 'Marina.' && pensou.chamadas === 2, 'depois do raciocínio, que entra na contagem: pedida de novo', pensou);
        const semprePensou = await pedir([['<|tool_response>', 301, 'preciso ler o arquivo']]);
        assert(!/tool_response|preciso ler/.test(semprePensou.content) && semprePensou.chamadas === 3, 'nem o marcador nem o raciocínio são entregues no lugar da resposta', semprePensou);
        const soPensou = await pedir([['', 9, 'A responsável é Marina.']]);
        assert(soPensou.content === 'A responsável é Marina.', 'modelo que responde no campo do raciocínio segue valendo', soPensou);
        for (const [texto, tokens] of [['O marcador é <|im_end|>.', 9], ['<|im_end|>', 7], ['<b>', 1], ['<|', 1]] as Array<[string, number]>) {
            const r = await pedir([[texto, tokens]]);
            assert(r.content === texto && r.chamadas === 1, `${JSON.stringify(texto)} (${tokens} tokens) é resposta`, r);
        }
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S584 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error('S584 erro inesperado:', err); process.exit(1); });
