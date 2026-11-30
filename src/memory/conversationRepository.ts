import Database from 'better-sqlite3';
import { Message } from './memoryTypes';
import { createLogger } from '../shared/AppLogger';
import { sqliteUtcToIso } from '../shared/sqliteTimestamp';
import { serializeAttachment, type ResponseAttachment } from '../channels/ChannelAdapter';
const log = createLogger('ConversationRepository');

export function getOrCreateConversation(db: Database.Database, userId: string): string {
    const existing = db.prepare(
        'SELECT id, updated_at FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1'
    ).get(userId) as { id: string; updated_at: string } | undefined;

    if (existing) {
        const lastUpdate = new Date(sqliteUtcToIso(existing.updated_at)).getTime();
        if ((Date.now() - lastUpdate) > 4 * 60 * 60 * 1000) {
            return createNewConversation(db, userId);
        }
        return existing.id;
    }
    return createNewConversation(db, userId);
}

export function createNewConversation(db: Database.Database, userId: string): string {
    const id = `conv_${userId}_${Date.now()}`;
    db.prepare('INSERT INTO conversations (id, user_id) VALUES (?, ?)').run(id, userId);
    return id;
}

export function addMessage(
    db: Database.Database,
    conversationId: string,
    role: Message['role'],
    content: string,
    attachments?: ResponseAttachment[]
): void {
    // Serializa como o outbox já serializa pro navegador (base64 puro, mesma forma que
    // downloadAttachment() no dashboard já sabe consumir) — nenhum formato novo, só persistido
    // desta vez. `undefined`/vazio grava NULL, não uma string "[]" ou "undefined".
    const attachmentsJson = attachments && attachments.length > 0
        ? JSON.stringify(attachments.map(serializeAttachment))
        : null;
    try {
        db.prepare('INSERT INTO messages (conversation_id, role, content, attachments) VALUES (?, ?, ?, ?)').run(conversationId, role, content, attachmentsJson);
        db.prepare('UPDATE conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(conversationId);
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn('SQLITE_WRITE_DROPPED', `[CONV] table=messages operation=INSERT conversationId=${conversationId} role=${role} contentLen=${content.length} error=${msg}`);
        throw err;
    }
}

export function getRecentMessages(db: Database.Database, conversationId: string, limit: number = 5): Message[] {
    return db.prepare(
        'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?'
    ).all(conversationId, limit).reverse() as Message[];
}

/** Alcance da busca na conversa: as mesmas 1.000 últimas mensagens que o `MemoryCurator` guarda (ADR-045, D3). */
export const ALCANCE_DA_BUSCA_NA_CONVERSA = 1000;

/**
 * Mensagens antes e depois de cada achado que entram no trecho. Com só uma de cada lado, o teste real (30/11/2026) trocou
 * os vídeos: a resposta "baixei o vídeo do roteiro" do link anterior aparecia colada no link seguinte. O Hermes devolve ±5.
 */
export const JANELA_DO_ACHADO = 3;

/** Um trecho contínuo da conversa em volta de um ou mais achados; trechos que se encostam viram um só (ADR-045). */
export interface TrechoDaConversa {
    mensagens: Array<{ mensagem: Message; casou: boolean }>;
}

/** Resultado da busca na conversa: os trechos, em ordem cronológica, e quantos achados existiam e entraram. */
export interface BuscaNaConversa {
    trechos: TrechoDaConversa[];
    totalDeAchados: number;
    achadosMostrados: number;
}

const PALAVRAS_VAZIAS = new Set(['o', 'a', 'os', 'as', 'de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na', 'nos', 'nas', 'um', 'uma', 'uns', 'umas', 'e', 'ou', 'mas', 'se', 'que', 'nao', 'para', 'com', 'por', 'como', 'isso', 'esse', 'essa', 'estes', 'estas', 'aquilo', 'pode', 'the', 'is', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by']);

/** Forma comparável de um texto: minúsculas, sem acento. Só forma — não interpreta nada. */
function normalizarParaBusca(texto: string): string {
    return texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/** Termos da busca: palavras de 3+ letras, sem as palavras vazias, sem repetição. */
export function termosDaBusca(query: string): string[] {
    const termos = normalizarParaBusca(query).split(/[^a-z0-9]+/).filter(w => w.length > 2 && !PALAVRAS_VAZIAS.has(w));
    return [...new Set(termos)];
}

/** O termo aparece no texto normalizado; um termo no plural ("videos") também casa com o singular ("video"). */
function casa(textoNormalizado: string, termo: string): boolean {
    if (textoNormalizado.includes(termo)) return true;
    return termo.length > 3 && termo.endsWith('s') && textoNormalizado.includes(termo.slice(0, -1));
}

/**
 * ADR-045 — busca nas mensagens gravadas da conversa (as que saíram do contexto recente também). Determinística: casa
 * termos (forma normalizada), ordena por quantidade de termos casados e depois pela mais recente, fica com os `limit`
 * melhores e devolve cada um no seu trecho (JANELA_DO_ACHADO mensagens antes e depois), em ordem cronológica. Nunca sai
 * da conversa pedida.
 */
export function searchMessages(db: Database.Database, conversationId: string, query: string, limit: number = 12): BuscaNaConversa {
    const vazio: BuscaNaConversa = { trechos: [], totalDeAchados: 0, achadosMostrados: 0 };
    const termos = termosDaBusca(query);
    if (termos.length === 0 || !conversationId) return vazio;

    const mensagens = (db.prepare(
        `SELECT * FROM messages WHERE conversation_id = ? AND role IN ('user', 'assistant') ORDER BY id DESC LIMIT ?`
    ).all(conversationId, ALCANCE_DA_BUSCA_NA_CONVERSA) as Message[]).reverse();

    const casadas: Array<{ indice: number; termos: number }> = [];
    mensagens.forEach((m, indice) => {
        const texto = normalizarParaBusca(m.content || '');
        const n = termos.filter(t => casa(texto, t)).length;
        if (n > 0) casadas.push({ indice, termos: n });
    });

    if (casadas.length === 0) return vazio;

    const escolhidos = casadas
        .sort((x, y) => y.termos - x.termos || y.indice - x.indice)
        .slice(0, Math.max(1, limit))
        .map(c => c.indice)
        .sort((x, y) => x - y);
    const casou = new Set(casadas.map(c => c.indice));

    // Faixas [início, fim] em volta de cada escolhido; faixas que se sobrepõem ou se encostam viram uma só.
    const faixas: Array<[number, number]> = [];
    for (const i of escolhidos) {
        const ini = Math.max(0, i - JANELA_DO_ACHADO);
        const fim = Math.min(mensagens.length - 1, i + JANELA_DO_ACHADO);
        const ultima = faixas[faixas.length - 1];
        if (ultima && ini <= ultima[1] + 1) ultima[1] = Math.max(ultima[1], fim);
        else faixas.push([ini, fim]);
    }

    return {
        trechos: faixas.map(([ini, fim]) => ({
            mensagens: mensagens.slice(ini, fim + 1).map((mensagem, k) => ({ mensagem, casou: casou.has(ini + k) })),
        })),
        totalDeAchados: casadas.length,
        achadosMostrados: escolhidos.length,
    };
}

/** Tamanho máximo de uma mensagem achada e das vizinhas no resultado; o corte é sempre declarado no texto. */
const MAX_ACHADO = 2000;
const MAX_VIZINHA = 300;

function cortarDeclarando(texto: string, max: number): string {
    return texto.length <= max ? texto : `${texto.slice(0, max)} [… mais ${texto.length - max} caracteres]`;
}

function quem(m: Message): string {
    return m.role === 'user' ? 'Usuário' : 'Assistente';
}

/** `created_at` do SQLite é UTC ("AAAA-MM-DD HH:MM:SS"): mostra até os minutos e diz que é UTC. */
function quando(m: Message): string {
    return m.created_at ? `${m.created_at.slice(0, 16)} UTC` : 'data desconhecida';
}

/**
 * Texto da seção "Na conversa" (memory_search e juiz de suficiência, ADR-045): cada trecho na ordem em que a conversa aconteceu, as mensagens que casaram marcadas, e o
 * corte declarado quando há mais achados do que os mostrados.
 */
export function formatarAchadosNaConversa(query: string, busca: BuscaNaConversa): string {
    if (busca.trechos.length === 0) return `Na conversa: nada encontrado para "${query}".`;
    const corte = busca.totalDeAchados > busca.achadosMostrados
        ? ` ${busca.totalDeAchados} mensagens casam com a busca; mostrando as ${busca.achadosMostrados} com mais termos (e, no empate, as mais recentes) — refine a busca para ver outras.`
        : '';
    const trechos = busca.trechos.map((t, n) => {
        const linhas = t.mensagens.map(({ mensagem, casou }) => {
            const texto = cortarDeclarando(mensagem.content, casou ? MAX_ACHADO : MAX_VIZINHA);
            return `${casou ? '→' : ' '} [${quando(mensagem)}] ${quem(mensagem)}: ${texto}`;
        });
        return `Trecho ${n + 1}:\n${linhas.join('\n')}`;
    });
    return `Na conversa (mensagens gravadas desta conversa, inclusive as que já saíram do contexto; cada trecho está na ordem em que `
        + `aconteceu, com até ${JANELA_DO_ACHADO} mensagens antes e depois de cada achado; → marca as que casam com a busca; datas em UTC).${corte}\n`
        + trechos.join('\n\n');
}
