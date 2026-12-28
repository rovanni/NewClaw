/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S588 (28/12/2026)
 *
 * O disparo agendado que passa pelo agente pode terminar em silêncio, e o aviso que sai entra no histórico da conversa.
 *
 * INCIDENTE (produção, 28/12/2026): uma tarefa a cada 30 min tinha na instrução "sem e-mails novos → NÃO envie nenhuma
 * mensagem". O disparo entregava toda resposta do turno, e três rodadas seguidas sem novidade mandaram "(sem avisos — …)", "—"
 * e um texto de 126 caracteres. Nenhum aviso escrito pelo agente ficava no histórico (só a chamada de ferramenta), então "me
 * fala mais desse" não tinha a que se referir no turno seguinte.
 *
 * No mesmo dia, às 11:00, dois vigilantes dispararam juntos: o segundo bateu na trava de turno, não rodou, e a pessoa recebeu
 * "Ainda estou processando sua mensagem anterior" sem ter mandado nada.
 *
 * REGRESSÃO SE: dois disparos da mesma conversa rodarem ao mesmo tempo ou um deles se perder; a recusa por turno em curso
 * chegar à pessoa como aviso; o pedido ao agente deixar de dizer como silenciar; a marca ou um texto sem conteúdo ("—") for entregue; um
 * aviso de verdade (texto curto, emoji, número, outro alfabeto) for calado; a marca vazar para o usuário; o recibo do que foi
 * alterado sumir com a marca; o aviso entregue não for gravado; ou o disparo voltar a entregar sem passar por aqui.
 *
 * Execução: npx ts-node src/__tests__/regression/S588_DisparoAgendadoPodeFicarEmSilencio.test.ts
 */
import fs from 'fs';
import path from 'path';
import { MessageBus } from '../../channels/MessageBus';
import { MARCA_SEM_AVISO, avisoDoDisparo, entregarAvisoDoDisparo, pedidoDaTarefaAgendada } from '../../services/SchedulerService';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

(async () => {
    console.log('\n🧪 S588 — disparo agendado em silêncio\n');

    const pedido = pedidoDaTarefaAgendada('Confira a caixa. Sem novidade, NÃO envie nada.');
    assert(pedido.startsWith('[AGENDADO] Confira a caixa. Sem novidade, NÃO envie nada.'), 'o pedido leva a instrução gravada, inteira');
    assert(pedido.includes(MARCA_SEM_AVISO) && /se a tarefa falhou, escreva o aviso/.test(pedido), 'e diz como silenciar, e que falha não silencia');

    for (const t of [MARCA_SEM_AVISO, `  ${MARCA_SEM_AVISO}\n`, `**${MARCA_SEM_AVISO}**`, `\`${MARCA_SEM_AVISO}\`.`, '—', '...', '', ' \n '])
        assert(avisoDoDisparo(t) === undefined, `não entrega ${JSON.stringify(t)}`, avisoDoDisparo(t));

    for (const t of ['Ok', '👍', '42', '📩 "Prova" — de Fulana', 'новое письмо', '新邮件'])
        assert(avisoDoDisparo(t) === t, `entrega ${JSON.stringify(t)}`, avisoDoDisparo(t));

    const recibo = '📝 O que foi alterado neste turno:\n• Atualizou: "x"';
    assert(avisoDoDisparo(`${MARCA_SEM_AVISO}\n\n${recibo}`) === recibo, 'marca com recibo: o recibo sai, sem a marca');

    const saiu: string[] = [];
    const gravado: string[] = [];
    const entregar = async (t: string) => { saiu.push(t); };
    const registrar = async (t: string) => { gravado.push(t); };
    assert(await entregarAvisoDoDisparo('—', entregar, registrar) === false && saiu.length === 0 && gravado.length === 0, 'silêncio: nada enviado nem gravado', { saiu, gravado });
    assert(await entregarAvisoDoDisparo('Novo concurso', entregar, registrar) === true && saiu.join() === 'Novo concurso' && gravado.join() === 'Novo concurso', 'aviso: enviado e gravado no histórico', { saiu, gravado });
    assert(await entregarAvisoDoDisparo('Outro', entregar, async () => { throw new Error('disco'); }) === true && saiu.length === 2, 'falha ao gravar não desfaz o envio');
    let gravouSemEnviar = false;
    const caiu = await entregarAvisoDoDisparo('X', async () => { throw new Error('canal fora'); }, async () => { gravouSemEnviar = true; }).then(() => false, () => true);
    assert(caiu && !gravouSemEnviar, 'envio que falha sobe o erro e não é gravado como enviado');

    // A ligação: o disparo do agente passa pelas duas funções.
    const fonte = fs.readFileSync(path.join(__dirname, '../../core/AgentController.ts'), 'utf-8');
    assert(/prompt = pedidoDaTarefaAgendada\(params\.message \|\| task\.label\)/.test(fonte), 'a tarefa custom usa o pedido com a regra de entrega');
    assert(/agentLoop\.process\(chatId, prompt, chatId, schedulerContext\)[\s\S]{0,600}await entregarAvisoDoDisparo\(/.test(fonte), 'a resposta do agente só sai por entregarAvisoDoDisparo');

    // Dois disparos no mesmo minuto: um depois do outro, os dois rodam, e outra conversa não espera.
    const bus = new MessageBus({ process: async () => 'ok' } as never, {} as never);
    const fila = bus['conversationQueues'];
    const ordem: string[] = [];
    let soltar = (): void => undefined;
    const presa = new Promise<void>(r => { soltar = r; });
    const alvo = { channel: 'telegram', userId: '1' };
    const espera = () => new Promise(r => setTimeout(r, 20));
    assert(bus.enfileirarNaConversa(alvo, async () => { ordem.push('a+'); await presa; ordem.push('a-'); }), 'o 1º disparo entra na fila');
    assert(bus.enfileirarNaConversa(alvo, async () => { ordem.push('b'); }), 'o 2º disparo entra na fila');
    bus.enfileirarNaConversa({ channel: 'telegram', userId: '2' }, async () => { ordem.push('outra'); });
    await espera();
    assert(ordem.join() === 'a+,outra', 'o 2º espera o 1º; outra conversa não espera', ordem);
    const daPessoa = fila.enqueue('telegram:1', async () => { ordem.push('pessoa'); });
    assert('sendAck' in daPessoa && daPessoa.sendAck, 'a mensagem que chega durante o disparo ainda recebe o "aguarde"', daPessoa);
    soltar();
    await espera();
    assert(ordem.join() === 'a+,outra,a-,b,pessoa', 'todos rodam, na ordem', ordem);
    fila.destroy();
    assert(/enfileirarNaConversa\(\{ channel, userId: chatId \}/.test(fonte) && /result\.concurrentTurnRejected\) throw/.test(fonte), 'o disparo entra pela fila, e a recusa não vira aviso');

    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
})();
