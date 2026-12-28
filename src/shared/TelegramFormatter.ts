/**
 * mdToTelegramHTML — Convert common Markdown to Telegram-compatible HTML
 * 
 * Telegram supports these HTML tags:
 * <b>bold</b>, <i>italic</i>, <u>underline</u>, <s>strikethrough</s>,
 * <code>inline</code>, <pre>block</pre>, <a href="">link</a>,
 * <blockquote>quote</blockquote>, <tg-spoiler>spoiler</tg-spoiler>
 * 
 * It does NOT support: headings, tables, horizontal rules, images
 */
import { tabelasEmLista } from './tabelaEmLista';

export function mdToTelegramHTML(md: string): string {
    let html = tabelasEmLista(md);

    // Código é literal: sai do texto aqui e volta no fim, para nenhuma regra abaixo mexer nele. Antes, `python __init__.py`
    // aparecia como "python init.py" em negrito, inclusive no pedido de aprovação (ADR-005 §13).
    const codigos: string[] = [];
    const guardar = (trecho: string): string => `\u0000${codigos.push(trecho) - 1}\u0000`;

    // 1. Code blocks (``` ... ```) → <pre>
    html = html.replace(/```(\w*)\n?([\s\S]*?)```/g, (_match, _lang, code) => guardar(`<pre>${escapeHtml(code.trim())}</pre>`));

    // 2. Inline code (`code`) → <code>  (content must be HTML-escaped to avoid parser rejection)
    // Não atravessa um bloco já guardado: com uma crase solta antes dele, o bloco inteiro sumia da mensagem.
    html = html.replace(/`([^`\u0000]+)`/g, (_m, code) => guardar(`<code>${escapeHtml(code)}</code>`));

    // `<` e `&` soltos ("< 5 anos", "P&D") fazem o Telegram recusar a mensagem inteira, que saía com `**` ou com as tags à
    // mostra. As tags que ele aceita passam: há textos do sistema já escritos em HTML.
    html = html.replace(/&(?!(?:lt|gt|amp|quot|#\d+|#x[\da-f]+);)/gi, '&amp;')
        .replace(/<(?!\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|a|blockquote|tg-spoiler|span)(?:\s[^<>]*)?>)/gi, '&lt;');

    // 3. Bold (**text** or __text__) → <b>
    html = html.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
    html = html.replace(/__(.+?)__/g, '<b>$1</b>');

    // 4. Italic (*text* or _text_) → <i>  (but not inside tags)
    html = html.replace(/(?<!\w)\*(?!\*)(.+?)(?<!\*)\*(?!\w)/g, '<i>$1</i>');
    html = html.replace(/(?<!\w)_(?!_)(.+?)(?<!_)_(?!\w)/g, '<i>$1</i>');

    // 5. Strikethrough (~~text~~) → <s>
    html = html.replace(/~~(.+?)~~/g, '<s>$1</s>');

    // 6. Headings (### text) → <b>text</b> (Telegram has no headings)
    html = html.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');

    // 7. Blockquotes (> text) → <blockquote>
    html = html.replace(/^>\s+(.+)$/gm, '<blockquote>$1</blockquote>');
    // Merge consecutive blockquotes
    html = html.replace(/<\/blockquote>\n<blockquote>/g, '\n');

    // 8. Links [text](url) → <a href="url">text</a>
    html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

    // 9. Unordered lists (- item or * item) → • item
    html = html.replace(/^[\-\*]\s+(.+)$/gm, '• $1');

    // 10. Ordered lists (1. item) → 1. item (keep as-is, Telegram renders fine)

    // 11. Horizontal rules (--- or ***) → newline separator
    html = html.replace(/^[-]{3,}|^[*]{3,}$/gm, '━━━━━━━━━━');

    // 12. Clean up escaped newlines from LLM output — só quando o texto inteiro veio escapado (nenhuma quebra de linha real)
    // e fora de código. Code-review (18/12/2026): sempre trocado, "D:\IA\newclaw" num recibo virava "D:\IA" + quebra +
    // "ewclaw", também entre crases. Texto com quebra real não veio escapado: `\n` nele é texto (caminho, regex, comando).
    if (!md.includes('\n')) html = html.replace(/\\n/g, '\n');

    // 13. Collapse excessive blank lines
    html = html.replace(/\n{3,}/g, '\n\n');

    return html.trim().replace(/\u0000(\d+)\u0000/g, (_m, i) => codigos[Number(i)] ?? '');
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/**
 * Safe reply — try HTML first, fallback to plain text
 */
export function safeReply(ctx: { reply(text: string, opts?: Record<string, unknown>): Promise<unknown> }, text: string, extra: Record<string, unknown> = {}): Promise<unknown> {
    const html = mdToTelegramHTML(text);
    return ctx.reply(html, { ...extra, parse_mode: 'HTML' as const })
        .catch(() => ctx.reply(text, extra));
}

/**
 * Safe send message — for bot.api.sendMessage
 */
export function safeSendMessage(api: { sendMessage(chatId: string | number, text: string, opts?: Record<string, unknown>): Promise<unknown> }, chatId: string | number, text: string, extra: Record<string, unknown> = {}): Promise<unknown> {
    const html = mdToTelegramHTML(text);
    return api.sendMessage(chatId, html, { ...extra, parse_mode: 'HTML' as const })
        .catch(() => api.sendMessage(chatId, text, extra));
}