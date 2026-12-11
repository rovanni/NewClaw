/**
 * ContextCompressor — responsável pela sumarização via LLM de mensagens antigas.
 *
 * Separação de responsabilidades intencional:
 * - SessionManager.compactarParaCaber(): orquestração (quando acionar, o que resumir, checkpoints)
 * - ContextCompressor: sumarização via LLM (o trabalho pesado de compressão)
 *
 * Use via SessionManager, não diretamente no AgentLoop.
 *
 * ADR-051: antes, `compress()` tinha um limiar próprio (12.000 caracteres ou 4 mensagens) e guardava as 4 últimas do lote
 * fora do resumo — mas quem chamava só aproveitava o resumo, então essas 4 sumiam da conversa (nem no resumo, nem no
 * histórico). Abaixo do limiar, devolvia as mensagens sem resumir e quem chamava caía num resumo de 150 caracteres por
 * pedido. E cada resumo novo substituía o anterior sem incorporá-lo. Agora quem decide O QUE resumir é o SessionManager;
 * aqui o resumo incorpora o anterior e TODAS as mensagens recebidas, e uma falha é lançada (quem chama tenta de novo depois,
 * sem descartar nada).
 */

import { extractText } from './ResponseAdapter';
import { ProviderFactory } from '../core/ProviderFactory';
import { mensagemNoLimite } from './ContextBuilder';

export class ContextCompressor {
    private providerFactory: ProviderFactory;

    constructor(providerFactory: ProviderFactory) {
        this.providerFactory = providerFactory;
    }

    /**
     * O resumo atualizado da conversa: o resumo anterior (se houver) com as `mensagens` incorporadas. Cada mensagem vai pelo
     * mesmo recorte do histórico (`mensagemNoLimite`, corte declarado). Lança se o LLM falhar ou responder vazio.
     */
    /**
     * A janela medida do modelo que RESUME (o padrão do ProviderFactory, o mesmo de `resumir`) — que pode ser menor que a do
     * modelo do turno. Quem divide a conversa em partes usa as duas: uma parte do tamanho do orçamento de um modelo de nuvem,
     * mandada a um modelo local de 8k, teria o começo do prompt (o resumo anterior) truncado pelo Ollama. undefined = não medida.
     */
    async janelaDoResumidor(): Promise<{ tokens: number; origem: string } | undefined> {
        return this.providerFactory.janelaMedida?.().catch(() => undefined);
    }

    async resumir(
        resumoAnterior: string | null,
        mensagens: Array<{ role: 'user' | 'assistant'; content: string }>,
        maxMessageChars: number,
    ): Promise<string> {
        const conversa = mensagens
            .map(m => `${m.role === 'user' ? 'Usuário' : 'Assistente'}: ${mensagemNoLimite(m.content, maxMessageChars)}`)
            .join('\n');
        const pedido = resumoAnterior
            ? `Resumo da conversa até aqui:\n${resumoAnterior}\n\nMensagens seguintes:\n${conversa}`
            : `Conversa:\n${conversa}`;

        const response = await this.providerFactory.getProvider().chat([
            {
                role: 'system',
                content: 'Você é um assistente de resumo. Escreva o resumo atualizado da conversa em português, de forma concisa: ' +
                    'incorpore o resumo anterior (quando houver) e as mensagens seguintes, mantendo fatos, decisões, pedidos em aberto ' +
                    'e informações importantes. Máximo 200 palavras.',
            },
            { role: 'user', content: pedido },
        ]);
        const texto = extractText(response.content || '').trim();
        if (!texto) throw new Error('o modelo devolveu um resumo vazio');
        return texto;
    }
}
