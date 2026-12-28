/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S550 (`action` em lista: executa as ferramentas e nunca entrega o JSON do protocolo)
 *
 * Origem: VPS, 23/12/2026. Um pedido simples pelo Telegram recebeu como resposta o JSON interno do protocolo. O modelo devolveu
 * `"action": [ {"type":"tool",…}, {"type":"tool",…} ]` (uma LISTA) em quatro passos seguidos. O leitor só conhecia o objeto:
 *  - nada foi executado e o modelo não foi avisado (o passo virava "planning", registrado como sucesso);
 *  - o JSON cru virou `lastBestContent` e saiu como resposta quando os passos acabaram.
 *
 * O que é real aqui: o turno inteiro do AgentLoop (`process` → `runWithTools`), a FSM, o ProtocolParser, o ProactiveRecovery e o
 * portão de autorização. São falsos: o modelo (roteiro de respostas), o roteador de intenção, a sessão e o juiz da resposta final.
 *
 * REGRESSÃO SE: a lista deixar de ser executada; uma ferramenta perigosa da lista rodar sem autorização; um JSON do protocolo
 * chegar ao usuário por qualquer saída; o modelo não for avisado do que não foi entendido; texto legítimo passar a ser barrado.
 *
 * Execução: npx ts-node src/__tests__/regression/S550_ActionEmLista_ExecutaENaoVazaJson.test.ts
 */
import Database from 'better-sqlite3';
import { AgentLoop } from '../../loop/AgentLoop';
import { ProtocolParser } from '../../loop/ProtocolParser';
import { WorkflowEngine } from '../../loop/WorkflowEngine';
import { MemoryManager } from '../../memory/MemoryManager';
import { parseProtocolJson, parseLLMResponse, extractFinalText } from '../../loop/agentOutputParser';
import { extractText } from '../../shared/extractText';
import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const ferramenta = (name: string, input: Record<string, unknown> = {}) => ({ type: 'tool', name, input });
const final = (content: string) => ({ type: 'final_answer', content });
const msg = (action: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({
    thought: 'Preciso consultar as faixas antes de responder ao pedido.', action,
    evaluation: { is_complete: false, confidence: 'medium', reason: 'faltam dados' }, ...extra,
});
const vazou = (t: unknown) => /"thought"|"action"|"evaluation"/.test(typeof t === 'string' ? t : JSON.stringify(t ?? ''));
const entregue = (raw: string) => extractFinalText({ status: 'success', content: raw, attempts: [] } as any, parseLLMResponse(raw));
const parse = (raw: string) => new ProtocolParser().strictParse(raw, false, false);

type Chamada = { mensagens: Array<{ role: string; content: string }>; fase: string };
/** Resposta do modelo: texto, ou chamadas nativas de ferramenta. */
type Resposta = string | { nativas: Array<{ name: string; input: Record<string, unknown> }> };
interface Turno { loop: any; texto: string; resposta: any; execucoes: string[]; chamadas: Chamada[]; erro?: string }

/** Roda um turno real; `respostas` é o roteiro do modelo no laço e `sintese` o que ele responde nas sínteses depois dele. */
async function turno(
    respostas: Resposta[],
    opcoes: { sintese?: string; canal?: Record<string, unknown>; ferramentas?: Record<string, any>; repetirUltima?: boolean; aoCriar?: (loop: any) => void } = {},
): Promise<Turno> {
    const db = new (Database as any)(':memory:');
    const memory = { semanticSearch: async () => [], addMessage: async () => {}, getDatabase: () => db } as unknown as MemoryManager;
    const providerFactory = {
        chatWithFallback: async () => ({ status: 'success', content: 'x', attempts: [] }),
        getProvider: () => ({ name: 'fake' }), getDefaultProvider: () => 'ollama',
        getProviderWithModel: () => ({ chat: async () => ({ status: 'success', content: '{}' }) }),
    } as any;
    const loop = new AgentLoop(
        providerFactory, memory, { languageDirective: 'pt-BR', systemPrompt: 'teste S550' } as any,
        { recordPattern: () => {}, getPatterns: () => [] } as any,
        { getSkillContextForQuery: async () => '', getAllSkills: () => [], loadAll: () => [], getSkillParaCarregar: () => undefined } as any,
        { store: () => {} } as any, { store: () => {}, getStats: () => ({}), getToolStats: () => [], recordFromLoop: () => {} } as any,
    ) as any;
    opcoes.aoCriar?.(loop);
    const execucoes: string[] = [];
    const registrar = (name: string, extra: Record<string, unknown> = {}) => loop.registerTool({
        name, description: name, parameters: { type: 'object', properties: Object.fromEntries(['alvo', 'file_path', 'command', 'text'].map(k => [k, { type: 'string' }])) },
        execute: async (args: Record<string, unknown>) => {
            execucoes.push(`${name}:${String(args.alvo ?? args.file_path ?? args.command ?? args.text ?? '')}`);
            return { success: true, output: `resultado de ${name} ${String(args.alvo ?? args.file_path ?? '')}`.trim() };
        }, ...extra,
    });
    for (const n of ['consultar_faixas', 'consultar_album', 'send_document', 'send_audio', 'exec_command']) registrar(n, opcoes.ferramentas?.[n]);
    loop.workflowEngine = new WorkflowEngine();
    loop.intentRouter = { route: async () => ({
        intent: 'pedido', category: 'information', executionMode: 'hybrid', confidence: 0.5, source: 'llm', modelCategory: 'chat',
        riskLevel: 'low', cognitiveLoad: 'low', requiresTools: true, requiresMemory: false, requiresReasoning: true, trace: { steps: [] },
    }) };
    loop.sessionContext = {
        buildLLMMessages: async (_k: unknown, _p: unknown, pedido: string) => ({ messages: [{ role: 'system', content: 'sistema' }, { role: 'user', content: pedido }] }),
        getContextBuilder: () => ({ getLastBuildMetadata: () => undefined }),
        getSessionManager: () => ({ recordToolCall: async () => {} }),
    };
    loop.commitResponse = async (t: string) => t;
    loop.tryValidateTool = async () => {};
    const chamadas: Chamada[] = [];
    let i = 0;
    loop.callLLMWithFallback = async (mensagens: any[], _d: unknown, _p: unknown, _s: unknown, fase = 'loop') => {
        chamadas.push({ mensagens: mensagens.map(m => ({ role: m.role, content: String(m.content ?? '') })), fase });
        const r: Resposta = fase === 'loop'
            ? (respostas[i++] ?? (opcoes.repetirUltima ? respostas[respostas.length - 1] : JSON.stringify({ action: final('fim do roteiro') })))
            : (opcoes.sintese ?? 'Resposta escrita na síntese final do turno.');
        const toolCalls = typeof r === 'string' ? undefined : r.nativas.map((t, n) => ({ id: `n${i}_${n}`, name: t.name, arguments: t.input }));
        return { status: 'success', content: typeof r === 'string' ? r : '', toolCalls, attempts: [], interrupted: false };
    };
    const saida = process.stdout.write.bind(process.stdout);
    (process.stdout.write as unknown) = (): boolean => true;
    try {
        const r = await loop.process('conv-s550', 'quais faixas tem nessa playlist?', 'u1', { channel: 'test', chatId: 'c1', ...(opcoes.canal ?? {}) });
        return { loop, texto: typeof r === 'string' ? r : r?.text ?? '', resposta: r, execucoes, chamadas };
    } catch (e) {
        return { loop, texto: '', resposta: undefined, execucoes, chamadas, erro: String((e as Error)?.message ?? e) };
    } finally { process.stdout.write = saida; }
}
/** O que o modelo recebeu na chamada n do laço (1 = primeira). */
const visto = (t: Turno, n: number) => (t.chamadas.filter(c => c.fase === 'loop')[n - 1]?.mensagens ?? []).map(m => m.content).join('\n');

async function main(): Promise<void> {
    permissionRegistry.setMode(OperationalMode.SAFE, 'test-s550');
    ToolRegistry.register({ name: 'exec_command', description: 'x', parameters: {}, execute: async () => ({ success: true, output: '' }) } as any, { dangerous: true });
    const A = ferramenta('consultar_faixas', { alvo: 'a' });
    const B = ferramenta('consultar_album', { alvo: 'b' });

    console.log('\n=== S550-1 — leitura: a lista é entendida inteira ou recusada inteira ===');
    {
        const duas = parse(msg([A, B]));
        assert(duas?.type === 'tool_call' && duas.toolCalls?.map(t => t.name).join() === 'consultar_faixas,consultar_album', 'lista de duas: tool_call com as duas, na ordem', duas);
        assert(parse(msg([A]))?.type === 'tool_call', 'lista de uma: tool_call');
        assert(entregue(msg([final('Pronto, são 12 faixas.')])) === 'Pronto, são 12 faixas.', 'lista só com a resposta final: entrega o texto dela');
        const mista = parse(msg([A, final('Já consultei tudo.')]));
        assert(mista?.type === 'tool_call' && mista.toolCalls?.length === 1 && entregue(msg([A, final('Já consultei tudo.')])) === '',
            'ferramenta + resposta final: executa; o texto escrito antes do resultado não é entregue', mista);
        for (const [nome, acao] of Object.entries({
            'lista vazia': [], 'item sem nome': [A, { type: 'tool' }], 'item desconhecido': [A, { type: 'pesquisa', q: 'x' }], 'item que não é objeto': [A, 'consultar_album'],
            'duas respostas finais': [final('um'), final('dois')], 'final sem texto': { type: 'final_answer' }, 'final com objeto no texto': { type: 'final_answer', content: { a: 1 } },
            'texto no lugar da ação': 'consultar_faixas', 'tipo desconhecido': { type: 'pesquisa' }, 'null': null,
        })) {
            const s = parse(msg(acao));
            assert(s?.type === 'planning' && s.metadata?.protocolViolation === true && entregue(msg(acao)) === '',
                `${nome}: não entendida, vai para a recuperação e nada é entregue`, { s, texto: entregue(msg(acao)) });
        }
        // Mistral local, 23/12/2026: a mesma lista, com a chave no plural.
        for (const [nome, texto] of [['com thought', msg(undefined, { actions: [A, B] })], ['sem thought', JSON.stringify({ actions: [A, B] })]]) {
            const p = parse(texto);
            assert(p?.type === 'tool_call' && p.toolCalls?.map(t => t.name).join() === 'consultar_faixas,consultar_album' && entregue(texto) === '', `\`actions\` ${nome}: lida como a lista`, p);
        }
        const ambas = parse(msg(A, { actions: [B, { type: 'pesquisa' }] }));
        assert(ambas?.type === 'planning' && ambas.metadata?.protocolViolation === true, '`action` e `actions` juntos: recusado, nada do que o modelo escreveu em `actions` passa sem conferência', ambas);
        const vaziaJunto = parse(msg(A, { actions: [] }));
        assert(vaziaJunto?.type === 'tool_call' && vaziaJunto.toolCalls?.length === 1, '`actions` vazio ao lado de um `action` válido não atrapalha', vaziaJunto);
        // Modelo local, 27/12/2026: a resposta final com o texto em `input.content`, a forma das ferramentas.
        const dentro = (input: unknown, extra = {}) => ({ type: 'final_answer', name: 'final_answer', input, ...extra });
        const T = 'São 12 faixas.';
        for (const [nome, texto] of Object.entries({
            'objeto': msg(dentro({ content: T })), 'com cerca': '```json\n' + msg(dentro({ content: T })) + '\n```', 'em lista': msg([dentro({ content: T })]),
            '`actions` sem thought': JSON.stringify({ actions: [dentro({ content: T })] }), '`content` vazio ao lado': msg(dentro({ content: T }, { content: '' })),
            '`content` preenchido vale mais': msg(dentro({ content: 'outro' }, { content: T })),
        })) assert(parse(texto)?.type === 'final_answer' && parse(texto)?.content === T && entregue(texto) === T && extractText(texto) === T, `texto da resposta em input.content (${nome}): entregue`, { p: parse(texto), e: entregue(texto) });
        for (const [nome, input] of Object.entries({ 'vazio': { content: ' ' }, 'objeto': { content: { a: 1 } }, 'outra chave': { texto: T }, 'lista': [T] })) {
            assert(parse(msg(dentro(input)))?.type === 'planning' && entregue(msg(dentro(input))) === '', `input.content ${nome}: não entendida, nada é entregue`, parse(msg(dentro(input))));
        }
        const semTexto = 'Certo. {"action":{"name":"final_answer","type":"final_answer","input":{}},"thought":"vou responder"}';
        assert(extractText(semTexto) === '', 'resposta final sem texto, com prosa em volta: extractText não devolve o JSON', extractText(semTexto));
        const comProsa = 'Certo.\n' + msg(dentro({ content: T }));
        assert(extractText(comProsa) === T, 'resposta final em input.content, com prosa em volta: só o texto dela', extractText(comProsa));
        const escrita = msg(ferramenta('write', { path: 'a.txt', content: T }));
        assert(parse(escrita)?.type === 'tool_call' && entregue(escrita) === '', 'o `input.content` de uma ferramenta nunca vira resposta', parse(escrita));
        assert(parseProtocolJson(msg(A))?.action?.name === 'consultar_faixas' && parseProtocolJson(msg(A))?.actions === undefined, 'objeto único: leitura inalterada');
    }

    console.log('\n=== S550-2 — nenhuma saída de texto entrega o protocolo; texto legítimo passa ===');
    {
        const internos: Record<string, string> = {
            'lista de ferramentas': msg([A, B]), 'só o pensamento': JSON.stringify({ thought: 'vou pensar mais um pouco sobre o pedido' }),
            'lista não entendida': msg([{ type: 'x' }]), 'ação sem pensamento': JSON.stringify({ action: [A] }),
            'cercado por ```json': '```json\n' + msg([A, B]) + '\n```', 'com prosa antes': 'Vou consultar agora.\n' + msg([A, B]),
            'só o pensamento, com cerca e prosa depois': '```json\n{"thought":"vou pensar"}\n```\nPronto.',
            'só o pensamento, sem cerca e com prosa antes': 'Certo.\n{"thought":"vou pensar mais","mood":1}',
            'exemplo com ação nossa dentro da cerca': 'Veja:\n```json\n' + msg(A) + '\n```',
            'cortado no meio': msg([A, B]).slice(0, 120), 'dentro de <think>': '<think>hum</think>' + msg([A, B]),
        };
        for (const [nome, raw] of Object.entries(internos)) {
            assert(!vazou(entregue(raw)), `${nome}: extractFinalText não entrega`, entregue(raw));
            assert(!vazou(extractText(raw)), `${nome}: extractText não entrega`, extractText(raw));
        }
        const quebras = '{"thought":"ok","action":{"type":"final_answer","content":"Linha 1\nLinha "dois""}}';
        assert(extractText(quebras) === 'Linha 1\nLinha "dois"', 'extractText lê o mesmo JSON imperfeito que o resto do laço', extractText(quebras));
        const objeto = extractText(msg({ type: 'final_answer', content: { a: 1 } }));
        assert(objeto === '', 'extractText sempre devolve texto, mesmo quando o modelo põe um objeto em content', objeto);
        const pluralRuim = JSON.stringify({ actions: [A, { type: 'pesquisa' }] });
        assert(entregue(pluralRuim) === '' && extractText(pluralRuim) === '' && entregue(pluralRuim.slice(0, -9)) === '', '`actions` com item não entendido, inteiro ou cortado: não é entregue', entregue(pluralRuim));
        const legitimos = [
            '{"actions":[{"name":"enviar relatório","type":"e-mail"}]}',
            'São 12 faixas na playlist.', 'Use este arquivo:\n```json\n{"action":"opened","number":7}\n```\nDepois salve.',
            'Segue o JSON pedido:\n```json\n{"thought":"penso","mood":"ok"}\n```\nÉ só colar.',
            '{"server":"exemplo","port":4533}', 'Exemplo:\n```json\n{"action":{"kind":"deploy"}}\n```\nSalve e rode de novo.', 'A regra "action": permite tudo.',
        ];
        for (const t of legitimos) {
            assert(entregue(t) === t && parse(t)?.type === 'final_answer', `legítimo passa: ${JSON.stringify(t.slice(0, 40))}`, { e: entregue(t), p: parse(t)?.type });
            assert(vazou(extractText(t)) === vazou(t) && extractText(t).length > 0, `legítimo passa no extractText: ${JSON.stringify(t.slice(0, 40))}`, extractText(t));
        }
    }

    console.log('\n=== S550-3 — turno real: as duas ferramentas da lista rodam e a resposta é texto ===');
    {
        const t = await turno([msg([A, B]), JSON.stringify({ action: final('São 12 faixas.') })]);
        assert(!t.erro && t.execucoes.join() === 'consultar_faixas:a,consultar_album:b', 'as duas rodaram, na ordem, uma vez cada', t);
        assert(t.texto === 'São 12 faixas.' && /resultado de consultar_faixas a/.test(visto(t, 2)) && /resultado de consultar_album b/.test(visto(t, 2)), 'o modelo recebeu os dois resultados', t.texto);
        const uma = await turno([msg([A]), JSON.stringify({ action: final('Ok.') })]);
        assert(!uma.erro && uma.execucoes.join() === 'consultar_faixas:a' && uma.texto === 'Ok.', 'lista de uma só também roda', uma);
        const dentro = await turno([msg({ type: 'final_answer', name: 'final_answer', input: { content: 'São 12 faixas.' } }, { evaluation: { is_complete: true, confidence: 'high' } })], { repetirUltima: true });
        assert(!dentro.erro && dentro.texto === 'São 12 faixas.' && dentro.chamadas.filter(c => c.fase === 'loop').length === 1, 'resposta final em input.content: entregue na primeira, sem repetir', { t: dentro.texto, n: dentro.chamadas.length });
        const rep = await turno([msg([A, A]), JSON.stringify({ action: final('Pronto.') })]);
        assert(!rep.erro && rep.execucoes.length === 1 && /\[BLOQUEADO\]/.test(visto(rep, 2)), 'a mesma chamada duas vezes na lista roda uma vez só', rep.execucoes);
    }

    console.log('\n=== S550-4 — o incidente: o modelo insiste num formato que não se entende até acabar os passos ===');
    {
        const t = await turno([msg([{ type: 'pesquisa', q: 'x' }])], { repetirUltima: true });
        assert(!t.erro && !vazou(t.texto) && t.texto === 'Resposta escrita na síntese final do turno.', 'sai a síntese em texto, nunca o JSON', t.texto);
        assert(/uma lista/i.test(visto(t, 2)) && /nada desta resposta foi executado/i.test(visto(t, 2)), 'já na chamada seguinte o modelo sabe que nada rodou e qual formato vale', visto(t, 2).slice(-600));
        const s = await turno([JSON.stringify({ thought: 'vou pensar mais um pouco sobre o pedido inteiro' })], { repetirUltima: true, sintese: msg([A, B]) });
        assert(!s.erro && !vazou(s.texto), 'nem quando a própria síntese devolve o protocolo', s.texto);
        const c = await turno([msg([])], { repetirUltima: true, sintese: 'Vou consultar.\n' + msg([A, B]).slice(0, 150) });
        assert(!c.erro && !vazou(c.texto), 'nem quando a síntese vem cortada no meio do JSON', c.texto);
        const d = await turno([msg([A]), msg([])], { repetirUltima: true, sintese: 'Vou consultar.\n' + msg([A, B]).slice(0, 150) });
        assert(!d.erro && d.execucoes.length === 1 && d.chamadas.some(x => x.fase === 'synthesis') && !vazou(d.texto), 'nem na síntese que vem depois de uma ferramenta ter rodado', d.texto);
    }

    console.log('\n=== S550-5 — portão de autorização dentro da lista ===');
    {
        const perigosa = ferramenta('exec_command', { command: 'rm -rf pasta_de_teste' });
        for (const [nome, r] of [['lista em JSON', msg([A, perigosa, B])], ['lote nativo', { nativas: [A, perigosa, B] }]] as Array<[string, Resposta]>) {
            const t = await turno([r]);
            assert(!t.erro && t.execucoes.join() === 'consultar_faixas:a', `${nome}: a perigosa não roda sem autorização, nem o que vinha depois dela`, t.execucoes);
            assert(/auth:approve:/.test(JSON.stringify(t.resposta?.options ?? '')), `${nome}: sai o pedido com botões`, t.resposta);
            assert(/Ainda não feito.*consultar_album/.test(t.texto) && !/consultar_faixas/.test(t.texto), `${nome}: o pedido diz só o que ficou sem executar`, t.texto);
            const txn = String(t.resposta?.options?.[0]?.value).split(':')[2];
            const feito = await t.loop.workflowEngine.resume(txn, 'approved', () => ({ execute: async () => ({ success: true, output: 'pasta apagada' }) }));
            await t.loop.resumeFromWorkflow('conv-s550', feito);
            const pedido = t.chamadas.filter(c => c.fase === 'workflow-synthesis').pop()?.mensagens.map(m => m.content).join('\n') ?? '';
            assert(/"pedidasJuntoENaoExecutadas": \[\s*"consultar_album"/.test(pedido) && /ainda faltam/.test(pedido), `${nome}: aprovada, quem escreve a resposta sabe que a outra não rodou`, pedido.slice(-500));
        }
        const so = await turno([msg(perigosa)]);
        assert(!so.erro && /auth:approve:/.test(JSON.stringify(so.resposta?.options ?? '')) && !/Ainda não feito/.test(so.texto), 'sozinha: pede autorização como antes, sem aviso a mais', so.texto);
    }

    console.log('\n=== S550-6 — entrega na lista: mesma regra do lote nativo (issue 046) ===');
    {
        const doc = (n: string) => ferramenta('send_document', { file_path: n });
        for (const [nome, dupla, comConsulta] of [
            ['lote nativo', { nativas: [doc('a.pdf'), doc('b.pdf')] }, { nativas: [doc('a.pdf'), A] }],
        ] as Array<[string, Resposta, Resposta]>) {
            const so = await turno([dupla]);
            assert(!so.erro && so.execucoes.length === 2 && so.chamadas.length === 1, `${nome}: duas entregas fecham o turno sem outra chamada`, so);
            const mais = await turno([comConsulta, JSON.stringify({ action: final('São 12 faixas.') })]);
            assert(!mais.erro && mais.execucoes.length === 2 && mais.texto === 'São 12 faixas.', `${nome}: entrega + consulta segue para a resposta`, mais);
        }
        const dois = await turno([msg([doc('a.pdf'), doc('b.pdf')])]);
        assert(!dois.erro && dois.execucoes.join() === 'send_document:a.pdf,send_document:b.pdf', 'os dois arquivos saem antes de o turno fechar', dois);
        assert(dois.chamadas.length === 1, 'só entregas: o turno fecha sem outra chamada ao modelo', dois.chamadas.length);
        assert(dois.texto === 'resultado de send_document a.pdf\n\nresultado de send_document b.pdf', 'e o texto final traz as duas entregas, não só a última', dois.texto);
        const falhaB = { send_document: { execute: async (a: Record<string, unknown>) => (a.file_path === 'b.pdf' ? { success: false, output: '', error: 'arquivo não encontrado: b.pdf' } : { success: true, output: `enviado ${a.file_path}` }) } };
        const x = ferramenta('ferramenta_inexistente', {});
        for (const [nome, r, motivo] of [
            ['lista: a 2ª entrega falha', msg([doc('a.pdf'), doc('b.pdf')]), /arquivo não encontrado: b\.pdf/], ['lista: a 1ª entrega falha', msg([doc('b.pdf'), doc('a.pdf')]), /arquivo não encontrado: b\.pdf/],
            ['lote nativo: a 2ª entrega falha', { nativas: [doc('a.pdf'), doc('b.pdf')] }, /arquivo não encontrado: b\.pdf/], ['lista: a 2ª não existe', msg([doc('a.pdf'), x]), /ferramenta_inexistente" não existe/],
        ] as Array<[string, Resposta, RegExp]>) {
            const t = await turno([r, JSON.stringify({ action: final('O a.pdf foi; o outro não.') })], { ferramentas: falhaB });
            assert(!t.erro && t.texto === 'O a.pdf foi; o outro não.' && motivo.test(visto(t, 2)), `${nome}: o turno não fecha só com a que deu certo — o modelo conta a falha`, t.texto);
        }
        for (const lista of [[doc('a.pdf'), A], [A, doc('a.pdf')]]) {
            const m = await turno([msg(lista), JSON.stringify({ action: final('O arquivo foi e são 12 faixas.') })]);
            assert(!m.erro && m.execucoes.length === 2 && m.texto === 'O arquivo foi e são 12 faixas.', `entrega + consulta (${lista.map(x => x.name).join(', ')}): o resultado da consulta vira resposta`, m);
        }
        const um = await turno([msg(doc('a.pdf'))]);
        assert(!um.erro && um.chamadas.length === 1 && um.texto === 'resultado de send_document a.pdf', 'objeto único: a entrega fecha o turno como antes', um);
    }

    console.log('\n=== S550-7 — uma chamada barrada no meio da lista não derruba o turno (FSM) ===');
    {
        const audio = ferramenta('send_audio', { text: 'olá' });
        const adiados: unknown[] = [];
        const t = await turno([msg([audio, A]), JSON.stringify({ action: final('Pronto.') })], { canal: { deliveryTracking: { deferSendAudio: (a: unknown) => { adiados.push(a); } } } });
        assert(!t.erro && adiados.length === 1 && t.execucoes.join() === 'consultar_faixas:a' && t.texto === 'Pronto.', 'áudio adiado + consulta: os dois acontecem', t);
        const j = await turno([msg([audio, A]), JSON.stringify({ action: final('Pronto.') })], { canal: { deliveryTracking: { isAudioAlreadySent: () => true } } });
        assert(!j.erro && j.execucoes.join() === 'consultar_faixas:a', 'áudio já enviado + consulta: a consulta roda', j);
    }

    console.log('\n=== S550-9 — revisão de 23/12: parar no meio, documento adiado e resultados de antes da aprovação ===');
    {
        // A ferramenta em si já não roda com o turno parado; o que passava era o resto: depois do "Parar", saía um pedido de aprovação.
        const perigosa = ferramenta('exec_command', { command: 'rm -rf pasta_de_teste' });
        for (const [nome, r] of [['lista em JSON', msg([A, perigosa])], ['lote nativo', { nativas: [A, perigosa] }]] as Array<[string, Resposta]>) {
            let doLoop: any;
            let rodou = 0;
            const parar = { execute: async () => { rodou++; for (const c of doLoop.activeTurns.values()) c.abort(); return { success: true, output: 'ok' }; } };
            const t = await turno([r], { ferramentas: { consultar_faixas: parar }, aoCriar: l => { doLoop = l; } });
            assert(rodou === 1 && !t.execucoes.length && !/auth:approve:/.test(JSON.stringify(t.resposta ?? '')), `${nome}: parado durante a 1ª, a 2ª nem pede aprovação`, t.resposta ?? t.erro);
        }
        for (const [nome, r] of [['lista em JSON', msg([ferramenta('send_document', { file_path: 'r.pdf' }), A])], ['lote nativo', { nativas: [ferramenta('send_document', { file_path: 'r.pdf' }), A] }]] as Array<[string, Resposta]>) {
            const adiados: any[] = [];
            const t = await turno([r, JSON.stringify({ action: final('Pronto.') })], { canal: { deliveryTracking: { deferSendDocument: (a: unknown) => { adiados.push(a); } } } });
            assert(!t.erro && adiados.length === 1 && adiados[0].file_path === 'r.pdf' && t.execucoes.join() === 'consultar_faixas:a', `${nome}: dentro de um objetivo o documento é registrado, não enviado na hora`, t.execucoes);
            assert(/\[DIFERIDO\] Documento "r\.pdf"/.test(visto(t, 2)), `${nome}: e o modelo sabe que ainda não foi enviado`, visto(t, 2).slice(-300));
        }
        for (const [nome, r] of [['lista em JSON', msg([A, perigosa])], ['lote nativo', { nativas: [A, perigosa] }]] as Array<[string, Resposta]>) {
            for (const decisao of ['approved', 'rejected']) {
                const t = await turno([r]);
                const feito = await t.loop.workflowEngine.resume(String(t.resposta?.options?.[0]?.value).split(':')[2], decisao, () => ({ execute: async () => ({ success: true, output: 'pasta apagada' }) }));
                await t.loop.resumeFromWorkflow('conv-s550', feito);
                const pedido = t.chamadas.filter(c => c.fase === 'workflow-synthesis').pop()?.mensagens.map(m => m.content).join('\n') ?? '';
                assert(/"resultado": "resultado de consultar_faixas a"/.test(pedido) && /também responde ao pedido do usuário/.test(pedido), `${nome}, ${decisao}: o que a consulta anterior devolveu chega a quem escreve a resposta`, pedido.slice(0, 900));
            }
        }
        const grande = await turno([msg([A, perigosa])], { ferramentas: { consultar_faixas: { execute: async () => ({ success: true, output: 'z'.repeat(200_000) }) } } });
        const feito = await grande.loop.workflowEngine.resume(String(grande.resposta?.options?.[0]?.value).split(':')[2], 'approved', () => ({ execute: async () => ({ success: true, output: 'ok' }) }));
        await grande.loop.resumeFromWorkflow('conv-s550', feito);
        const pedido = grande.chamadas.filter(c => c.fase === 'workflow-synthesis').pop()?.mensagens.map(m => m.content).join('\n') ?? '';
        assert(pedido.length > 40_000 && pedido.length <= 60_000 && /cortado para caber: mostrando \d+ de 200000 caracteres/.test(pedido), 'resultado enorme: cabe no teto do modelo, com o corte declarado', pedido.length);

        const pausado = async (ferramentas: Record<string, any>, decisao: string, saida: any) => {
            const t = await turno([msg([A, perigosa])], { ferramentas });
            const f = await t.loop.workflowEngine.resume(String(t.resposta?.options?.[0]?.value).split(':')[2], decisao, () => ({ execute: async () => saida }));
            const visto = async () => { const texto = await t.loop.resumeFromWorkflow('conv-s550', f); return { texto, pedido: t.chamadas.filter(c => c.fase === 'workflow-synthesis').pop()?.mensagens.map(m => m.content).join('\n') ?? '' }; };
            return { t, visto };
        };
        const okA = { success: true, output: 'ok' };
        const cheio = await (await pausado({ consultar_faixas: { execute: async () => ({ success: true, output: '"\n'.repeat(60_000) }) } }, 'approved', okA)).visto();
        assert(cheio.pedido.length > 30_000 && cheio.pedido.length <= 60_000 && /cortado para caber/.test(cheio.pedido), 'aspas e quebras de linha crescem no JSON: o teto vale para o texto que sai', cheio.pedido.length);
        const erro = await (await pausado({ consultar_faixas: { execute: async () => ({ success: false, output: '', error: 'faixa inexistente' }) } }, 'approved', okA)).visto();
        assert(/"falhou": true/.test(erro.pedido) && /é um erro, não um dado/.test(erro.pedido), 'consulta anterior que falhou vai marcada como falha', erro.pedido.slice(0, 900));
        const longa = Array.from({ length: 900 }, (_, i) => `arquivo_${i}.txt`).join('\n');
        const inteira = await (await pausado({}, 'approved', { success: true, output: longa })).visto();
        assert(inteira.pedido.includes('arquivo_899.txt') && !/cortado para caber/.test(inteira.pedido), 'saída do comando aprovado que cabe vai inteira');
        const enorme = await (await pausado({}, 'approved', { success: true, output: 'y'.repeat(150_000) })).visto();
        assert(enorme.pedido.length <= 60_000 && /mostrando \d+ de 150000 caracteres/.test(enorme.pedido), 'a que não cabe vai cortada, com o corte declarado', enorme.pedido.length);
        for (const [decisao, saida, fato] of [['approved', okA, '✅ Ação executada'], ['approved', { success: false, output: '', error: 'disco cheio' }, '⚠️ A ação falhou: disco cheio'], ['rejected', okA, '❌ Ação cancelada']] as Array<[string, any, string]>) {
            const semPerfil = await pausado({}, decisao, saida);
            semPerfil.t.loop.profileRegistry = { getProfileByCategory: () => undefined };
            const a = await semPerfil.visto();
            const semModelo = await pausado({}, decisao, saida);
            semModelo.t.loop.callLLMWithFallback = async () => { throw new Error('sem modelo'); };
            const b = await semModelo.visto();
            assert(a.texto.startsWith(fato) && b.texto.startsWith(fato) && /Erro ao gerar resposta/.test(b.texto), `sem quem escreva a resposta, o fato chega: ${fato}`, { a: a.texto, b: b.texto });
        }
    }

    console.log('\n=== S550-8 — ferramenta que não existe neste turno: o modelo é avisado ===');
    {
        const x = ferramenta('ferramenta_inexistente', { q: 1 });
        const nativa = await turno([{ nativas: [x, A] }, JSON.stringify({ action: final('Pronto.') })]);
        assert(!nativa.erro && /ferramenta_inexistente" não existe/.test(visto(nativa, 2)) && nativa.execucoes.join() === 'consultar_faixas:a', 'lote nativo: o fato chega ao modelo e a outra roda', nativa.execucoes);
        for (const acao of [x, [x, A]]) {
            const t = await turno([msg(acao), JSON.stringify({ action: final('Pronto.') })]);
            assert(!t.erro && /ferramenta_inexistente" não existe/.test(visto(t, 2)), `${Array.isArray(acao) ? 'na lista' : 'sozinha'}: o fato chega ao modelo`, visto(t, 2).slice(-300));
            if (Array.isArray(acao)) assert(t.execucoes.join() === 'consultar_faixas:a', 'e as outras da lista rodam', t.execucoes);
        }
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S550 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error('S550 erro inesperado:', err); process.exit(1); });
