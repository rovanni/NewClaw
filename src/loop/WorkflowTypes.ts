/**
 * WorkflowTypes — Tipos para o sistema de workflows com autorização estruturada.
 *
 * Substitui o modelo conversacional de auth ("sim"/"não" como texto) por
 * eventos tipados com IDs rastreáveis, eliminando a dependência de replay
 * episódico para continuação pós-autorização.
 */
import type { ReferenciaDoResultado } from '../shared/domainTypes';

export type WorkflowStatus =
    | 'pending_auth'
    | 'executing'
    | 'completed'
    | 'rejected'
    | 'failed'
    | 'timeout';

export type AuthDecision = 'approved' | 'rejected';

/**
 * Contexto compacto passado ao LLM pós-execução.
 * Design goal: < 300 tokens. Independente do histórico episódico.
 */
export interface ContinuationContext {
    /** Nome do workflow (ex: "pdf_summary", "file_edit") */
    workflow: string;
    /** Step atual do workflow (ex: "extract_text") */
    step: string;
    /** Objetivo original do usuário (truncado em 200 chars) */
    userGoal: string;
    /** Recursos ativos relevantes (ex: nomes de arquivos) */
    activeResources?: string[];
    /** Ferramentas alternativas disponíveis sem autorização */
    alternativeTools?: string[];
    /** Dados extras pequenos e serializáveis */
    metadata?: Record<string, string>;
    /**
     * ADR-028: o que o turno JÁ tinha mudado quando parou para pedir a autorização. A resposta da decisão (aprovada ou
     * recusada) é escrita depois, sem o turno: sem isto, recusar uma mesclagem fazia o modelo dizer que nada foi gravado,
     * com uma atualização feita minutos antes (teste real, 24/10/2026).
     */
    alteracoesAntes?: string[];
    /** Ferramentas pedidas no mesmo passo, depois desta: o turno parou para perguntar e elas não rodaram. */
    naoExecutadas?: string[];
    /**
     * O que as ferramentas do turno já tinham devolvido quando ele parou para perguntar. A resposta da decisão é escrita sem o
     * turno: sem isto, um dado pedido junto (o tempo de uma cidade, antes do comando) nunca chegava ao usuário.
     */
    resultadosAntes?: Array<{ ferramenta: string; argumentos?: string; resultado: string; falhou?: true }>;
    /** ADR-061: o que os argumentos desta ação têm de diferente do texto original (`GoalAttempt.entradaAlterada`). */
    entradaAlterada?: string;
}

/**
 * Transação de autorização — unidade atômica de um passo de workflow que
 * requer confirmação humana antes de ser executado.
 */
export interface AuthTransaction {
    /** ID único, incluído nos callbacks de botão como "auth:approve:<id>" */
    id: string;
    conversationId: string;
    tool: string;
    params: Record<string, unknown>;
    continuationCtx: ContinuationContext;
    status: WorkflowStatus;
    createdAt: number;
    /** Depois disto a aprovação não vale mais (ADR-005 §11): o mesmo prazo do objetivo parado à espera. */
    expiresAt: number;
}

/** Resultado de um passo de workflow após execução ou rejeição */
export interface WorkflowStepResult {
    success: boolean;
    output: string;
    decision: AuthDecision;
    continuationCtx: ContinuationContext;
    error?: string;
    /**
     * Artefatos que a tool executada declarou ter produzido (ToolResult.artifactPaths),
     * repassado sem alteração. Sprint F3 (revisão de código pós-piloto R1-R7): antes,
     * WorkflowEngine.resume() descartava esse campo do resultado real de tool.execute() ao
     * repassar só {success,output,decision,error,continuationCtx} — um step write/exec_command
     * que precisou de aprovação de auth e produziu um arquivo real perdia essa evidência antes
     * mesmo de chegar em GoalExecutionLoop, que também não a registrava em GoalAttempt.
     */
    artifactPaths?: string[];
    /** ADR-028: o que a ação aprovada mudou (ToolResult.alteracao), repassado — a resposta da aprovação o mostra. */
    alteracao?: string;
    /** ADR-047: o despacho recusou os argumentos da ação aprovada; a ferramenta não rodou (ToolResult.argumentosRecusados). */
    argumentosRecusados?: true;
    /**
     * ADR-005 §8: a chamada aprovada que rodou — ferramenta e argumentos da transação. Presente quando a aprovação
     * chegou ao despacho (a ferramenta rodou, falhou ou teve os argumentos recusados); ausente na recusa da pessoa e na
     * exceção. A etapa do agente que pediu a aprovação precisa saber O QUE
     * rodou, não só a saída: a transação é apagada logo depois da execução.
     */
    acao?: AcaoAprovada;
}

/** ADR-005 §8: a chamada que a pessoa aprovou e o WorkflowEngine executou. */
export interface AcaoAprovada {
    tool: string;
    args: Record<string, unknown>;
    /** ID do pedido de aprovação (`AuthTransaction.id`): liga o que rodou ao pedido que a pessoa aprovou. */
    pedidoId?: string;
    /** ADR-061: onde ficou guardado o resultado inteiro da chamada. */
    resultado?: ReferenciaDoResultado;
    exitCode?: number;
    /** Do pedido (`ContinuationContext.entradaAlterada`), para a tentativa registrar como no passo sem aprovação. */
    entradaAlterada?: string;
    /** ADR-028: a linha da chamada no recibo do objetivo (`ToolResult.execucao`), também quando ela falhou. */
    execucao?: string;
}

/**
 * ADR-047: a falha da ação aprovada, no formato que `GoalOrchestrator.resumeFromAuth` recebe — `undefined` quando ela deu
 * certo. Um lugar só para os dois caminhos de aprovação (botão do canal e texto na conversa).
 */
export function falhaDaAcaoAprovada(result: Pick<WorkflowStepResult, 'success' | 'error' | 'argumentosRecusados'>): { error: string; argumentosRecusados?: true } | undefined {
    if (result.success) return undefined;
    return {
        error: result.error ?? '(a ação aprovada falhou sem mensagem de erro)',
        ...(result.argumentosRecusados ? { argumentosRecusados: true as const } : {}),
    };
}

/** Resposta a um clique ou "sim" que chega quando o pedido não está mais aberto. Fala só da resposta: a ação pode ter rodado antes. */
export const MENSAGEM_PEDIDO_FECHADO = '⚠️ Este pedido de aprovação não está mais aberto: já foi respondido, o prazo venceu ou a tarefa foi encerrada. '
    + 'Esta resposta não executou nada. Se ainda quiser a ação, faça o pedido de novo.';

/** Cancelamento de um objetivo com a ação aprovada já começada (ou talvez começada): ela é interrompida, e o que já fez fica. */
export const MENSAGEM_TAREFA_CANCELADA = '⏹ Tarefa cancelada. Se a ação aprovada já tinha começado, ela recebeu a ordem de parar. O que ela já fez não é desfeito, e nada mais será feito depois dela.';

/** `/cancelar` com uma ação aprovada rodando fora de um objetivo. */
export const MENSAGEM_ACAO_APROVADA_RODANDO = '⏹ A ação que você aprovou já tinha começado e recebeu a ordem de parar. O que ela já fez não é desfeito. Quando ela parar, eu aviso nesta conversa.';

/** A ação aprovada acabou depois de o pedido dela ter sido cancelado. */
export const mensagemDaAcaoCancelada = (terminou: boolean): string =>
    `⏹ A ação aprovada ${terminou ? 'terminou antes de parar' : 'parou'}, e o pedido dela já tinha sido encerrado: nada mais será feito.`;

/** Aprovação ou recusa curta escrita no lugar do botão; `undefined` = a mensagem é outra coisa. */
export function decisaoEscrita(message: string): 'approved' | 'rejected' | undefined {
    const userText = message.trim();
    // "(?!\w)" no lugar do "\b" final: achado em auditoria (07/07/2026) — "tá" (confirmação
    // informal muito comum em pt-BR: "tá", "tá!", "tá bom") termina em "á" (acentuado); "\b"
    // no JS (sem flag "u") nunca fecha depois de acento seguido de espaço/pontuação/fim de
    // string, então "tá"/"tá!" sozinhos NUNCA eram reconhecidos como aprovação — o goal
    // ficava travado em 'blocked' esperando uma confirmação mais "clara" que já tinha sido
    // dada. Mesma classe de bug já corrigida em GoalExtractor.ts/AgentLoop.ts/
    // memory_write.ts nesta sessão.
    const isShortApproval = userText.length < 80 &&
        /^(sim|pode|pode\s+fazer|ok|fa[cç]a|faz|confirmo|aprovado|autorizo|pode\s+ir|pode\s+executar|yes|go|proceed|confirm|tá|ta\s+bom|beleza|claro|certo|execute|executar|confirmar)(?!\w)/i
            .test(userText);
    const isShortRejection = userText.length < 80 &&
        /^(não|nao|no\b|cancela|cancelar|para|stop|recusa|aborta|abortar|negativo)(?!\w)/i
            .test(userText);
    return isShortApproval ? 'approved' : isShortRejection ? 'rejected' : undefined;
}

/**
 * A mensagem inteira é uma palavra de aprovação ou recusa. Só letras: `decisaoEscrita` olha o começo, e uma senha também pode
 * começar com "go" ou "ok".
 */
export function ehSoUmaDecisao(texto: string): boolean {
    return /^\p{L}+$/u.test(texto) && decisaoEscrita(texto) !== undefined;
}

/**
 * Com o pedido já fechado, só uma resposta de até duas palavras ("sim", "pode fazer") é tratada como resposta a ele. "Faz um
 * resumo do arquivo" também começa como um "sim", mas é uma mensagem nova e segue o caminho dela.
 */
export function soRespondeAoPedido(texto: string): boolean {
    return texto.trim().split(/\s+/).length <= 2;
}

/** Callback registrado pelo AgentController nos adapters de canal */
export type WorkflowCallbackFn = (
    userId: string,
    txnId: string,
    decision: AuthDecision,
    rawCtx: unknown
) => Promise<void>;
