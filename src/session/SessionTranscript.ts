/**
 * SessionTranscript — JSONL Append-Only Transcript Log (v2)
 * 
 * Production-grade event-sourced transcript with:
 * - Mutex per session (concurrency safety)
 * - Lightweight index file (.idx.json) for fast seeks
 * - Rich event metadata (status, duration, tokens)
 * - Checkpoint index for fast replay since last checkpoint
 * 
 * Each session gets (nome de arquivo sanitizado via SessionKeyFactory.toFileSafeId — ':' vira
 * '~' porque ':' num nome de arquivo é o separador de Alternate Data Stream no NTFS):
 *   telegram~123456789.jsonl  → append-only event log
 *   telegram~123456789.idx.json → seek index + stats
 */

import fs from 'fs';
import path from 'path';
import { mkdirSync, existsSync } from 'fs';
import readline from 'readline';
import { createLogger } from '../shared/AppLogger';
import { mascararProfundo } from '../shared/segredos';
import { toFileSafeId } from './SessionKeyFactory';
const log = createLogger('Sessiontranscript');

/**
 * Confirma que `candidate` fica dentro de `baseDir` — defesa em profundidade contra path
 * traversal (CodeQL js/path-injection, docs/issues/seguranca-codeql-2026-07-20/SPRINTS/S4).
 * Não substitui toFileSafeId() (que já neutraliza '/','\\',':' na origem) — é o cinto e
 * suspensório: mesmo idioma de `checkAllowed()` em crossPlatform.ts/resolvePath().
 */
function isPathContained(baseDir: string, candidate: string): boolean {
    const rel = path.relative(path.resolve(baseDir), path.resolve(candidate));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export type SessionEventType = 'user' | 'assistant' | 'system' | 'tool_call' | 'tool_result' | 'checkpoint';

export interface TranscriptMeta {
    model?: string;
    /** ADR-033: o cliente do contrato do turno que mandou a mensagem (ex.: o id de uma integração opcional). Só informativo. */
    cliente?: string;
    tokens?: number;
    tools_used?: string[];
    duration_ms?: number;
    checkpoint?: boolean;
    compressed_up_to?: number;
    // Rich metadata for tool events
    tool_name?: string;
    tool_input?: string;
    tool_success?: boolean;
    tool_duration_ms?: number;
    // Status tracking
    status?: 'success' | 'error' | 'partial';
}

export interface TranscriptEntry {
    ts: string;
    seq: number;
    role: SessionEventType;
    content: string;
    meta?: TranscriptMeta;
}

export interface SessionIndex {
    lastOffset: number;       // byte offset of last entry
    lastSeq: number;           // last sequence number
    totalEntries: number;     // total entries written
    checkpoints: Array<{
        offset: number;        // byte offset in JSONL
        seq: number;           // sequence number DA PRÓPRIA entrada de checkpoint (sempre a
                                // mais recente do arquivo no momento em que foi gravada — NÃO
                                // usar como limite de replay, ver compressedUpTo abaixo)
        ts: string;            // timestamp
        // Seq da ÚLTIMA mensagem que realmente entrou no resumo (meta.compressed_up_to de
        // quem chamou append). getSinceCheckpoint() precisa reproduzir a partir daqui, não
        // de `seq` acima — a entrada de checkpoint é sempre anexada DEPOIS da janela de
        // mensagens recentes que devem continuar visíveis (o que fica literal depois do resumo), então usar
        // `seq` como limite descartava essa janela inteira (nem resumida, nem visível).
        compressedUpTo?: number;
    }>;
    updatedAt: string;
}

export class SessionTranscript {
    private transcriptDir: string;
    private sessionId: string;
    private filePath: string;
    private indexPath: string;
    private writeStream: fs.WriteStream | null = null;
    private seqCounter: number = 0;
    private initialized: boolean = false;
    private index: SessionIndex;
    private writeMutex: Promise<void> = Promise.resolve();

    constructor(transcriptDir: string, sessionId: string) {
        this.transcriptDir = transcriptDir;
        this.sessionId = sessionId;
        // toFileSafeId: sessionId é `channel:userId` — ':' num nome de arquivo é o separador de
        // Alternate Data Stream no NTFS (ver SessionKeyFactory.toFileSafeId). Usar o id bruto
        // aqui faz o Windows gravar o conteúdo real numa ADS anexada a um arquivo-base vazio
        // chamado só "telegram"/"web", invisível para qualquer `fs.readdirSync` (confirmado em
        // produção: SessionAutoCleaner nunca compactou nenhuma sessão numa instalação Windows).
        const safeId = toFileSafeId(sessionId);
        const filePath = path.join(transcriptDir, `${safeId}.jsonl`);
        const indexPath = path.join(transcriptDir, `${safeId}.idx.json`);
        // Cinto e suspensório: mesmo com toFileSafeId() já neutralizando '/','\\',':', falhar
        // ruidosamente aqui (em vez de escrever silenciosamente fora de transcriptDir) se algum
        // caractere não previsto ainda escapar no futuro.
        if (!isPathContained(transcriptDir, filePath) || !isPathContained(transcriptDir, indexPath)) {
            throw new Error(`SessionTranscript: path de sessão fora de transcriptDir (sessionId="${sessionId}")`);
        }
        this.filePath = filePath;
        this.indexPath = indexPath;
        this.index = {
            lastOffset: 0,
            lastSeq: 0,
            totalEntries: 0,
            checkpoints: [],
            updatedAt: new Date().toISOString()
        };
    }

    /**
     * Initialize or resume a transcript.
     * Loads index file if exists, otherwise scans JSONL.
     */
    async init(): Promise<void> {
        if (this.initialized) return;

        mkdirSync(this.transcriptDir, { recursive: true });
        this.migrateLegacyColonPath();

        // Try loading index first
        if (existsSync(this.indexPath)) {
            try {
                const idxData = JSON.parse(fs.readFileSync(this.indexPath, 'utf-8'));
                this.index = { ...this.index, ...idxData };
                this.seqCounter = this.index.lastSeq;
            } catch {
                // Corrupt index, rebuild from JSONL
                await this.rebuildIndex();
            }
        } else if (existsSync(this.filePath)) {
            // No index, rebuild from JSONL
            await this.rebuildIndex();
        }

        // Open append stream
        this.writeStream = fs.createWriteStream(this.filePath, { flags: 'a', encoding: 'utf-8' });
        this.initialized = true;

        log.info(`Initialized: ${this.sessionId} (seq: ${this.seqCounter}, entries: ${this.index.totalEntries}, checkpoints: ${this.index.checkpoints.length})`);
    }

    /**
     * Migração de dado existente: sessões criadas antes do fix de toFileSafeId gravaram no path
     * bruto `${sessionId}.jsonl` (com ':' — no Windows isso é uma NTFS Alternate Data Stream
     * anexada a um arquivo-base "telegram"/"web", não um arquivo normal). O processo sempre
     * conseguiu ler essa ADS de volta (mesmo path bruto usado para ler e escrever), então o
     * histórico de conversas reais do usuário está lá — só nunca apareceu em listagens de
     * diretório. Antes de abrir o novo path seguro, verifica se ele já existe; se não existir
     * mas o path legado (bruto) existir, migra o .jsonl e o .idx.json uma única vez.
     *
     * VERIFICADO NA PRÁTICA (não apenas assumido): a primeira versão deste fix usava
     * `fs.renameSync` — falha com EINVAL ao mover de uma ADS pra um arquivo normal no Windows
     * (confirmado rodando contra uma cópia real dos dados de produção do usuário). `fs.copyFileSync`
     * falha da MESMA forma (mesma limitação de baixo nível do Windows). A combinação que
     * funciona, testada e confirmada byte-a-byte: `readFileSync` (lê a ADS inteira pra memória)
     * + `writeFileSync` (grava normal no path novo) + `unlinkSync` (remove a ADS antiga —
     * também testado, funciona). Sem essa correção, a "migração" silenciosamente falhava,
     * engolia o erro como não-fatal e seguia com um arquivo NOVO VAZIO — ou seja, o primeiro
     * deploy deste fix teria zerado a visão da aplicação sobre o histórico de toda sessão
     * existente (o dado em si não seria destruído — continuaria na ADS antiga — mas ficaria
     * inacessível pra aplicação, que é exatamente o mesmo tipo de perda que este fix existe
     * pra resolver).
     */
    private migrateLegacyColonPath(): void {
        if (!this.sessionId.includes(':')) return; // nada a migrar (id já não tem ':')
        const legacyFilePath = path.join(this.transcriptDir, `${this.sessionId}.jsonl`);
        const legacyIndexPath = path.join(this.transcriptDir, `${this.sessionId}.idx.json`);
        // legacyFilePath/legacyIndexPath usam this.sessionId BRUTO de propósito (achar o arquivo
        // ADS pré-fix, que nunca passou por toFileSafeId) — mas um sessionId adversarial com
        // '../' nunca teve um arquivo legado de verdade pra migrar; path traversal aqui não é
        // uma migração legítima, é o mesmo ataque do construtor. Aborta a migração inteira (não
        // é fatal — o pior caso é não migrar um arquivo legado que não existe mesmo).
        if (!isPathContained(this.transcriptDir, legacyFilePath) || !isPathContained(this.transcriptDir, legacyIndexPath)) {
            log.warn(`Skipping legacy migration: sessionId escapes transcriptDir (sessionId="${this.sessionId}")`);
            return;
        }

        if (!existsSync(this.filePath) && existsSync(legacyFilePath)) {
            try {
                const content = fs.readFileSync(legacyFilePath);
                fs.writeFileSync(this.filePath, content);
                fs.unlinkSync(legacyFilePath);
                log.info(`Migrated legacy session file (colon path → file-safe path, ${content.length} bytes): ${this.sessionId}`);
            } catch (err) {
                log.warn(`Failed to migrate legacy session file for ${this.sessionId} (non-fatal, continuing with fresh file): ${(err as Error).message}`);
            }
        }
        if (!existsSync(this.indexPath) && existsSync(legacyIndexPath)) {
            try {
                const content = fs.readFileSync(legacyIndexPath);
                fs.writeFileSync(this.indexPath, content);
                fs.unlinkSync(legacyIndexPath);
            } catch (err) {
                log.warn(`Failed to migrate legacy session index for ${this.sessionId} (non-fatal): ${(err as Error).message}`);
            }
        }
    }

    /**
     * Mutex-protected append. Prevents concurrent writes to the same JSONL.
     */
    async appendAsync(role: SessionEventType, content: string, meta?: TranscriptMeta): Promise<number> {
        // Chain on mutex: each write waits for the previous one
        return new Promise((resolve) => {
            this.writeMutex = this.writeMutex.then(() => {
                const seq = this.appendSync(role, content, meta);
                resolve(seq);
            });
        });
    }

    /**
     * Synchronous append (for backward compat). Use appendAsync for production.
     */
    append(role: SessionEventType, content: string, meta?: TranscriptMeta): number {
        return this.appendSync(role, content, meta);
    }

    private appendSync(role: SessionEventType, content: string, meta?: TranscriptMeta): number {
        if (!this.initialized || !this.writeStream) {
            log.warn('Not initialized, skipping append');
            return -1;
        }

        this.seqCounter++;
        const entry: TranscriptEntry = {
            ts: new Date().toISOString(),
            seq: this.seqCounter,
            role,
            content,
            meta
        };

        const line = JSON.stringify(mascararProfundo(entry)) + '\n';   // ADR-019: nenhum valor do cofre vai ao disco
        const offset = this.index.lastOffset;
        this.writeStream.write(line);

        // Update index
        this.index.lastOffset = offset + Buffer.byteLength(line, 'utf-8');
        this.index.lastSeq = this.seqCounter;
        this.index.totalEntries++;

        // Track checkpoints in index
        if (meta?.checkpoint) {
            this.index.checkpoints.push({
                offset,
                seq: this.seqCounter,
                ts: entry.ts,
                compressedUpTo: meta.compressed_up_to,
            });
        }

        // Persist index periodically (every 10 entries)
        if (this.seqCounter % 10 === 0) {
            this.saveIndex();
        }

        return this.seqCounter;
    }

    /**
     * Rebuild index from JSONL file (used on init if index is missing/corrupt).
     * Uses stream-based reading to prevent memory overflow on large files.
     */
    private async rebuildIndex(): Promise<void> {
        if (!existsSync(this.filePath)) return;

        const fileStream = fs.createReadStream(this.filePath);
        const rl = readline.createInterface({
            input: fileStream,
            crlfDelay: Infinity
        });

        let offset = 0;
        let lastSeq = 0;
        let totalEntries = 0;
        const checkpoints: SessionIndex['checkpoints'] = [];

        try {
            for await (const line of rl) {
                const lineByteLength = Buffer.byteLength(line + '\n', 'utf-8');
                if (line.trim()) {
                    try {
                        const entry = JSON.parse(line) as TranscriptEntry;
                        if (entry.seq > lastSeq) lastSeq = entry.seq;
                        totalEntries++;
                        if (entry.meta?.checkpoint) {
                            checkpoints.push({ offset, seq: entry.seq, ts: entry.ts, compressedUpTo: entry.meta.compressed_up_to });
                        }
                    } catch { /* skip malformed */ }
                }
                offset += lineByteLength;
            }
        } finally {
            rl.close();
            fileStream.destroy();
        }

        this.index = {
            lastOffset: offset,
            lastSeq: lastSeq,
            totalEntries,
            checkpoints,
            updatedAt: new Date().toISOString()
        };
        this.seqCounter = lastSeq;
        this.saveIndex();
    }

    /**
     * Save index file to disk.
     */
    private saveIndex(): void {
        try {
            this.index.updatedAt = new Date().toISOString();
            fs.writeFileSync(this.indexPath, JSON.stringify(this.index, null, 2), 'utf-8');
        } catch (err) {
            log.warn('save_index_failed', 'Failed to save index', { error: String(err) });
        }
    }

    getSeq(): number { return this.seqCounter; }

    /**
     * Replay the full transcript. Uses index for fast seek if available.
     * Uses stream-based reading to prevent memory fragmentation.
     */
    async replay(from?: number, to?: number): Promise<TranscriptEntry[]> {
        // O que já foi registrado tem de estar no arquivo antes da leitura: sem isto, uma mensagem gravada no mesmo instante
        // ficava fora da conversa que o modelo recebe, sem aviso (24/12/2026).
        await this.gravarPendentes();
        if (!existsSync(this.filePath)) return [];

        let startOffset = 0;
        
        // Optimize: If we are replaying from a sequence number, check if we have a checkpoint offset
        if (from !== undefined && from > 1) {
            // Find the closest checkpoint BEFORE or AT 'from'
            const checkpoint = this.index.checkpoints
                .findLast(c => c.seq < from);
            
            if (checkpoint) {
                startOffset = checkpoint.offset;
            }
        }

        const entries: TranscriptEntry[] = [];
        const fileStream = fs.createReadStream(this.filePath, { start: startOffset });
        const rl = readline.createInterface({
            input: fileStream,
            crlfDelay: Infinity
        });

        for await (const line of rl) {
            if (!line.trim()) continue;
            try {
                const entry = JSON.parse(line) as TranscriptEntry;
                if (from !== undefined && entry.seq < from) continue;
                if (to !== undefined && entry.seq > to) continue;
                entries.push(entry);
            } catch { /* skip malformed */ }
        }

        return entries.sort((a, b) => a.seq - b.seq);
    }

    /**
     * Fast replay since last checkpoint using index.
     * Avoids parsing the entire file — seeks directly from checkpoint offset.
     */
    async replaySinceCheckpoint(): Promise<{ entries: TranscriptEntry[]; lastCheckpointSeq: number | null }> {
        const lastCheckpoint = this.index.checkpoints.length > 0
            ? this.index.checkpoints[this.index.checkpoints.length - 1]
            : null;

        if (!lastCheckpoint) {
            return { entries: await this.replay(), lastCheckpointSeq: null };
        }

        // Read from checkpoint offset onward (fast seek)
        const entries = await this.replay(lastCheckpoint.seq + 1);
        return { entries, lastCheckpointSeq: lastCheckpoint.seq };
    }

    /**
     * Replay conversation messages (user + assistant + tool_call + tool_result).
     */
    async replayMessages(from?: number, to?: number): Promise<TranscriptEntry[]> {
        const entries = await this.replay(from, to);
        return entries.filter(e =>
            e.role === 'user' || e.role === 'assistant' || e.role === 'tool_call' || e.role === 'tool_result'
        );
    }

    async getTail(n: number): Promise<TranscriptEntry[]> {
        const all = await this.replay();
        return all.slice(-n);
    }

    /**
     * Get entries since last checkpoint (uses index for fast seek).
     */
    async getSinceCheckpoint(): Promise<{ entries: TranscriptEntry[]; lastCheckpointSeq: number | null }> {
        const lastCheckpoint = this.index.checkpoints.length > 0
            ? this.index.checkpoints[this.index.checkpoints.length - 1]
            : null;

        if (lastCheckpoint === null) {
            return { entries: await this.replay(), lastCheckpointSeq: null };
        }

        // compressedUpTo (seq da última mensagem efetivamente resumida) é o limite correto de
        // replay — a própria entrada de checkpoint (lastCheckpoint.seq) é sempre anexada DEPOIS
        // da janela de mensagens recentes (o que fica literal depois do resumo) que deve continuar visível aqui.
        // Fallback pra lastCheckpoint.seq só para índices antigos gravados antes deste campo
        // existir (compatibilidade retroativa, não path normal).
        let replayFrom = lastCheckpoint.compressedUpTo ?? lastCheckpoint.seq;
        // Invariante: o resumo só cobre mensagens gravadas ANTES da entrada de checkpoint (ela é anexada depois delas).
        // Um limite maior que o seq da própria entrada não existe neste arquivo — é o que a compactação antiga deixava ao
        // renumerar (S468). Repetir dali devolveria nada, e o modelo ficaria sem conversa para sempre; o fato que resta é
        // a posição da entrada de checkpoint, de onde a repetição volta a valer.
        if (lastCheckpoint.compressedUpTo !== undefined && lastCheckpoint.compressedUpTo > lastCheckpoint.seq) {
            log.warn(`checkpoint_limite_inconsistente sid=${this.sessionId} compressed_up_to=${lastCheckpoint.compressedUpTo} seq_do_checkpoint=${lastCheckpoint.seq} — repete a partir do checkpoint`);
            replayFrom = lastCheckpoint.seq;
        }
        return {
            entries: await this.replay(replayFrom + 1),
            lastCheckpointSeq: lastCheckpoint.seq
        };
    }

    async flush(): Promise<void> {
        if (!this.writeStream) return;
        await this.gravarPendentes();
        this.saveIndex();
    }

    /** Espera as gravações já pedidas (as da fila de `appendAsync` e as do stream) chegarem ao arquivo. */
    private async gravarPendentes(): Promise<void> {
        await this.writeMutex.catch(() => undefined); // uma gravação que falhou não impede a leitura do que está no arquivo
        const stream = this.writeStream;
        // Sendo fechado (`close` já gravou tudo): escrever nele agora daria erro.
        if (stream?.writable) await new Promise<void>(resolve => stream.write('', () => resolve()));
    }

    async close(): Promise<void> {
        if (this.writeStream) {
            await this.flush();
            const stream = this.writeStream;
            await new Promise<void>((resolve, reject) => {
                const onError = (error: Error) => {
                    stream.off('error', onError);
                    reject(error);
                };
                stream.once('error', onError);
                stream.end(() => {
                    stream.off('error', onError);
                    resolve();
                });
            });
            this.writeStream = null;
        }
        this.saveIndex();
        this.initialized = false;
    }

    getStats(): { totalEntries: number; totalBytes: number; firstTs: string | null; lastTs: string | null; checkpointCount: number } {
        const fileExists = existsSync(this.filePath);
        const stat = fileExists ? fs.statSync(this.filePath) : null;
        return {
            totalEntries: this.index.totalEntries,
            totalBytes: stat?.size || 0,
            firstTs: null,
            lastTs: null,
            checkpointCount: this.index.checkpoints.length
        };
    }

    getSessionId(): string { return this.sessionId; }
    getFilePath(): string { return this.filePath; }
}
