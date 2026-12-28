/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S587 (27/12/2026, ADR-014)
 *
 * ORIGEM: o ffmpeg terminou com código 0 e avisou "Output file is empty"; o juiz de conclusão, num modelo local pequeno, aprovou.
 *
 * O que o modelo decide foi medido com modelos reais (números no PR). Aqui se confere o que é determinístico: a orientação chega
 * ao juiz no pedido real do motor, com as duas ressalvas que evitam reprovar trabalho certo.
 *
 * REGRESSÃO SE: a orientação ou uma das ressalvas sumir do pedido ao juiz de conclusão.
 *
 * Execução: npx ts-node src/__tests__/regression/S587_CodigoZeroNaoProvaOResultado.test.ts
 */
import { ValidationEngine } from '../../validation/ValidationEngine';
import { criarRegistroPadrao } from '../../validation/motorPadrao';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

async function pedidoAoJuiz(tipo: string, entradas: Record<string, string>): Promise<string> {
    let enviado = '';
    const fabrica = {
        getBudgetAuxiliar: () => ({ timeoutMs: 5000 }),
        chatWithFallback: async (mensagens: Array<{ content: string }>) => {
            enviado = mensagens.map(m => m.content).join('\n');
            return { status: 'error', content: 'sem modelo no teste', attempts: [] };
        },
    };
    await new ValidationEngine(fabrica as never, criarRegistroPadrao()).validar(tipo as never, entradas as never, {}).catch(() => undefined);
    return enviado;
}

async function main(): Promise<void> {
    console.log('\n=== S587 — código de saída 0 não prova o resultado ===\n');
    const conclusao = await pedidoAoJuiz('conclusao_do_objetivo', {
        pedido: 'Corte o vídeo.', alvo: 'OBJETIVO: Corte o vídeo.', resultados: '- exec_command [exit code: 0]: Output file is empty',
    });
    assert(conclusao.includes('Output file is empty'), 'o pedido real do motor foi capturado', conclusao.slice(0, 200));
    assert(conclusao.includes('O código de saída 0 diz só que o comando terminou'), 'a orientação chega ao juiz de conclusão');
    assert(conclusao.includes('Aviso que não atinge o resultado não reprova'), 'com a ressalva do aviso sem efeito');
    assert(conclusao.includes('zero pode ser a resposta certa'), 'e a do zero que é a resposta');
    assert(conclusao.includes('saída vazia sem mensagem de erro é sucesso'), 'a regra da edição sem saída continua');

    console.log(`\nS587 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
