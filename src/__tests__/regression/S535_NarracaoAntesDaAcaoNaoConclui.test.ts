/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S535 (18/12/2026): o texto que veio junto de uma chamada de ferramenta não é a resposta final.
 *
 * Achado B da medição real da etapa 1 (Qwen4 local, 18/12): no último passo de um objetivo o modelo escreveu
 * "…Adicionarei as 6 novas músicas à playlist Favoritas:" junto com a chamada de `edit`. `runSynthesisAndFallbackPhase`
 * considerava "bom" qualquer texto com mais de 100 caracteres (`hasGoodContent`) e pulava a síntese depois da ação. O juiz
 * de qualidade reprovou, mas a conversa direta não bloqueia: o usuário recebeu a promessa no futuro de algo já feito.
 * Mesmo defeito que o S298 corrigiu para o turno cortado por trava (`dedupAbort`), aqui para o turno que só acabou.
 *
 * Regra (fato de forma, não semântica): havia chamada de ferramenta na mesma resposta → o texto é narração de antes da
 * ação → a síntese depois da ação decide o que dizer.
 *
 *   1 — respostaVeioComAcao: nativa, protocolo, ação JSON; texto puro não.
 *   2 — fase real de síntese: narração > 100 chars + ação → síntese chamada e entregue.
 *   3 — síntese falha → tenta a de finalização; as duas vazias → estado factual, nunca a narração.
 *   4 — controle: texto sem ação continua indo direto, sem chamada extra.
 *   5 — fiação: o laço passa o sinal para a fase de síntese.
 *
 * Execução: npx ts-node src/__tests__/regression/S535_NarracaoAntesDaAcaoNaoConclui.test.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { AgentLoop } from '../../loop/AgentLoop';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  OK ${msg}`); passed++; }
    else { console.error(`  FALHOU: ${msg}`, detail ?? ''); failed++; }
}

const NARRACAO = 'Encontrei as 6 músicas novas na pasta das novidades e conferi que nenhuma delas está na playlist ainda. Adicionarei as 6 novas músicas à playlist Favoritas agora mesmo, uma por uma, na ordem da pasta:';
const cycleHistory = [
    { step: 1, tool: 'list_workspace', input: '{}', status: 'success' },
    { step: 2, tool: 'edit', input: '{"path":"playlists/favoritas.m3u"}', status: 'success' },
];

/** Roda o método real com `this` reduzido ao que ele usa; respostas do LLM em ordem. */
async function rodar(conteudo: string, antesDaAcao: boolean | undefined, respostasDoLLM: string[]): Promise<{ text: string; llmCalls: number }> {
    let llmCalls = 0;
    const fake: any = Object.create((AgentLoop as any).prototype);
    fake.ts = () => 'T';
    fake.getTurnState = () => ({});
    fake.profileRegistry = { getProfileByCategory: () => ({ category: 'execution', model: 'm', provider: 'ollama' }) };
    fake.callLLMWithFallback = async () => { const c = respostasDoLLM[llmCalls] ?? ''; llmCalls++; return { status: 'success', content: c, attempts: [] }; };
    fake.commitResponse = async (text: string) => text;
    fake.persistTrace = () => undefined;
    const args: unknown[] = [
        'conv', 'adiciona as músicas novas na playlist', cycleHistory,
        [{ role: 'system', content: 's' }, { role: 'user', content: 'adiciona as músicas novas na playlist' }],
        conteudo, false, '', { category: 'chat', model: 'm' }, new AbortController().signal,
        { id: 't', steps: [], startTime: Date.now() }, undefined, 6, 15, 0, () => undefined, true,
    ];
    if (antesDaAcao !== undefined) args.push(antesDaAcao);
    const out = await (AgentLoop as any).prototype.runSynthesisAndFallbackPhase.call(fake, ...args);
    return { text: typeof out === 'string' ? out : String((out as any).text ?? ''), llmCalls };
}

async function main(): Promise<void> {
    console.log('\n=== S535-1 — respostaVeioComAcao ===');
    assert(AgentLoop.respostaVeioComAcao(true, undefined, null), 'chamada nativa (toolCalls)');
    assert(AgentLoop.respostaVeioComAcao(false, 'tool_call', null), 'chamada pelo protocolo');
    assert(AgentLoop.respostaVeioComAcao(false, 'final', { action: { type: 'tool', name: 'edit' } }), 'ação JSON no texto');
    assert(!AgentLoop.respostaVeioComAcao(false, 'final', null), 'texto puro não é narração de ação');
    assert(!AgentLoop.respostaVeioComAcao(false, 'final', { action: { type: 'tool' } }), 'ação sem nome não conta');

    console.log('\n=== S535-2 — REPRODUÇÃO: narração > 100 chars + ação → a síntese depois da ação é a resposta ===');
    {
        const sintese = 'Pronto: as 6 músicas novas foram adicionadas à playlist Favoritas.';
        const r = await rodar(NARRACAO, true, [sintese]);
        assert(NARRACAO.length > 100, 'a narração passa do limite de 100 caracteres (caso real: 208)', NARRACAO.length);
        assert(r.llmCalls >= 1, 'a síntese depois da ação foi chamada (antes era pulada)', r.llmCalls);
        assert(r.text === sintese, 'a resposta é a síntese, não a narração', r.text);
    }

    console.log('\n=== S535-3 — síntese depois da ação falha → tenta a de finalização antes da narração ===');
    {
        const finalizacao = 'As 6 músicas foram adicionadas à playlist Favoritas.';
        const r = await rodar(NARRACAO, true, ['', finalizacao]);
        assert(r.llmCalls === 2, 'duas tentativas de síntese', r.llmCalls);
        assert(r.text === finalizacao, 'a síntese de finalização é entregue, não a narração', r.text);
        const ultimo = await rodar(NARRACAO, true, ['', '']);
        assert(ultimo.text !== NARRACAO && !ultimo.text.includes('Adicionarei'), 'as duas vazias: a narração não sai nem como último recurso', ultimo.text);
        assert(ultimo.text.includes('list_workspace (1 com sucesso); edit (1 com sucesso)') && /não consegui escrever a resposta final/.test(ultimo.text),
            'sai o estado factual: o que rodou, e que a resposta final faltou', ultimo.text);
        const semAcao = await rodar(NARRACAO, false, ['', '']);
        assert(semAcao.llmCalls === 0 && semAcao.text === NARRACAO, 'controle: texto sem ação segue entregue direto', semAcao);
    }

    console.log('\n=== S535-4 — CONTROLE: texto sem ação continua indo direto ===');
    {
        const r = await rodar(NARRACAO, false, ['não deveria ser usada']);
        assert(r.text === NARRACAO && r.llmCalls === 0, 'sem ação, conteúdo longo é entregue sem chamada extra', r);
        const semParam = await rodar(NARRACAO, undefined, ['não deveria ser usada']);
        assert(semParam.text === NARRACAO && semParam.llmCalls === 0, 'padrão do parâmetro mantém o comportamento anterior', semParam);
    }

    console.log('\n=== S535-5 — fiação no laço ===');
    {
        const src = fs.readFileSync(path.join(__dirname, '../../loop/AgentLoop.ts'), 'utf-8');
        assert(/lastBestContent = finalText;\s*\n\s*lastBestContentAntesDaAcao = AgentLoop\.respostaVeioComAcao\(hasNativeToolCalls, structured\?\.type, atomicData\);/.test(src),
            'o sinal é gravado junto com lastBestContent');
        assert(/intentDecision\.requiresReasoning, lastBestContentAntesDaAcao,\s*\n\s*\);/.test(src), 'o laço passa o sinal à fase de síntese');
        assert(/consecutiveNonProgressSteps >= 2 && lastBestContent\.length > 0 && !lastBestContentAntesDaAcao\)/.test(src),
            'a saída por passos sem progresso também não entrega a narração');
        // Code-review (18/12): sem esta saída, respostas vazias depois da ação mantinham a flag e o laço gastava os passos
        // restantes só com o prompt de recuperação. A saída leva à síntese (break), não à narração (return).
        assert(/if \(consecutiveNonProgressSteps >= 2 && lastBestContentAntesDaAcao\) \{\n[^\n]*\n\s*break;\n\s*\}/.test(src),
            'passos sem progresso com só a narração de antes da ação → sai do laço para a síntese');
    }

    console.log(`\nS535 RESULTADO: ${passed} passou | ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(e => { console.error('ERRO NÃO TRATADO:', e); process.exit(1); });
