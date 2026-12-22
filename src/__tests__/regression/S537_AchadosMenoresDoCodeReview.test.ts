/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S537 (18/12/2026): os achados menores do code-review do ramo da etapa 1 da comunicação.
 *
 *   1 — Telegram: `\n` literal só vira quebra quando o texto inteiro veio escapado, e nunca dentro de código
 *       ("D:\IA\newclaw" num recibo virava "D:\IA" + quebra + "ewclaw").
 *   2 — avisos de reinício: hora em outro deslocamento do fuso leva o próprio; linha do fuso só quando há hora no aviso.
 *   3 — relato: frase que já termina em ? ou ! não ganha ponto.
 *   4 — aviso de início sai antes da rejeição do plano sem etapa de resposta.
 *   5 — recibo de ligação na memória mantém a relação.
 *   6 — diretiva da resposta final declara o corte do pedido.
 *
 * Execução: npx ts-node src/__tests__/regression/S537_AchadosMenoresDoCodeReview.test.ts
 */
// Antes de qualquer Date: fuso com horário de verão, para medir o caso 2 (janeiro UTC-05:00, julho UTC-04:00).
process.env.TZ = 'America/New_York';

import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import { mdToTelegramHTML } from '../../shared/TelegramFormatter';
import { fusoLocal, quandoParaOUsuario } from '../../shared/horaLocal';
import { ReinicioDoProcesso, type TurnoEmAndamento } from '../../core/ReinicioDoProcesso';
import { fecharFrase, montarRelatoDeProgresso } from '../../loop/relatoDeProgresso';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { MemoryManager } from '../../memory/MemoryManager';
import { EmbeddingService } from '../../memory/EmbeddingService';
import { MemoryWriteTool } from '../../tools/memory_write';
import type { Goal, PlanStep } from '../../loop/GoalTypes';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  OK ${msg}`); passed++; }
    else { console.error(`  FALHOU: ${msg}`, detail ?? ''); failed++; }
}

async function quieto<T>(f: () => Promise<T>): Promise<T> {
    const orig = { log: console.log, info: console.info, warn: console.warn, debug: console.debug };
    console.log = console.info = console.warn = console.debug = () => undefined;
    try { return await f(); } finally { Object.assign(console, orig); }
}

async function main(): Promise<void> {
    console.log('\n=== S537-1 — Telegram: \\n literal ===');
    {
        assert(mdToTelegramHTML('Pronto\\nSegunda linha') === 'Pronto\nSegunda linha', 'texto todo escapado: \\n vira quebra (o caso de antes continua)');
        const recibo = 'Pronto!\n\n📝 O que foi alterado:\n• Guardou: "D:\\IA\\newclaw"';
        assert(mdToTelegramHTML(recibo).includes('"D:\\IA\\newclaw"'), 'texto com quebra real: o caminho Windows fica inteiro', mdToTelegramHTML(recibo));
        const codigo = mdToTelegramHTML('Rode `C:\\novo\\teste.bat` e veja\\nfim');
        assert(codigo.includes('<code>C:\\novo\\teste.bat</code>') && codigo.endsWith('veja\nfim'), 'dentro de código fica literal; fora, a quebra escapada é trocada', codigo);
    }

    console.log('\n=== S537-2 — avisos de reinício ===');
    {
        const inverno = new Date(2026, 0, 10, 1, 30);
        const verao = new Date(2026, 6, 10, 9, 0);
        assert(fusoLocal(inverno) !== fusoLocal(verao), 'o fuso do teste tem horário de verão (pré-condição)', [fusoLocal(inverno), fusoLocal(verao)]);
        const dita = quandoParaOUsuario(inverno, verao);
        assert(dita === `em 10/01 às 01:30 (${fusoLocal(inverno)})`, 'hora em outro deslocamento leva o próprio fuso', dita);
        assert(quandoParaOUsuario(new Date(2026, 6, 10, 8, 0), verao) === 'às 08:00', 'mesmo deslocamento: sem fuso (a linha do fim o diz)');

        const repetido: TurnoEmAndamento = { correlationId: 'r1', canal: 'telegram', usuario: 'outra', conversa: 'outra', texto: 'gere o relatório', metadata: undefined, iniciadoEm: verao, retomadas: 1 };
        const dono = { canal: 'telegram', conversa: 'dono' };
        const soRepetido = ReinicioDoProcesso.planoDaVolta(verao, dono, undefined, [repetido]).avisos.find(a => a.destino.conversa === 'outra');
        assert(!!soRepetido && /Fui reiniciado de novo/.test(soRepetido.texto) && !/Horário desta máquina/.test(soRepetido.texto),
            'só o aviso de repetição (sem hora): sem a linha do fuso', soRepetido?.texto);
        const retomado = ReinicioDoProcesso.planoDaVolta(verao, dono, undefined, [{ ...repetido, retomadas: 0 }]).avisos.find(a => a.destino.conversa === 'outra');
        assert(!!retomado && /seu pedido feito às 09:00/.test(retomado.texto) && /Horário desta máquina/.test(retomado.texto),
            'aviso de retomada (com hora): a linha do fuso continua', retomado?.texto);
    }

    console.log('\n=== S537-3 — relato: pontuação de fim ===');
    {
        assert(fecharFrase('▶ Agora: Conferir se o serviço responde?') === '▶ Agora: Conferir se o serviço responde?', 'termina em ?: sem ponto');
        assert(fecharFrase('Pronto!') === 'Pronto!' && fecharFrase('Cortado…') === 'Cortado…', 'termina em ! ou …: sem ponto');
        assert(fecharFrase('▶ Agora: Conferir') === '▶ Agora: Conferir.', 'sem pontuação: ganha o ponto');
        const passo = { id: 's1', description: 'interno', resumoParaOUsuario: 'Conferir se o serviço responde?', status: 'pending', fallbackSteps: [] } as unknown as PlanStep;
        const relato = montarRelatoDeProgresso({ currentPlan: [passo], attempts: [] } as unknown as Goal, 0, 0, 120_000);
        assert(relato.includes('▶ Agora: Conferir se o serviço responde?\n') && !relato.includes('?.'), 'no relato real: "…responde?" sem ponto depois', relato);
    }

    console.log('\n=== S537-4 — aviso de início antes da rejeição do plano ===');
    {
        const src = fs.readFileSync(path.join(__dirname, '../../loop/GoalExecutionLoop.ts'), 'utf-8');
        const aviso = src.indexOf('[AVISO-DE-INICIO]');
        const rejeicao = src.indexOf('if (this.rejectPlanWithoutAnswerStep(goal, initialPlan, initialCriteria))');
        assert(aviso > 0 && rejeicao > 0 && aviso < rejeicao, 'o aviso sai antes do retorno por plano sem etapa de resposta', { aviso, rejeicao });
        assert((src.match(/\[AVISO-DE-INICIO\]/g) ?? []).length === 1, 'um só ponto de envio');
    }

    console.log('\n=== S537-5 — recibo da ligação com a relação ===');
    {
        const db = new (Database as any)(':memory:');
        new EmbeddingService(db);
        const escrita = new MemoryWriteTool(new MemoryManager(db, 'http://mock-ollama:11434'));
        await quieto(() => escrita.execute({ action: 'create', id: 'n_a', type: 'fact', name: 'servidor de música', content: 'x' }));
        await quieto(() => escrita.execute({ action: 'create', id: 'n_b', type: 'fact', name: 'playlist', content: 'y' }));
        const ligou = await quieto(() => escrita.execute({ action: 'connect', from: 'n_a', to: 'n_b', relation: 'related_to' }));
        assert(ligou.alteracao === 'Ligou "servidor de música" a "playlist" (relação: relacionado)', 'a linha diz os dois nomes e a relação', ligou.alteracao);
        assert(!/não vale/.test(ligou.output), 'relação válida: sem aviso de troca', ligou.output);
        // "hosts" não vale de fact para fact: o grafo grava related_to. O recibo diz a gravada, não a pedida.
        const trocada = await quieto(() => escrita.execute({ action: 'connect', from: 'n_b', to: 'n_a', relation: 'hosts' }));
        assert(trocada.alteracao === 'Ligou "playlist" a "servidor de música" (relação: relacionado)', 'relação inválida: o recibo diz a que foi gravada', trocada.alteracao);
        assert(/\[related_to\]/.test(trocada.output) && /"hosts" não vale para esses tipos de nó; gravada como "related_to"/.test(trocada.output),
            'a saída para o agente diz a troca', trocada.output);
        const gravada = (db.prepare('SELECT relation FROM memory_edges WHERE from_node = ? AND to_node = ?').get('n_b', 'n_a') as { relation: string } | undefined)?.relation;
        assert(gravada === 'related_to', 'é mesmo a relação gravada no banco', gravada);
    }

    console.log('\n=== S537-6 — diretiva da resposta final ===');
    {
        const curto = GoalExecutionLoop.diretivaDaRespostaFinal('Como faço\n para adicionar?');
        assert(curto.includes('«Como faço para adicionar?».') && !/cortado/.test(curto), 'pedido curto: inteiro, sem aviso de corte', curto);
        const longo = GoalExecutionLoop.diretivaDaRespostaFinal(`${'a'.repeat(700)} e a pergunta no fim?`);
        assert(/«a{600}…» \(pedido cortado aqui: 600 de 721 caracteres\)\./.test(longo), 'pedido longo: o corte é declarado, com o tamanho', longo.slice(600, 760));
    }

    console.log(`\nS537 RESULTADO: ${passed} passou | ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(e => { console.error('ERRO NÃO TRATADO:', e); process.exit(1); });
