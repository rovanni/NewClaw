/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S591 (28/12/2026)
 *
 * A resposta chega legível no chat: tabela vira cartões, e o relatório interno da execução não é pedido ao modelo.
 *
 * INCIDENTE (produção, 28/12/2026): uma resposta com duas tabelas de 7 colunas chegou ao Telegram com os `|` e os `---` crus, e
 * a mesma ressalva em cada linha. Minutos depois, uma tarefa que parou antes do fim respondeu com "1) Executado com sucesso
 * 2) … 3) O loop foi interrompido (limite de ciclos)": o roteiro que o próprio sistema dava ao modelo.
 *
 * REGRESSÃO SE: um canal de chat receber a tabela crua; um valor da tabela sumir; código ou texto com `|` for tratado como
 * tabela; `<` ou `&` soltos derrubarem a formatação; ou a síntese voltar a pedir o relatório da execução.
 *
 * Execução: npx ts-node src/__tests__/regression/S591_RespostaLegivelNoChat.test.ts
 */
import fs from 'fs';
import path from 'path';
import { tabelasEmLista } from '../../shared/tabelaEmLista';
import { mdToTelegramHTML } from '../../shared/TelegramFormatter';
import { TelegramAdapter } from '../../channels/TelegramAdapter';
import { WhatsAppAdapter } from '../../channels/WhatsAppAdapter';
import { DiscordAdapter } from '../../channels/DiscordAdapter';
import { SignalAdapter } from '../../channels/SignalAdapter';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const TABELA = [
    '## Vagas', '',
    '| Instituição | Cargo | Salário | Fonte |',
    '|---|:---|---:|---|',
    '| 🥇 **UNI-A (XX)** — Centro | Professor | **R$ 10.000,00** | [Portal](https://exemplo.test/a?x=1&y=2) |',
    '| UNI-B | Assistente |  | — |',
    '', 'Fim.',
].join('\n');

(async () => {
    console.log('\n🧪 S591 — resposta legível no chat\n');

    const lista = tabelasEmLista(TABELA);
    assert(lista === [
        '## Vagas', '',
        '**🥇 UNI-A (XX) — Centro**', '- Cargo: Professor', '- Salário: **R$ 10.000,00**', '- Fonte: [Portal](https://exemplo.test/a?x=1&y=2)', '',
        '**UNI-B**', '- Cargo: Assistente', '- Fonte: —',
        '', 'Fim.'].join('\n'), 'cada linha vira um cartão; célula vazia não vira item', lista);
    assert(tabelasEmLista(lista) === lista, 'aplicar de novo não muda nada');
    assert(tabelasEmLista('| Dia | Tempo |\n|---|---|\n| Seg | sol |\n| Ter | chuva |') === '**Dia / Tempo**\n- Seg: sol\n- Ter: chuva', 'duas colunas: um item por linha');
    assert(tabelasEmLista('a | b | c\n--|--|--\n1 | 2 | 3 | 4') === '**1**\n- b: 2\n- c: 3\n- 4', 'sem barras nas pontas; célula além do cabeçalho não some', tabelasEmLista('a | b | c\n--|--|--\n1 | 2 | 3 | 4'));
    assert(tabelasEmLista('| A | B | C |\n|---|---|---|\n| x | `p | q` | r \\| s |') === '**x**\n- B: `p | q`\n- C: r | s', '| dentro de crases ou escapado é texto');
    assert(tabelasEmLista('| A | B |\n|---|---|') === 'A / B', 'só cabeçalho: os nomes ficam');
    for (const t of ['```\n| a | b |\n|---|---|\n| 1 | 2 |\n```', 'use a | b\n---\noutra', 'cat x | grep y', 'sem tabela', '| solta |'])
        assert(tabelasEmLista(t) === t, `não mexe em ${JSON.stringify(t)}`, tabelasEmLista(t));

    const html = mdToTelegramHTML('< 5 anos & P&D &amp; <b>ok</b> **x** `a<b` <script> [l](https://exemplo.test/?a=1&b=2)');
    assert(html === '&lt; 5 anos &amp; P&amp;D &amp; <b>ok</b> <b>x</b> <code>a&lt;b</code> &lt;script&gt; <a href="https://exemplo.test/?a=1&amp;b=2">l</a>'.replace('&lt;script&gt;', '&lt;script>'), '< e & soltos são escapados; tag aceita e código ficam', html);

    // O que cada canal manda de fato, pelo envio real do adaptador.
    const enviado: Record<string, string[]> = { telegram: [], telegramPuro: [], whatsapp: [], discord: [], signal: [] };
    const resposta = { text: TABELA, format: 'markdown' as const };
    const tg = Object.create(TelegramAdapter.prototype) as TelegramAdapter;
    await tg.send(resposta, { reply: async (t: string) => { enviado.telegram.push(t); } });
    await tg.send(resposta, { reply: async (t: string, o?: { parse_mode?: string }) => { if (o?.parse_mode) throw new Error('400'); enviado.telegramPuro.push(t); } });
    const dc = Object.create(DiscordAdapter.prototype) as DiscordAdapter;
    await dc.send(resposta, { send: async (t: string) => { enviado.discord.push(t); } });
    const sg = Object.create(SignalAdapter.prototype) as SignalAdapter;
    Object.assign(sg, { config: { phoneNumber: 'x' }, sendTextMessage: async (_n: string, t: string) => { enviado.signal.push(t); } });
    await sg.send(resposta, 'y');
    enviado.whatsapp.push((WhatsAppAdapter.prototype as unknown as { stripMarkdown(t: string): string }).stripMarkdown(TABELA));
    for (const [canal, textos] of Object.entries(enviado)) {
        const t = textos.join('\n');
        assert(!t.includes('|') && !t.includes('---') && ['UNI-A', 'Professor', '10.000,00', 'exemplo.test', 'UNI-B', 'Assistente'].every(v => t.includes(v)), `${canal}: sem tabela crua e sem perder valor`, t);
    }

    const fonte = fs.readFileSync(path.join(__dirname, '../../loop/AgentLoop.ts'), 'utf-8');
    assert(!/\(1\) o que foi executado com sucesso/.test(fonte) && /Não escreva um relatório da execução/.test(fonte), 'a síntese do trabalho interrompido pede a resposta, não o relatório');

    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
})();
