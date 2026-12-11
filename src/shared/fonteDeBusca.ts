/**
 * fonteDeBusca — o que conta como "a fonte de busca respondeu" e como relatar quando ela não
 * respondeu. Compartilhado por web_search.ts (todas as fontes) e web_navigate.ts (action=search).
 *
 * Incidente (VPS, 11/12/2026): o DuckDuckGo Lite passou a responder HTTP 202 com uma página de
 * desafio anti-robô. 202 passa em `resp.ok`, e cada provedor transformava qualquer falha em lista
 * vazia — a ferramenta dizia "nenhum resultado" quando a fonte nem tinha buscado (S516). As duas
 * ferramentas dependem do MESMO fato (quando uma fonte entregou uma lista); módulo-folha neutro
 * para que nenhuma importe a outra e a regra não divirja (QUANDO_EXTRAIR_DUPLICACAO).
 */

import { errorMessage } from './errors';

/**
 * Uma fonte de busca só "entregou uma lista" com HTTP 200. Qualquer outro status — inclusive 2xx
 * como o 202 do desafio anti-robô do DuckDuckGo — é falha da fonte, não lista vazia.
 */
export function exigirHttp200(resp: Response): void {
    if (resp.status !== 200) throw new Error(`HTTP ${resp.status}`);
}

/** Fato observado da falha: a mensagem do erro e, quando o Node a expõe, o código da causa (ex.: ENOTFOUND). */
export function descreverFalha(reason: unknown): string {
    if (!(reason instanceof Error)) return errorMessage(reason);
    const causa = (reason as Error & { cause?: { code?: unknown } }).cause;
    const codigo = causa && typeof causa === 'object' && causa.code ? String(causa.code) : '';
    return codigo && !reason.message.includes(codigo) ? `${reason.message} (${codigo})` : reason.message;
}
