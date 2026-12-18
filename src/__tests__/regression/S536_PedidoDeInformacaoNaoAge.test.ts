/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S536 (18/12/2026): pergunta "como faço…?" recebe o fato do roteador — explicar, não fazer.
 *
 * Achado A da medição real da etapa 1 (Qwen4 local, 4 de 4 execuções, main e ramo): "como faço para adicionar as
 * músicas novas na playlist?" foi para `information` (o roteador acertou), mas o agente leu o LEIA-ME e editou a
 * playlist sem ninguém pedir. O agente não recebia a decisão do roteador.
 *
 *   1 — diretivaDoPedidoDeInformacao: só `information`, só com certeza do roteador, nunca no passo de objetivo.
 *   2 — fiação: a diretiva entra no contexto do turno (skillContext), depois das dicas da categoria.
 *
 * Execução: npx ts-node src/__tests__/regression/S536_PedidoDeInformacaoNaoAge.test.ts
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

function main(): void {
    console.log('\n=== S536-1 — quando a diretiva entra ===');
    const conversa = { channel: 'telegram', chatId: 'u' } as any;
    const d = AgentLoop.diretivaDoPedidoDeInformacao({ category: 'information', confidence: 0.9 }, conversa);
    assert(/\[PEDIDO DE INFORMAÇÃO\]/.test(d) && /não pediu que você faça/.test(d), 'information com certeza: diz que o usuário pediu para saber', d);
    assert(/não altere arquivos, serviços nem configurações/.test(d) && /pergunte antes de fazer/.test(d), 'não alterar; na dúvida, perguntar', d);
    assert(/Pode ler e consultar/.test(d), 'ler e consultar continua permitido', d);
    assert(AgentLoop.diretivaDoPedidoDeInformacao({ category: 'information', confidence: 0.9 }, undefined) === d, 'sem canal, igual');
    assert(AgentLoop.diretivaDoPedidoDeInformacao({ category: 'system_operation', confidence: 0.9 }, conversa) === '', 'pedido para agir: sem diretiva');
    assert(AgentLoop.diretivaDoPedidoDeInformacao({ category: 'creation', confidence: 0.9 }, conversa) === '', 'criação: sem diretiva');
    assert(AgentLoop.diretivaDoPedidoDeInformacao({ category: 'information', confidence: 0.5 }, conversa) === '', 'roteador sem certeza: sem diretiva');
    assert(AgentLoop.diretivaDoPedidoDeInformacao({ category: 'information', confidence: 0.65 }, conversa) !== '', 'no corte de 0.65, entra (mesmo corte do buildToolDefs)');
    const passo = { ...conversa, goalTrace: { goalId: 'g', stepId: 's' } };
    assert(AgentLoop.diretivaDoPedidoDeInformacao({ category: 'information', confidence: 0.9 }, passo) === '', 'passo de objetivo: sem diretiva (o plano já decidiu agir)');

    console.log('\n=== S536-2 — fiação ===');
    const src = fs.readFileSync(path.join(__dirname, '../../loop/AgentLoop.ts'), 'utf-8');
    assert(/const diretivaDeInformacao = AgentLoop\.diretivaDoPedidoDeInformacao\(intentDecision, channelContext\);\s*\n(\s*\/\/[^\n]*\n)?\s*if \(diretivaDeInformacao\) \{\s*\n\s*skillContext = skillContext \? `\$\{diretivaDeInformacao\}\\n\\n\$\{skillContext\}` : diretivaDeInformacao;/.test(src),
        'a diretiva entra no COMEÇO do skillContext do turno (o bloco é cortado pelo fim)');
    const posDica = src.indexOf('const reflectionHint = this.reflectionMemory.findCategoryHints(intentDecision.category);');
    const posDiretiva = src.indexOf('const diretivaDeInformacao = AgentLoop.diretivaDoPedidoDeInformacao(');
    const posUso = src.indexOf('skillContext', posDiretiva + 200);
    assert(posDica > 0 && posDiretiva > posDica && posUso > posDiretiva, 'depois das dicas da categoria, antes do uso do skillContext', { posDica, posDiretiva, posUso });

    // O corte do bloco [HABILIDADES] é pelo fim: no começo, a diretiva sobrevive a um bloco que passa do teto.
    const { blocoDeSkillsNoLimite } = require('../../loop/ContextBuilder');
    const cortado: string = blocoDeSkillsNoLimite(`${d}\n\n${'x'.repeat(10_000)}`, 500);
    assert(cortado.startsWith(d) && /corte do sistema/.test(cortado), 'com bloco grande, a diretiva continua inteira', cortado.slice(0, 120));

    console.log(`\nS536 RESULTADO: ${passed} passou | ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main();
