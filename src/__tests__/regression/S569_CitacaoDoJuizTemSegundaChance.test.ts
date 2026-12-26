/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S569 (ADR-014, "citação do juiz: vários trechos e nova citação")
 *
 * O juiz cita um trecho da fonte para cada item, e o código confere se o trecho existe. Medição de 24/12/2026 (75 vereditos em
 * respostas certas): 13 das 17 falhas eram só de forma — dois pedaços unidos por " / ", ou a cópia seguida de um comentário. No
 * mesmo dia, um pedido real falhou porque o juiz de suficiência copiou "abra" onde estava "abri". O item virava
 * `sem_evidencia`, e a resposta certa saía com aviso ou a etapa era refeita.
 *
 * REGRESSÃO SE: a lista de trechos deixar de ser aceita; a citação recusada não voltar uma vez ao juiz; o pedido de nova citação
 * mudar um veredito, aceitar trecho que não existe, repetir-se ou derrubar o veredito que já havia; ou um tipo em que "nao" é
 * ausência voltar a cobrar citação dele.
 *
 * Execução: npx ts-node src/__tests__/regression/S569_CitacaoDoJuizTemSegundaChance.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ValidationEngine } from '../../validation/ValidationEngine';
import { citacaoDoMesmoAssunto, citacaoExiste, lerSaidaDoModelo, pedacosAusentes } from '../../validation/contratoDeValidacao';
import { criarRegistroPadrao } from '../../validation/motorPadrao';
import { PerfilDoJuiz } from '../../validation/perfilDoJuiz';
import { getBudgetAuxiliar } from '../../shared/auxTimeout';
import { executarNoTurno } from '../../shared/turnCancellation';
import { TIPO_SAIDA_CONTRA_EVIDENCIA, type DecisaoDeGrounding } from '../../validation/tipos/saidaContraEvidencia';
import { TIPO_SUFICIENCIA_DO_PEDIDO, type DecisaoDeSuficiencia } from '../../validation/tipos/suficienciaDoPedido';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 's569-'));
process.env.LOG_FILE = path.join(base, 'newclaw-audit.log');
process.env.TRACE_CONTENT = 'true';
process.env.S569_API_KEY = 'valor-ficticio-1234567890';   // antes de tudo: a lista de segredos tem cache
// Só na saída: o log é gravado por stream e ainda escreve depois da última verificação.
process.on('exit', () => fs.rmSync(base, { recursive: true, force: true }));

type Mensagem = { role: string; content: string };
type Chamada = { msgs: Mensagem[]; opts: Record<string, any> };
type Resposta = string | { status: string } | Error | (() => string);

/** Um juiz que responde na ordem dada; acabou a lista, repete a última (um pedido a mais aparece na contagem). */
function motorCom(respostas: Resposta[], chamadas: Chamada[], teto?: number, prazoMedidoMs?: number): ValidationEngine {
    const fabrica = {
        chatWithFallback: async (msgs: Mensagem[], _t: unknown, _p: unknown, _ms: unknown, _s: unknown, _m: unknown, opts: Record<string, any>) => {
            const r = respostas[Math.min(chamadas.length, respostas.length - 1)];
            chamadas.push({ msgs, opts });
            if (r instanceof Error) throw r;
            if (typeof r === 'object') return { ...r, content: '', attempts: [] };
            return { status: 'success', content: typeof r === 'function' ? r() : r, attempts: [] };
        },
        getBudgetAuxiliar: (p: 'classificacao' | 'validacao') => getBudgetAuxiliar(p, null, null),
        ...(teto ? { tetoDeEntrada: async () => ({ chars: teto, origem: 'teste' }) } : {}),
        ...(prazoMedidoMs ? { orcamentoPeloTrabalho: () => ({ modelo: 'juiz-de-teste', tokens: 1000, prazoMs: prazoMedidoMs, amostras: 9, geracao: 10 }) } : {}),
    } as any;
    return new ValidationEngine(fabrica, criarRegistroPadrao(), () => 'juiz-de-teste', new PerfilDoJuiz(path.join(base, `perfil-${Math.random()}.json`)));
}

const itens = (...x: Array<Record<string, unknown>>): string => JSON.stringify({ estado: 'aprovado', itens: x });
const EVIDENCIAS = '[E1] ferramenta=exec_command args={"command":"medir antes"}\nlatência p50=120 ms erros=3\n\n[E2] ferramenta=exec_command args={"command":"medir depois"}\nlatência p50=90 ms erros=0';
const ENTRADAS = { pedido: 'compare as medições', resposta: 'A mediana caiu de 120 para 90 ms.', evidencias: EVIDENCIAS };
const grounding = (respostas: Resposta[], chamadas: Chamada[], opcoes = {}, teto?: number) =>
    motorCom(respostas, chamadas, teto).validar<DecisaoDeGrounding>(TIPO_SAIDA_CONTRA_EVIDENCIA, ENTRADAS, opcoes);
const MEDIANA = 'mediana de 120 para 90';

async function main(): Promise<void> {
    console.log('\n=== S569-1 — a citação pode ser uma lista de trechos ===');
    const lida = lerSaidaDoModelo(itens({ item: 'x', confere: 'sim', trecho: ['p50=120 ms', 'p50=90 ms'] }));
    assert(citacaoExiste(lida?.itens[0]?.trecho ?? '', [EVIDENCIAS]), 'dois trechos separados que existem → citação confere', lida?.itens[0]);
    const comFalso = lerSaidaDoModelo(itens({ item: 'x', confere: 'sim', trecho: ['p50=120 ms', 'p50=75 ms'] }))?.itens[0]?.trecho ?? '';
    assert(!citacaoExiste(comFalso, [EVIDENCIAS]), 'um trecho inventado no meio da lista derruba a citação inteira');
    assert(pedacosAusentes(comFalso, [EVIDENCIAS]).join() === 'p50=75 ms', 'e o pedaço apontado é só o inventado', pedacosAusentes(comFalso, [EVIDENCIAS]));
    assert(lerSaidaDoModelo(itens({ item: 'x', confere: 'sim', trecho: 'p50=120 ms' }))?.itens[0]?.trecho === 'p50=120 ms', 'um trecho só, em texto, continua valendo');
    assert(lerSaidaDoModelo(itens({ item: 'x', confere: 'sim', trecho: [] }))?.itens[0]?.trecho === undefined, 'lista vazia = sem citação');
    const curto = (...t: unknown[]) => citacaoExiste(lerSaidaDoModelo(itens({ item: 'x', confere: 'sim', trecho: t }))?.itens[0]?.trecho ?? '', [EVIDENCIAS]);
    assert(!curto('p50=120 ms', '75') && !curto('p50=120 ms', 75), 'valor curto inventado, em texto ou número, não passa de carona no trecho verdadeiro');
    assert(curto('p50=120 ms', '90') && curto('p50=120 ms', 90) && curto('p50=120 ms', ')'), 'valor curto que existe e pontuação solta não atrapalham');
    assert(!curto('90'), 'sozinho, um valor curto não prova nada');
    const c1: Chamada[] = [];
    const r1 = await grounding([itens({ item: MEDIANA, confere: 'sim', trecho: ['p50=120 ms', 'p50=90 ms'] })], c1);
    assert(r1.adaptado.state === 'VALIDATED' && c1.length === 1, `citação certa não gera chamada a mais (${c1.length})`, r1.adaptado);
    assert(c1[0].msgs[0].content.includes('copie em "trecho" um trecho CURTO (até uns 80 caracteres) que o decide, de: FONTES DE VERDADE, como está escrito lá. O sistema confere') && /"trecho":"\(opcional\)"/.test(c1[0].msgs[0].content), 'o primeiro pedido fala de UM trecho por item, e nada mais', c1[0].msgs[0].content);
    assert(!/pode ser uma lista|lista de cópias|no máximo três/.test(c1[0].msgs[0].content), 'lista não aparece no primeiro pedido: fazia o juiz juntar afirmações num item só e aprovar resposta errada (25/12/2026)');

    console.log('\n=== S569-2 — citação fora da fonte volta uma vez ao mesmo juiz ===');
    const c2: Chamada[] = [];
    const primeira = itens({ item: 'erros foram a 0', confere: 'sim', trecho: 'erros=0' }, { item: MEDIANA, confere: 'sim', trecho: 'p50=120 ms / p50=90 ms' });
    const r2 = await grounding([primeira, JSON.stringify({ itens: [{ n: 2, trecho: ['p50=120 ms', 'p50=90 ms'], sustenta: true }] })], c2);
    assert(r2.adaptado.state === 'VALIDATED' && r2.adaptado.claims.length === 2, 'a cópia corrigida é aceita e o veredito vale', r2.adaptado);
    assert(c2.length === 2, `uma chamada a mais, só uma (${c2.length})`);
    const [m1, m2, m3] = c2[1].msgs;
    assert(m1.content === c2[0].msgs[0].content && m2.role === 'assistant' && m2.content === primeira, 'o juiz recebe de volta a conversa inteira: as fontes e o próprio veredito');
    assert(m3.content.includes(MEDIANA) && m3.content.includes('"p50=120 ms / p50=90 ms"') && !m3.content.includes('erros foram a 0'), 'o pedido mostra o item e o que não foi achado — e só o item recusado', m3.content);
    assert(/no máximo três/.test(m3.content) && /Contagem e soma não têm/.test(m3.content) && /MAIS PARECIDA com o que você deu como ausente/.test(m3.content), 'com a regra completa de citação: lista curta, e o que copiar em contagem, soma e ausência');
    assert(m3.content.includes(`\n2. ${MEDIANA}`) && /"n":2,/.test(m3.content), 'com o número que o item tem na resposta do próprio juiz: numerar de novo trocava a citação de item', m3.content);
    assert(/"sustenta":true\|false/.test(m3.content) && /as fontes confirmam o que você marcou/.test(m3.content), 'e pergunta se, relendo, a fonte confirma: sem isso o juiz copiava uma linha qualquer e a afirmação falsa passava', m3.content);
    assert(/tem de falar do assunto do item/.test(m3.content) && /Não encurte uma citação só para tirar a parte que não existe/.test(m3.content), 'citação do assunto do item, sem esconder a parte inventada');
    assert(/procure nas fontes o que contradiz o que você MARCOU/.test(m3.content) && /Se marcou "sim" num item que diz que algo não está nelas, procure exatamente esse algo/.test(m3.content), 'antes de confirmar, o juiz procura o que contradiz a MARCA dele: falar do item mandava retirar o "nao" certo de uma ausência falsa');
    assert(/se estiver lá, "sustenta" é false; se, percorrida a fonte, só houver parecidos, "sustenta" é true e a citação é o mais parecido/.test(m3.content), 'e diz o que responder nos dois casos: sem isso a ausência verdadeira poderia ser retirada');
    assert(c2[1].opts.raciocinio === c2[0].opts.raciocinio && c2[1].opts.saidaJson === true, 'no modo de raciocínio que deu o veredito, com saída JSON');
    assert(c2[1].opts.diag.phase !== c2[0].opts.diag.phase, 'com fase própria: não entra na medição de custo do veredito', c2[1].opts.diag);

    console.log('\n=== S569-3 — a exigência de prova continua ===');
    const c3: Chamada[] = [];
    const r3 = await grounding([itens({ item: MEDIANA, confere: 'sim', trecho: 'p50 em queda' }), JSON.stringify({ itens: [{ n: 1, trecho: ['p50=120 ms', 'p50=75 ms'], sustenta: true }] })], c3);
    assert(r3.adaptado.state === 'NOT_EVALUABLE' && c3.length === 2, `trecho inventado de novo → sem evidência, sem terceira chamada (${c3.length})`, r3.adaptado);
    assert(r3.veredito.itens[0].confereDoModelo === 'sim' && r3.veredito.itens[0].trecho === 'p50 em queda', 'o que o modelo disse e a citação original ficam registrados', r3.veredito.itens[0]);
    const r3b = await grounding([itens({ item: MEDIANA, confere: 'sim', trecho: 'p50 em queda' }), JSON.stringify({ itens: [{ n: 1, trecho: [] }] })], []);
    assert(r3b.adaptado.state === 'NOT_EVALUABLE', 'o juiz admite que não há trecho (lista vazia) → sem evidência', r3b.adaptado);
    const r3c = await grounding([itens({ item: MEDIANA, confere: 'sim', trecho: 'p50 em queda' }), JSON.stringify({ itens: [{ n: 2, trecho: ['erros=0'] }] })], []);
    assert(r3c.adaptado.state === 'NOT_EVALUABLE', 'número de item que não foi pedido é ignorado', r3c.adaptado);
    // Só uma confirmação conta como confirmação. Campo ausente ou "nao" aprovava o que o juiz não sustentou (revisão independente, 25/12/2026).
    for (const nega of [false, 'false', 'nao', 'não', 0, null, undefined]) {
        const r3n = await grounding([itens({ item: MEDIANA, confere: 'sim', trecho: 'p50 em queda' }), JSON.stringify({ itens: [{ n: 1, trecho: ['p50=120 ms', 'p50=90 ms'], sustenta: nega }] })], []);
        assert(r3n.adaptado.state === 'NOT_EVALUABLE' && r3n.veredito.itens[0].confereDoModelo === 'sim', `o juiz relê e retira o que marcou (sustenta: ${JSON.stringify(nega)}) → sem evidência, mesmo com citação que existe`, r3n.veredito.itens[0]);
    }
    const r3t = await grounding([itens({ item: MEDIANA, confere: 'sim', trecho: 'p50 em queda' }), JSON.stringify({ itens: [{ n: 1, trecho: ['p50=120 ms', 'p50=90 ms'], sustenta: true }] })], []);
    assert(r3t.adaptado.state === 'VALIDATED', 'e quando confirma, a citação corrigida vale', r3t.adaptado);
    const r3u = await grounding([itens({ item: MEDIANA, confere: 'sim', trecho: 'p50 em queda' }), JSON.stringify({ itens: [{ n: 1, trecho: ['p50=120 ms', 'p50=75 ms'], sustenta: true }] })], []);
    assert(r3u.adaptado.state === 'NOT_EVALUABLE', 'dizer que sustenta não dispensa a conferência da citação', r3u.adaptado);

    for (const ordem of [[true, false], [false, true]]) {
        const r3o = await grounding([itens({ item: MEDIANA, confere: 'sim', trecho: 'p50 em queda' }), JSON.stringify({ itens: ordem.map(sustenta => ({ n: 1, trecho: ['p50=120 ms'], sustenta })) })], []);
        assert(r3o.adaptado.state === 'NOT_EVALUABLE', `item respondido duas vezes (${ordem.join(', ')}): fica a desistência`, r3o.adaptado);
    }
    const relida = (...respostas: Array<Record<string, unknown>>) => grounding([itens({ item: MEDIANA, confere: 'sim', trecho: 'p50 em queda' }), JSON.stringify({ itens: respostas })], []);
    const CERTA = { n: 1, trecho: ['p50=120 ms', 'p50=90 ms'], sustenta: true };
    for (const ordem of [[{ ...CERTA, confere: 'nao' }, CERTA], [CERTA, { ...CERTA, confere: 'nao' }]]) {
        const r3w = await relida(...ordem);
        assert(r3w.adaptado.state === 'NOT_EVALUABLE', 'desistência por outro veredito também vence, em qualquer ordem', r3w.adaptado);
        assert(r3w.adaptado.claims[0].contradicaoApontada === true, 'e o "nao" da releitura fica como contradição apontada: a resposta não sai só com aviso', r3w.adaptado);
    }
    assert((await relida({ ...CERTA, confere: false })).adaptado.state === 'NOT_EVALUABLE', 'veredito que não é texto não é ignorado');
    assert((await relida({ ...CERTA, trecho: ['p50=75 ms'] }, CERTA)).adaptado.state === 'VALIDATED', 'duas confirmações: vale a citação que existe');
    for (const [sim, confere] of [['sim', 'sim'], ['Sim', undefined], ['true', ' SIM ']]) {
        assert((await relida({ ...CERTA, sustenta: sim, confere })).adaptado.state === 'VALIDATED', `confirmação no vocabulário do contrato: ${sim}`);
    }
    const r3acento = await grounding([itens({ item: 'erros subiram', confere: 'nao', trecho: 'erros de 3 a 0' }), JSON.stringify({ itens: [{ n: 1, trecho: ['erros=3', 'erros=0'], sustenta: true, confere: 'não' }] })], []);
    assert(r3acento.adaptado.state === 'REJECTED', '"não" com acento é o mesmo veredito, não uma troca', r3acento.adaptado);

    const assunto = (nova: string, item: string, trecho?: string, evidencia?: string) => citacaoDoMesmoAssunto(nova, { item, trecho, evidencia });
    assert(assunto('dia 3 15h', 'hora do aviso', 'dia 3 às 15h', '15h') && assunto('às 8h da manhã', 'começa 8h') && assunto('p50=90 ms', 'mediana', '90ms'), 'hora e medida contam como palavra em comum');
    assert(assunto('CPU: 5%', 'uso de CPU em 5%') && assunto('TV ligada', 'a TV está no ar') && assunto('x = 5', 'o valor é 5'), 'sigla e, quando só há isso, número de um dígito');
    assert(assunto('mande para fulano@exemplo.test', 'destinatário', undefined, 'fulano@exemplo.test'), 'o valor que o item traz também liga a citação a ele');
    assert(assunto('Service Unavailable', 'o site está fora do ar', '503 service unavailable'), 'fonte em outra língua: a citação que falhou faz a ponte');
    assert(!assunto('clique aqui para abrir', 'mensagem enviada para o cliente') && !assunto('mais de uma vez sobre isso', 'nada mais sobre o prazo') && !assunto('de 1 a 5 usuários', 'nota 5 de aluno') && !assunto('para', 'para') && !assunto('será exibido', 'o envio será feito'), 'palavra de ligação ou número solto em comum não aproximam dois textos');
    assert(!assunto('[E1] ferramenta=exec_command', 'mensagem entregue ao cliente', 'mensagem lida', 'E1'), 'o número da evidência está em toda fonte: não conta');
    assert(!assunto('Service Unavailable', 'o site está fora do ar'), 'sem nenhuma palavra em comum, o item fica sem evidência, como antes da segunda chance');
    const r3v = await grounding([itens({ item: MEDIANA, confere: 'sim', trecho: 'mediana em queda' }), JSON.stringify({ itens: [{ n: 1, trecho: ['erros=3'], sustenta: true }] })], []);
    assert(r3v.adaptado.state === 'NOT_EVALUABLE', 'linha real sem nada em comum com o item não conserta a citação, mesmo com "sustenta"', r3v.adaptado);
    for (const estranho of [['75'], { v: 75 }, true]) {
        assert(lerSaidaDoModelo(itens({ item: 'x', confere: 'sim', trecho: ['p50=120 ms', estranho] }))?.itens[0]?.trecho === undefined, `elemento que não é texto nem número (${JSON.stringify(estranho)}) invalida a citação, em vez de sumir dela`);
    }
    assert(!citacaoExiste('total=1750 ms … 75', ['total=1750 ms']) && !citacaoExiste('token=abc … ok', ['token=abc']) && !citacaoExiste('estado … ok', ['estado tok']) && !citacaoExiste('estado … ok', ['estado oks']), 'valor curto dentro de outro não conta como presente');
    // O hífen escapado lançava exceção e derrubava a validação inteira (2ª revisão independente, 25/12/2026).
    for (const [fonte, valor] of [['temperatura mínima: -5 graus', '-5'], ['placar final 2-0', '2-0'], ['queda de –3% no mês', '–3%'], ['soma a+b', 'a+b'], ['nota (1)', '(1)'], ['pasta c\\d', 'c\\d']]) {
        assert(citacaoExiste(`${fonte} … ${valor}`, [fonte]), `valor curto com sinal é conferido sem erro: ${valor}`);
    }
    assert(!citacaoExiste('1000', ['total=10000']) && !citacaoExiste('erros=7', ['erros=75']) && !citacaoExiste('2.10', ['versão 12.10']), 'número cortado ao meio não existe na fonte, seja qual for o tamanho do trecho');
    assert(citacaoExiste('erros=7', ['erros=75, depois erros=7.']) && citacaoExiste('latência p50', ['latência p50=90']), 'a ocorrência inteira vale, mesmo com outra cortada antes');
    assert(citacaoExiste('a mediana ca', ['a mediana caiu']), 'cópia longa que parou no meio de uma palavra continua valendo');
    for (const [trecho, fonte] of [['p50,120,90 … 90', 'p50,120,90'], ['2026-12-24', '2026-12-24,350'], ['1234', '"ids":[1234,5678]'], ['portas 80', 'portas 80,443'], ['2026-12-25T19:15:05', '2026-12-25T19:15:05.123Z'], ['Python 3.12', 'Python 3.12.4'], ['taxa: 9 … 90', 'taxa: 9 e 90.0']]) {
        assert(citacaoExiste(trecho, [fonte]), `campo de lista, data, hora e versão copiados até o separador existem: ${trecho} em ${fonte}`);
    }
    for (const [trecho, fonte] of [['750,00', 'total: R$ 1.750,00'], ['R$ 1', 'R$ 1.750,00'], ['234.567', '1.234.567 itens'], ['R$ 1.234', 'R$ 1.234.567,00'], ['R$ 90', 'R$ 90.000'], ['taxa 2', 'taxa 2.345'], ['750.00', 'Total: $1,750.00'], ['US$ 1', 'US$ 1,750.00'], ['234,567', '€ 1,234,567'], ['$1,234', '$1,234,567.00']]) {
        assert(!citacaoExiste(trecho, [fonte]), `valor com milhar cortado não existe na fonte: ${trecho} em ${fonte}`);
    }
    for (const fonte of ['mínima: -5 graus', '-5 graus', 'mínima=-5 graus', 'de (-5 graus)', 'de [-5 graus]', 'mínima:-5 graus', '{"t":"-5 graus"}', '10.1,-5 graus', '10;-5 graus', '|-5 graus|', '{-5 graus}', "'-5 graus'"]) assert(!citacaoExiste('5 graus', [fonte]), `sinal de menos cortado muda o valor: ${fonte}`);
    for (const [trecho, fonte] of [['R$ 750,00', 'saldo: -R$ 750,00'], ['750,00', 'saldo: -R$ 750,00'], ['750,00', 'R$-750,00'], ['US$ 1200', 'saldo -US$ 1200'], ['25 ms', 'p50=1.25 ms'], ['5 GB', 'usa 1.5 GB'], ['2345', '0.2345'], ['5 camisas', 'comprar: -5 camisas']]) {
        assert(!citacaoExiste(trecho, [fonte]), `sinal ou casa inteira cortada muda o valor: ${trecho} em ${fonte}`);
    }
    for (const [trecho, fonte] of [['R$ 10', 'de R$ 5-R$ 10'], ['R$ 750,00', 'saldo - R$ 750,00'], ['-R$ 750,00', 'saldo: -R$ 750,00'], ['1.25 ms', 'p50=1.25 ms'], ['Node 20', 'Node 20.11.1'], ['5 itens', 'Passo 1. 5 itens'], ['5 graus', 'de 3-5 graus'], ['12-25', '2026-12-25'], ['-5 graus', 'mínima: -5 graus'], ['5 itens', '- 5 itens'], ['Chrome 120.0.6099', 'Chrome 120.0.6099.109'], ['1766700905', 'ts=1766700905.123'], ['750.00', 'a,1,750.00'], ['custa $1', 'custa $1, 750 vezes']]) {
        assert(citacaoExiste(trecho, [fonte]), `intervalo, data, versão, carimbo e campo de lista não são corte: ${trecho} em ${fonte}`);
    }
    assert(citacaoExiste('versão 3.12', ['versão 3.12.400']) && citacaoExiste('R$ 1.750', ['R$ 1.750,00']) && citacaoExiste('são 1750', ['são 1750.']) && citacaoExiste('arquivo', ['arquivo.123']), 'versão, nome, centavos e ponto final não são corte de milhar');
    // A primeira forma desta regra percorria a lista inteira a cada ocorrência: 40 s de processo parado com 78 KB.
    const vetor = `vetor [${Array.from({ length: 60_000 }, (_, i) => 100_000 + i).join(',')}]`, inicio = Date.now();
    assert(!citacaoExiste('vetor … 75', [vetor]) && Date.now() - inicio < 2000, `lista numérica de ${Math.round(vetor.length / 1024)} KB não trava a conferência (${Date.now() - inicio} ms)`);
    assert(citacaoExiste('p50=90ms … 90', ['p50=90ms']) && citacaoExiste('taxa (75%) … 75', ['taxa (75%)']) && citacaoExiste('a.b*c=1 … *c', ['a.b*c=1']), 'valor curto inteiro conta, colado à unidade ou com sinal');

    const c3d: Chamada[] = [];
    const r3d = await grounding([itens({ item: MEDIANA, confere: 'sim', trecho: '90' }), JSON.stringify({ itens: [{ n: '1', trecho: ['p50=90 ms'], sustenta: 'true' }] })], c3d);
    const c3x: Chamada[] = [];
    await grounding([itens({ item: MEDIANA, confere: 'sim', trecho: ['p50=120 ms', { v: 3 }] }), '{}'], c3x);
    assert(/a citação veio vazia ou num formato que o sistema não lê/.test(c3x[1].msgs[2].content), 'citação ilegível: o pedido não afirma que veio vazia', c3x[1].msgs[2].content);
    assert(/"90" é curta demais para conferir/.test(c3d[1].msgs[2].content), 'citação curta: o pedido diz o motivo', c3d[1].msgs[2].content);
    assert(r3d.adaptado.state === 'VALIDATED', 'número do item escrito como texto também vale', r3d.adaptado);
    const r3e = await grounding([itens({ item: 'erros subiram', confere: 'nao', trecho: 'erros=99' }, { item: MEDIANA, confere: 'sem_evidencia', trecho: 'p50=77 ms' }, { item: 'erros', confere: 'sem_evidencia', trecho: 'erros=3' }), '{}'], []);
    assert(r3e.adaptado.claims.map(c => c.trecho ?? '-').join() === '-,-,erros=3', 'só a citação conferida segue adiante como "na fonte"', r3e.adaptado);
    const r3f = await motorCom([itens({ item: 'serviço ativo', confere: 'sim', trecho: 'chave=<SEGREDO:S569_API_KEY> status=ativo' })], []).validar<DecisaoDeGrounding>(
        TIPO_SAIDA_CONTRA_EVIDENCIA, { ...ENTRADAS, evidencias: `[E1] chave=${process.env.S569_API_KEY} status=ativo` });
    assert(r3f.adaptado.state === 'VALIDATED', 'linha com segredo: vale a citação do texto mascarado, que é o que o juiz lê', r3f.adaptado);
    const c3g: Chamada[] = [];
    await motorCom([itens({ item: MEDIANA, confere: 'sim', trecho: 'p50 em queda' }), '{}'], c3g, undefined, 900_000).validar(TIPO_SAIDA_CONTRA_EVIDENCIA, ENTRADAS);
    assert(c3g.length === 2 && c3g[1].opts.prazoDaVezMs >= 900_000, 'modelo lento: a nova citação tem o prazo medido para ele, como o veredito', c3g.map(c => c.opts.prazoDaVezMs));

    console.log('\n=== S569-4 — copiar de novo não é julgar de novo ===');
    const NAO = itens({ item: 'erros subiram', confere: 'nao', trecho: 'erros de 3 a 0' });
    const r4 = await grounding([NAO, itens({ n: 1, item: 'erros subiram', confere: 'nao', trecho: ['erros=3', 'erros=0'], sustenta: true })], []);
    assert(r4.adaptado.state === 'REJECTED', 'contradição com a citação corrigida reprova', r4.adaptado);
    const r4s = await grounding([NAO, itens({ n: 1, item: 'erros subiram', confere: 'sim', trecho: ['erros=3', 'erros=0'], sustenta: true })], []);
    assert(r4s.adaptado.state === 'NOT_EVALUABLE' && r4s.adaptado.claims[0].contradicaoApontada === true, 'outro veredito mandado junto não troca o do item: é desistência, e a contradição apontada fica registrada', r4s.adaptado);
    const r4n = await grounding([itens({ item: 'erros subiram', confere: 'sim', trecho: 'erros de 0 a 3' }), itens({ n: 1, item: 'erros subiram', confere: 'nao', trecho: ['erros=0'], sustenta: true })], []);
    assert(r4n.adaptado.state === 'NOT_EVALUABLE', '"sim" que vira "nao" na releitura não sai aprovado com a linha que o desmente', r4n.adaptado);
    const r4b = await grounding([itens({ item: 'erros subiram', confere: 'nao', trecho: 'erros de 3 a 0' }), JSON.stringify({ itens: [] })], []);
    assert(r4b.adaptado.state === 'NOT_EVALUABLE' && r4b.adaptado.claims[0].contradicaoApontada === true, 'contradição sem citação continua marcada como apontada (A1-r)', r4b.adaptado);

    console.log('\n=== S569-5 — falha no pedido de nova citação não derruba o veredito ===');
    const misto = itens({ item: 'erros foram a 0', confere: 'sim', trecho: 'erros=0' }, { item: MEDIANA, confere: 'sim', trecho: 'p50 em queda' });
    for (const [nome, falha] of [['erro lançado', new Error('conexão recusada')], ['modelo não concluiu', { status: 'timeout' }], ['saída sem JSON', 'não sei']] as Array<[string, Resposta]>) {
        const c: Chamada[] = [];
        const r = await grounding([misto, falha], c);
        assert(!r.semVeredito && r.desfecho === 'veredito' && r.adaptado.claims.map(x => x.verdict).join() === 'SUPPORTED,NOT_EVALUABLE' && c.length === 2, `${nome}: o que já estava provado continua valendo`, r.adaptado);
    }
    const parar = new AbortController();
    const r5 = await grounding([misto, () => { parar.abort(); return '{}'; }], [], { signal: parar.signal });
    assert(r5.semVeredito && r5.desfecho === 'llm_cancelled', 'cancelado durante a nova citação → cancelado, não veredito', r5.desfecho);
    const turno = new AbortController();
    const r5t = await executarNoTurno(turno.signal, () => grounding([misto, () => { turno.abort(); return '{}'; }], []));
    assert(r5t.semVeredito && r5t.desfecho === 'llm_cancelled', 'o cancelamento do turno também vale durante a nova citação', r5t.desfecho);
    const r5m = await grounding([misto, { status: 'cancelled' }], []);
    assert(r5m.desfecho === 'veredito' && r5m.adaptado.claims[0].verdict === 'SUPPORTED', 'juiz mudo cortado pelo próprio motor: o veredito fica', r5m.adaptado);
    // ADR-027 na segunda chamada: com streaming, o prazo da vez não corta quem ainda gera; quem fica mudo é cortado, e o veredito fica.
    const aoVivo = async (gera: boolean) => {
        const perfil = new PerfilDoJuiz(path.join(base, `perfil-${Math.random()}.json`));
        perfil.definirResolvedorDeCapacidades(async () => ({ raciocinio: false }));
        let n = 0;
        const fabrica = {
            getBudgetAuxiliar: () => ({ timeoutMs: 300, origem: 'padrao', latenciaTipicaMs: null }),
            chatWithFallback: (_m: unknown, _t: unknown, _p: unknown, _ms: unknown, sinal: AbortSignal | undefined, _mo: unknown, opts: any) => new Promise(res => {
                if (n++ === 0) return res({ status: 'success', content: misto, attempts: [] });
                const tele: any = { provider: 'falso', model: 'm', startedAt: new Date().toISOString(), pedacosAteAgora: 0 };
                opts.telemetry?.attempts.push(tele);
                const pedaco = gera ? setInterval(() => { tele.pedacosAteAgora++; tele.ultimoPedacoEm = Date.now(); }, 50) : undefined;
                const fim = setTimeout(() => { clearInterval(pedaco); res({ status: 'success', content: JSON.stringify({ itens: [{ n: 2, trecho: ['p50=120 ms', 'p50=90 ms'], sustenta: true }] }), attempts: [] }); }, 1200);
                sinal?.addEventListener('abort', () => { clearInterval(pedaco); clearTimeout(fim); res({ status: 'cancelled', content: '', attempts: [] }); });
            }),
        } as any;
        return new ValidationEngine(fabrica, criarRegistroPadrao(), () => 'juiz-ao-vivo', perfil).validar<DecisaoDeGrounding>(TIPO_SAIDA_CONTRA_EVIDENCIA, ENTRADAS);
    };
    const [gerando, mudo] = [await aoVivo(true), await aoVivo(false)];
    assert(gerando.adaptado.state === 'VALIDATED', 'nova citação ainda sendo escrita depois do prazo da vez: não é cortada', gerando.adaptado);
    assert(mudo.desfecho === 'veredito' && mudo.adaptado.claims.map(x => x.verdict).join() === 'SUPPORTED,NOT_EVALUABLE', 'juiz mudo na nova citação: cortado, e o veredito que havia fica', mudo.adaptado);
    const c5: Chamada[] = [];
    await grounding([itens({ item: MEDIANA, confere: 'sim', trecho: 'p50=120 ms' })], c5);
    const c5b: Chamada[] = [];
    const r5b = await grounding([misto], c5b, {}, c5[0].msgs[0].content.length + 20);
    assert(c5b.length === 1 && r5b.adaptado.claims.length === 2, 'não cabe na janela do juiz → não pede, e o veredito fica', { chamadas: c5b.length, a: r5b.adaptado });

    console.log('\n=== S569-6 — suficiência do pedido: palavra trocada e dado ausente ===');
    const pedido = { pedido: 'preencha o cadastro', conversa: 'Usuário: abri http://127.0.0.1:8123/cadastro agora há pouco' };
    const suf = (respostas: Resposta[], c: Chamada[]) => motorCom(respostas, c).validar<DecisaoDeSuficiencia>(TIPO_SUFICIENCIA_DO_PEDIDO, pedido);
    const c6: Chamada[] = [];
    const r6 = await suf([itens({ item: 'endereço da página', confere: 'sim', evidencia: 'http://127.0.0.1:8123/cadastro', trecho: 'abra http://127.0.0.1:8123/cadastro' }),
        JSON.stringify({ itens: [{ n: 1, trecho: 'abri http://127.0.0.1:8123/cadastro', sustenta: true }] })], c6);
    assert(r6.adaptado.acao === 'seguir' && c6.length === 2, 'palavra trocada na cópia: o juiz corrige e o agente não pergunta o que já foi dito', r6.adaptado);
    const r6i = await suf([itens({ item: 'destinatário', confere: 'sim', evidencia: 'fulano@exemplo.test', trecho: 'mande para fulano@exemplo.test' }),
        JSON.stringify({ itens: [{ n: 1, trecho: 'agora há pouco', sustenta: true }] })], []);
    assert(r6i.adaptado.acao === 'perguntar', 'dado inventado não passa com uma linha real que não o traz: o agente pergunta', r6i.adaptado);
    const c6b: Chamada[] = [];
    const r6b = await suf([itens({ item: 'senha', confere: 'nao' })], c6b);
    assert(r6b.adaptado.acao === 'perguntar' && r6b.adaptado.faltando.join() === 'senha', 'dado que não está em lugar nenhum → pergunta', r6b.adaptado);
    assert(c6b.length === 1 && r6b.veredito.itens[0].confere === 'nao', `sem cobrar citação da ausência (${c6b.length} chamada)`, r6b.veredito.itens[0]);
    assert(c6b[0].msgs[0].content.includes('Para cada item marcado "sim", copie'), 'e o prompt não pede o trecho do que não existe');
    assert(c1[0].msgs[0].content.includes('Para cada item marcado "sim" ou "nao", copie'), 'no juiz contra a evidência, a contradição continua exigindo citação');

    console.log('\n=== S569-7 — fica registrado ===');
    const pasta = path.join(base, 'avaliadores');
    const regs = fs.readdirSync(pasta).filter(n => n.startsWith(`validacao_${TIPO_SAIDA_CONTRA_EVIDENCIA}-`))
        .flatMap(n => fs.readFileSync(path.join(pasta, n), 'utf8').trim().split('\n').map(l => JSON.parse(l)));
    const de = (id?: string) => regs.find(x => x.id === id)?.depois;
    const nota = (r: { veredito: { avaliacaoId?: string } }) => { const { versao, ...n } = de(r.veredito.avaliacaoId)?.fatos?.novaCitacao ?? {}; return JSON.stringify(n) + (/^[0-9a-f]{8}$/.test(versao) ? '' : ' SEM VERSÃO'); };
    assert(nota(r2) === '{"recusados":1,"pedidas":1,"aceitas":1,"retiradas":0,"semRelacao":0,"status":"success"}', 'quantas foram pedidas e aceitas, e a versão do pedido', nota(r2));
    assert(nota(r4s) === '{"recusados":1,"pedidas":1,"aceitas":0,"retiradas":1,"semRelacao":0,"status":"success"}', 'a desistência do juiz se distingue da cópia errada de novo', nota(r4s));
    assert(nota(r3v) === '{"recusados":1,"pedidas":1,"aceitas":0,"retiradas":0,"semRelacao":1,"status":"success"}', 'e a linha real sem relação com o item, das duas', nota(r3v));
    assert(nota(r5b) === '{"recusados":1,"pedidas":0,"aceitas":0,"retiradas":0,"semRelacao":0,"status":"acima_do_teto"}', 'o que não coube na janela não conta como pedido', nota(r5b));
    assert(nota(r5m) === '{"recusados":1,"pedidas":1,"aceitas":0,"retiradas":0,"semRelacao":0,"status":"timeout"}', 'corte por silêncio não aparece como cancelamento do usuário', nota(r5m));
    assert(nota(r5) === '{"recusados":1,"pedidas":1,"aceitas":0,"retiradas":0,"semRelacao":0,"status":"success"}', 'cancelado no meio: o registro diz que a segunda chamada existiu', nota(r5));
    assert(de(r1.veredito.avaliacaoId)?.fatos && !('novaCitacao' in de(r1.veredito.avaliacaoId).fatos), 'sem pedido, sem o campo');
    assert(/p50=75/.test(de(r3.veredito.avaliacaoId)?.conteudo?.saidaDaNovaCitacao ?? ''), 'a saída da nova citação fica no conteúdo');

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S569 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    if (failed > 0) process.exitCode = 1;
}
main().catch(e => { console.error(e); process.exit(1); });
