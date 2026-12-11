/**
 * ADR-051 — quanto da conversa vai LITERAL ao modelo (o histórico) e quanto fica depois de resumir.
 *
 * Antes eram números fixos, os mesmos para qualquer modelo: compactar com 10 mensagens ou 2.500 tokens, guardar 6, mostrar ao
 * agente até 6 mensagens e 2.000 tokens. Um modelo com janela de 128 mil compactava tão cedo quanto um de 8 mil, e da 7ª à
 * 9ª mensagem desde o último resumo as mais antigas não estavam no resumo nem no histórico (regra 1.5 da Diretriz: limites
 * derivam da medição).
 *
 * Decisão da operadora (11/12/2026), com os valores abaixo como padrão do `.env`:
 *   - histórico = HISTORICO_FRACAO (25%) da janela MEDIDA do modelo do turno (`ProviderFactory.janelaMedida`);
 *   - teto HISTORICO_MAX_TOKENS (4.000): uma janela de 200 mil não autoriza mandar 50 mil a cada volta do AgentLoop; 4.000 até
 *     a medição do cache de prefixo (ADR-052) dizer quanto o histórico grande custa de verdade (decisão da operadora, 11/12);
 *   - piso HISTORICO_MIN_TOKENS (2.000), só quando cabe na parte de ENTRADA da janela (a mesma conta do guarda de contexto);
 *   - janela não medida (outro provedor, servidor fora): HISTORICO_FALLBACK_TOKENS (4.000);
 *   - depois de resumir, fica literal HISTORICO_APOS_COMPACTAR (50%) do orçamento — o resto vai para o resumo.
 */

import { PARTE_DE_ENTRADA_DA_JANELA } from '../core/providerTypes';
import { createLogger } from '../shared/AppLogger';

const log = createLogger('OrcamentoDoHistorico');

export interface JanelaMedida { tokens: number; origem: string }

export interface OrcamentoDoHistorico {
    /** Tokens de conversa literal que vão ao modelo; acima disso, as mais antigas são resumidas. */
    tokens: number;
    /** Tokens de conversa literal que ficam depois de uma compactação. */
    aposCompactar: number;
    /** A janela medida que deu o orçamento; ausente quando não foi medida. */
    janela?: number;
    /** De onde veio o número — vai para o log. */
    origem: string;
}

interface Parametros { fracao: number; maxTokens: number; minTokens: number; fallbackTokens: number; aposCompactar: number }

const PADRAO: Parametros = { fracao: 0.25, maxTokens: 4_000, minTokens: 2_000, fallbackTokens: 4_000, aposCompactar: 0.5 };

const avisados = new Set<string>();

function ler(env: NodeJS.ProcessEnv, nome: string, padrao: number, valido: (n: number) => boolean): number {
    const bruto = env[nome];
    if (bruto === undefined || bruto.trim() === '') return padrao;
    const n = Number(bruto.trim().replace(',', '.'));
    if (Number.isFinite(n) && valido(n)) return n;
    if (!avisados.has(`${nome}=${bruto}`)) {
        avisados.add(`${nome}=${bruto}`);
        log.warn(`${nome}="${bruto}" não é um valor válido — usando o padrão ${padrao}`);
    }
    return padrao;
}

export function parametrosDoHistorico(env: NodeJS.ProcessEnv = process.env): Parametros {
    const fracaoValida = (n: number) => n > 0 && n <= 1;
    const tokensValido = (n: number) => n > 0;
    return {
        fracao: ler(env, 'HISTORICO_FRACAO', PADRAO.fracao, fracaoValida),
        maxTokens: ler(env, 'HISTORICO_MAX_TOKENS', PADRAO.maxTokens, tokensValido),
        minTokens: ler(env, 'HISTORICO_MIN_TOKENS', PADRAO.minTokens, tokensValido),
        fallbackTokens: ler(env, 'HISTORICO_FALLBACK_TOKENS', PADRAO.fallbackTokens, tokensValido),
        aposCompactar: ler(env, 'HISTORICO_APOS_COMPACTAR', PADRAO.aposCompactar, fracaoValida),
    };
}

/** O orçamento do histórico para um modelo cuja janela foi (ou não) medida. */
export function orcamentoDoHistorico(janela: JanelaMedida | undefined, env: NodeJS.ProcessEnv = process.env): OrcamentoDoHistorico {
    const p = parametrosDoHistorico(env);
    const comAposCompactar = (tokens: number, origem: string, j?: number): OrcamentoDoHistorico =>
        ({ tokens, aposCompactar: Math.max(1, Math.floor(tokens * p.aposCompactar)), janela: j, origem });

    if (!janela || !(janela.tokens > 0)) {
        return comAposCompactar(Math.floor(p.fallbackTokens), `janela não medida — HISTORICO_FALLBACK_TOKENS (${Math.floor(p.fallbackTokens)})`);
    }
    const fracao = Math.floor(janela.tokens * p.fracao);
    const entrada = Math.floor(janela.tokens * PARTE_DE_ENTRADA_DA_JANELA);
    let tokens = fracao;
    let regra = `${Math.round(p.fracao * 100)}% da janela`;
    if (tokens < p.minTokens && p.minTokens <= entrada) {
        tokens = Math.floor(p.minTokens);
        regra = `piso HISTORICO_MIN_TOKENS (${tokens}; ${Math.round(p.fracao * 100)}% seria ${fracao})`;
    }
    if (tokens > p.maxTokens) {
        tokens = Math.floor(p.maxTokens);
        regra = `teto HISTORICO_MAX_TOKENS (${tokens}; ${Math.round(p.fracao * 100)}% seria ${fracao})`;
    }
    return comAposCompactar(tokens, `${regra} de ${janela.tokens} tokens — ${janela.origem}`, janela.tokens);
}
