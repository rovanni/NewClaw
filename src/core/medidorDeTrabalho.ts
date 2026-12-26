/**
 * Medidor do trabalho do modelo em TOKENS (ADR-024, etapa 1 — SOMBRA). Só observa e registra: nenhuma decisão de corte
 * depende dele nesta etapa.
 *
 * Por quê: os prazos das chamadas são em segundos, calibrados com modelos de nuvem (~370 tokens/s). Um modelo local medido
 * (Bonsai 27B) gera ~38 tokens/s e lê 400–880 tokens/s — os mesmos prazos cortam trabalho legítimo. Em tokens, a mesma
 * tarefa tem o mesmo tamanho em qualquer modelo; a velocidade MEDIDA de cada modelo só converte em tempo.
 *
 * Tudo é por MODELO e MODO DE RACIOCÍNIO (livre / desligado / menor nível / um nível escolhido / padrão) — nunca por provedor (a latência por provedor
 * misturava modelos de nuvem e locais do mesmo Ollama). O orçamento-sombra é por modelo + modo + TIPO de chamada
 * (componente:fase — cada juiz, o agente, o planejador…), aprendido do que deu certo: percentil 95 × 1,5, com amostra mínima.
 *
 * Contabilidade: entrada (tokens do prompt), saída (raciocínio + resposta). O servidor informa a saída junta; a divisão
 * entre raciocínio e resposta é ESTIMADA pela proporção de caracteres — e o registro diz que é estimada. Numa chamada
 * cortada o servidor não informa tokens: a saída é estimada pelos pedaços recebidos (~1 token por pedaço no streaming do
 * Ollama) e a entrada pelos caracteres (3,55 caracteres/token, medido em pt-BR em 15/10/2026).
 */
import * as fs from 'fs';
import * as path from 'path';
import type { PedidoDeRaciocinio } from './providerTypes';

/** ADR-062: cada nível é um modo à parte. O gasto médio por chamada variou de 5 a 13 vezes entre os níveis de um mesmo modelo. */
export type ModoDeRaciocinio = PedidoDeRaciocinio | 'padrao';
export type DesfechoDaChamada = 'concluiu' | 'limite_de_tokens' | 'cortada_pelo_relogio' | 'cancelada' | 'erro';

export interface ObservacaoDeChamada {
    modelo: string;
    modo: ModoDeRaciocinio;
    /** componente:fase (ex.: ValidationEngine:risco_do_plano, AgentLoop:loop). */
    tipo: string;
    entradaTokens: number;
    saidaTokens: number;
    raciocinioTokens: number;
    respostaTokens: number;
    /** Tempo de leitura do prompt / de geração (ms), quando medidos. */
    msLeitura?: number;
    msGeracao?: number;
    msTotal: number;
    msAtePrimeiroToken?: number;
    desfecho: DesfechoDaChamada;
    /** 'servidor' = números do provedor; 'estimado' = contagem própria (chamada cortada, sem números do servidor). */
    fonte: 'servidor' | 'estimado';
    /**
     * De onde vêm os TEMPOS de leitura/geração: 'servidor' (o provedor mediu — Ollama local, llama-server) ou 'cliente' (o
     * relógio do NewClaw: até o 1º token = leitura, o resto = geração; inclui a rede). O Ollama Cloud não devolve
     * prompt_eval_duration/eval_duration — só total_duration (medido em 16/10/2026).
     */
    tempos?: 'servidor' | 'cliente';
    /** ADR-052: quem atendeu (o nome do provedor configurado: `ollama`, `openai`, um personalizado…). Ausente = não informado. */
    provedor?: string;
    /**
     * ADR-052 (só observação): o prompt inteiro que o PROVEDOR diz ter recebido e quanto dele veio do cache. Ausentes = o
     * provedor não informou; nunca estimados (a `entradaTokens` acima pode ser estimada — estes não).
     */
    entradaEnviada?: number;
    entradaEmCache?: number;
}

interface Velocidade { geracao: number[]; leitura: number[] }
interface Dados {
    /** chave modelo|modo → amostras de tokens/s (últimas N). */
    velocidades: Record<string, Velocidade>;
    /** chave modelo|modo|tipo → tokens de saída das chamadas que CONCLUÍRAM (últimas N). */
    saidas: Record<string, number[]>;
    /** chave modelo|modo|tipo → contadores de desfecho. */
    desfechos: Record<string, Partial<Record<DesfechoDaChamada, number>>>;
    /**
     * Versão da regra das amostras de LEITURA. 2 (11/12/2026): só leituras a frio (sem cache). As amostras de antes
     * misturavam leituras com e sem cache (infladas no Ollama local) e não há como separá-las: são descartadas uma vez.
     */
    versaoDaLeitura?: number;
}

/** Versão atual da regra da leitura (ver `Dados.versaoDaLeitura`). */
const VERSAO_DA_LEITURA = 2;

const MAX_AMOSTRAS = 200;
/** Amostra mínima de chamadas concluídas para haver orçamento-sombra (abaixo disso: "sem histórico", declarado). */
export const AMOSTRA_MINIMA = 5;
/** Folga sobre o percentil 95 do que deu certo. */
export const FOLGA = 1.5;
export const CHARS_POR_TOKEN_PTBR = 3.55;

/**
 * ADR-024, decisão 2: "sem histórico, vale um ponto de partida declarado, medido". Tokens de saída para um tipo de chamada
 * quando ESTE modelo ainda não tem `AMOSTRA_MINIMA` conclusões nele. Sem isso há uma armadilha: chamada cortada não conta como
 * conclusão, então um modelo lento cortado sempre pelo prazo calibrado na nuvem nunca forma o próprio orçamento (validação real,
 * 21/10/2026: agente com o modelo local cortado aos 210 s numa instância nova). Só vale para quem pede (`pontoDePartida`), só
 * ESTENDE o prazo e nunca vira limite de tokens no provedor. Origem: p95 medido na produção em 21/10/2026 × FOLGA —
 * AgentLoop:loop 6.447 tokens (111 conclusões, o maior entre os modelos; o local teve 1.552 em 43); GoalExtractor:classifier
 * 2.754 (4 conclusões — amostra pequena, declarado); RiskAnalyzer:risk (o revisor que reescreve o plano reprovado) 5.895
 * (2 conclusões — amostra pequena, declarado; em outubro foram 50 revisões e 31 cortadas pelo prazo fixo de 60 s).
 */
const PONTO_DE_PARTIDA_EM_TOKENS: Record<string, number> = {
    'AgentLoop': Math.ceil(6447 * FOLGA),
    'GoalExtractor:classifier': Math.ceil(2754 * FOLGA),
    'RiskAnalyzer:risk': Math.ceil(5895 * FOLGA),
};

/** O ponto de partida do tipo (exato, ou pelo componente antes do ":"), ou undefined se nenhum foi declarado para ele. */
export function pontoDePartidaEmTokens(tipo: string): number | undefined {
    return PONTO_DE_PARTIDA_EM_TOKENS[tipo] ?? PONTO_DE_PARTIDA_EM_TOKENS[tipo.split(':')[0]];
}

const mediana = (v: number[]): number | undefined => {
    if (!v.length) return undefined;
    const s = v.toSorted((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
};
const percentil = (v: number[], p: number): number | undefined => {
    if (!v.length) return undefined;
    const s = v.toSorted((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
};
const empurrar = (v: number[], x: number) => { v.push(x); if (v.length > MAX_AMOSTRAS) v.splice(0, v.length - MAX_AMOSTRAS); };

export class MedidorDeTrabalho {
    private dados: Dados = { velocidades: {}, saidas: {}, desfechos: {}, versaoDaLeitura: VERSAO_DA_LEITURA };
    private arquivo?: string;

    /**
     * Carrega o que foi medido antes. Devolve quantas amostras de leitura da regra antiga foram descartadas (0 = nenhuma), para
     * quem chama registrar no log: a geração e os orçamentos ficam; só a leitura recomeça. Até ser medida de novo, o prazo do
     * primeiro pedaço usa a base pelo tamanho do prompt — a mesma de um modelo sem medição.
     */
    persistirEm(arquivo: string): { leituraDescartada: number } {
        this.arquivo = arquivo;
        let leituraDescartada = 0;
        try {
            if (fs.existsSync(arquivo)) {
                const lido = JSON.parse(fs.readFileSync(arquivo, 'utf8')) as Partial<Dados>;
                this.dados = { velocidades: lido.velocidades ?? {}, saidas: lido.saidas ?? {}, desfechos: lido.desfechos ?? {}, versaoDaLeitura: lido.versaoDaLeitura };
            }
        } catch { /* ilegível: recomeça — medição é conveniência, não requisito */ }
        if (this.dados.versaoDaLeitura !== VERSAO_DA_LEITURA) {
            for (const v of Object.values(this.dados.velocidades)) { if (!v) continue; leituraDescartada += Array.isArray(v.leitura) ? v.leitura.length : 0; v.leitura = []; }
            this.dados.versaoDaLeitura = VERSAO_DA_LEITURA;
            if (leituraDescartada > 0) this.salvar();
        }
        return { leituraDescartada };
    }

    /** Velocidade típica MEDIDA (mediana) de um modelo num modo; `undefined` sem medição. */
    velocidade(modelo: string, modo: ModoDeRaciocinio): { geracao?: number; leitura?: number; amostras: number } {
        const v = this.dados.velocidades[`${modelo}|${modo}`];
        return { geracao: v ? mediana(v.geracao) : undefined, leitura: v ? mediana(v.leitura) : undefined, amostras: v?.geracao.length ?? 0 };
    }

    /** A velocidade de leitura típica do modelo em cada modo em que ela já foi medida, qualquer que seja o modo. */
    leiturasMedidas(modelo: string): number[] {
        return Object.entries(this.dados.velocidades).filter(([chave]) => chave.startsWith(`${modelo}|`))
            .map(([, v]) => mediana(v.leitura)).filter((v): v is number => typeof v === 'number' && v > 0);
    }

    /** Orçamento-sombra em tokens de saída para modelo + modo + tipo; `null` sem amostra mínima de chamadas que concluíram. */
    orcamento(modelo: string, modo: ModoDeRaciocinio, tipo: string): { tokens: number; amostras: number } | null {
        const v = this.dados.saidas[`${modelo}|${modo}|${tipo}`] ?? [];
        if (v.length < AMOSTRA_MINIMA) return null;
        return { tokens: Math.ceil((percentil(v, 0.95) ?? 0) * FOLGA), amostras: v.length };
    }

    /**
     * Registra uma chamada e devolve a linha de sombra: o que um limite por TOKENS teria feito × o que o relógio fez. O
     * orçamento é consultado ANTES de incluir esta chamada (é o que estaria valendo no momento dela).
     */
    registrar(o: ObservacaoDeChamada): string {
        const orc = this.orcamento(o.modelo, o.modo, o.tipo);
        const chaveV = `${o.modelo}|${o.modo}`;
        const chaveT = `${o.modelo}|${o.modo}|${o.tipo}`;
        // Velocidades só de números do servidor (estimativa não entra na média de velocidade).
        if (o.fonte === 'servidor') {
            const v = (this.dados.velocidades[chaveV] ??= { geracao: [], leitura: [] });
            if (o.msGeracao && o.msGeracao > 0 && o.saidaTokens > 0) empurrar(v.geracao, o.saidaTokens / (o.msGeracao / 1000));
            const lidos = tokensDaLeituraAFrio(o);
            if (o.msLeitura && o.msLeitura > 0 && lidos > 0) empurrar(v.leitura, lidos / (o.msLeitura / 1000));
        }
        if (o.desfecho === 'concluiu') empurrar((this.dados.saidas[chaveT] ??= []), o.saidaTokens);
        const d = (this.dados.desfechos[chaveT] ??= {});
        d[o.desfecho] = (d[o.desfecho] ?? 0) + 1;
        this.salvar();

        const vel = this.velocidade(o.modelo, o.modo);
        const r = (x: number | undefined, casas = 0) => (x === undefined ? '?' : x.toFixed(casas));
        const teriaCortado = orc ? (o.saidaTokens > orc.tokens ? 'sim' : 'nao') : 'sem_historico';
        // Quanto tempo o orçamento em tokens daria a ESTE modelo (leitura + geração na velocidade medida).
        const tempoDoOrcamento = orc && vel.geracao ? Math.round(orc.tokens / vel.geracao + (vel.leitura ? o.entradaTokens / vel.leitura : 0)) : undefined;
        return [
            `modelo=${o.modelo}`, `modo=${o.modo}`, `tipo=${o.tipo}`, `desfecho=${o.desfecho}`, `fonte=${o.fonte}`,
            `tempos=${o.tempos ?? '?'}`, `entrada=${o.entradaTokens}`, `saida=${o.saidaTokens}`, `raciocinio≈${o.raciocinioTokens}`, `resposta≈${o.respostaTokens}`,
            `ms=${o.msTotal}`, `primeiro_token_ms=${r(o.msAtePrimeiroToken)}`,
            `geracao=${r(vel.geracao, 1)}tok/s`, `leitura=${r(vel.leitura)}tok/s`, `amostras_vel=${vel.amostras}`,
            `orcamento_tokens=${orc ? orc.tokens : 'sem_historico'}`, `amostras_orc=${orc?.amostras ?? 0}`,
            `teria_cortado_por_tokens=${teriaCortado}`, `relogio_cortou=${o.desfecho === 'cortada_pelo_relogio' ? 'sim' : 'nao'}`,
            `tempo_que_o_orcamento_daria_s=${r(tempoDoOrcamento)}`,
            ...camposDoCache(o),
        ].join(' ');
    }

    /** Fotografia para relatório e testes. */
    resumo(): Dados { return structuredClone(this.dados); }

    private salvar(): void {
        if (!this.arquivo) return;
        try {
            fs.mkdirSync(path.dirname(this.arquivo), { recursive: true });
            fs.writeFileSync(this.arquivo, JSON.stringify(this.dados));
        } catch { /* observabilidade nunca derruba a chamada */ }
    }
}

/** O que a observação precisa de uma tentativa (subconjunto de AttemptTelemetry, para o módulo ficar sem dependências). */
export interface TentativaObservada {
    provider?: string;
    model?: string;
    status?: string;
    durationMs?: number;
    chunks?: number;
    firstChunkMs?: number;
    thinkingChars?: number;
    contentChars?: number;
    doneReason?: string;
    promptTokens?: number;
    evalTokens?: number;
    promptEvalMs?: number;
    evalMs?: number;
    entradaEnviadaTokens?: number;
    entradaEmCacheTokens?: number;
}

/**
 * ADR-052 — os campos do cache de prefixo na linha `[TOKENS-SOMBRA]`, separados:
 * - `entrada_enviada`: o prompt inteiro, como o provedor contou (com o que veio do cache);
 * - `entrada_em_cache`: quanto dele o provedor diz ter lido do cache;
 * - `entrada_sem_cache`: a diferença — o que o servidor processou de novo;
 * - `cobrado`: nunca vem por chamada. Cache lido não é desconto garantido: o preço depende do provedor e do plano, e a
 *   cobrança de verdade só aparece no uso da conta (no Ollama Cloud, a API de uso: `cached_input_tokens`, `usage_usd`).
 * `?` = o provedor não informou. `cache_informado=sim` só quando vieram os dois números (enviado e em cache). Cache maior
 * que o enviado é inconsistência do provedor: registrada, sem conta.
 */
function camposDoCache(o: ObservacaoDeChamada): string[] {
    const enviada = o.entradaEnviada, emCache = o.entradaEmCache;
    const inconsistente = enviada !== undefined && emCache !== undefined && emCache > enviada;
    const semCache = enviada !== undefined && emCache !== undefined && !inconsistente ? enviada - emCache : undefined;
    // `sim` só com os dois números: sem o prompt inteiro, o que veio do cache não dá taxa nenhuma.
    const informado = emCache === undefined || enviada === undefined ? 'nao' : inconsistente ? 'inconsistente' : 'sim';
    return [
        `provedor=${o.provedor ?? '?'}`, `entrada_enviada=${enviada ?? '?'}`, `entrada_em_cache=${emCache ?? '?'}`,
        `entrada_sem_cache=${semCache ?? '?'}`, `cache_informado=${informado}`, 'cobrado=nao_informado_por_chamada',
    ];
}

/**
 * Os tokens de uma leitura A FRIO — a base da velocidade de leitura, que alimenta o prazo do primeiro pedaço (o pior caso: o
 * prompt inteiro lido do zero). Decisões da operadora (11/12/2026):
 * - Com tempos do servidor e o cache informado, só a chamada lida do zero (cache 0) dá amostra. Com cache, o tempo do servidor
 *   cobre só a parte não cacheada (Ollama: `prompt_eval_duration`; llama-server: `prompt_ms` sobre `prompt_n`): dividir o prompt
 *   inteiro por ele inflava a leitura (2.719 tokens em 148 ms ≈ 18 mil tok/s, com 2.711 do cache), e dividir só a parte lida
 *   a subestimava (8 tokens em 148 ms ≈ 54 tok/s: o tempo fixo de preparação domina), alongando sem teto o prazo de prompts
 *   grandes e atrasando a detecção de travamento.
 * - Sem a informação do cache, ou com tempos do cliente (a nuvem: relógio até o 1º token, com rede e fila): como antes.
 * 0 = a chamada não dá amostra de leitura.
 */
function tokensDaLeituraAFrio(o: ObservacaoDeChamada): number {
    if (o.tempos !== 'servidor' || o.entradaEmCache === undefined) return o.entradaTokens;
    return o.entradaEmCache === 0 ? (o.entradaEnviada ?? o.entradaTokens) : 0;
}

/** Tempos de leitura e geração: os do servidor quando ele informa; senão, os do relógio do cliente (declarados como tal). */
function temposDaChamada(t: TentativaObservada, msTotal: number): { msLeitura?: number; msGeracao?: number; tempos?: 'servidor' | 'cliente' } {
    if (t.evalMs !== undefined || t.promptEvalMs !== undefined) return { msLeitura: t.promptEvalMs, msGeracao: t.evalMs, tempos: 'servidor' };
    if (t.firstChunkMs !== undefined && msTotal > t.firstChunkMs) return { msLeitura: t.firstChunkMs, msGeracao: msTotal - t.firstChunkMs, tempos: 'cliente' };
    return {};
}

/**
 * Monta a observação de uma chamada a partir do que o provedor informou (números do servidor) ou, numa chamada cortada, do
 * que se contou (pedaços e caracteres — declarado como 'estimado'). Função pura.
 */
export function observacaoDaChamada(e: {
    modelo: string;
    modo: ModoDeRaciocinio;
    tipo: string;
    status: string;
    tentativa?: TentativaObservada;
    usage?: { prompt_tokens: number; completion_tokens: number };
    charsDeEntrada: number;
    msTotal: number;
    canceladaPeloUsuario: boolean;
}): ObservacaoDeChamada {
    const t = e.tentativa ?? {};
    const doServidor = (t.evalTokens ?? e.usage?.completion_tokens) !== undefined && (t.evalTokens ?? e.usage?.completion_tokens)! > 0;
    const saida = doServidor ? (t.evalTokens ?? e.usage?.completion_tokens ?? 0) : (t.chunks ?? 0);
    const entrada = (t.promptTokens ?? e.usage?.prompt_tokens) || Math.round(e.charsDeEntrada / CHARS_POR_TOKEN_PTBR);
    const cR = t.thinkingChars ?? 0, cC = t.contentChars ?? 0;
    const raciocinio = cR + cC > 0 ? Math.round(saida * (cR / (cR + cC))) : 0;
    const desfecho: DesfechoDaChamada =
        e.status === 'success' ? (t.doneReason === 'length' ? 'limite_de_tokens' : 'concluiu')
        : e.canceladaPeloUsuario ? 'cancelada'
        : (e.status === 'timeout' || e.status === 'cancelled') ? 'cortada_pelo_relogio'
        : 'erro';
    return {
        modelo: t.model || e.modelo, modo: e.modo, tipo: e.tipo,
        entradaTokens: entrada, saidaTokens: saida, raciocinioTokens: raciocinio, respostaTokens: saida - raciocinio,
        ...temposDaChamada(t, e.msTotal),
        msTotal: e.msTotal, msAtePrimeiroToken: t.firstChunkMs,
        desfecho, fonte: doServidor ? 'servidor' : 'estimado',
        provedor: t.provider, entradaEnviada: t.entradaEnviadaTokens, entradaEmCache: t.entradaEmCacheTokens,
    };
}

/** O medidor do processo (persistido em data/ no boot, como o perfil do juiz). */
export const medidorDoProcesso = new MedidorDeTrabalho();
