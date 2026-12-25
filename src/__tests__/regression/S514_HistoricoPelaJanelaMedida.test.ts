/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S514 (ADR-051)
 * O histórico da conversa pela janela MEDIDA do modelo do turno, e a compactação sem perder mensagem.
 *
 * Antes (fa62c7d): compactava com 10 mensagens ou 2.500 tokens e guardava 6; o agente via até 6 mensagens / 2.000 tokens —
 * números fixos, os mesmos para um modelo de 8 mil ou de 200 mil tokens. Três perdas no caminho:
 *   1. da 7ª à 9ª mensagem desde o último resumo, as mais antigas não estavam no resumo nem no histórico;
 *   2. o ContextCompressor guardava as 4 últimas do lote fora do resumo, e quem chamava só aproveitava o resumo;
 *   3. cada resumo novo substituía o anterior sem incorporá-lo.
 *
 * Decisão da operadora (11/12/2026): 25% da janela medida, teto 4.000 (até a medição do cache, ADR-052), piso 2.000 quando cabe na entrada, 4.000 sem janela
 * medida; depois de resumir, 50% do orçamento fica literal.
 *
 * Execução: npx ts-node src/__tests__/regression/S514_HistoricoPelaJanelaMedida.test.ts
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import Database from 'better-sqlite3';
import { SessionManager } from '../../session/SessionManager';
import { SessionContext } from '../../session/SessionContext';
import { MemoryManager } from '../../memory/MemoryManager';
import { ContextBudget } from '../../loop/ContextBuilder';
import { ContextCompressor } from '../../loop/ContextCompressor';
import { orcamentoDoHistorico } from '../../session/orcamentoDoHistorico';

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string, detail?: unknown): void {
    if (condition) { console.log(`  OK ${message}`); passed++; }
    else { console.error(`  FALHOU: ${message}`, detail ?? ''); failed++; }
}

const SEM_ENV = {} as NodeJS.ProcessEnv;
const janela = (tokens: number) => ({ tokens, origem: 'teste' });

/** Uma mensagem de ~290 tokens com marca própria no começo. */
const texto = (i: number, papel: 'u' | 'a') => `[${papel}${String(i).padStart(2, '0')}] ` + 'palavra '.repeat(125);
const marca = (t: string) => t.slice(0, 5);

/** Resumidor fiel: o resumo é o anterior mais as marcas de TODAS as mensagens recebidas (o que um bom resumo preserva). */
function resumidorFiel(chamadas: Array<{ anterior: string | null; marcas: string[] }>) {
    return {
        resumir: async (anterior: string | null, mensagens: Array<{ role: string; content: string }>) => {
            const marcas = mensagens.map(m => marca(m.content));
            chamadas.push({ anterior, marcas });
            return (anterior ? `${anterior} ` : '') + marcas.join(' ');
        },
    };
}

function novaSessao(nome: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `newclaw-s514-${nome}-`));
    const db = new (Database as any)(':memory:');
    const sm = new SessionManager({ transcriptDir: dir }, new MemoryManager(db));
    const sc = Object.create(SessionContext.prototype) as InstanceType<typeof SessionContext>;
    Object.assign(sc as any, { sessionManager: sm, contextBuilder: { buildContext: async () => '' } });
    return { sm, sc, db, key: { channel: 'telegram', userId: `s514-${nome}` } };
}

async function main(): Promise<void> {

console.log('\n=== S514-1 — o orçamento sai da janela medida, com teto, piso e o padrão sem medição (decisão da operadora) ===');
{
    const tabela: Array<[number, number]> = [[8192, 2048], [16384, 4000], [32768, 4000], [64000, 4000], [128000, 4000], [200000, 4000]];
    for (const [j, esperado] of tabela) {
        const o = orcamentoDoHistorico(janela(j), SEM_ENV);
        assert(o.tokens === esperado && o.janela === j, `janela ${j} → ${esperado}`, o);
    }
    const semMedida = orcamentoDoHistorico(undefined, SEM_ENV);
    assert(semMedida.tokens === 4000 && semMedida.janela === undefined, 'janela não medida → 4.000 (HISTORICO_FALLBACK_TOKENS)', semMedida);
    assert(orcamentoDoHistorico(janela(4096), SEM_ENV).tokens === 2000, 'janela 4.096: 25% seria 1.024; o piso 2.000 cabe na entrada (3.072) → 2.000');
    assert(orcamentoDoHistorico(janela(2048), SEM_ENV).tokens === 512, 'janela 2.048: o piso não cabe na entrada (1.536) → 25% (512)');
    assert(orcamentoDoHistorico(janela(32768), SEM_ENV).aposCompactar === 2000, 'depois de compactar fica 50% do orçamento');
    const env = { HISTORICO_FRACAO: '0,5', HISTORICO_MAX_TOKENS: '20000', HISTORICO_APOS_COMPACTAR: '0.75' } as NodeJS.ProcessEnv;
    const o = orcamentoDoHistorico(janela(32768), env);
    assert(o.tokens === 16384 && o.aposCompactar === 12288, 'os valores do .env mandam (vírgula decimal aceita)', o);
    assert(orcamentoDoHistorico(janela(8192), { HISTORICO_FRACAO: 'metade' } as NodeJS.ProcessEnv).tokens === 2048,
        'valor inválido no .env → o padrão, com aviso no log');
}

console.log('\n=== S514-2 — conversa longa, turno a turno: toda mensagem está no resumo OU no que vai ao modelo (nunca fora dos dois) ===');
{
    const { sm, sc, db, key } = novaSessao('cobertura');
    const chamadas: Array<{ anterior: string | null; marcas: string[] }> = [];
    (sm as any).contextCompressor = resumidorFiel(chamadas);
    const t = await sm.getOrCreateSession(key);
    const gravadas: string[] = [];
    const faltas: string[] = [];
    let compactacoes = 0;
    for (let i = 1; i <= 30; i++) {
        await sm.recordUserMessage(key, texto(i, 'u')); gravadas.push(marca(texto(i, 'u')));
        await t.flush();
        const r = await sc.buildLLMMessages(key, 'PROMPT', 'atual', undefined, undefined, undefined, janela(8192));
        await t.flush();
        const enviado = r.messages.map(m => m.content).join('\n');
        const resumo = sm.getCheckpointSummary(key) ?? '';
        for (const m of gravadas) if (!enviado.includes(m) && !resumo.includes(m)) faltas.push(`turno ${i}: ${m}`);
        await sm.recordAssistantMessage(key, texto(i, 'a')); gravadas.push(marca(texto(i, 'a')));
        await t.flush();
        compactacoes = t.getStats().checkpointCount;
    }
    assert(faltas.length === 0, `nenhuma mensagem fora do resumo e do histórico em 30 turnos (antes: da 7ª à 9ª desde o resumo)`, faltas.slice(0, 8));
    assert(compactacoes > 1, `a conversa passou do orçamento de 2.048 tokens e foi compactada mais de uma vez (${compactacoes})`);
    assert(chamadas.slice(1).every(c => c.anterior !== null), 'cada resumo novo recebe o anterior para incorporar (antes: substituía)', chamadas.map(c => c.anterior?.slice(0, 20)));
    assert((sm.getCheckpointSummary(key) ?? '').includes('[u01]'), 'depois de várias compactações, o resumo ainda tem a primeira mensagem', sm.getCheckpointSummary(key)?.slice(0, 60));
    await sm.closeSession(key);
    db.close();
}

console.log('\n=== S514-3 — a mesma conversa, janela grande: não compacta antes de precisar ===');
{
    const { sm, sc, db, key } = novaSessao('janela-grande');
    (sm as any).contextCompressor = resumidorFiel([]);
    const t = await sm.getOrCreateSession(key);
    for (let i = 1; i <= 6; i++) {
        await sm.recordUserMessage(key, texto(i, 'u'));
        await sm.recordAssistantMessage(key, texto(i, 'a'));
    }
    await t.flush();
    const r = await sc.buildLLMMessages(key, 'PROMPT', 'atual', undefined, undefined, undefined, janela(200000));
    const enviado = r.messages.map(m => m.content).join('\n');
    assert(sm.getCheckpointSummary(key) === null, '12 mensagens (~3,5 mil tokens) cabem em 4.000: nenhum resumo (antes: resumia com 10 mensagens)');
    assert(enviado.includes('[u01]') && enviado.includes('[a06]'), 'a conversa inteira vai literal ao modelo (antes: só as 6 últimas)');
    await sm.closeSession(key);
    db.close();
}

console.log('\n=== S514-3b — o pedido do turno chega uma vez só ao modelo (24/12/2026: já gravado na conversa, ia também no histórico) ===');
{
    const { sm, sc, db, key } = novaSessao('uma-vez');
    const t = await sm.getOrCreateSession(key);
    const enviadas = async (atual: Parameters<typeof sc.buildLLMMessages>[2]) => {
        await t.flush();
        const { messages } = await sc.buildLLMMessages(key, 'PROMPT', atual, undefined, undefined, undefined, janela(200000));
        return messages.filter(m => m.role !== 'system').map(m => `${m.role}:${m.content}`);
    };
    await sm.recordUserMessage(key, 'rode o teste');
    const primeira = await enviadas('rode o teste');
    assert(JSON.stringify(primeira) === '["user:rode o teste"]', 'primeiro turno: só o pedido, uma vez', primeira);
    await sm.recordAssistantMessage(key, 'rodei');
    await sm.recordUserMessage(key, 'rode o teste');
    const repetida = await enviadas('rode o teste');
    assert(JSON.stringify(repetida) === '["user:rode o teste","assistant:rodei","user:rode o teste"]', 'a pessoa repetiu o pedido: o anterior continua no histórico', repetida);
    const etapa = await enviadas('etapa 1 do plano');
    assert(etapa.length === 4 && etapa[2] === 'user:rode o teste' && etapa[3] === 'user:etapa 1 do plano', 'etapa de objetivo: o pedido da pessoa continua no histórico', etapa);
    await sm.recordAssistantMessage(key, 'pronto');
    const semGravar = await enviadas('pronto');
    assert(semGravar.length === 5 && semGravar[3] === 'assistant:pronto', 'só a mensagem da pessoa sai: a resposta de mesmo texto fica', semGravar);
    await sm.closeSession(key);
    db.close();
}

console.log('\n=== S514-4 — o resumo falhou: nada é descartado, o corte é declarado e a próxima mensagem tenta de novo ===');
{
    const { sm, sc, db, key } = novaSessao('falha');
    let tentativas = 0;
    (sm as any).contextCompressor = { resumir: async () => { tentativas++; throw new Error('modelo fora do ar'); } };
    const t = await sm.getOrCreateSession(key);
    for (let i = 1; i <= 10; i++) {
        await sm.recordUserMessage(key, texto(i, 'u'));
        await sm.recordAssistantMessage(key, texto(i, 'a'));
    }
    await t.flush();
    const r = await sc.buildLLMMessages(key, 'PROMPT', 'atual', undefined, undefined, undefined, janela(8192));
    assert(tentativas === 1 && sm.getCheckpointSummary(key) === null, 'falhou: sem checkpoint (as mensagens não viram "resumidas")');
    assert(r.messages.some(m => m.role === 'system' && /\[corte do sistema: \d+ mensagem\(ns\) mais antiga\(s\)/.test(m.content)),
        'o que não coube no histórico vem declarado ao modelo');
    const { messages } = await sm.buildContext(key, '');
    assert(messages.filter(m => m.role === 'user' || m.role === 'assistant').length === 20, 'as 20 mensagens continuam na conversa');
    await sc.buildLLMMessages(key, 'PROMPT', 'atual', undefined, undefined, undefined, janela(8192));
    assert(tentativas === 2, 'o turno seguinte tenta resumir de novo');
    await sm.closeSession(key);
    db.close();
}

console.log('\n=== S514-5 — sem resumo ainda, buildContext devolve a conversa inteira (antes: as últimas 10 entradas, ferramentas incluídas) ===');
{
    const { sm, db, key } = novaSessao('sem-resumo');
    const t = await sm.getOrCreateSession(key);
    for (let i = 1; i <= 6; i++) {
        await sm.recordUserMessage(key, `pergunta ${i}`);
        await sm.recordToolCall(key, 'exec_command', `{"cmd":"ls ${i}"}`);
        await sm.recordToolResult(key, 'exec_command', `saida ${i}`, true);
        await sm.recordAssistantMessage(key, `resposta ${i}`);
    }
    await t.flush();
    const { messages } = await sm.buildContext(key, '');
    const conversa = messages.filter(m => m.role === 'user' || m.role === 'assistant').map(m => m.content);
    assert(conversa.includes('pergunta 1') && conversa.length === 12, `as 12 mensagens da conversa (${conversa.length})`, conversa);
    await sm.closeSession(key);
    db.close();
}

console.log('\n=== S514-6 — ContextCompressor.resumir: o resumo anterior e TODAS as mensagens vão ao modelo; vazio é falha ===');
{
    const recebidos: string[] = [];
    let resposta = 'resumo novo';
    const pf = { getProvider: () => ({ chat: async (msgs: Array<{ content: string }>) => { recebidos.push(msgs.map(m => m.content).join('\n')); return { content: resposta }; } }) };
    const c = new ContextCompressor(pf as any);
    const msgs = Array.from({ length: 8 }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', content: `msg-${i + 1}` }));
    const r = await c.resumir('RESUMO-ANTERIOR', msgs, 1500);
    assert(r === 'resumo novo', 'devolve o texto do modelo');
    assert(recebidos[0].includes('RESUMO-ANTERIOR'), 'o resumo anterior vai junto para ser incorporado');
    assert(msgs.every(m => recebidos[0].includes(m.content)), 'as 8 mensagens vão ao modelo (antes: as 4 últimas ficavam de fora e sumiam)');
    resposta = '   ';
    let lancou = false;
    try { await c.resumir(null, msgs, 1500); } catch { lancou = true; }
    assert(lancou, 'resposta vazia é falha (antes: virava "Conversa anterior resumida.")');
}

console.log('\n=== S514-7 — sem orçamento por contagem: o histórico do agente é limitado só por tokens ===');
{
    const msgs = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `curta ${i + 1}` }));
    const b = new ContextBudget({ historyMaxTokens: 16000, maxHistoryMessages: undefined }).buildMessages({ systemPrompt: 's', recentMessages: msgs, currentUserMessage: 'x' });
    assert(b.filter(x => x.content.startsWith('curta ')).length === 20, '20 mensagens curtas cabem em 16.000 tokens: vão todas (antes: 6)');
    const padrao = new ContextBudget().buildMessages({ systemPrompt: 's', recentMessages: msgs, currentUserMessage: 'x' });
    assert(padrao.some(x => /\[corte do sistema: 14 mensagem\(ns\)/.test(x.content)), 'o orçamento padrão (6 mensagens) declara as 14 que ficaram de fora');
}

console.log('\n=== S514-8 — a conversa vai ao resumidor em partes que cabem na janela DELE (o modelo padrão), não só na do turno ===');
{
    const { sm, db, key } = novaSessao('partes');
    const chamadas: Array<{ anterior: string | null; marcas: string[] }> = [];
    (sm as any).contextCompressor = { ...resumidorFiel(chamadas), janelaDoResumidor: async () => janela(8192) };
    const t = await sm.getOrCreateSession(key);
    for (let i = 1; i <= 30; i++) {
        await sm.recordUserMessage(key, texto(i, 'u'));
        await sm.recordAssistantMessage(key, texto(i, 'a'));
    }
    await t.flush();
    // Turno num modelo de nuvem com o teto do .env em 16.000; 60 mensagens de ~290 tokens (~17 mil) passam dele.
    const r = await sm.compactarParaCaber(key, orcamentoDoHistorico(janela(1000000), { HISTORICO_MAX_TOKENS: '16000' } as NodeJS.ProcessEnv));
    const maiorParte = Math.max(...chamadas.map(c => c.marcas.length));
    assert(r.resumidas > 0 && chamadas.length > 1, `o resumidor de janela 8.192 recebeu a conversa em ${chamadas.length} partes (antes: 1 parte de até 16.000 tokens)`, r);
    assert(maiorParte * 290 <= 2048 + 290, `nenhuma parte passa do orçamento da janela do resumidor (2.048 tokens; maior parte: ${maiorParte} mensagens)`);
    assert(chamadas.slice(1).every(c => c.anterior !== null), 'cada parte incorpora o resumo da anterior');
    await sm.closeSession(key);
    db.close();
}

console.log('\n=== S514-9 — janela medida pequena: o teto total do contexto não corta o histórico que a compactação garantiu ===');
{
    const { sm, sc, db, key } = novaSessao('janela-pequena');
    (sm as any).contextCompressor = resumidorFiel([]);
    (sc as any).contextBuilder = { buildContext: async () => 'memória '.repeat(500) };
    const t = await sm.getOrCreateSession(key);
    for (let i = 1; i <= 10; i++) {
        await sm.recordUserMessage(key, texto(i, 'u'));
        await sm.recordAssistantMessage(key, texto(i, 'a'));
    }
    await t.flush();
    // Pedido atual longo (~1.700 tokens, prioridade acima do histórico) + prompt de sistema cheio: passa de 8.192 − 4.000.
    const r = await sc.buildLLMMessages(key, 'P'.repeat(20000), 'pedido '.repeat(850), 'k'.repeat(5000), undefined, undefined, janela(8192));
    await t.flush();
    const enviado = r.messages.map(m => m.content).join('\n');
    const { messages } = await sm.buildContext(key, '');
    const literais = messages.filter(m => m.role === 'user' || m.role === 'assistant').map(m => marca(m.content));
    const faltando = literais.filter(m => !enviado.includes(m));
    assert(literais.length > 0 && faltando.length === 0,
        `as ${literais.length} mensagens que ficaram literais depois do resumo vão ao modelo (antes: maxCtx=8.192 − 4.000 de reserva cortava o histórico)`, faltando);
    await sm.closeSession(key);
    db.close();
}

console.log('\n=== S514-10 — resumo determinístico (sem LLM): encadeado, mas com teto que corta o mais ANTIGO, declarado ===');
{
    const { sm, db } = novaSessao('fallback');
    const novo = [{ seq: 1, role: 'user', content: 'PEDIDO-MAIS-NOVO', ts: '' }];
    const r: string = (sm as any).fallbackSummary('antigo '.repeat(2000), novo, 'sid');
    assert(r.length <= 6000, `o resumo encadeado não passa de ${6000} caracteres (${r.length}; antes: crescia a cada compactação)`);
    assert(r.includes('PEDIDO-MAIS-NOVO') && r.startsWith('[corte do sistema:'), 'o mais novo fica; o corte é do começo e é declarado', r.slice(0, 80));
    db.close();
}

console.log(`\n${'─'.repeat(60)}`);
console.log(`S514 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
}

main()
    .catch((err) => { console.error('S514 erro inesperado:', err); failed++; })
    .finally(() => { process.exit(failed > 0 ? 1 : 0); });
