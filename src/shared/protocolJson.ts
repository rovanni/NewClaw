/**
 * protocolJson — a leitura do JSON do protocolo do agente (thought/action/evaluation), num lugar só.
 *
 * Saiu de `loop/agentOutputParser.ts` (23/12/2026) para que `shared/extractText.ts` — usado também por `memory/`, que não depende
 * de `loop/` — leia com o MESMO leitor: ele tinha uma terceira leitura própria (`JSON.parse` direto), que deixava passar como
 * texto o JSON que as outras duas entendiam.
 */

export interface AcaoDoProtocolo { type?: string; name?: string; content?: string; input?: Record<string, unknown> }

/**
 * Dados atômicos que o LLM emite no protocolo estruturado (action/thought/evaluation).
 *
 * Morava em `ContentExtractor.ts` junto com uma segunda implementação de `parseLLMResponse`/
 * `sanitizeContent`/`extractText` que ninguém mais consumia (issue 004: duas `extractText` com
 * o mesmo nome e assinaturas diferentes, uma delas com docstring apontando consumidores que já
 * tinham migrado). O módulo inteiro foi removido; o tipo mora aqui, junto do leitor que de fato o
 * produz.
 */
export interface ParsedLLMResponse {
    action?: AcaoDoProtocolo;
    /** Só quando o modelo mandou `action` como lista: todas as ferramentas dela, na ordem (`action` é a primeira). */
    actions?: AcaoDoProtocolo[];
    thought?: string;
    evaluation?: { is_complete?: boolean; confidence?: 'low' | 'medium' | 'high'; reason?: string };
    content?: string;
}

/**
 * Fonte única de "ler o JSON do protocolo" (issue 065b, 06/10/2026). Antes havia duas leituras que divergiam:
 * `ProtocolParser.attemptJsonParse` (decide o rumo do turno) e `parseLLMResponse` (de onde sai o texto entregue).
 * Teste pelo painel, glm-5.3: o modelo devolveu `{"thought":…,"action":{"type":"final_answer","content":"…"}}` com
 * QUEBRAS DE LINHA CRUAS dentro das strings (JSON inválido: "Bad control character in string literal"). O
 * ProtocolParser caiu na extração parcial e encerrou como final_answer; `parseLLMResponse` devolveu null e o usuário
 * recebeu o JSON interno inteiro na tela. Produção: 4 respostas assim entregues (maio–julho).
 *
 * Só SINTAXE, nenhuma interpretação: (1) o texto inteiro; (2) o bloco `{…}` mais externo, achado respeitando
 * strings (chave dentro de string não conta); para cada um, tenta como está e, se falhar, com caracteres de
 * controle crus escapados DENTRO de strings (\n, \r, \t — o que o modelo quis dizer é inequívoco); por último,
 * sem vírgula sobrando antes de `}`/`]`.
 */
function tryParseJsonCandidate(c: string): ParsedLLMResponse | null {
    const leniente = escapeControlCharsInStrings(c, true);
    for (const tentativa of [c, escapeControlCharsInStrings(c), leniente, leniente.replace(/,\s*([}\]])/g, '$1')]) {
        try {
            const parsed = JSON.parse(tentativa);
            if (parsed !== null && typeof parsed === 'object') return parsed as ParsedLLMResponse;
        } catch { /* próxima */ }
    }
    return null;
}

function hasProtocolKeys(obj: unknown): boolean {
    return obj !== null && typeof obj === 'object' && !Array.isArray(obj)
        && ('action' in obj || 'thought' in obj || temAcaoNossa((obj as { actions?: unknown }).actions));
}

/**
 * `action` na forma que o laço executa, ou ausente quando não dá para entender (VPS, 23/12/2026: o modelo mandou `action`
 * como LISTA de ferramentas; o leitor só conhecia o objeto, nada rodou e o JSON cru saiu como resposta).
 *
 * Lista: entendida INTEIRA ou recusada INTEIRA — executar só a parte reconhecida esconderia do modelo que o resto não rodou.
 * Resposta final na mesma lista de ferramentas foi escrita antes de existir resultado: não é entregue, as ferramentas rodam.
 *
 * `actions` no plural (Mistral local, 23/12/2026) é lido como a lista. `action` E `actions` juntos: recusado, não dá para saber
 * qual vale. O `actions` que sai daqui é sempre o conferido, nunca o que o modelo escreveu.
 */
function normalizarAcao(obj: ParsedLLMResponse): ParsedLLMResponse {
    const { actions: plural, ...semPlural } = obj as ParsedLLMResponse & { actions?: unknown };
    if (plural !== undefined && plural !== null && !(Array.isArray(plural) && plural.length === 0 && semPlural.action)) {
        return normalizarAcao({ ...semPlural, action: semPlural.action ? undefined : plural } as ParsedLLMResponse);
    }
    obj = semPlural;
    if (!('action' in obj)) return obj;
    const crua: unknown = obj.action;
    const itens = (Array.isArray(crua) ? crua : [crua]).map(comTextoNoLugar);
    const ferramentas = itens.filter(ehFerramenta);
    const finais = itens.filter(ehRespostaFinal);
    const entendida = itens.length > 0 && ferramentas.length + finais.length === itens.length && (ferramentas.length > 0 || finais.length === 1);
    if (!Array.isArray(crua)) {
        // `content` sem `type` já valia como resposta final (normalizeResponse).
        const textoSemTipo = ehObjeto(crua) && !crua.type && typeof crua.content === 'string' && crua.content.trim() !== '';
        return entendida ? { ...obj, action: itens[0] as AcaoDoProtocolo } : textoSemTipo ? obj : { ...obj, action: undefined };
    }
    if (!entendida) return { ...obj, action: undefined };
    return ferramentas.length > 0 ? { ...obj, action: ferramentas[0], actions: ferramentas } : { ...obj, action: finais[0] };
}

function ehObjeto(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function ehFerramenta(v: unknown): v is AcaoDoProtocolo {
    return ehObjeto(v) && v.type === 'tool' && typeof v.name === 'string' && v.name.trim() !== '';
}
/** `actions` só é do protocolo se algum item for das nossas ações: `{"actions":[{"name":"x","type":"e-mail"}]}` pode ser a resposta. */
function temAcaoNossa(v: unknown): boolean {
    return Array.isArray(v) && v.some(i => ehFerramenta(i) || ehRespostaFinal(comTextoNoLugar(i)));
}
/**
 * A resposta final com o texto em `input.content`, a forma das ferramentas, em vez de `content`. O texto está inteiro e o lugar não
 * muda o que ele é. Modelo local, 27/12/2026: era recusada, e o modelo repetia a mesma resposta certa de 5 a 9 vezes.
 */
function comTextoNoLugar(v: unknown): unknown {
    if (ehRespostaFinal(v) || !ehObjeto(v) || v.type !== 'final_answer' || !ehObjeto(v.input) || typeof v.input.content !== 'string') return v;
    return { ...v, content: v.input.content };
}
function ehRespostaFinal(v: unknown): v is AcaoDoProtocolo {
    return ehObjeto(v) && v.type === 'final_answer' && typeof v.content === 'string' && v.content.trim() !== '';
}

/** O cabeçalho de cada resultado do turno, como a síntese o recebe. Só o sistema o escreve. */
export function cabecalhoDoResultado(posicao: number, total: number, ferramenta: string, falhou?: boolean): string {
    return `[Resultado ${posicao} de ${total} — ${ferramenta}${falhou ? ' — FALHOU' : ''}]`;
}
/** Teste com modelo local (24/12/2026): em vez de responder, a síntese inventou um "[Resultado 4 de 4 — read_document]" que não existiu, e ele foi entregue. */
const COMECA_COMO_RESULTADO = /^\[Resultado \d+ de \d+ — [\w.-]+(?: — FALHOU)?\]/;

/**
 * Este texto é uma mensagem interna do protocolo (thought/action, ou o resultado de uma ferramenta), e não uma resposta? Só FORMA. Quem chama tira antes o que há
 * para entregar (`action.content`); o que sobra e responde `true` aqui nunca vai ao usuário.
 *
 * JSON lido: a ação é das nossas, ou o texto todo é o JSON com `thought`/`action`. Com prosa em volta, um `thought` sozinho num
 * bloco de código pode ser o exemplo que o usuário pediu: aí, e no JSON que não se lê (cortado, malformado), valem as marcas do
 * protocolo fora de code fences.
 */
export function ehMensagemInterna(texto: string): boolean {
    const limpo = texto.trim();
    if (!limpo) return false;
    if (COMECA_COMO_RESULTADO.test(limpo)) return true;
    const parsed = parseProtocolJson(limpo);
    const lido = parsed !== null && hasProtocolKeys(parsed);
    if (lido) {
        if (parsed.action?.type === 'tool' || parsed.action?.type === 'final_answer') return true;
        const semCerca = limpo.replace(/^```\w*\s*/, '').replace(/\s*```$/, '');
        const inteiro = tryParseJsonCandidate(semCerca) as { action?: unknown; actions?: unknown } | null;
        if (inteiro !== null) return 'thought' in inteiro || (inteiro.action !== null && typeof inteiro.action === 'object') || temAcaoNossa(inteiro.actions);
    }
    const semCercas = limpo.replace(/```[\s\S]*?```/g, '');
    return /^\s*\{[\s\S]*?"thought"\s*:/.test(limpo)
        || (!lido && /```json\s*\{\s*"thought"\s*:/.test(limpo))
        || /^\s*```json[\s\S]*?"thought"\s*:/.test(limpo)
        || /\{\s*"thought"\s*:\s*"/.test(semCercas)
        || /"thought"\s*:\s*"[\s\S]{0,4000}?"actions?"\s*:\s*[[{]/.test(semCercas)
        || /"actions?"\s*:\s*(?:\[\s*)?\{\s*"type"\s*:\s*"(?:tool|final_answer)"/.test(semCercas);
}

export function parseProtocolJson(text: string): ParsedLLMResponse | null {
    if (!text) return null;
    const trimmed = text.trim();
    let firstValid: ParsedLLMResponse | null = null;

    const wholeParsed = tryParseJsonCandidate(trimmed);
    if (wholeParsed !== null) {
        if (hasProtocolKeys(wholeParsed)) return normalizarAcao(wholeParsed);
        firstValid = wholeParsed;
    }

    let lastProtocolObj: ParsedLLMResponse | null = null;
    for (const bloco of allTopLevelJsonBlocks(text)) {
        if (bloco === trimmed) continue;
        const parsed = tryParseJsonCandidate(bloco);
        if (parsed === null) continue;
        if (firstValid === null) firstValid = parsed;
        if (hasProtocolKeys(parsed)) lastProtocolObj = parsed;
    }

    return lastProtocolObj ? normalizarAcao(lastProtocolObj) : firstValid;
}

/** Todos os blocos `{…}` balanceados de nível superior, contando chaves só FORA de strings JSON. */
function allTopLevelJsonBlocks(text: string): string[] {
    const blocks: string[] = [];
    let start = -1, depth = 0, inString = false, escaped = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (depth === 0) {
            if (ch === '{') { start = i; depth = 1; inString = false; escaped = false; }
            continue;
        }
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
        } else if (ch === '{') {
            depth++;
        } else if (ch === '}') {
            depth--;
            if (depth === 0 && start !== -1) {
                blocks.push(text.slice(start, i + 1));
                start = -1;
            }
        }
    }
    return blocks;
}

/**
 * Escapa \n, \r e \t crus que aparecem DENTRO de strings JSON (fora delas são espaço em branco válido).
 * Com `aspasLenientes` (última tentativa): uma `"` dentro de string só a FECHA se o próximo caractere significativo
 * for `,`, `}`, `]` ou `:` — senão é aspa literal do texto (ex.: `a sensação de "frio" é maior`) e é escapada. Mesma
 * regra sintática de reparadores de JSON; nada de interpretação de conteúdo.
 */
function escapeControlCharsInStrings(text: string, aspasLenientes = false): string {
    const chars = [...text];
    let out = '', inString = false, escaped = false;
    for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (inString) {
            if (escaped) { escaped = false; out += ch; continue; }
            if (ch === '\\') { escaped = true; out += ch; continue; }
            if (ch === '"') {
                if (aspasLenientes) {
                    let j = i + 1;
                    while (j < chars.length && /\s/.test(chars[j])) j++;
                    if (j < chars.length && !',}]:'.includes(chars[j])) { out += '\\"'; continue; }
                }
                inString = false; out += ch; continue;
            }
            out += ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : ch === '\t' ? '\\t' : ch;
            continue;
        }
        if (ch === '"') inString = true;
        out += ch;
    }
    return out;
}

// Strip only real model artifacts: think/reasoning tags that leak into output.
// Everything else is the LLM's responsibility — don't second-guess its formatting.
export function sanitizeContent(content: string): string {
    if (!content) return '';
    return content
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
        .replace(/<\/?think>/gi, '')
        .trim();
}

/** A mensagem do modelo como o AgentLoop a lê: sem o raciocínio em `<think>`. Quem precisa saber o que ele pediu lê por aqui. */
export function parseLLMResponse(content: string): ParsedLLMResponse | null {
    if (!content) return null;
    return parseProtocolJson(sanitizeContent(content));
}
