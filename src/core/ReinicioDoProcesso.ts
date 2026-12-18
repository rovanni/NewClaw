/**
 * ReinicioDoProcesso — o NewClaw avisa quando desliga e quando volta, e retoma o pedido que o reinício cortou (ADR-050).
 *
 * Incidente (VPS, 10/12/2026 09:02): a atualização automática do sistema (`apt-get upgrade` + needrestart) reiniciou o PM2
 * no meio de um pedido por voz no Telegram. A mensagem ficou gravada na conversa, sem resposta, e ninguém avisou: a pessoa
 * só soube quando perguntou "Cadê a resposta?", 26 minutos depois. O mesmo reinício já tinha acontecido em 12/11, 13/11 e
 * 09/12/2026.
 *
 * Dois registros, os dois fatos gravados no SQLite (nada é deduzido da conversa):
 *  - `turnos_em_andamento`: o turno entra quando começa (MessageBus, `processing_start`) e sai quando termina, com
 *    resposta ou com erro. O que sobra no boot é exatamente o que o processo anterior não terminou.
 *  - `ciclos_do_processo`: cada boot abre um ciclo; o desligamento normal (SIGINT/SIGTERM) grava hora e sinal. Ciclo sem
 *    desligamento gravado = o processo parou sem passar pelo desligamento normal (queda, SIGKILL, energia).
 *
 * Cada pedido é retomado uma vez só (`retomadas`): se o processo cair de novo no meio da retomada, a pessoa é avisada e
 * nada se repete sozinho, para um pedido que derruba o processo não virar um laço.
 *
 * O que o turno já tinha feito também fica no registro (`fatos`), e vai para o pedido retomado. Achado da 1ª retomada real
 * (VPS, 10/12/2026 19:18): o pedido de um vídeo foi cortado quando o vídeo já estava pronto, esperando a entrega no fim do
 * objetivo. A retomada recebeu só o texto do pedido: perdeu o complemento que a pessoa mandou durante o turno
 * ("Transcrição"), refez a análise e perguntou o que a voz devia falar, em vez de entregar o vídeo.
 */
import type Database from 'better-sqlite3';
import { createLogger } from '../shared/AppLogger';
import { fusoLocal, horaLocalComFuso, quandoParaOUsuario } from '../shared/horaLocal';

const log = createLogger('ReinicioDoProcesso');

/** Um turno que estava em andamento: o bastante para avisar a conversa e reenviar o pedido. */
export interface TurnoEmAndamento {
    correlationId: string;
    canal: string;
    usuario: string;
    conversa: string;
    texto: string;
    /** `metadata` da mensagem (ex.: modalidade fala, ADR-048), em JSON. */
    metadata: Record<string, unknown> | undefined;
    iniciadoEm: Date;
    /** Quantas vezes este pedido já foi retomado depois de um reinício. */
    retomadas: number;
    /** O que o turno já tinha recebido e produzido (ausente: nada anotado). */
    fatos?: FatosDoTurno;
}

/** Fatos anotados durante o turno, todos observados por quem os produziu (nada deduzido). */
export interface FatosDoTurno {
    /** Textos que a pessoa mandou durante o turno e que entraram nele como complemento (MessageBus). */
    complementos: string[];
    /** Arquivos prontos, à espera da entrega no fim do objetivo (GoalExecutionLoop, entrega adiada). */
    prontos: string[];
    /** Arquivos já entregues à pessoa durante o turno. */
    entregues: string[];
}

function fatosVazios(): FatosDoTurno { return { complementos: [], prontos: [], entregues: [] }; }

function lerFatos(json: string | null): FatosDoTurno | undefined {
    if (!json) return undefined;
    try {
        const f = JSON.parse(json) as Partial<FatosDoTurno>;
        const lista = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
        return { complementos: lista(f.complementos), prontos: lista(f.prontos), entregues: lista(f.entregues) };
    } catch { return undefined; }
}

/** O ciclo anterior do processo, como ficou gravado. */
export interface CicloAnterior {
    iniciadoEm: Date;
    /** Ausente: o processo parou sem passar pelo desligamento normal. */
    desligadoEm?: Date;
    motivo?: string;
}

/** Uma conversa (ou o painel, `canal: 'painel'`). */
export interface Destino { canal: string; conversa: string }

export interface Aviso { destino: Destino; texto: string }

/** O pedido cortado, pronto para voltar à fila da mesma conversa. */
export interface PedidoRetomado {
    correlationIdOriginal: string;
    canal: string;
    usuario: string;
    conversa: string;
    texto: string;
    metadata: Record<string, unknown>;
}

/** Campo do `metadata` com o número de retomadas do pedido. */
export const RETOMADAS = 'retomadasAposReinicio';

/** Limite do trecho do pedido citado nos avisos (só para a pessoa reconhecer qual era; o agente recebe o texto inteiro). */
const TRECHO = 120;

function trecho(texto: string): string {
    const t = texto.replace(/\s+/g, ' ').trim();
    return t.length > TRECHO ? `${t.slice(0, TRECHO)}…` : t;
}

/** "o sinal SIGINT (pedido para desligar)" — o fato observado, sem supor quem mandou. */
export function descreverMotivo(motivo: string | undefined): string {
    // 18/12/2026: a explicação vem antes do nome técnico (antes: "o sinal SIGINT (pedido para desligar)").
    if (motivo === 'SIGINT' || motivo === 'SIGTERM') return `um pedido para desligar (sinal ${motivo})`;
    return motivo ? `"${motivo}"` : 'motivo não registrado';
}

export class ReinicioDoProcesso {
    private cicloAtual: number | null = null;
    /** Depois do aviso de desligamento, os turnos citados nele ficam no registro: o aviso prometeu retomá-los. */
    private desligando = false;

    constructor(private readonly db: Database.Database) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS turnos_em_andamento (
                correlation_id TEXT PRIMARY KEY,
                canal TEXT NOT NULL,
                usuario TEXT NOT NULL,
                conversa TEXT NOT NULL,
                texto TEXT NOT NULL,
                metadata TEXT,
                iniciado_em TEXT NOT NULL,
                retomadas INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS ciclos_do_processo (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                iniciado_em TEXT NOT NULL,
                desligado_em TEXT,
                motivo TEXT
            );
        `);
        // Bancos criados antes dos fatos do turno (ADR-050, revisão de 11/12/2026).
        try { db.exec('ALTER TABLE turnos_em_andamento ADD COLUMN fatos TEXT'); } catch { /* já existe */ }
    }

    // ── Turnos em andamento ─────────────────────────────────────────────────────────────────────────────────────────

    abrir(t: Omit<TurnoEmAndamento, 'iniciadoEm' | 'retomadas'> & { iniciadoEm?: Date }): void {
        const retomadas = typeof t.metadata?.[RETOMADAS] === 'number' ? (t.metadata[RETOMADAS] as number) : 0;
        let metadata: string | null = null;
        try { metadata = t.metadata ? JSON.stringify(t.metadata) : null; } catch { metadata = null; }
        this.db.prepare(`INSERT OR REPLACE INTO turnos_em_andamento
            (correlation_id, canal, usuario, conversa, texto, metadata, iniciado_em, retomadas) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(t.correlationId, t.canal, t.usuario, t.conversa, t.texto, metadata, (t.iniciadoEm ?? new Date()).toISOString(), retomadas);
    }

    fechar(correlationId: string): void {
        // Um turno que termina enquanto os serviços param (a resposta chega e a entrega falha com os canais já parados)
        // não sai do registro: o aviso de desligamento disse "retomo quando voltar". Efeito repetido é o risco aceito.
        if (this.desligando) return;
        this.db.prepare('DELETE FROM turnos_em_andamento WHERE correlation_id = ?').run(correlationId);
    }

    /**
     * Complemento que entrou no turno em andamento desta pessoa neste canal (a fila é serial por conversa: há no máximo um).
     * Quem chama é o MessageBus, no desvio do complemento; a mensagem do complemento tem outro correlationId.
     */
    anotarComplemento(canal: string, usuario: string, texto: string): void {
        const linhas = this.db.prepare('SELECT correlation_id FROM turnos_em_andamento WHERE canal = ? AND usuario = ?')
            .all(canal, usuario) as Array<{ correlation_id: string }>;
        for (const l of linhas) this.anotar(l.correlation_id, f => f.complementos.push(texto));
    }

    /** Arquivo pronto (entrega adiada para o fim do objetivo) ou já entregue, no turno `correlationId`. */
    anotarArquivo(correlationId: string, estado: 'pronto' | 'entregue', caminho: string): void {
        this.anotar(correlationId, f => {
            const lista = estado === 'pronto' ? f.prontos : f.entregues;
            if (!lista.includes(caminho)) lista.push(caminho);
        });
    }

    private anotar(correlationId: string, mudar: (f: FatosDoTurno) => void): void {
        const linha = this.db.prepare('SELECT fatos FROM turnos_em_andamento WHERE correlation_id = ?').get(correlationId) as
            { fatos: string | null } | undefined;
        if (!linha) return;   // turno já fechado (ou nunca registrado): não há o que anotar
        const fatos = lerFatos(linha.fatos) ?? fatosVazios();
        mudar(fatos);
        this.db.prepare('UPDATE turnos_em_andamento SET fatos = ? WHERE correlation_id = ?').run(JSON.stringify(fatos), correlationId);
    }

    emAndamento(): TurnoEmAndamento[] {
        const linhas = this.db.prepare('SELECT * FROM turnos_em_andamento ORDER BY iniciado_em').all() as Array<{
            correlation_id: string; canal: string; usuario: string; conversa: string; texto: string;
            metadata: string | null; iniciado_em: string; retomadas: number; fatos: string | null;
        }>;
        return linhas.map(l => {
            let metadata: Record<string, unknown> | undefined;
            try { metadata = l.metadata ? JSON.parse(l.metadata) : undefined; } catch { metadata = undefined; }
            const fatos = lerFatos(l.fatos);
            return {
                correlationId: l.correlation_id, canal: l.canal, usuario: l.usuario, conversa: l.conversa, texto: l.texto,
                metadata, iniciadoEm: new Date(l.iniciado_em), retomadas: l.retomadas, ...(fatos ? { fatos } : {}),
            };
        });
    }

    /** No boot: os turnos que o processo anterior não terminou. Saem do registro já aqui — cada um é tratado uma vez. */
    consumirInterrompidos(): TurnoEmAndamento[] {
        const turnos = this.emAndamento();
        this.db.prepare('DELETE FROM turnos_em_andamento').run();
        return turnos;
    }

    // ── Ciclos do processo ──────────────────────────────────────────────────────────────────────────────────────────

    /** Abre o ciclo deste boot e devolve o anterior (undefined na primeira vez que esta instalação liga). */
    registrarInicio(agora: Date = new Date()): CicloAnterior | undefined {
        const anterior = this.db.prepare('SELECT * FROM ciclos_do_processo ORDER BY id DESC LIMIT 1').get() as
            { iniciado_em: string; desligado_em: string | null; motivo: string | null } | undefined;
        this.cicloAtual = Number(this.db.prepare('INSERT INTO ciclos_do_processo (iniciado_em) VALUES (?)').run(agora.toISOString()).lastInsertRowid);
        if (!anterior) return undefined;
        return {
            iniciadoEm: new Date(anterior.iniciado_em),
            ...(anterior.desligado_em ? { desligadoEm: new Date(anterior.desligado_em) } : {}),
            ...(anterior.motivo ? { motivo: anterior.motivo } : {}),
        };
    }

    registrarDesligamento(motivo: string, agora: Date = new Date()): void {
        this.desligando = true;
        if (this.cicloAtual === null) return;
        this.db.prepare('UPDATE ciclos_do_processo SET desligado_em = ?, motivo = ? WHERE id = ?').run(agora.toISOString(), motivo, this.cicloAtual);
        log.info(`ciclo_encerrado id=${this.cicloAtual} motivo=${motivo}`);
    }

    // ── Textos dos avisos (fixos em pt-BR: no desligamento não há turno de modelo para verbalizar; gap conhecido) ───

    static avisoDeDesligamento(motivo: string, agora: Date, turnosDaConversa: TurnoEmAndamento[], pedidosEmAndamento = turnosDaConversa.length): string {
        const partes = [`⏸️ Vou desligar agora, ${quandoParaOUsuario(agora, agora)}, porque recebi ${descreverMotivo(motivo)}.`];
        for (const t of turnosDaConversa) partes.push(`Ficou no meio o seu pedido «${trecho(t.texto)}». Retomo quando voltar.`);
        // 18/12/2026: o silêncio deixava a dúvida — quem lê não sabia se havia trabalho no meio. Fato do registro de turnos,
        // de TODAS as conversas (`pedidosEmAndamento`): um pedido do painel vai para outro destino e não está nesta lista.
        if (pedidosEmAndamento === 0) partes.push('Nenhum pedido está em andamento.');
        partes.push(ReinicioDoProcesso.linhaDoFuso(agora));
        return partes.join('\n');
    }

    /**
     * `pedidosNoMeio`: quantos pedidos o processo anterior deixou no meio, em TODAS as conversas (o registro de turnos) — um
     * pedido feito no painel tem outro destino. Zero vira uma frase: sem ela, quem lê não sabe se havia trabalho em
     * andamento (pedido de 17/12/2026).
     */
    static avisoDeVolta(agora: Date, anterior: CicloAnterior, pedidosNoMeio = 0, comFuso = true): string {
        // O tempo fora só existe quando o desligamento foi registrado — sem ele, não há de onde medir.
        const fora = anterior.desligadoEm ? ReinicioDoProcesso.tempoFora(anterior.desligadoEm, agora) : '';
        const desligou = anterior.desligadoEm
            // "por o sinal" (17/12/2026): o motivo vem com artigo; a frase ("porque recebi …") já o acomoda.
            ? `Desliguei ${quandoParaOUsuario(anterior.desligadoEm, agora)}${anterior.motivo ? `, porque recebi ${descreverMotivo(anterior.motivo)}` : ' (motivo não registrado)'}.`
            : `O desligamento anterior não ficou registrado: o processo parou sem passar pelo desligamento normal. Tinha ligado ${quandoParaOUsuario(anterior.iniciadoEm, agora)}.`;
        const nadaNoMeio = pedidosNoMeio === 0 ? ' Nenhum pedido ficou pela metade.' : '';
        // 18/12/2026 (medição): hora sem data no mesmo dia, sem parêntese dentro de parêntese; o fuso sai uma vez, no fim.
        // `comFuso` falso: quem junta este aviso a outros (planoDaVolta) põe o fuso uma vez, no fim da mensagem inteira.
        return `▶️ Voltei ${quandoParaOUsuario(agora, agora)}${fora ? `, depois de ${fora} fora` : ''}. ${desligou}${nadaNoMeio}${comFuso ? ` ${ReinicioDoProcesso.linhaDoFuso(agora)}` : ''}`;
    }

    /** O fuso dos horários do aviso, dito uma vez: a hora é a desta máquina, que pode não ser a de quem lê. */
    static linhaDoFuso(agora: Date): string {
        return `Horário desta máquina: ${fusoLocal(agora)}.`;
    }

    /** Duração entre o desligamento e a volta, em palavras. Relógio que andou para trás (ajuste de hora) = sem duração. */
    static tempoFora(desligadoEm: Date, agora: Date): string {
        const ms = agora.getTime() - desligadoEm.getTime();
        if (!Number.isFinite(ms) || ms < 0) return '';
        const min = Math.round(ms / 60_000);
        if (min < 1) return 'menos de 1 min';
        if (min < 60) return `${min} min`;
        const h = Math.floor(min / 60), resto = min % 60;
        return resto ? `${h} h ${resto} min` : `${h} h`;
    }

    static avisoDeRetomada(t: TurnoEmAndamento, vaiRetomar: boolean, agora: Date = new Date()): string {
        return vaiRetomar
            ? `↩️ Fui reiniciado no meio do seu pedido feito ${quandoParaOUsuario(t.iniciadoEm, agora)}: «${trecho(t.texto)}». Já estou continuando.`
            : `⚠️ Fui reiniciado de novo no meio do mesmo pedido («${trecho(t.texto)}»). Não vou repetir sozinho: mande de novo se ainda precisar.`;
    }

    // ── Planos (funções puras: quem recebe o quê; quem entrega é o AgentController) ────────────────────────────────

    /** Junta, por conversa, o que cada uma precisa ouvir: o dono recebe o aviso geral; quem tinha pedido, o dele. */
    static porConversa(dono: Destino, turnos: TurnoEmAndamento[]): Array<{ destino: Destino; dono: boolean; turnos: TurnoEmAndamento[] }> {
        const mapa = new Map<string, { destino: Destino; dono: boolean; turnos: TurnoEmAndamento[] }>();
        const chave = (d: Destino) => `${d.canal}:${d.conversa}`;
        mapa.set(chave(dono), { destino: dono, dono: true, turnos: [] });
        for (const t of turnos) {
            // O canal web não avisa sozinho (ADR-049): o aviso de um pedido feito no painel vai para os avisos do painel.
            const d = t.canal === 'web' ? { canal: 'painel', conversa: '' } : { canal: t.canal, conversa: t.conversa };
            if (!mapa.has(chave(d))) mapa.set(chave(d), { destino: d, dono: false, turnos: [] });
            mapa.get(chave(d))!.turnos.push(t);
        }
        return [...mapa.values()];
    }

    static planoDoDesligamento(motivo: string, agora: Date, dono: Destino, turnos: TurnoEmAndamento[]): Aviso[] {
        return ReinicioDoProcesso.porConversa(dono, turnos)
            .map(({ destino, turnos: daConversa }) => ({ destino, texto: ReinicioDoProcesso.avisoDeDesligamento(motivo, agora, daConversa, turnos.length) }));
    }

    /** Os avisos da volta e os pedidos a reenviar. Pedido que já era uma retomada é só avisado (proteção contra laço). */
    static planoDaVolta(agora: Date, dono: Destino, anterior: CicloAnterior | undefined, interrompidos: TurnoEmAndamento[]): { avisos: Aviso[]; retomadas: PedidoRetomado[] } {
        if (!anterior && interrompidos.length === 0) return { avisos: [], retomadas: [] };
        const avisos: Aviso[] = [];
        for (const { destino, dono: ehDono, turnos } of ReinicioDoProcesso.porConversa(dono, interrompidos)) {
            const linhas: string[] = [];
            if (anterior && ehDono) linhas.push(ReinicioDoProcesso.avisoDeVolta(agora, anterior, interrompidos.length, false));
            for (const t of turnos) linhas.push(ReinicioDoProcesso.avisoDeRetomada(t, t.retomadas < 1, agora));
            // O fuso uma vez, no fim da mensagem inteira — antes ia no fim do aviso de volta e as retomadas vinham depois,
            // deixando-o no meio (rodada com o Qwen4, 18/12/2026). Só quando algum aviso mostra hora: o de volta sempre
            // mostra; o de repetição ("Fui reiniciado de novo…") não mostra nenhuma.
            if ((anterior && ehDono) || turnos.some(t => t.retomadas < 1)) linhas.push(ReinicioDoProcesso.linhaDoFuso(agora));
            if (linhas.length > 0) avisos.push({ destino, texto: linhas.join('\n') });
        }
        const motivo = anterior?.desligadoEm ? descreverMotivo(anterior.motivo) : 'parada sem o desligamento normal';
        const retomadas = interrompidos.filter(t => t.retomadas < 1).map(t => ({
            correlationIdOriginal: t.correlationId,
            canal: t.canal, usuario: t.usuario, conversa: t.conversa,
            texto: ReinicioDoProcesso.fatoDaRetomada(t, motivo, agora),
            metadata: { ...(t.metadata ?? {}), [RETOMADAS]: t.retomadas + 1 },
        }));
        return { avisos, retomadas };
    }

    /** Fato para o agente no pedido retomado (mesmo formato do [DISPARO ATRASADO] do agendador). */
    static fatoDaRetomada(t: TurnoEmAndamento, motivo: string, agora: Date): string {
        const base = `[RETOMADA APÓS REINÍCIO: este pedido chegou em ${horaLocalComFuso(t.iniciadoEm)} e o NewClaw foi reiniciado antes de responder ` +
            `— motivo: ${motivo}; agora é ${horaLocalComFuso(agora)}. O usuário já foi avisado de que você está continuando. ` +
            `Arquivos, envios e outras ações deste pedido podem já ter acontecido antes do reinício: confira o que existe antes de repetir.] ${t.texto}`;
        const f = t.fatos;
        if (!f) return base;
        const partes = [base];
        if (f.complementos.length > 0) {
            partes.push(`[COMPLEMENTOS: durante este pedido, antes do reinício, o usuário mandou também: ${f.complementos.map(c => `«${c}»`).join('; ')}.]`);
        }
        // Pronto e depois entregue conta só como entregue.
        const prontos = f.prontos.filter(p => !f.entregues.includes(p));
        if (prontos.length > 0) {
            partes.push(`[JÁ PRODUZIDO, AINDA NÃO ENTREGUE: antes do reinício este pedido deixou pronto, esperando a entrega no fim, ` +
                `${prontos.join(', ')}. Confira se existe e está completo; se estiver, entregue em vez de refazer.]`);
        }
        if (f.entregues.length > 0) {
            partes.push(`[JÁ ENTREGUE ao usuário antes do reinício: ${f.entregues.join(', ')}. Não entregue de novo.]`);
        }
        return partes.join('\n');
    }
}
