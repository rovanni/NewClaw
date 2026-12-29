import { ResponseOption } from '../channels/ChannelAdapter';
import type { ReferenciaDoResultado } from '../shared/domainTypes';
import { comecoEFim } from '../shared/orcamentoDeTexto';
import { EvidenceItem, GroundingState, ClaimVerdict } from './ObserverValidator';

/** Duck-type para ferramentas que suportam injeção de contexto de canal */
export interface ContextAwareTool {
    /** `userId` identifica a conversa (`canal:usuário`, ADR-045); ferramentas que não precisam dele o ignoram. */
    setContext(chatId: string, channel?: string, userId?: string): void;
}

export interface ToolResult {
    success: boolean;
    output: string;
    error?: string;
    /**
     * Artefatos que a tool declarou/confirmou ter produzido (write: o próprio path escrito;
     * exec_command: linhas ARTIFACT: verificadas contra o disco — ver planning/artifactContract.ts).
     * Propagado para GoalAttempt.producedArtifactPaths pelo GoalExecutionLoop.
     */
    artifactPaths?: string[];
    /**
     * Código de saída do processo, quando a tool invoca um processo externo (exec_command; ssh_exec quando
     * termina bem). Dado estruturado — GoalEvaluator usa isso antes de qualquer regex sobre
     * `error`/`output`: exit code 127 é convenção POSIX garantida pelo shell para "comando não
     * encontrado", independente do idioma da mensagem que o SO produziu.
     */
    exitCode?: number;
    /**
     * Status HTTP da resposta, quando a tool fez uma requisição e recebeu resposta (hoje só api_request). Dado
     * estruturado, como `exitCode`: quem precisa do status (ADR-056, fonte das responsabilidades) lê daqui, não do texto
     * do erro. Ausente quando não houve resposta (rede, DNS, tempo).
     */
    statusHttp?: number;
    /**
     * A chamada passou do teto pedido (`timeout` da `api_request` ou do `exec_command`) e foi interrompida sem resposta.
     * Dado estruturado, como `exitCode`: quem classifica a falha (ADR-056, seção 8) lê daqui, nunca do texto do erro.
     */
    prazoEsgotado?: true;
    /**
     * Código do erro de rede quando a requisição não recebeu resposta (`ECONNREFUSED`, `ENOTFOUND`, `ECONNRESET`...).
     * Hoje só a `api_request`. Ausente quando houve resposta (veja `statusHttp`) ou quando o erro não trouxe código.
     */
    erroDeRede?: string;
    /**
     * ADR-047: o despacho recusou os argumentos pelo esquema (`validateToolArgs`) e `tool.execute()` NÃO foi chamado.
     * Fato estruturado do despacho, como `exitCode`: quem lê decide por ele, nunca pela frase "Nada foi feito" do texto.
     * Uma recusa não é evidência sobre a ferramenta — não conta como falha dela (`ReflectionMemory`, `StrategyDiversityGuard`).
     */
    argumentosRecusados?: true;
    /**
     * ADR-025: o comando NÃO terminou — segue rodando em segundo plano com este número (exec_command com `acompanhar`).
     * Não é sucesso nem falha do comando; é o estado dele agora.
     */
    processoEmAndamento?: number;
    /**
     * Fatos sobre a entrega — a terceira categoria do contrato (`ADR-007`), ao lado do conteúdo
     * (`output`) e do status operacional (log).
     *
     * **Critério de admissão:** um fato aqui muda o entendimento do usuário sobre *o que foi feito
     * com o conteúdo dele ou para onde ele foi* — custódia, localidade, fidelidade. Nunca sobre *se*
     * a operação deu certo. "Sintetizado por um serviço de terceiros" entra; "enviado com sucesso",
     * "pulado por debounce", tempo de upload e tamanho do arquivo continuam sendo log.
     *
     * O texto aqui é **fato para o LLM verbalizar**, não frase pronta para o usuário: quem redige é
     * o modelo, no idioma da conversa. Preencher este campo faz a ferramenta **não encerrar o
     * turno** (ver `ToolRegistry.endsTurn`), justamente para que exista um LLM depois.
     */
    deliveryFacts?: string[];
    /**
     * ADR-028: o que esta chamada mudou nos dados do usuário, numa linha que ele entende (nomes, não ids). Escrito pela
     * tool no instante da mudança — depois de apagar, só ela ainda sabia o nome do que apagou. Ausente em leitura.
     * Vai para o trace e para a lista "o que foi alterado neste turno", que chega ao usuário mesmo quando o juiz
     * bloqueia a resposta (antes, as mudanças sumiam junto com ela — produção, 23/10/2026).
     */
    alteracao?: string;
    /**
     * ADR-028 (emenda de 26/12/2026): o que esta chamada rodou e pode ter mudado alguma coisa que o NewClaw não observa (comando,
     * chamada a um serviço, clique numa página, arquivo gravado), numa linha. Escrito pela ferramenta, só quando a chamada de fato
     * rodou, inclusive se falhou ou foi interrompida. Diz o que rodou, nunca o efeito. Ausente em leitura e no que foi recusado.
     */
    execucao?: string;
    /**
     * ADR-061: o texto que o `output` teria sem o corte da ferramenta. Preenchido por quem corta (ou por quem foi interrompida
     * e só tem uma parte), e só vive até a fronteira das ferramentas (`comSegredos`), que o guarda e o troca por `resultado`.
     */
    textoInteiro?: {
        texto: string;
        /** A própria ferramenta não recebeu tudo (comando interrompido). */
        incompleto?: true;
        /** O `output` já diz como ler o resto: a fronteira não acrescenta outra instrução. */
        jaDizComoContinuar?: true;
    };
    /** ADR-061: onde ficou guardado o resultado inteiro desta chamada. Escrito pela fronteira das ferramentas. */
    resultado?: ReferenciaDoResultado;
}

/**
 * O que o modelo vê de um resultado de tool: o conteúdo, mais os fatos sobre a entrega quando
 * houver (`ADR-007`).
 *
 * Ponto único de propósito. Os três lugares que devolvem resultado de tool ao contexto do modelo
 * usavam `result.output` direto; anexar os fatos em cada um deles seria a mesma regra copiada três
 * vezes — o defeito que a Sprint 025 acabou de remover da lista de ferramentas terminais.
 *
 * O fato é concatenado ao texto porque é assim que ele chega à camada que sabe verbalizá-lo. Ele
 * NUNCA vai para o `output` da tool: ali mora só o conteúdo entregue
 * (`FERRAMENTAS_DE_ENTREGA.md` §4), que pode virar resposta final sem passar por LLM nenhum.
 */
export function toolResultForModel(result: ToolResult): string {
    const conteudo = result.success ? comFimDoComando(result.output, result.exitCode) : result.output;
    if (!result.deliveryFacts || result.deliveryFacts.length === 0) return conteudo;
    return [conteudo, ...result.deliveryFacts].join('\n\n');
}

/**
 * O fim de um comando que deu certo, na mesma forma do que falha. Sem ele, só a falha tinha código: o agente escrevia "terminou
 * sem erro" por suposição, e o juiz, com razão, dizia que nada confirmava (teste real com modelo local, 24/12/2026).
 */
export function fimDoComando(exitCode: number | undefined): string {
    return exitCode === 0 ? '[exit code: 0]' : '';
}

/** Para quem mostra o resultado a um modelo. `entradaAlterada`: o fato que a tentativa registrou sobre o que ela usou. Quem usa a saída como dado (JSON, argumento de outro passo) lê o `output`. */
export function comFimDoComando(texto: string, exitCode: number | undefined, entradaAlterada?: string): string {
    return [texto, fimDoComando(exitCode), entradaAlterada ? `[${entradaAlterada}]` : ''].filter(Boolean).join('\n');
}

/** O registro de um resultado no rastro do turno: a mesma forma para todo despacho. */
export function resultadoNoRastro(tool: string, r: ToolResult): Record<string, unknown> {
    return {
        tool, success: r.success, output: r.output, error: r.error,
        ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
        ...(r.resultado ? { resultado: r.resultado } : {}),
        ...(r.deliveryFacts?.length ? { deliveryFacts: r.deliveryFacts } : {}),
        ...(r.alteracao ? { alteracao: r.alteracao } : {}),
        ...(r.execucao ? { execucao: r.execucao } : {}),
        ...(r.argumentosRecusados ? { argumentosRecusados: true } : {}),
    };
}

const COMECO_DA_LEITURA = 'use read_document com filename="';

/** O texto manda ler o resto de um resultado guardado: quem o recebe precisa ter o `read_document` à mão. */
export function mandaLerResultado(texto: string): boolean {
    return texto.includes(`${COMECO_DA_LEITURA}resultado:`);
}

/** ADR-061: como o agente lê um resultado guardado. Fonte única da frase: a nota do corte, o erro cortado e o texto da etapa. */
export function comoLerOResultado(r: Pick<ReferenciaDoResultado, 'id'>): string {
    return `para ler o resto sem repetir a chamada, ${COMECO_DA_LEITURA}${r.id}" e procurar="<texto>" (só as linhas que o contêm), sem="<texto>" (só as linhas que não o contêm) ou start_char=<posição>`;
}

/**
 * O aviso que vem DEPOIS de um trecho: quanto falta ver e como ler. Fonte única da saída cortada, da ação repetida e dos
 * passos anteriores. Nos testes com modelos locais (24/12/2026), com o aviso só no cabeçalho, vários responderam sobre o texto
 * inteiro ("todas as notas estão pagas") tendo visto 16 mil de 351 mil caracteres.
 */
export function avisoDoTrecho(mostrados: number, r: ReferenciaDoResultado): string {
    // Tudo o que há guardado já está à mostra: não há o que ler, mas o que a ferramenta não entregou continua desconhecido.
    if (mostrados >= r.tamanho && !r.completo) return '[o resultado acima está INCOMPLETO: a ferramenta foi interrompida, só alcançou uma parte ou devolveu mais do que se guarda; sobre o que falta não dá para afirmar nada]';
    // Ocultar credenciais pode encurtar o que ficou guardado: os números só valem quando mostram a diferença.
    const quanto = mostrados < r.tamanho ? `${mostrados} de ${r.tamanho} caracteres` : 'um trecho';
    return `[acima há só ${quanto}; o que ficou de fora você ainda não viu, e sobre ele não dá para afirmar nada. `
        + `${r.completo ? 'O resultado inteiro está guardado' : 'O resultado está guardado, mas INCOMPLETO'}: ${comoLerOResultado(r)}]`;
}

/** Teto do texto de erro devolvido ao modelo — limite de tamanho do prompt, declarado quando corta. */
export const LIMITE_DO_ERRO_PARA_O_MODELO = 1500;

/**
 * O motivo de uma falha de ferramenta, como o modelo o recebe no `[FALHA]`. Fonte única dos caminhos nativo e json_action do
 * AgentLoop. O corte (se houver) é declarado com os números — antes era `.slice(0, 300)` em silêncio: validação real
 * (21/10/2026), o `memory_write` devolveu as duas saídas possíveis depois do trecho do nó parecido, o modelo recebeu só os
 * 300 primeiros caracteres, repetiu a mesma chamada duas vezes e desistiu. Ficam o começo e o FIM: num comando, o erro e o
 * código de saída vêm por último, e só o começo os escondia (ADR-061).
 */
export function motivoDaFalhaParaOModelo(result: ToolResult): string {
    const texto = (result.error ?? result.output ?? '').trim();
    if (!texto) return 'sem detalhes do erro retornados pela ferramenta';
    if (texto.length <= LIMITE_DO_ERRO_PARA_O_MODELO) return texto;
    const ondeEsta = result.resultado ? `; ${comoLerOResultado(result.resultado)}` : '';
    return `${comecoEFim(texto, LIMITE_DO_ERRO_PARA_O_MODELO)}\n[… erro cortado pelo sistema: começo e fim, ${LIMITE_DO_ERRO_PARA_O_MODELO} de ${texto.length} caracteres${ondeEsta}]`;
}

export interface ToolExecutor {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    /** ARCH-015 (RFC S20, Impl S26): texto curto explicando args obrigatórios/condicionais para
     *  a seção "REFERÊNCIA DE ARGS OBRIGATÓRIOS" do prompt do Planner (GoalPlanner.ts,
     *  buildRequiredArgsReference()). Ausente = tool não aparece nessa seção (schema
     *  autoexplicativo). Co-localizado no arquivo da tool em vez de um bloco solto em
     *  GoalPlanner.ts — um maintainer adicionando/mudando um arg obrigatório está com o código
     *  na tela e é mais provável de lembrar de atualizar. Escopo deliberadamente reduzido:
     *  só texto de prompt, não valida nada — ver RFC_ARCH-015_SchemaGeneratedRequiredArgs.md
     *  para por que a metade de validação (detectMissingRequiredArgs) não foi aprovada. */
    requiredArgsHint?: string;
    /** ADR-028: esta chamada apaga dado do usuário? Devolve o que seria apagado, nas palavras dela, para o pedido de
     *  confirmação — ou `null` quando não apaga nada. Vale em TODOS os modos (decisão da operadora): quem consome é
     *  `ToolRegistry.requiresAuthorization()`. Co-localizado na tool porque só ela sabe o que a chamada remove. */
    confirmacaoDoDono?(args: Record<string, unknown>): ConfirmacaoDoDono | null;
    /** ADR-019 (S463): ferramenta que GUARDA o que recebe (memória) fica com o marcador <SEGREDO:nome>, não com o valor —
     *  o marcador guardado é trocado pelo valor quando for usado numa ferramenta que executa. Sem isto, "anote a senha"
     *  gravava o valor em claro em `memory_nodes`, no índice FTS e em `memory_index` (teste real de 29/10/2026). */
    guardaOMarcador?: true;
    /** Argumentos que podem ser segredo sem parecer (o que se digita num campo): em todo registro vai uma marca no lugar (`semSigilosos`). */
    argumentosSigilosos?: readonly string[];
    execute(args: Record<string, unknown>): Promise<ToolResult>;
}

/** ADR-028: o que uma chamada apagaria, mostrado no pedido de confirmação. */
export interface ConfirmacaoDoDono {
    acao: string;
    detalhes: string[];
}

export interface LoopMetrics {
    timestamp: number;
    responseTimeMs: number;
    status: 'success' | 'timeout' | 'error' | 'cancelled';
    provider: string;
    model: string;
    promptTokens: number;
    completionTokens: number;
    promptCharCount: number;
    estimatedTokens: number;
    timeoutUsedMs: number;
    didTimeout: boolean;
}

/**
 * ARCH-024: bus privado de callbacks de rastreamento de entrega entre GoalExecutionLoop e
 * AgentLoop, isolado do restante de ChannelContext (identidade real do canal). Ver
 * docs/refatoracao-arquitetural-2026/RFC_ARCH-024_DeliveryTrackingContext.md — RFC aprovada em
 * S19/S23 depois de constatar que os 4 campos abaixo eram construídos/consumidos por um único
 * par de sites (GoalExecutionLoop produz, AgentLoop consome), sem relação com a identidade de
 * canal representada pelos demais campos de ChannelContext.
 */
export interface DeliveryTrackingContext {
    /** FIX C: quando presente, send_document no AgentLoop é adiado (não enviado imediatamente) */
    deferSendDocument?: (args: Record<string, unknown>) => void;
    /** UX Fase 3.2: quando presente (em goals), send_audio no AgentLoop é adiado até achieved=true */
    deferSendAudio?: (args: Record<string, unknown>) => void;
    /** P3-DEDUP: verifica se um artefato já foi registrado para deferral nesta execução */
    isDeferredArtifact?: (filePath: string) => boolean;
    /** CORREÇÃO 1: callback acionado pelo DELIVERY-GUARD do AgentLoop quando entrega um artefato
     *  diretamente (sem passar pelo deferSendDocument). Permite que GoalExecutionLoop atualize
     *  sentArtifacts antes que o ciclo seja avaliado pelo SemanticValidator, evitando reentregas
     *  redundantes mesmo quando outcome é downgraded para 'partial'. */
    onArtifactDelivered?: (filePath: string) => void;
    /** Verifica se send_audio já entregou áudio nesta execução de goal. send_audio não tem
     *  file_path estável (cada chamada gera um mp3/ogg temporário com timestamp único), então
     *  não pode reusar o dedup por path de onArtifactDelivered/isDeferredArtifact — precisa de
     *  checagem própria. Sem isso, um replan por mismatch semântico que re-executa um step
     *  "agentloop" já bem-sucedido reexecuta send_audio de novo, gerando e enviando áudio
     *  duplicado ao usuário a cada tentativa (evidência: 2026-07-05, goal_1783269002590_inaml —
     *  4 áudios enviados em sequência pelo mesmo pedido). */
    isAudioAlreadySent?: () => boolean;
}

/** ADR-005 §9: uma chamada que a pessoa já aprovou nesta etapa do objetivo, que deu certo e cujo resultado ainda vale. */
export interface AcaoJaExecutada {
    /** `computeToolInputKey` da chamada: a mesma identidade do TOOL-DEDUP do turno. */
    inputKey: string;
    tool: string;
    output: string;
    /** `output` não é a saída inteira. */
    soTrecho: boolean;
    /** Onde a inteira ficou guardada (ADR-061). */
    resultado?: ReferenciaDoResultado;
    executadaEm: number;
    pedidoId?: string;
    /**
     * Já foi aprovada de novo e devolveu a mesma saída. Daí em diante, só arquivo gravado a invalida: outro comando que
     * "pode ter mudado" algo já se mostrou insuficiente, e aceitá-lo de novo deixaria dois comandos se alternarem sem fim.
     */
    repetiuIgual: boolean;
}

/** O que o modelo recebe no lugar de um novo pedido: o resultado que ele já tem, com a hora em que foi obtido. */
export function textoDaAcaoJaExecutada(a: AcaoJaExecutada): string {
    const d = new Date(a.executadaEm);
    return `[JÁ EXECUTADO NESTE OBJETIVO] Esta mesma chamada de "${a.tool}" já foi aprovada e executada com sucesso ${a.repetiuIgual ? 'mais de uma vez, com a mesma saída, a última ' : ''}em ${d.toLocaleDateString('pt-BR')} às ${d.toLocaleTimeString('pt-BR', { hour12: false })}${a.repetiuIgual ? '. Nenhum arquivo foi gravado desde então' : ', e nada registrado depois dela pode ter mudado o resultado'}. Ela não rodou de novo e a pessoa não foi consultada outra vez. Use este resultado para terminar a tarefa.`
        + `${a.soTrecho && !a.resultado ? ` Ficaram guardados só os primeiros ${a.output.length} caracteres.` : ''}\n\nResultado:\n${a.output || '(sem saída)'}`
        + (a.soTrecho && a.resultado ? `\n${avisoDoTrecho(a.output.length, a.resultado)}` : '');
}

export interface ChannelContext {
    channel: string;
    chatId: string;
    userId?: string;
    metadata?: Record<string, unknown>;
    correlationId?: string;
    /**
     * Janela pequena e recente de turnos REAIS (role user/assistant, sem tool_call/tool_result/
     * checkpoint) da MESMA sessão, sem incluir a mensagem atual — usada por
     * UnifiedIntentRouter.route() para classificar mensagens curtas/elípticas ("continue",
     * "isso", "faça") considerando o que o assistente acabou de perguntar/propor, em vez de
     * classificar a mensagem isolada. Ver SessionKeyFactory/MessageBus para a origem do dado —
     * não é uma infraestrutura nova, reusa o mesmo slice já computado pra GoalExtractor
     * (microauditoria de continuidade conversacional, 08/07/2026).
     */
    recentMessages?: Array<{ role: string; content: string }>;
    /** ARCH-024: bus de callbacks de rastreamento de entrega — ver DeliveryTrackingContext acima. */
    deliveryTracking?: DeliveryTrackingContext;
    /**
     * ADR-010 (C1, barreira de groundedness) — evidência REAL de steps ANTERIORES do MESMO goal
     * (mesma planGeneration), extraída de `goal.attempts` (result='success') por
     * `GoalExecutionLoop.dispatchAgentloopStep()`. `AgentLoop.commitResponse()` mescla isto ao
     * `ExecutionTrace` do turno atual antes de chamar `ObserverValidator.validateGrounding()`.
     *
     * Sem isto, o juiz de groundedness só enxerga o `ExecutionTrace` do turno/ciclo ATUAL — mas o
     * GoalPlanner explicitamente instrui steps a reaproveitarem um fato já obtido num step
     * anterior (ex.: "multiplicando o preço em USD (2.69) pela cotação do dólar obtida no
     * step_1") em vez de re-consultar a ferramenta à toa (decisão legítima de custo, autoridade
     * do Planner). Sem visibilidade sobre esse fato, o juiz classifica a afirmação como
     * NOT_EVALUABLE e bloqueia a resposta, mesmo quando o valor reaproveitado é real e correto.
     *
     * Achado real (17/08/2026, goal_1786990038154_2uh8m, "Qual o valor do river em reais?"): 4
     * replans, 12 ciclos, ~280s, TODOS bloqueados por este motivo — inclusive quando a afirmação
     * rejeitada ("Preço atual da River (RIVER): US$ 2,69") era exatamente o valor correto,
     * confirmado por uma consulta bem-sucedida poucos minutos antes na mesma conversa.
     *
     * Nunca inventado: só entra aqui o que já está persistido como `GoalAttempt.result==='success'`
     * — mesma fonte de verdade que `resolveArtifactPathFromEvidence()` já usa para corrigir
     * `file_path` de entregas diferidas (planning/artifactContract.ts).
     */
    priorStepEvidence?: EvidenceItem[];
    /**
     * ADR-005 §9: a pausa para aprovação encerra o turno, e a etapa recomeça sem a memória das chamadas que já fez
     * (`usedToolInputs`). Esta lista devolve essa memória para as chamadas aprovadas: repetir uma delas recebe o resultado
     * guardado, não vira novo pedido. Montada por `GoalExecutionLoop.dispatchAgentloopStep`. Ausente = fora de objetivo.
     */
    acoesJaAprovadas?: AcaoJaExecutada[];
    /**
     * ADR-021: ferramentas que o agente já carregou (meta-ferramenta `carregar_ferramenta`) neste goal — continuam na lista dos
     * passos seguintes ("carregada fica carregada"). O GoalExecutionLoop mantém o mesmo Set em todos os passos do goal.
     */
    ferramentasCarregadas?: Set<string>;
    /**
     * ADR-059, incremento 4: nomes das skills que o planejador escolheu para o plano vigente deste goal. O texto delas entra no
     * passo junto com a lista de títulos, sem nova escolha. Ausente ou vazio = nenhuma (fora de goal, sempre ausente).
     */
    skillsDoObjetivo?: string[];
    /**
     * ADR-056, RD-4 (seção 10, itens 3 e 4): as únicas ferramentas que ESTE turno vê e executa. Ausente = sem filtro (o turno do
     * dono, como sempre). Lista vazia = nenhuma: o turno de nível 2 de uma responsabilidade com escopo "avisar". O filtro vale
     * na lista do turno, no catálogo da ADR-021, no `carregar_ferramenta` e em todo caminho de execução (nativo, protocolo
     * JSON, entrega, atalho do roteador e retentativa): o modelo que pede uma ferramenta de fora recebe a recusa, nunca o efeito.
     */
    ferramentasPermitidas?: readonly string[];
    /**
     * Só observabilidade (`[GROUNDING-TRACE]`, S-E/issue 048): a qual goal/step este turno pertence.
     * Nenhuma decisão lê isto — existe para o log do juiz de grounding poder dizer QUAL passo do
     * plano produziu o texto avaliado, sem o AgentLoop precisar conhecer a semântica de goals.
     */
    goalTrace?: {
        goalId: string; stepId: string; stepDescription?: string; planGeneration?: number; userRequest?: string;
        /** E3/E4 (18/12/2026): a saída deste passo é a resposta que o usuário lê (só entregas depois dele no plano). */
        respostaFinal?: boolean;
    };
    /**
     * ADR-050: anota no registro dos turnos em andamento o arquivo que o turno deixou pronto (entrega adiada para o fim do
     * objetivo) ou já entregou. Se um reinício cortar o turno, a retomada recebe isso como fato e entrega em vez de refazer
     * (VPS, 10/12/2026 19:18: vídeo pronto perdido). Ausente: turno sem registro (teste, agendador).
     */
    registroDoTurno?: { arquivoPronto(caminho: string): void; arquivoEntregue(caminho: string): void };
    /**
     * Etapa de objetivo: remonta o pedido para caber em `caracteres`, cortando (com aviso) só os resultados anteriores. O AgentLoop
     * chama depois de saber o modelo do turno e quanto o resto do contexto ocupa. Sem isto a etapa era montada até o limite
     * em que o agente para, sem contar as instruções, as ferramentas e a conversa. Ausente: vale o texto do pedido como veio.
     */
    pedidoNoTamanho?: (caracteres: number, origem: string) => string;
}

export interface AgentLoopConfig {
    languageDirective: string;
    systemPrompt: string;
    modelRouter?: {
        chat?: string;
        code?: string;
        vision?: string;
        light?: string;
        analysis?: string;
        execution?: string;
        visionServer?: string;
    };
}

export interface ProcessedResult {
    text: string;
    options?: ResponseOption[];
    /** ADR-033: resultado de um objetivo que terminou (estado e etapas), para o contrato público do turno. */
    resultado?: import('../shared/contratoDoTurno').ResultadoDaTarefa;
    /**
     * true quando este resultado NÃO é uma resposta real — é o guard de `activeTurns` recusando
     * um turno concorrente para a mesma conversa (S224). Sinal estruturado, não para o chamador
     * inferir a rejeição comparando o texto de `text` (isso seria uma heurística de string sobre
     * prosa, exatamente o que ADR-011 e a regra "determinismo valida / LLM interpreta" proíbem).
     */
    concurrentTurnRejected?: boolean;
    /**
     * Presente quando a barreira de groundedness (ADR-010 C1) NÃO autorizou a entrega e `text` é a
     * mensagem fixa de bloqueio, não a resposta (issue 049). Mesmo motivo de `concurrentTurnRejected`:
     * o chamador que tem política de recuperação (num goal, o `GoalExecutionLoop` — ADR-010 §10)
     * recebe o estado do juiz como fato, em vez de um segundo avaliador ter de interpretar a prosa.
     */
    groundingBlock?: GroundingBlock;
    /**
     * Presente quando o turno terminou porque o provedor de LLM não respondeu (timeout ou erro, depois
     * de toda a cadeia de fallback) e `text` é a mensagem fixa de indisponibilidade, não uma resposta
     * (issue 053). Mesmo motivo de `groundingBlock`: num goal essa frase virava o output do step.
     */
    providerFailure?: ProviderFailure;
    /**
     * O turno terminou sem cumprir o pedido, e `text` só explica isso (S599). `sem_execucao`: a resposta afirmava uma ação e
     * nenhuma ferramenta foi pedida — refazer o turno não repete efeito. `sem_resposta`: as ferramentas rodaram, mas o modelo não
     * escreveu a resposta.
     */
    naoConcluido?: 'sem_execucao' | 'sem_resposta';
}

/** O provedor de LLM não respondeu ao turno (issue 053). */
export interface ProviderFailure {
    status: 'timeout' | 'error';
    /** `fallbackReason` do ProviderFactory, quando houver (ex.: 'unavailable', 'timeout', 'error'). */
    reason?: string;
}

/** Veredito do juiz de groundedness que bloqueou a entrega (issue 049). */
export interface GroundingBlock {
    state: Exclude<GroundingState, 'VALIDATED' | 'NOT_APPLICABLE'>;
    /** Afirmações que o juiz não confirmou. Sempre vazio em UNVALIDATED (o juiz não concluiu). */
    /** `trecho`: o texto literal da fonte citado pelo juiz — o valor que a fonte mostra, para a correção dirigida. */
    unconfirmedClaims: Array<{ claim: string; verdict: Exclude<ClaimVerdict, 'SUPPORTED'>; trecho?: string }>;
}
