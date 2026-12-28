/**
 * extractText — extração leve de texto de uma resposta de LLM (raw ou JSON de controle).
 * Sem estrutura, sem avaliação, sem roteamento — apenas texto legível.
 *
 * Extraído de `loop/ResponseBuilder.ts` (ARCH-003, docs/refatoracao-arquitetural-2026/ARCHITECTURAL_BACKLOG.md) — é a única
 * peça de `ResponseBuilder.ts` consumida por `memory/conversational/CMIIngestionPipeline.ts`,
 * que não precisa (nem deveria depender em runtime) do resto do pipeline de resposta do
 * `AgentLoop` (normalizeResponse, ResponseBuilder, ContextValidator, DecisionPostProcessor —
 * esses continuam em `loop/ResponseBuilder.ts`, que reexporta esta função pra não quebrar seus
 * próprios consumidores em `loop/`).
 */

import { ehMensagemInterna, parseProtocolJson } from './protocolJson';

/** Resultado de extração leve — apenas o texto. */
export type ExtractedText = string;

/** O texto da resposta final, onde o leitor comum o achar (`content` ou `input.content`); vazio para o resto do protocolo. */
function textoDaRespostaFinal(texto: string): string {
    const acao = parseProtocolJson(texto)?.action;
    return acao?.type === 'final_answer' ? acao.content ?? '' : '';
}

export function extractText(content: string): ExtractedText {
    if (!content || !content.trim()) return '';

    try {
        const parsed = JSON.parse(content);
        if (typeof parsed?.action?.content === 'string' && parsed.action.content) return parsed.action.content;
        if (typeof parsed?.content === 'string' && parsed.content) return parsed.content;
        if (typeof parsed === 'string') return parsed;
        // thought + tool-action é JSON de controle interno — nunca deve chegar ao usuário
        if (parsed?.thought && parsed?.action && (parsed.action.type === 'tool' || parsed.action.name)) return textoDaRespostaFinal(content);
    } catch { /* não é JSON */ }

    try {
        const jsonMatch = content.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]);
            if (typeof parsed?.action?.content === 'string' && parsed.action.content) return parsed.action.content;
            if (typeof parsed?.content === 'string' && parsed.content) return parsed.content;
            if (parsed?.thought && parsed?.action && (parsed.action.type === 'tool' || parsed.action.name)) return textoDaRespostaFinal(content);
        }
    } catch { /* não é JSON */ }

    let text = content;
    text = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
    text = text.replace(/<\/?think>/gi, '');
    text = text.replace(/\[TOOL_CALL\][\s\S]*?\[\/TOOL_CALL\]/gi, '');

    // Mesmo leitor do laço: o protocolo que o JSON.parse acima não lê (quebras de linha cruas, `action` em lista). Tem texto para
    // entregar, sai o texto; não tem, é controle interno e não sai nada.
    if (ehMensagemInterna(text)) return textoDaRespostaFinal(text);

    const codeFenceMatch = text.match(/^```[\s\S]*?```\s*$/);
    if (codeFenceMatch) {
        text = text.replace(/^```\w*\n?/, '').replace(/\n?```\s*$/, '');
    }

    return text.trim();
}
