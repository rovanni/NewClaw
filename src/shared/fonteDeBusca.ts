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

import { createLogger } from './AppLogger';
import { errorMessage } from './errors';

const log = createLogger('WebSearch');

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

/** O que uma fonte fez numa consulta: respondeu (com quantos resultados) ou falhou (com o fato). */
export interface DesfechoMedido {
    ferramenta: 'web_search' | 'web_navigate';
    fonte: string;
    respondeu: boolean;
    resultados: number;
    falha?: string;
    ms: number;
}

/**
 * Uma linha de log por fonte consultada, sempre — com ou sem resultado na busca como um todo.
 * Formato fixo, chave=valor, para contar com grep no newclaw-out.log:
 *   [WEB_SEARCH] ferramenta=web_search fonte=DuckDuckGo respondeu=nao resultados=0 falha="HTTP 202" ms=310
 *
 * Por que existe (12/12/2026): depois do S516 a falha da fonte chegava ao agente, mas o log só a
 * guardava quando a busca inteira ficava sem resultado. Com o DuckDuckGo bloqueado (HTTP 202 desde
 * 11/12) e o Bing trazendo notícias, a linha `[TOOL] web_search -> ✓` cortava a resposta em 200
 * caracteres e a nota da falha sumia. A decisão de manter, trocar ou acrescentar fontes depende de
 * saber com que frequência cada uma falha — esse histórico tem que estar no log. A consulta não
 * entra: o que se mede aqui é a fonte, não o pedido.
 *
 * `resultados` = itens que a fonte entregou nesta consulta, já limitados ao máximo pedido pela
 * ferramenta (não é o total que a fonte teria). Cada rodada e cada retentativa geram suas linhas.
 */
export function registrarDesfechoDaFonte(d: DesfechoMedido): void {
    const partes = [
        `[WEB_SEARCH] ferramenta=${d.ferramenta}`,
        `fonte=${d.fonte.replace(/\s+/g, '_')}`,
        `respondeu=${d.respondeu ? 'sim' : 'nao'}`,
        `resultados=${d.resultados}`,
    ];
    if (!d.respondeu) {
        const falha = (d.falha || 'sem mensagem').replace(/\s+/g, ' ').replace(/"/g, "'").slice(0, 300);
        partes.push(`falha="${falha}"`);
    }
    partes.push(`ms=${Math.round(d.ms)}`);
    const linha = partes.join(' ');
    if (d.respondeu) log.info(linha); else log.warn(linha);
}
