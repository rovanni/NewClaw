/**
 * SignalAdapter — ChannelAdapter para Signal via signal-cli
 * 
 * Implementa a interface ChannelAdapter para que o Signal
 * funcione como canal no MessageBus do NewClaw.
 * 
 * Usa signal-cli (Java) como backend via DBus ou JSON-RPC.
 * Requer: signal-cli instalado e número registrado.
 * 
 * Setup:
 *   1. Instalar signal-cli: https://github.com/AsamK/signal-cli
 *   2. Registrar: signal-cli -u +5511999999999 register
 *   3. Verificar: signal-cli -u +5511999999999 verify <code>
 *   4. Iniciar daemon: signal-cli -u +5511999999999 daemon
 *   5. Configurar SIGNAL_PHONE_NUMBER no .env
 */

import { tabelasEmLista } from '../shared/tabelaEmLista';
import { execFile } from 'child_process';
import { errorMessage } from '../shared/errors';
import { createServer, type Server } from 'http';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import {
    ChannelAdapter,
    ChannelType,
    NormalizedMessage,
    NormalizedResponse,
    ChannelConfig,
    ChannelAttachment,
    ResponseAttachment
} from './ChannelAdapter';
import { MessageBus } from './MessageBus';
import { isSenderAllowed } from './accessControl';
import { createLogger } from '../shared/AppLogger';
import type { WorkflowCallbackFn, AuthDecision } from '../loop/WorkflowTypes';

const log = createLogger('SignalAdapter');

export interface SignalConfig extends ChannelConfig {
    /** Phone number with country code (e.g., +5511999999999) */
    phoneNumber: string;
    /** signal-cli command path */
    signalCliPath?: string;
    /** Allowed phone numbers (e.g., ['+5511999999999']) — empty = DENY ALL (fail-closed) */
    allowedNumbers?: string[];
    /** JSON-RPC port for signal-cli daemon */
    rpcPort?: number;
    /** Internal HTTP server port for receiving webhooks */
    webhookPort?: number;
    /**
     * Diretório `--config` do signal-cli (issue 032) — onde ele já grava anexos recebidos, em
     * `<signalCliConfigDir>/attachments/<id>`. O caminho padrão do signal-cli varia por sistema
     * operacional e não é adivinhado aqui (NUNCA_ADIVINHAR.md) — sem este valor, o adapter
     * continua sem ler anexo nenhum, exatamente como antes desta Sprint.
     */
    signalCliConfigDir?: string;
}

interface SignalMessage {
    envelope?: {
        source?: string;
        sourceNumber?: string;
        sourceName?: string;
        timestamp?: number;
        dataMessage?: {
            timestamp?: number;
            message?: string;
            expiresInSeconds?: number;
            groupInfo?: { groupId?: string };
            attachments?: Array<{
                id?: string;
                contentType?: string;
                filename?: string;
                size?: number;
                isVoiceNote?: boolean;
            }>;
        };
    };
}

export class SignalAdapter implements ChannelAdapter {
    readonly channelType: ChannelType = 'signal';
    readonly displayName: string = 'Signal';
    private _isConnected: boolean = false;

    /**
     * Callback injetado pelo AgentController para tratar callbacks estruturados
     * de autorização sem passar pelo pipeline LLM.
     * Signal não tem botões nativos — o usuário digita/cola o valor exibido no texto.
     */
    workflowCallback?: WorkflowCallbackFn;

    private config: SignalConfig;
    private bus: MessageBus | null = null;
    private webhookServer: Server | null = null;

    constructor(config: SignalConfig) {
        this.config = {
            enabled: config.enabled ?? false,
            phoneNumber: config.phoneNumber || '',
            signalCliPath: config.signalCliPath || 'signal-cli',
            allowedNumbers: config.allowedNumbers || [],
            rpcPort: config.rpcPort || 7583,
            webhookPort: config.webhookPort || 7584,
            signalCliConfigDir: config.signalCliConfigDir || undefined,
        };
        // Merge remaining config keys
        if (config.botToken !== undefined) (this.config as Record<string, unknown>).botToken = config.botToken;
    }

    get isConnected(): boolean {
        return this._isConnected;
    }

    setBus(bus: MessageBus): void {
        this.bus = bus;
    }

    private started: boolean = false;

    async start(): Promise<void> {
        if (!this.config.enabled) {
            log.info('adapter_disabled', 'Signal adapter is disabled');
            return;
        }

        if (this.started) {
            log.warn('adapter_already_started', 'Signal adapter already started');
            return;
        }

        if (!this.config.phoneNumber) {
            log.warn('no_phone', 'Signal phone number not configured');
            return;
        }

        // Check if signal-cli is available
        try {
            await this.execSignalCli(['--version']);
            log.info('cli_found', 'signal-cli found');
        } catch (e) {
            log.error('cli_not_found', e, 'signal-cli not found. Install: https://github.com/AsamK/signal-cli');
            return;
        }

        // Start webhook receiver server
        await this.startWebhookServer();

        // Register webhook with signal-cli
        try {
            await this.execSignalCli([
                '-u', this.config.phoneNumber,
                'receive',
                '--json',
                '--timeout', '3600',
            ]);
            // Long-running — we don't await this
        } catch {
            // Expected to timeout — we'll use the webhook approach instead
        }

        // Alternative: use JSON-RPC if daemon is running
        this._isConnected = true;
        this.started = true;
        log.info('adapter_started', '✅ Signal adapter started');

        // Start receive loop in background
        this.startReceiveLoop();
    }

    async stop(): Promise<void> {
        if (this.webhookServer) {
            this.webhookServer.close();
            this.webhookServer = null;
        }
        this._isConnected = false;
        log.info('adapter_stopped', 'Signal adapter stopped');
    }

    async send(response: NormalizedResponse, context: unknown): Promise<void> {
        const phoneNumber = context as string;
        if (!phoneNumber || !this.config.phoneNumber) {
            log.warn('no_phone', 'No phone number for Signal send');
            return;
        }

        try {
            // Send attachments first
            if (response.attachments && response.attachments.length > 0) {
                for (const attachment of response.attachments) {
                    await this.sendAttachment(phoneNumber, attachment);
                }
            }

            // Send text
            if (!response.text || response.text.trim().length === 0) return;

            // Signal não tem botões nativos — opções estruturadas viram texto com instruções
            const hasStructuredOptions = response.options && response.options.length > 0
                && response.options[0].value.startsWith('auth:');

            let text = response.format === 'markdown' ? tabelasEmLista(response.text) : response.text;
            if (hasStructuredOptions && response.options) {
                const optionsText = response.options
                    .map(opt => `${opt.label}: ${opt.value}`)
                    .join('\n');
                text = `${text}\n\n📋 Copie e envie uma das opções abaixo:\n${optionsText}`;
            }

            const maxLen = 8000; // Signal limit ~8K

            if (text.length <= maxLen) {
                await this.sendTextMessage(phoneNumber, text);
            } else {
                const chunks = this.splitIntoChunks(text, maxLen);
                for (const chunk of chunks) {
                    await this.sendTextMessage(phoneNumber, chunk);
                    await new Promise(r => setTimeout(r, 500));
                }
            }
        } catch (e) {
            log.error('send_failed', e, `Signal send failed to ${phoneNumber}`);
        }
    }

    /** Send to a specific phone number */
    async sendToPhone(phoneNumber: string, response: NormalizedResponse): Promise<void> {
        await this.send(response, phoneNumber);
    }

    /**
     * Implementa `ChannelAdapter.sendDocument` (issue 033) — chama `execSignalCli` diretamente,
     * FORA do `try/catch` que engole exceção dentro de `send()`/`sendAttachment` (aquele caminho
     * só loga e segue, o que fazia `MessageBus.sendDocument()` achar que o envio deu certo mesmo
     * quando `signal-cli send` falhava). `signal-cli send -a` exige um caminho de arquivo, não
     * bytes — grava num arquivo temporário e limpa, sempre (sucesso ou falha).
     */
    async sendDocument(chatId: string, buffer: Buffer, filename: string, caption?: string): Promise<void> {
        const fsPromises = await import('fs/promises');
        const os = await import('os');
        const tmpPath = path.join(os.tmpdir(), `newclaw-signal-doc-${Date.now()}-${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`);
        await fsPromises.writeFile(tmpPath, buffer);
        try {
            const args = ['-u', this.config.phoneNumber, 'send', chatId, '-a', tmpPath];
            if (caption) args.push('--caption', caption);
            await this.execSignalCli(args); // rejeita normalmente — sem catch local, propaga
        } finally {
            await fsPromises.unlink(tmpPath).catch(() => {});
        }
    }

    async healthCheck(): Promise<{ ok: boolean; details?: string }> {
        if (!this._isConnected) {
            return { ok: false, details: 'Not connected' };
        }
        try {
            const version = await this.execSignalCli(['--version']);
            return { ok: true, details: `Signal CLI ${version.trim()}` };
        } catch (e) {
            return { ok: false, details: `signal-cli error: ${errorMessage(e)}` };
        }
    }

    // ─── Private: Receive Loop ─────────────────────────────────

    private startReceiveLoop(): void {
        const receiveLoop = async () => {
            while (this._isConnected) {
                try {
                    await this.receiveMessages();
                } catch (e) {
                    log.error('receive_error', e, 'Signal receive loop error');
                    await new Promise(r => setTimeout(r, 5000));
                }
            }
        };
        receiveLoop();
    }

    private async receiveMessages(): Promise<void> {
        return new Promise((resolve) => {
            const args = [
                '-u', this.config.phoneNumber,
                'receive',
                '--json',
                '--timeout', '60',
            ];

            const signalPath = this.config.signalCliPath || 'signal-cli';

            const child = execFile(signalPath, args, {
                maxBuffer: 10 * 1024 * 1024,
                timeout: 120000,
                windowsHide: true,
            }, (error: { code?: string | number | null; killed?: boolean; message?: string } | null, stdout: string) => {
                if (error && error.code !== 0 && !error.killed) {
                    log.warn('receive_timeout', 'Signal receive timeout (normal for long-polling)');
                    resolve();
                    return;
                }

                if (!stdout) {
                    resolve();
                    return;
                }

                // Parse JSON lines
                for (const line of stdout.split('\n').filter((l: string) => l.trim())) {
                    try {
                        const msg: SignalMessage = JSON.parse(line);
                        this.handleSignalMessage(msg);
                    } catch {
                        // Skip non-JSON lines
                    }
                }

                resolve();
            });

            // If child process is killed, resolve
            child.on('close', () => resolve());
        });
    }

    private async handleSignalMessage(msg: SignalMessage): Promise<void> {
        const envelope = msg.envelope;
        if (!envelope || !envelope.dataMessage) return;

        const sourceNumber = envelope.sourceNumber || envelope.source || '';
        const sourceName = envelope.sourceName || '';
        const dataMessage = envelope.dataMessage;

        // Phone number whitelist — FAIL-CLOSED: allowlist vazia nega tudo (ver channels/accessControl.ts).
        // Usa `sourceNumber` (envelope.sourceNumber || envelope.source), a mesma identidade canônica
        // que o `userId` abaixo deriva — não só envelope.sourceNumber.
        if (!isSenderAllowed(this.config.allowedNumbers, sourceNumber)) {
            log.info('unauthorized', `Remetente não autorizado: ${sourceNumber || '(sem número)'}`);
            return;
        }

        const userId = sourceNumber.replace(/[+\s]/g, '');
        let type: NormalizedMessage['type'] = 'text';
        let text = dataMessage.message || '';
        const attachments: ChannelAttachment[] = [];

        if (dataMessage.attachments && dataMessage.attachments.length > 0) {
            for (const att of dataMessage.attachments) {
                const contentType = att.contentType || '';
                // Materialização (issue 032): mesmo padrão do canal Web — popula `data` (base64)
                // aqui, sem mudar ChannelAdapter nem agentMediaHandlers.ts. `undefined` quando não
                // for possível (sem SIGNAL_CLI_CONFIG_DIR, id suspeito, arquivo ausente ou maior
                // que o teto) — o attachment segue só com metadados, mesmo "falha ao baixar" de
                // hoje (RFC-004: fato, nunca decisão de encerrar o turno).
                const data = this.readAttachmentFile(att.id, att.size);
                if (contentType.startsWith('image/')) {
                    type = 'photo';
                    attachments.push({
                        type: 'photo',
                        fileId: att.id || '',
                        mimeType: contentType,
                        fileName: att.filename,
                        data,
                        size: att.size,
                    });
                } else if (contentType.startsWith('audio/')) {
                    // O signal-cli diz se é nota de voz (`isVoiceNote`). Versão que não manda o campo: nota de voz, como antes.
                    type = att.isVoiceNote === false ? 'audio' : 'voice';
                    attachments.push({
                        type,
                        fileId: att.id || '',
                        mimeType: contentType,
                        fileName: att.filename,
                        data,
                        size: att.size,
                    });
                } else {
                    type = contentType.startsWith('video/') ? 'video' : 'document';
                    attachments.push({
                        type,
                        fileId: att.id || '',
                        mimeType: contentType,
                        fileName: att.filename,
                        data,
                        size: att.size,
                    });
                }
            }
        }

        if (!text && attachments.length === 0) return;

        // ── Rota estruturada: protocolo "auth:<decision>:<txnId>" ─────────────
        const parts = text.split(':');
        if (parts[0] === 'auth' && parts.length === 3 && this.workflowCallback) {
            const decision: AuthDecision = parts[1] === 'approve' ? 'approved' : 'rejected';
            const txnId = parts[2];
            log.info('workflow_callback', `userId=${userId} decision=${decision} txn=${txnId}`);
            this.workflowCallback(userId, txnId, decision, sourceNumber).catch(err =>
                log.error('workflow_callback_error', errorMessage(err))
            );
            return;
        }

        // ── Rota conversacional: mensagem normal ───────────────────────────────
        const normalizedMsg: NormalizedMessage = {
            messageId: (dataMessage.timestamp || Date.now()).toString(),
            channel: 'signal',
            userId,
            userName: sourceName || undefined,
            type,
            text,
            attachments: attachments.length > 0 ? attachments : undefined,
            rawContext: sourceNumber,
            chatId: sourceNumber,
            metadata: {
                sourceName,
                timestamp: dataMessage.timestamp,
                groupId: dataMessage.groupInfo?.groupId,
            },
        };

        if (this.bus) {
            await this.bus.processMessage(normalizedMsg);
        }
    }

    /**
     * Lê o anexo que o signal-cli já gravou em disco (issue 032) e devolve base64, ou `undefined`
     * quando não é possível — nunca lança. `id` vem do próprio signal-cli (processo local
     * confiável, não digitado pelo remetente), mas é validado por defesa em profundidade antes de
     * virar caminho — mesmo princípio de `toFileSafeId` já usado no projeto.
     */
    private readAttachmentFile(id: string | undefined, declaredSize: number | undefined): string | undefined {
        if (!this.config.signalCliConfigDir) return undefined; // sem configuração explícita, nunca lê (NUNCA_ADIVINHAR.md)
        if (!id || /[\\/]|\.\./.test(id)) {
            if (id) log.warn('attachment_id_rejected', `id="${id}" contém caractere não permitido`);
            return undefined;
        }
        if (declaredSize !== undefined && declaredSize > MessageBus.MAX_ATTACHMENT_BYTES) {
            log.warn('attachment_too_large', `declared=${declaredSize} limit=${MessageBus.MAX_ATTACHMENT_BYTES} id=${id}`);
            return undefined;
        }
        const filePath = path.join(this.config.signalCliConfigDir, 'attachments', id);
        if (!existsSync(filePath)) {
            log.warn('attachment_file_not_found', `path=${filePath}`);
            return undefined;
        }
        try {
            return readFileSync(filePath).toString('base64');
        } catch (e) {
            log.warn('attachment_read_failed', `path=${filePath} error=${errorMessage(e)}`);
            return undefined;
        }
    }

    // ─── Private: Send Helpers ──────────────────────────────────

    private async sendTextMessage(phoneNumber: string, text: string): Promise<void> {
        const args = [
            '-u', this.config.phoneNumber,
            'send',
            phoneNumber,
            '-m', text,
        ];

        await this.execSignalCli(args);
    }

    private async sendAttachment(phoneNumber: string, attachment: ResponseAttachment): Promise<void> {
        const fs = await import('fs');
        const filePath = typeof attachment.data === 'string' ? attachment.data : '';

        if (!filePath || !fs.existsSync(filePath)) {
            log.warn('attachment_not_found', `File not found: ${filePath}`);
            return;
        }

        const args = [
            '-u', this.config.phoneNumber,
            'send',
            phoneNumber,
            '-a', filePath,
        ];

        if (attachment.fileName) {
            args.push('--caption', attachment.fileName);
        }

        await this.execSignalCli(args);
    }

    private async startWebhookServer(): Promise<void> {
        return new Promise((resolve) => {
            const port = this.config.webhookPort || 7584;
            this.webhookServer = createServer(async (req, res) => {
                if (req.method === 'POST' && req.url === '/signal/webhook') {
                    let body = '';
                    const MAX_BODY_BYTES = 1024 * 1024; // 1 MB
                    let bodyBytes = 0;
                    let bodyTooLarge = false;
                    req.on('data', (chunk: Buffer) => {
                        bodyBytes += chunk.length;
                        if (bodyBytes > MAX_BODY_BYTES) { bodyTooLarge = true; req.destroy(); return; }
                        body += chunk;
                    });
                    req.on('end', async () => {
                        if (bodyTooLarge) { res.writeHead(413); res.end('Payload Too Large'); return; }
                        try {
                            const msg: SignalMessage = JSON.parse(body);
                            await this.handleSignalMessage(msg);
                            res.writeHead(200);
                            res.end('OK');
                        } catch (e) {
                            log.error('webhook_parse_error', e);
                            res.writeHead(400);
                            res.end('Bad Request');
                        }
                    });
                } else {
                    res.writeHead(404);
                    res.end('Not Found');
                }
            });

            this.webhookServer!.listen(port, () => {
                log.info('webhook_started', `Signal webhook server on port ${port}`);
                resolve();
            });
        });
    }

    private execSignalCli(args: string[]): Promise<string> {
        const signalPath = this.config.signalCliPath || 'signal-cli';
        return new Promise((resolve, reject) => {
            execFile(signalPath, args, {
                timeout: 30000,
                maxBuffer: 5 * 1024 * 1024,
                windowsHide: true,
            }, (error: { code?: string | number | null; message?: string } | null, stdout: string, _stderr: string) => {
                if (error) {
                    reject(error);
                } else {
                    resolve(stdout);
                }
            });
        });
    }

    private splitIntoChunks(text: string, maxLength: number): string[] {
        const chunks: string[] = [];
        const lines = text.split('\n');
        let current = '';

        for (const line of lines) {
            if ((current + '\n' + line).length > maxLength) {
                if (current) chunks.push(current);
                current = line;
            } else {
                current = current ? current + '\n' + line : line;
            }
        }
        if (current) chunks.push(current);
        return chunks;
    }
}