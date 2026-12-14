/**
 * VigiaDasFontes — nível 0 das responsabilidades delegadas (ADR-056, seções 2 e 4; sprint RD-2).
 *
 * Cada fonte em uso tem UMA tarefa no agendador existente, que serve de relógio. No disparo, a fonte é consultada uma
 * vez pela ferramenta declarada (ou pelo comando aprovado), sem modelo; a saída JSON vira itens; os itens são
 * comparados com o último visto; as regras de todas as responsabilidades ativas daquela fonte são avaliadas; o que a
 * regra pega vira ocorrência `pendente` no banco. Nada aqui chama modelo nem entrega aviso (RD-4).
 *
 * Regras que valem desde já:
 * - falha da consulta nunca é "nada mudou": a rodada com falha não toca no último visto e não abre nem encerra nada
 *   (ADR seção 8, item 1). Classificação, disjuntor e cegueira são da RD-3;
 * - a primeira rodada de uma fonte só grava o que viu (ADR seção 4);
 * - permissão: se o modo atual pede aprovação para a consulta, ela só roda com a versão atual de alguma
 *   responsabilidade da fonte aprovada pelo dono (D1; ADR seção 10: "se o modo cair, o gate volta a pedir aprovação").
 */
import { createLogger } from '../shared/AppLogger';
import { ToolResult } from '../loop/agentLoopTypes';
import {
    ResponsabilidadesStore, VigiaFonte, DefinicaoDaFonte, Responsabilidade, INTERVALOS_ACEITOS_S,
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
}

type ResultadoDaConsulta =
    | { ok: true; itens: Item[]; naoObjeto: number }
    | { ok: false; motivo: string; bloqueadaPeloModo?: boolean };

export type SituacaoDaRodada = 'sem_fonte' | 'sem_responsabilidade' | 'em_andamento' | 'falha' | 'bloqueada' | 'primeira' | 'ok';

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
    ms: number;
}

function ehObjeto(v: unknown): v is Item {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** A chamada que consulta a fonte: ferramenta com argumentos fixos, ou o comando aprovado pelo `exec_command`. */
export function chamadaDaFonte(def: DefinicaoDaFonte): { nome: string; argumentos: Record<string, unknown> } {
    if (def.tipo === 'ferramenta') return { nome: def.ferramenta, argumentos: def.argumentos };
    const comando = def.host ? `ssh://${def.host}/${def.comando}` : def.comando;
    return { nome: 'exec_command', argumentos: { command: comando, ...(def.shell ? { shell: def.shell } : {}) } };
}

/** Saída da ferramenta → itens. Qualquer coisa fora do formato declarado é falha, com o fato. */
export function itensDaSaida(def: DefinicaoDaFonte, r: ToolResult): ResultadoDaConsulta {
    if (r.processoEmAndamento !== undefined) {
        return { ok: false, motivo: `o comando não terminou (segue em segundo plano com o nº ${r.processoEmAndamento})` };
    }
    if (!r.success) {
        const extra = [r.statusHttp !== undefined ? `HTTP ${r.statusHttp}` : '', r.exitCode !== undefined ? `código de saída ${r.exitCode}` : ''].filter(Boolean).join(', ');
        return { ok: false, motivo: `${(r.error || r.output || 'a ferramenta falhou sem mensagem').slice(0, 300)}${extra ? ` (${extra})` : ''}` };
    }
    let dados: unknown;
    try { dados = JSON.parse(r.output); } catch {
        return { ok: false, motivo: `a saída não é JSON (${r.output.length} caracteres; começo: ${JSON.stringify(r.output.slice(0, 120))})` };
    }
    let bruto: unknown = dados;
    if (def.caminhoDosItens) {
        if (!ehObjeto(dados)) return { ok: false, motivo: `a saída não é um objeto; o caminho "${def.caminhoDosItens}" não se aplica` };
        bruto = lerCampo(dados, def.caminhoDosItens);
        if (bruto === undefined) return { ok: false, motivo: `o caminho "${def.caminhoDosItens}" não existe na saída` };
    }
    const lista = Array.isArray(bruto) ? bruto : ehObjeto(bruto) ? [bruto] : null;
    if (!lista) return { ok: false, motivo: `a saída não é objeto nem lista (é ${bruto === null ? 'null' : typeof bruto})` };
    const meta: Record<string, number> = {};
    if (r.statusHttp !== undefined) meta.statusHttp = r.statusHttp;
    if (r.exitCode !== undefined) meta.codigoDeSaida = r.exitCode;
    const objetos = lista.filter(ehObjeto);
    // Status HTTP e código de saída viram campo do item (`_fonte.statusHttp`, `_fonte.codigoDeSaida`), para a regra comparar.
    const itens = Object.keys(meta).length ? objetos.map(i => ({ ...i, _fonte: meta })) : objetos;
    return { ok: true, itens, naoObjeto: lista.length - objetos.length };
}

export class VigiaDasFontes {
    private readonly emAndamento = new Set<number>();
    private readonly agora: () => Date;

    constructor(private readonly deps: DependenciasDaVigia) {
        this.agora = deps.agora ?? (() => new Date());
    }

    // ── Relógio ──

    /** Põe o relógio da fonte de acordo com as responsabilidades: cria, troca o intervalo, pausa ou retoma a tarefa. */
    sincronizarFonte(fonteId: number): void {
        const { store, agendador } = this.deps;
        const fonte = store.obterFonte(fonteId);
        if (!fonte) { log.warn(`[VIGIA] fonte #${fonteId} não existe; nada a sincronizar`); return; }
        const intervalo = store.intervaloDaFonte(fonteId);
        let tarefa = fonte.tarefaDoAgendadorId !== null ? agendador.getTask(fonte.tarefaDoAgendadorId) : undefined;
        if (intervalo === null) {
            if (tarefa && tarefa.active) {
                agendador.toggleTask(tarefa.id, false);
                log.info(`[VIGIA] fonte #${fonteId} pausada (tarefa #${tarefa.id}): nenhuma responsabilidade ativa`);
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

    private async consultar(fonte: VigiaFonte, responsabilidades: Responsabilidade[]): Promise<ResultadoDaConsulta> {
        const { nome, argumentos } = chamadaDaFonte(fonte.definicao);
        if (this.deps.precisaDeAprovacao(nome, argumentos)) {
            const aprovada = responsabilidades.find(r => r.aprovadaNaVersao !== null && r.aprovadaNaVersao === r.versao);
            if (!aprovada) {
                return {
                    ok: false, bloqueadaPeloModo: true,
                    motivo: `o modo atual pede aprovação para ${nome} e nenhuma responsabilidade ativa desta fonte tem a versão atual aprovada pelo dono`,
                };
            }
        }
        let resultado: ToolResult;
        try { resultado = await this.deps.executarFerramenta(nome, argumentos); } catch (err) {
            return { ok: false, motivo: `a ferramenta ${nome} lançou erro: ${err instanceof Error ? err.message : String(err)}` };
        }
        return itensDaSaida(fonte.definicao, resultado);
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
        this.emAndamento.add(fonteId);
        try {
            const consulta = await this.consultar(fonte, responsabilidades);
            const quem = responsabilidades.map(r => `#${r.id}`).join(',');
            if (!consulta.ok) {
                const situacao: SituacaoDaRodada = consulta.bloqueadaPeloModo ? 'bloqueada' : 'falha';
                log.warn(`[VIGIA] fonte #${fonteId} ${situacao === 'bloqueada' ? 'BLOQUEADA' : 'FALHOU'} (responsabilidades ${quem}): ${consulta.motivo}. Último visto mantido; nada aberto nem encerrado`);
                return fim(situacao, consulta.motivo);
            }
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
