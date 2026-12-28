/**
 * DiscordAdapter — ChannelAdapter para Discord via discord.js
 * 
 * Implementa a interface ChannelAdapter para que o Discord
 * funcione como canal no MessageBus do NewClaw.
 * 
 * Normaliza mensagens Discord → NormalizedMessage
 * NormalizedResponse → mensagens Discord (embeds, files, etc.)
 */

import { tabelasEmLista } from '../shared/tabelaEmLista';
import {
    Client,
    GatewayIntentBits,
    Message,
    Partials,
    TextChannel,
    AttachmentBuilder,
    ChannelType as _DiscordChannelType,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ButtonInteraction,
} from 'discord.js';
import type { WorkflowCallbackFn, AuthDecision } from '../loop/WorkflowTypes';
import {
    ChannelAdapter,
    ChannelType,
    NormalizedMessage,
    NormalizedResponse,
    ChannelConfig,
    ChannelAttachment,
    ResponseAttachment,
    ErroDeEnvio,
} from './ChannelAdapter';
import { MessageBus } from './MessageBus';
import { isSenderAllowed, isWithinScope } from './accessControl';
import { createLogger } from '../shared/AppLogger';
import { errorMessage } from '../shared/errors';
import { stripHtmlTags } from '../shared/stripHtmlTags';
import { partesDaMensagem } from '../shared/orcamentoDeTexto';

const log = createLogger('DiscordAdapter');

export interface DiscordConfig extends ChannelConfig {
    botToken: string;
    /** IDs de servidores permitidos (vazio = todos) */
    allowedGuildIds?: string[];
    /** IDs de usuários permitidos (vazio = todos nos guilds permitidos) */
    allowedUserIds?: string[];
    /** Canal padrão para mensagens do bot (ID) */
    defaultChannelId?: string;
}

export class DiscordAdapter implements ChannelAdapter {
    readonly channelType: ChannelType = 'discord';
    readonly displayName: string = 'Discord';
    private _isConnected: boolean = false;

    /**
     * Callback injetado pelo AgentController para callbacks estruturados
     * de autorização via Discord buttons (customId = "auth:approve|reject:<txnId>").
     */
    workflowCallback?: WorkflowCallbackFn;

    private client: Client;
    private config: DiscordConfig;
    private bus: MessageBus | null = null;

    constructor(config: DiscordConfig) {
        this.config = config;

        this.client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.DirectMessages,
                GatewayIntentBits.MessageContent,
            ],
            partials: [
                Partials.Channel,
                Partials.Message,
            ],
        });
    }

    get isConnected(): boolean {
        return this._isConnected;
    }

    /** Get discord.js Client instance */
    getClient(): Client {
        return this.client;
    }

    /** Conectar ao MessageBus */
    setBus(bus: MessageBus): void {
        this.bus = bus;
    }

    private started: boolean = false;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempts: number = 0;
    private static readonly MAX_RECONNECT_ATTEMPTS = 20;

    async start(): Promise<void> {
        if (!this.config.enabled) {
            log.info('adapter_disabled', 'Discord adapter is disabled');
            return;
        }

        if (this.started && this._isConnected) {
            log.warn('adapter_already_started', 'Discord adapter already started and connected');
            return;
        }

        if (!this.config.botToken) {
            log.warn('no_token', 'Discord bot token not configured');
            return;
        }

        this.registerHandlers();
        this.started = true;

        try {
            await this.client.login(this.config.botToken);
            this._isConnected = true;
            this.reconnectAttempts = 0;
            log.info('bot_started', '🤖 Discord Bot rodando!');
        } catch (e) {
            log.error('login_failed', e, 'Discord login failed');
            this._isConnected = false;
            // Auto-reconnect com backoff exponencial
            this.scheduleReconnect(e);
        }
    }

    private scheduleReconnect(error: unknown): void {
        if (this.reconnectAttempts >= DiscordAdapter.MAX_RECONNECT_ATTEMPTS) {
            log.error('reconnect_abandoned', `Discord reconnect abandoned after ${this.reconnectAttempts} attempts — restart required`, errorMessage(error));
            return;
        }
        this.reconnectAttempts++;
        const delay = Math.min(10 * Math.pow(2, this.reconnectAttempts - 1), 300);
        log.info('reconnect_scheduled', `Discord reconnect attempt ${this.reconnectAttempts}/${DiscordAdapter.MAX_RECONNECT_ATTEMPTS} in ${delay}s`, { error: errorMessage(error) });

        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);

        this.reconnectTimer = setTimeout(async () => {
            log.info('reconnect_attempt', `Reconnecting Discord (attempt ${this.reconnectAttempts})...`);
            try {
                await this.client.login(this.config.botToken);
                this._isConnected = true;
                this.reconnectAttempts = 0;
                log.info('reconnected', '✅ Discord reconnected successfully');
            } catch (e) {
                log.error('reconnect_failed', 'Discord reconnect failed', errorMessage(e));
                this.scheduleReconnect(e);
            }
        }, delay * 1000);
    }

    async stop(): Promise<void> {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.client.destroy();
        this._isConnected = false;
        this.started = false;
        log.info('bot_stopped', 'Discord Bot stopped');
    }

    /** Enviar resposta normalizada via Discord */
    async send(response: NormalizedResponse, context: unknown): Promise<void> {
        const channel = context as TextChannel;
        if (!channel) {
            log.warn('no_channel', 'No Discord channel in context');
            return;
        }

        try {
            // Send attachments first
            if (response.attachments && response.attachments.length > 0) {
                for (const attachment of response.attachments) {
                    await this.sendAttachment(channel, attachment);
                }
            }

            // Send text
            if (!response.text || response.text.trim().length === 0) return;

            // Botões nativos Discord quando opções usam protocolo estruturado
            const hasStructuredOptions = response.options && response.options.length > 0
                && response.options[0].value.startsWith('auth:');

            if (hasStructuredOptions && response.options) {
                const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
                    response.options.map(opt => {
                        const isApprove = opt.value.includes(':approve:');
                        return new ButtonBuilder()
                            .setCustomId(opt.value)
                            .setLabel(opt.label)
                            .setStyle(isApprove ? ButtonStyle.Success : ButtonStyle.Danger);
                    })
                );
                // O pedido inteiro, em partes de 2000 (limite do Discord); os botões vão na última.
                const partes = partesDaMensagem(response.text, 2000);
                for (const parte of partes.slice(0, -1)) await channel.send(parte);
                await channel.send({ content: partes[partes.length - 1], components: [row] });
                return;
            }

            // Discord limit: 2000 chars
            const maxLen = 2000;

            if (response.format === 'markdown') {
                // Discord supports markdown natively
                const texto = tabelasEmLista(response.text); // o Discord não desenha tabela
                if (texto.length <= maxLen) {
                    await channel.send(texto);
                } else {
                    const chunks = this.splitIntoChunks(texto, maxLen);
                    for (const chunk of chunks) {
                        await channel.send(chunk);
                        await new Promise(r => setTimeout(r, 100));
                    }
                }
            } else {
                // Plain or HTML (strip HTML for Discord)
                const text = this.stripHtml(response.text);
                if (text.length <= maxLen) {
                    await channel.send(text);
                } else {
                    const chunks = this.splitIntoChunks(text, maxLen);
                    for (const chunk of chunks) {
                        await channel.send(chunk);
                        await new Promise(r => setTimeout(r, 100));
                    }
                }
            }

            // Reactions
            if (response.reactions && response.reactions.length > 0) {
                // Discord reactions on last sent message — not trivial to implement here
                // Future: store last message ID and react
            }
        } catch (e) {
            log.error('send_failed', e);
        }
    }

    /** Enviar para canal específico (por ID) — usado internamente e pelo Scheduler */
    async sendToChat(channelId: string, response: NormalizedResponse): Promise<void> {
        try {
            const channel = this.client.channels.cache.get(channelId);
            if (!channel || !channel.isTextBased()) {
                log.warn('channel_not_found', `Discord channel ${channelId} not found or not text`);
                // ADR-056, RD-4: com confirmação pedida, o canal ausente é falha de entrega, não silêncio.
                if (response.confirmarEntrega) throw new ErroDeEnvio(`canal do Discord ${channelId} não encontrado ou não é de texto`, 'recusado');
                return;
            }
            await this.send(response, channel);
        } catch (e) {
            log.error('send_to_channel_failed', e);
            if (response.confirmarEntrega) throw e;
        }
    }

    /** @deprecated Use sendToChat instead */
    async sendToChannel(channelId: string, response: NormalizedResponse): Promise<void> {
        return this.sendToChat(channelId, response);
    }

    async healthCheck(): Promise<{ ok: boolean; details?: string }> {
        if (!this._isConnected) {
            return { ok: false, details: 'Not connected' };
        }
        try {
            const user = this.client.user;
            return { ok: true, details: `${user?.username} (${this.client.guilds.cache.size} guilds)` };
        } catch (e) {
            return { ok: false, details: errorMessage(e) };
        }
    }

    // ─── Private: Input Handlers ────────────────────────────────

    private registerHandlers(): void {
        this.client.once('ready', () => {
            log.info('ready', `Logged in as ${this.client.user?.tag}`);
        });

        // ── Rota estruturada: Discord button interactions ─────────────────────
        // customId = "auth:approve|reject:<txnId>" — determinístico, sem parsing textual.
        this.client.on('interactionCreate', async (interaction) => {
            if (!interaction.isButton()) return;
            const btn = interaction as ButtonInteraction;
            const userId = btn.user.id;

            // FAIL-CLOSED: allowlist de usuários vazia nega tudo (ver channels/accessControl.ts).
            if (!isSenderAllowed(this.config.allowedUserIds, userId)) {
                await btn.deferUpdate().catch(() => {});
                return;
            }

            const parts = btn.customId.split(':');
            if (parts[0] === 'auth' && parts.length === 3 && this.workflowCallback) {
                const decision: AuthDecision = parts[1] === 'approve' ? 'approved' : 'rejected';
                const txnId = parts[2];
                log.info('workflow_callback', `userId=${userId} decision=${decision} txn=${txnId}`);
                await btn.deferUpdate().catch(() => {}); // remove spinner do botão
                // NÃO vai para MessageBus
                this.workflowCallback(userId, txnId, decision, btn.channel as TextChannel).catch(err =>
                    log.error('workflow_callback_error', errorMessage(err))
                );
            }
        });

        this.client.on('messageCreate', async (message: Message) => {
            // Ignore bot messages
            if (message.author.bot) return;

            // Guild whitelist — filtro de ESCOPO (fail-open): lista vazia não restringe, e DMs
            // (message.guild ausente) não são filtradas por guild. A autorização real é a de
            // usuário logo abaixo. Ver channels/accessControl.ts (isWithinScope).
            if (!isWithinScope(this.config.allowedGuildIds, message.guild?.id)) {
                return;
            }

            // User whitelist — FAIL-CLOSED: allowlist de usuários vazia nega tudo.
            if (!isSenderAllowed(this.config.allowedUserIds, message.author.id)) {
                return;
            }

            // Determine message type
            let type: NormalizedMessage['type'] = 'text';
            let text = message.content || '';
            const attachments: ChannelAttachment[] = [];

            // Process Discord attachments
            if (message.attachments.size > 0) {
                for (const [, attachment] of message.attachments) {
                    const contentType = attachment.contentType || '';
                    
                    if (contentType.startsWith('image/')) {
                        type = 'photo';
                        attachments.push({
                            type: 'photo',
                            fileId: attachment.id,
                            url: attachment.url,
                            fileName: attachment.name || undefined,
                            width: attachment.width || undefined,
                            height: attachment.height || undefined,
                        });
                    } else if (contentType.startsWith('audio/')) {
                        type = 'audio';
                        attachments.push({
                            // Só a mensagem de voz do Discord traz a forma de onda; música em .ogg é arquivo.
                            type: attachment.waveform ? 'voice' : 'audio',
                            fileId: attachment.id,
                            url: attachment.url,
                            fileName: attachment.name || undefined,
                            mimeType: contentType,
                            duration: undefined,
                        });
                    } else {
                        type = contentType.startsWith('video/') ? 'video' : 'document';
                        attachments.push({
                            type,
                            fileId: attachment.id,
                            url: attachment.url,
                            fileName: attachment.name || undefined,
                            mimeType: contentType || undefined,
                        });
                    }
                }
            }

            // If there are attachments but also text, set type to text
            // (MessageBus will handle both)
            if (attachments.length > 0 && text.trim().length > 0) {
                type = 'text'; // Text takes priority — attachments are supplementary
            }

            const msg: NormalizedMessage = {
                messageId: message.id,
                channel: 'discord',
                userId: message.author.id,
                userName: message.author.username,
                type,
                text,
                attachments: attachments.length > 0 ? attachments : undefined,
                replyToId: message.reference?.messageId || undefined,
                rawContext: message.channel,
                chatId: message.channelId,
                metadata: {
                    guildId: message.guildId,
                    channelId: message.channelId,
                    authorTag: message.author.tag,
                },
            };

            if (this.bus) {
                await this.bus.processMessage(msg);
            }
        });

        this.client.on('error', (error: unknown) => {
            log.error('client_error', error);
        });

        log.info('handlers_registered', 'Discord message handlers registered');
    }

    // ─── Private: Output Helpers ────────────────────────────────

    private async sendAttachment(channel: TextChannel, attachment: ResponseAttachment): Promise<void> {
        try {
            const fs = await import('fs');
            const filePath = typeof attachment.data === 'string' ? attachment.data : '';

            if (!filePath || !fs.existsSync(filePath)) {
                log.warn('attachment_not_found', `File not found: ${filePath}`);
                return;
            }

            const discordAttachment = new AttachmentBuilder(filePath, {
                name: attachment.fileName || undefined,
            });

            switch (attachment.type) {
                case 'audio':
                    await channel.send({ files: [discordAttachment] });
                    break;
                case 'document':
                    await channel.send({ files: [discordAttachment] });
                    break;
                case 'photo':
                    await channel.send({ files: [discordAttachment] });
                    break;
            }
        } catch (e) {
            log.error('attachment_send_failed', e);
        }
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

    private stripHtml(text: string): string {
        const withMarkdown = text
            .replace(/<b>(.*?)<\/b>/g, '**$1**')
            .replace(/<i>(.*?)<\/i>/g, '*$1*')
            .replace(/<code>(.*?)<\/code>/g, '`$1`')
            .replace(/<pre>(.*?)<\/pre>/g, '```\n$1\n```');
        return stripHtmlTags(withMarkdown).trim();
    }
}