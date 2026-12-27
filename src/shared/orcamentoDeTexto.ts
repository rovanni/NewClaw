/**
 * Divisão de um orçamento de caracteres entre vários textos que vão juntos para um LLM.
 *
 * Fonte única (campanha 09/10/2026): a regra nasceu dentro do juiz de grounding
 * (antes no juiz de grounding, issue 051 — o juiz hoje não corta nada) e passou a ser usada também pela etapa do agente que
 * recebe os resultados dos passos anteriores de um goal. Duas cópias da mesma regra divergiriam — por isso ela
 * mora aqui, num módulo-folha sem dependências, e os dois lados a importam.
 *
 * Puro e determinístico; não decide nada sobre o conteúdo — só quanto de cada texto cabe.
 */

/**
 * O maior limite único `c` tal que Σ min(tamanho, c) ≤ `disponivel` ("water-filling"): textos menores que `c`
 * entram inteiros; os maiores são cortados por igual em `c`.
 *
 * - Tudo cabe → `Infinity` (nada é cortado).
 * - Nada cabe (`disponivel` ≤ 0) → `0`.
 */
export function limiteComum(tamanhos: number[], disponivel: number): number {
    const sizes = tamanhos.filter(n => n > 0);
    const total = sizes.reduce((s, n) => s + n, 0);
    if (total <= disponivel) return Infinity;
    if (disponivel <= 0) return 0;

    sizes.sort((a, b) => a - b);
    let remaining = disponivel;
    for (let i = 0; i < sizes.length; i++) {
        const left = sizes.length - i;
        // Se todos os textos restantes couberem no limite `sizes[i]`, este entra inteiro; senão o
        // limite comum é a divisão por igual do que sobrou entre os restantes.
        if (sizes[i] * left > remaining) return Math.floor(remaining / left);
        remaining -= sizes[i];
    }
    return Infinity;
}

/**
 * A declaração de um corte (Informação Completa para Decidir, proibição 2): quanto foi mostrado do total e que o corte é do
 * sistema. Antes os dois cortes abaixo escreviam só `[...truncated]` — o modelo não distinguia "o dado acaba aqui" de "o
 * prompt cortou aqui" (o prompt-mestre de `execution`, ~2,7 mil tokens, era cortado em 1.500 em toda chamada).
 */
export function declaracaoDeCorte(mostrados: number, total: number): string {
    return `\n[corte do sistema: ${mostrados} de ${total} caracteres mostrados — o resto foi omitido pelo limite do contexto; o corte é do sistema, não do dado]`;
}

/**
 * Corta no fim de frase/linha mais próximo, sem passar de `maxChars` contando a declaração. `total`: o tamanho do original,
 * quando `text` já é só uma parte dele. `declarar`: o texto da declaração, para quem sabe dizer como ler o resto.
 */
export function cortarDeclarando(text: string, maxChars: number, total: number = text.length, declarar: (mostrados: number, total: number) => string = declaracaoDeCorte): string {
    // Teto menor que a declaração inteira: a forma curta, que ainda diz que houve corte (nunca um corte calado).
    if (declarar(total, total).length * 2 > maxChars) {
        const curta = (m: number) => `\n[corte do sistema: ${m} de ${total} caracteres]`;
        const util = Math.min(text.length, Math.max(0, maxChars - curta(total).length));
        return text.slice(0, util) + curta(util);
    }
    const reserva = declarar(total, total).length;
    const util = Math.max(0, maxChars - reserva);
    const truncated = text.slice(0, util);
    const lastPeriod = truncated.lastIndexOf('.');
    const lastNewline = truncated.lastIndexOf('\n');
    const cutPoint = Math.max(lastPeriod + 1, lastNewline, util - 100);
    const mostrado = truncated.slice(0, cutPoint > 0 ? cutPoint : util);
    return mostrado + declarar(mostrado.length, total);
}

export function truncateToChars(text: string, maxChars: number): string {
    if (!text || text.length <= maxChars) return text || '';
    return cortarDeclarando(text, maxChars);
}

/**
 * O começo e o fim de `text` em até `max` caracteres, com `marca` no lugar do meio. Para o resultado de uma ferramenta que não
 * cabe inteiro: o erro de um comando, o total de um relatório e a última página lida ficam no fim, e o corte que guardava só o
 * começo perdia sempre isso (24/12/2026). Quem chama declara o tamanho original.
 */
export function comecoEFim(text: string, max: number, marca = '\n[… trecho do meio omitido pelo sistema …]\n'): string {
    if (text.length <= max) return text;
    const util = max - marca.length;
    if (util <= 0) return text.slice(0, Math.max(0, max));
    const fim = Math.floor(util / 2);
    return text.slice(0, util - fim) + marca + (fim > 0 ? text.slice(-fim) : '');
}

/**
 * Uma mensagem da conversa no limite de caracteres, com o corte DECLARADO no próprio texto (Informação Completa para
 * Decidir, proibição 2). Mantém o começo e o fim e omite o meio: numa mensagem longa colada pelo usuário, o pedido
 * costuma vir no fim — caso real (VPS, 03/11/2026): 1.584 caracteres de ementa terminando em "poderia criar a aula 01
 * de 4 horas", e o corte do começo apagava justamente o pedido. Fonte única do recorte por mensagem: o histórico do
 * agente (ContextBudget) e o das decisões antes dele (MessageBus → classificador, roteador, juiz de suficiência).
 */
export function mensagemNoLimite(text: string, maxChars: number): string {
    if (!text || text.length <= maxChars) return text || '';
    const aviso = (mostrados: number) => `\n[corte do sistema: trecho do meio omitido — ${mostrados} de ${text.length} caracteres mostrados]\n`;
    const util = Math.max(0, maxChars - aviso(maxChars).length);
    return util > 0 ? comecoEFim(text, util + aviso(util).length, aviso(util)) : aviso(0);
}

/** Quanto de uma linha vai em cada achado: uma linha pode ter o texto inteiro (JSON sem quebras). */
const TRECHO_DA_LINHA = 300;

/** Quais linhas mostrar: as que têm um destes textos e nenhum daqueles. Vários textos num campo vêm separados por `|`. */
export interface FiltroDeLinhas { com?: string; sem?: string }

/** `a|b` vira os dois textos. Só separadores: vale como está escrito. */
function textosDoFiltro(pedido: string | undefined): string[] {
    const inteiro = (pedido ?? '').trim();
    if (!inteiro) return [];
    const partes = [...new Set(inteiro.split('|').map(t => t.trim()).filter(Boolean))];
    return partes.length > 0 ? partes : [inteiro];
}

/** Cada texto é literal: `(x) [y]` é o que está escrito, não uma expressão regular. */
const algumDe = (textos: string[], flags: string): RegExp => new RegExp(textos.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), flags);

/** Onde está cada achado: `[início, fim]` do texto procurado, ou o começo da linha quando só se excluem linhas. */
function* achadosDoFiltro(texto: string, com: string[], sem: string[], inicio: number): Generator<[number, number]> {
    if (sem.length === 0) {
        for (const m of texto.slice(inicio).matchAll(algumDe(com, 'gi'))) yield [inicio + m.index, inicio + m.index + m[0].length];
        return;
    }
    const excluida = algumDe(sem, 'i'), pedida = com.length > 0 ? algumDe(com, 'i') : undefined;
    for (let de = inicio; de < texto.length;) {
        const quebra = texto.indexOf('\n', de), ate = quebra < 0 ? texto.length : quebra;
        const linha = texto.slice(de, ate);
        const m = pedida?.exec(linha);
        if (linha.trim() && (!pedida || m) && !excluida.test(linha)) yield [de + (m?.index ?? 0), de + (m ? m.index + m[0].length : 0)];
        de = ate + 1;
    }
}

/**
 * As linhas de `texto` que passam no filtro (sem distinguir maiúsculas), a partir do caractere `inicio`, em até `max`
 * caracteres. Cada uma leva o número da linha e a posição do achado, para ler em volta dela. O que não coube é declarado, com
 * a posição de onde continuar. Uma linha com o texto várias vezes conta uma vez por trecho mostrado.
 *
 * `|` e `sem` vieram do teste com modelos locais (24/12/2026): eles procuravam `erro|alerta|diferente` como um texto só,
 * liam "nenhuma linha" e diziam que não havia nada; e, para achar a linha diferente, precisavam excluir a comum.
 */
export function linhasDoFiltro(texto: string, filtro: FiltroDeLinhas, max: number, inicio = 0): string {
    const com = textosDoFiltro(filtro.com), sem = textosDoFiltro(filtro.sem);
    const achados: string[] = [];
    let usado = 0, total = 0, linha = 1, contadaAte = 0, continuarEm = -1, mostradoAte = 0;
    for (const [onde, fimDoTermo] of achadosDoFiltro(texto, com, sem, inicio)) {
        if (onde < mostradoAte) continue;
        total++;
        // As pontas da linha só são procuradas até onde o trecho alcança: numa linha de 1 MB, cada achado varreria o texto todo.
        const janela = Math.max(0, onde - TRECHO_DA_LINHA);
        const antes = texto.slice(janela, onde).lastIndexOf('\n');
        const inicioDaLinha = antes >= 0 ? janela + antes + 1 : janela;
        const depois = texto.slice(fimDoTermo, fimDoTermo + TRECHO_DA_LINHA).indexOf('\n');
        const fimDaLinha = depois >= 0 ? fimDoTermo + depois : Math.min(texto.length, fimDoTermo + TRECHO_DA_LINHA);
        const de = fimDaLinha - inicioDaLinha <= TRECHO_DA_LINHA ? inicioDaLinha : Math.max(inicioDaLinha, onde - TRECHO_DA_LINHA / 3);
        const ate = Math.max(fimDoTermo, Math.min(fimDaLinha, de + TRECHO_DA_LINHA));
        const cortadoAntes = de > 0 && texto[de - 1] !== '\n', cortadoDepois = ate < texto.length && texto[ate] !== '\n';
        if (continuarEm < 0) {
            for (let i = texto.indexOf('\n', contadaAte); i >= 0 && i < onde; i = texto.indexOf('\n', i + 1)) { linha++; contadaAte = i + 1; }
            const achado = `[linha ${linha}, caractere ${onde}] ${cortadoAntes ? '…' : ''}${texto.slice(de, ate)}${cortadoDepois ? '…' : ''}`;
            if (achados.length > 0 && usado + achado.length > max) continuarEm = onde;
            else { achados.push(achado); usado += achado.length + 1; }
        }
        mostradoAte = Math.max(ate, onde + 1);
    }
    const lista = (textos: string[], juncao: string) => textos.map(t => `"${t}"`).join(juncao);
    const pedido = [com.length > 0 ? `com ${lista(com, ' ou ')}` : '', sem.length > 0 ? `sem ${lista(sem, ' nem ')}` : ''].filter(Boolean).join(' e ');
    const aPartir = inicio > 0 ? ` a partir do caractere ${inicio}` : '';
    if (total === 0) {
        // Teste com modelos locais (24/12/2026): "nenhuma linha com erro" virava "não há nada fora do comum".
        const oQueNaoDiz = sem.length > 0 ? '' : '. Isto não diz o que as linhas têm: para ver as que fogem do comum, use sem="<o que se repete nas outras>"';
        return `[nenhuma linha ${pedido}${aPartir}; o texto tem ${texto.length} caracteres${oQueNaoDiz}]`;
    }
    const resto = continuarEm < 0 ? '' : `: mostrando ${achados.length} — para ver as seguintes, repita com start_char=${continuarEm}`;
    // Quantas linhas o texto tem: sem isso, 19.999 achados em 20.000 linhas foram lidos como "todas" (modelo local, 24/12/2026).
    let linhasDoTexto = texto.endsWith('\n') ? 0 : 1;
    for (let i = texto.indexOf('\n'); i >= 0; i = texto.indexOf('\n', i + 1)) linhasDoTexto++;
    return `[${total} trecho(s) ${pedido}${aPartir}, num texto de ${linhasDoTexto} linha(s)${resto}]\n${achados.join('\n')}`;
}

/**
 * Divide uma mensagem no limite do canal sem perder nada. Um bloco de código que a divisão corta é fechado no fim da parte e
 * reaberto na seguinte: sem isso, o resto do comando seria formatado como markdown e a pessoa leria outro texto.
 */
export function partesDaMensagem(texto: string, limite: number): string[] {
    const ABRE = '```\n', FECHA = '\n```';
    const partes: string[] = [];
    let resto = texto;
    let dentro = false;
    while ((dentro ? ABRE.length : 0) + resto.length > limite) {
        const cabe = limite - ABRE.length - FECHA.length;
        // De preferência no fim de uma linha próxima: corta fora de um trecho de código curto, que ocupa uma linha.
        const fimDeLinha = resto.lastIndexOf('\n', cabe - 1) + 1;
        let corte = fimDeLinha > cabe / 2 ? fimDeLinha : cabe;
        // Nunca no meio de uma cerca nem de um caractere de dois códigos (emoji).
        while (corte > 1 && ((resto[corte - 1] === '`' && resto[corte] === '`') || /[\uD800-\uDBFF]/.test(resto[corte - 1]))) corte--;
        const pedaco = resto.slice(0, corte);
        const continuaDentro: boolean = dentro !== ((pedaco.match(/```/g)?.length ?? 0) % 2 === 1);
        partes.push((dentro ? ABRE : '') + pedaco + (continuaDentro ? FECHA : ''));
        resto = resto.slice(corte);
        dentro = continuaDentro;
    }
    partes.push((dentro ? ABRE : '') + resto);
    return partes;
}
