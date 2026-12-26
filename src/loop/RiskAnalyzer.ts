/**
 * RiskAnalyzer — Quadrante 2 do Modelo Espiral.
 *
 * Responsabilidade: analisar o plano gerado (Q1) antes de executá-lo (Q3),
 * identificando riscos proativamente em vez de só descobri-los na falha.
 *
 * Verificações realizadas:
 *   1. Tools inexistentes no ToolRegistry (rápido, sem LLM)
 *   2. Padrões de falha conhecidos para tools do plano (ReflectionMemory)
 *   3. Revisão LLM do plano completo: steps faltantes, dependências, ordem
 *
 * Output: RiskReport com lista de riscos e plano possivelmente ajustado
 * (ex: adiciona step de verificação entre "criar arquivo" e "enviar arquivo").
 */

import { createLogger } from '../shared/AppLogger';
import { semSigilosos } from '../shared/argumentosDaChamada';
import { ToolRegistry } from '../core/ToolRegistry';
import { ReflectionMemory, RESTRICAO_PIP_PEP668, RESTRICAO_VENV_INDISPONIVEL } from '../memory/ReflectionMemory';
import { ProviderFactory, LLMMessage } from '../core/ProviderFactory';
import { CapabilityRegistry } from '../core/CapabilityRegistry';
import { permissionRegistry } from '../core/PermissionRegistry';
import { Goal, PlanStep } from './GoalTypes';
import { detectMissingRequiredArgs, buildAttemptFactsBlock } from './GoalPlanner';
import { makeContentStubClassifier, ContentStubClassifier } from '../shared/contentStubClassifier';
import { sanitizePlanSteps } from './planning/sanitizePlanSteps';
import { resolveToolAlias } from './planning/toolAliasResolver';
import { resolveArtifactPathFromEvidence } from './planning/artifactContract';
import { KNOWN_DEPS } from './GoalEvaluator';
import { matchSkillByTrigger } from '../skills/SkillDiscovery';
import { resolvePath } from '../utils/crossPlatform';
import { createHash } from 'crypto';
import { gravarAvaliacao, novaAvaliacaoId, versaoDoPrompt, INSTRUCAO_FALTOU, INSTRUCAO_DIFICULDADE, lerFaltou, lerDificuldade } from '../shared/evaluatorFlightRecorder';
import type { CallTelemetry } from '../core/providerTypes';
import { obterMotor } from '../validation/motorPadrao';
import type { DecisaoDeRisco } from '../validation/tipos/demaisTipos';
import { campoDoResumoParaOUsuario } from './relatoDeProgresso';

const log = createLogger('RiskAnalyzer');

/** "O que já foi feito" para o juiz do plano: o goal inteiro (até 30 passos), cada saída resumida em início e fim — o rótulo declara. */
const LIMITES_DO_JA_FEITO = { maxPassos: 30, maxPorPasso: 300, maxTotal: 8000 };

// Modelo dedicado à revisão de riscos: gera JSON rápido e não entra em extended thinking.
// kimi-k2.6 e outros thinking models são inadequados — raciocinam 150s+ sem produzir output.
// Configurável via RISK_MODEL — usar nome compatível com DEFAULT_PROVIDER
// Sem padrão embutido (issue 019): quando o operador não configura, quem decide o modelo é o
// provedor ativo — via getProviderWithModel() sem modelo. Um nome de modelo de NUVEM como padrão
// aqui era enviado ao provedor em uso, e numa instalação só-local ele não existe.
const RISK_REVIEW_MODEL_DEFAULT = process.env.RISK_MODEL || '';

// Binários universais presentes em qualquer shell POSIX sem necessidade de instalação —
// válido apenas para Linux/macOS. No Windows a MAIORIA destes não existe no cmd.exe (shell
// padrão do exec_command), ver checagem POSIX_ONLY_NO_WIN_EQUIVALENT logo abaixo, que cobre
// esse gap especificamente para osData.platform==='windows'. Checar via CapabilityRegistry
// causaria falso positivo em Linux/macOS — esses comandos não estão no TOOLS_TO_PROBE do
// EnvironmentProbe mas funcionam em qualquer ambiente Linux/macOS.
const SHELL_UNIVERSALS = new Set([
    'ls', 'cd', 'echo', 'cat', 'grep', 'find', 'pwd', 'mkdir', 'rm', 'cp', 'mv',
    'chmod', 'chown', 'which', 'test', 'head', 'tail', 'sort', 'uniq', 'wc',
    'touch', 'sed', 'awk', 'tr', 'cut', 'date', 'env', 'printf', 'tee', 'xargs',
    'sh', 'bash', 'python3', 'python', 'node', 'true', 'false', 'read',
]);

// S5: ferramentas fundamentais do agente — suas falhas são context-específicas
// (conteúdo inválido, rede fora, arquivo ausente), não estruturais/recorrentes.
// Buscar historical failure hints para elas no ReflectionMemory produz falsos positivos
// no Q2 ("web_search: Falha 100% (9/9)") quando as falhas vieram de contextos completamente
// diferentes. A CONTENT-STUB-GATE e outros gates já cobrem as falhas reais dessas tools.
const FUNDAMENTAL_AGENT_TOOLS = new Set([
    'write', 'read', 'edit', 'web_search', 'send_document', 'send_message',
    'memory_search', 'memory_write', 'list_workspace', 'analyze_workspace_groups',
]);

// Executáveis comumente usados em exec_command que podem não estar instalados.
// Escopo do aviso de risco "1b" abaixo — mesmo conjunto de 16 chaves que antes vivia
// duplicado em KNOWN_SYSTEM_DEPS (Record<string,string> próprio, nome do pacote copiado à
// mão). Sprint 005/5.1 (docs/Auditorias/2026-07-26/AUDITORIA_CATALOGOS_FERRAMENTAS_2026-07-26.md) eliminou essa
// cópia: aqui só o CONJUNTO de chaves é decidido (escopo do aviso, não duplicação de dado);
// o nome do pacote em si é sempre lido de KNOWN_DEPS[x].name (GoalEvaluator.ts), única fonte
// de verdade. Escopo mantido idêntico ao anterior — não expandido nesta sprint.
// Exportado para o teste de consistência de catálogos (S153_CatalogConsistency) verificar que
// toda chave aqui tem entrada correspondente em KNOWN_DEPS (senão `pkg` resolveria undefined e
// o aviso de risco silenciosamente deixaria de disparar para essa ferramenta).
export const KNOWN_SYSTEM_DEP_KEYS = new Set([
    'pandoc', 'ffmpeg', 'convert', 'magick', 'libreoffice', 'soffice',
    'pdftotext', 'pdfimages', 'jq', 'zip', 'unzip', 'gs', 'ghostscript',
    'exiftool', 'marp', 'npx',
]);

export interface RiskReport {
    risks: string[];
    adjustedPlan: PlanStep[];
    planAdjusted: boolean;
    /** true quando o plano é inviável — GoalExecutionLoop deve abortar em vez de executar */
    blocked: boolean;
    /** Motivo do bloqueio (injetado no próximo replan como contexto) */
    blockReason?: string;
    /**
     * true quando >50% dos tool-steps não têm argumentos obrigatórios.
     * Diferente de `blocked`: não aborta o goal — força o GoalPlanner a replanejar
     * com feedback estruturado sobre os argumentos faltantes.
     */
    planRejected?: boolean;
    /** Feedback enviado ao GoalPlanner para guiar o próximo replan */
    rejectionReason?: string;
    /**
     * Skills detectadas que cobrem as ferramentas problemáticas do plano.
     * Cada entrada: { skillName, skillContext } para injetar no próximo replan.
     */
    skillHints?: Array<{ skillName: string; skillContext: string }>;
}

/**
 * JSON.stringify com chaves ordenadas — usado para comparar dois objetos por VALOR, não por
 * ordem de inserção de chaves. `plan[i].toolArgs` (do GoalPlanner original) e o `toolArgs`
 * reconstruído a partir da resposta JSON independente do LLM de risco podem ter os mesmos
 * valores em ordem diferente; JSON.stringify puro os trataria como diferentes, forçando
 * planAdjusted=true (e a substituição do plano inteiro) sem mudança real.
 */
function stableStringify(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

// ── Modo da revisão por LLM: `RISK_REVIEW_LLM` = desligado (padrão) | sombra | aplicar ────────
//
// Decisão da operadora (19/11/2026), depois da medição da sombra: de 22/10 a 16/11, 51 revisões, 0 rejeições e
// 12 reescritas não aplicadas; na VPS as 8 reescritas concluíram mesmo sem a reescrita. Antes da sombra, com a revisão
// aplicada, os planos reescritos concluíram 42 de 115 e os mantidos 13 de 13. Por isso o padrão passou a ser
// DESLIGADO: nenhuma chamada de LLM, só as checagens determinísticas acima. O bloqueio de comando perigoso
// (`isDestructive`, modo SAFE) não depende deste modo. `sombra` e `aplicar` continuam disponíveis para medir de novo.
// Valor desconhecido: registra o fato no log e fica no padrão. `RISK_REVIEW_SHADOW` (a variável antiga) não é mais lida.
export type ModoDaRevisaoDeRisco = 'desligado' | 'sombra' | 'aplicar';
let modoDesconhecidoAvisado = '';
export function modoDaRevisaoDeRisco(): ModoDaRevisaoDeRisco {
    const v = (process.env.RISK_REVIEW_LLM ?? '').trim().toLowerCase();
    if (v === '' && process.env.RISK_REVIEW_SHADOW !== undefined && modoDesconhecidoAvisado !== '__antiga__') {
        modoDesconhecidoAvisado = '__antiga__';
        log.warn(`[RiskAnalyzer] RISK_REVIEW_SHADOW="${process.env.RISK_REVIEW_SHADOW}" não é mais lida (19/11/2026) — a revisão por LLM está desligada; para a sombra use RISK_REVIEW_LLM=sombra`);
    }
    if (v === '' || v === 'desligado') return 'desligado';
    if (v === 'sombra' || v === 'aplicar') return v;
    if (modoDesconhecidoAvisado !== v) {
        modoDesconhecidoAvisado = v;
        log.warn(`[RiskAnalyzer] RISK_REVIEW_LLM="${process.env.RISK_REVIEW_LLM}" não é desligado, sombra nem aplicar — usando o padrão (desligado)`);
    }
    return 'desligado';
}

// ── Modo sombra da revisão por LLM (campanha S-D, issue 048) ─────────────────────────────────
//
// Opt-in EXPLÍCITO (`RISK_REVIEW_LLM=sombra`, lido a cada chamada, mesmo padrão de
// `COGNITIVE_KERNEL_APPLY_DECISION` em CognitiveKernelGate.ts: observar sem aplicar). Em sombra, o revisor roda em segundo plano sobre
// CÓPIAS do plano e do goal, e o que ele propõe NÃO chega ao plano real, aos `risks` nem ao
// `planRejected`: só vira UMA linha `[RISK-SHADOW]`. O desfecho do plano real não ganha mecanismo
// novo — correlaciona-se pelos logs que já existem (`[GoalStep] goal= step= outcome=`,
// `[GOAL-RESULT]`), usando `goalId` e `startedAt` desta linha.
//
// O que decide se a revisão "foi boa" fica DE FORA de propósito: aqui só se coletam fatos.

/** Resumo estrutural de um step — sem os args crus (só um hash), para o log não carregar conteúdo. */
export interface ShadowStepSummary {
    id: string;
    tool: string;
    description: string;
    argsHash: string;
}

/** Fatos que `reviewPlanWithLLM` preenche durante a revisão (modo sombra e gravador de voo — ADR-013). Só observabilidade. */
export interface ReviewTrace {
    /** Gravador de voo: prompt enviado, saída bruta e o que o modelo fez em cada tentativa. */
    prompt?: string;
    saidaBruta?: string;
    telemetria?: CallTelemetry;
    /** llm_failed | no_json | confirmed (plan:null) | rejected | proposed | error */
    outcome?: string;
    llmStatus?: string;
    detectedRisks?: number;
    rejectionReason?: string;
    /** Proposta do LLM ANTES da inferência de file_path e do sanitizePlanSteps. */
    rawProposal?: ShadowStepSummary[];
    /** Steps que a inferência de file_path do próprio revisor consertou. */
    repairedByInference?: number;
    /** Reparos que o sanitizePlanSteps precisou fazer sobre a proposta do LLM. */
    sanitizerMutations?: Array<{ stepId: string; originalTool: string; reason: string }>;
    /** Proposta final (depois do sanitizer), a que o modo real aplicaria. */
    proposed?: ShadowStepSummary[];
    planAdjusted?: boolean;
}

function argsHash(args: unknown): string {
    return createHash('sha1').update(stableStringify(args ?? {})).digest('hex').slice(0, 8);
}

function summarizeSteps(steps: Array<{ id?: unknown; toolName?: unknown; description?: unknown; toolArgs?: unknown }>): ShadowStepSummary[] {
    return steps.map((s, i) => ({
        id: String(s.id ?? `step_${i + 1}`),
        tool: String(s.toolName ?? 'agentloop'),
        description: String(s.description ?? '').slice(0, 80),
        argsHash: argsHash(semSigilosos(String(s.toolName), s.toolArgs)),   // vai ao log
    }));
}

/** Diff estrutural por posição (a mesma comparação que `planAdjusted` usa) — determinístico, sem julgamento. */
export function diffShadowPlans(before: ShadowStepSummary[], after: ShadowStepSummary[]): {
    stepCountDelta: number;
    changed: Array<{ index: number; fields: string[] }>;
    added: string[];
    removed: string[];
} {
    const changed: Array<{ index: number; fields: string[] }> = [];
    const common = Math.min(before.length, after.length);
    for (let i = 0; i < common; i++) {
        const fields: string[] = [];
        if (before[i].tool !== after[i].tool) fields.push('tool');
        if (before[i].description !== after[i].description) fields.push('description');
        if (before[i].argsHash !== after[i].argsHash) fields.push('args');
        if (fields.length > 0) changed.push({ index: i, fields });
    }
    return {
        stepCountDelta: after.length - before.length,
        changed,
        added: after.slice(common).map(s => s.tool),
        removed: before.slice(common).map(s => s.tool),
    };
}

export class RiskAnalyzer {
    private model: string = RISK_REVIEW_MODEL_DEFAULT;
    private readonly classifyContentStub: ContentStubClassifier;

    constructor(
        private readonly providerFactory: ProviderFactory,
        private readonly toolRegistry: typeof ToolRegistry,
        private readonly reflectionMemory: ReflectionMemory,
        /** Injeção de teste — quando omitido, usa o classificador LLM real via providerFactory. */
        classifyContentStub?: ContentStubClassifier,
    ) {
        this.classifyContentStub = classifyContentStub ?? makeContentStubClassifier(providerFactory);
    }

    setModel(model: string): void {
        if (model) this.model = model;
    }

    /**
     * Roda a revisão por LLM SEM aplicá-la e registra uma linha `[RISK-SHADOW]`.
     *
     * `analyze()` não espera por este método (o plano real não paga a latência de uma revisão que
     * descarta) e nunca vê uma exceção dele. Devolve a Promise só para que testes possam esperá-la.
     * Trabalha sobre CÓPIAS profundas de `goal` e `plan`: nada que o executor mude depois, e nada
     * que a revisão mude, atravessa a fronteira entre PLANO REAL e PLANO SHADOW.
     */
    async observeShadowReview(goal: Goal, plan: PlanStep[]): Promise<void> {
        const startedAt = Date.now();
        try {
            const goalCopy = structuredClone(goal);
            const planCopy = structuredClone(plan);
            const before = summarizeSteps(planCopy);
            const trace: ReviewTrace = {};

            const result = await this.reviewPlanWithLLM(goalCopy, planCopy, 'shadow', trace);

            const proposed = trace.proposed ?? (result.planAdjusted ? summarizeSteps(result.adjustedPlan) : null);
            log.info('[RISK-SHADOW] ' + JSON.stringify({
                v: 1,
                goalId: goal.id,
                startedAt,
                durationMs: Date.now() - startedAt,
                outcome: trace.outcome ?? 'unknown',
                llmStatus: trace.llmStatus ?? null,
                planAdjusted: result.planAdjusted,
                rejected: Boolean(result.planRejected),
                rejectionReason: result.rejectionReason ?? null,
                detectedRisks: trace.detectedRisks ?? result.risks.length,
                before,
                rawProposal: trace.rawProposal ?? null,
                proposed,
                diff: proposed ? diffShadowPlans(before, proposed) : null,
                repairedByInference: trace.repairedByInference ?? 0,
                sanitizerMutations: trace.sanitizerMutations ?? [],
            }));
        } catch (err) {
            log.warn('[RISK-SHADOW] falha ao observar a revisão (ignorada, o plano real não foi afetado):', String(err));
        }
    }

    async analyze(
        goal: Goal,
        plan: PlanStep[],
        /** Skills disponíveis para detecção de [SKILL-HINT] (Sprint 3.7A). Parâmetro opcional — retrocompatível. */
        availableSkills?: import('../skills/SkillLoader').Skill[],
    ): Promise<RiskReport> {
        if (plan.length === 0) {
            return { risks: [], adjustedPlan: plan, planAdjusted: false, blocked: false };
        }

        const risks: string[] = [];

        // ── 0. Constraints do ReflectionMemory ────
        // ADR-047 (D3-b, 01/12/2026): a falha ≥90% de uma ferramenta é EVIDÊNCIA — o planejador já a recebe no prompt
        // (plano e replano, GoalPlanner) e decide; aqui ela só vai para o log. Antes ela tirava a ferramenta do plano, e a
        // poda se travava: só caía com um sucesso recente, que a ferramenta podada não tinha como ter. Só os fatos de
        // ambiente (PEP 668, venv) continuam podando — são limites do sistema, não estatística de falha.
        // Modo GOD: nem esses podam (bypass_reflection_constraints), só ficam registrados.
        // S3a: "Para as ferramentas deste plano, existem falhas recorrentes de alta
        // confiança que deveriam virar constraint?" — antes passava texto livre do
        // objetivo do usuário como se fosse chave técnica (achado crítico da auditoria);
        // agora consulta por ferramenta real, uma pergunta por tool do plano.
        const planTools = plan.map(s => s.toolName).filter((t): t is string => Boolean(t));
        const bypassConstraints = permissionRegistry.can('bypass_reflection_constraints');
        const constraints = this.reflectionMemory.findHardConstraints(planTools);
        // ADR-047: a poda precisa chegar ao chamador. Antes, o plano podado só valia se o revisor LLM também ajustasse
        // (`planAdjusted` vinha só dele) — o GoalExecutionLoop seguia com o plano cru e a poda ficava só no log
        // (goal_1796088720826_i2c58, 30/11/2026: "pruned 1 step(s)" e o passo continuou no plano).
        let podado = false;
        if (constraints.length > 0) {
            for (const c of constraints) {
                // ADR-047: `[CONSTRAINT]` só para o que poda (fato de ambiente); a taxa de falha é evidência e sai como tal.
                const deAmbiente = c === RESTRICAO_PIP_PEP668 || c === RESTRICAO_VENV_INDISPONIVEL;
                risks.push(!deAmbiente
                    ? `[EVIDÊNCIA] ${c}`
                    : bypassConstraints
                        ? `[CONSTRAINT-BYPASSED:${permissionRegistry.getMode()}] ${c}`
                        : `[CONSTRAINT] ${c}`
                );
            }

            if (!bypassConstraints) {
                const { prunedPlan, violatedConstraint } = this.pruneConstrainedSteps(plan, constraints);
                if (violatedConstraint) {
                    if (prunedPlan.length === 0) {
                        log.warn(`[RiskAnalyzer] goal=${goal.id} BLOCKED by hard constraint (plano vazio): ${violatedConstraint}`);
                        return {
                            risks,
                            adjustedPlan: plan,
                            planAdjusted: false,
                            blocked: true,
                            blockReason: violatedConstraint,
                        };
                    }
                    log.warn(`[RiskAnalyzer] goal=${goal.id} pruned ${plan.length - prunedPlan.length} step(s) violating constraint: ${violatedConstraint}`);
                    plan = prunedPlan;
                    podado = true;
                }
            } else {
                log.info(`[RiskAnalyzer] goal=${goal.id} constraints bypassed (mode=${permissionRegistry.getMode()}): ${constraints.length} constraint(s) ignored`);
            }
        }

        // ── 1. Verificação rápida sem LLM ────────────────────────────────────
        for (const step of plan) {
            if (!step.toolName) continue;

            if (!this.toolRegistry.get(step.toolName)) {
                risks.push(`Step "${step.description}": tool '${step.toolName}' não registrada`);
            }

            // S5: skip ferramentas fundamentais — histórico delas gera falsos positivos
            // S3a: "Existe falha recorrente para esta ferramenta especificamente?"
            if (!FUNDAMENTAL_AGENT_TOOLS.has(step.toolName)) {
                const hint = this.reflectionMemory.findToolFailures(step.toolName);
                if (hint) {
                    const firstLine = hint.split('\n').find(l => l.startsWith('-')) ?? hint;
                    risks.push(`Step "${step.description}": ${firstLine.slice(0, 120)}`);
                    // S7: 100% de falha histórica em exec_command → promove para BLOCK-HINT
                    // quando bypass_block_hints=false (SAFE/DEVELOPER). GOD mode ignora.
                    if (step.toolName === 'exec_command' && /100%/.test(firstLine) &&
                        !permissionRegistry.can('bypass_block_hints')) {
                        risks.push(
                            `[BLOCK-HINT] exec_command com 100% de falha histórica neste contexto — ` +
                            `prefira 'write' + 'send_document' sem subprocess externo`
                        );
                    }
                }
            }
        }

        // ── 1b. Detecção proativa de dependências em exec_command ────────────
        for (const step of plan) {
            if (step.toolName !== 'exec_command') continue;
            const cmdValue = String(step.toolArgs?.command ?? step.toolArgs?.cmd ?? '');
            if (!cmdValue) continue;

            const tokens = cmdValue.trim().split(/\s+/).filter(t => t !== 'sudo' && t !== 'env' && !t.includes('='));
            const firstToken = (tokens[0] ?? '').toLowerCase().replace(/^.*\//, '');

            const pkg = KNOWN_SYSTEM_DEP_KEYS.has(firstToken) ? KNOWN_DEPS[firstToken]?.name : undefined;
            if (pkg) {
                // Obs #9: verifica se o CapabilityRegistry já tem resultado do probe para este binário.
                // probeResult=null significa cache frio (probe não foi executado) — NUNCA assuma disponível.
                // No ambiente de produção, binários externos raramente estão pré-instalados.
                const probeResult = CapabilityRegistry.getInstance().canSync(`tool.${firstToken}`);
                const knownUnavailable = probeResult === false;
                const probeUnknown    = probeResult === null;
                const riskReason = knownUnavailable
                    ? `usa '${firstToken}' — CONFIRMADO como NÃO instalado neste servidor (probe retornou false)`
                    : probeUnknown
                        ? `usa '${firstToken}' (pacote: ${pkg}) — disponibilidade desconhecida; assuma não instalado até probe confirmar`
                        : `usa '${firstToken}' (pacote: ${pkg}) — pode não estar instalado no servidor`;
                log.info(
                    `[RISK-CHECK] risk_source=1b_KNOWN_DEPS probe_result=${probeResult === null ? 'uncached' : probeResult} ` +
                    `binary=${firstToken} known_unavailable=${knownUnavailable} risk_reason="${riskReason}"`
                );
                risks.push(`Step "${step.description}": ${riskReason}`);
                // Se binário confirmado ausente, adiciona constraint explícita para o ReflectionMemory
                if (knownUnavailable || probeUnknown) {
                    risks.push(`[BLOCK-HINT] Não inclua steps exec_command com '${firstToken}' — use skills ou alternativas nativas`);
                }
            }

            // NOTA: as correções de marp/pandoc (--no-stdin ausente/inválido, arquivo de
            // entrada faltando) e o encaminhamento de cmdlets PowerShell foram movidos pra
            // dentro do próprio exec_command.ts (execute()). Viviam aqui e só rodavam quando
            // isComplexPlan() no GoalExecutionLoop decidia acionar o Q2 (>=3 steps, ou
            // exec_command+write/send juntos) — um plano de 1 step só com exec_command (o caso
            // mais comum) pulava o Q2 inteiro e as correções nunca eram aplicadas.
            // exec_command.ts roda incondicionalmente pra toda chamada, então é o único lugar
            // que garante a correção sempre.
        }

        // ── 1c. Pre-flight via CapabilityRegistry (síncrono, sem LLM) ────────
        // Verifica capabilities já cacheadas: não faz probe novo se o cache está frio.
        const capReg = CapabilityRegistry.getInstance();

        for (const step of plan) {
            if (!step.toolName) continue;

            // Web tools requerem internet
            if (step.toolName === 'web_search' || step.toolName === 'web_navigate' || step.toolName === 'browser') {
                const netOk = capReg.canSync('network.outbound');
                if (netOk === false) {
                    risks.push(`Step "${step.description}": sem acesso à internet (network.outbound=false)`);
                }
            }

            // exec_command: verifica primeiro token do comando nas capabilities de tools
            if (step.toolName === 'exec_command') {
                const cmdValue = String(step.toolArgs?.command ?? step.toolArgs?.cmd ?? '');
                if (cmdValue) {
                    const tokens = cmdValue.trim().split(/\s+/).filter(t => t !== 'sudo' && t !== 'env' && !t.includes('='));
                    const firstToken = (tokens[0] ?? '').toLowerCase().replace(/^.*\//, '');
                    if (firstToken && !SHELL_UNIVERSALS.has(firstToken)) {
                        const toolOk = capReg.canSync(`tool.${firstToken}`);
                        if (toolOk === false) {
                            risks.push(`Step "${step.description}": binário '${firstToken}' não detectado no ambiente`);
                        }
                    }
                }
            }
        }

        // ── 1d. OS + Hardware feasibility (síncrono, sem LLM) ───────────────
        const osData  = capReg.getOSSync();
        const hwData  = capReg.getHardwareSync();

        if (osData) {
            for (const step of plan) {
                if (step.toolName !== 'exec_command') continue;
                const cmdValue = String(step.toolArgs?.command ?? step.toolArgs?.cmd ?? '');
                if (!cmdValue) continue;
                const cmdLower = cmdValue.toLowerCase();

                // Comandos Linux/macOS executados em Windows
                if (osData.platform === 'windows') {
                    if (/\bapt(?:-get)?\b/.test(cmdLower))
                        risks.push(`Step "${step.description}": 'apt' não existe no Windows — use winget/choco`);
                    if (/\byum\b|\bdnf\b|\bpacman\b/.test(cmdLower))
                        risks.push(`Step "${step.description}": gerenciador de pacotes Linux em ambiente Windows`);
                    if (/\bchmod\b|\bchown\b/.test(cmdLower))
                        risks.push(`Step "${step.description}": 'chmod'/'chown' não existem no Windows`);

                    // Utilitários POSIX de SHELL_UNIVERSALS (ver acima) que NÃO existem no
                    // cmd.exe (shell padrão do exec_command no Windows) — 'ls'/'cat'/'head'/
                    // 'grep'/'which'/'find' etc. Até 02/07 isso só gerava um aviso aqui (o
                    // Q2), sem correção de fato: exec_command.ts (needsPowerShellWrap) só
                    // encaminhava para powershell.exe cmdlets Verbo-Substantivo (Get-ChildItem),
                    // nunca esses binários POSIX — reproduzido ao vivo em produção, 'ls' falhando
                    // repetidas vezes mesmo com este aviso presente no plano. O aviso não
                    // impedia a falha, só a documentava depois do fato.
                    // Fix real: exec_command.ts agora encaminha esses binários para o
                    // PowerShell incondicionalmente (mesma lista, ver POSIX_ONLY_NO_WIN_EQUIVALENT
                    // em exec_command.ts) — não depende do LLM reescrever o comando, então não
                    // há mais risco a reportar aqui.
                }

                // Comandos Windows executados em Linux/macOS
                if (osData.platform === 'linux' || osData.platform === 'macos') {
                    if (/\bpowershell\b|\bpwsh\b/.test(cmdLower))
                        risks.push(`Step "${step.description}": PowerShell pode não estar disponível em ${osData.platform}`);
                    if (/\bwinget\b|\bchoco\b/.test(cmdLower))
                        risks.push(`Step "${step.description}": gerenciador de pacotes Windows em ambiente ${osData.platform}`);
                }
            }
        }

        if (hwData) {
            for (const step of plan) {
                if (step.toolName !== 'exec_command') continue;
                const cmdValue = String(step.toolArgs?.command ?? step.toolArgs?.cmd ?? '');
                if (!cmdValue) continue;
                const cmdLower = cmdValue.toLowerCase();

                // Detecção de CUDA sem GPU
                if (!hwData.gpuAvailable) {
                    if (/\bcuda\b|\bnvidia-smi\b|\btorch\b.*gpu|\btensorflow-gpu\b/.test(cmdLower)) {
                        risks.push(`Step "${step.description}": requer GPU/CUDA mas nenhuma GPU detectada no ambiente`);
                    }
                }

                // Processos pesados com pouca RAM livre
                const HEAVY_RAM_MB = 512;
                if (hwData.freeMemoryMB < HEAVY_RAM_MB) {
                    const isHeavy = /\bffmpeg\b|\blibreoffice\b|\bsoffice\b|\bchromium\b|\bchrome\b|\bpuppeteer\b/.test(cmdLower);
                    if (isHeavy) {
                        risks.push(`Step "${step.description}": processo pesado com apenas ${hwData.freeMemoryMB}MB RAM livre (mínimo recomendado: ${HEAVY_RAM_MB}MB)`);
                    }
                }

                // Pouco espaço em disco para downloads/geração de mídia
                const LOW_DISK_MB = 200;
                if (hwData.diskFreeMB !== undefined && hwData.diskFreeMB > 0 && hwData.diskFreeMB < LOW_DISK_MB) {
                    const isDiskHeavy = /\bffmpeg\b|\bdownload\b|\bcp\b.*\.\b|\bwget\b|\bcurl\b.*-o/.test(cmdLower);
                    if (isDiskHeavy) {
                        risks.push(`Step "${step.description}": apenas ${hwData.diskFreeMB}MB livres no disco — operação pode falhar por falta de espaço`);
                    }
                }
            }
        }

        // ── 2. Revisão LLM do plano completo ────────────────────────────────
        // Modo sombra (S-D): o revisor roda em segundo plano e NADA do que ele produz volta para
        // cá — `llmResult` fica neutro (plano original, sem riscos de LLM, sem rejeição). O plano
        // real é o do Planner. Ver o bloco "Modo sombra" acima de `RiskAnalyzer`.
        let llmResult: Awaited<ReturnType<RiskAnalyzer['reviewPlanWithLLM']>>;
        const modo = modoDaRevisaoDeRisco();
        if (modo === 'desligado') {
            llmResult = { risks: [], adjustedPlan: plan, planAdjusted: false };
        } else if (modo === 'sombra') {
            void this.observeShadowReview(goal, plan);
            llmResult = { risks: [], adjustedPlan: plan, planAdjusted: false };
        } else {
            llmResult = await this.reviewPlanWithLLM(goal, plan);
        }

        if (llmResult.risks.length > 0) risks.push(...llmResult.risks);

        // Propaga a rejeição computada por reviewPlanWithLLM() (CR#3/CR#4) — antes ficava
        // presa no método privado e nunca chegava no RiskReport público retornado por
        // analyze(), então nenhum chamador via GoalExecutionLoop recebia o sinal de fato
        // (só o texto de aviso, dentro de risks[], sobrevivia). Bug pré-existente confirmado
        // (git show HEAD), documentado em sessão anterior — este é o fix mínimo: só
        // propagação do estado já calculado, nenhuma regra de decisão nova.
        if (llmResult.planRejected) {
            return {
                risks,
                adjustedPlan: plan,
                planAdjusted: false,
                blocked: false,
                planRejected: true,
                rejectionReason: llmResult.rejectionReason,
            };
        }

        const finalPlan = llmResult.planAdjusted ? llmResult.adjustedPlan : plan;

        // ── 3. Verificar se plano final tem steps viáveis ────────────────────
        // Se TODAS as tools do plano são inválidas (hallucinations), bloqueamos.
        const toolSteps = finalPlan.filter(s => s.toolName);
        const invalidTools = toolSteps.filter(s => s.toolName && !this.toolRegistry.get(s.toolName));
        if (toolSteps.length > 0 && invalidTools.length === toolSteps.length) {
            const names = invalidTools.map(s => s.toolName).join(', ');
            const blockReason = `Plano contém apenas tools inválidas: ${names}`;
            log.warn(`[RiskAnalyzer] goal=${goal.id} BLOCKED — no viable tools`);
            return { risks, adjustedPlan: finalPlan, planAdjusted: llmResult.planAdjusted || podado, blocked: true, blockReason };
        }

        const planAdjusted = llmResult.planAdjusted || podado;
        if (risks.length > 0) {
            log.info(`[RiskAnalyzer] goal=${goal.id} risks=${risks.length} planAdjusted=${planAdjusted}`);
        }

        // Sprint 3.7A — Q2 Skill Hint: detecta se o plano usa exec_command para algo
        // que uma skill instalada poderia cobrir com instruções mais especializadas.
        // Retorna skill hints para o GoalPlanner injetar como skillContext no próximo replan.
        const skillHints: Array<{ skillName: string; skillContext: string }> = [];
        if (availableSkills && availableSkills.length > 0) {
            const execSteps = finalPlan.filter(s => s.toolName === 'exec_command');
            const seenSkills = new Set<string>();
            for (const step of execSteps) {
                const cmd = String(step.toolArgs?.command ?? '').toLowerCase();
                if (!cmd) continue;
                const coveringSkill = availableSkills.find(skill =>
                    !seenSkills.has(skill.name) &&
                    (skill.tools ?? []).includes('exec_command') &&
                    // ADR-040: a mesma regra de casamento do AgentLoop (frase inteira), não um includes próprio.
                    matchSkillByTrigger(skill, cmd)
                );
                if (coveringSkill) {
                    log.info(
                        `[SKILL-HINT]` +
                        ` goal=${goal.id}` +
                        ` step=${step.id}` +
                        ` skill=${coveringSkill.name}` +
                        ` reason=exec_command_covered_by_skill` +
                        ` command="${cmd.slice(0, 60)}"`
                    );
                    seenSkills.add(coveringSkill.name);
                    skillHints.push({ skillName: coveringSkill.name, skillContext: coveringSkill.content });
                }
            }
        }

        return { risks, adjustedPlan: finalPlan, planAdjusted, blocked: false, skillHints: skillHints.length > 0 ? skillHints : undefined };
    }

    /**
     * Remove do plano os steps de exec_command que violam um fato de ambiente (PEP 668, venv indisponível).
     * Retorna o plano podado e a primeira constraint violada encontrada (para log).
     *
     * ADR-047 (D3-b): a poda por NOME de ferramenta ("a ferramenta 'X' falhou em N%") saiu — é estatística de falha,
     * evidência para o planejador, não limite do sistema. Bloqueio total só ocorre se o plano ficar vazio após a poda.
     */
    private pruneConstrainedSteps(plan: PlanStep[], constraints: string[]): {
        prunedPlan: PlanStep[];
        violatedConstraint: string | null;
    } {
        let violatedConstraint: string | null = null;

        // Casos especiais via args de exec_command
        // ADR-047: só os fatos de ambiente, por igualdade com os textos que a ReflectionMemory emite — a restrição de taxa
        // de falha pode citar "pip install" no top_fix e não pode podar nada.
        const cmdConstraints: Array<{ cmdPattern: RegExp; constraint: string }> = [];
        for (const constraint of constraints) {
            if (constraint === RESTRICAO_PIP_PEP668) {
                cmdConstraints.push({ cmdPattern: /pip\s+install/i, constraint });
            }
            if (constraint === RESTRICAO_VENV_INDISPONIVEL) {
                cmdConstraints.push({ cmdPattern: /python3\s+-m\s+venv/i, constraint });
            }
        }

        const prunedPlan = plan.filter(step => {
            if (step.toolName === 'exec_command') {
                const cmdValue = String(step.toolArgs?.command ?? step.toolArgs?.cmd ?? '');
                for (const cc of cmdConstraints) {
                    if (cc.cmdPattern.test(cmdValue)) {
                        violatedConstraint ??= cc.constraint;
                        return false;
                    }
                }
            }
            return true;
        });

        return { prunedPlan, violatedConstraint };
    }


    /**
     * Chama o LLM de revisão de riscos usando modelo fixo (não o default).
     * Mesmo padrão do GoalPlanner.callPlannerLLM — gemma4 não entra em extended thinking.
     *
     * Reusa chatWithFallback em vez de getProviderWithModel() direto (D-08,
     * docs/ARCHITECTURE/INVENTARIO_DUPLICACAO_2026-08-24.md) — mesmo mecanismo que
     * ObserverValidator (S258) e GoalPlanner (S222) já usam. getProviderWithModel() sem
     * providerName cai sempre em this.defaultProvider, sem nenhum fallback se essa única
     * chamada falhar; chatWithFallback tenta os demais providers antes de desistir, com o
     * mesmo timeoutMs de hoje delimitando cada tentativa. A política de erro continua sendo
     * decidida aqui (timeout vs. error), não dentro do ProviderFactory.
     */
    private async callRiskLLM(messages: LLMMessage[], timeoutMs: number, goalId?: string, phase?: string, telemetry?: CallTelemetry): Promise<{ status: string; content: string }> {
        const result = await this.providerFactory.chatWithFallback(messages, undefined, undefined, timeoutMs, undefined, this.model, { funcao: 'riskModel', diag: { component: 'RiskAnalyzer', role: 'risk', goalId, phase }, telemetry });
        if (result.status === 'success') return { status: 'success', content: result.content };
        if (result.status === 'timeout') return { status: 'timeout', content: '' };
        return { status: 'error', content: '' };
    }

    /**
     * Gravador de voo (ADR-013): toda revisão — real ou sombra — vira um registro com o plano recebido, o prompt, o que o
     * modelo fez em cada tentativa e o desfecho (plano mantido, ajustado ou rejeitado). Só observabilidade.
     */
    private async reviewPlanWithLLM(goal: Goal, plan: PlanStep[], mode: 'real' | 'shadow' = 'real', sink?: ReviewTrace): Promise<{
        risks: string[];
        adjustedPlan: PlanStep[];
        planAdjusted: boolean;
        planRejected?: boolean;
        rejectionReason?: string;
    }> {
        const t0 = Date.now();
        const reg: ReviewTrace = sink ?? {};
        reg.telemetria = { attempts: [] };
        const r = await this.revisarPlanoComLLM(goal, plan, mode, reg);
        const prompt = reg.prompt ?? '';
        gravarAvaliacao({
            id: novaAvaliacaoId(), avaliador: 'analise_risco',
            contexto: { goalId: goal.id, phase: mode === 'shadow' ? 'sombra' : 'real' },
            antes: {
                modelo: this.model || '(padrão do provedor)',
                // O prompt é montado inline: a versão é o hash da parte fixa (instruções e schemas), a partir de "Verifique:".
                versaoPrompt: versaoDoPrompt(prompt.slice(Math.max(0, prompt.indexOf('Verifique:')))),
                promptChars: prompt.length, orcamentoMs: 60_000,
                fatos: { passosRecebidos: plan.length, ferramentas: plan.map(p => p.toolName ?? 'agentloop') },
                conteudo: { prompt, objetivo: goal.objective, pedido: goal.userIntent, plano: summarizeSteps(plan) },
            },
            telemetria: reg.telemetria,
            depois: {
                desfecho: reg.outcome ?? 'desconhecido',
                estado: r.planRejected ? 'plano_rejeitado' : r.planAdjusted ? 'plano_ajustado' : 'plano_mantido',
                duracaoMs: Date.now() - t0,
                fatos: { llmStatus: reg.llmStatus, riscos: r.risks.length, passosPropostos: reg.proposed?.length, mutacoesDoSanitizer: reg.sanitizerMutations?.length, faltouInformado: !!lerFaltou(reg.saidaBruta), dificuldadeInformada: !!lerDificuldade(reg.saidaBruta), faltou: lerFaltou(reg.saidaBruta), dificuldade: lerDificuldade(reg.saidaBruta) },
                conteudo: { riscos: r.risks, motivoRejeicao: r.rejectionReason, saidaBruta: reg.saidaBruta, propostaCrua: reg.rawProposal, proposta: reg.proposed, faltou: lerFaltou(reg.saidaBruta), dificuldade: lerDificuldade(reg.saidaBruta) },
            },
        });
        return r;
    }

    private async revisarPlanoComLLM(goal: Goal, plan: PlanStep[], mode: 'real' | 'shadow', sink: ReviewTrace): Promise<{
        risks: string[];
        adjustedPlan: PlanStep[];
        planAdjusted: boolean;
        planRejected?: boolean;
        rejectionReason?: string;
    }> {
        const stepsStr = plan
            .map((s, i) => `${i + 1}. [${s.toolName ?? 'agentloop'}] ${s.description}${s.resumoParaOUsuario ? `\n   resumoParaOUsuario: ${s.resumoParaOUsuario}` : ''}`)
            .join('\n');

        // Origem dos logs desta revisão: no modo sombra nenhuma linha pode se passar por um efeito
        // real (`created_by=risk_analyzer`, "[RiskAnalyzer] LLM review"...), ou toda análise de log
        // futura contaria a proposta descartada como se tivesse sido aplicada.
        const shadow = mode === 'shadow';
        const tag = shadow ? '[RiskAnalyzer:shadow]' : '[RiskAnalyzer]';
        const createdBy = shadow ? 'risk_analyzer_shadow' : 'risk_analyzer';

        // Troca M5 (ADR-014, 09/10/2026): QUEM JULGA se o plano está completo e correto é o motor único, tipo
        // `risco_do_plano` (pedido íntegro, plano, objetivo, ferramentas — as perguntas são do descritor). Aprovado: o plano
        // segue como está, sem chamada de geração. Reprovado: os riscos apontados pelo juiz vão como FATO para o revisor
        // abaixo, que só ESCREVE o plano corrigido (geração, não julgamento — ver o PENDENTE do ADR-014: esse revisor
        // pertence ao planejador).
        let riscosDoJuiz: string[] = [];
        try {
            const r = await obterMotor(this.providerFactory).validar<DecisaoDeRisco>('risco_do_plano', {
                pedido: goal.userIntent, plano: stepsStr, objetivo: goal.objective,
                ferramentas: this.toolRegistry.getEnabled().map(t => t.name).join(', '),
                ja_feito: buildAttemptFactsBlock(goal.attempts ?? [], LIMITES_DO_JA_FEITO) || undefined,
            }, { goalId: goal.id, phase: shadow ? 'sombra' : 'plano' });
            if (r.semVeredito) {
                log.warn(`${tag} juiz do plano sem veredito (${r.veredito.naoAvaliavelPorque ?? 'n/d'}) — using original plan`);
                sink.llmStatus = 'sem_veredito';
                sink.outcome = r.desfecho === 'saida_invalida' ? 'no_json' : 'llm_failed';
                return { risks: [], adjustedPlan: plan, planAdjusted: false };
            }
            sink.llmStatus = 'success';
            if (r.adaptado.planoBom) {
                sink.detectedRisks = 0;
                sink.outcome = 'confirmed';
                return { risks: [], adjustedPlan: plan, planAdjusted: false };
            }
            riscosDoJuiz = r.adaptado.riscos;
        } catch (err) {
            log.warn(`${tag} juiz do plano falhou — using original plan: ${String(err).slice(0, 100)}`);
            sink.outcome = 'error';
            return { risks: [], adjustedPlan: plan, planAdjusted: false };
        }

        // Informação Completa para Decidir (Sprint V1): o pedido íntegro ao lado do objetivo — "falta passo?" e "o
        // resultado será entregue?" só se respondem sabendo o que foi pedido, não um resumo dele.
        const prompt = `Você é um revisor de planos de execução. A validação do plano apontou riscos; escreva o plano corrigido.

OBJETIVO: ${goal.objective}
PEDIDO ORIGINAL DO USUÁRIO: ${goal.userIntent}

PLANO:
${stepsStr}

RISCOS APONTADOS PELA VALIDAÇÃO (corrija-os):
${riscosDoJuiz.length ? riscosDoJuiz.map(r => `- ${r}`).join('\n') : '- (a validação reprovou o plano sem detalhar)'}

Ferramentas disponíveis: ${this.toolRegistry.getEnabled().map(t => t.name).join(', ')}

Retorne o plano completo corrigido, com os riscos acima resolvidos (ex.: step faltando, dependência sem captura do output, ordem errada, resultado final não entregue ao usuário — se o objetivo pede envio de arquivo, deve haver um step send_document).

⚠️ SCHEMAS OBRIGATÓRIOS ao adicionar ou ajustar steps:
  write:       {"path": "resultado.txt", "content": "conteúdo completo aqui"}
               — path e content são OBRIGATÓRIOS. Nunca adicione write sem ambos.
  web_navigate: {"action": "search", "query": "texto"} OU {"action": "open", "url": "https://..."} OU {"action": "follow_link", "url": "https://...", "link_text": "texto do link"}
               — action deve ser exatamente search, open ou follow_link. Nunca use outra string.
  weather:     {"city": "Nome da cidade"}
               — city é OBRIGATÓRIO. Ao trocar web_search por weather para clima, sempre inclua city extraído do objetivo.
  send_audio:  {"text": "conteúdo completo para narrar em português"}
               — text é OBRIGATÓRIO. NÃO use "file_path" (send_audio gera o áudio a partir de texto, não lê arquivo).

${INSTRUCAO_FALTOU}
${INSTRUCAO_DIFICULDADE}

Responda APENAS com JSON válido (sem markdown, máximo 5 steps). Se incluir "faltou" ou "dificuldade", o valor precisa explicar o problema; não deixe o campo vazio nem use texto genérico:
{"risks": ["risco 1"], "plan": [{"id": "step_1", "description": "...", ${campoDoResumoParaOUsuario()}, "toolName": "...", "toolArgs": {...}}, ...], "faltou": "(omita ou descreva a lacuna)", "dificuldade": "(omita ou descreva o problema)"}
OU
{"risks": [], "plan": null, "faltou": "(omita ou descreva a lacuna)", "dificuldade": "(omita ou descreva o problema)"}`;

        try {
            // 60 s era um número fixo pensado para um modelo que respondia sem raciocinar ("gemma4:31b-cloud gera JSON
            // rápido") — receita presa a um modelo (AGENTS.md, regra 11). Produção, outubro/2026: 50 revisões, 31 cortadas aos
            // 60 s; cortada, o plano original seguia e os riscos apontados pelo juiz eram ignorados. Agora o prazo também
            // respeita o trabalho medido do modelo (ADR-024; ponto de partida declarado sem histórico) — só ESTENDE os 60 s.
            sink.prompt = prompt;
            const pf = this.providerFactory as unknown as Partial<Pick<ProviderFactory, 'orcamentoPeloTrabalho' | 'raciocinioDaFuncao'>>;
            const pelaTarefa = typeof pf.orcamentoPeloTrabalho === 'function'
                ? pf.orcamentoPeloTrabalho(this.model || undefined, await pf.raciocinioDaFuncao?.('riskModel', this.model || undefined), 'RiskAnalyzer:risk', prompt.length, { pontoDePartida: true })
                : null;
            const prazoDoRevisor = Math.max(60_000, pelaTarefa?.prazoMs ?? 0);
            if (prazoDoRevisor > 60_000) log.info(`${tag} prazo do revisor pelo trabalho medido: ${Math.round(prazoDoRevisor / 1000)} s (${pelaTarefa?.origem === 'historico' ? `histórico n=${pelaTarefa?.amostras}` : 'ponto de partida declarado'})`);
            const result = await this.callRiskLLM(
                [{ role: 'user', content: prompt }] as LLMMessage[],
                prazoDoRevisor,
                goal.id,
                shadow ? 'shadow-review' : undefined,
                sink.telemetria,
            );
            sink.saidaBruta = result.content;
            if (sink) sink.llmStatus = result.status;

            if (result.status !== 'success') {
                log.warn(`${tag} LLM review failed — using original plan`);
                if (sink) sink.outcome = 'llm_failed';
                return { risks: [], adjustedPlan: plan, planAdjusted: false };
            }

            const stripped = result.content.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
            // Extrai apenas o objeto JSON, ignorando texto antes ou depois.
            // O modelo ocasionalmente retorna JSON válido seguido de explicações em prosa
            // que causam SyntaxError: "Unexpected non-whitespace character after JSON".
            const jsonMatch = stripped.match(/\{[\s\S]*\}/);
            if (!jsonMatch) {
                log.warn(`${tag} LLM review response has no JSON object — using original plan`);
                if (sink) sink.outcome = 'no_json';
                return { risks: [], adjustedPlan: plan, planAdjusted: false };
            }
            const parsed = JSON.parse(jsonMatch[0]);

            const detectedRisks: string[] = Array.isArray(parsed.risks) && parsed.risks.length > 0 ? parsed.risks : riscosDoJuiz;
            if (sink) sink.detectedRisks = detectedRisks.length;

            const relatoInvalido = (['faltou', 'dificuldade'] as const).find(campo =>
                Object.prototype.hasOwnProperty.call(parsed, campo) && (typeof parsed[campo] !== 'string' || !parsed[campo].trim()),
            );
            if (relatoInvalido) {
                const motivo = `Saída do revisor inválida: o campo "${relatoInvalido}" foi incluído sem descrição do problema.`;
                if (sink) { sink.outcome = 'invalid_observation'; sink.rejectionReason = motivo; }
                const temPlanoProposto = Array.isArray(parsed.plan) && parsed.plan.length > 0;
                return {
                    risks: [...detectedRisks, motivo],
                    adjustedPlan: plan,
                    planAdjusted: false,
                    planRejected: temPlanoProposto || undefined,
                    rejectionReason: temPlanoProposto ? motivo : undefined,
                };
            }

            if (!parsed.plan || !Array.isArray(parsed.plan) || parsed.plan.length === 0) {
                if (sink) sink.outcome = 'confirmed';
                return { risks: detectedRisks, adjustedPlan: plan, planAdjusted: false };
            }

            const rawSteps: Array<Record<string, unknown>> = parsed.plan.slice(0, 5);
            // Só observabilidade: a proposta crua, ANTES de a inferência de file_path e o sanitizer a tocarem.
            if (sink) sink.rawProposal = summarizeSteps(rawSteps);

            // Pré-processamento específico do RiskAnalyzer, ANTES de CR#3 (rejeição por args
            // inválidos) e ANTES da sanitização comum: resolve file_path de send_document antes
            // de contar quantos tool-steps têm args obrigatórios faltando. Ordem importa —
            // rodar isto DEPOIS de CR#3 (como era originalmente) rejeitava de cara qualquer
            // replan de UM step só (só send_document, sem write no mesmo batch — o caso mais
            // comum de replan "só reenviar o que já existe"): 1 tool-step, 1 inválido, 100% >
            // 50%, plano rejeitado antes mesmo de tentar resolver o file_path. Corrigido junto
            // com a Sprint R5-R7 (docs/sprints-r1-r7-2026-07-13/REVISAO_ARQUITETURAL_SPRINT_R7_2026-07-13.md) — achado
            // durante a implementação do piloto, não coberto pela análise arquitetural em si.
            // send_document sem file_path tenta inferir do último 'write' anterior no mesmo
            // batch de steps — evita criar um AgentLoop aninhado só pra descobrir qual arquivo
            // enviar. Muta rawSteps diretamente para que sanitizePlanSteps() já veja o
            // file_path preenchido (e portanto não gere uma mutation de 'missing_args' para
            // este step). resolveToolAlias() aqui é uma melhoria pequena e deliberada: antes
            // desta consolidação, RiskAnalyzer não resolvia alias em NENHUM lugar, então um
            // 'provide_file' sem file_path nem chegava a tentar essa inferência.
            // Sprint F1 (revisão de código pós-piloto): steps que este bloco CONSERTA (preenche
            // file_path que faltava) precisam sair do denominador/numerador de CR#3 abaixo, não
            // só ganhar crédito de "válido" — senão consertar UM step dilui a proteção de CR#3
            // para OUTROS steps quebrados no mesmo batch (ex: um 'read' sem 'path' que nada aqui
            // conserta escaparia da rejeição só porque o send_document ao lado foi corrigido).
            const repairedStepIndices = new Set<number>();
            // Paths (resolvidos) validados via evidência real de goal.attempts/sentArtifacts de
            // um CICLO ANTERIOR (não produzidos por nenhum step do plano ATUAL) — repassados pra
            // sanitizePlanSteps() como knownExistingPaths, senão o check de referência prematura
            // de arquivo (missing_file_reference) trataria um file_path já vetted por evidência
            // real como se fosse uma referência inventada. Achado durante a implementação desta
            // mesma correção: S111_RiskAnalyzer_ReplanArtifactEvidence (fix anterior, "file_path
            // não é mais perdido no replan") teria regredido sem isso.
            const evidenceBackedPaths = new Set<string>();
            rawSteps.forEach((s, i) => {
                const rawTool = s.toolName ? String(s.toolName) : undefined;
                if (!rawTool || resolveToolAlias(rawTool) !== 'send_document') return;
                const toolArgs = (s.toolArgs && typeof s.toolArgs === 'object') ? s.toolArgs as Record<string, unknown> : undefined;
                if (toolArgs?.file_path) return;

                // Para a busca (sem inferir) assim que encontrar um exec_command/agentloop no
                // caminho de volta: esses steps podem produzir um artefato DIFERENTE do que foi
                // escrito antes deles — ex.: escrever um script "gerar_slides.py" e depois
                // executá-lo gera "aula_excel.pptx", um arquivo distinto. Inferir o script como
                // anexo final manda o arquivo errado ao usuário (BUG real: campanha 03/07/2026,
                // usuário recebeu gerar_slides.py em vez do .pptx que o script gerou).
                let lastWrite: Record<string, unknown> | undefined;
                for (let j = i - 1; j >= 0; j--) {
                    const prevTool = String(rawSteps[j]['toolName'] ?? '');
                    if (prevTool === 'exec_command' || prevTool === 'agentloop') break;
                    if (
                        prevTool === 'write' &&
                        rawSteps[j]['toolArgs'] &&
                        typeof rawSteps[j]['toolArgs'] === 'object' &&
                        (rawSteps[j]['toolArgs'] as Record<string, unknown>)['path']
                    ) {
                        lastWrite = rawSteps[j];
                        break;
                    }
                }
                if (lastWrite) {
                    const inferredPath = String((lastWrite['toolArgs'] as Record<string, unknown>)['path']);
                    s.toolArgs = { ...(toolArgs ?? {}), file_path: inferredPath };
                    repairedStepIndices.add(i);
                    log.info(
                        `[STEP-MUTATION]` +
                        ` step=${String(s.id ?? `step_${i + 1}`)}` +
                        ` created_by=${createdBy}` +
                        ` original_tool=send_document` +
                        ` new_tool=send_document` +
                        ` reason="file_path inferred from prior write: ${inferredPath}"` +
                        ` description="${String(s.description ?? '').slice(0, 80)}"`
                    );
                    return;
                }

                // Nenhum 'write' anterior NO MESMO BATCH de steps — típico de replan, quando o
                // step que produziu o arquivo ficou num ciclo anterior e não foi re-declarado no
                // novo plano. Antes disso significava desistir (fallback para AgentLoop); agora
                // consulta evidência real já persistida em goal.attempts/sentArtifacts em vez de
                // inferência sintática sobre o JSON do plano — docs/REVISAO_ARQUITETURAL_
                // SPRINT_R5_2026-07-13.md a R7 (fase arquitetural completa antes desta mudança).
                const evidencePath = resolveArtifactPathFromEvidence(goal, String(s.description ?? ''));
                if (!evidencePath) return; // sem evidência: sanitizePlanSteps converte pra AgentLoop normalmente

                s.toolArgs = { ...(toolArgs ?? {}), file_path: evidencePath };
                repairedStepIndices.add(i);
                evidenceBackedPaths.add(resolvePath(evidencePath).resolved);
                log.info(
                    `[STEP-MUTATION]` +
                    ` step=${String(s.id ?? `step_${i + 1}`)}` +
                    ` created_by=${createdBy}` +
                    ` original_tool=send_document` +
                    ` new_tool=send_document` +
                    ` reason="file_path resolved from goal.attempts evidence: ${evidencePath}"` +
                    ` description="${String(s.description ?? '').slice(0, 80)}"`
                );
            });

            // ── CR#3: Rejeitar plano quando maioria dos tool-steps tem args inválidos ──
            // Roda DEPOIS do pré-processamento acima, para contar args já com file_path
            // resolvido por evidência quando aplicável (ver comentário acima). Steps em
            // `repairedStepIndices` ficam de fora da contagem inteira (nem válido nem inválido)
            // — foram consertados por este bloco, não devem "emprestar" crédito de validade
            // para diluir a proteção de OUTROS steps quebrados no mesmo batch. Alias resolvido
            // via resolveToolAlias() (mesma correção do bloco de inferência acima) — antes,
            // um step com toolName aliased (ex: 'provide_file') não era encontrado no
            // toolRegistry por nome cru e ficava isento da contagem, mascarando args inválidos.
            const cr3Candidates = rawSteps.filter((_, i) => !repairedStepIndices.has(i));
            const toolStepsCount = cr3Candidates.filter(s => {
                const t = s.toolName ? resolveToolAlias(String(s.toolName)) : undefined;
                return t && this.toolRegistry.get(t);
            }).length;
            const invalidArgsCount = cr3Candidates.filter(s => {
                const t = s.toolName ? resolveToolAlias(String(s.toolName)) : undefined;
                if (!t || !this.toolRegistry.get(t)) return false;
                const args = (s.toolArgs && typeof s.toolArgs === 'object')
                    ? s.toolArgs as Record<string, unknown>
                    : {};
                return Boolean(detectMissingRequiredArgs(t, args));
            }).length;

            if (toolStepsCount > 0 && invalidArgsCount / toolStepsCount > 0.5) {
                const rejectionReason =
                    `Plano rejeitado: ${invalidArgsCount}/${toolStepsCount} tool-steps sem argumentos obrigatórios. ` +
                    `Para 'edit' inclua oldText+newText. Para 'send_document' inclua file_path. Para 'read' inclua path.`;
                log.warn(`${tag} plan rejected (${invalidArgsCount}/${toolStepsCount} invalid args) — requesting structured replan`);
                if (sink) { sink.outcome = 'rejected'; sink.rejectionReason = rejectionReason; sink.repairedByInference = repairedStepIndices.size; }
                return {
                    risks: [...detectedRisks, rejectionReason],
                    adjustedPlan: plan,   // devolve plano original sem degradação silenciosa
                    planAdjusted: false,
                    planRejected: true,
                    rejectionReason,
                };
            }

            const sanitized = await sanitizePlanSteps(
                rawSteps,
                this.toolRegistry,
                `${tag} adjusted step`,
                detectMissingRequiredArgs,
                this.classifyContentStub,
                evidenceBackedPaths,
                goal.userIntent,   // Sprint V4
            );
            const adjustedPlan: PlanStep[] = sanitized.steps;
            if (sink) {
                sink.repairedByInference = repairedStepIndices.size;
                sink.sanitizerMutations = sanitized.mutations.map(m => ({ stepId: m.stepId, originalTool: m.originalTool, reason: m.reason }));
                sink.proposed = summarizeSteps(adjustedPlan);
            }

            // Pós-processamento específico do RiskAnalyzer: tools críticas (edit, exec_command)
            // com args ausentes NÃO são convertidas silenciosamente para agentloop — o plano é
            // rejeitado. `write` fica de fora: GoalPlanner.parsePlanResponse() já valida e
            // converte write-sem-path para agentloop antes de chegar aqui — qualquer write-sem-
            // path no adjusted plan foi adicionado pelo LLM de risco como step de síntese, e
            // convertê-lo para agentloop é o comportamento correto (não crítico).
            // [STEP-MUTATION] é emitido para toda mutation de 'missing_args' (crítica ou não) —
            // mesmo comportamento que existia antes desta consolidação.
            const CRITICAL_TOOLS = new Set(['edit', 'exec_command']);
            const criticalMutations: string[] = [];
            for (const m of sanitized.mutations) {
                if (m.reason !== 'missing_args') continue;
                log.info(
                    `[STEP-MUTATION]` +
                    ` step=${m.stepId}` +
                    ` created_by=${createdBy}` +
                    ` original_tool=${m.originalTool}` +
                    ` new_tool=agentloop` +
                    ` reason="${m.detail}"` +
                    ` description="${m.description.slice(0, 80)}"`
                );
                if (CRITICAL_TOOLS.has(m.originalTool)) {
                    criticalMutations.push(`'${m.originalTool}' ${m.stepId}: args ausentes [${m.detail}]`);
                    log.warn(
                        `${tag} critical mutation detected:` +
                        ` step=${m.stepId} tool=${m.originalTool} missing=${m.detail}` +
                        ` — will reject plan`
                    );
                }
            }

            // CR#4: rejeitar quando tools críticas precisariam virar agentloop por args ausentes
            if (criticalMutations.length > 0) {
                const rejectionReason =
                    `Plano rejeitado: ${criticalMutations.length} step(s) crítico(s) com argumentos obrigatórios ausentes — ` +
                    criticalMutations.join('; ') +
                    '. Replaneje fornecendo os argumentos corretos (path, content, command).';
                log.warn(`${tag} plan rejected (critical_mutations): ${criticalMutations.join(', ')}`);
                if (sink) { sink.outcome = 'rejected'; sink.rejectionReason = rejectionReason; }
                return {
                    risks: [...detectedRisks, rejectionReason],
                    adjustedPlan: plan,
                    planAdjusted: false,
                    planRejected: true,
                    rejectionReason,
                };
            }

            // Compara também toolArgs, não só toolName/description — sem isso, uma mutação que
            // só preenche um argumento (ex: file_path inferido de evidência, sem mudar qual tool
            // roda nem a descrição do step) era descartada silenciosamente: adjustedPlan tinha o
            // file_path certo, mas planAdjusted=false fazia analyze() devolver `plan` (original,
            // sem o argumento) em vez de `adjustedPlan`. Achado durante a implementação do piloto
            // R7 (docs/sprints-r1-r7-2026-07-13/REVISAO_ARQUITETURAL_SPRINT_R7_2026-07-13.md) — pré-existente, não
            // introduzido por ele: já neutralizava silenciosamente a inferência sintática original
            // sempre que o plano revisado preservava toolName/description do plano original.
            const planAdjusted =
                adjustedPlan.length !== plan.length ||
                adjustedPlan.some((s, i) =>
                    s.toolName !== plan[i]?.toolName ||
                    s.description !== plan[i]?.description ||
                    stableStringify(s.toolArgs ?? {}) !== stableStringify(plan[i]?.toolArgs ?? {})
                );

            log.info(`${tag} LLM review: risks=${detectedRisks.length} planAdjusted=${planAdjusted} steps=${adjustedPlan.length}`);
            if (sink) { sink.outcome = 'proposed'; sink.planAdjusted = planAdjusted; }

            return {
                risks: detectedRisks,
                adjustedPlan: planAdjusted ? adjustedPlan : plan,
                planAdjusted,
            };
        } catch (err) {
            log.warn(`${tag} LLM review error — using original plan:`, String(err));
            if (sink) sink.outcome = 'error';
            return { risks: [], adjustedPlan: plan, planAdjusted: false };
        }
    }
}
