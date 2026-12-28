/**
 * GoalExtractor — Classifica se uma mensagem representa um Goal ou conversa simples.
 *
 * Dois estágios para minimizar overhead:
 *   1. Heurística determinística (zero latência) — detecta sinais claros de goal
 *   2. Classificação LLM (apenas quando heurística é inconclusiva)
 *
 * Um Goal é uma solicitação que requer execução de múltiplos passos com tools.
 * Conversas simples, perguntas factuais e saudações nunca viram goals.
 */

import { createLogger } from '../shared/AppLogger';
import { ProviderFactory, LLMMessage } from '../core/ProviderFactory';
import { GoalClassification } from './GoalTypes';
import { GOAL_LIMITS } from './GoalLimits';
import { ChannelContext } from './agentLoopTypes';
import { ContextBuilder } from './ContextBuilder';

const log = createLogger('GoalExtractor');

// P0.4 estabeleceu o princípio certo — uma resposta binária não justifica os 45s de uma
// validação — mas o expressava como um número fixo (15s), o que embute uma suposição sobre a
// velocidade do hardware de quem roda. Medido em 03/08/2026: o mesmo classificador leva 1,3s
// num modelo de nuvem e 18s num .gguf local, e com o segundo os 15s abortavam em TODO turno.
// O princípio virou o perfil 'classificacao' em shared/auxTimeout.ts; o número agora é medido.

// ── Heurísticas determinísticas ───────────────────────────────────────────────

/** Padrões que indicam claramente um goal (sem LLM) */
const GOAL_SIGNALS: RegExp[] = [
    // Verbos de ação + objeto
    /\b(resumir?|analis[ae]|cri[ae]|faz?er?|execut[ae]|instala[r]?|baixa[r]?|convert[ae]|processa[r]?)\b/i,
    /\b(edita[r]?|modific[ae]|atualiz[ae]|renomeia[r]?|mover?|copi[ae]|deleta[r]?|remov[ae])\b/i,
    /\b(busca[r]?|pesquisa[r]?|encontra[r]?|verifica[r]?|checa[r]?|testa[r]?|valida[r]?)\b/i,
    /\b(gera[r]?|produ[zs]|extraia?|compila[r]?|constri?u|deploiar?|publicar?)\b/i,
    // Referência a arquivo/documento
    /\b(esse|este|aquele?|o)\s+(pdf|arquivo|documento|c[oó]digo|script|log|relat[oó]rio)\b/i,
    // Estruturas "faça X para mim" / "preciso que você X"
    // "(?!\w)" no lugar do "\b" final: "voc[eê]" pode terminar em "ê" (acentuado), e "\b" no JS
    // (sem flag "u") não reconhece acentos como \w — a transição \w→\W exigida por "\b" nunca
    // ocorre quando "você" é seguida de espaço/pontuação/fim de string (o caso comum), então
    // "preciso que você"/"quero que você" nunca casavam. Mesma classe de bug já documentada em
    // memory_write.ts/PromptComposer.ts/contentStubPatterns.ts nesta base de código.
    /\b(para\s+mim|preciso\s+que\s+voc[eê]|quero\s+que\s+voc[eê]|pode\s+(fazer|criar|executar))(?!\w)/i,
    // Tarefas de desenvolvimento
    /\b(implementa[r]?|refatora[r]?|depur[ae]|corrig[ei]|fix[ae]|adiciona[r]?)\b/i,
    // Operações de sistema
    /\b(inicia[r]?|para[r]?|reinicia[r]?|configur[ae]|instala[r]?|desinsta[l])\b/i,
    // Relatório de erro técnico com código ou caminho específico — sempre é um goal claro,
    // nunca ambíguo: o erro já identifica o problema e não precisa de clarificação.
    /\b(ERR_[A-Z_]+|ENOENT|EACCES|failed to load|net::|SyntaxError|ReferenceError|TypeError)\b/i,
    /\b(está com (vários |muitos )?erros?|deu erro|erro na linha|exception:|traceback)\b/i,
];

/**
 * Frases que são sempre goals NÃO-AMBÍGUOS porque existe uma tool específica
 * que as resolve sem precisar de critérios adicionais do usuário.
 * Curto-circuita o LLM — nenhuma clarificação deve ser pedida.
 */
const UNAMBIGUOUS_TOOL_PATTERNS: RegExp[] = [
    // organize_workspace / analyze_workspace_groups
    /\b(organiz|reorganiz|arruma)\w*\s+(meu\s+)?(workspace|arquivos|pasta|diret[oó]rio)\b/i,
    /\banalise?\s+(os\s+)?grupos?\s+(do\s+)?(meu\s+)?workspace\b/i,
    /\b(organize?|reorganize?)\s+(my\s+)?workspace\b/i,
];

/**
 * Sinal fraco: pergunta terminada em '?' — só bloqueia quando NÃO há verbo de ação.
 * Mantido como constante separada para comparação por referência em quickClassify:
 * "Busque os dados do river?" tem verbo 'busque' → não deve ser bloqueada.
 */
const TRAILING_QUESTION_SIGNAL = /\?$/;

/** Padrões que indicam CLARAMENTE conversa simples (não goal) */
// "(?!\w)" em vez de "\b" final nas linhas abaixo: várias alternativas terminam em vogal
// acentuada ("olá", "aí", "você", "é") e "\b" no JS (sem flag "u") nunca fecha depois de um
// acento seguido de espaço/pontuação/fim de string — "\bOlá\b" nunca casava um "Olá" sozinho,
// por exemplo. Mesma classe de bug já documentada em memory_write.ts/PromptComposer.ts.
const NOT_GOAL_SIGNALS: RegExp[] = [
    /^(oi|ol[aá]|hey|e a[ií]|tudo\s+bem|bom\s+dia|boa\s+tarde|boa\s+noite)(?!\w)/i,
    /^(o\s+que\s+[eé]|me\s+explica|como\s+funciona|qual\s+[eé]\s+a\s+diferen[cç]a)(?!\w)/i,
    /^(voc[eê]\s+[eé]|quem\s+[eé]\s+voc[eê]|o\s+que\s+voc[eê]\s+pode)(?!\w)/i,
    /^(obrigad[ao]|valeu|vlw|entendi|ok|perfeito|show|[oó]timo)\b/i,
    TRAILING_QUESTION_SIGNAL, // só bloqueia quando não há verbo de ação (ver quickClassify)
    // Dados suplementares sendo fornecidos pelo usuário — não são comandos
    /\bconteúdo\s+programático\b/i,
    /^(turma:|quantidade\s+de\s+alunos:|período:|hor[aá]rio:)/im,
    /^(Excel|Word|PowerPoint|Calc)\s+(Básico|Intermediário|Avançado)\b/im,
    // Mensagens de esclarecimento contextual — o usuário está DESCREVENDO algo, não comandando.
    // Padrão: "X [é/e] um [curso/sistema/projeto] de A, B e C" — definição nominal sem verbo imperativo.
    // Ex: "Assistente de TI e um curso de montagem e manutenção de computadores, instalação de SO..."
    // Mesmo que contenham substantivos de ação (instalação, configuração), são listas descritivas.
    // [\w\s]+ seguido de \s+ separado tinha dois quantificadores adjacentes disputando os
    // mesmos espaços em branco (ambiguidade de partição) — polynomial ReDoS em entrada tipo
    // "muitos espaços/tabs sem 'é' nunca aparecendo" (CodeQL #56). Reescrito como alternância
    // \w+/\s+ sem sobreposição de alfabeto entre quantificadores adjacentes.
    /^[\w]+(?:\s+[\w]+)*\s+[eé]\s+um[a]?\s+(curso|disciplina|módulo|treinamento|programa|sistema|projeto|aplicativo)\s+(de|sobre|para)\b/i,
    // Correção/ajuste da mensagem anterior sem novo pedido explícito: "Estava me referindo a..."
    /^(estava\s+me\s+referindo|me\s+referia|quis\s+dizer|na\s+verdade\s+(é|eu)|só\s+queria|era\s+(sobre|para))(?!\w)/i,
    // Confirmação ou reconhecimento sem novo objetivo
    // sim\s*,?\s* tinha dois \s* adjacentes ao redor de uma vírgula opcional — mesma ambiguidade
    // de partição do padrão acima, entrada tipo "sim" + muitos espaços sem 'é'/'foi' (CodeQL #56).
    // [\s,]* (um único quantificador sobre espaço-OU-vírgula) é semanticamente equivalente pro
    // uso real e não tem quantificador adjacente pra ambiguidade nenhuma.
    /^(isso|exato|exatamente|correto|é\s+isso|isso\s+mesmo|sim[\s,]*(é|foi))(?!\w)/i,
];

/** O que o classificador recebe do objetivo que pode ser retomado: os fatos e o que ele esperava, que muda a pergunta feita. */
export interface ObjetivoParado { fatos: string; esperava: 'aprovacao' | 'resposta' }

export class GoalExtractor {
    private classifierModel?: string;

    constructor(private readonly providerFactory: ProviderFactory, classifierModel?: string) {
        this.classifierModel = classifierModel;
    }

    /** Atualiza o modelo usado para classificação LLM (chamado quando o dashboard muda a config). */
    setClassifierModel(model: string): void {
        this.classifierModel = model;
    }

    /**
     * Estágio 1: heurística rápida.
     * Retorna null quando inconclusivo (precisa de LLM).
     */
    private quickClassify(message: string): boolean | null {
        const msg = message.trim();

        if (msg.length < GOAL_LIMITS.MIN_GOAL_MESSAGE_LENGTH) return false;

        // Fragmento de lista sem contexto — Telegram cortou uma mensagem grande.
        // Começa com bullet/asterisco e não tem verbo de ação → não é goal autônomo.
        const isListFragment = /^[\*\-•]\s+\w/.test(msg) && msg.split('\n').length <= 15
            && !GOAL_SIGNALS.some(p => p.test(msg));
        if (isListFragment) return false;

        // Relatório de erro técnico com código específico → goal imediato, sem ambiguidade
        const ERROR_REPORT = /\b(ERR_[A-Z_]+|ENOENT|EACCES|failed to load|net::|SyntaxError|ReferenceError|TypeError)\b/i;
        if (ERROR_REPORT.test(msg)) return true;

        // Contar verbos de ação ANTES de verificar NOT_GOAL_SIGNALS.
        // TRAILING_QUESTION_SIGNAL (/\?$/) é condicional: não bloqueia mensagens com verbo
        // de ação explícito — "Busque os dados do river?" tem ação clara e não é pergunta simples.
        let matches = 0;
        for (const pattern of GOAL_SIGNALS) {
            if (pattern.test(msg)) matches++;
        }

        // Sinais negativos: TRAILING_QUESTION_SIGNAL pulado quando há verbo de ação
        for (const pattern of NOT_GOAL_SIGNALS) {
            if (pattern === TRAILING_QUESTION_SIGNAL && matches > 0) continue;
            if (pattern.test(msg)) return false;
        }

        if (matches >= 1) {
            // Guardrail anti-nominal (Sugestão 1): padrões como instala[r]? e configur[ae]
            // disparam para substantivos deverbais ("instalação", "configuração") porque \b em
            // JavaScript é ASCII-only e trata 'ç'/'ã' como não-palavras. Resultado: "instalação"
            // coincide com `instala[r]?` via short-match antes do sufixo nominal.
            // Heurística: se há ≥2 formas nominais (sufixos ção/ões/mento/agem) e nenhum
            // verbo de ação explícito no infinitivo, a mensagem descreve conteúdo — não comanda.
            const nominalCount = (msg.match(/\b\w+(?:ção|ções|mento|mentos|agem|agens)\b/gi) ?? []).length;
            if (nominalCount >= 2 && matches < 3) {
                const actionVerbCount = (msg.match(
                    /\b(criar?|fazer?|gerar?|produzir?|executar?|instalar?|baixar?|converter?|processar?|editar?|modificar?|atualizar?|pesquisar?|verificar?|implementar?|configurar?|adicionar?|remover?|copiar?|mover?|analisar?|resumir?)\b/gi
                ) ?? []).length;
                if (actionVerbCount === 0) {
                    log.debug(`[GoalExtractor] nominal_guardrail: nominals=${nominalCount} action_verbs=0 matches=${matches} → null (LLM)`);
                    return null;
                }
            }
            if (matches >= 2) return true;
            // Mensagem longa com pelo menos 1 sinal positivo → provavelmente goal
            if (msg.length > 50) return true;
        }

        return null; // inconclusivo
    }

    private isConstructionHeuristic(message: string): boolean {
        const msg = message.toLowerCase();
        const keywords = [
            'criar jogo', 'desenvolver jogo', 'construir jogo', 'criar app', 'desenvolver app',
            'criar sistema', 'desenvolver sistema', 'implementar sistema', 'criar site',
            'desenvolver site', 'criar tower defense', 'desenvolver tower defense',
            'construir software', 'desenvolver software', 'escrever código para um',
            'criar um bot', 'desenvolver um bot'
        ];
        return keywords.some(k => msg.includes(k));
    }

    /**
     * Estágio 2: classificação via LLM (apenas quando heurística falhou).
     * Detecta também ambiguidade de intenção para pedir clarificação antes de criar o goal.
     */
    private async llmClassify(
        message: string,
        _context: ChannelContext,
        recentMessages?: Array<{ role: string; content: string }>,
        objetivoParado?: ObjetivoParado,
    ): Promise<GoalClassification> {
        // Informação Completa para Decidir (Sprint V2): a mensagem atual é o OBJETO da classificação — vai inteira
        // (antes: 300 caracteres; o `objective` escrito daqui alimentava replanejamento e revisão de risco). O contexto
        // recente pode ser trecho, mas o corte é declarado ao modelo.
        // Campanha 069 (09/10/2026): o bloco de preferências salvas (injetado pelo GoalOrchestrator) vai INTEIRO — é a
        // fonte que resolve o dado faltante; cortado em 300 chars, preferências sumiam. Reconhecido pelo cabeçalho
        // constante (estrutural), não pelo conteúdo.
        const ehBlocoDePreferencias = (m: { content: string }) => m.content.startsWith(ContextBuilder.CABECALHO_PREFERENCIAS);
        const conversationSnippet = recentMessages && recentMessages.length > 0
            ? '\n\nContexto recente da conversa (últimas mensagens antes desta; cada uma em trecho de até 300 caracteres — o corte é do sistema; o bloco de preferências salvas vai inteiro):\n' +
              recentMessages
                  .map(m => ehBlocoDePreferencias(m)
                      ? `Memória: ${m.content}`
                      : `${m.role === 'assistant' ? 'Assistente' : 'Usuário'}: ${m.content.slice(0, 300)}`)
                  .join('\n') +
              '\n\n'
            : '\n\n';

        // ADR-057, D10: os fatos vão inteiros, num bloco próprio (as mensagens recentes são cortadas). Sem objetivo parado, o
        // pedido ao modelo é o mesmo de sempre.
        const parado = objetivoParado ? {
            bloco: `[OBJETIVO PARADO — uma tarefa desta conversa que parou à espera do usuário e pode continuar]\n${objetivoParado.fatos}\n[FIM DO OBJETIVO PARADO]\n\n`,
            campo: ', "objetivo_parado": "continuar" | "continuar_com_mudanca" | "nao"',
            regra: `
- objetivo_parado: a mensagem atual pede para seguir com o [OBJETIVO PARADO] acima? Veja antes a última mensagem do assistente: se ela trata de outra coisa (por exemplo, oferece continuar uma história) e a mensagem atual responde a ela, é "nao".
${objetivoParado.esperava === 'aprovacao'
                ? `  - "continuar": só pede para seguir com aquela tarefa, ou só concorda com a ação que ela ia fazer (ex.: "pode continuar", "segue de onde parou", "pode fazer", "sim"). Um cumprimento ou uma desculpa junto não é mudança.
  - "continuar_com_mudanca": pede para seguir com ela e, na mesma mensagem, diz algo novo sobre o que falta fazer: outro valor, outro nome, uma conferência antes (ex.: "continua, mas troca o título").`
                : `  - "continuar": pede para seguir com aquela tarefa, sem responder à pergunta que ela fez e sem mudar nada (ex.: "segue de onde parou").
  - "continuar_com_mudanca": responde à pergunta, ou muda ou acrescenta algo. Se a pergunta era se podia seguir, "pode continuar" e "sim" são a resposta a ela.`}
  - "nao": é outro assunto, um pedido novo (mesmo parecido), uma saudação, um agradecimento, ou o usuário não quer mais aquela tarefa. Na dúvida, "nao".`,
        } : { bloco: '', campo: '', regra: '' };

        const prompt = `Classifique a mensagem abaixo em cinco dimensões (e numa sexta, só quando houver o bloco de esclarecimento):
1. É um goal (requer execução de tarefas com ferramentas)?
2. Se for goal, a intenção é AMBÍGUA (não está claro qual arquivo, formato ou ação específica)?
3. É um projeto de construção de software ou desenvolvimento de funcionalidade complexa (ex: criar um jogo, desenvolver um site, implementar um sistema, criar um módulo ou script complexo)?
4. Existe evidência textual EXPLÍCITA do objetivo no texto do usuário, ou o objetivo foi inferido a partir dos dados fornecidos?
5. É uma REFINAMENTO/CLARIFICAÇÃO de um goal recente do contexto (o usuário está complementando ou corrigindo o pedido anterior, sem criar um objetivo completamente novo)?
6. Se a mensagem traz o bloco "[ESCLARECIMENTO — o assistente perguntou: …; o usuário respondeu: …]": a resposta do usuário RESPONDE à pergunta feita?
${conversationSnippet}${parado.bloco}Mensagem atual do usuário (íntegra): "${message}"

Responda APENAS com JSON válido, sem markdown:
{"is_goal": boolean, "confidence": 0.0-1.0, "objective": "descrição se for goal", "required_tools": ["tool1"], "reason": "motivo", "is_ambiguous": boolean, "clarification_question": "pergunta ao usuário se is_ambiguous=true", "is_construction": boolean, "has_explicit_evidence": boolean, "is_refinement": boolean, "responde_ao_esclarecimento": boolean ou null${parado.campo}}

Regras:
- responde_ao_esclarecimento: null quando não há o bloco [ESCLARECIMENTO …]. Com o bloco: true quando a resposta do usuário responde à pergunta (escolhe uma opção, informa o dado pedido, confirma, corrige o pedido); false quando é outra coisa — uma saudação ("oi, tudo bem?"), um agradecimento, um assunto novo ou um pedido diferente.
- is_ambiguous=true SOMENTE quando is_goal=true E a intenção é genuinamente vaga (sem arquivo, sem erro específico)
- is_refinement=true quando: (a) o contexto recente mostra um goal concluído, (b) a mensagem atual é contextual/descritiva sem verbo imperativo novo, e (c) a mensagem complementa o goal anterior em vez de iniciar um objetivo diferente. Neste caso is_goal deve ser false.
- Exemplo is_refinement=true: contexto="gere discurso de encerramento do curso de TI", mensagem="Assistente de TI é um curso de montagem, instalação de SO e redes" — o usuário está descrevendo o curso para contextualizar o pedido anterior, não pedindo algo novo.
- Relatórios de erro técnico com código ou path específico são NUNCA ambíguos: o erro já identifica o problema
- Se o contexto recente mostra que o usuário está respondendo a uma lista de opções ou confirmando uma escolha, is_goal=false
- REGRA CRÍTICA — Follow-up com tópico estabelecido: se o contexto recente da conversa estabelece claramente o tópico (ex: conversa sobre preço de cripto, previsão de tempo, consulta de dados de um ativo), mensagens como "quero dados atuais", "tente novamente", "quero mais informações", "busque agora" NÃO são ambíguas — o assunto já está determinado pelo contexto. is_ambiguous=false nesses casos.
- REGRA CRÍTICA — Preferência salva na memória resolve o dado faltante: se o contexto inclui o bloco "${ContextBuilder.CABECALHO_PREFERENCIAS}" com uma preferência que preenche exatamente o parâmetro que faltaria (ex: cidade padrão, formato preferido), NÃO marque como ambígua — is_ambiguous=false, e inclua o valor resolvido em "objective". Só marque is_ambiguous=true se a memória não cobrir o dado que falta.
- Exemplo: mensagem="envie um áudio com a previsão do tempo para amanhã" (sem cidade) + memória="Sempre que o usuário perguntar sobre previsão do tempo sem informar a cidade, considere Belo Horizonte como padrão" → is_ambiguous=false, objective="previsão do tempo para amanhã em Belo Horizonte, enviada como áudio"
- REGRA CRÍTICA — "objective" usa as palavras do usuário: nomes, marcas, empresas, produtos e termos ficam exatamente como ele escreveu. Não explique, não traduza e não troque um termo por outro que você supõe ser o mesmo; só acrescente o valor que a memória ou a conversa resolveu (como a cidade do exemplo acima).
- Exemplo: mensagem="Me lembra de pagar o mercado pago dia 03/12/2026" → objective="lembrete para pagar o Mercado Pago em 03/12/2026" (Mercado Pago é o nome que o usuário escreveu; nunca "conta do mercado" ou "supermercado")
- Exemplos is_ambiguous=true: "essa versão não consigo editar" (qual arquivo?), "pode corrigir?" (o quê exatamente?)
- Exemplos is_ambiguous=false: "criar apresentação sobre Python com 10 slides", "resumir o PDF que enviei"
- Exemplos is_ambiguous=false (follow-up contextual): contexto mostra conversa sobre preço do token River → mensagem "Quero dados atuais!" — tópico é River, is_ambiguous=false; contexto mostra busca de clima em SP → mensagem "e a previsão?" — tópico é SP, is_ambiguous=false
- Exemplos is_ambiguous=false (workspace): "organize meu workspace", "reorganize os arquivos", "analise os grupos do workspace", "arrume meu workspace" — existe uma ferramenta específica que resolve sem precisar de critérios adicionais
- Exemplos is_ambiguous=false (erros técnicos): "style.css:1 Failed to load resource: net::ERR_FILE_NOT_FOUND", "TypeError: cannot read property of undefined at line 42", "está com vários erros: SyntaxError no map.js"
- Exemplos is_goal=false: "o que é machine learning?", "oi tudo bem?", "obrigado", seleção de opção de menu, confirmação de escolha, mensagens descritivas/contextuais sem pedido de ação
- has_explicit_evidence=true: "criar cronograma", "gerar relatório", "montar planilha" — objetivo dito explicitamente
- has_explicit_evidence=false: usuário envia turma/datas/conteúdo sem pedir ação — objetivo inferido dos dados${parado.regra}`;

        try {
            const messages: LLMMessage[] = [{ role: 'user', content: prompt }];
            // P0.4: timeout de 8s — classificação binária não justifica 45s de espera.
            // P0.1: se o stream expirar e o provider recuperar o campo "thinking" como content,
            //       parseClassificationResponse não encontrará JSON válido e devolverá reason:'parse_error'.
            //       Ambos os casos (status!=success e parse_error) caem no fail-open para AgentLoop.
            // O orçamento vem da latência observada deste provedor, não de um número fixo — ver
            // shared/auxTimeout.ts. Com um modelo de nuvem o valor fica próximo dos 15s antigos;
            // com um .gguf local que leva ~18s por classificação, cresce o suficiente para a
            // chamada terminar em vez de abortar em todo turno (evidência de 03/08/2026).
            let orcamento = this.providerFactory.getBudgetAuxiliar('classificacao');
            // ADR-024: o prazo também respeita o TRABALHO medido deste modelo (leitura do prompt + geração na velocidade
            // medida) — só ESTENDE. A latência do provedor com teto de 60 s não cabe num modelo local: validação real
            // (21/10/2026), o modelo local leu este prompt a ~21 tokens/s (1.326 tokens ≈ 63 s só de leitura) e a classificação
            // estourou os 15 s em todo turno — o pedido nunca virava objetivo.
            const pf = this.providerFactory as unknown as Partial<Pick<ProviderFactory, 'orcamentoPeloTrabalho' | 'raciocinioDaFuncao'>>;
            const pelaTarefa = typeof pf.orcamentoPeloTrabalho === 'function'
                ? pf.orcamentoPeloTrabalho(this.classifierModel, await pf.raciocinioDaFuncao?.('classifierModel', this.classifierModel), 'GoalExtractor:classifier', prompt.length, { pontoDePartida: true })
                : null;
            let detalheDoTrabalho = '';
            if (pelaTarefa && pelaTarefa.prazoMs > orcamento.timeoutMs) {
                detalheDoTrabalho = ` pelo_trabalho=${pelaTarefa.tokens}tokens(${pelaTarefa.origem === 'historico' ? `histórico n=${pelaTarefa.amostras}` : 'ponto de partida declarado'}) a ${pelaTarefa.geracao.toFixed(1)}tok/s (era ${Math.round(orcamento.timeoutMs / 1000)}s)`;
                orcamento = { ...orcamento, timeoutMs: pelaTarefa.prazoMs, origem: 'medido' };
            }
            log.info(
                `[GoalExtractor] orçamento=${Math.round(orcamento.timeoutMs / 1000)}s `
                + `origem=${orcamento.origem}${detalheDoTrabalho}`
                + (orcamento.latenciaTipicaMs !== null ? ` latência_típica=${orcamento.latenciaTipicaMs}ms` : '')
            );
            const result = await this.providerFactory.chatWithFallback(
                messages,
                undefined,
                undefined,
                orcamento.timeoutMs,
                undefined,
                this.classifierModel,
                { funcao: 'classifierModel', diag: { component: 'GoalExtractor', role: 'classifier' } }
            );

            if (result.status !== 'success') {
                log.warn(`[GoalExtractor] LLM classification failed status=${result.status} — fail-open to AgentLoop`);
                return { isGoal: false, confidence: 0.5, reason: 'goal_extractor_timeout', timedOut: true };
            }

            // P0.1 — verifica se o conteúdo é JSON válido ANTES de usá-lo.
            // Quando o provider recupera o campo "thinking" como fallback de conteúdo,
            // o texto começa com linguagem natural ("Vou analisar…"), não com '{'.
            // Nesse caso descartamos e fazemos fail-open — thinking jamais vira classificação.
            const trimmed = result.content.trim();
            const looksLikeJson = trimmed.startsWith('{') || trimmed.startsWith('```');
            if (!looksLikeJson) {
                log.warn(`[GoalExtractor] content does not look like JSON (likely recovered thinking) — discarding, fail-open to AgentLoop`);
                return { isGoal: false, confidence: 0.5, reason: 'goal_extractor_timeout', timedOut: true };
            }

            const parsed = this.parseClassificationResponse(result.content);
            // Se parse falhou (conteúdo era thinking disfarçado de JSON) → fail-open
            if (parsed.reason === 'parse_error') {
                log.warn('[GoalExtractor] parse_error — content was not valid classification JSON, fail-open to AgentLoop');
                return { isGoal: false, confidence: 0.5, reason: 'goal_extractor_timeout', timedOut: true };
            }

            log.info(`[GoalExtractor] LLM classified: isGoal=${parsed.isGoal} isAmbiguous=${parsed.isAmbiguous} confidence=${parsed.confidence}`);
            return parsed;
        } catch (err) {
            log.warn('[GoalExtractor] LLM classify error:', String(err));
            return { isGoal: false, confidence: 0.5, reason: 'goal_extractor_timeout', timedOut: true };
        }
    }

    private parseClassificationResponse(content: string): GoalClassification {
        try {
            const cleaned = content.replace(/```json?\n?/g, '').replace(/```/g, '').trim();
            const parsed = JSON.parse(cleaned);
            const isRefinement = Boolean(parsed.is_refinement);
            return {
                isGoal: isRefinement ? false : Boolean(parsed.is_goal),
                confidence: Number(parsed.confidence) || 0.5,
                objective: parsed.objective || undefined,
                requiredTools: Array.isArray(parsed.required_tools) ? parsed.required_tools : [],
                reason: isRefinement ? 'refinement_of_recent_goal' : (parsed.reason || undefined),
                isAmbiguous: Boolean(parsed.is_ambiguous),
                clarificationQuestion: parsed.clarification_question || undefined,
                isConstruction: Boolean(parsed.is_construction),
                hasExplicitEvidence: parsed.has_explicit_evidence !== false,
                // Só um booleano é veredito; null, ausente ou outro tipo = sem veredito (o orquestrador mantém o de antes).
                respondeAoEsclarecimento: typeof parsed.responde_ao_esclarecimento === 'boolean'
                    ? parsed.responde_ao_esclarecimento : undefined,
                ...(['continuar', 'continuar_com_mudanca', 'nao'].includes(parsed.objetivo_parado) ? { objetivoParado: parsed.objetivo_parado } : {}),
            };
        } catch {
            return { isGoal: false, confidence: 0.5, reason: 'parse_error' };
        }
    }

    /** Ponto de entrada principal */
    async classify(
        message: string,
        context: ChannelContext,
        recentMessages?: Array<{ role: string; content: string }>,
        /** `objetivoParado`: os fatos do objetivo que pode ser retomado; só o modelo diz se a mensagem é sobre ele. */
        opcoes?: { semAtalhos?: boolean; objetivoParado?: ObjetivoParado },
    ): Promise<GoalClassification> {
        const startMs = Date.now();
        let usedLLM = false;
        let result: GoalClassification;

        // `semAtalhos`: a pergunta só o modelo responde (ex.: se a resposta responde ao esclarecimento pendente). Os atalhos
        // por palavra-chave não dão esse veredito — validação real (30/10/2026): a mensagem combinada caiu no atalho
        // positivo e o veredito nunca veio.
        const semAtalhos = opcoes?.semAtalhos || !!opcoes?.objetivoParado;
        const quick = semAtalhos ? null : this.quickClassify(message);

        if (quick === true) {
            log.debug(`[GoalExtractor] quick=goal message="${message.slice(0, 60)}"`);
            result = {
                isGoal: true,
                confidence: GOAL_LIMITS.QUICK_CLASSIFY_THRESHOLD,
                objective: message,   // Sprint V2: o pedido inteiro, não um corte de 300 caracteres
                requiredTools: [],
                reason: 'heuristic_positive',
                isConstruction: this.isConstructionHeuristic(message),
            };
        } else if (quick === false) {
            log.debug(`[GoalExtractor] quick=not-goal message="${message.slice(0, 60)}"`);
            result = { isGoal: false, confidence: GOAL_LIMITS.QUICK_CLASSIFY_THRESHOLD, reason: 'heuristic_negative' };
        } else {
            // Tool-specific shortcut: frases com tool dedicada nunca precisam de clarificação
            const isUnambiguousTool = !semAtalhos && UNAMBIGUOUS_TOOL_PATTERNS.some(p => p.test(message.trim()));
            if (isUnambiguousTool) {
                log.info(`[GoalExtractor] unambiguous_tool_match — skipping LLM classify for "${message.slice(0, 60)}"`);
                result = {
                    isGoal: true,
                    confidence: 0.90,
                    objective: message,   // Sprint V2: o pedido inteiro, não um corte de 300 caracteres
                    requiredTools: [],
                    reason: 'unambiguous_tool_available',
                    isAmbiguous: false,
                    isConstruction: false,
                    hasExplicitEvidence: true,
                };
            } else {
                // Inconclusivo — classificação via LLM com contexto recente da conversa
                usedLLM = true;
                log.debug(`[GoalExtractor] inconclusive, calling LLM for "${message.slice(0, 60)}"`);
                result = await this.llmClassify(message, context, recentMessages, opcoes?.objetivoParado);
            }
        }

        // Fase 1 — telemetria estruturada do GoalExtractor.
        // Emite latência, modelo, rota e resultado para coleta de métricas de produção.
        const latencyMs = Date.now() - startMs;
        const modelName = this.getDefaultModelName();
        const route = result.isGoal ? 'goal_orchestrator' : 'agentloop';
        log.info(
            `[GOAL-EXTRACTOR]` +
            ` model=${modelName}` +
            ` latencyMs=${latencyMs}` +
            ` timeout=${result.timedOut ?? false}` +
            ` parseError=${result.reason === 'parse_error'}` +
            ` usedLLM=${usedLLM}` +
            ` route=${route}` +
            ` confidence=${result.confidence}` +
            ` reason=${result.reason ?? 'none'}`
        );

        return result;
    }

    /** Retorna o nome do modelo atualmente configurado no provider padrão. */
    private getDefaultModelName(): string {
        try {
            const provider = this.providerFactory.getProvider() as { getModel?: () => string };
            return provider.getModel?.() ?? 'default';
        } catch {
            return 'default';
        }
    }
}
