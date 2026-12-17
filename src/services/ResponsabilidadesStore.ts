/**
 * ResponsabilidadesStore — dados persistentes das responsabilidades delegadas (ADR-056, seção 3; sprint RD-1).
 *
 * Três tabelas no banco principal:
 *   - `responsabilidades`: o que foi delegado, com especificação versionada, estado e contadores;
 *   - `vigia_fontes`: uma linha por consulta distinta, compartilhada entre responsabilidades (o relógio de cada fonte
 *     será uma tarefa do agendador, na RD-2);
 *   - `vigia_ocorrencias`: cada mudança que passou do nível 0 — histórico, deduplicação e fila ao mesmo tempo.
 *
 * Mudanças de ciclo de vida vão para o `owner_audit_log` (pela função `auditar` injetada), como as outras decisões do
 * dono. Nenhuma lógica de disparo, de modelo ou de entrega mora aqui: só dados e a máquina de estados.
 */
import Database from 'better-sqlite3';
import { createLogger } from '../shared/AppLogger';
import { Condicao, Item, ItemVisto, hashEstavel, lerCampo, validarCondicao } from './avaliadorDaCondicao';

const log = createLogger('Responsabilidades');

// ── Tipos ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type EstadoDaResponsabilidade = 'proposta' | 'ativa' | 'pausada' | 'suspensa' | 'concluida' | 'cancelada';
export const ESTADOS_FINAIS: ReadonlySet<EstadoDaResponsabilidade> = new Set(['concluida', 'cancelada']);

export type Transicao = 'ativar' | 'pausar' | 'retomar' | 'suspender' | 'concluir' | 'cancelar';

export type Prioridade = 'CRITICO' | 'ALTO' | 'MEDIO' | 'BAIXO';
export const PRIORIDADES: readonly Prioridade[] = ['CRITICO', 'ALTO', 'MEDIO', 'BAIXO'];

/** Modo de decisão do dono no momento da ação (`OperationalMode`: safe, developer, god). */
export type ModoDoDono = 'safe' | 'developer' | 'god';

export interface RegraDaResponsabilidade {
    /** Identificador estável dentro da responsabilidade ("R1"), citado na explicação. */
    id: string;
    /** Fonte a que a regra se aplica. */
    fonteId: number;
    condicao: Condicao;
    /** Prioridade base, gravada na criação (ADR seção 7). */
    prioridade: Prioridade;
    /** Faixa em que o nível 1 pode mover a prioridade (D17). Sem faixa, a prioridade é fixa. */
    faixa?: { min: Prioridade; max: Prioridade };
    /** Pergunta para o nível 1, quando a condição objetiva não basta. */
    perguntaN1?: string;
}

export type EscopoDeAcao =
    | { tipo: 'avisar' }
    | { tipo: 'perguntar' }
    /** Ações declaradas com argumentos fixos (ADR seção 10). A forma de cada ação é conferida na RD-7. */
    | { tipo: 'acoes'; acoes: Array<{ ferramenta: string; argumentos: Record<string, unknown> }> };

export type Encerramento =
    | { tipo: 'primeiro_achado' }
    | { tipo: 'ate_data'; data: string }
    | { tipo: 'apos_avisos'; avisos: number }
    | { tipo: 'ate_cancelar' };

export interface EspecificacaoDaResponsabilidade {
    /** Fontes da responsabilidade, cada uma com o intervalo desejado em segundos. */
    fontes: Array<{ fonteId: number; intervaloSegundos: number }>;
    regras: RegraDaResponsabilidade[];
    escopo: EscopoDeAcao;
    encerramento: Encerramento;
    entrega: {
        /** Canal escolhido (ADR-049) ou ausente para seguir o aviso do dono. */
        canal?: string;
        conversa?: string;
        /** Avisar quando a condição deixa de valer (D15). Escolhido na criação. */
        avisarVoltaAoNormal: boolean;
    };
    /** Limites. Ausente = sem limite declarado (os valores são do dono; o código não tem padrão). */
    limites?: { avisosPorHora?: number; tokensPorDia?: number };
    /** Silêncios (regras estruturadas). Aplicados a partir da RD-5. */
    silencios?: Array<{ chave?: string; campo?: string; valor?: string | number | boolean; ate?: string }>;
}

export interface Responsabilidade {
    id: number;
    titulo: string;
    objetivo: string;
    conversaOrigem: string;
    canalOrigem: string;
    modoNaCriacao: ModoDoDono;
    especificacao: EspecificacaoDaResponsabilidade;
    versao: number;
    estado: EstadoDaResponsabilidade;
    motivoDoEstado: string | null;
    estadoDesde: string;
    cegaDesde: string | null;
    contadores: Record<string, number | string>;
    ultimaRodada: string | null;
    ultimoAviso: string | null;
    criadaEm: string;
    atualizadaEm: string;
    encerradaEm: string | null;
    /**
     * Versão da especificação que o dono aprovou explicitamente (D1, no SAFE), ou `null`. Vale só enquanto for igual a
     * `versao`: especificação nova (ex.: comando trocado) precisa de aprovação nova. É o que deixa a fonte rodar um
     * comando que o modo atual não aprovaria sozinho (ADR seção 10).
     */
    aprovadaNaVersao: number | null;
}

/**
 * Resultados da consulta que a responsabilidade declara como OBSERVAÇÃO, e não como falha da fonte (ADR seção 8, item 2):
 * "o serviço respondeu 503" ou "não respondeu" pode ser exatamente o que ela vigia. O que não está aqui é falha.
 */
export interface ObservacaoDeclarada {
    statusHttp?: number[];
    codigosDeSaida?: number[];
    /** Sem resposta: prazo esgotado ou erro de rede (conexão recusada, DNS...). */
    semResposta?: boolean;
}

interface BaseDaFonte {
    campoChave: string;
    caminhoDosItens?: string;
    /**
     * Campos fixos acrescentados a todo item desta fonte (o declarado vale sobre o que a saída trouxer). Identificam o
     * item quando a resposta não o identifica, e são o item inteiro de uma observação sem corpo (`observacao`).
     */
    camposFixos?: Record<string, unknown>;
    observacao?: ObservacaoDeclarada;
    /** Códigos que, além de HTTP 401/403, a responsabilidade declara como credencial recusada (ADR seção 8, item 3). */
    credencial?: { statusHttp?: number[]; codigosDeSaida?: number[] };
}

export type DefinicaoDaFonte =
    | (BaseDaFonte & { tipo: 'ferramenta'; ferramenta: string; argumentos: Record<string, unknown> })
    | (BaseDaFonte & { tipo: 'comando'; comando: string; shell?: string; host?: string });

export type EstadoDoDisjuntor = 'CLOSED' | 'OPEN' | 'HALF_OPEN' | 'credencial_invalida';

export type ClasseDaFalha = 'transitoria' | 'credencial' | 'indeterminada';

/** A falha em curso da fonte: desde quando, de que classe e o último motivo. `null` quando a fonte está bem. */
export interface FalhaAtualDaFonte {
    classe: ClasseDaFalha;
    motivo: string;
    desde: string;
    ultimaEm: string;
    /** Rodadas com falha desde `desde` (o contador do disjuntor zera no primeiro sucesso; este, só na volta). */
    falhas: number;
}

export interface VigiaFonte {
    id: number;
    chave: string;
    definicao: DefinicaoDaFonte;
    tarefaDoAgendadorId: number | null;
    ultimaObservacao: unknown;
    vistos: Record<string, ItemVisto>;
    /** A fonte já fez a primeira rodada? Na primeira, só grava o que viu (ADR seção 4). */
    jaObservada: boolean;
    ultimoSucesso: string | null;
    estadoDoDisjuntor: EstadoDoDisjuntor;
    falhasSeguidas: number;
    /** Sucessos seguidos desde a última falha (dois fecham o disjuntor aberto, D4). */
    sucessosSeguidos: number;
    falhaAtual: FalhaAtualDaFonte | null;
    proximaTentativa: string | null;
    criadaEm: string;
}

export type ResultadoDaOcorrencia =
    | 'pendente' | 'avisada' | 'agrupada' | 'no_resumo' | 'silenciada' | 'repetida' | 'sem_relevancia' | 'perdida_por_falha';

/**
 * O que a ocorrência registra: a condição de uma regra, a falha da fonte (o disjuntor abriu ou a credencial foi
 * recusada) ou a volta da fonte (ADR seção 8, item 7).
 */
export type TipoDaOcorrencia = 'condicao' | 'falha_da_fonte' | 'volta_da_fonte';

export interface NovaOcorrencia {
    /** Padrão: `condicao`. */
    tipo?: TipoDaOcorrencia;
    responsabilidadeId: number;
    fonteId: number;
    consultadaEm: string;
    chaveDoItem: string;
    camposObservados: Record<string, unknown>;
    /** A regra inteira no momento, para a explicação não depender da versão atual. `null` na falha e na volta da fonte. */
    regra: RegraDaResponsabilidade | null;
    comparacoes: unknown[];
    prioridade: Prioridade;
    origemDaPrioridade: string;
    /** Chave de deduplicação: a mesma não abre duas ocorrências enquanto uma estiver aberta. */
    chave: string;
    cruzamento?: unknown;
    resultado?: ResultadoDaOcorrencia;
}

export interface Ocorrencia extends Omit<NovaOcorrencia, 'resultado' | 'tipo'> {
    id: number;
    tipo: TipoDaOcorrencia;
    versaoDaEspecificacao: number;
    vereditoN1: unknown;
    entrega: unknown;
    supressoes: unknown;
    resultado: ResultadoDaOcorrencia;
    criadaEm: string;
    encerradaEm: string | null;
}

// ── Máquina de estados (pura) ────────────────────────────────────────────────────────────────────────────────────────

export interface ContextoDaTransicao {
    /** Modo do dono no momento (D1: no SAFE, ativar exige aprovação do dono). */
    modo: ModoDoDono;
    aprovadoPeloDono?: boolean;
}

const TRANSICOES: Record<Transicao, { de: EstadoDaResponsabilidade[]; para: EstadoDaResponsabilidade }> = {
    ativar:    { de: ['proposta'], para: 'ativa' },
    pausar:    { de: ['ativa'], para: 'pausada' },
    retomar:   { de: ['pausada', 'suspensa'], para: 'ativa' },
    suspender: { de: ['ativa'], para: 'suspensa' },
    concluir:  { de: ['ativa'], para: 'concluida' },
    cancelar:  { de: ['proposta', 'ativa', 'pausada', 'suspensa'], para: 'cancelada' },
};

export type ResultadoDaTransicao = { ok: true; novo: EstadoDaResponsabilidade } | { ok: false; motivo: string };

/** Decide se a transição é permitida. Pura: não lê nem grava nada. */
export function decidirTransicao(atual: EstadoDaResponsabilidade, transicao: Transicao, ctx: ContextoDaTransicao): ResultadoDaTransicao {
    const regra = TRANSICOES[transicao];
    if (!regra) return { ok: false, motivo: `transição desconhecida: ${String(transicao)}` };
    if (ESTADOS_FINAIS.has(atual)) return { ok: false, motivo: `a responsabilidade está ${atual}; estado final não muda` };
    if (!regra.de.includes(atual)) {
        return { ok: false, motivo: `"${transicao}" vale a partir de ${regra.de.join(' ou ')}; o estado atual é ${atual}` };
    }
    if (transicao === 'ativar' && ctx.modo === 'safe' && !ctx.aprovadoPeloDono) {
        return { ok: false, motivo: 'no modo SAFE, ativar uma responsabilidade exige a aprovação do dono (ADR-056, D1)' };
    }
    return { ok: true, novo: regra.para };
}

// ── Intervalos e ferramentas aceitos como fonte ──

/**
 * Intervalos que o relógio do agendador representa exatamente (cron de cinco campos): divisores de 60 minutos e de
 * 24 horas. Outro valor é recusado com a lista, em vez de arredondado (NUNCA_ADIVINHAR). Decisão técnica da RD-2.
 */
export const INTERVALOS_ACEITOS_S: readonly number[] = [
    60, 120, 180, 240, 300, 360, 600, 720, 900, 1200, 1800,
    3600, 7200, 10800, 14400, 21600, 28800, 43200, 86400,
];

/**
 * Ferramentas que servem de fonte, e a condição de cada uma (ADR seção 4: determinísticas, argumentos fixos). A lista
 * cresce por sprint: `weather` entra na RD-9, com a previsão por hora e por coordenada.
 */
const FERRAMENTAS_DE_FONTE: Record<string, (argumentos: Record<string, unknown>) => string | null> = {
    api_request: a => String(a.method ?? '').toUpperCase() === 'GET' ? null : 'fonte.argumentos.method: só GET (fonte só lê)',
};

// ── Chave da fonte e validação da especificação ──────────────────────────────────────────────────────────────────────

/** Chave estável da fonte: a mesma consulta, escrita com as chaves em outra ordem, dá a mesma chave. */
export function chaveDaFonte(def: DefinicaoDaFonte): string {
    if (def.tipo === 'ferramenta') {
        return `ferramenta:${def.ferramenta}:${hashEstavel({ argumentos: def.argumentos, ...comoSeLe(def) })}`;
    }
    return `comando:${hashEstavel({ comando: def.comando.trim(), shell: def.shell, host: def.host, ...comoSeLe(def) })}`;
}

/**
 * O que muda a leitura da saída entra na chave: duas responsabilidades que leem o mesmo resultado de jeitos diferentes
 * (uma chama 503 de observação, a outra de falha) não podem dividir a mesma fonte. Campo ausente some do JSON estável,
 * então a chave de uma fonte criada antes da RD-3 não muda.
 */
function comoSeLe(def: BaseDaFonte): Record<string, unknown> {
    return {
        campoChave: def.campoChave, caminhoDosItens: def.caminhoDosItens, camposFixos: def.camposFixos,
        observacao: def.observacao, credencial: def.credencial,
    };
}

function listaDeInteiros(v: unknown): boolean {
    return Array.isArray(v) && v.length > 0 && v.every(n => Number.isInteger(n));
}

function validarLeitura(d: Record<string, unknown>): string | null {
    if (d.camposFixos !== undefined && (!d.camposFixos || typeof d.camposFixos !== 'object' || Array.isArray(d.camposFixos))) {
        return 'fonte.camposFixos: objeto';
    }
    if (d.observacao !== undefined) {
        const o = d.observacao as Record<string, unknown> | null;
        if (!o || typeof o !== 'object' || Array.isArray(o)) return 'fonte.observacao: objeto';
        if (o.statusHttp !== undefined && !listaDeInteiros(o.statusHttp)) return 'fonte.observacao.statusHttp: lista de inteiros';
        if (o.codigosDeSaida !== undefined && !listaDeInteiros(o.codigosDeSaida)) return 'fonte.observacao.codigosDeSaida: lista de inteiros';
        if (o.semResposta !== undefined && typeof o.semResposta !== 'boolean') return 'fonte.observacao.semResposta: true ou false';
        if (o.statusHttp === undefined && o.codigosDeSaida === undefined && o.semResposta !== true) {
            return 'fonte.observacao: declare pelo menos um de statusHttp, codigosDeSaida ou semResposta';
        }
        // A observação sem corpo vira o item feito dos campos fixos: sem a chave neles, não haveria item para comparar.
        const fixos = (d.camposFixos ?? {}) as Item;
        if (typeof d.campoChave === 'string' && lerCampo(fixos, d.campoChave) === undefined) {
            return `fonte.camposFixos: com observação declarada, precisa trazer o campo-chave "${d.campoChave}" (identifica o item observado)`;
        }
    }
    if (d.credencial !== undefined) {
        const c = d.credencial as Record<string, unknown> | null;
        if (!c || typeof c !== 'object' || Array.isArray(c)) return 'fonte.credencial: objeto';
        if (c.statusHttp !== undefined && !listaDeInteiros(c.statusHttp)) return 'fonte.credencial.statusHttp: lista de inteiros';
        if (c.codigosDeSaida !== undefined && !listaDeInteiros(c.codigosDeSaida)) return 'fonte.credencial.codigosDeSaida: lista de inteiros';
    }
    const o = (d.observacao ?? {}) as ObservacaoDeclarada;
    const c = (d.credencial ?? {}) as { statusHttp?: number[]; codigosDeSaida?: number[] };
    const nosDois = [...(o.statusHttp ?? []).filter(n => [401, 403, ...(c.statusHttp ?? [])].includes(n)).map(n => `HTTP ${n}`),
        ...(o.codigosDeSaida ?? []).filter(n => (c.codigosDeSaida ?? []).includes(n)).map(n => `código ${n}`)];
    if (nosDois.length) return `fonte: ${nosDois.join(', ')} declarado ao mesmo tempo como observação e como credencial`;
    return null;
}

function validarDefinicaoDaFonte(def: unknown): string | null {
    if (!def || typeof def !== 'object') return 'fonte: precisa ser um objeto';
    const d = def as Record<string, unknown>;
    if (typeof d.campoChave !== 'string' || !d.campoChave) return 'fonte.campoChave: obrigatório (o campo que identifica cada item)';
    const erroDeLeitura = validarLeitura(d);
    if (erroDeLeitura) return erroDeLeitura;
    if (d.tipo === 'ferramenta') {
        if (typeof d.ferramenta !== 'string' || !d.ferramenta) return 'fonte.ferramenta: obrigatório';
        if (!d.argumentos || typeof d.argumentos !== 'object' || Array.isArray(d.argumentos)) return 'fonte.argumentos: objeto';
        const condicao = FERRAMENTAS_DE_FONTE[d.ferramenta];
        if (!condicao) return `fonte.ferramenta: "${d.ferramenta}" não serve de fonte; aceitas: ${Object.keys(FERRAMENTAS_DE_FONTE).join(', ')}`;
        return condicao(d.argumentos as Record<string, unknown>);
    }
    if (d.tipo === 'comando') return typeof d.comando === 'string' && d.comando.trim() ? null : 'fonte.comando: obrigatório';
    return 'fonte.tipo: ferramenta ou comando';
}

/** Confere a forma da especificação. Devolve o primeiro erro, ou `null`. Não inventa valor para o que falta. */
export function validarEspecificacao(e: unknown): string | null {
    if (!e || typeof e !== 'object') return 'especificacao: precisa ser um objeto';
    const s = e as Partial<EspecificacaoDaResponsabilidade>;
    if (!Array.isArray(s.fontes) || s.fontes.length === 0) return 'fontes: pelo menos uma';
    for (const [i, f] of s.fontes.entries()) {
        if (!Number.isInteger(f?.fonteId)) return `fontes[${i}].fonteId: inteiro`;
        if (typeof f.intervaloSegundos !== 'number' || !(f.intervaloSegundos > 0)) return `fontes[${i}].intervaloSegundos: número positivo, escolhido pelo dono`;
        if (!INTERVALOS_ACEITOS_S.includes(f.intervaloSegundos)) {
            return `fontes[${i}].intervaloSegundos: ${f.intervaloSegundos} não é aceito pelo relógio do agendador; aceitos (s): ${INTERVALOS_ACEITOS_S.join(', ')}`;
        }
    }
    const ids = new Set(s.fontes.map(f => f.fonteId));
    if (!Array.isArray(s.regras) || s.regras.length === 0) return 'regras: pelo menos uma';
    const regrasVistas = new Set<string>();
    for (const [i, r] of s.regras.entries()) {
        if (typeof r?.id !== 'string' || !r.id) return `regras[${i}].id: obrigatório`;
        if (regrasVistas.has(r.id)) return `regras[${i}].id: "${r.id}" repetido`;
        regrasVistas.add(r.id);
        if (!ids.has(r.fonteId)) return `regras[${i}].fonteId: ${r.fonteId} não está em fontes`;
        if (!PRIORIDADES.includes(r.prioridade)) return `regras[${i}].prioridade: ${PRIORIDADES.join(', ')}`;
        if (r.faixa) {
            if (!PRIORIDADES.includes(r.faixa.min) || !PRIORIDADES.includes(r.faixa.max)) return `regras[${i}].faixa: prioridades válidas`;
            const ordem = (p: Prioridade) => PRIORIDADES.indexOf(p);
            // PRIORIDADES vai da mais alta para a mais baixa: min é a mais baixa (índice maior).
            if (ordem(r.faixa.max) > ordem(r.faixa.min)) return `regras[${i}].faixa: max precisa ser igual ou mais alta que min`;
            if (ordem(r.prioridade) > ordem(r.faixa.min) || ordem(r.prioridade) < ordem(r.faixa.max)) return `regras[${i}].prioridade: fora da faixa`;
        }
        const erro = validarCondicao(r.condicao, `regras[${i}].condicao`);
        if (erro) return erro;
    }
    const esc = s.escopo as EscopoDeAcao | undefined;
    if (!esc || !['avisar', 'perguntar', 'acoes'].includes(esc.tipo)) return 'escopo.tipo: avisar, perguntar ou acoes';
    if (esc.tipo === 'acoes' && (!Array.isArray(esc.acoes) || esc.acoes.length === 0)) return 'escopo.acoes: pelo menos uma ação declarada';
    const enc = s.encerramento as Encerramento | undefined;
    if (!enc || !['primeiro_achado', 'ate_data', 'apos_avisos', 'ate_cancelar'].includes(enc.tipo)) return 'encerramento.tipo: primeiro_achado, ate_data, apos_avisos ou ate_cancelar';
    if (enc.tipo === 'ate_data' && Number.isNaN(Date.parse(enc.data))) return 'encerramento.data: data ISO';
    if (enc.tipo === 'apos_avisos' && !(Number.isInteger(enc.avisos) && enc.avisos > 0)) return 'encerramento.avisos: inteiro positivo';
    if (!s.entrega || typeof s.entrega.avisarVoltaAoNormal !== 'boolean') return 'entrega.avisarVoltaAoNormal: escolhido na criação (D15)';
    return null;
}

// ── Repositório ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface OpcoesDoRepositorio {
    /** Grava no `owner_audit_log`. Ausente: a mudança só vai para o log da aplicação. */
    auditar?: (valor: string, origem: string, bloqueado: boolean) => void;
    /** Relógio, para teste. */
    agora?: () => Date;
    /**
     * Chamado depois de toda mudança que pode mudar o relógio de uma fonte (estado ou especificação), com as fontes
     * afetadas. A RD-2 liga aqui a sincronização com o agendador, para nenhum chamador esquecer de fazê-la.
     */
    aoMudarFontes?: (fonteIds: number[]) => void;
}

interface LinhaResponsabilidade {
    id: number; titulo: string; objetivo: string; conversa_origem: string; canal_origem: string; modo_na_criacao: string;
    especificacao: string; versao: number; estado: string; motivo_do_estado: string | null; estado_desde: string;
    cega_desde: string | null; contadores: string; ultima_rodada: string | null; ultimo_aviso: string | null;
    criada_em: string; atualizada_em: string; encerrada_em: string | null; aprovada_na_versao: number | null;
}

interface LinhaFonte {
    id: number; chave: string; definicao: string; tarefa_do_agendador_id: number | null; ultima_observacao: string | null;
    vistos: string; ja_observada: number; ultimo_sucesso: string | null; estado_do_disjuntor: string;
    falhas_seguidas: number; sucessos_seguidos: number; falha_atual: string | null; proxima_tentativa: string | null; criada_em: string;
}

interface LinhaOcorrencia {
    id: number; responsabilidade_id: number; versao_da_especificacao: number; fonte_id: number; consultada_em: string;
    chave_do_item: string; campos_observados: string; regra: string; comparacoes: string; cruzamento: string | null;
    veredito_n1: string | null; prioridade: string; origem_da_prioridade: string; entrega: string | null;
    supressoes: string | null; resultado: string; tipo: string; chave: string; criada_em: string; encerrada_em: string | null;
}

function lerJson<T>(texto: string | null, padrao: T): T {
    if (texto === null || texto === undefined) return padrao;
    try { return JSON.parse(texto) as T; } catch { return padrao; }
}

export class ResponsabilidadesStore {
    private readonly agora: () => Date;

    constructor(private readonly db: Database.Database, private readonly opcoes: OpcoesDoRepositorio = {}) {
        this.agora = opcoes.agora ?? (() => new Date());
        this.criarTabelas();
    }

    private iso(): string { return this.agora().toISOString(); }

    private criarTabelas(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS responsabilidades (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                titulo TEXT NOT NULL,
                objetivo TEXT NOT NULL,
                conversa_origem TEXT NOT NULL,
                canal_origem TEXT NOT NULL,
                modo_na_criacao TEXT NOT NULL,
                especificacao TEXT NOT NULL,
                versao INTEGER NOT NULL DEFAULT 1,
                estado TEXT NOT NULL DEFAULT 'proposta',
                motivo_do_estado TEXT,
                estado_desde TEXT NOT NULL,
                cega_desde TEXT,
                contadores TEXT NOT NULL DEFAULT '{}',
                ultima_rodada TEXT,
                ultimo_aviso TEXT,
                criada_em TEXT NOT NULL,
                atualizada_em TEXT NOT NULL,
                encerrada_em TEXT,
                aprovada_na_versao INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_responsabilidades_estado ON responsabilidades(estado);

            CREATE TABLE IF NOT EXISTS vigia_fontes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chave TEXT NOT NULL UNIQUE,
                definicao TEXT NOT NULL,
                tarefa_do_agendador_id INTEGER,
                ultima_observacao TEXT,
                vistos TEXT NOT NULL DEFAULT '{}',
                ja_observada INTEGER NOT NULL DEFAULT 0,
                ultimo_sucesso TEXT,
                estado_do_disjuntor TEXT NOT NULL DEFAULT 'CLOSED',
                falhas_seguidas INTEGER NOT NULL DEFAULT 0,
                sucessos_seguidos INTEGER NOT NULL DEFAULT 0,
                falha_atual TEXT,
                proxima_tentativa TEXT,
                criada_em TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS vigia_ocorrencias (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                responsabilidade_id INTEGER NOT NULL,
                versao_da_especificacao INTEGER NOT NULL,
                fonte_id INTEGER NOT NULL,
                consultada_em TEXT NOT NULL,
                chave_do_item TEXT NOT NULL,
                campos_observados TEXT NOT NULL,
                regra TEXT NOT NULL,
                comparacoes TEXT NOT NULL,
                cruzamento TEXT,
                veredito_n1 TEXT,
                prioridade TEXT NOT NULL,
                origem_da_prioridade TEXT NOT NULL,
                entrega TEXT,
                supressoes TEXT,
                resultado TEXT NOT NULL DEFAULT 'pendente',
                tipo TEXT NOT NULL DEFAULT 'condicao',
                chave TEXT NOT NULL,
                criada_em TEXT NOT NULL,
                encerrada_em TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_vigia_ocorrencias_resp ON vigia_ocorrencias(responsabilidade_id, criada_em);
            CREATE INDEX IF NOT EXISTS idx_vigia_ocorrencias_resultado ON vigia_ocorrencias(resultado);
            -- Deduplicação por episódio: a mesma chave não abre duas ocorrências enquanto uma estiver aberta.
            CREATE UNIQUE INDEX IF NOT EXISTS idx_vigia_ocorrencias_aberta
                ON vigia_ocorrencias(responsabilidade_id, chave) WHERE encerrada_em IS NULL;
        `);
        // RD-2: coluna nova num banco criado pela RD-1. Já existe → nada a fazer.
        const colunas = (this.db.prepare('PRAGMA table_info(responsabilidades)').all() as Array<{ name: string }>).map(c => c.name);
        if (!colunas.includes('aprovada_na_versao')) this.db.exec('ALTER TABLE responsabilidades ADD COLUMN aprovada_na_versao INTEGER');
        // RD-3: disjuntor com os sucessos seguidos e a falha em curso; tipo da ocorrência (condição, falha, volta).
        const colunasDaFonte = (this.db.prepare('PRAGMA table_info(vigia_fontes)').all() as Array<{ name: string }>).map(c => c.name);
        if (!colunasDaFonte.includes('sucessos_seguidos')) this.db.exec('ALTER TABLE vigia_fontes ADD COLUMN sucessos_seguidos INTEGER NOT NULL DEFAULT 0');
        if (!colunasDaFonte.includes('falha_atual')) this.db.exec('ALTER TABLE vigia_fontes ADD COLUMN falha_atual TEXT');
        const colunasDaOcorrencia = (this.db.prepare('PRAGMA table_info(vigia_ocorrencias)').all() as Array<{ name: string }>).map(c => c.name);
        if (!colunasDaOcorrencia.includes('tipo')) this.db.exec("ALTER TABLE vigia_ocorrencias ADD COLUMN tipo TEXT NOT NULL DEFAULT 'condicao'");
    }

    /** Roda `fn` numa transação: tudo ou nada (uma rodada grava ocorrências e o último visto juntos). */
    emTransacao<T>(fn: () => T): T {
        return this.db.transaction(fn)();
    }

    private avisarFontes(fonteIds: number[]): void {
        const unicas = [...new Set(fonteIds)];
        if (unicas.length === 0 || !this.opcoes.aoMudarFontes) return;
        try { this.opcoes.aoMudarFontes(unicas); } catch (err) { log.error(`[RESPONSABILIDADE] sincronizar fontes ${unicas.join(',')} falhou: ${String(err)}`); }
    }

    private fontesDe(r: Responsabilidade | undefined): number[] {
        return r?.especificacao?.fontes?.map(f => f.fonteId) ?? [];
    }

    private registrar(acao: string, dados: Record<string, unknown>, origem: string, bloqueado = false): void {
        const valor = JSON.stringify({ acao, ...dados });
        log.info(`[RESPONSABILIDADE] ${valor} (origem: ${origem})`);
        try { this.opcoes.auditar?.(valor, origem, bloqueado); } catch (err) { log.warn(`[RESPONSABILIDADE] auditoria não gravada: ${String(err)}`); }
    }

    // ── Fontes ──

    /** Devolve a fonte com esta definição, criando-a se não existir. Duas responsabilidades com a mesma consulta dividem a linha. */
    obterOuCriarFonte(definicao: DefinicaoDaFonte): VigiaFonte {
        const erro = validarDefinicaoDaFonte(definicao);
        if (erro) throw new Error(erro);
        const chave = chaveDaFonte(definicao);
        const existente = this.db.prepare('SELECT * FROM vigia_fontes WHERE chave = ?').get(chave) as LinhaFonte | undefined;
        if (existente) return this.paraFonte(existente);
        const r = this.db.prepare('INSERT INTO vigia_fontes (chave, definicao, criada_em) VALUES (?, ?, ?)')
            .run(chave, JSON.stringify(definicao), this.iso());
        return this.obterFonte(Number(r.lastInsertRowid))!;
    }

    obterFonte(id: number): VigiaFonte | undefined {
        const l = this.db.prepare('SELECT * FROM vigia_fontes WHERE id = ?').get(id) as LinhaFonte | undefined;
        return l ? this.paraFonte(l) : undefined;
    }

    /** Grava o resultado de uma rodada bem-sucedida: o novo "último visto" e a observação. */
    gravarObservacao(fonteId: number, vistos: Record<string, ItemVisto>, ultimaObservacao: unknown): void {
        const agora = this.iso();
        this.db.prepare(`UPDATE vigia_fontes SET vistos = ?, ultima_observacao = ?, ja_observada = 1, ultimo_sucesso = ?
            WHERE id = ?`).run(JSON.stringify(vistos), JSON.stringify(ultimaObservacao ?? null), agora, fonteId);
    }

    /** Liga a fonte à tarefa do agendador que serve de relógio (ou desliga, com `null`). */
    definirTarefaDaFonte(fonteId: number, tarefaId: number | null): void {
        this.db.prepare('UPDATE vigia_fontes SET tarefa_do_agendador_id = ? WHERE id = ?').run(tarefaId, fonteId);
    }

    /** Fontes com pelo menos uma responsabilidade em estado não final (as que podem precisar de relógio). */
    fontesEmUso(): number[] {
        const linhas = this.db.prepare(`
            SELECT DISTINCT json_extract(f.value, '$.fonteId') AS id
            FROM responsabilidades r, json_each(r.especificacao, '$.fontes') f
            WHERE r.estado NOT IN ('concluida', 'cancelada')`).all() as Array<{ id: number }>;
        const comTarefa = this.db.prepare('SELECT id FROM vigia_fontes WHERE tarefa_do_agendador_id IS NOT NULL').all() as Array<{ id: number }>;
        return [...new Set([...linhas.map(l => l.id), ...comTarefa.map(l => l.id)])].sort((a, b) => a - b);
    }

    /** Grava o disjuntor da fonte e a falha em curso (ADR seção 8, item 5: o estado sobrevive ao reinício). */
    gravarDisjuntor(fonteId: number, d: { estado: EstadoDoDisjuntor; falhasSeguidas: number; sucessosSeguidos: number; falhaAtual: FalhaAtualDaFonte | null }): void {
        this.db.prepare(`UPDATE vigia_fontes SET estado_do_disjuntor = ?, falhas_seguidas = ?, sucessos_seguidos = ?, falha_atual = ?
            WHERE id = ?`).run(d.estado, d.falhasSeguidas, d.sucessosSeguidos, d.falhaAtual ? JSON.stringify(d.falhaAtual) : null, fonteId);
    }

    /**
     * "Cega desde" (ADR seção 8, item 1). Com uma data, marca só quem ainda não estava cega (a primeira falha é o
     * começo); com `null`, limpa.
     */
    marcarCegueira(responsabilidadeIds: number[], desde: string | null): void {
        const stmt = desde === null
            ? this.db.prepare('UPDATE responsabilidades SET cega_desde = NULL WHERE id = ?')
            : this.db.prepare('UPDATE responsabilidades SET cega_desde = COALESCE(cega_desde, ?) WHERE id = ?');
        for (const id of responsabilidadeIds) {
            if (desde === null) stmt.run(id); else stmt.run(desde, id);
        }
    }

    /**
     * O dono pede para tentar de novo a fonte parada por credencial recusada (ADR seção 8, item 6). O disjuntor vai para
     * meio-aberto: a próxima rodada consulta, e a volta segue a regra dos dois sucessos (D4). Auditado.
     */
    liberarCredencialDaFonte(fonteId: number, origem: string): { ok: true } | { ok: false; motivo: string } {
        const fonte = this.obterFonte(fonteId);
        if (!fonte) return { ok: false, motivo: `fonte ${fonteId} não existe` };
        if (fonte.estadoDoDisjuntor !== 'credencial_invalida') {
            return { ok: false, motivo: `a fonte ${fonteId} não está parada por credencial (disjuntor: ${fonte.estadoDoDisjuntor})` };
        }
        this.db.prepare(`UPDATE vigia_fontes SET estado_do_disjuntor = 'HALF_OPEN', sucessos_seguidos = 0 WHERE id = ?`).run(fonteId);
        this.registrar('credencial_liberada', { fonteId }, origem);
        this.avisarFontes([fonteId]);
        return { ok: true };
    }

    /** Ocorrências abertas de uma fonte com esta chave, de qualquer responsabilidade (a falha da fonte é de todas). */
    ocorrenciasAbertasDaFonte(fonteId: number, chave: string): Ocorrencia[] {
        const linhas = this.db.prepare(`SELECT * FROM vigia_ocorrencias WHERE fonte_id = ? AND chave = ? AND encerrada_em IS NULL
            ORDER BY id`).all(fonteId, chave) as LinhaOcorrencia[];
        return linhas.map(l => this.paraOcorrencia(l));
    }

    /** Marca a última rodada que avaliou estas responsabilidades. */
    registrarRodada(responsabilidadeIds: number[], quando: string): void {
        const stmt = this.db.prepare('UPDATE responsabilidades SET ultima_rodada = ? WHERE id = ?');
        for (const id of responsabilidadeIds) stmt.run(quando, id);
    }

    /** Responsabilidades ligadas a esta fonte, filtradas por estado. */
    responsabilidadesDaFonte(fonteId: number, estados: EstadoDaResponsabilidade[] = ['ativa']): Responsabilidade[] {
        const marcas = estados.map(() => '?').join(',');
        const linhas = this.db.prepare(`
            SELECT DISTINCT r.* FROM responsabilidades r, json_each(r.especificacao, '$.fontes') f
            WHERE json_extract(f.value, '$.fonteId') = ? AND r.estado IN (${marcas})
            ORDER BY r.id`).all(fonteId, ...estados) as LinhaResponsabilidade[];
        return linhas.map(l => this.paraResponsabilidade(l));
    }

    /** Menor intervalo pedido pelas responsabilidades ativas desta fonte, ou `null` se nenhuma ativa a usa. */
    intervaloDaFonte(fonteId: number): number | null {
        const l = this.db.prepare(`
            SELECT MIN(json_extract(f.value, '$.intervaloSegundos')) AS intervalo
            FROM responsabilidades r, json_each(r.especificacao, '$.fontes') f
            WHERE json_extract(f.value, '$.fonteId') = ? AND r.estado = 'ativa'`).get(fonteId) as { intervalo: number | null };
        return l.intervalo ?? null;
    }

    // ── Responsabilidades ──

    criarResponsabilidade(dados: {
        titulo: string; objetivo: string; conversaOrigem: string; canalOrigem: string;
        modoNaCriacao: ModoDoDono; especificacao: EspecificacaoDaResponsabilidade; origem: string;
    }): Responsabilidade {
        if (!dados.titulo.trim()) throw new Error('titulo: obrigatório');
        if (!dados.objetivo.trim()) throw new Error('objetivo: obrigatório (o pedido do dono, íntegro)');
        const erro = validarEspecificacao(dados.especificacao);
        if (erro) throw new Error(erro);
        for (const f of dados.especificacao.fontes) {
            if (!this.obterFonte(f.fonteId)) throw new Error(`fontes: a fonte ${f.fonteId} não existe`);
        }
        const agora = this.iso();
        const r = this.db.prepare(`
            INSERT INTO responsabilidades (titulo, objetivo, conversa_origem, canal_origem, modo_na_criacao, especificacao,
                versao, estado, estado_desde, criada_em, atualizada_em)
            VALUES (?, ?, ?, ?, ?, ?, 1, 'proposta', ?, ?, ?)`).run(
            dados.titulo.trim(), dados.objetivo, dados.conversaOrigem, dados.canalOrigem, dados.modoNaCriacao,
            JSON.stringify(dados.especificacao), agora, agora, agora);
        const id = Number(r.lastInsertRowid);
        this.registrar('criada', { id, titulo: dados.titulo.trim(), modo: dados.modoNaCriacao, versao: 1 }, dados.origem);
        return this.obter(id)!;
    }

    obter(id: number): Responsabilidade | undefined {
        const l = this.db.prepare('SELECT * FROM responsabilidades WHERE id = ?').get(id) as LinhaResponsabilidade | undefined;
        return l ? this.paraResponsabilidade(l) : undefined;
    }

    listar(filtro: { estados?: EstadoDaResponsabilidade[]; conversaOrigem?: string } = {}): Responsabilidade[] {
        const condicoes: string[] = [];
        const params: unknown[] = [];
        if (filtro.estados?.length) { condicoes.push(`estado IN (${filtro.estados.map(() => '?').join(',')})`); params.push(...filtro.estados); }
        if (filtro.conversaOrigem) { condicoes.push('conversa_origem = ?'); params.push(filtro.conversaOrigem); }
        const where = condicoes.length ? `WHERE ${condicoes.join(' AND ')}` : '';
        const linhas = this.db.prepare(`SELECT * FROM responsabilidades ${where} ORDER BY id`).all(...params) as LinhaResponsabilidade[];
        return linhas.map(l => this.paraResponsabilidade(l));
    }

    /** Aplica uma transição de estado, se permitida. Grava motivo, data e auditoria. */
    transicionar(id: number, transicao: Transicao, ctx: ContextoDaTransicao & { motivo?: string; origem: string }): ResultadoDaTransicao {
        const atual = this.obter(id);
        if (!atual) return { ok: false, motivo: `responsabilidade ${id} não existe` };
        const decisao = decidirTransicao(atual.estado, transicao, ctx);
        if (!decisao.ok) {
            this.registrar('transicao_recusada', { id, transicao, de: atual.estado, motivo: decisao.motivo, modo: ctx.modo }, ctx.origem, true);
            return decisao;
        }
        const agora = this.iso();
        // D1: a aprovação explícita do dono vale para a versão atual da especificação.
        const aprovadaNaVersao = transicao === 'ativar' && ctx.aprovadoPeloDono ? atual.versao : atual.aprovadaNaVersao;
        this.db.prepare(`UPDATE responsabilidades SET estado = ?, motivo_do_estado = ?, estado_desde = ?, atualizada_em = ?,
            encerrada_em = CASE WHEN ? IN ('concluida','cancelada') THEN ? ELSE encerrada_em END, aprovada_na_versao = ? WHERE id = ?`)
            .run(decisao.novo, ctx.motivo ?? null, agora, agora, decisao.novo, agora, aprovadaNaVersao, id);
        this.registrar('transicao', { id, transicao, de: atual.estado, para: decisao.novo, motivo: ctx.motivo ?? null, modo: ctx.modo, aprovadoPeloDono: !!ctx.aprovadoPeloDono }, ctx.origem);
        this.avisarFontes(this.fontesDe(atual));
        return decisao;
    }

    /** Grava uma versão nova da especificação. Estado final não muda; a versão anterior fica nas ocorrências que a citam. */
    atualizarEspecificacao(id: number, especificacao: EspecificacaoDaResponsabilidade, origem: string): { ok: true; versao: number } | { ok: false; motivo: string } {
        const atual = this.obter(id);
        if (!atual) return { ok: false, motivo: `responsabilidade ${id} não existe` };
        if (ESTADOS_FINAIS.has(atual.estado)) return { ok: false, motivo: `a responsabilidade está ${atual.estado}; estado final não muda` };
        const erro = validarEspecificacao(especificacao);
        if (erro) return { ok: false, motivo: erro };
        for (const f of especificacao.fontes) {
            if (!this.obterFonte(f.fonteId)) return { ok: false, motivo: `fontes: a fonte ${f.fonteId} não existe` };
        }
        const versao = atual.versao + 1;
        this.db.prepare('UPDATE responsabilidades SET especificacao = ?, versao = ?, atualizada_em = ? WHERE id = ?')
            .run(JSON.stringify(especificacao), versao, this.iso(), id);
        this.registrar('especificacao', { id, versao, anterior: atual.versao }, origem);
        this.avisarFontes([...this.fontesDe(atual), ...especificacao.fontes.map(f => f.fonteId)]);
        return { ok: true, versao };
    }

    // ── Ocorrências ──

    /**
     * Abre uma ocorrência. Se já existir uma aberta com a mesma chave para a mesma responsabilidade, não abre outra e
     * devolve a existente (`repetida`). A versão da especificação é lida da responsabilidade no momento.
     */
    abrirOcorrencia(o: NovaOcorrencia): { criada: true; id: number } | { criada: false; repetidaDe: number } {
        const resp = this.obter(o.responsabilidadeId);
        if (!resp) throw new Error(`responsabilidade ${o.responsabilidadeId} não existe`);
        if (!PRIORIDADES.includes(o.prioridade)) throw new Error(`prioridade inválida: ${String(o.prioridade)}`);
        try {
            const r = this.db.prepare(`
                INSERT INTO vigia_ocorrencias (responsabilidade_id, versao_da_especificacao, fonte_id, consultada_em, chave_do_item,
                    campos_observados, regra, comparacoes, cruzamento, prioridade, origem_da_prioridade, resultado, chave, criada_em, tipo)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
                o.responsabilidadeId, resp.versao, o.fonteId, o.consultadaEm, o.chaveDoItem,
                JSON.stringify(o.camposObservados), JSON.stringify(o.regra), JSON.stringify(o.comparacoes),
                o.cruzamento === undefined ? null : JSON.stringify(o.cruzamento), o.prioridade, o.origemDaPrioridade,
                o.resultado ?? 'pendente', o.chave, this.iso(), o.tipo ?? 'condicao');
            return { criada: true, id: Number(r.lastInsertRowid) };
        } catch (err) {
            if ((err as { code?: string }).code !== 'SQLITE_CONSTRAINT_UNIQUE') throw err;
            const aberta = this.db.prepare(`SELECT id FROM vigia_ocorrencias WHERE responsabilidade_id = ? AND chave = ?
                AND encerrada_em IS NULL`).get(o.responsabilidadeId, o.chave) as { id: number };
            return { criada: false, repetidaDe: aberta.id };
        }
    }

    /** Fecha o episódio: a partir daqui, a mesma chave pode abrir uma ocorrência nova. */
    encerrarOcorrencia(id: number): boolean {
        return this.db.prepare('UPDATE vigia_ocorrencias SET encerrada_em = ? WHERE id = ? AND encerrada_em IS NULL')
            .run(this.iso(), id).changes > 0;
    }

    /**
     * RD-4: o desfecho da entrega na própria ocorrência (`resultado` e "como chegou", ADR seção 3). Só a entrega escreve aqui;
     * a geração nunca lê estes campos para decidir nada.
     */
    marcarResultadoDaOcorrencia(id: number, resultado: ResultadoDaOcorrencia, entrega: unknown): boolean {
        return this.db.prepare('UPDATE vigia_ocorrencias SET resultado = ?, entrega = ? WHERE id = ?')
            .run(resultado, JSON.stringify(entrega ?? null), id).changes > 0;
    }

    /** RD-4: a hora do último aviso entregue da responsabilidade (contadores da ADR, seção 3). */
    registrarUltimoAviso(id: number, quando: string): void {
        this.db.prepare('UPDATE responsabilidades SET ultimo_aviso = ? WHERE id = ?').run(quando, id);
    }

    /** Ocorrências abertas de uma responsabilidade (para encerrar quando a condição deixa de valer). */
    ocorrenciasAbertas(responsabilidadeId: number): Ocorrencia[] {
        const linhas = this.db.prepare(`SELECT * FROM vigia_ocorrencias WHERE responsabilidade_id = ? AND encerrada_em IS NULL
            ORDER BY id`).all(responsabilidadeId) as LinhaOcorrencia[];
        return linhas.map(l => this.paraOcorrencia(l));
    }

    obterOcorrencia(id: number): Ocorrencia | undefined {
        const l = this.db.prepare('SELECT * FROM vigia_ocorrencias WHERE id = ?').get(id) as LinhaOcorrencia | undefined;
        return l ? this.paraOcorrencia(l) : undefined;
    }

    listarOcorrencias(filtro: { responsabilidadeId?: number; desde?: string; ate?: string; resultados?: ResultadoDaOcorrencia[]; limite?: number } = {}): Ocorrencia[] {
        const condicoes: string[] = [];
        const params: unknown[] = [];
        if (filtro.responsabilidadeId !== undefined) { condicoes.push('responsabilidade_id = ?'); params.push(filtro.responsabilidadeId); }
        if (filtro.desde) { condicoes.push('criada_em >= ?'); params.push(filtro.desde); }
        if (filtro.ate) { condicoes.push('criada_em <= ?'); params.push(filtro.ate); }
        if (filtro.resultados?.length) { condicoes.push(`resultado IN (${filtro.resultados.map(() => '?').join(',')})`); params.push(...filtro.resultados); }
        const where = condicoes.length ? `WHERE ${condicoes.join(' AND ')}` : '';
        const limite = filtro.limite && filtro.limite > 0 ? `LIMIT ${Math.floor(filtro.limite)}` : '';
        const linhas = this.db.prepare(`SELECT * FROM vigia_ocorrencias ${where} ORDER BY id DESC ${limite}`).all(...params) as LinhaOcorrencia[];
        return linhas.map(l => this.paraOcorrencia(l));
    }

    // ── Conversões ──

    private paraResponsabilidade(l: LinhaResponsabilidade): Responsabilidade {
        return {
            id: l.id, titulo: l.titulo, objetivo: l.objetivo, conversaOrigem: l.conversa_origem, canalOrigem: l.canal_origem,
            modoNaCriacao: l.modo_na_criacao as ModoDoDono,
            especificacao: lerJson<EspecificacaoDaResponsabilidade>(l.especificacao, {} as EspecificacaoDaResponsabilidade),
            versao: l.versao, estado: l.estado as EstadoDaResponsabilidade, motivoDoEstado: l.motivo_do_estado,
            estadoDesde: l.estado_desde, cegaDesde: l.cega_desde, contadores: lerJson(l.contadores, {}),
            ultimaRodada: l.ultima_rodada, ultimoAviso: l.ultimo_aviso, criadaEm: l.criada_em, atualizadaEm: l.atualizada_em,
            encerradaEm: l.encerrada_em, aprovadaNaVersao: l.aprovada_na_versao ?? null,
        };
    }

    private paraFonte(l: LinhaFonte): VigiaFonte {
        return {
            id: l.id, chave: l.chave, definicao: lerJson<DefinicaoDaFonte>(l.definicao, {} as DefinicaoDaFonte),
            tarefaDoAgendadorId: l.tarefa_do_agendador_id, ultimaObservacao: lerJson(l.ultima_observacao, null),
            vistos: lerJson(l.vistos, {}), jaObservada: l.ja_observada === 1, ultimoSucesso: l.ultimo_sucesso,
            estadoDoDisjuntor: l.estado_do_disjuntor as EstadoDoDisjuntor, falhasSeguidas: l.falhas_seguidas,
            sucessosSeguidos: l.sucessos_seguidos ?? 0, falhaAtual: lerJson<FalhaAtualDaFonte | null>(l.falha_atual, null),
            proximaTentativa: l.proxima_tentativa, criadaEm: l.criada_em,
        };
    }

    private paraOcorrencia(l: LinhaOcorrencia): Ocorrencia {
        return {
            id: l.id, tipo: (l.tipo ?? 'condicao') as TipoDaOcorrencia, responsabilidadeId: l.responsabilidade_id, versaoDaEspecificacao: l.versao_da_especificacao,
            fonteId: l.fonte_id, consultadaEm: l.consultada_em, chaveDoItem: l.chave_do_item,
            camposObservados: lerJson(l.campos_observados, {}), regra: lerJson<RegraDaResponsabilidade | null>(l.regra, null),
            comparacoes: lerJson(l.comparacoes, []), cruzamento: lerJson(l.cruzamento, undefined),
            vereditoN1: lerJson(l.veredito_n1, null), prioridade: l.prioridade as Prioridade,
            origemDaPrioridade: l.origem_da_prioridade, entrega: lerJson(l.entrega, null), supressoes: lerJson(l.supressoes, null),
            resultado: l.resultado as ResultadoDaOcorrencia, chave: l.chave, criadaEm: l.criada_em, encerradaEm: l.encerrada_em,
        };
    }
}
