/**
 * VigiaDasFontes — nível 0 das responsabilidades delegadas (ADR-056, seções 2 e 4; sprint RD-2).
 *
 * Cada fonte em uso tem UMA tarefa no agendador existente, que serve de relógio. No disparo, a fonte é consultada uma
 * vez pela ferramenta declarada (ou pelo comando aprovado), sem modelo; a saída JSON vira itens; os itens são
 * comparados com o último visto; as regras de todas as responsabilidades ativas daquela fonte são avaliadas; o que a
 * regra pega vira ocorrência `pendente` no banco. Nada aqui chama modelo nem entrega aviso (RD-4).
 *
 * Regras:
 * - falha da consulta nunca é "nada mudou": a rodada com falha não toca no último visto e não avalia regra nenhuma
 *   (ADR seção 8, item 1). A única ocorrência que ela abre é a da própria falha;
 * - falha (RD-3, ADR seção 8): classificada por sinal estruturado; só a transitória tenta de novo na rodada; o disjuntor
 *   por fonte (`CircuitBreaker`, estado salvo no banco) abre com as falhas seguidas e fecha com os sucessos seguidos da
 *   D4; a credencial recusada para a fonte na primeira; as responsabilidades ficam "cegas desde" a primeira falha;
 * - o que a responsabilidade declara como observação (`observacao` da fonte) não é falha: vira item;
 * - a primeira rodada de uma fonte só grava o que viu (ADR seção 4);
 * - permissão: se o modo atual pede aprovação para a consulta, ela só roda com a versão atual de alguma
 *   responsabilidade da fonte aprovada pelo dono (D1; ADR seção 10: "se o modo cair, o gate volta a pedir aprovação").
 */
import { createLogger } from '../shared/AppLogger';
import { ToolResult } from '../loop/agentLoopTypes';
import { CircuitBreaker } from '../core/CircuitBreaker';
import { esperaDeRetentativaMs } from '../loop/ProactiveRecovery';
import { CORE_TRANSIENT_PATTERNS, NETWORK_PATTERN, RATE_LIMIT_PATTERN, HTTP_429_PATTERN } from '../shared/transientErrorPatterns';
import {
    ResponsabilidadesStore, VigiaFonte, DefinicaoDaFonte, Responsabilidade, INTERVALOS_ACEITOS_S, ClasseDaFalha,
    EstadoDoDisjuntor, FalhaAtualDaFonte, Prioridade, PRIORIDADES,
} from './ResponsabilidadesStore';
import { avaliarCondicao, diferencaContraVistos, hashEstavel, Item, lerCampo } from './avaliadorDaCondicao';
import type { ScheduledTask } from './SchedulerService';

const log = createLogger('Vigia');

/** `action_type` das tarefas do agendador que são relógio de fonte. */
export const TIPO_DA_TAREFA_DA_FONTE = 'vigia_fonte';
/** `chat_id` e canal dessas tarefas. Nenhuma conversa tem esse id: o `schedule_tool` não as lista, apaga nem desliga. */
export const CONVERSA_DA_TAREFA_DA_FONTE = 'vigia';

/**
 * Cron da fonte: o intervalo com um deslocamento fixo derivado da chave, para fontes com o mesmo intervalo não
 * consultarem no mesmo minuto (ADR seção 4). `null` para intervalo fora de `INTERVALOS_ACEITOS_S`.
 */
export function cronDaFonte(intervaloS: number, chave: string): string | null {
    if (!INTERVALOS_ACEITOS_S.includes(intervaloS)) return null;
    const semente = parseInt(hashEstavel(chave).slice(0, 8), 16);
    const minutos = intervaloS / 60;
    if (minutos < 60) {
        if (minutos === 1) return '* * * * *';
        return `${semente % minutos}/${minutos} * * * *`;
    }
    const horas = minutos / 60;
    const minuto = semente % 60;
    const hora = Math.floor(semente / 60) % horas;
    if (horas === 1) return `${minuto} * * * *`;
    return horas === 24 ? `${minuto} ${hora} * * *` : `${minuto} ${hora}/${horas} * * *`;
}

/** Limites da falha da fonte (D4). */
export interface LimitesDaFonte {
    /** Rodadas seguidas com falha que abrem o disjuntor (a fonte passa a ser tida como indisponível). */
    falhasParaAbrir: number;
    /** Consultas seguidas com sucesso que fecham o disjuntor (a volta). */
    sucessosParaFechar: number;
    /** Teto da requisição HTTP (`timeout` da `api_request`). */
    prazoHttpMs: number;
    /** Teto do comando (`timeout` do `exec_command`). */
    prazoComandoMs: number;
    /** Retentativas dentro da rodada, só para a falha transitória: a mesma do `ProactiveRecovery` para ferramenta de rede. */
    retentativas: number;
}

/**
 * Valores da D4, dados pela operadora em 13/12/2026 (ADR-056, seção 8, item 5). A espera entre um teste e outro com o
 * disjuntor aberto é o intervalo do agendador: cada rodada agendada é um teste.
 */
export const LIMITES_D4: Readonly<LimitesDaFonte> = Object.freeze({
    falhasParaAbrir: 3, sucessosParaFechar: 2, prazoHttpMs: 15_000, prazoComandoMs: 30_000, retentativas: 1,
});

/** Chave da ocorrência de falha da fonte: uma aberta por responsabilidade enquanto a fonte não volta. */
export const chaveDaFalhaDaFonte = (fonteId: number): string => `fonte:${fonteId}:indisponivel`;
const chaveDaVoltaDaFonte = (fonteId: number): string => `fonte:${fonteId}:voltou`;

/** O pedaço do agendador que a vigia usa (o `SchedulerService` cumpre). */
export interface RelogioDoAgendador {
    getTask(id: number): ScheduledTask | undefined;
    createTask(chatId: string, label: string, cronExpr: string, actionType: string, actionParams: string, channel?: string): ScheduledTask;
    deleteTask(id: number): boolean;
    toggleTask(id: number, active: boolean): ScheduledTask | undefined;
}

export interface DependenciasDaVigia {
    store: ResponsabilidadesStore;
    agendador: RelogioDoAgendador;
    /** Executa a ferramenta pelo registro, com segredos e validação de argumentos. Nunca pelo modelo. */
    executarFerramenta: (nome: string, argumentos: Record<string, unknown>) => Promise<ToolResult>;
    /** A chamada pede aprovação no modo atual? (`ToolRegistry.requiresAuthorization`) */
    precisaDeAprovacao: (nome: string, argumentos: Record<string, unknown>) => boolean;
    agora?: () => Date;
    /** Os da D4 quando ausente; o teste encurta os prazos. */
    limites?: Partial<LimitesDaFonte>;
    /** Espera antes da retentativa. Padrão: `setTimeout`. */
    esperar?: (ms: number) => Promise<void>;
}

type ResultadoDaConsulta =
    | { ok: true; itens: Item[]; naoObjeto: number; observacao?: string; tentativas?: number }
    | { ok: false; motivo: string; classe?: ClasseDaFalha; bloqueadaPeloModo?: boolean; tentativas?: number };

export type SituacaoDaRodada =
    | 'sem_fonte' | 'sem_responsabilidade' | 'em_andamento' | 'falha' | 'bloqueada' | 'credencial_pendente' | 'primeira' | 'ok';

export interface ResumoDaRodada {
    fonteId: number;
    situacao: SituacaoDaRodada;
    motivo?: string;
    itens: number;
    novos: number;
    mudados: number;
    iguais: number;
    semChave: number;
    abertas: number[];
    repetidas: number;
    encerradas: number[];
    indeterminadas: number;
    /** Na falha: a classe (ADR seção 8, item 3). */
    classe?: ClasseDaFalha;
    /** Estado do disjuntor depois da rodada. */
    disjuntor?: EstadoDoDisjuntor;
    /** Consultas feitas na rodada (mais de uma: houve retentativa). */
    tentativas?: number;
    /** A fonte voltou nesta rodada (o disjuntor fechou depois de aberto). */
    voltou?: boolean;
    /** Ocorrências de volta da fonte registradas nesta rodada (nascem encerradas; a entrega é da RD-4). */
    voltas?: number[];
    ms: number;
}

function ehObjeto(v: unknown): v is Item {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * A chamada que consulta a fonte: ferramenta com argumentos fixos, ou o comando aprovado pelo `exec_command`. O teto da
 * D4 entra aqui, não na definição: muda com a decisão dela sem trocar a chave da fonte.
 */
export function chamadaDaFonte(def: DefinicaoDaFonte, limites: Pick<LimitesDaFonte, 'prazoHttpMs' | 'prazoComandoMs'> = LIMITES_D4): { nome: string; argumentos: Record<string, unknown> } {
    if (def.tipo === 'ferramenta') {
        return { nome: def.ferramenta, argumentos: def.ferramenta === 'api_request' ? { ...def.argumentos, timeout: limites.prazoHttpMs } : def.argumentos };
    }
    const comando = def.host ? `ssh://${def.host}/${def.comando}` : def.comando;
    return { nome: 'exec_command', argumentos: { command: comando, ...(def.shell ? { shell: def.shell } : {}), timeout: limites.prazoComandoMs } };
}

/** A chamada não recebeu resposta nenhuma: prazo esgotado ou erro de rede. Só sinal estruturado. */
export function semResposta(r: ToolResult): boolean {
    return r.prazoEsgotado === true || r.erroDeRede !== undefined;
}

/** Padrões compartilhados de erro transitório (ADR seção 8, item 3), para o comando, que não traz sinal estruturado de rede. */
const PADROES_TRANSITORIOS: readonly RegExp[] = [...CORE_TRANSIENT_PATTERNS, NETWORK_PATTERN, RATE_LIMIT_PATTERN, HTTP_429_PATTERN];

function motivoDaFalha(r: ToolResult): string {
    const extra = [
        r.statusHttp !== undefined ? `HTTP ${r.statusHttp}` : '', r.exitCode !== undefined ? `código de saída ${r.exitCode}` : '',
        r.prazoEsgotado ? 'prazo esgotado' : '', r.erroDeRede ? `rede: ${r.erroDeRede}` : '',
    ].filter(Boolean).join(', ');
    return `${(r.error || r.output || 'a ferramenta falhou sem mensagem').slice(0, 300)}${extra ? ` (${extra})` : ''}`;
}

/**
 * Classe da falha (ADR seção 8, item 3), pelo sinal estruturado primeiro:
 * - credencial: HTTP 401/403, ou código declarado em `credencial`;
 * - transitória: prazo esgotado, erro de rede, HTTP 5xx ou 429; sem status nem sinal de rede (comando), os padrões
 *   compartilhados de `transientErrorPatterns` no texto do erro;
 * - indeterminada: o resto. Não escolhe a mais provável (`LOCALIDADE_DA_RECUPERACAO.md`).
 */
export function classificarFalha(def: DefinicaoDaFonte, r: ToolResult): ClasseDaFalha {
    const credencialHttp = [401, 403, ...(def.credencial?.statusHttp ?? [])];
    if (r.statusHttp !== undefined && credencialHttp.includes(r.statusHttp)) return 'credencial';
    if (r.exitCode !== undefined && (def.credencial?.codigosDeSaida ?? []).includes(r.exitCode)) return 'credencial';
    if (semResposta(r)) return 'transitoria';
    if (r.statusHttp !== undefined) return r.statusHttp >= 500 || r.statusHttp === 429 ? 'transitoria' : 'indeterminada';
    const texto = `${r.error ?? ''} ${r.output ?? ''}`;
    return PADROES_TRANSITORIOS.some(p => p.test(texto)) ? 'transitoria' : 'indeterminada';
}

/** O resultado com falha é observação declarada pela responsabilidade? Devolve o que casou, ou `null`. */
export function observacaoDeclarada(def: DefinicaoDaFonte, r: ToolResult): string | null {
    const o = def.observacao;
    if (!o || r.success) return null;
    if (r.statusHttp !== undefined && o.statusHttp?.includes(r.statusHttp)) return `HTTP ${r.statusHttp}`;
    if (r.exitCode !== undefined && o.codigosDeSaida?.includes(r.exitCode)) return `código de saída ${r.exitCode}`;
    if (o.semResposta && semResposta(r)) return r.prazoEsgotado ? 'sem resposta (prazo esgotado)' : `sem resposta (${r.erroDeRede})`;
    return null;
}

/**
 * Fatos da consulta que viram o campo `_fonte` de cada item, para a regra comparar. Com "sem resposta" declarado como
 * observação, todo item leva `semResposta` (verdadeiro ou falso): sem o falso, a regra "sem resposta" ficaria
 * indeterminada quando a fonte volta a responder, e o episódio nunca encerraria.
 */
function fatosDaConsulta(def: DefinicaoDaFonte, r: ToolResult): Record<string, unknown> {
    const meta: Record<string, unknown> = {};
    if (r.statusHttp !== undefined) meta.statusHttp = r.statusHttp;
    if (r.exitCode !== undefined) meta.codigoDeSaida = r.exitCode;
    if (def.observacao?.semResposta) meta.semResposta = semResposta(r);
    else if (semResposta(r)) meta.semResposta = true;
    if (r.prazoEsgotado) meta.prazoEsgotado = true;
    if (r.erroDeRede) meta.erroDeRede = r.erroDeRede;
    return meta;
}

/** Saída da ferramenta → itens. Qualquer coisa fora do formato declarado é falha, com o fato e a classe. */
export function itensDaSaida(def: DefinicaoDaFonte, r: ToolResult): ResultadoDaConsulta {
    const fixos = def.camposFixos ?? {};
    if (r.processoEmAndamento !== undefined) {
        return { ok: false, classe: 'indeterminada', motivo: `o comando não terminou (segue em segundo plano com o nº ${r.processoEmAndamento})` };
    }
    if (!r.success) {
        // Observação declarada (ADR seção 8, item 2): o resultado é o que se vigia. Vira o item dos campos fixos.
        const observacao = observacaoDeclarada(def, r);
        if (observacao) return { ok: true, itens: [{ ...fixos, _fonte: fatosDaConsulta(def, r) }], naoObjeto: 0, observacao };
        return { ok: false, classe: classificarFalha(def, r), motivo: motivoDaFalha(r) };
    }
    const formato = (motivo: string): ResultadoDaConsulta => ({ ok: false, classe: 'indeterminada', motivo });
    let dados: unknown;
    try { dados = JSON.parse(r.output); } catch {
        return formato(`a saída não é JSON (${r.output.length} caracteres; começo: ${JSON.stringify(r.output.slice(0, 120))})`);
    }
    let bruto: unknown = dados;
    if (def.caminhoDosItens) {
        if (!ehObjeto(dados)) return formato(`a saída não é um objeto; o caminho "${def.caminhoDosItens}" não se aplica`);
        bruto = lerCampo(dados, def.caminhoDosItens);
        if (bruto === undefined) return formato(`o caminho "${def.caminhoDosItens}" não existe na saída`);
    }
    const lista = Array.isArray(bruto) ? bruto : ehObjeto(bruto) ? [bruto] : null;
    if (!lista) return formato(`a saída não é objeto nem lista (é ${bruto === null ? 'null' : typeof bruto})`);
    const meta = fatosDaConsulta(def, r);
    const objetos = lista.filter(ehObjeto);
    // Status HTTP e código de saída viram campo do item (`_fonte.statusHttp`, `_fonte.codigoDeSaida`), para a regra comparar.
    // Os campos fixos declarados valem sobre os da saída (identificam o item).
    const itens = objetos.map(i => ({ ...i, ...fixos, ...(Object.keys(meta).length ? { _fonte: meta } : {}) }));
    return { ok: true, itens, naoObjeto: lista.length - objetos.length };
}

/** A maior prioridade entre as regras desta fonte (ADR seção 7: a falha da fonte recebe a maior classe). */
export function maiorPrioridadeDaFonte(responsabilidades: Responsabilidade[], fonteId: number): Prioridade {
    let melhor = PRIORIDADES.length - 1;
    for (const r of responsabilidades) {
        for (const regra of r.especificacao.regras) {
            if (regra.fonteId === fonteId) melhor = Math.min(melhor, PRIORIDADES.indexOf(regra.prioridade));
        }
    }
    return PRIORIDADES[melhor];
}

export class VigiaDasFontes {
    private readonly emAndamento = new Set<number>();
    private readonly agora: () => Date;
    private readonly limites: LimitesDaFonte;
    private readonly esperar: (ms: number) => Promise<void>;

    constructor(private readonly deps: DependenciasDaVigia) {
        this.agora = deps.agora ?? (() => new Date());
        this.limites = { ...LIMITES_D4, ...(deps.limites ?? {}) };
        this.esperar = deps.esperar ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    }

    // ── Relógio ──

    /** Põe o relógio da fonte de acordo com as responsabilidades: cria, troca o intervalo, pausa ou retoma a tarefa. */
    sincronizarFonte(fonteId: number): void {
        const { store, agendador } = this.deps;
        const fonte = store.obterFonte(fonteId);
        if (!fonte) { log.warn(`[VIGIA] fonte #${fonteId} não existe; nada a sincronizar`); return; }
        const intervalo = store.intervaloDaFonte(fonteId);
        let tarefa = fonte.tarefaDoAgendadorId !== null ? agendador.getTask(fonte.tarefaDoAgendadorId) : undefined;
        // Credencial recusada: a fonte para até o dono liberar (ADR seção 8, item 6). Repetir bloquearia a conta.
        const paradaPorCredencial = fonte.estadoDoDisjuntor === 'credencial_invalida';
        if (intervalo === null || paradaPorCredencial) {
            if (tarefa && tarefa.active) {
                agendador.toggleTask(tarefa.id, false);
                log.info(`[VIGIA] fonte #${fonteId} pausada (tarefa #${tarefa.id}): ${paradaPorCredencial ? 'credencial recusada; só volta quando o dono liberar' : 'nenhuma responsabilidade ativa'}`);
            }
            return;
        }
        const cron = cronDaFonte(intervalo, fonte.chave);
        if (!cron) { log.error(`[VIGIA] fonte #${fonteId}: intervalo ${intervalo} s sem cron; a fonte não foi agendada`); return; }
        if (tarefa && tarefa.cron_expr !== cron) {
            agendador.deleteTask(tarefa.id);
            log.info(`[VIGIA] fonte #${fonteId}: intervalo mudou (${tarefa.cron_expr} → ${cron}); tarefa #${tarefa.id} trocada`);
            tarefa = undefined;
        }
        if (!tarefa) {
            tarefa = agendador.createTask(CONVERSA_DA_TAREFA_DA_FONTE, `Fonte #${fonteId} das responsabilidades`, cron,
                TIPO_DA_TAREFA_DA_FONTE, JSON.stringify({ fonteId }), CONVERSA_DA_TAREFA_DA_FONTE);
            store.definirTarefaDaFonte(fonteId, tarefa.id);
            log.info(`[VIGIA] fonte #${fonteId} agendada: tarefa #${tarefa.id}, cron "${cron}" (${intervalo} s)`);
        } else if (!tarefa.active) {
            agendador.toggleTask(tarefa.id, true);
            log.info(`[VIGIA] fonte #${fonteId} retomada (tarefa #${tarefa.id}, cron "${cron}")`);
        }
    }

    /** Na subida: confere o relógio de toda fonte em uso. */
    sincronizarTodas(): void {
        for (const id of this.deps.store.fontesEmUso()) {
            try { this.sincronizarFonte(id); } catch (err) { log.error(`[VIGIA] sincronizar fonte #${id} falhou: ${String(err)}`); }
        }
    }

    /** Disparo do agendador. `true` se a tarefa era de fonte (e foi tratada aqui); `false` para as outras. */
    async tratarDisparo(task: Pick<ScheduledTask, 'id' | 'action_type' | 'action_params'>): Promise<boolean> {
        if (task.action_type !== TIPO_DA_TAREFA_DA_FONTE) return false;
        let fonteId: unknown;
        try { fonteId = (JSON.parse(task.action_params || '{}') as { fonteId?: unknown }).fonteId; } catch { fonteId = undefined; }
        if (!Number.isInteger(fonteId)) {
            log.error(`[VIGIA] tarefa #${task.id}: parâmetros sem fonteId válido (${task.action_params}); nada consultado`);
            return true;
        }
        await this.executarRodada(fonteId as number);
        return true;
    }

    // ── Rodada ──

    private async consultar(fonte: VigiaFonte, responsabilidades: Responsabilidade[], podeTentarDeNovo: boolean): Promise<ResultadoDaConsulta> {
        const { nome, argumentos } = chamadaDaFonte(fonte.definicao, this.limites);
        if (this.deps.precisaDeAprovacao(nome, argumentos)) {
            const aprovada = responsabilidades.find(r => r.aprovadaNaVersao !== null && r.aprovadaNaVersao === r.versao);
            if (!aprovada) {
                return {
                    ok: false, bloqueadaPeloModo: true,
                    motivo: `o modo atual pede aprovação para ${nome} e nenhuma responsabilidade ativa desta fonte tem a versão atual aprovada pelo dono`,
                };
            }
        }
        // Só a transitória tenta de novo, e só com o disjuntor fechado: aberto, cada rodada agendada já é o teste (D4).
        const maximo = podeTentarDeNovo ? this.limites.retentativas : 0;
        for (let tentativa = 0; ; tentativa++) {
            if (tentativa > 0) {
                const espera = esperaDeRetentativaMs(tentativa);
                log.info(`[VIGIA] fonte #${fonte.id}: falha transitória; tentativa ${tentativa + 1} de ${maximo + 1} depois de ${espera} ms`);
                await this.esperar(espera);
            }
            let r: ResultadoDaConsulta;
            try {
                r = itensDaSaida(fonte.definicao, await this.deps.executarFerramenta(nome, argumentos));
            } catch (err) {
                r = { ok: false, classe: 'indeterminada', motivo: `a ferramenta ${nome} lançou erro: ${err instanceof Error ? err.message : String(err)}` };
            }
            if (r.ok || r.classe !== 'transitoria' || tentativa >= maximo) return { ...r, tentativas: tentativa + 1 };
        }
    }

    /** Disjuntor da fonte a partir do estado salvo: o banco é a fonte de verdade (sobrevive ao reinício). */
    private disjuntorDe(fonte: VigiaFonte): CircuitBreaker {
        const cb = new CircuitBreaker({
            name: `vigia-fonte-${fonte.id}`, failureThreshold: this.limites.falhasParaAbrir,
            successThreshold: this.limites.sucessosParaFechar,
            // A espera entre testes é o intervalo do agendador (D4): aberto, a próxima rodada agendada já testa.
            resetTimeoutMs: 0,
        });
        const estado = fonte.estadoDoDisjuntor === 'credencial_invalida' ? 'HALF_OPEN' : fonte.estadoDoDisjuntor;
        cb.restaurarEstado({ estado, falhasSeguidas: fonte.falhasSeguidas, sucessosSeguidos: fonte.sucessosSeguidos });
        return cb;
    }

    /** Rodada com falha: conta no disjuntor, marca a cegueira e, se a fonte caiu, abre a ocorrência da falha. */
    private registrarFalha(fonte: VigiaFonte, responsabilidades: Responsabilidade[], cb: CircuitBreaker, classe: ClasseDaFalha,
        motivo: string, quando: string, resumo: ResumoDaRodada): void {
        const { store } = this.deps;
        const falhaAtual: FalhaAtualDaFonte = {
            classe, motivo, desde: fonte.falhaAtual?.desde ?? quando, ultimaEm: quando, falhas: (fonte.falhaAtual?.falhas ?? 0) + 1,
        };
        let estado: EstadoDoDisjuntor;
        let falhasSeguidas: number;
        if (classe === 'credencial') {
            estado = 'credencial_invalida';
            falhasSeguidas = fonte.falhasSeguidas + 1;
        } else {
            cb.recordFailure(motivo);
            const e = cb.exportarEstado();
            estado = e.estado;
            falhasSeguidas = e.falhasSeguidas;
        }
        const caiu = estado === 'OPEN' || estado === 'credencial_invalida';
        const abertas: number[] = [];
        let repetidas = 0;
        store.emTransacao(() => {
            store.gravarDisjuntor(fonte.id, { estado, falhasSeguidas, sucessosSeguidos: 0, falhaAtual });
            store.marcarCegueira(responsabilidades.map(r => r.id), falhaAtual.desde);
            if (!caiu) return;
            const prioridade = maiorPrioridadeDaFonte(responsabilidades, fonte.id);
            for (const resp of responsabilidades) {
                const r = store.abrirOcorrencia({
                    tipo: 'falha_da_fonte', responsabilidadeId: resp.id, fonteId: fonte.id, consultadaEm: quando, chaveDoItem: '_fonte',
                    camposObservados: { classe, motivo, falhas: falhaAtual.falhas, cegaDesde: falhaAtual.desde, disjuntor: estado },
                    regra: null, comparacoes: [], prioridade, origemDaPrioridade: 'maior prioridade entre as regras desta fonte (ADR seção 7)',
                    chave: chaveDaFalhaDaFonte(fonte.id),
                });
                if (r.criada) abertas.push(r.id); else repetidas++;
            }
        });
        resumo.abertas.push(...abertas);
        resumo.repetidas += repetidas;
        resumo.disjuntor = estado;
        const quem = responsabilidades.map(r => `#${r.id}`).join(',');
        const contagem = classe === 'credencial' ? 'para na primeira' : `${falhasSeguidas} seguidas; ${this.limites.falhasParaAbrir} abrem`;
        log.warn(`[VIGIA] fonte #${fonte.id} FALHOU (${classe}; ${contagem}; disjuntor ${estado}; responsabilidades ${quem}; cegas desde ${falhaAtual.desde}): ${motivo}. Último visto mantido; nenhuma regra avaliada`);
        if (abertas.length) {
            log.warn(`[VIGIA] fonte #${fonte.id} ${classe === 'credencial' ? 'PARADA POR CREDENCIAL' : 'INDISPONÍVEL (disjuntor aberto)'}: ocorrências de falha ${abertas.map(i => `#${i}`).join(',')}`);
        }
    }

    /** Rodada com sucesso: conta no disjuntor; se fechou, limpa a cegueira e, se a fonte tinha caído, registra a volta. */
    private registrarSucesso(fonte: VigiaFonte, cb: CircuitBreaker, quando: string, resumo: ResumoDaRodada): void {
        const { store } = this.deps;
        cb.recordSuccess();
        const e = cb.exportarEstado();
        resumo.disjuntor = e.estado;
        const fechado = e.estado === 'CLOSED';
        store.gravarDisjuntor(fonte.id, {
            estado: e.estado, falhasSeguidas: e.falhasSeguidas, sucessosSeguidos: e.sucessosSeguidos,
            falhaAtual: fechado ? null : fonte.falhaAtual,
        });
        if (!fechado || !fonte.falhaAtual) return;
        // Todas, em qualquer estado não final: quem foi pausada no meio da falha também deixa de estar cega.
        store.marcarCegueira(store.responsabilidadesDaFonte(fonte.id, ['ativa', 'pausada', 'suspensa', 'proposta']).map(r => r.id), null);
        const falhas = store.ocorrenciasAbertasDaFonte(fonte.id, chaveDaFalhaDaFonte(fonte.id));
        for (const f of falhas) {
            store.encerrarOcorrencia(f.id);
            resumo.encerradas.push(f.id);
            const volta = store.abrirOcorrencia({
                tipo: 'volta_da_fonte', responsabilidadeId: f.responsabilidadeId, fonteId: fonte.id, consultadaEm: quando, chaveDoItem: '_fonte',
                camposObservados: { cegaDesde: fonte.falhaAtual.desde, voltouEm: quando, falhas: fonte.falhaAtual.falhas, classe: fonte.falhaAtual.classe, ocorrenciaDaFalha: f.id },
                regra: null, comparacoes: [], prioridade: f.prioridade, origemDaPrioridade: `a da falha (ocorrência #${f.id})`,
                chave: chaveDaVoltaDaFonte(fonte.id),
            });
            // A volta é um fato, não um episódio: nasce encerrada (a entrega é da RD-4) e não bloqueia a próxima.
            if (volta.criada) { store.encerrarOcorrencia(volta.id); (resumo.voltas ??= []).push(volta.id); }
        }
        if (falhas.length) resumo.voltou = true;
        log.info(`[VIGIA] fonte #${fonte.id} ${falhas.length ? 'VOLTOU' : 'normal de novo'}: cega desde ${fonte.falhaAtual.desde} (${fonte.falhaAtual.falhas} rodadas com falha, ${fonte.falhaAtual.classe})${falhas.length ? `; falha encerrada ${falhas.map(f => `#${f.id}`).join(',')}; volta registrada ${(resumo.voltas ?? []).map(i => `#${i}`).join(',')}` : ''}`);
    }

    async executarRodada(fonteId: number): Promise<ResumoDaRodada> {
        const inicio = Date.now();
        const resumo: ResumoDaRodada = { fonteId, situacao: 'ok', itens: 0, novos: 0, mudados: 0, iguais: 0, semChave: 0, abertas: [], repetidas: 0, encerradas: [], indeterminadas: 0, ms: 0 };
        const fim = (situacao: SituacaoDaRodada, motivo?: string): ResumoDaRodada => {
            resumo.situacao = situacao;
            if (motivo) resumo.motivo = motivo;
            resumo.ms = Date.now() - inicio;
            return resumo;
        };
        const { store } = this.deps;
        const fonte = store.obterFonte(fonteId);
        if (!fonte) { log.warn(`[VIGIA] fonte #${fonteId}: não existe`); return fim('sem_fonte'); }
        if (this.emAndamento.has(fonteId)) {
            log.warn(`[VIGIA] fonte #${fonteId}: a rodada anterior ainda não terminou; esta foi pulada`);
            return fim('em_andamento');
        }
        const responsabilidades = store.responsabilidadesDaFonte(fonteId);
        if (responsabilidades.length === 0) {
            log.info(`[VIGIA] fonte #${fonteId}: nenhuma responsabilidade ativa; nada consultado`);
            this.sincronizarFonte(fonteId);
            return fim('sem_responsabilidade');
        }
        if (fonte.estadoDoDisjuntor === 'credencial_invalida') {
            log.warn(`[VIGIA] fonte #${fonteId}: parada por credencial recusada (${fonte.falhaAtual?.motivo ?? 'sem motivo gravado'}); nada consultado até o dono liberar`);
            this.sincronizarFonte(fonteId);
            return fim('credencial_pendente');
        }
        this.emAndamento.add(fonteId);
        try {
            const cb = this.disjuntorDe(fonte);
            const estadoAntes = fonte.estadoDoDisjuntor;
            cb.canExecute(); // aberto → meio-aberto: esta rodada é o teste
            const consulta = await this.consultar(fonte, responsabilidades, estadoAntes === 'CLOSED');
            resumo.tentativas = consulta.tentativas;
            const quem = responsabilidades.map(r => `#${r.id}`).join(',');
            if (!consulta.ok && consulta.bloqueadaPeloModo) {
                // Política do dono, não falha da fonte: não conta no disjuntor.
                log.warn(`[VIGIA] fonte #${fonteId} BLOQUEADA (responsabilidades ${quem}): ${consulta.motivo}. Último visto mantido; nada aberto nem encerrado`);
                return fim('bloqueada', consulta.motivo);
            }
            if (!consulta.ok) {
                const classe = consulta.classe ?? 'indeterminada';
                resumo.classe = classe;
                this.registrarFalha(fonte, responsabilidades, cb, classe, consulta.motivo, this.agora().toISOString(), resumo);
                if (classe === 'credencial') this.sincronizarFonte(fonteId);
                return fim('falha', consulta.motivo);
            }
            if (consulta.observacao) log.info(`[VIGIA] fonte #${fonteId}: ${consulta.observacao} é observação declarada; vira item, não falha`);
            const def = fonte.definicao;
            const diff = diferencaContraVistos(consulta.itens, def.campoChave, fonte.vistos);
            Object.assign(resumo, {
                itens: consulta.itens.length, novos: diff.novos.length, mudados: diff.mudados.length, iguais: diff.iguais.length, semChave: diff.semChave.length,
            });
            const avisosDeForma = [
                diff.semChave.length ? `${diff.semChave.length} sem o campo-chave "${def.campoChave}"` : '',
                diff.chavesRepetidas.length ? `chaves repetidas: ${diff.chavesRepetidas.slice(0, 5).join(', ')}` : '',
                consulta.naoObjeto ? `${consulta.naoObjeto} que não são objeto` : '',
            ].filter(Boolean).join('; ');
            const quando = this.agora().toISOString();

            if (!fonte.jaObservada) {
                store.emTransacao(() => {
                    store.gravarObservacao(fonteId, diff.vistos, consulta.itens);
                    store.registrarRodada(responsabilidades.map(r => r.id), quando);
                    this.registrarSucesso(fonte, cb, quando, resumo);
                });
                log.info(`[VIGIA] fonte #${fonteId} primeira rodada (responsabilidades ${quem}): ${consulta.itens.length} itens gravados, nenhum aviso${avisosDeForma ? ` (${avisosDeForma})` : ''}`);
                return fim('primeira');
            }

            const observados = [
                ...diff.novos.map(x => ({ ...x, novo: true, camposMudados: [] as string[] })),
                ...diff.mudados.map(x => ({ ...x, novo: false })),
                ...diff.iguais.map(x => ({ ...x, novo: false, camposMudados: [] as string[] })),
            ];
            const indeterminados: string[] = [];
            store.emTransacao(() => {
                for (const resp of responsabilidades) {
                    const abertas = new Map(store.ocorrenciasAbertas(resp.id).map(o => [o.chave, o.id]));
                    for (const regra of resp.especificacao.regras.filter(r => r.fonteId === fonteId)) {
                        for (const obs of observados) {
                            const avaliacao = avaliarCondicao(regra.condicao, obs.item, { novo: obs.novo, camposMudados: obs.camposMudados });
                            const chave = `${regra.id}:${obs.chave}`;
                            if (avaliacao.veredito === 'verdadeiro') {
                                const r = store.abrirOcorrencia({
                                    responsabilidadeId: resp.id, fonteId, consultadaEm: quando, chaveDoItem: obs.chave,
                                    camposObservados: obs.item, regra, comparacoes: avaliacao.comparacoes,
                                    prioridade: regra.prioridade, origemDaPrioridade: `regra ${regra.id}`, chave,
                                });
                                if (r.criada) resumo.abertas.push(r.id); else resumo.repetidas++;
                            } else if (avaliacao.veredito === 'falso') {
                                const aberta = abertas.get(chave);
                                if (aberta !== undefined && store.encerrarOcorrencia(aberta)) { resumo.encerradas.push(aberta); abertas.delete(chave); }
                            } else {
                                resumo.indeterminadas++;
                                if (indeterminados.length < 5) {
                                    const motivo = avaliacao.comparacoes.filter(c => c.veredito === 'indeterminado').map(c => `${c.campo ?? c.condicao}: ${c.motivo}`).join('; ');
                                    indeterminados.push(`#${resp.id}/${regra.id}/${obs.chave} (${motivo})`);
                                }
                            }
                        }
                    }
                }
                store.gravarObservacao(fonteId, diff.vistos, consulta.itens);
                store.registrarRodada(responsabilidades.map(r => r.id), quando);
                this.registrarSucesso(fonte, cb, quando, resumo);
            });
            const partes = [
                `${resumo.itens} itens (novos ${resumo.novos}, mudados ${resumo.mudados}, iguais ${resumo.iguais})`,
                `ocorrências: abertas ${resumo.abertas.length ? resumo.abertas.map(i => `#${i}`).join(',') : '0'}, repetidas ${resumo.repetidas}, encerradas ${resumo.encerradas.length ? resumo.encerradas.map(i => `#${i}`).join(',') : '0'}`,
                resumo.indeterminadas ? `indeterminadas ${resumo.indeterminadas}: ${indeterminados.join('; ')}` : '',
                avisosDeForma,
            ].filter(Boolean);
            log.info(`[VIGIA] fonte #${fonteId} rodada (responsabilidades ${quem}): ${partes.join(' | ')} | ${Date.now() - inicio} ms, sem modelo`);
            return fim('ok');
        } finally {
            this.emAndamento.delete(fonteId);
        }
    }
}
