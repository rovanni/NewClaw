/**
 * Tabela em Markdown (GFM) → lista, para os canais de chat. Telegram, WhatsApp, Discord e Signal não desenham tabela na
 * mensagem comum: a pessoa recebia os `|` e os `---` crus (produção, 28/12/2026: 14 linhas de 7 colunas). O painel desenha a
 * tabela e não passa por aqui.
 *
 * Cada linha vira um cartão: a 1ª coluna é o título e cada outra coluna é um item "Cabeçalho: valor". Nada é cortado. Com duas
 * colunas, cada linha vira um item só. Tabela dentro de bloco de código fica como está.
 *
 * As mensagens ricas do Telegram (Bot API 10.1) têm tabela, e ficaram de fora: sete colunas não cabem no celular, o modo
 * Markdown delas lê `$…$` como fórmula ("R$ 10 a R$ 20") e aceita botões escritos no texto, que aqui vem do modelo.
 */

const SEPARADOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** As células de uma linha. `\|` e o `|` dentro de crases são texto. */
function celulas(linha: string): string[] {
    const saida: string[] = [];
    let atual = '';
    let emCodigo = false;
    const corpo = linha.trim().replace(/^\|/, '');
    for (let i = 0; i < corpo.length; i++) {
        const c = corpo[i];
        if (c === '\\' && corpo[i + 1] === '|') { atual += '|'; i++; continue; }
        if (c === '`') emCodigo = !emCodigo && corpo.indexOf('`', i + 1) !== -1;
        if (c === '|' && !emCodigo) { saida.push(atual.trim()); atual = ''; continue; }
        atual += c;
    }
    if (atual.trim()) saida.push(atual.trim());
    return saida;
}

const semNegrito = (t: string): string => t.replace(/\*\*|__/g, '').trim();

function emLista(cabecalho: string[], linhas: string[][]): string[] {
    const titulos = cabecalho.map(semNegrito);
    if (titulos.length === 2) {
        const topo = titulos.filter(Boolean).join(' / ');
        return [...(topo ? [`**${topo}**`] : []), ...linhas.map(([a = '', b = '']) => `- ${[a, b].filter(Boolean).join(': ')}`)];
    }
    return linhas.flatMap((linha, n) => {
        const [nome = '', ...resto] = linha;
        // Célula além do cabeçalho não tem nome, mas continua sendo dado: sai sem rótulo.
        const itens = resto.flatMap((valor, i) => (valor ? [`- ${titulos[i + 1] ? `${titulos[i + 1]}: ` : ''}${valor}`] : []));
        return [...(n > 0 ? [''] : []), ...(semNegrito(nome) ? [`**${semNegrito(nome)}**`] : []), ...itens];
    });
}

export function tabelasEmLista(markdown: string): string {
    if (!markdown.includes('|')) return markdown;
    const linhas = markdown.split('\n');
    const saida: string[] = [];
    let cerca: string | undefined;
    for (let i = 0; i < linhas.length; i++) {
        const abre = /^\s*(```|~~~)/.exec(linhas[i])?.[1];
        if (abre && (!cerca || cerca === abre)) cerca = cerca ? undefined : abre;
        const cabecalho = !cerca && linhas[i].includes('|') && SEPARADOR.test(linhas[i + 1] ?? '') ? celulas(linhas[i]) : [];
        // Mesma condição do GFM: o separador tem tantas colunas quanto o cabeçalho. "a | b" sobre uma régua `---` não é tabela.
        if (cabecalho.length < 2 || celulas(linhas[i + 1]).length !== cabecalho.length) { saida.push(linhas[i]); continue; }
        const corpo: string[][] = [];
        let j = i + 2;
        for (; j < linhas.length && linhas[j].includes('|') && linhas[j].trim(); j++) corpo.push(celulas(linhas[j]));
        // Só o cabeçalho: sem linha nenhuma, os nomes das colunas ainda são o conteúdo.
        saida.push(...(corpo.length > 0 ? emLista(cabecalho, corpo) : [cabecalho.join(' / ')]));
        i = j - 1;
    }
    return saida.join('\n');
}
