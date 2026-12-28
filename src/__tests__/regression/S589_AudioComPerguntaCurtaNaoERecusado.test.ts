/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S589 (28/12/2026)
 *
 * Pergunta curta falada chega ao agente; só a transcrição em laço é tratada como "sem fala".
 *
 * INCIDENTE (produção, 28/12/2026): a pessoa perguntou por voz "Como assim, remetente de teste?", o Whisper transcreveu, e o
 * filtro descartou a frase por começar com "como" e ter 5 palavras. A resposta foi "não consegui ouvir seu áudio". Desde
 * junho, a mesma regra descartou 11 áudios, nenhum em laço.
 *
 * REGRESSÃO SE: uma pergunta curta voltar a ser recusada, uma resposta curta repetida ("sim, sim, sim") for recusada, ou o laço
 * do Whisper passar como pedido.
 *
 * Execução: npx ts-node src/__tests__/regression/S589_AudioComPerguntaCurtaNaoERecusado.test.ts
 */
import { isLikelyHallucination } from '../../core/agentMediaHandlers';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`); failed++; }
}

console.log('\n🧪 S589 — pergunta curta por voz\n');
for (const t of ['Como assim, remitente de teste?', 'Como fazer uma gelatina?', 'Quanto é 600 mais 600?', 'Quando é 12 mais 45', 'Onde fica isso?', 'Quem é ele?', 'Que horas são agora?', 'Como você disse em inglês?', 'Sim, sim, sim.', 'Não, não, não!'])
    assert(!isLikelyHallucination(t), `é fala: "${t}"`);
for (const t of ['tente tente tente tente', '[Música]\n [Música]\n [Música]\n [Música]\n [Música]', 'tente tente tente tente tente tente', 'e aí e aí e aí e aí e aí e aí'])
    assert(isLikelyHallucination(t), `é laço: "${t.replace(/\n/g, ' ')}"`);

console.log(`\n${passed} passaram, ${failed} falharam`);
process.exit(failed > 0 ? 1 : 0);
