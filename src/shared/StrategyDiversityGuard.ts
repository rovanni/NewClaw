/**
 * StrategyDiversityGuard — Evita que replans repitam estratégias já tentadas.
 *
 * Problema: quando o GoalPlanner.replan() falha repetidamente, o LLM frequentemente
 * gera planos com a mesma sequência de tools, desperdiçando o replanBudget sem
 * progresso real.
 *
 * Solução:
 * - Fingerprinta cada plano pela sua sequência canônica de tools
 *   (ex: "web_search→agentloop→send_document")
 * - Detecta quando um novo plano é estruturalmente equivalente a planos anteriores
 * - Injeta uma seção "RESTRIÇÕES DE DIVERSIDADE" no prompt de replan com:
 *   (a) fingerprints já usados, (b) tools esgotadas — só fatos deste goal
 *
 * ADR-047 (D5-b, 01/12/2026): saiu a tabela fixa de sugestões por ferramenta (`TOOL_ALTERNATIVES`: exec_command →
 * "script Python inline", web_search → "web_navigate"…). Era receita no código, não fato sobre o goal — e no caso real
 * (goal_1796088720826_i2c58) mandou "script Python inline" por causa de um exec_command que nunca rodou. Qual caminho
 * tomar depois de uma falha é do planejador.
 */

import { createLogger } from './AppLogger';
import { Goal, PlanStep } from './domainTypes';
import { computeToolInputKey } from './computeToolInputKey';

const log = createLogger('StrategyDiversityGuard');

export interface DiversityConstraints {
    /** Fingerprints de planos já tentados */
    forbiddenFingerprints: string[];
    /** Tools que falharam em ≥2 tentativas para este goal */
    exhaustedTools: string[];
    /** Bloco formatado para injeção no prompt de replan */
    promptBlock: string;
}

/**
 * ADR-047: tentativa que o despacho recusou (argumentos fora do esquema) não testou a ferramenta nem a estratégia — nada
 * rodou. Não conta como falha nem como sequência "já tentada".
 */
function rodou(a: { argumentosRecusados?: true }): boolean {
    return a.argumentosRecusados !== true;
}

/** Ferramentas que têm tentativa neste goal e TODAS foram recusadas no despacho — nunca rodaram. */
function soRecusadas(goal: Goal): Set<string> {
    const porFerramenta = new Map<string, boolean>();
    for (const a of goal.attempts) {
        porFerramenta.set(a.toolName, (porFerramenta.get(a.toolName) ?? false) || rodou(a));
    }
    return new Set([...porFerramenta].filter(([, algumaRodou]) => !algumaRodou).map(([tool]) => tool));
}

/**
 * O que levou a este replano foi uma recusa de argumento: a última tentativa da geração atual não rodou. Aí a sequência
 * do plano vigente não falhou — um passo dela nem chegou a rodar —, mesmo que passos anteriores tenham rodado bem
 * (plano [write ✓, schedule recusado]: corrigir o schedule repete a sequência e é o caminho certo). Attempt sem
 * `planGeneration` (legado) conta como da geração atual, como `domainTypes.ts` pede ("sempre elegível").
 */
function replanoPorRecusa(goal: Goal): boolean {
    const geracao = goal.planGeneration ?? 0;
    const ultima = goal.attempts.findLast(a => a.planGeneration === undefined || a.planGeneration === geracao);
    return ultima !== undefined && !rodou(ultima);
}

export class StrategyDiversityGuard {
    /**
     * Gera fingerprint canônico de um plano pela sequência de tools.
     * Ex: ["web_search", "agentloop", "send_document"] → "web_search→agentloop→send_document"
     */
    static fingerprint(steps: PlanStep[]): string {
        return steps.map(s => s.toolName ?? 'agentloop').join('→');
    }

    /**
     * Extrai todas as fingerprints de planos já tentados pelo goal.
     *
     * ARCH-011: `goal.toolsTried` (fonte estruturada, dedupe por `GoalStore.addToolTried`,
     * ordem de primeira utilização preservada) agora é a fonte PRIMÁRIA — evita recomputar
     * por regex o que já está gravado de forma limpa. Não é um substituto 1:1 do regex
     * anterior, porque as duas fontes representam coisas diferentes: `toolsTried` é a lista
     * (deduplicada, sem repetição) de tools REAIS já despachadas no goal inteiro; o regex
     * sobre `strategiesTried` tentava reconstruir sequências por-tentativa a partir de texto
     * livre, incluindo `'agentloop'` — que `toolsTried` NUNCA contém, porque
     * `GoalExecutionLoop.ts` só grava ali quando `step.toolName` existe (steps despachados
     * via AgentLoop, sem toolName, não passam por `addToolTried`). Por isso o fallback
     * abaixo continua existindo — não para reconstruir tool names (agora vem de `toolsTried`,
     * sem risco de a lista hardcoded de nomes ficar desatualizada em relação ao
     * `ToolRegistry` real, achado registrado em `docs/issues/005`), só para detectar a
     * ÚNICA informação que `toolsTried` estruturalmente não pode carregar: que um step sem
     * toolName (`agentloop`) fez parte da estratégia.
     */
    static extractUsedFingerprints(goal: Goal): string[] {
        const fingerprints = new Set<string>();

        // ADR-047: replano disparado por recusa de argumento — a sequência vigente não foi testada até o fim; repeti-la com
        // os argumentos corrigidos é o caminho certo, não uma repetição.
        if (goal.currentPlan.length > 0 && !replanoPorRecusa(goal)) {
            fingerprints.add(StrategyDiversityGuard.fingerprint(goal.currentPlan));
        }

        // Fonte primária estruturada — nenhuma regex, nenhum parsing de texto livre.
        // ADR-047: sem as ferramentas que só foram recusadas (despachadas, nunca executadas).
        const naoRodaram = soRecusadas(goal);
        const toolsTried = goal.toolsTried.filter(t => !naoRodaram.has(t));
        if (toolsTried.length >= 2) {
            fingerprints.add(toolsTried.join('→'));
        }

        // Fallback: só para capturar a participação de 'agentloop' (steps sem toolName),
        // a única lacuna real de toolsTried — não para reconstruir nomes de tool.
        for (const strategy of goal.strategiesTried) {
            if (/\bagentloop\b/i.test(strategy) && toolsTried.length > 0) {
                fingerprints.add([...toolsTried, 'agentloop'].join('→'));
            }
        }

        return Array.from(fingerprints);
    }

    /**
     * Identifica tools que falharam em ≥2 tentativas para este goal
     * (inclui subToolFailures de steps agentloop, exceto recusas ADR-047).
     */
    static extractExhaustedTools(goal: Goal): string[] {
        const failCounts = new Map<string, number>();
        for (const attempt of goal.attempts) {
            // ADR-047: recusa de argumento não é falha da ferramenta.
            if (!rodou(attempt)) continue;
            if (attempt.result === 'failure' && attempt.toolName && attempt.toolName !== 'agentloop') {
                failCounts.set(attempt.toolName, (failCounts.get(attempt.toolName) ?? 0) + 1);
            }
            if (attempt.subToolFailures && attempt.subToolFailures.length > 0) {
                const seenInAttempt = new Set<string>();
                for (const sub of attempt.subToolFailures) {
                    if (!sub.tool || sub.tool === 'agentloop' || seenInAttempt.has(sub.tool)) continue;
                    seenInAttempt.add(sub.tool);
                    failCounts.set(sub.tool, (failCounts.get(sub.tool) ?? 0) + 1);
                }
            }
        }
        return Array.from(failCounts.entries())
            .filter(([, count]) => count >= 2)
            .map(([tool]) => tool);
    }

    /**
     * Resume chamadas concretas (`inputKey`) com falhas consecutivas >= threshold sem sucesso intermediário.
     * Regras de segurança (ADR-047 e NUNCA_ADIVINHAR):
     * - Controla sequência por `inputKey` (`tool + args` canônicos), para que o sucesso de um argumento
     *   (ex: `/endpoint-b`) não apague o histórico de falhas de outro (`/endpoint-a`).
     * - Ignora tentativas com `argumentosRecusados` (nada executou) e entradas `incomplete` (sem resultado).
     * - Quando `attempt.subToolHistory` existir, usa a ordem cronológica exata por `seq`;
     *   em registros legados sem `subToolHistory`, mantém o fallback conservador por ferramenta.
     */
    static summarizeRepeatedToolFailures(
        goal: Goal,
        threshold = 2,
    ): Array<{ tool: string; inputKey?: string; consecutiveFailures: number; lastError?: string }> {
        const streaks = new Map<string, { tool: string; consecutiveFailures: number; lastError?: string }>();
        const inc = (key: string, tool: string, err?: string) => {
            if (!tool || tool === 'agentloop' || !key) return;
            const prev = streaks.get(key) ?? { tool, consecutiveFailures: 0 };
            streaks.set(key, {
                tool,
                consecutiveFailures: prev.consecutiveFailures + 1,
                lastError: err ?? prev.lastError,
            });
        };

        for (const attempt of goal.attempts) {
            if (!rodou(attempt)) continue;

            if (attempt.toolName && attempt.toolName !== 'agentloop') {
                const key = computeToolInputKey(attempt.toolName, attempt.args ?? {});
                if (attempt.result === 'success') {
                    streaks.delete(key);
                } else if (attempt.result === 'failure') {
                    inc(key, attempt.toolName, attempt.error);
                }
                continue;
            }

            if (attempt.subToolHistory !== undefined) {
                const ordered = [...attempt.subToolHistory].sort((a, b) => a.seq - b.seq);
                for (const sub of ordered) {
                    if (!sub.tool || sub.tool === 'agentloop' || sub.argumentosRecusados === true) continue;
                    if (sub.status === 'incomplete') continue;
                    if (sub.status === 'ok') {
                        streaks.delete(sub.inputKey);
                    } else if (sub.status === 'error') {
                        inc(sub.inputKey, sub.tool, sub.error);
                    }
                }
                continue;
            }

            // Fallback legado (registros anteriores a subToolHistory): analisa subToolCalls x subToolFailures.
            if (attempt.subToolFailures !== undefined) {
                const callCounts = new Map<string, number>();
                for (const called of attempt.subToolCalls ?? []) {
                    if (!called || called === 'agentloop') continue;
                    callCounts.set(called, (callCounts.get(called) ?? 0) + 1);
                }

                const failCounts = new Map<string, { count: number; lastError?: string }>();
                for (const sub of attempt.subToolFailures) {
                    if (!sub.tool || sub.tool === 'agentloop') continue;
                    const prev = failCounts.get(sub.tool) ?? { count: 0 };
                    failCounts.set(sub.tool, {
                        count: prev.count + 1,
                        lastError: sub.error ?? prev.lastError,
                    });
                }

                for (const [tool] of callCounts) {
                    if (!failCounts.has(tool)) {
                        for (const [k, v] of streaks) {
                            if (v.tool === tool) streaks.delete(k);
                        }
                    }
                }

                for (const [tool, failInfo] of failCounts) {
                    const calls = callCounts.get(tool) ?? 0;
                    if (calls === 0 || failInfo.count >= calls) {
                        inc(`legacy:${tool}`, tool, failInfo.lastError);
                    }
                }
            }
        }

        return Array.from(streaks.entries())
            .filter(([, info]) => info.consecutiveFailures >= threshold)
            .map(([inputKey, info]) => ({
                tool: info.tool,
                ...(inputKey.startsWith('legacy:') ? {} : { inputKey }),
                consecutiveFailures: info.consecutiveFailures,
                lastError: info.lastError,
            }))
            .sort((a, b) => b.consecutiveFailures - a.consecutiveFailures);
    }

    /**
     * Retorna o conjunto de assinaturas concretas (`inputKey`) que atingiram >= threshold
     * falhas consecutivas sem sucesso intermediário neste goal.
     */
    static extractExhaustedCallKeys(goal: Goal, threshold = 2): Set<string> {
        const keys = new Set<string>();
        for (const item of StrategyDiversityGuard.summarizeRepeatedToolFailures(goal, threshold)) {
            if (item.inputKey) keys.add(item.inputKey);
        }
        return keys;
    }

    /**
     * Similaridade estrutural (Jaccard sobre palavras) entre dois textos de estratégia.
     * Não usa listas de vocabulário — só overlap de tokens, então funciona para qualquer
     * par de estratégias sem precisar antecipar palavras-chave.
     */
    private static wordOverlap(a: string, b: string): number {
        const words = (s: string) => new Set(s.toLowerCase().match(/\w+/g) ?? []);
        const setA = words(a);
        const setB = words(b);
        if (setA.size === 0 || setB.size === 0) return 0;
        let intersection = 0;
        for (const w of setA) if (setB.has(w)) intersection++;
        return intersection / new Set([...setA, ...setB]).size;
    }

    /**
     * Verifica se um novo plano proposto é diverso dos planos anteriores.
     * Retorna true se o plano é diverso (deve ser usado), false se é repetição.
     *
     * `newStrategy` é o texto da estratégia (GoalPlanner.replan().strategy) associado ao
     * plano — quando presente, uma sequência de tools repetida (mesmo fingerprint) ainda é
     * considerada diversa se o CONTEÚDO da estratégia mudou substancialmente. Necessário
     * porque tarefas com pipeline fixo (gerar conteúdo → converter → enviar) têm um número
     * pequeno de sequências de tools válidas — fingerprint puro por nome de tool derruba
     * pivots estratégicos legítimos (ex: markdown/Marp → script Python com python-pptx)
     * mesmo quando a abordagem real mudou. Reproduzido ao vivo (auditoria 09/07): GoalPlanner
     * replanejou corretamente de Marp para python-pptx (REPLAN_DIFF strategy_changed=true)
     * especificamente para evitar o timeout anterior, e este guard descartou o plano por
     * structurally_identical=true, forçando um step genérico em vez do pivot que já resolvia
     * o problema.
     */
    static isDiverse(newPlan: PlanStep[], goal: Goal, newStrategy?: string): boolean {
        const newFp = StrategyDiversityGuard.fingerprint(newPlan);
        const usedFps = StrategyDiversityGuard.extractUsedFingerprints(goal);

        if (usedFps.includes(newFp)) {
            const prevStrategy = goal.cycleFocus ?? '';
            if (newStrategy && prevStrategy) {
                const overlap = StrategyDiversityGuard.wordOverlap(newStrategy, prevStrategy);
                if (overlap < 0.5) {
                    const exhaustedKeys = StrategyDiversityGuard.extractExhaustedCallKeys(goal, 2);
                    const repeatsExhaustedCall = newPlan.some(s =>
                        s.toolName && s.toolName !== 'agentloop' &&
                        exhaustedKeys.has(computeToolInputKey(s.toolName, s.toolArgs ?? {}))
                    );
                    if (repeatsExhaustedCall) {
                        log.warn(
                            `[StrategyDiversityGuard] repeated exhausted call blocked despite strategy rewrite: goal=${goal.id}` +
                            ` fingerprint="${newFp}" overlap=${overlap.toFixed(2)}`
                        );
                        return false;
                    }
                    log.info(
                        `[StrategyDiversityGuard] fingerprint repeated but strategy changed: goal=${goal.id}` +
                        ` fingerprint="${newFp}" overlap=${overlap.toFixed(2)} — allowing pivot`
                    );
                    return true;
                }
            }
            log.warn(
                `[StrategyDiversityGuard] duplicate fingerprint: goal=${goal.id}` +
                ` fingerprint="${newFp}"`
            );
            return false;
        }
        return true;
    }

    /**
     * Gera o bloco de constraints de diversidade para injeção no prompt de replan.
     */
    static buildConstraints(goal: Goal): DiversityConstraints {
        const forbiddenFingerprints = StrategyDiversityGuard.extractUsedFingerprints(goal);
        const exhaustedTools = StrategyDiversityGuard.extractExhaustedTools(goal);
        // ADR-047 (D2-a): sem sequência testada nem ferramenta esgotada — o goal só teve recusas de argumento —, não há
        // restrição de diversidade a dar. Mandar "mude de estratégia" ali empurrava o plano para longe da ferramenta certa.
        if (forbiddenFingerprints.length === 0 && exhaustedTools.length === 0 && goal.attempts.some(a => !rodou(a))) {
            return { forbiddenFingerprints, exhaustedTools, promptBlock: '' };
        }

        const lines: string[] = [];
        lines.push('⚠️  RESTRIÇÕES DE DIVERSIDADE — leia antes de planejar:');

        if (forbiddenFingerprints.length > 0) {
            lines.push('');
            lines.push('SEQUÊNCIAS DE TOOLS JÁ TENTADAS (NÃO repita):');
            for (const fp of forbiddenFingerprints) {
                lines.push(`  ✗ ${fp}`);
            }
        }

        if (exhaustedTools.length > 0) {
            const repeatedByTool = new Map(
                StrategyDiversityGuard.summarizeRepeatedToolFailures(goal, 2).map(r => [r.tool, r]),
            );
            lines.push('');
            lines.push('TOOLS QUE FALHARAM AO RODAR ≥2x NESTE GOAL:');
            const formatted = exhaustedTools.map(tool => {
                const rep = repeatedByTool.get(tool);
                if (!rep) return tool;
                const errPart = rep.lastError ? ` — último erro: ${rep.lastError.slice(0, 100)}` : '';
                return `${tool} (${rep.consecutiveFailures}x seguidas${errPart})`;
            });
            lines.push(`  ${formatted.join('; ')}`);
        }

        lines.push('');
        // Regra real, não conselho: GoalExecutionLoop descarta o plano repetido (`isDiverse`).
        lines.push('REGRA: o novo plano DEVE ter uma sequência de tools DIFERENTE de todas listadas acima.');

        return {
            forbiddenFingerprints,
            exhaustedTools,
            promptBlock: lines.join('\n'),
        };
    }
}
