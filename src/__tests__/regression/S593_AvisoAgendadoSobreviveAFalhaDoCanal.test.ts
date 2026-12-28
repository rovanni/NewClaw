/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S593 (28/12/2026)
 *
 * O aviso agendado que o canal não confirmou fica na fila e chega depois; só entra no histórico quando chega.
 *
 * INCIDENTE (produção, 28/12/2026 13:30): `sendMessage` falhou por rede no envio de um aviso agendado. O adaptador só registrou
 * o erro no log: o aviso se perdeu, e o histórico da conversa o guardaria como enviado.
 *
 * REGRESSÃO SE: a falha do canal perder o aviso; ele entrar no histórico sem ter chegado; o reenvio não dizer de quando é, ou
 * não avisar que pode repetir quando o resultado é desconhecido; o reinício perder a fila; a cópia no painel não sair, ou sair
 * mais de uma vez; o aviso entregue ficar na fila; ou o disparo voltar a enviar sem pedir confirmação.
 *
 * Execução: npx ts-node src/__tests__/regression/S593_AvisoAgendadoSobreviveAFalhaDoCanal.test.ts
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { HttpError } from 'grammy';
import { ErroDeEnvio } from '../../channels/ChannelAdapter';
import { TelegramAdapter } from '../../channels/TelegramAdapter';
import { EntregaDosAgendados, type AvisoAgendado } from '../../services/EntregaDosAgendados';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const AVISO: AvisoAgendado = { tarefa: 3, canal: 'telegram', conversa: 'c-S593', texto: 'Prova remarcada' };
const MIN = 60_000;

(async () => {
    console.log('\n🧪 S593 — aviso agendado sobrevive à falha do canal\n');

    const db = new Database(':memory:');
    let agora = new Date('2026-12-28T13:30:00Z').getTime();
    let erro: Error | undefined;
    const saiu: AvisoAgendado[] = [];
    const historico: string[] = [];
    const painel: string[] = [];
    const nova = () => new EntregaDosAgendados({
        db, agora: () => new Date(agora), canalEnvia: c => c !== 'whatsapp',
        enviar: async (a) => { if (erro) throw erro; saiu.push(a); },
        registrar: async (a) => { historico.push(a.texto); },
        gravarNoPainel: (t) => { painel.push(t); },
    });
    const naFila = () => (db.prepare('SELECT COUNT(*) AS n FROM avisos_agendados_na_fila').get() as { n: number }).n;
    let fila = nova();

    assert(await fila.entregar(AVISO) === true && saiu[0].texto === 'Prova remarcada' && historico.join() === 'Prova remarcada' && naFila() === 0, 'canal bom: sai sem mudança, entra no histórico e deixa a fila', { saiu, historico });

    erro = new ErroDeEnvio('conexão não abriu', 'recusado');
    assert(await fila.entregar({ ...AVISO, opcoes: [{ label: 'Ok', value: 'ok' }] }) === false && naFila() === 1 && historico.length === 1, 'canal fora: fica na fila e não entra no histórico', historico);
    erro = undefined;
    await fila.despachar();
    assert(saiu.length === 1, 'antes da espera, não tenta');
    agora += MIN;
    await fila.despachar();
    assert(saiu.length === 2 && saiu[1].texto.endsWith('Prova remarcada') && /^🕐 Aviso de /.test(saiu[1].texto) && saiu[1].opcoes?.[0].value === 'ok', 'depois de 1 min chega, dizendo de quando é, com os botões', saiu[1]);
    assert(historico.length === 2 && historico[1] === saiu[1].texto && naFila() === 0, 'e só então entra no histórico', historico);

    // Resultado desconhecido, três falhas e um reinício no meio.
    erro = new Error('Network request failed');
    await fila.entregar(AVISO);
    agora += MIN; await fila.despachar();
    assert(painel.length === 0, 'duas falhas: sem cópia no painel');
    fila.parar();
    fila = nova();
    fila.recuperarAposReinicio();
    agora += 2 * MIN; await fila.despachar();
    assert(painel.length === 1 && painel[0].includes('Prova remarcada'), 'terceira falha: cópia no painel; o reinício não perdeu a fila nem a contagem', painel);
    agora += 4 * MIN; await fila.despachar();
    assert(painel.length === 1 && naFila() === 1, 'quarta falha: sem outra cópia, e continua na fila');
    erro = undefined;
    agora += 8 * MIN; await fila.despachar();
    assert(saiu.length === 3 && saiu[2].texto.startsWith('↻') && naFila() === 0, 'resultado desconhecido: o reenvio diz que pode ter chegado antes', saiu[2]);

    // Cortado no meio do envio por um reinício: a linha está sem próxima tentativa.
    db.prepare(`INSERT INTO avisos_agendados_na_fila (tarefa, canal, conversa, texto, criado_em) VALUES (3, 'telegram', 'c', 'Cortado', ?)`).run(new Date(agora).toISOString());
    await fila.despachar();
    assert(saiu.length === 3, 'um envio em curso não é mandado de novo');
    fila.recuperarAposReinicio();
    await Promise.all([fila.despachar(), fila.despachar()]);
    assert(saiu.length === 4 && saiu[3].texto.startsWith('↻') && saiu[3].texto.endsWith('Cortado'), 'o cortado volta marcado, e duas passadas juntas mandam uma vez', saiu.slice(3));
    assert(await fila.entregar({ ...AVISO, canal: 'whatsapp' }) === false && painel.length === 2 && painel[1] === 'Prova remarcada' && naFila() === 0, 'canal que não envia sozinho: vai ao painel, sem fila sem fim', painel);
    fila.parar();

    // O adaptador real, com o erro da produção: sem o pedido de confirmação ele engole a falha; com ele, ela sobe.
    const tg = Object.create(TelegramAdapter.prototype) as TelegramAdapter;
    Object.assign(tg, { bot: { api: { sendMessage: async () => { throw new HttpError("Network request for 'sendMessage' failed!", new Error('rede')); } } } });
    const envia = (confirmarEntrega: boolean) => tg.sendToChat('1', { text: 'x', format: 'markdown', confirmarEntrega }).then(() => 'silêncio', (e: Error) => e.name);
    assert(await envia(false) === 'silêncio' && await envia(true) === 'ErroDeEnvio', 'a falha de rede do Telegram só sobe com confirmarEntrega');

    const fonte = fs.readFileSync(path.join(__dirname, '../../core/AgentController.ts'), 'utf-8');
    assert(/new EntregaDosAgendados\(\{[\s\S]{0,400}sendToChat\([^\n]*confirmarEntrega: true/.test(fonte) && /await this\.agendados\.entregar\(\{ tarefa: taskId/.test(fonte), 'o disparo entrega pela fila, com confirmação');
    assert(/this\.agendados\.recuperarAposReinicio\(\);\s+void this\.agendados\.despachar\(\);\s+this\.scheduler\.startAll\(\);/.test(fonte), 'no boot, a fila é recuperada antes dos timers');

    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
})();
