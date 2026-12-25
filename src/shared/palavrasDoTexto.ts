/**
 * O que é preciso para comparar dois textos por palavras. Saiu de `conversationRepository` (busca na conversa, ADR-045) quando a
 * conferência das citações dos juízes (ADR-014) precisou do mesmo; módulo-folha, sem dependências.
 */

/** Artigos, preposições e afins, sem acento: não dizem do que o texto trata. */
export const PALAVRAS_VAZIAS = new Set(['o', 'a', 'os', 'as', 'de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na', 'nos', 'nas', 'um', 'uma', 'uns', 'umas', 'e', 'ou', 'mas', 'se', 'que', 'nao', 'para', 'com', 'por', 'como', 'isso', 'esse', 'essa', 'estes', 'estas', 'aquilo', 'pode', 'the', 'is', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by']);

/** Forma comparável de um texto: minúsculas, sem acento. Só forma — não interpreta nada. */
export function normalizarParaBusca(texto: string): string {
    return texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}
