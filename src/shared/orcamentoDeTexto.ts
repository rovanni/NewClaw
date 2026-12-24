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
