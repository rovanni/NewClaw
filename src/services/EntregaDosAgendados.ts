/**
 * EntregaDosAgendados — o aviso de uma tarefa agendada chega, mesmo que o canal falhe na hora (S593, 28/12/2026).
 *
 * Antes, a falha de rede no envio só ia para o log: o aviso se perdia (produção, 28/12/2026 13:30), e o histórico da conversa o
 * registrava como enviado. Agora o aviso é gravado antes do envio e só sai do banco quando o canal confirma (`confirmarEntrega`);
 * só então entra no histórico.
 *
 * A política é a da fila das responsabilidades (`EntregaDosAvisos`, ADR-056 RD-4 e P13), e as peças vêm de lá: espera de 1 min
 * dobrando até 30, sem desistir; cópia no painel depois de 3 falhas; envio de resultado desconhecido avisa que pode repetir. A
 * fila em si é outra porque aquela é uma visão das ocorrências: cada linha dela exige uma ocorrência e uma responsabilidade.
 */
import type Database from 'better-sqlite3';
import { ErroDeEnvio, desfechoDoErro, type NormalizedResponse } from '../channels/ChannelAdapter';
import { createLogger } from '../shared/AppLogger';
import { errorMessage } from '../shared/errors';
import { horaLocalComFuso } from '../shared/horaLocal';
import { mascararSegredos } from '../shared/segredos';
import { AVISO_DE_REENVIO, LIMITES_DA_ENTREGA, esperaDaEntregaMs } from './EntregaDosAvisos';

const log = createLogger('EntregaDosAgendados');

export interface AvisoAgendado {
    tarefa: number;
    canal: string;
    conversa: string;
    texto: string;
    opcoes?: NormalizedResponse['options'];
}

export interface DependenciasDosAgendados {
    db: Database.Database;
    /** O canal manda mensagem por conta própria? WhatsApp e Signal só respondem: insistir neles não entrega nunca. */
    canalEnvia(canal: string): boolean;
    /** Envia e só resolve com a confirmação do canal; rejeita quando ela não veio. */
    enviar(aviso: AvisoAgendado): Promise<void>;
    /** Grava o aviso entregue no histórico da conversa. */
    registrar(aviso: AvisoAgendado): Promise<unknown>;
    gravarNoPainel(texto: string, tarefa: number): unknown;
    agora?: () => Date;
}

interface Linha {
    id: number; tarefa: number; canal: string; conversa: string; texto: string; opcoes: string | null; tentativas: number;
    reenvio: number; copia_no_painel: number; criado_em: string;
}

export class EntregaDosAgendados {
    private readonly agora: () => Date;
    private relogio: NodeJS.Timeout | null = null;
    private emCurso: Promise<void> | null = null;
    private parado = false;

    constructor(private readonly deps: DependenciasDosAgendados) {
        this.agora = deps.agora ?? (() => new Date());
        deps.db.exec(`
            CREATE TABLE IF NOT EXISTS avisos_agendados_na_fila (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                tarefa INTEGER NOT NULL,
                canal TEXT NOT NULL,
                conversa TEXT NOT NULL,
                texto TEXT NOT NULL,
                opcoes TEXT,
                tentativas INTEGER NOT NULL DEFAULT 0,
                -- nulo: em envio agora (ou cortado no meio por um reinício)
                proxima_tentativa TEXT,
                reenvio INTEGER NOT NULL DEFAULT 0,
                copia_no_painel INTEGER NOT NULL DEFAULT 0,
                ultimo_erro TEXT,
                criado_em TEXT NOT NULL
            )
        `);
    }

    /** Envia agora. `false`: o canal não confirmou, e o aviso ficou na fila. O histórico é gravado aqui, quando ele chega. */
    async entregar(aviso: AvisoAgendado): Promise<boolean> {
        if (!this.deps.canalEnvia(aviso.canal)) {
            log.warn(`tarefa #${aviso.tarefa}: o canal ${aviso.canal} não envia mensagem por conta própria; o aviso vai para o painel`);
            this.deps.gravarNoPainel(aviso.texto, aviso.tarefa);
            return false;
        }
        // No banco, o texto sem segredos conhecidos, como na fila das responsabilidades; o 1º envio leva o original.
        const { lastInsertRowid } = this.deps.db.prepare(`INSERT INTO avisos_agendados_na_fila (tarefa, canal, conversa, texto, opcoes, criado_em)
            VALUES (?, ?, ?, ?, ?, ?)`).run(aviso.tarefa, aviso.canal, aviso.conversa, mascararSegredos(aviso.texto),
            aviso.opcoes?.length ? JSON.stringify(aviso.opcoes) : null, this.agora().toISOString());
        const chegou = await this.tentar(this.linha(Number(lastInsertRowid)), aviso);
        this.armarRelogio();
        return chegou;
    }

    /** No boot, antes de qualquer envio: o que um reinício cortou no meio pode ter chegado, e volta marcado como reenvio. */
    recuperarAposReinicio(): void {
        const cortados = this.deps.db.prepare('UPDATE avisos_agendados_na_fila SET reenvio = 1, proxima_tentativa = ? WHERE proxima_tentativa IS NULL')
            .run(this.agora().toISOString()).changes;
        if (cortados > 0) log.warn(`${cortados} aviso(s) agendado(s) cortado(s) no envio pelo reinício: voltam para a fila`);
    }

    /** Uma passada pelo que já venceu a espera, o mais antigo antes. Chamada durante outra passada, espera a mesma. */
    despachar(): Promise<void> {
        this.emCurso ??= this.passada()
            .catch(err => log.error('passada_da_fila_falhou', err))
            .finally(() => { this.emCurso = null; this.armarRelogio(); });
        return this.emCurso;
    }

    private async passada(): Promise<void> {
        const vencidas = this.deps.db.prepare('SELECT id FROM avisos_agendados_na_fila WHERE proxima_tentativa <= ? ORDER BY id')
            .all(this.agora().toISOString()) as Array<{ id: number }>;
        for (const { id } of vencidas) {
            if (this.parado) return;
            this.deps.db.prepare('UPDATE avisos_agendados_na_fila SET proxima_tentativa = NULL WHERE id = ?').run(id);
            const l = this.linha(id);
            await this.tentar(l, {
                tarefa: l.tarefa, canal: l.canal, conversa: l.conversa,
                texto: `${l.reenvio ? `${AVISO_DE_REENVIO}\n` : ''}🕐 Aviso de ${horaLocalComFuso(new Date(l.criado_em))}, sem confirmação de envio na hora.\n\n${l.texto}`,
                ...(l.opcoes ? { opcoes: JSON.parse(l.opcoes) as NormalizedResponse['options'] } : {}),
            });
        }
    }

    /** Fim do processo: o que está na fila fica no banco. */
    parar(): void {
        this.parado = true;
        if (this.relogio) clearTimeout(this.relogio);
        this.relogio = null;
    }

    private linha(id: number): Linha {
        return this.deps.db.prepare('SELECT * FROM avisos_agendados_na_fila WHERE id = ?').get(id) as Linha;
    }

    private async tentar(l: Linha, aviso: AvisoAgendado): Promise<boolean> {
        try {
            await this.deps.enviar(aviso);
        } catch (err) {
            this.voltarParaAFila(l, err);
            return false;
        }
        this.deps.db.prepare('DELETE FROM avisos_agendados_na_fila WHERE id = ?').run(l.id);
        if (l.tentativas > 0 || l.reenvio) log.info(`tarefa #${l.tarefa}: aviso entregue na tentativa ${l.tentativas + 1}`);
        await this.deps.registrar(aviso).catch(err => log.error('aviso_entregue_fora_do_historico', err));
        return true;
    }

    private voltarParaAFila(l: Linha, err: unknown): void {
        const n = l.tentativas + 1;
        const erro = mascararSegredos(errorMessage(err)).slice(0, 300);
        const desconhecido = desfechoDoErro(err) === 'desconhecido';
        const pedida = err instanceof ErroDeEnvio ? err.esperarMs ?? 0 : 0;
        const espera = Math.max(esperaDaEntregaMs(n), pedida);
        this.deps.db.prepare(`UPDATE avisos_agendados_na_fila SET tentativas = ?, ultimo_erro = ?, proxima_tentativa = ?, reenvio = MAX(reenvio, ?) WHERE id = ?`)
            .run(n, erro, new Date(this.agora().getTime() + espera).toISOString(), desconhecido ? 1 : 0, l.id);
        log.warn(`tarefa #${l.tarefa}: aviso não confirmado no ${l.canal} (tentativa ${n}, ${desconhecido ? 'pode ter chegado' : 'não saiu'}); nova tentativa em ${Math.round(espera / 1000)} s: ${erro}`);
        if (n < LIMITES_DA_ENTREGA.falhasParaCopiaNoPainel || l.copia_no_painel) return;
        try {
            this.deps.gravarNoPainel(`📋 Cópia no painel: o envio deste aviso pelo ${l.canal} falhou ${n} vezes seguidas. Continuo tentando lá.\n\n${l.texto}`, l.tarefa);
            this.deps.db.prepare('UPDATE avisos_agendados_na_fila SET copia_no_painel = 1 WHERE id = ?').run(l.id);
        } catch (e) {
            log.error('copia_no_painel_falhou', e);
        }
    }

    private armarRelogio(): void {
        if (this.relogio) clearTimeout(this.relogio);
        this.relogio = null;
        if (this.parado) return;
        const { p } = this.deps.db.prepare('SELECT MIN(proxima_tentativa) AS p FROM avisos_agendados_na_fila').get() as { p: string | null };
        if (!p) return;
        this.relogio = setTimeout(() => { void this.despachar(); }, Math.max(0, new Date(p).getTime() - this.agora().getTime()));
        this.relogio.unref?.();
    }
}
