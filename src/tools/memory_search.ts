/**
 * memory_search — Busca semântica na memória (embedding → FTS5 → LIKE)
 * Substitui manage_memory search com interface simples
 *
 * Melhorias v2:
 * - Expansão de sinônimos para termos comuns em pt-BR
 * - Boost por recência (fatos recentes têm prioridade)
 * - Busca combinada: semântica + FTS5 + sinonímicos
 * - Ocultação de IDs internos do usuário final
 *
 * ADR-045: procura também nas mensagens gravadas da conversa atual (inclusive as que já saíram do contexto recente)
 * e devolve duas seções, "Na memória" e "Na conversa". Caso real: os links que o usuário mandou na noite anterior
 * estavam gravados, mas nenhuma ferramenta chegava neles, e o objetivo foi atrás deles em fontes externas por 18 minutos.
 */

import { ToolExecutor, ToolResult } from '../loop/agentLoopTypes';
import { MemoryManager, MemoryNode } from '../memory/MemoryManager';
import { formatarAchadosNaConversa } from '../memory/conversationRepository';
import { composeSessionKey } from '../session/SessionKeyFactory';
import { conversaDoTurno } from '../shared/turnCancellation';
import { errorMessage } from '../shared/errors';

/**
 * Sinônimos e expansões para termos comuns em pt-BR.
 * Quando o usuário busca por X, também busca por Y, Z.
 * Isso resolve o problema de "reunião" não encontrar "fact_1777841974958".
 */
const SYNONYM_MAP: Record<string, string[]> = {
    // Eventos e compromissos
    'reunião': ['compromisso', 'encontro', 'agenda', 'horário', 'evento', 'chamada'],
    'compromisso': ['reunião', 'agenda', 'horário', 'evento', 'marcado'],
    'agenda': ['compromisso', 'reunião', 'horário', 'evento', 'calendário'],
    'horário': ['agenda', 'compromisso', 'reunião', 'hora', 'quando'],

    // Clima
    'clima': ['tempo', 'previsão', 'chuva', 'temperatura', 'climatologia'],
    'tempo': ['clima', 'previsão', 'chuva', 'temperatura'],
    'previsão': ['clima', 'tempo', 'chuva', 'temperatura'],

    // Trabalho/Projeto
    'trabalho': ['projeto', 'tarefa', 'atividade', 'entrega', 'job'],
    'projeto': ['trabalho', 'tarefa', 'atividade', 'entrega', 'desenvolvimento'],

    // Família e relações pessoais
    'filho': ['filha', 'filhos', 'filhas', 'criança', 'bebe', 'crianças', 'família'],
    'filha': ['filho', 'filhos', 'filhas', 'criança', 'bebe', 'família'],
    'filhos': ['filho', 'filha', 'filhas', 'crianças', 'família', 'criança'],
    'família': ['filho', 'filha', 'filhos', 'esposa', 'marido', 'parentes', 'familiar'],
    'esposa': ['marido', 'conjuge', 'família', 'casamento', 'casado'],
    'marido': ['esposa', 'conjuge', 'família', 'casamento', 'casado'],
    'mae': ['mãe', 'mamãe', 'mama', 'família', 'pais'],
    'mãe': ['mae', 'mamãe', 'mama', 'família', 'pais'],
    'pai': ['papai', 'papa', 'família', 'pais'],
    'parente': ['família', 'familiar', 'irmão', 'irmã', 'primo', 'tio'],

    // Identidade pessoal
    'nome': ['identidade', 'chamado', 'chama', 'apelido', 'sobrenome', 'chamo'],
    'aniversario': ['aniversário', 'nascimento', 'data', 'nasceu', 'idade', 'anos'],
    'aniversário': ['aniversario', 'nascimento', 'data', 'nasceu', 'idade'],
    'idade': ['anos', 'nascimento', 'nasceu', 'aniversário'],

    // Finanças pessoais
    'carteira': ['portfolio', 'portfólio', 'investimento', 'posição', 'cripto'],
    'investimento': ['carteira', 'portfolio', 'posição', 'cripto', 'ativo'],
    'cripto': ['criptomoeda', 'bitcoin', 'carteira', 'portfolio', 'token'],
};

/**
 * Expande uma query com sinônimos para aumentar recall.
 */
function expandWithSynonyms(query: string): string[] {
    const normalized = query.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const queries = [query]; // Original always included

    for (const [key, synonyms] of Object.entries(SYNONYM_MAP)) {
        const keyNorm = key.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        if (normalized.includes(keyNorm) || normalized.includes(key)) {
            // Add synonyms as additional search terms
            for (const syn of synonyms.slice(0, 3)) { // Limit to 3 to avoid noise
                queries.push(`${query} ${syn}`);
            }
        }
    }

    return queries;
}

export class MemorySearchTool implements ToolExecutor {
    name = 'memory_search';
    description = 'Busca no que o NewClaw já sabe, em dois lugares: a memória interna (fatos e notas registrados) e as mensagens '
        + 'desta conversa, inclusive as que já saíram do contexto recente (o que o usuário disse ou mandou antes, como links, '
        + 'nomes e números). Use ANTES de procurar fora quando o pedido se refere a algo já dito ou enviado nesta conversa. '
        + 'Devolve duas seções: "Na memória" (nós com score de similaridade) e "Na conversa" (mensagens com data e autor). '
        + 'Na memória vem o título e o começo de cada item (200 caracteres); para ler o texto inteiro dos que servirem, chame de '
        + 'novo com abrir: [títulos, como aparecem depois do 📌].';
    parameters = {
        type: 'object',
        properties: {
            query: { type: 'string', description: 'Termo de busca (palavras-chave ou frase)' },
            limit: { type: 'number', description: 'Número máximo de resultados da memória (padrão: 5)' },
            abrir: { type: 'array', items: { type: 'string' }, description: 'ADR-059: títulos de itens já achados, para ler o texto inteiro deles (sem query: só abre)' }
        },
        required: []
    };

    private memoryManager: MemoryManager;
    /** Conversa da chamada atual (`canal:usuário`), recebida por setContext. Sem ela, a busca na conversa não roda. */
    private conversa: string | null = null;

    constructor(memoryManager: MemoryManager) {
        this.memoryManager = memoryManager;
    }

    /** Mesmo caminho de contexto das ferramentas de entrega; o `userId` identifica a conversa (`composeSessionKey`). */
    setContext(_chatId: string, channel?: string, userId?: string): void {
        this.conversa = channel && userId ? composeSessionKey({ channel, userId }) : null;
    }

    async execute(args: Record<string, any>): Promise<ToolResult> {
        // A conversa do turno vem do contexto assíncrono do turno (sem corrida entre conversas simultâneas); fora de um
        // turno (objetivo retomado depois de autorização, por exemplo), vale a recebida por setContext.
        const conversa = conversaDoTurno() ?? this.conversa;
        const query = typeof args.query === 'string' ? args.query : '';
        const limit = (args.limit as number) || 5;
        const abrir = (Array.isArray(args.abrir) ? args.abrir : args.abrir ? [args.abrir] : [])
            .map(n => String(n ?? '').trim()).filter(Boolean);

        // ADR-059: como escolher a música pelo nome e depois escutar — a busca mostra títulos e o começo; `abrir` lê inteiro.
        if (abrir.length > 0) return this.abrirItens(abrir);
        if (!query) {
            return { success: false, output: '', error: 'Query não fornecida (informe query para buscar, ou abrir: [títulos] para ler itens já achados).' };
        }

        let naMemoria: string;
        let memoriaVazia = false;
        try {
            const r = await this.buscarNaMemoria(query, limit);
            memoriaVazia = r === null;
            naMemoria = r === null ? `Na memória: nada encontrado para "${query}".` : `Na memória:\n${r}`;
        } catch (erro) {
            naMemoria = `Na memória: a busca falhou (${errorMessage(erro)}).`;
        }

        let naConversa: string;
        let conversaVazia = false;
        if (!conversa) {
            naConversa = 'Na conversa: esta chamada não sabe qual é a conversa atual; nada foi buscado nela.';
            conversaVazia = true;
        } else {
            try {
                const busca = this.memoryManager.searchMessages(conversa, query);
                conversaVazia = busca.trechos.length === 0;
                naConversa = formatarAchadosNaConversa(query, busca);
            } catch (erro) {
                naConversa = `Na conversa: a busca falhou (${errorMessage(erro)}).`;
            }
        }

        const dica = memoriaVazia && conversaVazia
            ? '\n\nNada encontrado nos dois lugares. Use memory_write (action=create) se precisar registrar esta informação.'
            : '';
        return { success: true, output: `${naMemoria}\n\n${naConversa}${dica}` };
    }

    /** ADR-059: o texto inteiro dos itens pelo título (o mesmo que a busca mostra). Título que não existe: dito, não inventado. */
    private abrirItens(titulos: string[]): ToolResult {
        const partes: string[] = [];
        const naoAchados: string[] = [];
        let abertos = 0;
        for (const titulo of titulos) {
            let nos: MemoryNode[] = [];
            try { nos = this.memoryManager.getNodesByName(titulo); } catch (erro) {
                partes.push(`📌 ${titulo}: a leitura falhou (${errorMessage(erro)}).`);
                continue;
            }
            if (nos.length === 0) { naoAchados.push(titulo); continue; }
            for (const n of nos) { partes.push(`📌 ${n.name} [${n.type}]:\n${n.content || ''}`); abertos++; }
        }
        if (naoAchados.length) partes.push(`Não existe item com o título: ${naoAchados.join(', ')} — use o título como a busca mostrou.`);
        const output = partes.join('\n\n');
        return abertos > 0 ? { success: true, output } : { success: false, output: '', error: output };
    }

    /** A busca na memória de antes da ADR-045, sem mudança: texto dos nós achados, ou null se nada. */
    private async buscarNaMemoria(query: string, limit: number): Promise<string | null> {
        const formatar = (n: MemoryNode & { score?: number }) => {
            const score = n.score ? ` (${(n.score * 100).toFixed(0)}%)` : '';
            return `📌 ${n.name}${score} [${n.type}]: ${(n.content || '').slice(0, 200)}${(n.content || '').length > 200 ? `… [200 de ${n.content!.length} caracteres]` : ''}`;
        };
        try {
            // 1. Search with original query
            let results = await this.memoryManager.semanticSearch(query, limit);

            // 2. If few results, expand with synonyms and search again
            if (results.length < 2) {
                const expandedQueries = expandWithSynonyms(query);
                const seenIds = new Set(results.map((n: MemoryNode) => n.id));

                for (const expandedQuery of expandedQueries.slice(1)) { // Skip original (already searched)
                    try {
                        const expandedResults = await this.memoryManager.semanticSearch(expandedQuery, limit);
                        for (const node of expandedResults) {
                            if (!seenIds.has(node.id)) {
                                // Boost score slightly for synonym match (less confident)
                                results.push({ ...node, score: (node.score || 0.4) * 0.85 });
                                seenIds.add(node.id);
                            }
                        }
                    } catch { /* Skip failed expansions */ }

                    if (results.length >= limit) break;
                }
            }

            // 3. If still few results, try FTS5/LIKE directly (bypass embedding)
            if (results.length < 2) {
                try {
                    const textResults = this.memoryManager.searchNodes(query, limit);
                    const seenIds = new Set(results.map((n: MemoryNode) => n.id));
                    for (const node of textResults) {
                        if (!seenIds.has(node.id)) {
                            results.push({ ...node, score: 0.3 }); // Lower confidence for text-only match
                            seenIds.add(node.id);
                        }
                    }
                } catch { /* Fallback already covered */ }
            }

            // 4. Sort by score descending
            results.sort((a: MemoryNode & { score?: number }, b: MemoryNode & { score?: number }) => (b.score || 0) - (a.score || 0));
            results = results.slice(0, limit);

            // 5. Format output — HIDE internal IDs from user
            return results.length === 0 ? null : results.map(formatar).join('\n');
        } catch {
            // Fallback to simple search (a falha deste também sobe para execute())
            const nodes = this.memoryManager.searchNodes(query, limit);
            return nodes.length === 0 ? null : nodes.map(formatar).join('\n');
        }
    }
}
