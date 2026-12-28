/**
 * AuthorizationManager — Human-in-the-Loop Management
 * 
 * Encapsulates pending actions, authorization requests, and execution.
 */

import { createLogger } from '../shared/AppLogger';
import { semSigilosos } from '../shared/argumentosDaChamada';
import { ResponseOption } from '../channels/ChannelAdapter';
import { isDestructiveCommand } from '../shared/destructiveCommandPatterns';
import { ToolRegistry } from '../core/ToolRegistry';
import { CREDENCIAL_OCULTADA, ocultarCredenciais } from '../shared/segredos';


const log = createLogger('AuthorizationManager');

/**
 * ADR-028: texto com dado do usuário (conteúdo de nó) entre crases, como o comando do exec_command — `*` e `_` do conteúdo
 * não viram formatação no Telegram. Crase interna vira aspa simples (fecharia o trecho). Usado no pedido de confirmação e
 * no recibo "O que foi alterado" (`AgentLoop.comAlteracoes`, por `textoOuLiteral`: só a linha com caractere de formatação).
 */
export function literalNoMarkdown(s: string): string {
    return `\`${s.replace(/`/g, "'")}\``;
}

/**
 * Medição da etapa 1 (18/12/2026): o recibo saía todo entre crases e, no Telegram, cada linha virava fonte de código —
 * estranho para quem é leigo. As crases só protegem contra caractere que algum canal converte em formatação ou markup
 * (`*` `_` `~` crase `[` `]` `<` `>` `&`): sem nenhum deles, a linha sai como texto; com algum, entre crases como antes.
 * Fato de forma (quais caracteres há), não de sentido.
 */
const CARACTERE_DE_FORMATACAO = /[*_~`[\]<>&]/;
export function textoOuLiteral(s: string): string {
    return CARACTERE_DE_FORMATACAO.test(s) ? literalNoMarkdown(s) : s;
}

/**
 * Quanto do pedido se mostra, somados os argumentos. Com o resto do texto, cabe numa mensagem do Telegram (4096). Acima disso o
 * corte é dito, com o tamanho verdadeiro.
 */
const LIMITE_DO_PEDIDO = 3000;

/**
 * Os argumentos como a ação vai recebê-los (ADR-005 §13). Antes o comando saía cortado em 70 caracteres e as outras ferramentas
 * mostravam dois argumentos de 60: a pessoa aprovava o que não via. `semNome`: o argumento que dispensa o nome (o comando).
 *
 * O texto vai ao canal e à conversa guardada: a credencial não aparece nele, venha do resultado de outro passo ou de um comando
 * que o agente escreveu, e o pedido diz quantas foram ocultadas. A ação aprovada recebe o valor.
 */
function argumentosInteiros(args: Record<string, unknown>, semNome?: string): string[] {
    let resta = LIMITE_DO_PEDIDO;
    let credenciais = 0;
    let podeExecutar = false;
    const nomes = Object.keys(args).filter(n => args[n] !== undefined).sort((a, b) => Number(b === semNome) - Number(a === semNome));
    const linhas = nomes.map(nome => {
        const valor = args[nome];
        const original = typeof valor === 'string' ? valor : JSON.stringify(valor);
        // Com o nome na frente: em `password: x`, é ele que diz que o valor é uma senha. Antes do corte, que partiria a credencial.
        const semCredencial = semCredenciais(`${nome}: ${original}`);
        const texto = semCredencial.texto.slice(nome.length + 2);
        credenciais += semCredencial.ocultadas;
        podeExecutar ||= semCredencial.podeExecutar;
        const visto = texto.slice(0, resta);
        resta -= visto.length;
        const rotulo = nome === semNome ? '' : `${nome}: `;
        const corte = visto.length < texto.length ? `_(só os primeiros ${visto.length} de ${original.length} caracteres; a ação usa todos)_` : '';
        // Várias linhas, crase ou texto longo (que o canal pode ter de dividir): bloco de código. Um espaço de largura zero entre
        // crases vizinhas impede que o conteúdo feche o bloco.
        if (/[\n`]/.test(visto) || visto.length > 400) return `${rotulo}\n\`\`\`\n${visto.replace(/`(?=`)/g, '`\u200b')}\n\`\`\`${corte ? `\n${corte}` : ''}`;
        return [`${rotulo}${visto ? `\`${visto}\`` : texto === '' ? '(vazio)' : ''}`.trim(), corte].filter(Boolean).join(' ');
    });
    return [...linhas, ...avisosDeCredencial(credenciais, podeExecutar)];
}

/** Símbolos que emendam, embutem ou redirecionam um comando. */
const OPERADORES = /[$`&|;<>\n]/g;

/** `podeExecutar`: há operador na parte ocultada. `-psenha&programa` é ocultado inteiro, e ali há mais do que uma senha. */
function semCredenciais(texto: string): { texto: string; ocultadas: number; podeExecutar: boolean } {
    const r = ocultarCredenciais(texto);
    const operadores = (t: string): number => (t.replaceAll(CREDENCIAL_OCULTADA, '').match(OPERADORES) ?? []).length;
    return { ...r, podeExecutar: r.ocultadas > 0 && operadores(r.texto) !== operadores(texto) };
}

function avisosDeCredencial(ocultadas: number, podeExecutar: boolean): string[] {
    return [
        ocultadas > 0 ? `${ocultadas} credencial(is) não aparece(m) neste pedido; a ação recebe o valor verdadeiro.` : '',
        podeExecutar ? 'A parte ocultada tem símbolos que o terminal pode executar. Cancele se não esperava uma senha aqui.' : '',
    ].filter(Boolean);
}

/** O comando para o cartão do painel, com os mesmos avisos do texto do pedido. */
export function comandoParaOCartao(comando: string): string {
    const r = semCredenciais(comando);
    return [r.texto, ...avisosDeCredencial(r.ocultadas, r.podeExecutar)].join('\n');
}

export interface PendingAction {
    toolName: string;
    arguments: Record<string, any>;
    timestamp: number;
    txnId?: string;
}

export interface AuthRequest {
    text: string;
    options: ResponseOption[];
}

export class AuthorizationManager {
    private pendingActions = new Map<string, PendingAction>();

    /** Add a tool call to the pending queue */
    addPending(conversationId: string, toolName: string, args: Record<string, any>, txnId?: string): void {
        this.pendingActions.set(conversationId, {
            toolName,
            arguments: args,
            timestamp: Date.now(),
            txnId,
        });
        log.info(`[AUTH] Action pending for ${conversationId}: ${toolName}${txnId ? ` txn=${txnId}` : ''}`);
    }

    /** Get the pending action for a conversation */
    getPending(conversationId: string): PendingAction | undefined {
        return this.pendingActions.get(conversationId);
    }

    /** Remove a pending action */
    removePending(conversationId: string): void {
        this.pendingActions.delete(conversationId);
    }

    /** Remove a pendência de uma transação já resolvida, seja qual for a conversa em que foi registrada. */
    removePendingByTxn(txnId: string): void {
        for (const [conversationId, p] of this.pendingActions) {
            if (p.txnId === txnId) this.pendingActions.delete(conversationId);
        }
    }

    /**
     * Format a request message with interactive buttons.
     *
     * Quando txnId é fornecido (novo fluxo WorkflowEngine), os valores dos botões
     * usam o protocolo estruturado "auth:approve|reject:<txnId>" — determinístico,
     * independente de idioma, sem regex semântico no receptor.
     *
     * Sem txnId (fallback legado), usa "sim"/"cancelar" como antes.
     */
    formatRequest(toolName: string, args: Record<string, any>, txnId?: string): AuthRequest {
        const { emoji, action, details, risk, aviso } = this.summarize(toolName, args);

        const lines = [
            `${emoji} **${action}**`,
            '',
            ...details.map(d => `• ${d}`),
            '',
            aviso ?? (risk === 'irreversible'
                ? '⚠️ _Depois de apagado, só volta restaurando um backup. Confirme apenas se tiver certeza._'
                : risk === 'high'
                ? '⚠️ _Esta ação pode modificar o sistema. Confirme apenas se esperava isso._'
                : '_Confirme para autorizar. Se cancelar, esta ação não é feita._'),
        ];

        const text = lines.join('\n');

        const options: ResponseOption[] = txnId
            ? [
                { label: '✅ Sim, pode fazer', value: `auth:approve:${txnId}` },
                { label: '❌ Não, cancela',    value: `auth:reject:${txnId}` },
              ]
            : [
                { label: '✅ Sim, pode fazer', value: 'sim' },
                { label: '❌ Não, cancela',    value: 'cancelar' },
              ];

        return { text, options };
    }

    private summarize(toolName: string, args: Record<string, any>): {
        emoji: string; action: string; details: string[]; risk: 'low' | 'medium' | 'high' | 'irreversible'; aviso?: string;
    } {
        // ADR-028: a tool que apaga dado do usuário descreve o que sairia — a mesma resposta que fez o portão perguntar.
        const confirmacao = ToolRegistry.confirmacaoDoDono(toolName, args);
        if (confirmacao?.aviso) {
            const argumentos = confirmacao.mostrarArgumentos ? argumentosInteiros(semSigilosos(toolName, args), 'command') : [];
            return { emoji: '🔑', action: confirmacao.acao, details: [...confirmacao.detalhes.map(literalNoMarkdown), ...argumentos], risk: 'high', aviso: confirmacao.aviso };
        }
        if (confirmacao) return { emoji: '🗑️', action: confirmacao.acao, details: confirmacao.detalhes.map(literalNoMarkdown), risk: 'irreversible' };

        switch (toolName) {
            case 'exec_command': {
                return {
                    emoji: '🖥️',
                    action: 'Executar comando no servidor',
                    details: argumentosInteiros(args, 'command'),
                    risk: isDestructiveCommand(String(args.command || '')) ? 'high' : 'medium',
                };
            }

            case 'write_file':
            case 'edit_file': {
                const filePath = String(args.path || args.file_path || '');
                const fileName = filePath.split('/').pop() || filePath;
                const isOverwrite = toolName === 'write_file';
                return {
                    emoji: '📝',
                    action: isOverwrite ? `Criar/sobrescrever arquivo` : `Editar arquivo`,
                    details: [`\`${fileName}\``],
                    risk: 'medium',
                };
            }

            case 'send_document': {
                const filePath = String(args.file_path || '');
                const fileName = filePath.split('/').pop() || filePath;
                return {
                    emoji: '📤',
                    action: 'Enviar arquivo',
                    details: [`\`${fileName}\``],
                    risk: 'low',
                };
            }

            case 'send_image':
            case 'send_video':
            case 'send_audio': {
                const filePath = String(args.file_path || args.path || '');
                const fileName = filePath.split('/').pop() || filePath;
                const typeLabel = toolName === 'send_image' ? 'imagem' : toolName === 'send_video' ? 'vídeo' : 'áudio';
                return {
                    emoji: '📤',
                    action: `Enviar ${typeLabel}`,
                    details: [`\`${fileName}\``],
                    risk: 'low',
                };
            }

            case 'read_tool': {
                const filePath = String(args.path || args.file_path || '');
                const fileName = filePath.split('/').pop() || filePath;
                return {
                    emoji: '📂',
                    action: 'Ler arquivo',
                    details: [`\`${fileName}\``],
                    risk: 'low',
                };
            }

            case 'schedule_tool': {
                return {
                    emoji: '⏰',
                    action: 'Agendar tarefa',
                    details: [
                        args.task ? `Tarefa: ${String(args.task).slice(0, 60)}` : '',
                        args.when ? `Quando: ${args.when}` : '',
                    ].filter(Boolean),
                    risk: 'low',
                };
            }

            default: {
                return {
                    emoji: '🛠️',
                    action: `Usar ferramenta: ${toolName}`,
                    details: argumentosInteiros(semSigilosos(toolName, args)),
                    risk: 'medium',
                };
            }
        }
    }

}
