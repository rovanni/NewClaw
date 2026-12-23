/**
 * GracefulDeliveryOrchestrator — AUTORIDADE ÚNICA da mensagem que o usuário lê quando um goal falha
 * (issue 020, Incremento 1).
 *
 * Antes desta mudança, a "síntese de falha" existia em duas formas divergentes: 5 saídas do
 * `GoalExecutionLoop` produziam o texto por `GoalEvaluator.buildFailureExplanation()` (um resumo
 * seco, sem nada do que o goal obteve), e apenas 1 delas — replan budget esgotado — passava por este
 * orquestrador, cuja mensagem SUBSTITUÍA a anterior e perdia o fato "já enviei X" que a outra
 * carregava. Política que vale num caminho e não nos outros é política que ainda não existe
 * (mesma classe de `ADR-005` §5.1).
 *
 * Agora todo caminho de falha genérica chama `buildFailureMessage()` — e só ele. Compõe, na mesma
 * ordem sempre:
 *   1. o que FOI entregue ao usuário (`goal.sentArtifacts`) ou, se nada, que o pedido não foi
 *      completado;
 *   2. o motivo específico, quando o chamador tem um (`reason`);
 *   3. as ferramentas tentadas;
 *   4. o que foi obtido (resultados de ferramentas — nunca narração do modelo);
 *   5. arquivos que EXISTEM mas NÃO foram entregues;
 *   6. o que faltou (último bloqueio) e o próximo passo possível.
 *
 * REGRAS (não são decoração — cada uma existe por um incidente):
 *   - **"Existe um arquivo no disco" NÃO significa "existe um arquivo pronto para o usuário".**
 *     Este componente NUNCA entrega nada. `artifactPaths` é um FATO para o texto, não uma autorização
 *     de envio: extensão (.md/.js/.html) não prova entregabilidade, e o contrato da skill
 *     `html-pdf-converter` (nunca enviar `.html` cru) e o `htmlConversionPending` do AgentLoop
 *     continuam sendo as únicas autoridades sobre o que pode ser enviado.
 *   - Não cria fonte de verdade nova sobre "o que é entregável".
 *   - Nunca despeja campos internos de replanejamento (`strategiesTried`) — só `toolsTried`
 *     (incidente da `S73`).
 *
 * Fora do escopo, de propósito: saídas cuja mensagem É a razão específica e deliberada (objetivo
 * expirou, abandonado por nova mensagem, plano bloqueado antes de executar, aguardando autorização,
 * falha de envio pós-validação). Elas não usam o resumo genérico e não passam por aqui.
 */

import { createLogger } from '../shared/AppLogger';
import { Goal, StepCognitiveContext } from './GoalTypes';
import { MOTIVO_CANCELADO_PELO_USUARIO } from '../shared/domainTypes';

const log = createLogger('GracefulDeliveryOrchestrator');

const AUDIO_DELIVERED_SENTINEL = '__send_audio_delivered__';

/**
 * As palavras do usuário ficam (S73), e o pedido entendido vai junto quando é outro (S461, review do PR #18): "Não consegui
 * completar: "Pode fazer?"" sozinho não diz o quê.
 */
function entendidoComo(goal: Goal): string {
    const obj = (goal.objective ?? '').trim();
    if (!obj || obj.toLowerCase() === goal.userIntent.trim().toLowerCase()) return '';
    return ` (entendido como: "${obj.slice(0, 150)}")`;
}

export interface GracefulDeliveryResult {
    /** true se há algum conteúdo parcial útil para incluir na resposta */
    hasPartialContent: boolean;
    /** Caminhos de arquivos que o goal produziu. FATO para o texto — nunca autorização de envio. */
    artifactPaths: string[];
    /** Outputs textuais relevantes coletados durante a execução */
    textualOutputs: string[];
    /** Descobertas acumuladas no contexto cognitivo */
    discoveries: string[];
}

const CONTENT_TOOLS = new Set([
    'web_search', 'memory_search', 'crypto_analysis',
    'web_navigate', 'api_request', 'read', 'read_document',
]);

/** Contexto vazio: chamadores sem `GoalExecutionState` (ex.: o fallback de `buildResult`) usam só o goal. */
const EMPTY_CONTEXT: StepCognitiveContext = {
    filesRead: [], filesModified: [], generatedArtifacts: [], discoveries: [],
    failedStrategies: [], importantOutputs: [], executedCommands: [],
};

const NEXT_STEP = 'Você pode reformular o pedido ou fornecer mais informações para eu tentar de outra forma.';

/**
 * Issue 055 — quando o último bloqueio é do AMBIENTE (`environment_limit`: o modelo de linguagem ou
 * outro serviço não respondeu), reformular o pedido não ajuda; o próximo passo é tentar de novo.
 * Mapeamento por valor de enum já decidido por quem registrou o bloqueio — não interpreta texto.
 */
const NEXT_STEP_BY_KIND: Partial<Record<string, string>> = {
    environment_limit: 'Isso não depende do seu pedido: tente de novo quando o serviço voltar a responder.',
};

const baseName = (p: string): string => (p.split(/[\\/]/).pop() ?? p).toLowerCase();

const isAbsolutePath = (p: string): boolean => /^(?:[a-zA-Z]:[\\/]|[\\/])/.test(p);

/**
 * Higieniza mensagens de blocker técnico (tracebacks Python, dumps de variáveis de shell)
 * para exibição clara ao usuário, preservando descrições já legíveis intactas.
 */
export function sanitizarBlockerParaUsuario(text: string): string {
    const trimmed = (text ?? '').trim();
    if (!trimmed) return trimmed;

    if (trimmed.includes('Traceback (most recent call last):') || trimmed.includes('File "<stdin>"')) {
        const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const lastLine = lines[lines.length - 1] ?? 'erro inesperado';
        const resumo = lastLine.length > 140 ? `${lastLine.slice(0, 139)}…` : lastLine;
        return `Falha técnica durante a execução do comando (${resumo}).`;
    }

    if (trimmed.startsWith("Erro em 'exec_command':")) {
        const linhas = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const chavesVazias: string[] = [];
        let temDumpDeVariaveis = false;
        for (const l of linhas) {
            const mVazia = l.match(/^([A-Z][A-Z0-9_]{2,})=$/);
            if (mVazia) {
                chavesVazias.push(mVazia[1]);
                temDumpDeVariaveis = true;
            } else if (/^[A-Z][A-Z0-9_]{2,}=/.test(l)) {
                temDumpDeVariaveis = true;
            }
        }
        if (chavesVazias.length > 0) {
            return `Falha técnica durante a execução do comando (não foi possível identificar: ${chavesVazias.join(', ')}).`;
        }
        if (temDumpDeVariaveis) {
            return 'Falha técnica durante a execução de um comando interno.';
        }
    }

    return trimmed;
}

/**
 * Caminhos como o usuário pode ler. Achado da validação real de 21/09/2026: o mesmo arquivo
 * aparecia duas vezes (relativo e absoluto) e o absoluto (`C:\Users\<usuário>\...`) vazava para o
 * canal o nome de usuário e a estrutura de pastas da máquina do servidor. Deduplica por nome de
 * arquivo, prefere o caminho relativo ao workspace e, se só existir o absoluto, mostra só o nome.
 */
function presentablePaths(paths: string[]): string[] {
    const byName = new Map<string, string>();
    for (const p of paths) {
        const key = baseName(p);
        const shown = isAbsolutePath(p) ? (p.split(/[\\/]/).pop() ?? p) : p;
        const current = byName.get(key);
        // um relativo (contém diretório) é mais informativo que só o nome
        if (current === undefined || (!current.includes('/') && !current.includes('\\') && shown !== current && (shown.includes('/') || shown.includes('\\')))) {
            byName.set(key, shown);
        }
    }
    return Array.from(byName.values());
}

export class GracefulDeliveryOrchestrator {
    /**
     * Avalia o que foi obtido durante a execução. Só FATOS — não decide nada e não entrega nada.
     */
    assess(goal: Goal, cognitiveContext: StepCognitiveContext = EMPTY_CONTEXT): GracefulDeliveryResult {
        const artifactPaths = this.collectArtifacts(goal, cognitiveContext);
        const textualOutputs = this.collectTextualOutputs(goal, cognitiveContext);
        const discoveries = cognitiveContext.discoveries.filter(d => d.trim().length > 20).slice(0, 5);
        const hasPartialContent = artifactPaths.length > 0 || textualOutputs.length > 0 || discoveries.length > 0;
        return { hasPartialContent, artifactPaths, textualOutputs, discoveries };
    }

    /**
     * A mensagem de falha. Único ponto que a compõe — ver o cabeçalho.
     *
     * @param reason motivo ESPECÍFICO que o chamador conhece (ex.: "'ffmpeg' não pôde ser instalado
     *   automaticamente..." ou o motivo da validação final). É um fato de entrada, não uma decisão:
     *   quem compõe o texto é este método.
     */
    buildFailureMessage(goal: Goal, cognitiveContext: StepCognitiveContext = EMPTY_CONTEXT, reason?: string): string {
        const facts = this.assess(goal, cognitiveContext);
        const delivered = goal.sentArtifacts ?? [];
        const deliveredNames = new Set(delivered.map(baseName));
        // Um arquivo já entregue não é "pendente" — e um pendente nunca é apresentado como entregável.
        const undelivered = presentablePaths(facts.artifactPaths.filter(p => !deliveredNames.has(baseName(p))));

        const lines: string[] = [];
        const lastBlocker = goal.blockers[goal.blockers.length - 1];

        // Parar a pedido não é falha (VPS, 23/12/2026: quem cancelou leu "Não consegui completar", uma falha de validação que
        // era o próprio cancelamento, e o conselho de reformular o pedido). Ficam só os fatos: o que já saiu e o que existe.
        const canceladoPeloUsuario = reason === MOTIVO_CANCELADO_PELO_USUARIO;

        // 0. Manchete de atenção, quando quem registrou o último bloqueio deu uma (`GoalBlocker.alerta`, ex.: limite de uso
        //    do provedor) — antes de tudo, para não passar despercebida.
        if (lastBlocker?.alerta && !canceladoPeloUsuario) lines.push(`⚠️ **${lastBlocker.alerta}**`, '');

        // 1. O que o usuário JÁ recebeu (fato mais importante — o goal pode ter entregue arquivos
        //    válidos e só depois esbarrado num step adicional; reproduzido ao vivo em 09/07/2026).
        // A sentinela de dedup do áudio (S44) não é arquivo: ao usuário, é a resposta que ele ouviu (S455).
        const deliveredShown = delivered.map(a => a === AUDIO_DELIVERED_SENTINEL ? 'a resposta em áudio' : a);
        if (canceladoPeloUsuario) {
            lines.push(`Parei, como você pediu: "${goal.userIntent.slice(0, 150)}"${entendidoComo(goal)}.`);
            if (delivered.length > 0) lines.push('', `Antes de parar, já tinha enviado: ${deliveredShown.join(', ')}.`);
        } else lines.push(delivered.length > 0
            ? `Consegui gerar e enviar: ${deliveredShown.join(', ')}. Porém não finalizei o restante do pedido.`
            : `Não consegui completar: "${goal.userIntent.slice(0, 150)}"${entendidoComo(goal)}.`);

        // 2. Motivo específico do chamador.
        const reasonText = reason?.trim();
        if (reasonText && !canceladoPeloUsuario) {
            lines.push('', `**O que aconteceu:** ${reasonText}`);
        }

        // 3. Ferramentas realmente tentadas (toolsTried — nunca strategiesTried, ver S73).
        if (goal.toolsTried.length > 0 && !canceladoPeloUsuario) {
            lines.push('', `Tentei: ${goal.toolsTried.join(', ')}.`);
        }

        // 4. O que foi obtido.
        if (facts.textualOutputs.length > 0) {
            lines.push('', '**Informações coletadas:**');
            for (const out of facts.textualOutputs) lines.push(`• ${out}`);
        }
        if (facts.discoveries.length > 0) {
            lines.push('', '**Descobertas durante a execução:**');
            for (const d of facts.discoveries) lines.push(`• ${d}`);
        }

        // 5. Arquivos que existem e NÃO foram entregues — dito assim, sem oferecer envio: existir no
        //    disco não é estar pronto. Só o usuário (ou o fluxo normal de entrega) decide.
        if (undelivered.length > 0) {
            lines.push('', '**Arquivos criados que NÃO foram enviados a você (podem estar incompletos):**');
            for (const a of undelivered) lines.push(`• \`${a}\``);
        }

        if (canceladoPeloUsuario) {
            log.info(`[GracefulDelivery] goal=${goal.id} cancelado_pelo_usuario delivered=${delivered.length} undelivered=${undelivered.length}`);
            return lines.join('\n').trim();
        }

        // 6. O que faltou (sem repetir o motivo) e o próximo passo.
        // userSummary, quando presente, é a versão sem jargão de replanejamento (issue 030) — o
        // ÚNICO consumidor deste campo. description continua intocada para GoalPlanner.buildReplanPrompt.
        const blockerText = (lastBlocker?.userSummary ?? lastBlocker?.description)?.trim();
        const blockerClean = blockerText ? sanitizarBlockerParaUsuario(blockerText) : '';
        if (blockerText && blockerClean !== blockerText) {
            log.warn(`[GracefulDelivery] goal=${goal.id} blocker_tecnico=${blockerText.slice(0, 400)}`);
        }
        if (blockerClean && (!reasonText || !reasonText.includes(blockerClean))) {
            lines.push('', `**O que faltou:** ${blockerClean}`);
        }
        lines.push('', (lastBlocker && NEXT_STEP_BY_KIND[lastBlocker.kind]) || NEXT_STEP);

        log.info(
            `[GracefulDelivery] goal=${goal.id} delivered=${delivered.length} undelivered=${undelivered.length}` +
            ` text_outputs=${facts.textualOutputs.length} discoveries=${facts.discoveries.length}` +
            ` reason=${reasonText ? 'yes' : 'no'}`
        );
        return lines.join('\n').trim();
    }

    /**
     * PROCEDÊNCIA: só entra o que uma FERRAMENTA reportou. `cognitiveContext.importantOutputs` e
     * `.generatedArtifacts` ficam de fora de propósito — o primeiro recebe qualquer texto de step
     * (inclusive a narração do LLM nos steps `agentloop`) e o segundo é preenchido por regex sobre
     * esse texto ("criou X"). Achado na validação real de 21/09/2026: sob "Informações coletadas"
     * apareceu "O arquivo de apresentação foi enviado" — narração do modelo, FALSA, numa mensagem cujo
     * objetivo é dizer ao usuário a verdade sobre a falha. Uma afirmação do modelo não é um fato.
     */
    private collectArtifacts(goal: Goal, _ctx: StepCognitiveContext): string[] {
        const paths = new Set<string>();

        for (const attempt of goal.attempts) {
            if (attempt.result !== 'success') continue;
            if (attempt.toolName === 'write' || attempt.toolName === 'edit') {
                const p = attempt.args['path'];
                if (typeof p === 'string') paths.add(p);
            }
            // Caminhos que a própria ferramenta declarou ter produzido (inclui os de steps agentloop).
            for (const p of attempt.producedArtifactPaths ?? []) {
                if (typeof p === 'string' && p) paths.add(p);
            }
        }

        return Array.from(paths);
    }

    private collectTextualOutputs(goal: Goal, _ctx: StepCognitiveContext): string[] {
        const outputs: string[] = [];
        const seen = new Set<string>();

        for (const attempt of goal.attempts) {
            if (attempt.result === 'success' && CONTENT_TOOLS.has(attempt.toolName) && attempt.output) {
                // Uma linha só (quebras viram espaço) e deduplicada pelo início: a mesma busca
                // aparecia duas vezes na validação real.
                const oneLine = attempt.output.replace(/\s+/g, ' ').trim();
                const pareceHtmlCru = /^<!DOCTYPE\s+html\b|^<html\b/i.test(oneLine)
                    || (oneLine.slice(0, 300).match(/<\/?[a-z][^>]{0,60}>/gi)?.length ?? 0) >= 4;
                const pareceDumpMemoria = /^Na memória:\s*📌/.test(oneLine);
                if (pareceHtmlCru || pareceDumpMemoria) continue;
                const key = oneLine.slice(0, 80);
                if (oneLine.length > 30 && !seen.has(key)) {
                    outputs.push(oneLine.slice(0, 300));
                    seen.add(key);
                }
            }
        }

        return outputs.slice(0, 4);
    }
}
