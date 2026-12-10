/**
 * AvisosDoDono — onde chegam os avisos agendados do dono (ADR-049, 08/12/2026).
 *
 * Incidente (produção Windows, 03/12/2026): os lembretes pedidos no painel nasciam no canal `web`, que não tem push. A
 * entrega ficava na memória do WebChannelAdapter, à espera da próxima mensagem do painel, e sumia quando o NewClaw
 * reiniciava. A dona não recebeu aviso nenhum.
 *
 * O dono escolhe o canal (D1, D2); o disparo lê a escolha na hora (D3); o que vai para o painel fica gravado e o painel
 * mostra a notificação do sistema (D4). As opções e os destinos são fatos medidos (T2, T3), nunca uma lista fixa.
 */
import type Database from 'better-sqlite3';
import type { PreferenciaDeAviso } from './OwnerProfileService';
import { createLogger } from '../shared/AppLogger';

const log = createLogger('AvisosDoDono');

export const PAINEL = 'painel';

/** Uma conversa onde um pedido chegou: canal, conversa (`chat_id`) e quem mandou. */
export interface ConversaDoPedido {
    canal: string;
    conversa: string;
    usuario?: string;
}

/** Uma opção de canal para os avisos, com as conversas conhecidas nele (T3) e o motivo quando não dá para escolher. */
export interface OpcaoDeAviso {
    canal: string;
    nome: string;
    conversas: string[];
    motivo?: string;
}

/** Para onde vai um disparo. `canal: 'painel'` grava nos avisos do painel; `motivo` explica um desvio para o painel. */
export interface DestinoDoDisparo {
    canal: string;
    conversa: string;
    motivo?: string;
}

export interface AvisoDoPainel {
    id: number;
    texto: string;
    tarefa: number | null;
    criado_em: string;
    visto_em: string | null;
}

export interface DependenciasDosAvisos {
    db: Database.Database;
    perfil: { getAviso(): PreferenciaDeAviso | null; setAviso(p: PreferenciaDeAviso, source: string): void };
    /** Canais com adaptador registrado que conseguem avisar sozinhos (`sendToChat`), sem o web. Medido a cada chamada. */
    canaisComPush(): Array<{ canal: string; nome: string }>;
    /** Conversas conhecidas de um canal (as transcrições gravadas). */
    conversasDoCanal(canal: string): string[];
    /** Usuários permitidos de um canal (lista de acesso da configuração). */
    usuariosPermitidos(canal: string): string[];
    /** OWNER_USER_ID, vazio quando não configurado. */
    donoConfigurado(): string;
    /** ADR-050: última atividade gravada de uma conversa (ms), undefined quando não medida. */
    ultimaAtividade?(canal: string, conversa: string): number | undefined;
}

/** O mínimo de uma tarefa que o disparo precisa. */
export interface TarefaDoDisparo {
    channel: string;
    chat_id: string;
    segue_aviso_do_dono?: number;
}

export class AvisosDoDono {
    constructor(private readonly deps: DependenciasDosAvisos) {
        deps.db.exec(`
            CREATE TABLE IF NOT EXISTS avisos_do_painel (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                texto TEXT NOT NULL,
                tarefa INTEGER,
                criado_em TEXT NOT NULL DEFAULT (datetime('now')),
                visto_em TEXT
            )
        `);
    }

    preferencia(): PreferenciaDeAviso | null {
        return this.deps.perfil.getAviso();
    }

    /** T2 + T3: os canais que avisam sozinhos nesta instalação, com as conversas conhecidas, e o painel. */
    opcoes(): OpcaoDeAviso[] {
        const canais = this.deps.canaisComPush().map(({ canal, nome }) => {
            const conversas = this.deps.conversasDoCanal(canal);
            return conversas.length > 0
                ? { canal, nome, conversas }
                : { canal, nome, conversas, motivo: `escolha pela conversa do ${nome}: diga lá que quer receber os avisos ali` };
        });
        return [...canais, { canal: PAINEL, nome: 'Painel/desktop', conversas: [] }];
    }

    /**
     * T5: a conversa é do dono? O painel sempre é (tem login). Com OWNER_USER_ID configurado, só quem é ele, ou o destino
     * atual da preferência. Sem ele, o destino atual ou o único usuário permitido do canal.
     */
    ehDoDono(origem: ConversaDoPedido): boolean {
        if (origem.canal === 'web') return true;
        const pref = this.preferencia();
        if (pref && pref.canal === origem.canal && pref.conversa === origem.conversa) return true;
        const dono = this.deps.donoConfigurado().trim();
        if (dono) return origem.usuario === dono || origem.conversa === dono;
        const permitidos = this.deps.usuariosPermitidos(origem.canal).map(s => s.trim()).filter(Boolean);
        return permitidos.length === 1 && (origem.usuario === permitidos[0] || origem.conversa === permitidos[0]);
    }

    /** D2: troca a preferência, pelo painel ou pela conversa do dono. Devolve o destino gravado ou o fato que impede. */
    trocar(canal: string, conversa: string | undefined, origem: ConversaDoPedido, fonte: string): { ok: true; preferencia: PreferenciaDeAviso } | { ok: false; erro: string } {
        if (!this.ehDoDono(origem)) return { ok: false, erro: 'só o dono desta instalação escolhe onde chegam os avisos (pelo painel ou pela conversa dele)' };
        const opcoes = this.opcoes();
        const opcao = opcoes.find(o => o.canal === canal);
        if (!opcao) return { ok: false, erro: `o canal "${canal}" não está entre as opções desta instalação: ${this.descreverOpcoes(opcoes)}` };
        let escolhida = '';
        if (canal !== PAINEL) {
            if (conversa) {
                if (!opcao.conversas.includes(conversa)) return { ok: false, erro: `a conversa "${conversa}" não existe no ${opcao.nome}; conhecidas: ${opcao.conversas.join(', ') || 'nenhuma'}` };
                escolhida = conversa;
            } else if (origem.canal === canal) {
                escolhida = origem.conversa;
            } else if (opcao.conversas.length === 1) {
                escolhida = opcao.conversas[0];
            } else if (opcao.conversas.length === 0) {
                return { ok: false, erro: opcao.motivo ?? `nenhuma conversa no ${opcao.nome}` };
            } else {
                return { ok: false, erro: `o ${opcao.nome} tem ${opcao.conversas.length} conversas; diga qual: ${opcao.conversas.join(', ')}` };
            }
        }
        const preferencia = { canal, conversa: escolhida };
        this.deps.perfil.setAviso(preferencia, fonte);
        return { ok: true, preferencia };
    }

    /** T7: o destino de um disparo, lido na hora. Um canal sem push nunca perde o aviso: vai para o painel, com o motivo. */
    destinoDoDisparo(tarefa: TarefaDoDisparo): DestinoDoDisparo {
        const comPush = new Set(this.deps.canaisComPush().map(c => c.canal));
        const pref = tarefa.segue_aviso_do_dono ? this.preferencia() : null;
        const alvo = pref ? { canal: pref.canal, conversa: pref.conversa } : { canal: tarefa.channel || 'telegram', conversa: tarefa.chat_id };
        if (alvo.canal === PAINEL || alvo.canal === 'web') return { canal: PAINEL, conversa: '' };
        if (!comPush.has(alvo.canal)) return { canal: PAINEL, conversa: '', motivo: `o canal "${alvo.canal}" não consegue avisar sozinho nesta instalação agora` };
        return alvo;
    }

    /**
     * ADR-050: para onde vão os avisos do próprio NewClaw (desligou, voltou). A escolha do dono, quando existe (a mesma dos
     * avisos agendados). Sem escolha, a conversa do dono que teve a atividade mais recente num canal que avisa sozinho —
     * "o canal em que ele conversa comigo". Sem conversa do dono medida, ou com empate que a medição não desfaz, o painel:
     * o aviso fica gravado e nunca se perde, e nenhuma conversa é escolhida por palpite.
     */
    destinoDoAvisoDoSistema(): DestinoDoDisparo {
        const pref = this.preferencia();
        if (pref) return this.destinoDoDisparo({ channel: pref.canal, chat_id: pref.conversa, segue_aviso_do_dono: 1 });
        const candidatas = this.deps.canaisComPush().flatMap(({ canal }) =>
            this.deps.conversasDoCanal(canal)
                .filter(conversa => this.ehDoDono({ canal, conversa, usuario: conversa }))
                .map(conversa => ({ canal, conversa, quando: this.deps.ultimaAtividade?.(canal, conversa) })));
        if (candidatas.length === 1) return { canal: candidatas[0].canal, conversa: candidatas[0].conversa };
        const medidas = candidatas.filter(c => c.quando !== undefined).sort((a, b) => b.quando! - a.quando!);
        if (medidas.length > 0 && (medidas.length === 1 || medidas[0].quando! > medidas[1].quando!) && medidas.length === candidatas.length) {
            return { canal: medidas[0].canal, conversa: medidas[0].conversa };
        }
        return {
            canal: PAINEL, conversa: '',
            motivo: candidatas.length === 0
                ? 'o dono ainda não escolheu o canal dos avisos e não há conversa dele num canal que avisa sozinho'
                : `o dono ainda não escolheu o canal dos avisos e há ${candidatas.length} conversas dele sem uma mais recente medida`,
        };
    }

    /** "Telegram (conversa 123)" ou "Painel/desktop", para recibos e para o painel. */
    descrever(destino: { canal: string; conversa: string }): string {
        if (destino.canal === PAINEL || destino.canal === 'web') return 'Painel/desktop (aparece com o painel ou o desktop aberto)';
        const nome = this.deps.canaisComPush().find(c => c.canal === destino.canal)?.nome ?? destino.canal;
        return `${nome} (conversa ${destino.conversa})`;
    }

    descreverOpcoes(opcoes = this.opcoes()): string {
        return opcoes.map(o => o.canal === PAINEL
            ? `${o.canal} (Painel/desktop: só aparece com o painel ou o desktop aberto)`
            : o.motivo ? `${o.canal} (${o.nome}: indisponível, ${o.motivo})` : `${o.canal} (${o.nome})`).join('; ');
    }

    // ── Avisos do painel (T8) ────────────────────────────────────────────────────────────────────────────────────────

    gravarAvisoDoPainel(texto: string, tarefa?: number): number {
        const info = this.deps.db.prepare('INSERT INTO avisos_do_painel (texto, tarefa) VALUES (?, ?)').run(texto, tarefa ?? null);
        log.info(`aviso_do_painel_gravado id=${info.lastInsertRowid} tarefa=${tarefa ?? '-'}`);
        return Number(info.lastInsertRowid);
    }

    /** Avisos com id maior que `depois`; sem `depois`, os não vistos. */
    avisos(depois?: number): AvisoDoPainel[] {
        return (depois === undefined
            ? this.deps.db.prepare('SELECT * FROM avisos_do_painel WHERE visto_em IS NULL ORDER BY id').all()
            : this.deps.db.prepare('SELECT * FROM avisos_do_painel WHERE id > ? ORDER BY id').all(depois)) as AvisoDoPainel[];
    }

    marcarVisto(id: number): boolean {
        return this.deps.db.prepare("UPDATE avisos_do_painel SET visto_em = datetime('now') WHERE id = ? AND visto_em IS NULL").run(id).changes > 0;
    }
}
