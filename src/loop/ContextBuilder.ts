/**
 * ContextBuilder — Pipeline unificado de seleção de contexto para o LLM.
 *
 * Consolida três responsabilidades anteriormente fragmentadas (Fase 2.1):
 *   1. Budget de tokens por bloco    (ex-ContextBudget)
 *   2. Seleção hierárquica de memória(ex-ContextPlanner)
 *   3. Montagem do contexto final    (ContextBuilder)
 *
 * Pipeline: query → calculateBudget → selectMemory → buildContext → prompt
 *
 * Ranking: similarity * 0.6 + connectivity * 0.25 + recency * 0.15
 * Seleção: top-K (5-8 nós) com conteúdo compactado
 */

import { MemoryManager, type MemoryNode } from '../memory/MemoryManager';
import type { MemoryFacade } from '../memory/MemoryFacade';
import { classifyDomain, type DomainClassifierLLM } from '../memory/DomainRegistry';
import type { DomainSummaryService } from '../memory/DomainSummaryService';
import type { EpisodicMemoryService } from '../memory/EpisodicMemoryService';
import type { CognitiveReflectionEngine } from '../memory/CognitiveReflectionEngine';
import { MultiLayerRetriever } from '../memory/MultiLayerRetriever';
import { CognitiveMemoryIndex, MemoryTier, type MemoryIndexEntry } from '../memory/CognitiveMemoryIndex';
import { createLogger } from '../shared/AppLogger';
import { keywordBoundaryMatches } from '../shared/keywordBoundary';
import { limiteComum } from '../shared/orcamentoDeTexto';

const log = createLogger('ContextBuilder');

// ── Seção 1: Budget de tokens por bloco (ex-ContextBudget) ──────────────────

export interface ContextBlock {
    role: 'system' | 'user' | 'assistant';
    content: string;
    priority: number; // higher = more important (kept first when truncating)
}

export interface ContextBudgetConfig {
    maxCtx: number;
    reservedForResponse: number;
    systemMaxTokens: number;
    stateMaxTokens: number;
    memoryMaxTokens: number;
    historyMaxTokens: number;
    /** Teto do bloco do resumo da conversa (checkpoint). Antes era o mesmo `historyMaxTokens`. */
    resumoMaxTokens: number;
    skillsMaxTokens: number;
    /** Até quantas mensagens; ausente = sem limite por contagem, só `historyMaxTokens` (ADR-051: o histórico do agente). */
    maxHistoryMessages?: number;
    maxMessageChars: number;
}

export const DEFAULT_BUDGET: ContextBudgetConfig = {
    maxCtx: parseInt(process.env.OLLAMA_NUM_CTX || '32768', 10),
    reservedForResponse: 4000,
    systemMaxTokens: 1500,
    stateMaxTokens: 500,
    memoryMaxTokens: 1000,
    historyMaxTokens: 2000,
    resumoMaxTokens: 2000,
    skillsMaxTokens: 500,
    maxHistoryMessages: 6,
    maxMessageChars: 1500,
};

export function estimateTokens(text: string): number {
    if (!text) return 0;
    const codeRatio = (text.match(/[{}()[\]:;,=<>\/]/g) || []).length / text.length;
    const charsPerToken = 3 + (1 - codeRatio) * 0.5;
    return Math.ceil(text.length / charsPerToken);
}

/**
 * A declaração de um corte (Informação Completa para Decidir, proibição 2): quanto foi mostrado do total e que o corte é do
 * sistema. Antes os dois cortes abaixo escreviam só `[...truncated]` — o modelo não distinguia "o dado acaba aqui" de "o
 * prompt cortou aqui" (o prompt-mestre de `execution`, ~2,7 mil tokens, era cortado em 1.500 em toda chamada).
 */
export function declaracaoDeCorte(mostrados: number, total: number): string {
    return `\n[corte do sistema: ${mostrados} de ${total} caracteres mostrados — o resto foi omitido pelo limite do contexto; o corte é do sistema, não do dado]`;
}

/** Corta no fim de frase/linha mais próximo, sem passar de `maxChars` contando a declaração. */
function cortarDeclarando(text: string, maxChars: number): string {
    // Teto menor que a declaração inteira: a forma curta, que ainda diz que houve corte (nunca um corte calado).
    if (declaracaoDeCorte(text.length, text.length).length * 2 > maxChars) {
        const curta = (m: number) => `\n[corte do sistema: ${m} de ${text.length} caracteres]`;
        const util = Math.max(0, maxChars - curta(text.length).length);
        return text.slice(0, util) + curta(util);
    }
    const reserva = declaracaoDeCorte(text.length, text.length).length;
    const util = Math.max(0, maxChars - reserva);
    const truncated = text.slice(0, util);
    const lastPeriod = truncated.lastIndexOf('.');
    const lastNewline = truncated.lastIndexOf('\n');
    const cutPoint = Math.max(lastPeriod + 1, lastNewline, util - 100);
    const mostrado = truncated.slice(0, cutPoint > 0 ? cutPoint : util);
    return mostrado + declaracaoDeCorte(mostrado.length, text.length);
}

export function truncateToTokens(text: string, maxTokens: number): string {
    if (!text) return '';
    const estimated = estimateTokens(text);
    if (estimated <= maxTokens) return text;
    return cortarDeclarando(text, Math.floor(maxTokens * 3.5));
}

export function truncateToChars(text: string, maxChars: number): string {
    if (!text || text.length <= maxChars) return text || '';
    return cortarDeclarando(text, maxChars);
}

/**
 * Uma mensagem da conversa no limite de caracteres, com o corte DECLARADO no próprio texto (Informação Completa para
 * Decidir, proibição 2). Mantém o começo e o fim e omite o meio: numa mensagem longa colada pelo usuário, o pedido
 * costuma vir no fim — caso real (VPS, 03/11/2026): 1.584 caracteres de ementa terminando em "poderia criar a aula 01
 * de 4 horas", e o corte do começo apagava justamente o pedido. Fonte única do recorte por mensagem: o histórico do
 * agente (ContextBudget) e o das decisões antes dele (MessageBus → classificador, roteador, juiz de suficiência).
 */
export function mensagemNoLimite(text: string, maxChars: number): string {
    if (!text || text.length <= maxChars) return text || '';
    const aviso = (mostrados: number) => `\n[corte do sistema: trecho do meio omitido — ${mostrados} de ${text.length} caracteres mostrados]\n`;
    const util = Math.max(0, maxChars - aviso(maxChars).length);
    const inicio = Math.ceil(util / 2);
    const fim = util - inicio;
    return text.slice(0, inicio) + aviso(inicio + fim) + (fim > 0 ? text.slice(text.length - fim) : '');
}

/**
 * ADR-040 — o bloco de skills no teto `skillsMaxTokens`, com o corte DECLARADO (Informação Completa para Decidir, proibição 2).
 * Antes `truncateToTokens` cortava e escrevia só `[...truncated]`: com 18 skills casadas chegava o começo da primeira e o
 * modelo não sabia que as outras existiam. Agora o fim do bloco diz quanto foi mostrado e o nome de cada skill cortada.
 * Os nomes saem dos títulos que o próprio sistema escreve (`### SKILL: nome`, `### SKILL MANUAL: nome`), não do texto delas.
 */
export function blocoDeSkillsNoLimite(text: string, maxTokens: number): string {
    if (!text || estimateTokens(text) <= maxTokens) return text || '';
    const titulos = [...text.matchAll(/^### SKILL(?: MANUAL)?: (.+)$/gm)].map(m => ({ nome: m[1].trim(), inicio: m.index ?? 0 }));
    const declaracao = (mostrados: number): string => {
        const cortadaNoMeio = titulos.filter((t, i) => t.inicio < mostrados && (titulos[i + 1]?.inicio ?? text.length) > mostrados).map(t => t.nome);
        const fora = titulos.filter(t => t.inicio >= mostrados).map(t => t.nome);
        return `\n[corte do sistema: bloco de skills limitado a ${maxTokens} tokens — ${mostrados} de ${text.length} caracteres mostrados.` +
            (cortadaNoMeio.length ? ` Cortada no meio: ${cortadaNoMeio.join(', ')}.` : '') +
            (fora.length ? ` Não couberam: ${fora.join(', ')}.` : '') +
            ' O corte é do sistema, não das skills.]';
    };
    const maxChars = Math.floor(maxTokens * 3.5);
    let mostrados = Math.max(0, maxChars - declaracao(maxChars).length);
    mostrados = Math.max(0, maxChars - declaracao(mostrados).length);
    return text.slice(0, mostrados) + declaracao(mostrados);
}

/**
 * Quantos tokens uma mensagem ocupa no histórico: medida no MESMO recorte que vai ao modelo (`mensagemNoLimite`). Fonte única
 * da conta do histórico (`historicoNoOrcamento`) e da compactação (`SessionManager.compactarParaCaber`, ADR-051): se as duas
 * contassem diferente, a compactação deixaria passar mensagens que o histórico não mostra.
 */
export function tokensNoHistorico(content: string, maxMessageChars: number = DEFAULT_BUDGET.maxMessageChars): number {
    return estimateTokens(mensagemNoLimite(content, maxMessageChars));
}

/**
 * As mensagens recentes da conversa que cabem no orçamento, das MAIS NOVAS para trás, devolvidas em ordem cronológica.
 * Antes o laço ia da mais antiga para a mais nova e parava quando o orçamento acabava — quem ficava de fora eram as
 * mensagens mais recentes, justamente as que dão sentido a "isso", "gera em PowerPoint", "e me envia" (S468).
 */
export function historicoNoOrcamento(
    mensagens: Array<{ role: string; content: string }>,
    config: Pick<ContextBudgetConfig, 'maxHistoryMessages' | 'maxMessageChars' | 'historyMaxTokens'>,
): Array<{ role: string; content: string }> {
    const escolhidas: Array<{ role: string; content: string }> = [];
    let restante = config.historyMaxTokens;
    const consideradas = config.maxHistoryMessages === undefined ? mensagens : mensagens.slice(-config.maxHistoryMessages);
    for (const m of [...consideradas].reverse()) {
        if (restante <= 0) break;
        let content = mensagemNoLimite(m.content, config.maxMessageChars);
        let tokens = estimateTokens(content);
        if (tokens > restante) {
            content = mensagemNoLimite(content, Math.floor(restante * 3.5));
            tokens = estimateTokens(content);
        }
        escolhidas.push({ ...m, content });
        restante -= tokens;
    }
    return escolhidas.reverse();
}

/**
 * ContextBudget — Controla budget de tokens por bloco para evitar overflow de contexto.
 * Distribuição: system (1500), state (500), memory (1000), history (2000), skills (500).
 */
export class ContextBudget {
    private config: ContextBudgetConfig;

    constructor(config?: Partial<ContextBudgetConfig>) {
        this.config = { ...DEFAULT_BUDGET, ...config };
    }

    get maxInputTokens(): number {
        return this.config.maxCtx - this.config.reservedForResponse;
    }

    buildMessages(params: {
        systemPrompt: string;
        /** ADR-059 (D1-a): as preferências salvas, fixas no começo, logo depois do prompt-mestre. */
        preferencesBlock?: string;
        /** ADR-059: a lista de títulos das skills, fixa no começo (o corpo vem por `carregar_ferramenta`). */
        skillsIndexBlock?: string;
        stateBlock?: string;
        memoryBlock?: string;
        skillsBlock?: string;
        checkpointBlock?: string;
        recentMessages: Array<{ role: string; content: string }>;
        currentUserMessage: string;
    }): ContextBlock[] {
        const blocks: ContextBlock[] = [];
        let totalTokens = 0;

        const system = truncateToTokens(params.systemPrompt, this.config.systemMaxTokens);
        blocks.push({ role: 'system', content: system, priority: 10 });
        totalTokens += estimateTokens(system);

        // ADR-059: o que não muda de um turno para outro vem logo depois do prompt-mestre, antes do [ESTADO] (que tem o minuto):
        // assim o começo do contexto é o mesmo entre turnos e o cache de prefixo do provedor vale (ADR-052/053). Sem teto
        // próprio: os dois têm tamanho conhecido e declarado; no estouro do contexto, o corte por prioridade é declarado.
        if (params.preferencesBlock) {
            blocks.push({ role: 'system', content: params.preferencesBlock, priority: 7 });
            totalTokens += estimateTokens(params.preferencesBlock);
        }
        if (params.skillsIndexBlock) {
            blocks.push({ role: 'system', content: params.skillsIndexBlock, priority: 6 });
            totalTokens += estimateTokens(params.skillsIndexBlock);
        }

        if (params.stateBlock) {
            const state = truncateToTokens(params.stateBlock, this.config.stateMaxTokens);
            blocks.push({ role: 'system', content: state, priority: 8 });
            totalTokens += estimateTokens(state);
        }

        if (params.memoryBlock) {
            const memory = truncateToTokens(params.memoryBlock, this.config.memoryMaxTokens);
            blocks.push({ role: 'system', content: memory, priority: 6 });
            totalTokens += estimateTokens(memory);
        }

        let blocoDeSkills: ContextBlock | undefined;
        if (params.skillsBlock) {
            const skills = blocoDeSkillsNoLimite(params.skillsBlock, this.config.skillsMaxTokens);
            blocoDeSkills = { role: 'system', content: skills, priority: 5 };
            blocks.push(blocoDeSkills);
            totalTokens += estimateTokens(skills);
        }

        if (params.checkpointBlock) {
            const checkpoint = truncateToTokens(params.checkpointBlock, this.config.resumoMaxTokens);
            blocks.push({ role: 'system', content: `[RESUMO DA CONVERSA]\n${checkpoint}\n[Use este resumo como contexto.]`, priority: 7 });
            totalTokens += estimateTokens(checkpoint);
        }

        const historico = historicoNoOrcamento(params.recentMessages, this.config);
        // O que ficou de fora do histórico é DECLARADO (Informação Completa para Decidir, proibição 2). Com a compactação pela
        // janela medida (ADR-051) isso só acontece quando o resumo falhou e as mensagens esperam a próxima tentativa.
        const omitidas = params.recentMessages.length - historico.length;
        if (omitidas > 0) {
            const aviso = `[corte do sistema: ${omitidas} mensagem(ns) mais antiga(s) desta conversa não couberam no histórico ` +
                `(${this.config.historyMaxTokens} tokens) e não estão no resumo — o corte é do sistema, não da conversa]`;
            blocks.push({ role: 'system', content: aviso, priority: 3 });
            totalTokens += estimateTokens(aviso);
        }
        for (const msg of historico) {
            blocks.push({ role: msg.role as ContextBlock['role'], content: msg.content, priority: 3 });
            totalTokens += estimateTokens(msg.content);
        }

        blocks.push({ role: 'user', content: params.currentUserMessage, priority: 9 });
        totalTokens += estimateTokens(params.currentUserMessage);

        if (totalTokens > this.maxInputTokens) {
            log.warn(`Context overflow: ${totalTokens} tokens > ${this.maxInputTokens} max. Truncating low-priority blocks.`);
            const ajustados = ContextBudget.caberNoLimite(blocks, this.maxInputTokens, blocoDeSkills);
            const depois = ajustados.reduce((n, b) => n + estimateTokens(b.content), 0);
            log.info(`ContextBudget: ${depois} tokens across ${ajustados.length} blocks after overflow (max: ${this.maxInputTokens}, before: ${totalTokens})`);
            return ajustados;
        }

        log.info(`ContextBudget: ${totalTokens} tokens across ${blocks.length} blocks (max: ${this.maxInputTokens})`);
        return blocks;
    }

    /**
     * ADR-040 — estouro do contexto. Mantém os blocos por prioridade até o limite; o primeiro que não cabe inteiro é cortado
     * (corte declarado) e os seguintes que não cabem saem, com UMA linha declarando quantos saíram. A ordem original volta no
     * fim. Antes: cortava só o primeiro bloco que não cabia e parava (`break`) — os de prioridade menor ficavam inteiros e o
     * contexto seguia acima do limite —, e reordenava por papel (todos os `user` antes de todos os `assistant`), embaralhando
     * a conversa e tirando a mensagem atual do fim.
     */
    static caberNoLimite(blocks: ContextBlock[], limite: number, blocoDeSkills?: ContextBlock): ContextBlock[] {
        const MINIMO_PARA_CORTAR = 50;          // abaixo disto, um pedaço do bloco não informa nada: ele sai inteiro
        const RESERVA_DA_DECLARACAO = 60;       // a linha que declara os blocos que saíram
        const posicao = new Map(blocks.map((b, i) => [b, i]));
        const porPrioridade = blocks.toSorted((a, b) => b.priority - a.priority || posicao.get(a)! - posicao.get(b)!);
        const orcamento = Math.max(0, limite - RESERVA_DA_DECLARACAO);
        const ficam = new Set<ContextBlock>();
        const sairam: ContextBlock[] = [];
        // A mensagem atual (a última montada) nunca sai: sem ela o modelo responde a um turno sem pergunta. No pior caso é cortada.
        const mensagemAtual = blocks[blocks.length - 1];
        let usados = 0;
        for (const block of porPrioridade) {
            const t = estimateTokens(block.content);
            const resta = orcamento - usados;
            if (t <= resta) { ficam.add(block); usados += t; continue; }
            if (resta >= MINIMO_PARA_CORTAR || block === mensagemAtual) {
                const teto = Math.max(resta, MINIMO_PARA_CORTAR);
                // ADR-040: o bloco de skills declara o corte com o nome das skills que saíram.
                const cortar = (max: number) => block === blocoDeSkills ? blocoDeSkillsNoLimite(block.content, max) : truncateToTokens(block.content, max);
                // O corte conta 3,5 caracteres por token e `estimateTokens` conta de 3 a 3,5: num bloco com muito código o
                // corte pode ainda passar do teto — encolhe até caber pela mesma conta que confere o limite.
                let cortado = cortar(teto);
                for (let i = 0; i < 4 && estimateTokens(cortado) > teto; i++) cortado = cortar(Math.floor(teto * teto / estimateTokens(cortado)));
                block.content = cortado;
                ficam.add(block);
                usados += estimateTokens(block.content);
            } else {
                sairam.push(block);
            }
        }
        const resultado = blocks.filter(b => ficam.has(b));
        if (sairam.length) {
            const chars = sairam.reduce((n, b) => n + b.content.length, 0);
            const declaracao: ContextBlock = {
                role: 'system', priority: 0,
                content: `[corte do sistema: ${sairam.length} bloco(s) do contexto (${chars} caracteres: ${[...new Set(sairam.map(b => b.role))].join(', ')}) ficaram de fora pelo limite do contexto; o corte é do sistema, não da conversa]`,
            };
            const ultimoSystem = resultado.map(b => b.role).lastIndexOf('system');
            resultado.splice(ultimoSystem + 1, 0, declaracao);
        }
        return resultado;
    }

    toLLMMessages(blocks: ContextBlock[]): Array<{ role: string; content: string }> {
        return blocks.map(b => ({ role: b.role, content: b.content }));
    }
}

// ── Seção 2: Seleção hierárquica de memória (ex-ContextPlanner) ─────────────

/** Máximo de slots por fase do planner. */
export interface TierBudgets {
    identity:    number;
    preference:  number;
    entity:      number;
    competitive: number;
}

export const DEFAULT_TIER_BUDGETS: TierBudgets = {
    identity:    2,
    preference:  3,
    entity:      3,
    competitive: 4,
};

/**
 * Metadata produced by a single buildContext() call.
 * Consumed by AgentLoop to build a DecisionContext without additional I/O.
 * All fields are derived from data already computed inside buildContext —
 * no extra passes or queries are needed.
 */
export interface ContextBuildMetadata {
    /** True when at least one Tier-1 preference/trait node was selected with quickRel > 0. */
    hasHighRelevancePreference: boolean;
    /** True when an entity-cluster match produced at least one node. */
    hasEntityMatch: boolean;
    /** Number of memory nodes injected into the context. */
    selectedCount: number;
    /** Type of the highest-scoring non-identity node, or null when only identity nodes were selected. */
    topContentNodeType: string | null;
    /** Domain class id returned by classifyDomain(), or null when no domain matched. */
    domainClass: string | null;
    /** Shorthand: any nodes were selected at all. */
    memoryUsed: boolean;
}

export interface PlannerMetrics {
    tier0Selected:       number;
    tier1Selected:       number;
    entityExpansions:    number;
    competitiveSelected: number;
    skippedDueBudget:    number;
    expansionHitRate:    number;
    plannerLatencyMs:    number;
}

export interface PlannerResult {
    selectedNodeIds: string[];
    skippedCount:    number;
    entityExpanded:  string[];
    budget: { reserved: number; entity: number; competitive: number; total: number };
    reasons: Record<string, string>;
    metrics: PlannerMetrics;
}

const STOP_WORDS = new Set([
    'o','a','os','as','de','do','da','dos','das','em','no','na','e','um','uma',
    'para','com','por','que','não','como','mas','se','já','me','te','você','ele',
    'ela','eu','is','an','and','or','of','to','in','at','on','as','it','be',
    'the','this','that','was','are','have','has','what','how','can','do','did',
]);

const PERSONAL_ENTITY_TERMS = new Set([
    'filho','filha','filhos','filhas','esposa','marido','conjuge',
    'pai','mae','pais','familia','familiar','irmao','irma','irmaos','irmas',
    'avo','ava','neto','neta','sobrinho','sobrinha','primo','prima','tio','tia',
    'nome','sobrenome','apelido','identidade','idade','aniversario','nascimento',
    'carteira','portfolio','investimento','posicao','criptomoeda','criptomoedas','acao','acoes','fundos',
    'projeto','empresa','trabalho','emprego','cargo','disciplina','aula','aluno','professor','universidade',
    'son','daughter','sons','daughters','child','children','baby',
    'wife','husband','spouse','partner','father','mother','parents','family',
    'brother','sister','brothers','sisters','grandfather','grandmother','grandpa','grandma',
    'grandson','granddaughter','nephew','niece','cousin','uncle','aunt',
    'name','surname','nickname','identity','age','birthday','birth',
    'wallet','investment','portfolio','position','cryptocurrency','stock','stocks','funds',
    'project','company','job','work','role','class','student','teacher','university',
    'hijo','hija','hijos','hijas','nino','nina','bebe',
    'esposa','esposo','mujer','conyuge','pareja',
    'padre','madre','padres','familia','familiar',
    'hermano','hermana','hermanos','hermanas',
    'abuelo','abuela','nieto','nieta','sobrino','sobrina',
    'primo','prima','tio','tia',
    'nombre','apellido','apodo','identidad','edad','cumpleanos','nacimiento',
    'cartera','inversion','portafolio','posicion','criptomoneda','accion','acciones','fondos',
    'proyecto','empresa','trabajo','empleo','cargo','clase','alumno','profesor','universidad',
]);

function stripAccents(text: string): string {
    return text.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// Termos CURTOS (≤6 chars, ex: "pai", "tia", "avo") colidem como substring acidental dentro de
// palavras não relacionadas — achado real: "pai" casa dentro de "campainha" (campainha), "tia"
// casa dentro de QUALQUER verbo terminado em "-tia" no pretérito imperfeito (sentia, mentia,
// repetia, competia...), mesma classe de bug já corrigida em DomainRegistry.ts nesta sessão.
// allowPluralS:false (estrito) é seguro aqui — diferente de DomainRegistry, esta lista já
// enumera as formas plurais EXPLICITAMENTE como entradas separadas ('filho'/'filhos',
// 'irmao'/'irmaos', 'hijo'/'hijos'...), não depende de substring pra pegar o plural.
function matchesPersonalTerm(text: string, term: string): boolean {
    return term.length <= 6
        ? keywordBoundaryMatches(text, term, { allowPluralS: false })
        : text.includes(term);
}

function tokenize(text: string): string[] {
    return text.toLowerCase().split(/\W+/).filter(w => w.length >= 3 && !STOP_WORDS.has(w));
}

export function extractEntities(query: string, overrideEntities?: string[]): string[] {
    if (overrideEntities && overrideEntities.length > 0) {
        return [...new Set(overrideEntities.map(e => e.toLowerCase()))];
    }
    const results = new Set<string>();
    const queryNorm = stripAccents(query.toLowerCase());

    const tickers = query.match(/\b[A-Z]{2,}\b/g) ?? [];
    for (const t of tickers) results.add(t.toLowerCase());

    const words = query.split(/\s+/);
    for (let i = 0; i < words.length; i++) {
        const w = words[i].replace(/[^A-Za-zÀ-ú]/g, '');
        if (w.length >= 3 && /^[A-ZÀ-Ú]/.test(w) && !/^[A-Z]{2,}$/.test(w) && !STOP_WORDS.has(w.toLowerCase())) results.add(w.toLowerCase());
    }

    for (const term of PERSONAL_ENTITY_TERMS) {
        if (matchesPersonalTerm(queryNorm, term)) results.add(term);
    }

    const possessiveMatches = query.matchAll(
        /\b(?:meu|minha|meus|minhas|nosso|nossa|nossos|nossas|my|our|mi|mis|nuestro|nuestra|nuestros|nuestras)\s+(\w+)/gi
    );
    for (const m of possessiveMatches) {
        const entity = stripAccents(m[1].toLowerCase());
        if (entity.length >= 3) results.add(entity);
    }

    return [...results];
}

export function isPersonalMemoryQuery(query: string): boolean {
    const qn = stripAccents(query.toLowerCase());
    for (const term of PERSONAL_ENTITY_TERMS) {
        if (matchesPersonalTerm(qn, term)) return true;
    }
    if (/\b(?:meu|minha|meus|minhas|my|mi|mis)\s+\w+/i.test(query)) return true;
    return false;
}

/**
 * Detecta perguntas de acompanhamento de tarefa — "Já arrumou?", "Terminou?", "Conseguiu fazer?"
 * Essas mensagens precisam de tier=normal (com episódico) para acessar o histórico recente
 * da conversa, mesmo que o roteador as classifique como `conversation`.
 *
 * Padrão: verbo no passado de conclusão/verificação + (optionalmente "já")
 * ou: presença de artefato de trabalho + verbo de status.
 */
const TASK_COMPLETION_VERBS_PT =
    /\b(arrumou|fez|terminou|completou|resolveu|corrigiu|conseguiu|criou|gerou|enviou|salvou|modificou|atualizou|concluiu|finalizou|executou|rodou|processou)\b/i;

const TASK_COMPLETION_VERBS_EN =
    /\b(fixed|finished|completed|resolved|created|generated|sent|saved|updated|done|ran|processed)\b/i;

const WORK_ARTIFACT_TERMS =
    /\b(slide|slides|capa|html|arquivo|documento|apresenta[cç][aã]o|aula|planilha|relatorio|relat[oó]rio|script|codigo|c[oó]digo|pdf|pptx|csv)\b/i;

export function isTaskStatusQuery(query: string): boolean {
    const hasCompletionVerb = TASK_COMPLETION_VERBS_PT.test(query) || TASK_COMPLETION_VERBS_EN.test(query);
    if (!hasCompletionVerb) return false;

    // "Já <verb>?" — explicit completion check
    if (/\bja\b/i.test(stripAccents(query))) return true;

    // "<verb> <artifact>?" — checking status of a specific work artifact
    if (WORK_ARTIFACT_TERMS.test(query)) return true;

    // Short question with completion verb and "?" — high probability of task follow-up
    if (query.includes('?') && query.split(/\s+/).length <= 8) return true;

    return false;
}

function quickRelevance(queryTerms: string[], entry: MemoryIndexEntry): number {
    if (queryTerms.length === 0) return 0;
    const haystack = `${entry.entity} ${entry.summary} ${entry.keywords.join(' ')}`.toLowerCase();
    let hits = 0;
    for (const term of queryTerms) { if (haystack.includes(term)) hits++; }
    return hits / queryTerms.length;
}

function entryMatchesEntity(entity: string, entry: MemoryIndexEntry): boolean {
    const haystack = `${entry.entity} ${entry.keywords.join(' ')} ${entry.summary}`.toLowerCase();
    return haystack.includes(entity);
}

function matchesAnyEntity(entities: string[], entry: MemoryIndexEntry): boolean {
    return entities.some(en => entryMatchesEntity(en, entry));
}

function sortByImportance(entries: MemoryIndexEntry[]): MemoryIndexEntry[] {
    return entries.toSorted((a, b) => b.importance - a.importance);
}

/**
 * ContextPlanner — Seleção hierárquica em 4 fases:
 *   1. Identity (Tier 0)  2. Preference (Tier 1)  3. Entity cluster  4. Competitive fill
 * Determinístico, sem chamadas LLM.
 */
export class ContextPlanner {
    private readonly budgets: TierBudgets;
    /** Obs #6: razões de seleção do último plan() — exposto para log de retrieval_origin em buildContext. */
    lastReasons: Record<string, string> = {};

    constructor(budgets: Partial<TierBudgets> = {}) {
        this.budgets = { ...DEFAULT_TIER_BUDGETS, ...budgets };
    }

    plan(query: string, summaries: MemoryIndexEntry[], totalBudget: number, overrideEntities?: string[]): PlannerResult {
        const t0 = Date.now();
        const selected = new Map<string, string>();
        const entitySource = overrideEntities ? 'llm-override' : 'deterministic';
        const entities = extractEntities(query, overrideEntities);
        const queryTerms = tokenize(query);

        log.info(`[QUERY] raw="${query.slice(0, 200).replace(/\n/g, ' ')}${query.length > 200 ? '...' : ''}" terms=${queryTerms.length}`);
        log.info('[ENTITY] extracted=[' + (entities.join(',') || 'none') + '] source=' + entitySource);

        // Fase 1: Core Identity (Tier 0)
        const identityCap = Math.min(this.budgets.identity, totalBudget);
        for (const e of sortByImportance(summaries.filter(e => e.tier === MemoryTier.CORE_IDENTITY))) {
            if (selected.size >= identityCap) break;
            selected.set(e.nodeId, `tier0:identity imp=${e.importance.toFixed(2)}`);
        }
        const tier0Count = selected.size;

        // Fase 2: Permanent (Tier 1)
        // A1 — Gate corrigido para preferências comportamentais:
        //   - Preferências (type='preference' ou 'trait'): exigem rel > 0 para entrar.
        //     Remove o backdoor `importance >= 0.8` que injetava River/futebol em
        //     todos os contextos independente de relevância.
        //   - Nós não-preferência (identity, context): mantém gate original para
        //     não afetar fatos fundamentais do usuário.
        //
        // Telemetria PHASE2: conta nós por critério de seleção
        let phase2ByRelevance = 0;   // rel > 0 — relevância léxica real
        let phase2ByImportance = 0;  // rel=0, importance>=0.8 (restrito a nós não-preferência)
        const permCap = Math.min(this.budgets.identity + this.budgets.preference, totalBudget);
        for (const e of sortByImportance(summaries.filter(e => e.tier === MemoryTier.PERMANENT && !selected.has(e.nodeId)))) {
            if (selected.size >= permCap) break;
            const rel = quickRelevance(queryTerms, e);

            // Preferências comportamentais só entram se tiverem relevância léxica real (A1)
            const isBehavioralPref = e.type === 'preference' || e.type === 'trait';
            const passesGate = rel > 0 || (!isBehavioralPref && e.importance >= 0.8);

            if (passesGate) {
                const criterion = rel > 0 ? 'relevance' : 'importance';
                selected.set(e.nodeId, `tier1:pref rel=${rel.toFixed(2)} imp=${e.importance.toFixed(2)} via=${criterion}`);
                if (rel > 0) phase2ByRelevance++; else phase2ByImportance++;
            } else {
                const reason = isBehavioralPref
                    ? `behavioral-pref requires rel>0 (A1) imp=${e.importance.toFixed(3)}`
                    : `rel=0 AND importance<0.8`;
                log.info(`[SKIPPED] tier1 nodeId=${e.nodeId} name="${e.entity.slice(0,40)}" quickRel=${rel.toFixed(3)} importance=${e.importance.toFixed(3)} reason="${reason}"`);
            }
        }
        const tier1Count = selected.size - tier0Count;
        const reservedCount = selected.size;

        // Fase 3: Entity Cluster Expansion (cross-tier)
        const entityExpanded: string[] = [];
        let entityCount = 0;
        if (entities.length > 0 && selected.size < totalBudget) {
            const entityCap = Math.min(reservedCount + this.budgets.entity, totalBudget);
            const clusterCandidates = summaries
                .filter(e => {
                    if (selected.has(e.nodeId) || !matchesAnyEntity(entities, e)) return false;
                    // Nós KNOWLEDGE_POOL (tier 3+) com baixa importância tendem a ser fatos
                    // periféricos sobre terceiros (ex: "Pessoa X é professora da Universidade Y") que
                    // contaminam o contexto quando o nome aparece na query por outro motivo
                    // (ex: "O slide ficou com o nome errado — corrija para meu nome").
                    // Só inclui tier3+ se importance >= 0.6 (fatos relevantes do próprio usuário).
                    if (e.tier >= MemoryTier.EPISODIC && e.importance < 0.6) return false;
                    return true;
                })
                .sort((a, b) => (b.importance - a.importance) || (a.tier - b.tier));
            for (const e of clusterCandidates) {
                if (selected.size >= entityCap) break;
                const matchedEntity = entities.find(en => entryMatchesEntity(en, e)) ?? '';
                selected.set(e.nodeId, `tier${e.tier}:entity=${matchedEntity} imp=${e.importance.toFixed(2)}`);
                entityExpanded.push(matchedEntity);
                entityCount++;
            }
        }
        const expansionHitRate = entities.length > 0 ? Math.min(1, entityCount / entities.length) : 0;

        // Fase 4: Competitive fill (Tiers 2-4)
        const compCap = Math.min(selected.size + this.budgets.competitive, totalBudget);
        const competitive = summaries
            .filter(e => !selected.has(e.nodeId) && e.tier >= MemoryTier.ACTIVE_ENTITIES)
            .map(e => {
                const qRel       = quickRelevance(queryTerms, e);
                const finalScore = qRel * 0.6 + e.importance * 0.3 + e.permanence * 0.1;
                return { entry: e, qRel, finalScore };
            })
            .sort((a, b) => b.finalScore - a.finalScore);

        let compCount = 0;
        for (const { entry: e, qRel, finalScore } of competitive) {
            // Fix #3: nós não-identidade só entram no contexto se tiverem relevância léxica real.
            // Evita injetar perfil/projetos/cronogramas em consultas sem relação semântica.
            const willSelect = selected.size < compCap && qRel > 0;
            if (willSelect) {
                selected.set(e.nodeId, `tier${e.tier}:comp score=${finalScore.toFixed(3)}`);
                compCount++;
            }
            // [COMP] — log TODOS os candidatos (selecionados e descartados)
            log.info(
                `[COMP] nodeId=${e.nodeId} tier=${e.tier} name="${e.entity.slice(0, 40)}" ` +
                `quickRel=${qRel.toFixed(3)} importance=${e.importance.toFixed(3)} permanence=${e.permanence.toFixed(3)} ` +
                `finalScore=${finalScore.toFixed(3)} selected=${willSelect}`
            );
        }

        const totalSelected = selected.size;
        const skipped = summaries.length - totalSelected;

        // ── Métricas de contaminação ──────────────────────────────────────────
        const selectedIds = new Set(selected.keys());
        const selectedEntries = summaries.filter(e => selectedIds.has(e.nodeId));
        const compSelectedEntries = competitive.filter(c => selectedIds.has(c.entry.nodeId));

        // contaminationRatio: exclui tier0 (identity nodes são injetados por design, independente de relevância)
        const nonIdentityEntries = selectedEntries.filter(e => !selected.get(e.nodeId)?.startsWith('tier0:identity'));
        const contaminated = nonIdentityEntries.filter(e => quickRelevance(queryTerms, e) < 0.05).length;
        const contaminationRatio = nonIdentityEntries.length > 0 ? contaminated / nonIdentityEntries.length : 0;

        // bestSkipped vs worstSelected (competitive fill only)
        const compSkipped   = competitive.filter(c => !selectedIds.has(c.entry.nodeId));
        const bestSkipped   = compSkipped.length   > 0 ? compSkipped[0].finalScore   : 0;
        const worstSelected = compSelectedEntries.length > 0 ? compSelectedEntries[compSelectedEntries.length - 1].finalScore : 0;
        const rankingInverted = bestSkipped > worstSelected;

        log.info(
            `[CONTEXT-QUALITY] selected=${totalSelected} identity=${tier0Count} nonIdentity=${nonIdentityEntries.length} ` +
            `contaminated=${contaminated} contaminationRatio=${contaminationRatio.toFixed(2)} ` +
            `bestSkipped=${bestSkipped.toFixed(3)} worstSelected=${worstSelected.toFixed(3)} ` +
            `rankingInverted=${rankingInverted}`
        );

        // Rebalanceamento: quando rankingInverted=true, nós com alta relevância ficaram fora
        // enquanto nós com qRel=0 foram incluídos por importance gate.
        // Fix: trocar os piores contaminadores (qRel≈0, não-identity) pelos melhores skipped.
        if (rankingInverted && compSkipped.length > 0) {
            // Candidatos à remoção: não-identity, não selecionados por competição, qRel < 0.05
            const evictCandidates = nonIdentityEntries
                .map(e => ({ entry: e, qRel: quickRelevance(queryTerms, e) }))
                .filter(c => c.qRel < 0.05 && !selected.get(c.entry.nodeId)?.startsWith('tier0:identity'))
                .sort((a, b) => a.entry.importance - b.entry.importance); // menor importância primeiro

            let swapped = 0;
            for (const worst of evictCandidates) {
                if (swapped >= compSkipped.length) break;
                const best = compSkipped[swapped];
                if (best.finalScore <= 0) break; // só substitui por nós com relevância real
                selected.delete(worst.entry.nodeId);
                selected.set(best.entry.nodeId, `tier${best.entry.tier}:comp-rebalanced score=${best.finalScore.toFixed(3)}`);
                log.info(
                    `[REBALANCE] evicted nodeId=${worst.entry.nodeId} name="${worst.entry.entity.slice(0, 30)}" ` +
                    `qRel=${worst.qRel.toFixed(3)} importance=${worst.entry.importance.toFixed(3)} ` +
                    `added nodeId=${best.entry.nodeId} name="${best.entry.entity.slice(0, 30)}" ` +
                    `score=${best.finalScore.toFixed(3)}`
                );
                swapped++;
            }
            if (swapped > 0) {
                log.info(`[REBALANCE] rankingInverted=true fixed: swapped=${swapped} contaminators replaced with relevant nodes`);
            }
        }

        // [COMP-BREAKDOWN] contribuição de cada fator para todos os nós selecionados
        for (const e of selectedEntries) {
            const qRel = quickRelevance(queryTerms, e);
            const rawScore = qRel * 0.6 + e.importance * 0.3 + e.permanence * 0.1;
            const reason = selected.get(e.nodeId) ?? 'unknown';
            let relPct = 0, impPct = 0, permPct = 0;
            if (rawScore > 0) {
                relPct  = Math.round((qRel * 0.6 / rawScore) * 100);
                impPct  = Math.round((e.importance * 0.3 / rawScore) * 100);
                permPct = Math.round((e.permanence * 0.1 / rawScore) * 100);
            }
            log.info(
                `[COMP-BREAKDOWN] nodeId=${e.nodeId} name="${e.entity.slice(0, 30)}" reason="${reason}" ` +
                `quickRel=${qRel.toFixed(3)} score=${rawScore.toFixed(3)} ` +
                `relevance_contrib=${relPct}% importance_contrib=${impPct}% permanence_contrib=${permPct}%`
            );
        }

        // Telemetria PHASE2 — responde: quantos nós entram por cada critério?
        // selected_by_identity   → tier0, sempre injetado
        // selected_by_relevance  → tier1 via quickRel > 0 (relevância léxica real)
        // selected_by_importance → tier1 via importance >= 0.8 (backdoor permanente)
        // Monitorar selected_by_importance ao longo do tempo revela se A1 é necessária.
        log.info(
            `[PHASE2] selected_by_identity=${tier0Count} ` +
            `selected_by_relevance=${phase2ByRelevance} ` +
            `selected_by_importance=${phase2ByImportance} ` +
            `by_entity=${entityCount} by_competitive=${compCount}`
        );

        log.info(`[PLANNER] done: selected=${totalSelected} skipped=${skipped} tier0=${tier0Count} tier1=${tier1Count} entity=${entityCount} comp=${compCount}`);

        // Obs #6: persiste razões para que buildContext possa logar retrieval_origin por nó
        this.lastReasons = Object.fromEntries(selected);

        return {
            selectedNodeIds: [...selected.keys()],
            skippedCount:    skipped,
            entityExpanded:  [...new Set(entityExpanded)],
            budget: { reserved: reservedCount, entity: entityCount, competitive: compCount, total: totalSelected },
            reasons: Object.fromEntries(selected),
            metrics: {
                tier0Selected:       tier0Count,
                tier1Selected:       tier1Count,
                entityExpansions:    entityCount,
                competitiveSelected: compCount,
                skippedDueBudget:    skipped,
                expansionHitRate,
                plannerLatencyMs:    Date.now() - t0,
            },
        };
    }
}

// ── Seção 3: Relevância social e tier de contexto ────────────────────────────

export type ContextTier = 'minimal' | 'normal' | 'full';

export type EntityFallbackExtractor = (query: string) => Promise<{ entities: string[]; confidence: number }>;

const GREETING_PATTERNS: RegExp[] = [
    /^(oi|olá|ola|eai|eae|fala|opa|hey|hello|hi|bom dia|boa tarde|boa noite|salve|coé|coe)[\s!.?]*$/i,
    /^(tchau|bye|até|ate|flw|falou)[\s!.?]*$/i,
    /^(valeu|obrigad[oa]?|vlw)[\s!.?]*$/i,
    /^(kk+|haha+|rsrs?|👍|🤣|😂)[\s!.?]*$/i,
];

const MIN_QUERY_LENGTH = 4;

function isSocialOrGreeting(query: string): boolean {
    const trimmed = query.trim().toLowerCase();
    if (trimmed.length < MIN_QUERY_LENGTH) return true;
    return GREETING_PATTERNS.some(p => p.test(trimmed));
}

// ── Seção 4: ContextBuilder — montagem do contexto final ────────────────────

interface RankedNode {
    id: string;
    name: string;
    type: string;
    summary: string;
    score: number;
    relations: string[];
    epistemicStatus?: string | null;
    identityScope?: string | null;
}

export class ContextBuilder {
    private memory: MemoryManager;
    private memoryFacade: MemoryFacade;
    private domainSummaryService: DomainSummaryService;
    private episodicMemoryService: EpisodicMemoryService;
    private reflectionEngine: CognitiveReflectionEngine;
    private retriever: MultiLayerRetriever | null = null;
    private cognitiveIndex: CognitiveMemoryIndex | null = null;
    private contextPlanner: ContextPlanner | null = null;
    private entityFallbackExtractor?: EntityFallbackExtractor;
    private domainClassifierLLM?: DomainClassifierLLM;

    /** Cached metadata from the last buildContext() call; read by callers via getLastBuildMetadata(). */
    private _lastBuildMetadata: ContextBuildMetadata | null = null;

    /** Returns the metadata produced by the most recent buildContext() call, or null before first call. */
    getLastBuildMetadata(): ContextBuildMetadata | null { return this._lastBuildMetadata; }

    /** Teto do bloco de memória do agente (modo completo). Público: a classificação do pedido usa o mesmo teto para as preferências. */
    static readonly MAX_MEMORY_CHARS_COMPLETO = 3200;
    private readonly MAX_MEMORY_CHARS  = ContextBuilder.MAX_MEMORY_CHARS_COMPLETO;
    private readonly BUDGET_REFLECTION = 500;
    private readonly BUDGET_EPISODIC   = 400;
    private readonly BUDGET_DOMAIN     = 250;
    private readonly MIN_NODES_CHARS   = 600;
    private readonly DEFAULT_MAX_EXPANDED_NODES = 8;
    private readonly MAX_SUMMARY       = 200;
    private readonly MAX_RELATIONS     = 3;

    private readonly W_SIMILARITY   = 0.6;
    private readonly W_CONNECTIVITY = 0.25;
    private readonly W_RECENCY      = 0.15;

    constructor(memory: MemoryManager) {
        this.memory = memory;
        this.memoryFacade = memory.getFacade();
        this.domainSummaryService = memory.getDomainSummaryService();
        this.episodicMemoryService = memory.getEpisodicMemoryService();
        this.reflectionEngine = memory.getCognitiveReflectionEngine();
    }

    setEntityFallbackExtractor(fn: EntityFallbackExtractor): void {
        this.entityFallbackExtractor = fn;
    }

    /**
     * Injeta um classificador de domínio baseado em LLM (ver DomainRegistry.createDomainClassifierLLM),
     * substituindo o keyword-scoring de classifyDomain() por julgamento semântico real nos 2 pontos
     * de uso deste arquivo (buildContext, domainAwareRankAndSelect — ambos já async). Opcional: se
     * nunca for chamado, o comportamento é IDÊNTICO ao anterior (classifyDomain via regex).
     */
    setDomainClassifierLLM(fn: DomainClassifierLLM): void {
        this.domainClassifierLLM = fn;
    }

    /** Usa o classificador LLM se injetado; senão cai no regex de classifyDomain() (comportamento original). */
    private async classifyDomainForQuery(query: string) {
        return this.domainClassifierLLM ? await this.domainClassifierLLM(query) : classifyDomain(query);
    }

    async buildContext(query: string, conversationId?: string, tier: ContextTier = 'full'): Promise<string> {
        if (isSocialOrGreeting(query)) {
            if (conversationId) this.episodicMemoryService.recordInteraction(conversationId);
            return '';
        }

        let effectiveTier = tier;
        if (tier === 'minimal' && isPersonalMemoryQuery(query)) {
            effectiveTier = 'normal';
            log.info('[SALIENCE] personal-memory=true → upgraded tier minimal→normal');
        } else if (tier === 'minimal' && isTaskStatusQuery(query)) {
            effectiveTier = 'normal';
            log.info('[SALIENCE] task-status=true → upgraded tier minimal→normal (episodic required)');
        }

        const maxNodes    = effectiveTier === 'minimal' ? 3 : effectiveTier === 'normal' ? 5 : this.DEFAULT_MAX_EXPANDED_NODES;
        const maxMemChars = effectiveTier === 'minimal' ? 800 : effectiveTier === 'normal' ? 1600 : this.MAX_MEMORY_CHARS;
        const useReflection = effectiveTier === 'full';
        const useEpisodic   = effectiveTier !== 'minimal';

        log.info(`[CONTEXT-TIER] tier=${effectiveTier} maxNodes=${maxNodes} maxChars=${maxMemChars} reflection=${useReflection} episodic=${useEpisodic}`);

        try {
            if (conversationId) this.episodicMemoryService.recordInteraction(conversationId);

            const domainClass = await this.classifyDomainForQuery(query);

            const reflectionBlock = useReflection
                ? truncateToChars(this.reflectionEngine.buildReflectionBlock(), this.BUDGET_REFLECTION)
                : '';

            const episodicBlock = (useEpisodic && conversationId)
                ? truncateToChars(this.episodicMemoryService.buildEpisodicPromptBlock(conversationId, 3), this.BUDGET_EPISODIC)
                : '';

            let domainBlock = '';
            if (domainClass && domainClass.confidence >= 0.3) {
                domainBlock = truncateToChars(
                    this.domainSummaryService.buildPromptBlock(domainClass.domainId),
                    this.BUDGET_DOMAIN
                );
            }

            // Campanha 069 (09/10/2026): TODAS as preferências salvas, num bloco próprio — quem decide se uma se aplica
            // ao pedido é o LLM. Antes, preferência só entrava com palavra em comum com a pergunta (regra A1 do
            // planejador) e só era destacada pelo mesmo critério: "Vai chover amanhã?" não via "Clima padrão: <cidade>"
            // e o modelo inventou a cidade. Corte só se não couber, declarado.
            const prefsBlock = ContextBuilder.blocoDePreferencias(
                this.memory.getPreferences().map(p => ({ nome: p.name, texto: p.content })), maxMemChars);
            const headerChars = [prefsBlock, reflectionBlock, episodicBlock, domainBlock]
                .filter(Boolean)
                .reduce((sum, b) => sum + b.length + 5, 0);
            const nodesBudget = Math.max(this.MIN_NODES_CHARS, maxMemChars - headerChars);

            const ranked = await this.rankAndSelectHierarchically(query, nodesBudget, maxNodes);

            if (conversationId && ranked.length > 0) {
                this.episodicMemoryService.recordNodeAccesses(conversationId, ranked.map(n => n.id));
            }

            if (ranked.length > 0) {
                const TIER_LABEL: Record<string, string> = {
                    identity: 'tier0:identity', preference: 'tier1:pref',
                    trait: 'tier1:trait', project: 'tier2:proj',
                    infrastructure: 'tier2:infra', context: 'tier2:ctx',
                    fact: 'tier3:fact', skill: 'tier4:skill',
                    rule: 'tier4:rule', strategy: 'tier4:strat',
                    knowledge: 'tier4:know', domain: 'tier4:domain',
                };
                // Obs #6: razões de seleção da última execução do ContextPlanner
                const planReasons = this.getContextPlanner().lastReasons;

                const lines = ranked.map((n, i) => {
                    const tier = TIER_LABEL[n.type] ?? `tier?:${n.type}`;
                    const snippet = n.summary.replace(/\n/g, ' ').slice(0, 90);
                    const reason = planReasons[n.id] ?? '';
                    const origin = reason.startsWith('tier0:identity') ? 'DIRECT'
                        : reason.includes(':entity=')                  ? 'ENTITY'
                        : reason.includes(':pref')                     ? 'KEYWORD'
                        : reason.includes(':comp')                     ? 'COMPETITIVE'
                        : reason.includes(':graph')                    ? 'GRAPH'
                        : 'UNKNOWN';
                    return `  ${i + 1}. [${tier}] ${n.name} | score=${n.score.toFixed(2)} | retrieval_origin=${origin} | ${snippet}`;
                }).join('\n');
                log.info(`[MEMORY-NODES] ${ranked.length} nó(s) injetado(s):\n${lines}`);

                // [USER-EXPANDED] — audita conteúdo do nó USER tier0 e registra decisão de expansão
                const userNode = ranked.find(n => n.type === 'identity' && /^(user|USER|perfil)/i.test(n.name));
                if (userNode) {
                    const fullContent = (userNode.summary || '').replace(/\n/g, ' ');
                    // Termos que, se presentes no USER node, podem contaminar contextos não
                    // relacionados — feature só de diagnóstico/auditoria (a decisão real de
                    // truncar já é genérica, via relevância léxica com a query, poucas linhas
                    // abaixo). Configurável por instalação via env var em vez de hardcoded no
                    // código-fonte: projeto é open source, cada instalação tem seus próprios
                    // termos pessoais sensíveis para auditar — não faz sentido publicar os de
                    // uma instalação específica no repositório público.
                    const LEAK_TERMS = (process.env.CONTAMINATION_WATCH_TERMS || '')
                        .toLowerCase().split(',').map(t => t.trim()).filter(Boolean);
                    const found = LEAK_TERMS.filter(t => fullContent.toLowerCase().includes(t));
                    const queryTokensArr = tokenize(query);
                    const hasRelevance = queryTokensArr.some(t => fullContent.toLowerCase().includes(t));
                    const willTruncate = !hasRelevance && found.length > 0;
                    log.info(
                        `[USER-EXPANDED] chars=${fullContent.length} tokens≈${Math.ceil(fullContent.length / 3.5)} ` +
                        `leakTerms=[${found.join(',')}] relevance=${hasRelevance} truncated=${willTruncate} ` +
                        `preview="${fullContent.slice(0, 200)}"`
                    );
                }
            } else {
                log.info('[MEMORY-NODES] nenhum nó selecionado — contexto vazio');
            }

            if (ranked.length === 0) {
                const fallback = this.memory.getContext(200);
                const header = [prefsBlock, reflectionBlock, episodicBlock, domainBlock].filter(Boolean).join('\n---\n');
                return header ? `${header}\n${fallback}` : fallback;
            }

            // Fix #4: termos da query usados para decidir expansão do nó USER
            const queryTokens = new Set(tokenize(query));
            const queryTokensArr = [...queryTokens];

            const contextEntries: string[] = [];

            for (const n of ranked) {
                const epistemicPrefix =
                    n.epistemicStatus === 'belief'     ? '[crença] ' :
                    n.epistemicStatus === 'assumption' ? '[suposição] ' :
                    '';
                let summary = n.summary;
                // Fix #4: expande conteúdo pessoal do nó USER apenas quando há relevância léxica.
                // Sem relevância, injeta apenas o primeiro segmento genérico — evita vazar
                // dados como instituição, projetos ou localização em consultas não relacionadas.
                if (n.type === 'identity' && /^(user|USER|perfil)/i.test(n.name) && queryTokens.size > 0) {
                    const hasRelevance = queryTokensArr.some(t => summary.toLowerCase().includes(t));
                    if (!hasRelevance) {
                        const firstSegment = summary.split(/[.!?\n]/)[0].trim();
                        if (firstSegment.length >= 20) summary = firstSegment;
                    }
                }
                let entry = `${n.name}(${n.type}): ${epistemicPrefix}${summary}`;
                if (n.relations.length > 0) entry += ` → ${n.relations.join(', ')}`;

                // Preferências já estão inteiras no bloco de preferências (prefsBlock) — não se repetem aqui.
                if (n.type === 'preference' || n.type === 'trait') continue;
                contextEntries.push(entry);
            }

            const detailsStr = contextEntries.length > 0 ? 'Contexto: ' + contextEntries.join('. ') : '';
            const blocks = [prefsBlock, reflectionBlock, episodicBlock, domainBlock, detailsStr].filter(Boolean);
            const result = blocks.join('\n---\n');

            log.info(`[BUDGET] memory block: ${estimateTokens(result)} tokens | blocks=${blocks.length} nodes=${ranked.length} chars=${result.length}/${this.MAX_MEMORY_CHARS} maxExpandedNodes=${maxNodes}`);

            // Capture lightweight metadata for upstream consumers (AgentLoop.DecisionContext).
            // Derived entirely from already-computed data — no extra I/O.
            const planReasons2 = this.getContextPlanner().lastReasons;
            const hasHighRelevancePreference = ranked.some(n =>
                (n.type === 'preference' || n.type === 'trait') &&
                (planReasons2[n.id]?.includes('tier1:pref') ?? false)
            );
            const hasEntityMatch = ranked.some(n =>
                planReasons2[n.id]?.includes(':entity=') ?? false
            );
            const nonIdentityNodes = ranked.filter(n => n.type !== 'identity');
            const topContentNodeType = nonIdentityNodes[0]?.type ?? null;
            this._lastBuildMetadata = {
                hasHighRelevancePreference,
                hasEntityMatch,
                selectedCount: ranked.length,
                topContentNodeType,
                domainClass: domainClass?.domainId ?? null,
                memoryUsed: ranked.length > 0,
            };

            return result;
        } catch {
            this._lastBuildMetadata = { hasHighRelevancePreference: false, hasEntityMatch: false, selectedCount: 0, topContentNodeType: null, domainClass: null, memoryUsed: false };
            return this.memory.getContext(200);
        }
    }

    /**
     * Campanha 069 (09/10/2026) — o bloco com as preferências salvas do usuário, todas, para o LLM decidir qual se
     * aplica ao pedido. Usado pelo bloco de memória do agente e pela classificação do pedido (GoalOrchestrator):
     * uma só forma de apresentar. Se não couber em `orcamentoChars`, a divisão é a de shared/orcamentoDeTexto e o
     * corte fica declarado em cada item cortado.
     */
    /** Cabeçalho do bloco de preferências — fonte única: o GoalExtractor o reconhece pelo mesmo texto. */
    static readonly CABECALHO_PREFERENCIAS = '[PREFERÊNCIAS SALVAS DO USUÁRIO — aplique cada uma somente quando o pedido tratar do assunto dela; quando tratar, ela prevalece sobre o conhecimento geral]';

    static blocoDePreferencias(prefs: Array<{ nome: string; texto: string }>, orcamentoChars: number, destino = 'no contexto'): string {
        const itens = prefs.map(p => ({ nome: (p.nome || '').trim(), texto: (p.texto || '').replace(/\s*\n\s*/g, ' ').trim() }))
            .filter(p => p.texto.length > 0);
        if (itens.length === 0) return '';
        const cabecalho = ContextBuilder.CABECALHO_PREFERENCIAS;
        const sobra = orcamentoChars - cabecalho.length - itens.reduce((t, p) => t + p.nome.length + 8, 0);
        const limite = limiteComum(itens.map(p => p.texto.length), sobra);
        const linhas = itens.map(p => {
            const cortado = p.texto.length > limite;
            const texto = cortado ? `${p.texto.slice(0, limite)} [cortado: ${limite} de ${p.texto.length} caracteres]` : p.texto;
            return `• ${p.nome ? `${p.nome}: ` : ''}${texto}`;
        });
        log.info(`[PREFERENCIAS] ${itens.length} preferência(s) ${destino}${Number.isFinite(limite) ? ` — cortadas para caber (limite ${limite} chars)` : ''}`);
        return `${cabecalho}\n${linhas.join('\n')}`;
    }

    private getContextPlanner(): ContextPlanner {
        if (!this.contextPlanner) this.contextPlanner = new ContextPlanner();
        return this.contextPlanner;
    }

    private getCognitiveIndex(): CognitiveMemoryIndex {
        if (!this.cognitiveIndex) this.cognitiveIndex = new CognitiveMemoryIndex(this.memory.getDatabase());
        return this.cognitiveIndex;
    }

    private async rankAndSelectHierarchically(query: string, charBudget: number, maxNodes: number): Promise<RankedNode[]> {
        try {
            const candidates = await this.semanticSearch(query);
            if (candidates.length === 0) return this.rankAndSelect(query, charBudget);

            const nodeIds = candidates.map(c => c.id);
            const mlrSummaries = this.getCognitiveIndex().getSummaries(nodeIds);
            const permanentSummaries = this.getCognitiveIndex().getPermanentSummaries();
            const summaryMap = new Map<string, MemoryIndexEntry>();
            for (const s of permanentSummaries) summaryMap.set(s.nodeId, s);
            for (const s of mlrSummaries) summaryMap.set(s.nodeId, s);
            const summaries = Array.from(summaryMap.values());
            log.debug(`[INDEX] summaries retrieved=${summaries.length} (mlr=${mlrSummaries.length} permanent=${permanentSummaries.length}) from candidates=${candidates.length}`);

            if (summaries.length === 0) {
                log.warn(`[INDEX] CognitiveMemoryIndex returned 0 summaries for ${candidates.length} MLR candidates — falling back to direct MLR pool.`);
            }

            const planResult = this.getContextPlanner().plan(query, summaries, maxNodes);
            const m = planResult.metrics;
            log.info(
                `[COGNITIVE-METRICS] summariesRetrieved=${summaries.length} summariesSelected=${planResult.budget.total} ` +
                `tier0=${m.tier0Selected} tier1=${m.tier1Selected} ` +
                `entity=${m.entityExpansions} competitive=${m.competitiveSelected} ` +
                `skipped=${m.skippedDueBudget} expansionHitRate=${m.expansionHitRate.toFixed(2)} ` +
                `plannerLatency=${m.plannerLatencyMs}ms`
            );

            let selectedSet = new Set(planResult.selectedNodeIds);
            let filtered = candidates.filter(c => selectedSet.has(c.id));

            // Nós selecionados pelo planner a partir de permanentSummaries podem não estar
            // em candidates (busca semântica não os retornou). Buscamos do banco para garantir
            // que a seleção do planner seja sempre respeitada.
            const filteredIds = new Set(filtered.map(c => c.id));
            const missingSelected = planResult.selectedNodeIds.filter(id => !filteredIds.has(id));
            if (missingSelected.length > 0) {
                try {
                    const ph = missingSelected.map(() => '?').join(',');
                    const rows = this.memory.getDatabase()
                        .prepare(`SELECT * FROM memory_nodes WHERE id IN (${ph}) AND (lifecycle_state IS NULL OR lifecycle_state = 'ACTIVE')`)
                        .all(...missingSelected) as MemoryNode[];
                    for (const row of rows) {
                        const importance = (row as MemoryNode & { importance?: number }).importance ?? 0.5;
                        filtered.push({ ...row, score: importance });
                    }
                    if (rows.length > 0) {
                        log.info(`[INDEX] +${rows.length} planner-selected node(s) not in semantic candidates — fetched from DB`);
                    }
                } catch (dbErr) {
                    log.warn('[INDEX] Failed to fetch missing planner-selected nodes: ' + String(dbErr));
                }
            }

            if (filtered.length === 0 && isPersonalMemoryQuery(query) && this.entityFallbackExtractor) {
                try {
                    log.info('[ENTITY-LLM] fallback activated');
                    const llmResult = await this.entityFallbackExtractor(query);
                    if (llmResult.entities.length > 0) {
                        log.info(`[ENTITY-LLM] entities=[${llmResult.entities.join(',')}] confidence=${llmResult.confidence.toFixed(2)}`);
                        const fallbackPlan = this.getContextPlanner().plan(query, summaries, maxNodes, llmResult.entities);
                        const fallbackSet = new Set(fallbackPlan.selectedNodeIds);
                        const fallbackFiltered = candidates.filter(c => fallbackSet.has(c.id));
                        if (fallbackFiltered.length > 0) {
                            filtered = fallbackFiltered;
                            selectedSet = fallbackSet;
                        }
                    }
                } catch (llmErr) {
                    log.warn('[ENTITY-LLM] fallback failed — using deterministic result: ' + String(llmErr));
                }
            }

            const pool = filtered.length > 0 ? filtered : candidates;
            return this.rankNodes(pool, charBudget);
        } catch (err) {
            log.warn('hierarchical_fallback', `Falling back to domain pipeline: ${err}`);
            return this.domainAwareRankAndSelect(query, charBudget);
        }
    }

    private async domainAwareRankAndSelect(query: string, charBudget: number): Promise<RankedNode[]> {
        const domainClass = await this.classifyDomainForQuery(query);
        if (domainClass && domainClass.confidence >= 0.5) {
            const subgraphNodes = this.memory.getRelatedNodes(domainClass.domainId, 'contains');
            if (subgraphNodes.length >= 2) {
                const subgraphIds = new Set(subgraphNodes.map(n => n.id));
                const allSemantic = await this.semanticSearch(query);
                const domainFiltered = allSemantic.filter(n => subgraphIds.has(n.id));
                if (domainFiltered.length >= 2) return this.rankNodes(domainFiltered, charBudget);
            }
        }
        return this.rankAndSelect(query, charBudget);
    }

    private rankNodes(nodes: Array<MemoryNode & { score: number; attentionScore?: number }>, charBudget: number): RankedNode[] {
        const scored: RankedNode[] = nodes.map((node) => {
            const similarity   = node.score || node.attentionScore || 0.5;
            const connectivity = this.getConnectivity(node.id);
            const recency      = this.getRecency(node.id);

            let score = (similarity * this.W_SIMILARITY) +
                        (connectivity * this.W_CONNECTIVITY) +
                        (recency * this.W_RECENCY);

            if (node.type === 'preference') score *= 1.5;
            if (node.type === 'identity')   score *= 1.3;

            const es    = (node as MemoryNode & { epistemic_status?: string }).epistemic_status;
            const scope = (node as MemoryNode & { identity_scope?: string }).identity_scope;
            if (es === 'fact')       score *= 1.1;
            if (es === 'assumption') score *= 0.8;
            if (scope === 'USER_MEMORY')   score *= 1.2;
            if (scope === 'TASK_MEMORY')   score *= 1.1;
            if (scope === 'SYSTEM_MEMORY') score *= 0.9;

            return {
                id: node.id,
                name: node.name || node.id,
                type: node.type || 'fact',
                summary: this.compactContent(node.content),
                score,
                relations: this.getTopRelations(node.id),
                epistemicStatus: es ?? null,
                identityScope: scope ?? null,
            };
        });

        scored.sort((a, b) => b.score - a.score);

        const result: RankedNode[] = [];
        let usedChars = 'Contexto: '.length;
        for (const n of scored) {
            if (result.length >= this.DEFAULT_MAX_EXPANDED_NODES) break;
            const epistemicPrefix = n.epistemicStatus === 'belief' ? '[crença] '
                : n.epistemicStatus === 'assumption' ? '[suposição] ' : '';
            const entryLen = n.name.length + n.type.length + epistemicPrefix.length + n.summary.length
                + (n.relations.length > 0 ? n.relations.join(', ').length + 4 : 0) + 4;
            if (result.length >= 2 && usedChars + entryLen > charBudget) break;
            result.push(n);
            usedChars += entryLen;
        }
        return result;
    }

    private async rankAndSelect(query: string, charBudget: number): Promise<RankedNode[]> {
        const semanticResults = await this.semanticSearch(query);
        return this.rankNodes(semanticResults, charBudget);
    }

    private getRetriever(): MultiLayerRetriever {
        if (!this.retriever) this.retriever = new MultiLayerRetriever(
            this.memory.getDatabase(),
            this.memory.getTemporalLayer(),
            this.memory.getProceduralMemory()
        );
        return this.retriever;
    }

    private async semanticSearch(query: string): Promise<Array<MemoryNode & { score: number; attentionScore?: number }>> {
        const rawSemantic: Array<MemoryNode & { score: number; attentionScore?: number }> = [];
        try {
            const results = await this.memory.semanticSearchWithAttention(query, 12);
            rawSemantic.push(...(results || []));
        } catch {
            try {
                const results = await this.memory.semanticSearch(query, 12);
                rawSemantic.push(...(results || []));
            } catch { /* ignore */ }
        }

        const semanticCandidates = rawSemantic.map(n => ({
            nodeId: n.id,
            score: n.score || (n as MemoryNode & { attentionScore?: number }).attentionScore || 0.5,
        }));

        const fused = this.getRetriever().retrieve(query, semanticCandidates);

        const nodeById = new Map<string, MemoryNode & { score: number; attentionScore?: number }>(
            rawSemantic.map(n => [n.id, n])
        );

        const missingIds = fused.map(c => c.nodeId).filter(id => !nodeById.has(id));
        if (missingIds.length > 0) {
            const ph = missingIds.map(() => '?').join(',');
            const rows = this.memory.getDatabase().prepare(`
                SELECT * FROM memory_nodes
                WHERE id IN (${ph})
                  AND (lifecycle_state IS NULL OR lifecycle_state = 'ACTIVE')
            `).all(...missingIds) as MemoryNode[];
            for (const row of rows) nodeById.set(row.id, { ...row, score: 0 });
        }

        return fused
            .map(c => {
                const node = nodeById.get(c.nodeId);
                if (!node) return null;
                return { ...node, score: c.fusedScore };
            })
            .filter((n): n is MemoryNode & { score: number } => n !== null);
    }

    private compactContent(content: string | undefined): string {
        if (!content) return '';
        if (content.length <= this.MAX_SUMMARY) return content;
        const cut = content.slice(0, this.MAX_SUMMARY);
        const lastPeriod = cut.lastIndexOf('.');
        if (lastPeriod > this.MAX_SUMMARY * 0.5) return cut.slice(0, lastPeriod + 1);
        return cut + '...';
    }

    private getConnectivity(nodeId: string): number {
        try {
            const degree = this.memoryFacade.getNodeConnectivity(nodeId);
            return Math.min(degree / 10, 1.0);
        } catch { return 0.3; }
    }

    private getRecency(nodeId: string): number {
        try { return this.memoryFacade.getNodeRecency(nodeId); }
        catch { return 0.3; }
    }

    private getTopRelations(nodeId: string): string[] {
        try { return this.memoryFacade.getTopRelations(nodeId, this.MAX_RELATIONS); }
        catch { return []; }
    }
}
