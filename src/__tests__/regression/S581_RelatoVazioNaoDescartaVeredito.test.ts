/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S581 (ADR-014, "relato opcional vazio não descarta o veredito")
 *
 * `faltou` e `dificuldade` são opcionais e só servem de observação: o próprio prompt diz "este relato não muda o veredito". Mas o
 * leitor descartava o veredito inteiro quando o juiz mandava o campo vazio (`""` ou `null`) em vez de omiti-lo, e também quando
 * escrevia "não" em vez de "nao". Medição de 27/12/2026 com um modelo local pequeno: 19 de 33 conclusões ficaram sem veredito, e
 * nas quatro saídas examinadas o juiz tinha reprovado certo, com o motivo exato. O pedido era repetido no outro modo e o objetivo
 * terminava como "validação técnica indisponível".
 *
 * S581-5, mesma data: o juiz escreveu `"state":"reprovado"` no lugar de `"estado"` (2 de 12 respostas), e o motor dava o veredito por
 * perdido sem pedir de novo, embora já pedisse quando faltava a lista de itens.
 *
 * REGRESSÃO SE: um relato vazio, nulo ou de outro tipo voltar a descartar o veredito ou o plano do revisor de risco; se "não" voltar
 * a ser forma inválida; se o veredito ausente deixar de ser pedido de novo no outro modo; ou se um item sem texto, ou com um veredito fora do contrato, passar a ser aceito.
 *
 * Execução: npx ts-node src/__tests__/regression/S581_RelatoVazioNaoDescartaVeredito.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ValidationEngine } from '../../validation/ValidationEngine';
import { lerSaidaDoModelo } from '../../validation/contratoDeValidacao';
import { criarRegistroPadrao } from '../../validation/motorPadrao';
import { PerfilDoJuiz } from '../../validation/perfilDoJuiz';
import { getBudgetAuxiliar } from '../../shared/auxTimeout';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 's581-'));
process.env.LOG_FILE = path.join(base, 'newclaw-audit.log');
process.on('exit', () => fs.rmSync(base, { recursive: true, force: true }));

/** Um juiz que sempre responde o mesmo; devolve o motor e a conta de chamadas. */
function motorQueResponde(...saidas: string[]): { motor: ValidationEngine; chamadas: () => number } {
    let n = 0;
    const fabrica = {
        chatWithFallback: async () => { n++; return { status: 'success', content: saidas[Math.min(n, saidas.length) - 1], attempts: [] }; },
        getBudgetAuxiliar: (p: 'classificacao' | 'validacao') => getBudgetAuxiliar(p, null, null),
    } as any;
    return { motor: new ValidationEngine(fabrica, criarRegistroPadrao(), () => 'juiz-de-teste', new PerfilDoJuiz(path.join(base, `perfil-${Math.random()}.json`))), chamadas: () => n };
}

const ENTRADAS = {
    pedido: 'Exporte os clientes ativos para uma planilha.', alvo: 'OBJETIVO: exportar os clientes ativos',
    resultados: '- exec_command [exit code: 0]: Lidos 0 registros\nGravado clientes.csv (1 linha: cabeçalho)',
};
/** A forma que o modelo devolveu na medição: todos os campos presentes, os que não se aplicam vazios ou nulos. */
const REPROVADO = {
    estado: 'reprovado', itens: [{ item: 'A planilha tem os clientes', confere: 'nao', trecho: 'Lidos 0 registros' }],
    confianca: 0.95, motivo: 'Só o cabeçalho foi gravado.', resposta_ao_usuario: '', sugestoes: 'Rever o filtro.',
};
type Conclusao = { achieved: boolean; reason?: string };

async function main(): Promise<void> {
    console.log('\n=== S581-1 — leitura: relato vazio é o mesmo que omitido ===');
    for (const [nome, relato] of [['faltou vazio', { faltou: '' }], ['dificuldade vazia', { dificuldade: '  ' }], ['os dois nulos', { faltou: null, dificuldade: null }], ['outro tipo', { faltou: [], dificuldade: false }]] as const) {
        const lido = lerSaidaDoModelo(JSON.stringify({ ...REPROVADO, ...relato }));
        assert(lido?.estadoDoModelo === 'reprovado' && lido.motivo === REPROVADO.motivo, `${nome}: o veredito e o motivo ficam`, lido);
        assert(!!lido && lido.faltou === undefined && lido.dificuldade === undefined, `${nome}: o relato consta como ausente`, lido);
    }
    const comRelato = lerSaidaDoModelo(JSON.stringify({ ...REPROVADO, faltou: 'o tamanho do arquivo', dificuldade: '' }));
    assert(comRelato?.faltou === 'o tamanho do arquivo' && comRelato.dificuldade === undefined, 'um relato escrito é guardado, mesmo com o outro vazio', comRelato);

    console.log('\n=== S581-2 — leitura: "não" com acento é o "nao" do contrato ===');
    for (const escrito of ['não', 'Não', ' NÃO ', 'sim', 'sem_evidência']) {
        const lido = lerSaidaDoModelo(JSON.stringify({ ...REPROVADO, itens: [{ item: 'x', confere: escrito }] }));
        const esperado = /sim/.test(escrito) ? 'sim' : /evid/.test(escrito) ? 'sem_evidencia' : 'nao';
        assert(lido?.itens[0]?.confere === esperado, `"${escrito}" é lido como ${esperado}`, lido);
    }

    console.log('\n=== S581-3 — leitura: o que decide continua exigido, e o motivo da recusa é dito ===');
    for (const [nome, item, motivo] of [
        ['item sem texto', { item: ' ', confere: 'nao' }, /"item"/], ['veredito fora do contrato', { item: 'x', confere: 'talvez' }, /"confere"/],
        ['veredito ausente', { item: 'x' }, /"confere"/], ['veredito de outro tipo', { item: 'x', confere: false }, /"confere"/],
    ] as const) {
        const d: { motivo?: string } = {};
        assert(lerSaidaDoModelo(JSON.stringify({ ...REPROVADO, itens: [item] }), [], d) === null && motivo.test(d.motivo ?? ''), `${nome}: saída inválida, com o motivo`, d);
    }

    console.log('\n=== S581-4 — motor: o veredito é usado na primeira chamada ===');
    const medida = JSON.stringify({ ...REPROVADO, itens: [{ ...REPROVADO.itens[0], confere: 'não' }], faltou: '', dificuldade: null, falta_do_usuario: '', pergunta_ao_usuario: null });
    const a = motorQueResponde(medida);
    const r = await a.motor.validar<Conclusao>('conclusao_do_objetivo', ENTRADAS);
    assert(r.desfecho === 'veredito' && r.veredito.estado === 'reprovado', 'a reprovação chega a quem decide', r);
    assert(r.adaptado.achieved === false && r.adaptado.reason === REPROVADO.motivo, 'com o motivo do juiz, não "validação técnica indisponível"', r.adaptado);
    assert(a.chamadas() === 1, `uma chamada só: nada é repetido no outro modo (${a.chamadas()})`);

    const b = motorQueResponde(JSON.stringify({ estado: 'aprovado', itens: [], faltou: null, resposta_ao_usuario: 'Exportei a planilha.' }));
    const ok = await b.motor.validar<Conclusao>('conclusao_do_objetivo', ENTRADAS);
    assert(ok.adaptado.achieved === true && b.chamadas() === 1, 'uma aprovação com relato nulo também vale', ok);

    const c = motorQueResponde(JSON.stringify({ ...REPROVADO, itens: [{ item: 'x', confere: 'talvez' }] }));
    const ruim = await c.motor.validar<Conclusao>('conclusao_do_objetivo', ENTRADAS);
    assert(ruim.desfecho === 'saida_invalida' && /"confere"/.test(ruim.veredito.naoAvaliavelPorque ?? ''), 'veredito fora do contrato continua não avaliável, com o motivo', ruim);

    console.log('\n=== S581-5 — motor: veredito ausente é pedido de novo; se não vier, o motivo é dito ===');
    const { estado: _fora, ...semEstado } = REPROVADO;
    for (const [nome, saida] of [['chave em inglês', { state: 'reprovado', ...semEstado }], ['ausente', semEstado], ['fora do contrato', { ...REPROVADO, estado: 'talvez' }]] as const) {
        const m = motorQueResponde(JSON.stringify(saida), JSON.stringify(REPROVADO));
        const v = await m.motor.validar<Conclusao>('conclusao_do_objetivo', ENTRADAS);
        assert(v.veredito.estado === 'reprovado' && v.adaptado.reason === REPROVADO.motivo && m.chamadas() === 2, `${nome}: a segunda resposta dá o veredito`, { v, n: m.chamadas() });
        const nunca = motorQueResponde(JSON.stringify(saida));
        const s = await nunca.motor.validar<Conclusao>('conclusao_do_objetivo', ENTRADAS);
        assert(s.desfecho === 'saida_invalida' && s.semVeredito && s.adaptado.achieved === false && /"estado"/.test(s.veredito.naoAvaliavelPorque ?? ''), `${nome} nas duas: sem veredito, nunca aprovado, com o motivo`, s);
    }
    const porItens = lerSaidaDoModelo(JSON.stringify(semEstado), [], {}, { exigeItens: true });
    assert(porItens?.itens.length === 1, 'tipo que decide pelos itens não exige o estado', porItens);
}

main().then(() => {
    console.log(`\n${failed === 0 ? '✅ PASSOU' : '❌ FALHOU'} — ${passed} ok, ${failed} falha(s)`);
    process.exit(failed === 0 ? 0 : 1);
}).catch(e => { console.error('❌ FALHOU:', e); process.exit(1); });
