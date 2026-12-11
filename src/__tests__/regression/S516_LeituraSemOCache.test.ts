/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S516
 * A velocidade de LEITURA (ADR-024) vem só de leituras a frio: chamada com parte do prompt no cache não dá amostra.
 *
 * ORIGEM: 11/12/2026 — a medição da ADR-052 mostrou que, no Ollama local, `prompt_eval_duration` cobre só a parte do prompt
 * que não veio do cache, mas a leitura dividia o prompt INTEIRO por esse tempo: 2.719 tokens em 148 ms ≈ 18 mil tok/s, com
 * 2.711 do cache (o real: 8 tokens). Leitura inflada encurta o prazo do primeiro pedaço até a base de 150–300 s — um modelo
 * lento lendo um prompt grande do zero seria cortado estando saudável. Contar só a parte lida também erra, para o outro
 * lado (8 tokens em 148 ms ≈ 54 tok/s): alonga sem teto o prazo de prompts grandes. Decisões da operadora: só leitura a
 * frio; as amostras antigas de leitura são descartadas uma vez; com tempos do cliente (nuvem) a regra segue como antes.
 *
 * REGRESSÃO SE: uma chamada com cache gerar amostra de leitura; a nuvem mudar; o descarte apagar
 * geração ou orçamentos, ou acontecer de novo a cada boot.
 *
 * Execução: npx ts-node src/__tests__/regression/S516_LeituraSemOCache.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MedidorDeTrabalho, observacaoDaChamada, type TentativaObservada } from '../../core/medidorDeTrabalho';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  OK ${m}`); passed++; } else { console.error(`  FALHOU: ${m}`, d ?? ''); failed++; }
}

const MODELO = 'modelo-teste';
function registrar(medidor: MedidorDeTrabalho, t: TentativaObservada, msTotal = 2000): void {
    medidor.registrar(observacaoDaChamada({ modelo: MODELO, modo: 'padrao', tipo: 'AgentLoop:loop', status: 'success', tentativa: { model: MODELO, ...t }, charsDeEntrada: 1000, msTotal, canceladaPeloUsuario: false }));
}
const leitura = (m: MedidorDeTrabalho) => m.velocidade(MODELO, 'padrao').leitura;

console.log('\n=== S516-1 — Ollama local com cache: a chamada não dá amostra (nem 18 mil, nem 54 tok/s) ===');
{
    const m = new MedidorDeTrabalho();
    // Números reais do Ollama 0.40.21 (11/12/2026), 2ª chamada com o mesmo prefixo.
    registrar(m, { promptTokens: 2719, entradaEnviadaTokens: 2719, entradaEmCacheTokens: 2711, promptEvalMs: 148, evalTokens: 6, evalMs: 100 });
    assert(leitura(m) === undefined, `com cache: sem amostra — não 2.719/0,148 ≈ 18 mil (obtido ${leitura(m)})`);
    assert(m.velocidade(MODELO, 'padrao').geracao !== undefined, 'a geração da mesma chamada continua medida');
    // A leitura a frio que vem depois é a que vale.
    registrar(m, { promptTokens: 2718, entradaEnviadaTokens: 2718, entradaEmCacheTokens: 0, promptEvalMs: 1374, evalTokens: 4, evalMs: 100 });
    assert(Math.round(leitura(m)!) === 1978, `a frio: 2.718 em 1.374 ms ≈ 1.978 tok/s (obtido ${leitura(m)})`);
}

console.log('\n=== S516-2 — sem cache, ou sem a informação do cache: a conta de antes ===');
{
    const m = new MedidorDeTrabalho();
    registrar(m, { promptTokens: 2718, entradaEnviadaTokens: 2718, entradaEmCacheTokens: 0, promptEvalMs: 1374, evalTokens: 4, evalMs: 100 });
    assert(Math.round(leitura(m)!) === 1978, `cache 0: 2.718 em 1.374 ms ≈ 1.978 tok/s (obtido ${leitura(m)})`);
    const semInfo = new MedidorDeTrabalho();
    registrar(semInfo, { promptTokens: 1000, promptEvalMs: 500, evalTokens: 4, evalMs: 100 });
    assert(leitura(semInfo) === 2000, `provedor sem campo de cache: prompt inteiro, como antes (obtido ${leitura(semInfo)})`);
}

console.log('\n=== S516-3 — tudo do cache, ou cache maior que o enviado: sem amostra de leitura ===');
{
    const m = new MedidorDeTrabalho();
    registrar(m, { promptTokens: 500, entradaEnviadaTokens: 500, entradaEmCacheTokens: 500, promptEvalMs: 20, evalTokens: 4, evalMs: 100 });
    assert(leitura(m) === undefined, `tudo do cache: sem amostra (obtido ${leitura(m)})`);
    registrar(m, { promptTokens: 100, entradaEnviadaTokens: 100, entradaEmCacheTokens: 150, promptEvalMs: 20, evalTokens: 4, evalMs: 100 });
    assert(leitura(m) === undefined, `inconsistente: sem amostra (obtido ${leitura(m)})`);
}

console.log('\n=== S516-4 — llama-server: leitura parcial (cache_n > 0) não dá amostra; a frio, sim ===');
{
    const m = new MedidorDeTrabalho();
    registrar(m, { promptTokens: 59, entradaEnviadaTokens: 120, entradaEmCacheTokens: 61, promptEvalMs: 2774.1, evalTokens: 39, evalMs: 2110.4 });
    assert(leitura(m) === undefined, `59 lidos + 61 do cache: sem amostra (obtido ${leitura(m)})`);
    registrar(m, { promptTokens: 120, entradaEnviadaTokens: 120, entradaEmCacheTokens: 0, promptEvalMs: 5714, evalTokens: 39, evalMs: 2110.4 });
    assert(Math.round(leitura(m)!) === 21, `a frio: 120 tokens em 5.714 ms ≈ 21 tok/s (obtido ${leitura(m)})`);
}

console.log('\n=== S516-5 — tempos do cliente (nuvem): a regra não muda, mesmo com o cache informado ===');
{
    const m = new MedidorDeTrabalho();
    registrar(m, { promptTokens: 3000, entradaEnviadaTokens: 3000, entradaEmCacheTokens: 2900, firstChunkMs: 1000, evalTokens: 50 }, 3000);
    assert(leitura(m) === 3000, `prompt inteiro ÷ tempo até o 1º token = 3.000 tok/s (obtido ${leitura(m)})`);
}

console.log('\n=== S516-6 — amostras antigas de leitura: descartadas UMA vez; geração e orçamentos ficam ===');
{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's516-'));
    const arquivo = path.join(dir, 'medicao-de-tokens.json');
    try {
        fs.writeFileSync(arquivo, JSON.stringify({
            velocidades: { [`${MODELO}|padrao`]: { geracao: [40, 42], leitura: [18000, 2000, 34000] }, 'outro|livre': { geracao: [10], leitura: [500] } },
            saidas: { [`${MODELO}|padrao|AgentLoop:loop`]: [100, 120, 90, 110, 130] },
            desfechos: { [`${MODELO}|padrao|AgentLoop:loop`]: { concluiu: 5 } },
        }));
        const m = new MedidorDeTrabalho();
        const r = m.persistirEm(arquivo);
        assert(r.leituraDescartada === 4, `4 amostras de leitura descartadas (obtido ${r.leituraDescartada})`);
        assert(leitura(m) === undefined, 'sem leitura até medir de novo');
        assert(m.velocidade(MODELO, 'padrao').geracao === 42, 'a geração ficou');
        assert(m.orcamento(MODELO, 'padrao', 'AgentLoop:loop') !== null, 'os orçamentos ficaram');
        const gravado = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
        assert(gravado.versaoDaLeitura === 2 && gravado.velocidades[`${MODELO}|padrao`].leitura.length === 0, 'o descarte foi gravado com a versão nova');

        registrar(m, { promptTokens: 1000, entradaEnviadaTokens: 1000, entradaEmCacheTokens: 0, promptEvalMs: 500, evalTokens: 4, evalMs: 100 });
        const m2 = new MedidorDeTrabalho();
        const r2 = m2.persistirEm(arquivo);
        assert(r2.leituraDescartada === 0 && leitura(m2) === 2000, `no boot seguinte nada é descartado e a amostra nova fica (descartadas ${r2.leituraDescartada}, leitura ${leitura(m2)})`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }

    const novo = new MedidorDeTrabalho();
    const semArquivo = novo.persistirEm(path.join(os.tmpdir(), `s516-inexistente-${process.pid}`, 'medicao.json'));
    assert(semArquivo.leituraDescartada === 0, 'instalação nova: nada a descartar');
}

console.log(`\n${'─'.repeat(60)}`);
console.log(`S516 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
if (failed > 0) process.exitCode = 1;
