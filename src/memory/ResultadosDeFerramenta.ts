/**
 * O resultado inteiro de uma ferramenta, guardado no banco (ADR-061).
 *
 * O corte da ferramenta, o registro do objetivo (300 caracteres) e o reinício do processo perdiam o que ela devolveu, e o
 * agente repetia o comando para ver o resto. Aqui fica a versão mascarada do texto inteiro, lida pelo `read_document`.
 *
 * Quem grava é um lugar só, a fronteira por onde toda ferramenta passa (`comSegredos`, ToolRegistry), e o objetivo, para a
 * resposta de uma etapa do agente. Quem lê confere sempre a conversa de origem.
 */
import type Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { deflateRawSync, inflateRawSync } from 'zlib';
import { createLogger } from '../shared/AppLogger';
import { errorMessage } from '../shared/errors';
import { mascararSegredos, ocultarCredenciais } from '../shared/segredos';
import { conversaDoTurno, passoDoTurno } from '../shared/turnCancellation';
import type { ReferenciaDoResultado } from '../shared/domainTypes';

const log = createLogger('ResultadosDeFerramenta');

/** Saída até este tamanho cabe inteira no registro do objetivo (`ATTEMPT_OUTPUT_EVIDENCE_LIMIT`): não há o que guardar. */
export const TAMANHO_MINIMO_PARA_GUARDAR = 300;

/** O maior texto guardado, em caracteres: o mesmo teto da saída do `exec_command`. O que passa é guardado como incompleto. */
export const TAMANHO_MAXIMO_GUARDADO = 1024 * 1024;

/**
 * O texto vai comprimido. A cada 4 MB gravados, o SQLite passa o que está no WAL para o arquivo e espera o disco: no servidor
 * Linux, até 1 s com todas as conversas paradas. Comprimir 1 MB custa 7 ms, e uma saída típica encolhe umas cinco vezes.
 */
const comprimir = (texto: string): Buffer => deflateRawSync(texto, { level: 1 });
const expandir = (dado: unknown): string => inflateRawSync(dado as Buffer).toString('utf8');

const DIAS_DE_USO_PADRAO = 7;

/** Quantos dias de uso um resultado fica guardado (`RESULTADOS_DIAS_DE_USO`). Valor que não é inteiro positivo não vale. */
export function diasDeUsoGuardados(env: NodeJS.ProcessEnv = process.env): number {
    const n = Number(env.RESULTADOS_DIAS_DE_USO);
    return Number.isInteger(n) && n > 0 ? n : DIAS_DE_USO_PADRAO;
}

/** Como o agente aponta para um resultado: vai no `filename` do `read_document`. */
export const PREFIXO_DO_RESULTADO = 'resultado:';
const FORMATO_DO_ID = /^resultado:(\d{4})(\d{2})(\d{2})-[0-9a-f]{10}$/;

export interface ResultadoGuardado extends ReferenciaDoResultado {
    ferramenta: string;
    /** O que foi pedido, numa linha e sem segredo (`descreverPedido`). */
    pedido: string;
    texto: string;
    /** Quantas credenciais desconhecidas do cofre foram ocultadas antes de guardar. */
    ocultadas: number;
    /** Quantos caracteres quem chamou viu: menos que `tamanho` quando a ferramenta cortou. */
    mostrado: number;
}

export type LeituraDoResultado =
    | { situacao: 'achado'; resultado: ResultadoGuardado }
    | { situacao: 'vencido'; guardadoEm: string; dias: number }
    | { situacao: 'desconhecido' };

export interface ParaGuardar {
    ferramenta: string;
    texto: string;
    /** O que foi pedido à ferramenta (os argumentos) ou à etapa: é por ele que o resultado é reconhecido depois. */
    pedido: unknown;
    /** O texto já chegou incompleto à ferramenta (comando interrompido, por exemplo). */
    incompleto?: boolean;
    /** Quantos caracteres quem chamou viu. Ausente: o texto inteiro. */
    mostrado?: number;
    /** Ausentes: os do turno em que o código roda. */
    conversa?: string;
    objetivo?: string;
}

/** Até onde o pedido é guardado, e quanto dele aparece na lista: serve para reconhecer o resultado, não para repetir a ação. */
const TAMANHO_DO_PEDIDO = 500;
const PEDIDO_NA_LISTA = 160;
/** Quantos resultados anteriores vão no contexto de um turno novo. Os outros são contados, e o `read_document` os lista. */
const RESULTADOS_NO_CONTEXTO = 5;

const ate = (texto: string, limite: number): string => texto.length > limite ? `${texto.slice(0, limite)}… [+${texto.length - limite} caracteres]` : texto;

/** O pedido numa linha, sem segredo. Fora do limite, o corte é dito. */
function descreverPedido(pedido: unknown): string {
    const texto = typeof pedido === 'string' ? pedido : JSON.stringify(pedido) ?? '';
    return ate(ocultarCredenciais(mascararSegredos(texto)).texto.replace(/\s+/g, ' ').trim(), TAMANHO_DO_PEDIDO);
}

const p = (n: number): string => String(n).padStart(2, '0');

/** A data na hora local da máquina, `AAAA-MM-DD`. */
export function dataLocal(d: Date): string {
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Objetivo que ainda pode precisar do resultado: em execução, bloqueado ou à espera de aprovação. */
const OBJETIVO_VIVO = `SELECT id FROM goals WHERE status IN ('active', 'executing', 'blocked', 'replanning')`;

export class ResultadosDeFerramenta {
    constructor(private readonly db: Database.Database, private readonly agora: () => Date = () => new Date()) {
        ensureResultadosSchema(db);
    }

    /**
     * Guarda o texto e devolve a referência. `undefined`: nada a guardar (curto, ou fora de uma conversa: sem dono, a leitura
     * não teria como ser restrita). Lança quando o banco recusa: quem chama decide, e nenhum chamador deixa a ferramenta cair.
     */
    guardar(r: ParaGuardar): ReferenciaDoResultado | undefined {
        const conversa = r.conversa ?? conversaDoTurno();
        if (!conversa || r.texto.length <= TAMANHO_MINIMO_PARA_GUARDAR) return undefined;
        // O limite de tamanho entra por último: uma senha partida por ele não seria reconhecida. A folga é para a que começa
        // antes do limite e termina depois.
        const mascarado = mascararSegredos(r.texto), comFolga = TAMANHO_MAXIMO_GUARDADO + 4096;
        const { texto: seguro, ocultadas } = ocultarCredenciais(mascarado.slice(0, comFolga));
        const texto = seguro.slice(0, TAMANHO_MAXIMO_GUARDADO);
        // Pelo texto já mascarado: o marcador pode ser maior que o segredo e empurrar o fim para fora.
        const completo = !r.incompleto && mascarado.length <= comFolga && seguro.length <= TAMANHO_MAXIMO_GUARDADO;
        const quando = this.agora();
        const dia = dataLocal(quando);
        const id = `${PREFIXO_DO_RESULTADO}${dia.replace(/-/g, '')}-${randomBytes(5).toString('hex')}`;
        this.db.prepare(`
            INSERT INTO resultados_de_ferramenta (id, conversa, objetivo, ferramenta, pedido, texto, tamanho, completo, ocultadas, mostrado, dia, criado_em)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, conversa, r.objetivo ?? passoDoTurno()?.goalId ?? null, r.ferramenta, descreverPedido(r.pedido), comprimir(texto), texto.length, completo ? 1 : 0,
            ocultadas, Math.min(r.mostrado ?? texto.length, texto.length), dia, quando.getTime());
        return { id, tamanho: texto.length, completo };
    }

    /** O resultado, só para a conversa que o obteve. O de outra conversa é "desconhecido": nem a existência é revelada. */
    ler(id: string, conversa: string | undefined = conversaDoTurno()): LeituraDoResultado {
        const linha = conversa
            ? this.db.prepare('SELECT * FROM resultados_de_ferramenta WHERE id = ? AND conversa = ?').get(id, conversa) as Record<string, unknown> | undefined
            : undefined;
        if (linha) {
            return { situacao: 'achado', resultado: {
                id, ferramenta: String(linha.ferramenta), pedido: String(linha.pedido), texto: expandir(linha.texto), tamanho: Number(linha.tamanho),
                completo: linha.completo === 1, ocultadas: Number(linha.ocultadas), mostrado: Number(linha.mostrado),
            } };
        }
        // O identificador traz o dia: passado o prazo daquele dia, a limpeza já o apagou (ou apagará).
        const m = FORMATO_DO_ID.exec(id);
        const dias = diasDeUsoGuardados();
        if (m && this.passouDoPrazo(`${m[1]}-${m[2]}-${m[3]}`)) return { situacao: 'vencido', guardadoEm: `${m[3]}/${m[2]}/${m[1]}`, dias };
        return { situacao: 'desconhecido' };
    }

    /**
     * Os resultados de uma conversa, do mais novo para o mais antigo, uma linha cada. Ficam de fora a cópia de uma leitura
     * de outro resultado e, quando dito, os do objetivo em andamento (que já chegam a ele pelas próprias tentativas) e os de
     * antes de a pessoa limpar a sessão (`soNoContexto`).
     */
    listar(conversa: string, opcoes: { menosObjetivo?: string; limite?: number; soNoContexto?: boolean } = {}): { linhas: string[]; total: number } {
        const onde = `conversa = ? AND (objetivo IS NULL OR objetivo <> ?) AND NOT (ferramenta = 'read_document' AND instr(pedido, '"${PREFIXO_DO_RESULTADO}') > 0)${opcoes.soNoContexto ? ' AND fora_do_contexto = 0' : ''}`;
        const quais = [conversa, opcoes.menosObjetivo ?? ''];
        const { total } = this.db.prepare(`SELECT COUNT(*) AS total FROM resultados_de_ferramenta WHERE ${onde}`).get(...quais) as { total: number };
        const linhas = this.db.prepare(`SELECT id, ferramenta, pedido, tamanho, completo, criado_em FROM resultados_de_ferramenta WHERE ${onde}
            ORDER BY criado_em DESC, rowid DESC LIMIT ?`).all(...quais, opcoes.limite ?? -1) as Array<{ id: string; ferramenta: string; pedido: string; tamanho: number; completo: number; criado_em: number }>;
        return { total, linhas: linhas.map(l => {
            const d = new Date(l.criado_em);
            return `- ${l.id} | ${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())} | ${l.ferramenta} ${ate(l.pedido, PEDIDO_NA_LISTA)} | ${l.tamanho} caracteres${l.completo === 1 ? '' : ', INCOMPLETO'}`;
        }) };
    }

    /**
     * A pessoa limpou a sessão (`/clear`): o que já foi obtido deixa de ser apresentado aos turnos novos. Nada é apagado: quem
     * tem o identificador, ou pede a lista ao `read_document`, continua lendo.
     */
    tirarDoContexto(conversa: string): number {
        return this.db.prepare('UPDATE resultados_de_ferramenta SET fora_do_contexto = 1 WHERE conversa = ? AND fora_do_contexto = 0').run(conversa).changes;
    }

    /** Uma pessoa usou o NewClaw hoje (mensagem ou resposta a um pedido de aprovação). Repetir no mesmo dia não soma. */
    registrarDiaDeUso(): void {
        this.db.prepare('INSERT OR IGNORE INTO dias_de_uso (dia) VALUES (?)').run(dataLocal(this.agora()));
    }

    /** Dias de uso já terminados (o de hoje ainda corre), contando o próprio `dia`. */
    private diasDeUsoCompletosDesde(dia: string): number {
        return (this.db.prepare('SELECT COUNT(*) AS n FROM dias_de_uso WHERE dia >= ? AND dia < ?').get(dia, dataLocal(this.agora())) as { n: number }).n;
    }

    /** O que ficou guardado naquele dia (`AAAA-MM-DD`) já completou os dias de uso? Vale também para retomar um objetivo (ADR-057, D7). */
    passouDoPrazo(dia: string): boolean {
        return this.diasDeUsoCompletosDesde(dia) >= diasDeUsoGuardados();
    }

    /**
     * Apaga o que passou do prazo, em dias de USO (dia sem uso não conta), menos o de objetivo ainda vivo. O log diz quanto
     * saiu, nunca o conteúdo.
     */
    limpar(): { resultados: number; caracteres: number } {
        // O dia de uso mais antigo que ainda cabe no prazo: tudo o que foi guardado antes dele já completou os dias.
        const dias = diasDeUsoGuardados();
        const limite = this.db.prepare('SELECT dia FROM dias_de_uso WHERE dia < ? ORDER BY dia DESC LIMIT 1 OFFSET ?')
            .get(dataLocal(this.agora()), dias - 1) as { dia: string } | undefined;
        if (!limite) return { resultados: 0, caracteres: 0 };
        const comObjetivos = this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'goals'`).get() !== undefined;
        const onde = `dia <= ?${comObjetivos ? ` AND (objetivo IS NULL OR objetivo NOT IN (${OBJETIVO_VIVO}))` : ''}`;
        const apagar = this.db.transaction(() => {
            const { n, c } = this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(tamanho), 0) AS c FROM resultados_de_ferramenta WHERE ${onde}`).get(limite.dia) as { n: number; c: number };
            if (n > 0) this.db.prepare(`DELETE FROM resultados_de_ferramenta WHERE ${onde}`).run(limite.dia);
            return { resultados: n, caracteres: c };
        });
        const saiu = apagar();
        if (saiu.resultados > 0) log.info(`[RESULTADOS] limpeza: ${saiu.resultados} resultado(s), ${saiu.caracteres} caracteres (mais de ${dias} dias de uso)`);
        return saiu;
    }
}

/** Chamado por `initializeSchema`, para a tabela existir também onde só o painel abre o banco. */
export function ensureResultadosSchema(db: Database.Database): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS resultados_de_ferramenta (
            id         TEXT PRIMARY KEY,
            conversa   TEXT NOT NULL,
            objetivo   TEXT,
            ferramenta TEXT NOT NULL,
            pedido     TEXT NOT NULL,
            texto      BLOB NOT NULL,
            tamanho    INTEGER NOT NULL,
            completo   INTEGER NOT NULL,
            ocultadas  INTEGER NOT NULL,
            mostrado   INTEGER NOT NULL,
            dia        TEXT NOT NULL,
            criado_em  INTEGER NOT NULL,
            fora_do_contexto INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_resultados_conversa ON resultados_de_ferramenta(conversa);
        CREATE INDEX IF NOT EXISTS idx_resultados_objetivo ON resultados_de_ferramenta(objetivo);
        CREATE INDEX IF NOT EXISTS idx_resultados_dia ON resultados_de_ferramenta(dia);
        CREATE TABLE IF NOT EXISTS dias_de_uso (dia TEXT PRIMARY KEY);
    `);
}

/**
 * O registro deste processo. A fronteira das ferramentas é uma função de módulo (`comSegredos`), sem acesso ao banco: quem
 * o abre (AgentController) o entrega aqui. Ausente (teste, CLI): nada é guardado, e a ferramenta funciona como sempre.
 */
let doProcesso: ResultadosDeFerramenta | undefined;
export function usarResultadosDeFerramenta(r: ResultadosDeFerramenta | undefined): void { doProcesso = r; }
export function resultadosDeFerramenta(): ResultadosDeFerramenta | undefined { return doProcesso; }

/** `guardar` sem derrubar quem chama: a falha vai ao log e volta como `falhou`, para ser dita ao agente. */
export function guardarResultado(r: ParaGuardar): { referencia?: ReferenciaDoResultado; falhou?: true } {
    if (!doProcesso) return {};
    try {
        const referencia = doProcesso.guardar(r);
        return referencia ? { referencia } : {};
    } catch (e) {
        log.error(`[RESULTADOS] não foi possível guardar o resultado de ${r.ferramenta} (${r.texto.length} caracteres): ${errorMessage(e)}`);
        return { falhou: true };
    }
}

/** `ler` sem derrubar quem chama. `undefined`: sem referência, vencido, de outra conversa, ou sem banco (teste, CLI). */
export function resultadoGuardado(r: ReferenciaDoResultado | undefined, conversa?: string): ResultadoGuardado | undefined {
    if (!r) return undefined;
    try {
        const lido = doProcesso?.ler(r.id, conversa);
        return lido?.situacao === 'achado' ? lido.resultado : undefined;
    } catch (e) {
        log.warn(`[RESULTADOS] ${r.id} não pôde ser lido do banco: ${errorMessage(e)}`);
        return undefined;
    }
}

/** O resultado existiu e já foi (ou vai ser) apagado pelo prazo: é diferente de nunca ter sido guardado. */
export function resultadoVencido(r: ReferenciaDoResultado | undefined, conversa?: string): boolean {
    try { return !!r && doProcesso?.ler(r.id, conversa).situacao === 'vencido'; } catch { return false; }
}

/**
 * O que um turno novo precisa saber: o que já foi obtido nesta conversa e onde está. Sem isto, "naquela mesma saída, algo
 * fugiu do comum?" fazia o agente procurar o texto em arquivos ou repetir o comando (teste real, 24/12/2026). É fato, não
 * ordem: o resultado é o daquele momento, e quem decide se ele serve é o agente. Vazio: nada guardado, ou sem banco.
 */
export function blocoDosResultadosGuardados(conversa: string, menosObjetivo?: string): string {
    try {
        const { linhas, total } = doProcesso?.listar(conversa, { menosObjetivo, limite: RESULTADOS_NO_CONTEXTO, soNoContexto: true }) ?? { linhas: [], total: 0 };
        if (linhas.length === 0) return '';
        const resto = total > linhas.length ? `\n(mais ${total - linhas.length} mais antigo(s): read_document com filename="${PREFIXO_DO_RESULTADO}" lista todos)` : '';
        return `[RESULTADOS JÁ OBTIDOS NESTA CONVERSA, em pedidos anteriores. O texto inteiro de cada um está guardado, como era naquele momento: ` +
            `read_document o lê pelo identificador (filename), em partes ou só as linhas com (procurar) ou sem (sem) um texto]\n${linhas.join('\n')}${resto}`;
    } catch (e) {
        log.warn(`[RESULTADOS] a lista da conversa não pôde ser lida do banco: ${errorMessage(e)}`);
        return '';
    }
}

/** `tirarDoContexto` sem derrubar o comando da pessoa. */
export function tirarResultadosDoContexto(conversa: string): void {
    try {
        const n = doProcesso?.tirarDoContexto(conversa) ?? 0;
        if (n > 0) log.info(`[RESULTADOS] sessão limpa: ${n} resultado(s) fora do contexto dos próximos turnos`);
    } catch (e) { log.error(`[RESULTADOS] não foi possível tirar os resultados do contexto: ${errorMessage(e)}`); }
}

/** Marca o dia de uso sem derrubar a mensagem da pessoa. */
export function registrarDiaDeUso(): void {
    try { doProcesso?.registrarDiaDeUso(); } catch (e) { log.error(`[RESULTADOS] não foi possível registrar o dia de uso: ${errorMessage(e)}`); }
}
