/**
 * GoalPlanner — Decomposição de goals em planos executáveis.
 *
 * Dois modos:
 *   plan()   — plano inicial a partir do objetivo do usuário
 *   replan() — novo plano após blocker, consultando memória de reflexão
 *
 * A memória de reflexão (ReflectionMemory) informa o LLM sobre padrões de
 * falha passados, para que replans evitem repetir erros conhecidos.
 *
 * Output: PlanStep[] — lista de steps com toolName, toolArgs e fallbackSteps.
 */

import { indiceDeSkills } from '../skills/SkillLoader';
import { campoDoResumoParaOUsuario, campoDoAvisoDeInicio, textoDoAvisoDeInicio } from './relatoDeProgresso';
import path from 'path';
import { createLogger } from '../shared/AppLogger';
import { errorMessage } from '../shared/errors';
import { ProviderFactory, LLMMessage } from '../core/ProviderFactory';
import { computeDynamicTimeout } from '../shared/dynamicTimeout';
import { ReflectionMemory } from '../memory/ReflectionMemory';
import { blocoDosResultadosGuardados, resultadoGuardado } from '../memory/ResultadosDeFerramenta';
import { ToolRegistry, argumentosDoEsquema } from '../core/ToolRegistry';
import { SkillLoader } from '../skills/SkillLoader';
import { PromptComposer } from '../core/PromptComposer';
import { Goal, GoalBlocker, GoalAttempt, PlanStep, SuccessCriterion, CriterionCheck, GoalProgressModel } from './GoalTypes';
import { StrategyDiversityGuard } from '../shared/StrategyDiversityGuard';
import { PLACEHOLDER_ARG_PATTERN } from '../shared/placeholderPatterns';
import { makeContentStubClassifier, ContentStubClassifier } from '../shared/contentStubClassifier';
import { sanitizePlanSteps } from './planning/sanitizePlanSteps';
import { faltaArgumentoDoNavegador } from '../tools/browser';
import { isWindows } from '../utils/crossPlatform';
import { permissionRegistry } from '../core/PermissionRegistry';
import { OperationalKnowledge } from '../memory/OperationalKnowledge';
import { CaseMemory } from '../memory/CaseMemory';

const log = createLogger('GoalPlanner');

/** Resultado do planejamento: steps + estratégia textual (usada como cycleFocus). */
export interface PlanResult {
    steps: PlanStep[];
    strategy: string;
    adjustedRoadmap?: string[];
    /** Checklist de critérios verificáveis que provam a conclusão do goal. Gerado APENAS no plan inicial. */
    successCriteria?: SuccessCriterion[];
    /**
     * ADR-059, incremento 4: nomes das skills que os passos devem seguir, escolhidos pelo planejador na lista de títulos e
     * conferidos contra as skills deste sistema. Ausente = o planejador não disse (o replano mantém as do plano vigente);
     * `[]` = nenhuma.
     */
    skills?: string[];
    /** E2: o aviso de início que o planejador escreveu para o usuário (só no plano inicial). Ausente = não escreveu. */
    avisoDeInicio?: string;
}

/**
 * ADR-059, incremento 4 — a lista de títulos para o planejador ESCOLHER: nome e para que serve (a mesma lista do agente).
 * Antes o planejador via só os nomes, dentro do `[ENV]` (`skills: [a,b,…]`), e quem escolhia o texto que ele recebia era o
 * gatilho casado no pedido (`GoalOrchestrator`, "INSTRUÇÕES DE SKILL ATIVAS").
 */
function blocoDeEscolhaDeSkills(skillsSummary?: string, atuais?: readonly string[]): string {
    if (!skillsSummary) return '';
    const vigentes = atuais && atuais.length > 0
        ? `\nSkills do plano atual: ${atuais.join(', ')} — mantenha, troque ou tire conforme a nova estratégia.`
        : '';
    return `\nHABILIDADES (skills) — só os títulos. Em "skills", liste os nomes EXATOS das que os passos devem seguir: o texto ` +
        `inteiro delas vai junto em cada passo. Nenhuma serve: "skills": [].${vigentes}\n${skillsSummary}\n`;
}

// ── Contratos de ferramentas — injetado em todos os prompts de planejamento ──
//
// Esclarece três categorias que o LLM frequentemente confunde:
//   1. Tools registradas: chamáveis pelo nome no plano
//   2. Binários do sistema: existem no servidor, mas SÓ via exec_command
//   3. Skills de contexto: instruções comportamentais, NÃO são tools chamáveis
// Gera a seção de contratos de tools dinamicamente a partir da lista real de tools
// registradas no ToolRegistry — evita hardcode e garante que tools de terceiros
// (instaladas via plugin/skill) sejam automaticamente reconhecidas pelo planner.
/** Uma linha por tool com os argumentos do esquema dela (ADR-046, D10). Tool sem esquema registrado não entra. */
function argumentosDasTools(callableTools: string[]): string {
    let comEsquema = 0;
    const bloco = callableTools
        .map(nome => {
            const campos = argumentosDoEsquema(ToolRegistry.get(nome)?.parameters);
            if (campos.length === 0) return null;
            comEsquema++;
            return `  ${nome}:\n${campos.map(c => `    ${c}`).join('\n')}`;
        })
        .filter((linha): linha is string => linha !== null)
        .join('\n');
    log.info(`[PLANNER-TOOLS] argumentos do esquema: ${comEsquema}/${callableTools.length} tools, ${bloco.length} chars`);
    return bloco;
}

function buildToolContracts(callableTools: string[]): string {
    return `
CATEGORIAS DE FERRAMENTAS — leia antes de planejar:

▶ TOOLS CHAMÁVEIS (use o nome exato no campo toolName):
  ${callableTools.join(', ')}

▶ BINÁRIOS DO SISTEMA (use SEMPRE via exec_command — não são toolNames):
  python3  → exec_command: {"command": "python3 /workspace/script.py"}
  pandoc   → exec_command: {"command": "pandoc input.md -o output.html --standalone"}
  ffmpeg   → exec_command: {"command": "ffmpeg -i entrada.mp4 saida.mp3"}
  node/npm → exec_command: {"command": "node script.js"}
  A saída inteira de cada comando já fica guardada, e um passo seguinte a lê com read_document: não a grave em arquivo (>, tee) só para reler.

▶ SKILLS DE CONTEXTO (instruções no prompt — NUNCA são toolNames):
  pptx-generator, content-validator, html-pdf-converter, system-provisioner
  → São guias de comportamento. Não aparecem no campo toolName.

ARGUMENTOS DE CADA TOOL (do esquema da própria tool; * = obrigatório; campo fora desta lista é recusado):
${argumentosDasTools(callableTools)}

EXEMPLOS (use caminhos RELATIVOS ao workspace — sem prefixo de servidor):
  send_document:   {"file_path": "arquivo.pptx"}
  read:            {"path": "arquivo.html"}
  write:           {"path": "arquivo.md", "content": "..."}
  edit:            {"path": "arquivo.md", "oldText": "...", "newText": "..."}
  exec_command:    {"command": "pandoc slides.md -o slides.pptx"}
  memory_write:    {"action": "create", "type": "fact", "name": "nome_do_nó", "content": "conteúdo completo"}
                   OU {"action": "update", "id": "node_id_existente", "content": "novo conteúdo"}
                   OU {"action": "connect", "from": "id_origem", "to": "id_destino", "relation": "tipo"}
  crypto_analysis: {"type": "detail", "symbol": "zec"}
                   OU {"type": "top100"} OU {"type": "sangrando"} OU {"type": "gainers"} OU {"type": "losers"}
  web_navigate:    {"action": "search", "query": "texto de busca"}
                   OU {"action": "open", "url": "https://exemplo.com"}
                   OU {"action": "follow_link", "url": "https://exemplo.com", "link_text": "texto do link"}
  weather:         {"city": "Nome da cidade"} — NUNCA troque por web_search para clima.
  send_audio:      {"text": "conteúdo completo para narrar em português"} — NÃO use "file_path".
  api_request:     {"method": "GET", "url": "https://api.exemplo.com/dados"}
                   OU {"method": "POST", "url": "...", "body": "{\"chave\":\"valor\"}"}

⚠️  Preço/cotação/taxa de câmbio de algo sem tool dedicada (dólar, euro, ação, índice): comece
    por web_search (pesquise e extraia da página, como uma pessoa pesquisaria) — NÃO chame uma
    API financeira específica via api_request para isso. Só recorra a api_request como estratégia
    alternativa se web_search genuinamente não trouxer o valor após uma tentativa.
⚠️  Chamada a uma API HTTP externa que NÃO seja preço/cotação (endpoint público nomeado pelo
    usuário, webhook, JSON de terceiro específico): use api_request, NUNCA exec_command com
    curl/Invoke-WebRequest/wget/urllib. api_request é a MESMA chamada HTTP em qualquer sistema
    operacional; scripts de shell divergem entre Windows (PowerShell) e Linux/Mac (bash) e falham
    de formas diferentes em cada um — evidência real (16/08/2026): pedido de conversão de moeda
    gerou Invoke-WebRequest no Windows, quebrou com erro específico do PowerShell, e o replan
    seguinte tentou curl/python/node em sequência até esgotar o budget. api_request evita a
    classe inteira desse problema — mesmo quando a estratégia certa para preço/cotação é
    web_search, se algum outro passo do plano precisar de uma chamada HTTP à parte, ainda vale
    api_request em vez de exec_command.
⚠️  send_document SEM file_path será bloqueado automaticamente pelo sistema.
⚠️  weather SEM city será bloqueado automaticamente pelo sistema.
⚠️  send_audio SEM text será bloqueado automaticamente pelo sistema — "file_path" NÃO é um argumento válido para send_audio.
⚠️  memory_write SEM action ou com action="" será bloqueado — forneça SEMPRE a action correta.
⚠️  memory_write com action="create" EXIGE content — nunca chame create sem content.
⚠️  crypto_analysis com type="detail" EXIGE symbol (ex: "btc", "zec", "sol") — use chamadas separadas por moeda.
⚠️  web_navigate SEM action ou com action inválida será bloqueado — use EXATAMENTE: search | open | follow_link.
⚠️  web_navigate action=search EXIGE query. action=open EXIGE url. action=follow_link EXIGE url + link_text.
⚠️  analyze_workspace_groups: APENAS para agrupar documentos/slides/HTML criados pelo agente para organização.
    NUNCA use para: analisar dependências de código, buscar referências a bibliotecas (ollama, openai, etc.),
    listar imports, ou qualquer tarefa de análise de código-fonte.
    Para essas tarefas use: exec_command com grep/find, ou read para ler arquivos específicos.
`.trim();
}

// ── Tool descriptions (injeta apenas ferramentas não-óbvias pelo nome) ───────

const STANDARD_TOOLS = new Set([
    'write', 'edit', 'read', 'exec_command', 'web_search', 'web_navigate',
    'send_document', 'send_audio', 'memory_search', 'memory_write', 'memory_admin',
    'list_workspace', 'refresh_workspace', 'read_document', 'ssh_exec',
    'schedule', 'weather', 'crypto_analysis', 'api_request',
]);

function buildToolDescriptions(toolNames: string[]): string {
    const lines: string[] = [];
    for (const name of toolNames) {
        if (STANDARD_TOOLS.has(name)) continue; // nome já diz o que faz
        const tool = ToolRegistry.get(name);
        if (!tool?.description) continue;
        const firstSentence = tool.description.split(/[.!?]\s/)[0].trim().slice(0, 150);
        lines.push(`  ${name}: ${firstSentence}`);
    }
    return lines.length > 0 ? `\nFerramentas não-óbvias (leia antes de planejar):\n${lines.join('\n')}\n` : '';
}

// ── Prompt templates ─────────────────────────────────────────────────────────

/**
 * O roteiro inteiro, com o que já foi concluído marcado — fato do goal. Rodada com o Qwen4 (18/12/2026): o prompt mostrava
 * só o marco atual e pedia "os marcos já concluídos ficam como estão: não os repita" sem dizer quais eram; o ajuste do
 * roteiro criou "Garantir que o README.md exista" depois de o marco 4 tê-lo criado. Os arquivos que já existem vêm no
 * CONTEXTO (ESTADO ATUAL DO WORKSPACE).
 */
export function blocoDoRoteiro(goal: Pick<Goal, 'roadmap' | 'currentMilestoneIndex'>): string {
    const roteiro = goal.roadmap ?? [];
    if (roteiro.length === 0) return '';
    const atual = goal.currentMilestoneIndex ?? 0;
    const linhas = roteiro.map((m, i) => `  ${i < atual ? '✓ concluído' : i === atual ? '👉 atual' : '· a fazer'} — Marco ${i + 1}: ${m}`);
    return `ROTEIRO (marcos concluídos já estão feitos: não planeje de novo o que eles entregaram):\n${linhas.join('\n')}\n`;
}

/**
 * Rodada 5 com o Qwen4 (18/12/2026): só o prompt do plano inicial pedia `successCriteria`; o do replano não tinha o
 * campo, e nos 10 replanos da rodada o juiz continuou recebendo os critérios do plano abandonado. Campo e regras num
 * lugar só, usados pelos dois prompts.
 */
function campoDosCriteriosDeSucesso(): string {
    return `  "successCriteria": [
    { "id": "c1", "description": "O que deve ser verdade quando o objetivo estiver concluído", "check": "tool_succeeded|output_contains|output_not_contains|file_exists|response_produced", "tool": "nome_da_tool", "value": "texto opcional para contains/not_contains" }
  ]`;
}

function regrasDosCriteriosDeSucesso(): string {
    return `CRITÉRIOS DE SUCESSO (successCriteria) — máximo 3, verificados deterministicamente:
- tool_succeeded: algum attempt da tool teve resultado de sucesso. Ex: envio de arquivo → { "check": "tool_succeeded", "tool": "send_document" }
- output_not_contains: output de attempt bem-sucedido NÃO contém value. Ex: nome substituído → { "check": "output_not_contains", "tool": "exec_command", "value": "NomeAntigo" }
- output_contains: output contém value. Ex: conteúdo esperado existe → { "check": "output_contains", "tool": "exec_command", "value": "NovoConteudo" }
- file_exists: exec_command retornou output não-vazio (arquivo encontrado). Ex: arquivo criado → { "check": "file_exists", "tool": "exec_command" }
- response_produced: o objetivo só está concluído quando existe uma resposta em texto, adequada à pergunta do usuário — não basta ter coletado dados ou executado um side-effect (ex: memory_write) sem apresentá-los. Use quando o pedido do usuário é uma PERGUNTA (pedir informação, comparação, explicação, análise) — não use para pedidos de AÇÃO pura sem pergunta embutida (ex: "salve isso na memória", "delete o arquivo X"). Ex: { "id": "c_resposta", "description": "Existe uma resposta que endereça a pergunta do usuário", "check": "response_produced" }. Este critério nunca é satisfeito automaticamente — sua presença só direciona a validação final para examinar se a resposta existe, não decide sozinho.
Inclua SEMPRE um critério tool_succeeded para send_document quando o objetivo envolve entrega de arquivo, e um critério tool_succeeded para send_audio quando o objetivo envolve entrega de áudio. Isso é reforço de qualidade — mesmo que você esqueça, o sistema garante esses critérios automaticamente com base nas tools do plano final.`;
}

/** ADR-061: o que a conversa já obteve em pedidos anteriores. Fora do orçamento da memória, que é menor que a lista e cortaria os dois. */
function blocoDoJaObtido(goal: Goal): string {
    const bloco = goal.sessionKey ? blocoDosResultadosGuardados(goal.sessionKey, goal.id) : '';
    return bloco && `\n${bloco}\n`;
}

function buildPlanPrompt(goal: Goal, availableTools: string[], skillContext?: string, runtimeContext?: string, capabilityContext?: string, skillsSummary?: string, activeMilestone?: string, toolDescriptions?: string): string {
    const goalText  = `${goal.objective} ${goal.userIntent}`;
    // ADR-059, incremento 4: a lista de skills vai no bloco de escolha (nome e para que serve), não repetida no [ENV].
    const capBlock  = PromptComposer.buildCompactEnv(capabilityContext ?? '', goalText);
    const escolhaDeSkills = blocoDeEscolhaDeSkills(skillsSummary);
    const skillBlock = skillContext
        ? `\nINSTRUÇÕES DE SKILL ATIVAS (siga rigorosamente):\n${skillContext}\n`
        : '';
    const memContext = runtimeContext ? PromptComposer.enforceMemoryBudget(runtimeContext) : '';
    const contextBlock = memContext
        ? `\nCONTEXTO (memória + feedback de ciclos anteriores):\n${memContext}\n`
        : '';
    const jaObtidos = blocoDoJaObtido(goal);

    const userPaths = extractUnixPaths(goal.userIntent);
    const pathsBlock = userPaths.length > 0
        ? `\nPATHS MENCIONADOS PELO USUÁRIO — copie LITERALMENTE para toolArgs (não encurte nem reconstrua):\n${userPaths.map(p => `  ${p}`).join('\n')}\n`
        : '';

    const milestoneInstruction = activeMilestone
        ? `\n⚠️ CONSTRUÇÃO INCREMENTAL ATIVA:
Foque APENAS em planejar passos para resolver o Marco Atual. NÃO tente resolver o objetivo global ou outros marcos do roadmap ainda.
MARCO ATUAL A SER RESOLVIDO: ${activeMilestone}\n${blocoDoRoteiro(goal)}`
        : '';

    const CONTENT_REF_PATTERN = /\b(esse|aquele|este|aquela|aquele)\s+conteúdo\b|o\s+que\s+eu\s+enviei|com\s+(esse|este|aquele|aquela)\s+conteúdo|usando\s+(aquele|esse|este)\s+conteúdo|\besse\s+material\b|\baquele\s+material\b/i;
    const hasContentRef = CONTENT_REF_PATTERN.test(goal.userIntent);
    const contentRefBlock = hasContentRef
        ? `\n⚠️ REFERÊNCIA A CONTEÚDO ANTERIOR DETECTADA: O usuário está referenciando conteúdo enviado anteriormente nesta conversa ou sessão.
ESTRATÉGIA OBRIGATÓRIA — siga exatamente esta ordem:
  1. Use memory_search para recuperar dados relevantes salvos sobre o tema.
  2. Use read nos arquivos do CONTEXTO (ARQUIVOS ENVIADOS AO USUÁRIO NESTA SESSÃO) que possam conter o conteúdo original — use os paths exatos listados.
  3. Se não houver arquivos entregues, use read no workspace para localizar arquivos relacionados ao tema.
  PROIBIDO: NÃO use web_search — o conteúdo referenciado está nas mensagens anteriores ou em arquivos do workspace, não na internet.\n`
        : '';

    const roadmapAdjustmentInstruction = goal.allowRoadmapAdjustment
        ? `\n- AJUSTE DO ROADMAP: Se você descobrir novas dependências, blockers ou a necessidade de reordenar os marcos, você pode retornar na propriedade JSON "adjustedRoadmap" os marcos que FALTAM, a partir do marco atual (inclusive), já reordenados (máximo de 3 a 5 marcos). O marco atual continua primeiro, com o mesmo texto: os passos deste plano são para ele. Os marcos já concluídos ficam como estão: não os repita. Caso contrário, omita essa propriedade.\n`
        : '';

    return `Você é um planejador de tarefas. Decomponha o objetivo abaixo em steps executáveis com ferramentas.

OBJETIVO GLOBAL: ${goal.objective}
INTENÇÃO ORIGINAL: ${goal.userIntent}
${milestoneInstruction}
${pathsBlock}${contentRefBlock}${capBlock ? `\n${capBlock}\n` : ''}${escolhaDeSkills}${skillBlock}${contextBlock}${jaObtidos}
Ferramentas disponíveis (use EXATAMENTE esses nomes): ${availableTools.join(', ')}
${toolDescriptions ?? ''}
${buildToolContracts(availableTools)}

Responda APENAS com JSON válido (sem markdown):
{
  "steps": [
    {
      "id": "step_1",
      "description": "descrição curta do que este step faz",
      ${campoDoResumoParaOUsuario()},
      "toolName": "write",
      "toolArgs": {
        "path": "index.html",
        "content": "<!DOCTYPE html>\n<html lang=\"pt-BR\">\n<head><meta charset=\"UTF-8\"><title>Título</title></head>\n<body><h1>Conteúdo real aqui</h1></body>\n</html>"
      },
      "fallbackSteps": []
    }
  ],
  "strategy": "descrição de 1 linha da estratégia geral",
  ${campoDoAvisoDeInicio()},
  "skills": ["nome-da-skill"],
  "adjustedRoadmap": ["Marco 1...", "Marco 2..."],
${campoDosCriteriosDeSucesso()}
}

${regrasDosCriteriosDeSucesso()}

⚠️ GERAÇÃO DE CONTEÚDO EXTENSO (slides, relatórios, HTML completo, documentos) — LEIA PRIMEIRO:
Quando o objetivo exige criar um artefato extenso (apresentação, relatório, HTML de slides, documento longo):
  → NÃO coloque o content dentro do toolArgs do step "write".
  → OMITA toolName no step de síntese — o AgentLoop gerará o conteúdo real em runtime com os dados dos steps anteriores.
  → Padrão correto para "criar slides HTML sobre Scrum":
     Step 1: web_search (pesquisar)
     Step 2: {sem toolName} "Gere o HTML completo dos slides de Scrum com Reveal.js usando os dados pesquisados acima"
     Step 3: send_document (entregar)
  → O AgentLoop tem acesso ao output de web_search/read e produzirá o artefato real — você não pode pré-gerar isso no JSON do plano.
  → É um caso da regra VALOR QUE OUTRO PASSO VAI TRAZER (abaixo), que vale para qualquer argumento.
  → Qualquer write step com content curto ou placeholder será BLOQUEADO automaticamente pelo sistema.

CRIAÇÃO DE CONTEÚDO — regras para steps com "write" (conteúdo ESTÁTICO, não depende de pesquisa):
- O campo "content" DEVE conter o conteúdo COMPLETO e funcional do arquivo.
- O WriteTool grava literalmente o que está em "content" — nenhum sistema posterior irá completar ou expandir o texto.
- NUNCA use: TODO, placeholder, stub, comentário genérico, "HTML Content", "CSS Content", "JS Content", "conteúdo será adicionado depois".
- HTML: gere documento completo com <!DOCTYPE>, <head> e <body> totalmente preenchidos.
- README: gere documentação real, não "# Título\n(em construção)".
- CSS: gere regras funcionais com seletores e propriedades reais.
- JavaScript: gere código executável, não "// implementar aqui".
- Se o artefato for extenso, inclua pelo menos a estrutura completa com conteúdo representativo em cada seção.

Regras:
- Máximo 6 steps por plano
- Cada step usa UMA ferramenta
- toolArgs deve ser um objeto com os argumentos da ferramenta
- Use APENAS os nomes de ferramenta listados acima — não invente nomes
- Se não precisar de ferramenta específica, omita toolName e toolArgs
- CRÍTICO: se o objetivo menciona caminhos de arquivo, use-os EXATAMENTE como listados em "PATHS MENCIONADOS" — não encurte, não reconstrua
${roadmapAdjustmentInstruction}
ARGS OBRIGATÓRIOS POR FERRAMENTA:
${buildRequiredArgsReference()}

${buildBatchCollectionBlock()}

${regraDoValorQueOutroPassoTraz()}`.trim();
}

// ARCH-025: os dois blocos abaixo eram copiados à mão em buildPlanPrompt() e buildReplanPrompt()
// — ~95% texto idêntico, com divergências acumuladas por edição independente ao longo do tempo
// (a versão do replan tinha só 3 dos 5 tipos de nó de memory_write, por exemplo). Fonte única
// agora; só o cabeçalho que introduz o bloco muda por prompt ("ARGS OBRIGATÓRIOS POR FERRAMENTA"
// no plano inicial vs. "REFERÊNCIA DE ARGS OBRIGATÓRIOS" no replan — diferença de tom proposital,
// não faz parte do texto duplicado).
// ARCH-015 (RFC S20, Impl S26): antes um template literal hardcoded aqui, uma 2ª cópia
// independente de `buildToolContracts()` (mesma classe de problema que ARCH-025/S06 já achou
// causando drift real entre os blocos de plano inicial e replan). Agora agrega
// `requiredArgsHint` de cada tool (co-localizado no próprio arquivo — ver ToolExecutor em
// agentLoopTypes.ts) via `ToolRegistry.getEnabled()`, a mesma fonte que `buildToolContracts()`
// já usa — um maintainer adicionando um arg obrigatório está com o código da tool na tela, não
// precisa lembrar de um bloco solto aqui. Escopo deliberadamente reduzido: só texto de prompt,
// a validação real (`detectMissingRequiredArgs()`, guards internos) não muda — ver
// RFC_ARCH-015_SchemaGeneratedRequiredArgs.md para por que a metade de validação não foi
// aprovada (lógica condicional real em ≥3 tools, sem incidente de produção motivando).
function buildRequiredArgsReference(): string {
    return ToolRegistry.getEnabled()
        .map(t => t.requiredArgsHint)
        .filter((hint): hint is string => Boolean(hint))
        .join('\n');
}

function buildBatchCollectionBlock(): string {
    return `COLETA EM LOTE (quando o objetivo exige buscar dados para N itens do mesmo tipo, N > 6):
- NÃO enumere um step por item — o limite de 6 steps deixaria itens sem cobertura.
- Use no máximo 2 steps:
  1. memory_search — verifique o que já está salvo sobre esses itens.
  2. Sem toolName (AgentLoop): inclua na description a lista COMPLETA de itens e instrua explicitamente a iterar sobre todos. Ex: "busque crypto_analysis para BTC, ETH, SOL, River, ZEC e Pi individualmente e consolide os resultados".
- O AgentLoop executará a iteração completa automaticamente — não limite a lista.`;
}

/**
 * Nunca Adivinhar no plano. Objetivo da Selic (VPS, 18/12/2026): o plano saiu com step_1 `web_search` "taxa Selic hoje" e
 * step_3 `exec_command` "python3 simulacao_selic_40anos.py 15.0 12.0 10.0" — o 15% foi escrito pelo planejador ANTES da
 * busca, que trouxe 13,75%. O replano seguinte reaproveitou o 15% da saída do step_3, o juiz reprovou o número central e só
 * a terceira geração do plano acertou. A regra de omitir `toolName` já existia, mas só para conteúdo extenso; aqui vale
 * para todo argumento que vem de outro passo. Texto num lugar só, usado pelo plano e pelo replano (`S542`).
 */
function regraDoValorQueOutroPassoTraz(): string {
    return `VALOR QUE OUTRO PASSO VAI TRAZER — nunca escreva no plano um dado que ainda não foi observado:
- Se um argumento depende do resultado de um passo anterior (o número, a data ou a taxa que uma busca vai trazer; o caminho ou o nome que um comando vai descobrir; o conteúdo gerado com os dados pesquisados), você ainda não tem esse valor ao escrever o plano. Um valor escrito agora é palpite, e os passos seguintes o tratariam como fato.
- O passo que usa esse valor fica SEM toolName e SEM toolArgs, e a description diz de qual passo vem o valor. O AgentLoop executa esse passo em runtime, com o resultado observado dos passos anteriores.
- Exemplo ("quanto rende um aporte mensal à Selic?"): step_1 web_search "taxa Selic atual"; step_2 write de um script que recebe a taxa pela linha de comando (conteúdo estático, pode ir completo); step_3 {sem toolName} "Rode o script do step_2 com a taxa encontrada no step_1".
- Valor já observado — no pedido do usuário, no CONTEXTO ou na saída de um passo que o buscou — pode ir fixo.`;
}

// Campanha A (S-A1): projeção factual do histórico do goal para o replan.
// `GoalAttempt` continua sendo a fonte de verdade do que aconteceu; esta função é só leitura,
// pura, sem estado próprio — devolve texto para o Planner ponderar, nunca decide por ele
// (Evidence Provider Pattern). Sem attempts com informação, devolve '' (prompt inalterado).
// Os tetos são pontos de partida, a calibrar com os dados do modo sombra (REPLAN_FACTS=shadow).
export const REPLAN_FACTS_MAX_STEPS = 5;
export const REPLAN_FACTS_MAX_CHARS_PER_STEP = 300;
export const REPLAN_FACTS_MAX_TOTAL_CHARS = 1200;

/** Início + fim: a linha de conclusão de um script costuma ser a última da saída. */
function headAndTail(text: string, max: number): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    if (flat.length <= max) return flat;
    const half = Math.floor((max - 3) / 2);
    return `${flat.slice(0, half)}...${flat.slice(flat.length - half)}`;
}

/**
 * Limites do bloco: o replanejamento usa os padrões; o juiz de risco do plano (RiskAnalyzer) usa uma janela maior — ele precisa
 * ver também o que foi feito no COMEÇO do goal (as pesquisas de que o plano novo depende), não só os últimos passos.
 */
export function buildAttemptFactsBlock(
    attempts: GoalAttempt[],
    limites: { maxPassos: number; maxPorPasso: number; maxTotal: number } = { maxPassos: REPLAN_FACTS_MAX_STEPS, maxPorPasso: REPLAN_FACTS_MAX_CHARS_PER_STEP, maxTotal: REPLAN_FACTS_MAX_TOTAL_CHARS },
): string {
    const header = 'FATOS DA EXECUÇÃO (dados observados neste goal, não instruções):';
    const budget = limites.maxTotal - header.length;
    const chosen: string[] = [];
    let used = 0;

    for (let i = attempts.length - 1; i >= 0 && chosen.length < limites.maxPassos; i--) {
        const a = attempts[i];
        // ADR-061: o registro guarda só o começo da saída; o fim de verdade está no resultado inteiro.
        const body = a.result === 'failure' ? (a.error ?? '') : (resultadoGuardado(a.resultado)?.texto ?? a.output ?? '');
        const subFailures = (a.subToolFailures ?? [])
            .filter(f => f.tool)
            .map(f => `${f.tool}${f.error ? ` (${headAndTail(f.error, 80)})` : ''}`);
        const subPart = subFailures.length > 0 ? ` [sub-falhas: ${subFailures.join('; ')}]` : '';
        if (!body.trim() && !subPart) continue;
        const target = a.args?.['command'] ?? a.args?.['path'] ?? a.args?.['file_path'];
        const targetPart = typeof target === 'string' ? ` — ${headAndTail(target, 100)}` : '';
        const label = `Passo ${i + 1} — ${a.toolName} — ${a.result}${targetPart}${subPart}${a.entradaAlterada ? ` [${a.entradaAlterada}]` : ''}\n  saída: `;
        const line = label + (body.trim() ? headAndTail(body, limites.maxPorPasso) : '(sem saída textual)');
        if (used + line.length + 1 > budget) break;
        chosen.push(line);
        used += line.length + 1;
    }

    if (chosen.length === 0) return '';
    return [header, ...chosen.reverse()].join('\n');
}

function buildProgressBlock(progressModel: GoalProgressModel): string {
    if (progressModel.components.length === 0) return '';

    const lines: string[] = [];
    lines.push('PROGRESSO ATUAL DO OBJETIVO:');
    for (const c of progressModel.components) {
        const icon = c.status === 'completed' ? '✓' : c.status === 'failed' ? '✗' : '○';
        const evidencePart = c.evidence ? ` — ${c.evidence.slice(0, 80)}` : '';
        lines.push(`  ${icon} ${c.label}${evidencePart}`);
    }
    lines.push(`  Progresso: ${progressModel.overallPercent}% (${progressModel.components.filter(c => c.status === 'completed').length}/${progressModel.components.length} componentes)`);

    const pending = progressModel.components.filter(c => c.status !== 'completed');
    if (pending.length > 0) {
        lines.push(`FOCO: resolva apenas os componentes pendentes — ${pending.map(c => c.label).join('; ')}`);
    }

    return lines.join('\n');
}

// ARCH-016: os 4 blocos de detecção de loop em buildReplanPrompt() geravam texto quase idêntico
// (cabeçalho com ícone + contagem, lista numerada/com marcadores, linha de fechamento) por 4
// blocos de código independentes. Fonte única de FORMATAÇÃO para os 4 — a fonte de DADOS de
// cada um continua distinta de propósito: só `execCommandBanDirective` detecta "tool falhou N
// vezes" (o único caso que `StrategyDiversityGuard.extractExhaustedTools()` de fato resolve);
// os outros 3 detectam categoria de blocker (`environment_limit`+pip/venv, `content_stub`) ou
// categoria de ação (só leitura, sem implementar) — sinais que `extractExhaustedTools()` não
// consegue representar (ele só agrupa `goal.attempts` por `toolName`+`result==='failure'`).
// Ver docs/issues/006 para a análise completa de por que os 4 não convergem pra uma fonte só.
function buildLoopDirective(opts: {
    /** Primeira linha completa, com pontuação/dois-pontos já incluídos. */
    header: string;
    /** Linhas entre o header e a lista (0 ou mais). */
    preamble: string[];
    /** Itens da lista — sem prefixo de marcador/número, o template adiciona. */
    items: string[];
    /** true = "1. 2. 3."; false/omitido = "• " (default). */
    numbered?: boolean;
    /** Linha final de aviso, indentada como as demais. */
    closing: string;
}): string {
    const bulletFor = (i: number) => (opts.numbered ? `  ${i + 1}. ` : '  • ');
    const lines: string[] = [`\n${opts.header}`, ...opts.preamble];
    opts.items.forEach((item, i) => lines.push(`${bulletFor(i)}${item}`));
    lines.push(`  ${opts.closing}`);
    return lines.join('\n') + '\n';
}

function buildReplanPrompt(goal: Goal, blocker: GoalBlocker, reflectionHint: string, availableTools: string[], runtimeContext?: string, capabilityContext?: string, skillsSummary?: string, activeMilestone?: string, skillContext?: string, diversityBlock?: string, progressModel?: GoalProgressModel, operationalHint?: string, attemptFacts?: string): string {
    const goalText            = `${goal.objective} ${goal.userIntent}`;
    const compressedRefl      = PromptComposer.compressReflection(reflectionHint);
    // ADR-059, incremento 4: a lista de skills vai no bloco de escolha, com as do plano atual (o replano pode trocar).
    const capBlock            = PromptComposer.buildCompactEnv(capabilityContext ?? '', goalText, undefined, compressedRefl);
    const escolhaDeSkills     = blocoDeEscolhaDeSkills(skillsSummary, goal.skillsDoPlano);
    const skillBlock          = skillContext ? `\nINSTRUÇÕES DE SKILL ATIVAS (siga rigorosamente para este replan):\n${skillContext}\n` : '';

    const strategiesBlock = goal.strategiesTried.length > 0
        ? `\nEstratégias já tentadas: ${goal.strategiesTried.join('; ')}\n`
        : '';

    // Campanha A (S-A4): projeção factual do histórico (REPLAN_FACTS=on). Vazia quando o modo não é `on` ou
    // quando nenhum attempt traz informação — nesses casos o prompt é idêntico, byte a byte, ao anterior.
    const factsSection = attemptFacts ? `
${attemptFacts}
` : '';

    const blockersBlock = goal.blockers.length > 0
        ? `\nBlockers anteriores: ${goal.blockers.map(b => `${b.kind}: ${b.description}`).join('; ')}\n`
        : '';

    const reflectionBlock = !capBlock && reflectionHint
        ? `\nHistórico de erros: ${reflectionHint.split('\n').slice(1, 3).join(' | ')}\n`
        : '';

    const memContext = runtimeContext ? PromptComposer.enforceMemoryBudget(runtimeContext) : '';
    const contextBlock = memContext
        ? `\nCONTEXTO (memória + feedback):\n${memContext}\n`
        : '';
    const jaObtidos = blocoDoJaObtido(goal);

    // ARCH-007: as 4 diretivas de loop abaixo (pip/venv, exec_command, análise-sem-implementar,
    // content-stub) não têm nenhum enforcement de código por trás — "será bloqueado/descartado
    // automaticamente" é só texto de prompt, nada em RiskAnalyzer/sanitizePlanSteps de fato
    // descarta esses steps depois. Antes desta correção, o texto se apresentava como regra
    // absoluta em QUALQUER modo, inclusive GOD — onde o operador pediu explicitamente mais
    // autonomia. Mesmo flag que ReflectionMemory já usa para o mesmo propósito (patternToConstraint):
    // em bypassMode, o conteúdo informativo permanece (o loop detectado continua sendo dado real
    // e útil), só a linguagem de imposição incondicional muda para consultiva.
    const bypassMode = permissionRegistry.can('bypass_reflection_constraints');
    const closingFor = (enforced: string, advisory: string) => bypassMode ? advisory : enforced;

    // Detecta loop de pip/venv: se já falhou 2+ vezes por environment_limit relacionado a
    // pip ou venv, injeta diretiva crítica para forçar abordagem sem instalação de pacotes.
    // O modelo tende a ignorar as regras gerais de PEP 668 quando o blocker não menciona
    // explicitamente "ensurepip" — esta diretiva específica quebra o loop.
    const envLimitPipVenvCount = goal.blockers.filter(b =>
        b.kind === 'environment_limit' &&
        /pep\s*668|pip\s*install|venv|ensurepip|externally.managed/i.test(b.description ?? '')
    ).length;
    const pipVenvLoopDirective = envLimitPipVenvCount >= 2
        ? buildLoopDirective({
            header: `⛔ LOOP DETECTADO (${envLimitPipVenvCount} tentativas pip/venv falharam):`,
            preamble: [
                'NÃO use pip install NEM python3 -m venv — ambos estão bloqueados neste ambiente.',
                'ESTRATÉGIAS VÁLIDAS sem instalação:',
            ],
            items: [
                'python3 -c "import zipfile, shutil, os; ..." — módulo zipfile é built-in, não precisa de pip',
                'Use ferramentas nativas disponíveis no ambiente (verifique capabilities antes de planejar)',
                "sed -i 's/NomeAntigo/NovoNome/g' arquivo.xml — para edição de XML dentro de zips",
            ],
            numbered: true,
            closing: closingFor(
                'Escolha UMA dessas abordagens. Qualquer plano com pip ou venv será bloqueado automaticamente.',
                'Escolha UMA dessas abordagens — pip/venv já falharam repetidamente neste ambiente (modo GOD: sua decisão, não é imposto).',
            ),
        })
        : '';

    // Guard S3: exec_command repetitivo — proíbe a tool só quando há evidência de REPETIÇÃO
    // IDÊNTICA (mesma chamada, mesmos args), não de "falhou N vezes por motivos diferentes".
    //
    // Achado real (Sprint G / execução real, 26/08/2026 — docs/issues/027, PENDENTE até esta
    // correção): o count original somava QUALQUER blocker/attempt de exec_command, sem checar
    // `blocker.kind`. Isso conflitava com o ciclo legítimo Descobrir→Instalar→Validar da RFC-003
    // (docs/decisoes/RFC-003_AQUISICAO_CONHECIMENTO_OPERACIONAL.md), que precisa de várias
    // chamadas DISTINTAS de exec_command na sequência normal (diagnóstico, instalação, conferência)
    // — cada uma podendo falhar por um motivo novo sem que isso seja um loop. Em execução real com
    // LLM real, 2 blockers distintos (`missing_tool` → `repeated_tool_call`) já bastavam pra banir
    // exec_command e o LLM abandonava a instalação real em favor de entregar um script manual.
    //
    // `GoalEvaluator.hasIdenticalFailedAttempt()` (via `computeToolInputKey`) já é a autoridade que
    // decide "isto é a MESMA chamada de novo" — produz `blocker.kind==='repeated_tool_call'`
    // (contrato formal em `domainTypes.ts`: "mesma tool chamada com mesmos args múltiplas vezes —
    // loop sem progresso"). Esta diretiva passa a reusar esse sinal em vez de recalcular um
    // proxy próprio — não é troca de mecanismo (regex→LLM), é troca da FONTE do sinal, mesmo
    // padrão que ADR-009 já usou para o problema irmão de causalidade em OperationalKnowledge.
    const execCommandRepeatedCalls = goal.blockers.filter(
        b => b.kind === 'repeated_tool_call' && b.toolName === 'exec_command'
    ).length;

    // Falhas distintas (não repetição idêntica) continuam contadas — mas só como EVIDÊNCIA pro
    // Planner ponderar, nunca mais como gatilho de uma ordem imperativa. Mesma fonte ADITIVA de
    // antes (ARCH-016, docs/issues/006): blockers com toolName='exec_command' OU descrição
    // mencionando marp/pandoc/html2pdf, somado a StrategyDiversityGuard.extractExhaustedTools()
    // via goal.attempts — cobertura preservada, só a consequência (ordem vs fato) muda.
    const execCommandDistinctBlockers = goal.blockers.filter(
        b => b.toolName === 'exec_command' || (b.kind === 'tool_error' && /exec_command|marp|pandoc|html2pdf/i.test(b.description))
    ).length;
    // execCommandAttemptFailures já é a contagem bruta de goal.attempts — cobre a mesma fonte que
    // StrategyDiversityGuard.extractExhaustedTools() usa internamente (agrupa por toolName+failure),
    // só que sem o corte >=2 embutido (o corte de exibição é aplicado abaixo, na decisão do hint).
    const execCommandAttemptFailures = goal.attempts.filter(a => a.toolName === 'exec_command' && a.result === 'failure').length;
    const execCommandInformativeCount = Math.max(execCommandDistinctBlockers, execCommandAttemptFailures);

    const execCommandBanDirective = execCommandRepeatedCalls >= 1
        ? buildLoopDirective({
            header: `⛔ exec_command BLOQUEADO (repetiu a MESMA chamada ${execCommandRepeatedCalls}x neste goal):`,
            preamble: [
                'exec_command repetiu exatamente a mesma chamada (mesmos args) e falhou — NÃO repita essa chamada; ALTERNATIVAS obrigatórias:',
            ],
            items: [
                'Para gerar HTML/slides: use {sem toolName} — AgentLoop sintetiza diretamente com Reveal.js via CDN (sem conversão)',
                'Para converter arquivos: use a skill correspondente via {sem toolName} descrevendo a conversão desejada',
                'Para enviar resultado: use send_document com o arquivo já criado via write ou AgentLoop',
            ],
            closing: closingFor(
                'Qualquer step com toolName="exec_command" repetindo essa mesma chamada será descartado automaticamente — comandos DIFERENTES continuam permitidos.',
                'exec_command repetiu a mesma chamada neste goal (modo GOD: sua decisão, não é imposto).',
            ),
        })
        : '';
    // Evidência informativa (sem imperativo) quando há falhas distintas mas nenhuma repetição
    // idêntica — não substitui a decisão do Planner, só relata o fato, mesmo tom de
    // `blockersBlock`/`reflectionBlock` abaixo.
    const execCommandEvidenceHint = (!execCommandBanDirective && execCommandInformativeCount >= 2)
        ? `\nexec_command falhou ${execCommandInformativeCount}x neste goal com comandos DIFERENTES (não repetição idêntica) — pondere se a próxima tentativa tem chance real de produzir resultado diferente antes de insistir.\n`
        : '';

    const priorAnalysisOnly = goal.strategiesTried.filter(s =>
        /anali[sz]|leitura|ler |audit|mapear|verificar|identificar|diagnosticar/i.test(s)
    ).length;
    // Achado real (16/08/2026, campanha de tool-routing/latência, goal_1786895708302_dle1b):
    // exigir `priorIncompletes >= 1` (a MESMA falha ter acontecido antes) deixava a PRIMEIRA
    // ocorrência de goal_incomplete sem esta diretiva — e o replan seguinte repetia exatamente o
    // mesmo erro (plano com só a tool de busca, sem step de síntese), forçando outro ciclo
    // completo só para descobrir de novo o que a própria mensagem do blocker já dizia
    // explicitamente ("dados coletados, mas nenhuma resposta em texto foi entregue"). Nesse goal
    // real, isso se repetiu por 3 dos 4 replans (~90s de ~160s totais). `blocker.desc` já é o
    // fato estrutural determinante — goal_incomplete SEMPRE significa "dado existe, entrega não
    // aconteceu", nunca precisa de uma segunda ocorrência para ser diagnosticado.
    const stuckInAnalysis = blocker.kind === 'goal_incomplete' || priorAnalysisOnly >= 2;

    // Achado real (15/08/2026, goals goal_1786759490993_4ut0j e goal_1786766665070_ju0ms, mesmo
    // dia, mesmo padrão): o item 3 desta diretiva prescrevia "send_document ou write com resumo"
    // como o ÚNICO jeito de "entregar" — mesmo quando a INTENÇÃO ORIGINAL (presente no prompt,
    // ver "INTENÇÃO ORIGINAL:" acima) era uma pergunta conversacional ("qual o valor do River?",
    // "e minha posição no river atual?"). O LLM seguiu a instrução ao pé da letra: escreveu um
    // arquivo, tentou enviá-lo, e quando o envio falhou (arquivo nunca gravado de fato), o usuário
    // recebeu um erro técnico sobre o anexo em vez de uma resposta — que ele nem tinha pedido.
    // Débito já registrado em CLAUDE.md ("GoalPlanner.ts (buildReplanPrompt): implementDirective
    // é heurística embutida no Planner... nem fato para o LLM ponderar") — corrigido aqui porque
    // passou a ter dano real evidenciado, não é mais só um risco teórico.
    // Correção: a diretiva continua proibindo ficar preso em ciclos de só-leitura (fato
    // estrutural: "N ciclos leram, nenhum produziu resultado"), mas para de prescrever QUAL
    // mecanismo de entrega usar — devolve a decisão para o LLM, que já tem a intenção original no
    // mesmo prompt para julgar se a resposta é um arquivo ou uma resposta direta no chat.
    const implementDirective = stuckInAnalysis
        ? buildLoopDirective({
            header: 'ALERTA: LOOP DE ANÁLISE DETECTADO — ciclos anteriores só fizeram leitura sem produzir um resultado.',
            preamble: ['OBRIGATÓRIO neste replan:'],
            items: [
                'NÃO planeje mais steps somente de read/exec_command/list_workspace — contexto já foi coletado.',
                'PRODUZA o resultado com os dados já coletados: se a INTENÇÃO ORIGINAL pede um artefato (arquivo, código, apresentação), use write/edit; se pede uma resposta/informação, responda diretamente — nem toda entrega é um arquivo.',
                'Inclua um step final que efetivamente entregue esse resultado ao usuário, no formato que a intenção original pedir — não presuma qual é.',
            ],
            numbered: true,
            closing: closingFor(
                'Um plano que só lê, sem produzir nem entregar o resultado pedido, será rejeitado novamente.',
                'Ciclos anteriores só leram, sem produzir resultado (modo GOD: sua decisão, não é imposto).',
            ),
        })
        : '';

    // Diretiva específica para content_stub: orienta o modelo a usar AgentLoop (sem toolName)
    // em vez de tentar escrever content estático no plano JSON. Acionada quando o WriteTool
    // bloqueou por CONTENT-STUB-GATE ou quando o GoalEvaluator classificou como content_stub.
    const contentStubCount = goal.blockers.filter(b => b.kind === 'content_stub').length;
    const contentStubDirective = (contentStubCount >= 1 || blocker.kind === 'content_stub')
        ? buildLoopDirective({
            header: '⚠️ ERRO DE CONTEÚDO PLACEHOLDER — tentativas anteriores gravaram stubs em vez de conteúdo real.',
            preamble: [
                'CAUSA: o step "write" teve o campo "content" com um placeholder (ex: "[Conteúdo completo da aula]", "... (HTML completo) ...").',
                'SOLUÇÃO OBRIGATÓRIA neste replan:',
            ],
            items: [
                'NÃO use toolName="write" com content estático para documentos extensos (slides, HTML, relatórios).',
                'OMITA toolName no step de síntese — o AgentLoop gerará o conteúdo REAL com contexto dos steps anteriores.',
                'Padrão CORRETO:\n     {"id":"step_2","description":"Gere o HTML completo dos slides de Scrum com Reveal.js usando os dados pesquisados acima"} (sem toolName, sem toolArgs)',
                'O AgentLoop tem acesso ao output de web_search/read e produzirá o artefato final — você NÃO precisa pré-gerar content.',
            ],
            numbered: true,
            closing: closingFor(
                'Qualquer step com toolName="write" e content curto/placeholder será bloqueado novamente.',
                'Tentativas anteriores gravaram placeholder em vez de conteúdo real (modo GOD: sua decisão, não é imposto).',
            ),
        })
        : '';

    const milestoneInstruction = activeMilestone
        ? `\n⚠️ CONSTRUÇÃO INCREMENTAL ATIVA:
Proponha uma nova estratégia para resolver o Marco Atual. NÃO tente resolver o objetivo global ou outros marcos do roadmap ainda.
MARCO ATUAL A SER RESOLVIDO: ${activeMilestone}\n${blocoDoRoteiro(goal)}`
        : '';

    const roadmapAdjustmentInstruction = goal.allowRoadmapAdjustment
        ? `\n- AJUSTE DO ROADMAP: Se você descobrir novas dependências, blockers ou a necessidade de reordenar os marcos, você pode sugerir na propriedade JSON "adjustedRoadmap" os marcos que FALTAM, a partir do marco atual (inclusive), já reordenados (máximo de 3 a 5 marcos). O marco atual continua primeiro, com o mesmo texto: os passos deste plano são para ele. Os marcos já concluídos ficam como estão: não os repita. Caso contrário, omita essa propriedade.\n`
        : '';

    // P4: dica de retry com args corrigidos quando o blocker é de arg inválido/ausente
    const lastFailedTool = (goal.currentPlan ?? []).findLast(s => s.status === 'failed')?.toolName;
    const retryHint = (blocker.kind === 'goal_incomplete' && lastFailedTool)
        ? `\n⚡ DICA DE CORREÇÃO: A ferramenta "${lastFailedTool}" foi executada mas não produziu o resultado esperado. Antes de trocar de estratégia, considere se pode reutilizar "${lastFailedTool}" com argumentos corrigidos (ex: dry_run=false, path completo, etc.).\n`
        : '';

    // Dica específica quando o blocker é estouro de contexto por leitura de arquivo grande
    const ratioLimitHint = /ratio.?limit|capacity.?limit|estouro.*contexto|context.*overflow|contexto.*cresceu|limite.*técnico.*sistema|proporção.*contexto|html.*não.*foi.*criado|não.*gerou.*html|apenas.*txt|apenas.*texto.*criado|arquivo.*html.*ausente|entregável.*não.*produzido/i.test(blocker.description)
        ? `\n⚡ DICA CRÍTICA (ESTOURO DE CONTEXTO): A estratégia anterior falhou porque ler o arquivo inteiro no contexto excedeu o limite de proporção (ratio_limit). ` +
          `Para modificar arquivos HTML/texto grandes (> 8KB), use exec_command com Python/sed DIRETO — nunca read + write:\n` +
          `  Exemplo: exec_command → python3 -c "c=open('workspace/arquivo.html').read(); open('workspace/arquivo.html','w').write('<div>CAPA</div>\\\\n'+c)"\n` +
          `  Isso processa o arquivo SEM injetar o conteúdo no contexto do LLM.\n`
        : '';

    const diversitySection = diversityBlock ? `\n${diversityBlock}\n` : '';
    const progressSection = progressModel ? `\n${buildProgressBlock(progressModel)}\n` : '';
    // M2 (RFC-001): Evidence Provider próprio, bloco separado do reflectionBlock — conhecimento
    // operacional (ferramenta×plataforma) é um eixo distinto de padrão de falha, não deve ser
    // fundido no mesmo texto (ver docs/decisoes/RFC-001_APRENDIZADO_OPERACIONAL.md pergunta 8, matriz).
    const operationalSection = operationalHint ? `\nCONHECIMENTO OPERACIONAL APRENDIDO NESTA INSTÂNCIA:\n${operationalHint}\n` : '';

    // Informação Completa para Decidir (Sprint V1): o replanejamento recebe o pedido ÍNTEGRO ao lado do objetivo — o
    // objetivo é um resumo escrito por outro LLM, e replanejar é o momento em que mais importa saber o que foi pedido.
    return `Você é um planejador de tarefas. Um blocker foi detectado. Proponha uma NOVA estratégia.

OBJETIVO GLOBAL: ${goal.objective}
INTENÇÃO ORIGINAL: ${goal.userIntent}
${milestoneInstruction}
BLOCKER ATUAL: ${blocker.description} (tipo: ${blocker.kind})
AÇÕES SUGERIDAS PELO SISTEMA: ${blocker.suggestedActions.join('; ')}${retryHint}${ratioLimitHint}
${pipVenvLoopDirective}${execCommandBanDirective}${execCommandEvidenceHint}${contentStubDirective}${implementDirective}${escolhaDeSkills}${skillBlock}${capBlock}${strategiesBlock}${factsSection}${blockersBlock}${reflectionBlock}${operationalSection}${contextBlock}${jaObtidos}${progressSection}${diversitySection}
IMPORTANTE: Não repita estratégias já tentadas. Proponha abordagem genuinamente diferente.

${buildToolContracts(availableTools)}

Responda APENAS com JSON válido (sem markdown):
{
  "steps": [
    {
      "id": "step_1",
      "description": "descrição curta",
      ${campoDoResumoParaOUsuario()},
      "toolName": "nome_da_ferramenta",
      "toolArgs": { "argumento": "valor" }
    }
  ],
  "strategy": "descrição de 1 linha da nova estratégia",
  "skills": ["nome-da-skill"],
  "adjustedRoadmap": ["Marco 1...", "Marco 2..."],
${campoDosCriteriosDeSucesso()}
}

${regrasDosCriteriosDeSucesso()}
Os critérios descrevem o que deve ser verdade com ESTE plano novo: os do plano anterior deixam de valer. Não cite ferramenta que este plano não usa.

Máximo 3 steps. Se o blocker for 'missing_tool', inclua step de instalação como primeiro step.
${roadmapAdjustmentInstruction}
REFERÊNCIA DE ARGS OBRIGATÓRIOS:
${buildRequiredArgsReference()}

${buildBatchCollectionBlock()}

${regraDoValorQueOutroPassoTraz()}

REGRAS CRÍTICAS para blocker 'environment_limit':
- Se o blocker mencionar PEP 668 ou 'externally-managed':
  → NÃO use pip install direto nem --break-system-packages.
  → Use venv: python3 -m venv venv && venv/bin/pip install <pacote> && venv/bin/python script.py
  → Se venv também falhar, use módulos built-in do Python (zipfile, json, csv, os, shutil).
- Se o blocker mencionar 'ensurepip not available' ou 'python3-venv não instalado':
  → NÃO use python3 -m venv. Use módulos built-in ou skills disponíveis (ver INSTRUÇÕES DE SKILL acima).
  → Verifique capabilities do ambiente antes de planejar qualquer comando de conversão.`.trim();
}

function buildRoadmapPrompt(goal: Goal, availableTools: string[], skillContext?: string, _runtimeContext?: string, capabilityContext?: string, skillsSummary?: string): string {
    const capBlock = PromptComposer.buildCompactEnv(capabilityContext ?? '', goal.objective, skillsSummary);
    const skillBlock = skillContext ? `\nINSTRUÇÕES DE SKILL:\n${skillContext}\n` : '';
    
    return `Você é um arquiteto de software especialista em desenvolvimento ágil e seguro. Crie um roadmap de desenvolvimento incremental para o objetivo abaixo.
    
OBJETIVO GLOBAL DO USUÁRIO: ${goal.objective}
INTENÇÃO ORIGINAL: ${goal.userIntent}
${capBlock ? `\n${capBlock}\n` : ''}${skillBlock}
Ferramentas disponíveis: ${availableTools.join(', ')}

Divida o desenvolvimento em um roadmap de 3 a 5 marcos (milestones) sequenciais e incrementais.
Regras do Roadmap Incremental:
1. O Marco 1 DEVE ser de análise de arquitetura, dependências, capabilities do ambiente e estruturação inicial.
2. Cada marco seguinte deve ser extremamente focado (ex: "criar map.js", "criar tower.js"), contendo apenas uma parte lógica que possa ser executada e validada de forma independente.
3. Não crie marcos genéricos ou grandes demais. Menos é mais: queremos ciclos pequenos e auditáveis.

Responda APENAS com JSON válido (sem markdown, sem tags, sem texto extra):
{
  "roadmap": [
    "Marco 1: Explorar o ambiente, analisar dependências e estruturar a inicialização do projeto.",
    "Marco 2: Implementar o mapa..."
  ]
}`.trim();
}

// Extrai caminhos Unix absolutos do texto (mínimo 2 segmentos: /a/b ou mais).
// Usado para preservar caminhos literais informados pelo usuário no prompt de planejamento.
// Aceita um caminho se, após normalização, ele apontar para dentro do WORKSPACE_DIR.
// Rejeita apenas caminhos fora do workspace ou tentativas de path traversal.
function extractUnixPaths(text: string): string[] {
    const workspaceDir = path.resolve(process.env.WORKSPACE_DIR ?? path.join(process.cwd(), 'workspace'));
    // Remove URLs antes de extrair para não capturar paths locais embutidos em URLs
    const sanitized = text
        .replace(/file:\/\/\/[^\s"')]+/gi, '')
        .replace(/https?:\/\/[^\s"')]+/gi, '');
    const matches = sanitized.match(/\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+/g) ?? [];
    return [...new Set(matches)].filter(p => {
        // Aceita somente se o path, após normalização, pertencer ao WORKSPACE_DIR.
        // Rejeita paths de outras máquinas, paths de sistema e tentativas de traversal.
        const rel = path.relative(workspaceDir, path.normalize(p));
        return !rel.startsWith('..') && !path.isAbsolute(rel);
    });
}

// PLACEHOLDER_ARG_PATTERN vem de shared/placeholderPatterns.ts (fonte única, também usada
// por RiskAnalyzer e por read_tool/write_tool em runtime — antes eram 3 cópias divergentes).
// Re-exportado aqui por compatibilidade com quem já importa de GoalPlanner.
export { PLACEHOLDER_ARG_PATTERN };

// ── Validação de args obrigatórios ────────────────────────────────────────────

export function detectMissingRequiredArgs(tool: string, args: Record<string, unknown>): string | null {
    if (tool === 'read' && !args['path']) {
        return "sem 'path' obrigatório";
    }
    if (tool === 'write' && !args['path']) {
        return "sem 'path' obrigatório";
    }
    if (tool === 'edit') {
        const hasReplace = args['oldText'] !== undefined && args['newText'] !== undefined;
        const hasPatch   = args['startLine'] !== undefined && args['endLine'] !== undefined && args['content'] !== undefined;
        const hasAppend  = args['append'] === true && args['content'] !== undefined;
        if (!hasReplace && !hasPatch && !hasAppend) {
            return "sem args obrigatórios (oldText+newText | startLine+endLine+content | append+content)";
        }
    }
    if (tool === 'send_document' && !args['file_path']) {
        return "sem 'file_path' obrigatório";
    }
    if (tool === 'send_audio' && !args['text']) {
        return "sem 'text' obrigatório";
    }
    if (tool === 'weather' && !args['city']) {
        return "sem 'city' obrigatório";
    }
    if (tool === 'read_document' && !args['filename'] && !args['file_path'] && !args['path']) {
        return "sem 'filename' obrigatório";
    }
    if (tool === 'browser') {
        // S501: a mesma regra que a própria tool aplica (fonte única: faltaArgumentoDoNavegador).
        const falta = faltaArgumentoDoNavegador(args);
        if (falta) return falta;
    }
    if (tool === 'web_navigate') {
        const action = String(args['action'] ?? '').trim();
        const VALID_NAVIGATE_ACTIONS = new Set(['search', 'open', 'follow_link']);
        if (!action) return "sem 'action' obrigatório (use: search|open|follow_link)";
        if (!VALID_NAVIGATE_ACTIONS.has(action)) return `action='${action}' inválida — use: search|open|follow_link`;
        if (action === 'search' && !args['query']) return "action=search exige 'query'";
        if (action === 'open' && !args['url']) return "action=open exige 'url'";
        if (action === 'follow_link' && (!args['url'] || !args['link_text'])) return "action=follow_link exige 'url' + 'link_text'";
    }
    // crypto_analysis já era documentado no prompt como exigindo 'type' válido e, para
    // type="detail", um único 'symbol' — mas nunca teve checagem determinística aqui (ao
    // contrário de weather/web_navigate/send_document/send_audio acima). Sem isso, um plano
    // com type ausente/inválido ou com múltiplas moedas amontoadas em 'symbol' passava direto
    // pra execução: a tool cai num fallback SILENCIOSO (type inválido → "sangrando", uma lista
    // de moedas em queda sem relação com o pedido) em vez de retornar erro — o usuário recebe
    // dados de moedas completamente diferentes das que pediu, sem nenhum sinal de que algo
    // deu errado. Evidência real: 2026-07-05, goal_1783269002590_inaml.
    if (tool === 'crypto_analysis') {
        const type = String(args['type'] ?? '').trim().toLowerCase();
        const VALID_CRYPTO_TYPES = new Set(['sangrando', 'gainers', 'losers', 'top100', 'detail']);
        if (!type) return "sem 'type' obrigatório (use: sangrando|gainers|losers|top100|detail)";
        if (!VALID_CRYPTO_TYPES.has(type)) return `type='${type}' inválido — use: sangrando|gainers|losers|top100|detail`;
        if (type === 'detail') {
            const symbol = String(args['symbol'] ?? '').trim();
            if (!symbol) return "type=detail exige 'symbol' (ex: btc, eth, sol)";
            const symbolParts = symbol.split(/[,;\s]+/).filter(Boolean);
            if (symbolParts.length > 1) return `symbol='${symbol}' parece conter mais de uma moeda — use uma chamada de crypto_analysis por moeda`;
        }
    }
    return null;
}

// ── GoalPlanner ───────────────────────────────────────────────────────────────

// Configurável via PLANNER_MODEL — usar nome de modelo compatível com DEFAULT_PROVIDER
// Sem padrão embutido (issue 019): quando o operador não configura, quem decide o modelo é o
// provedor ativo — via getProviderWithModel() sem modelo. Um nome de modelo de NUVEM como padrão
// aqui era enviado ao provedor em uso, e numa instalação só-local ele não existe.
const PLANNER_MODEL_DEFAULT = process.env.PLANNER_MODEL || '';

export class GoalPlanner {
    private model: string = PLANNER_MODEL_DEFAULT;

    /** O modelo do planejador escolhido pelo usuário ('' = o padrão do provedor escolhido). Usado também pelo aprendizado de skills (ADR-017). */
    getModel(): string { return this.model; }
    private skillContext: string | undefined;
    /**
     * ADR-059, incremento 4: o MESMO SkillLoader do agente (pasta `SKILLS_DIR`), injetado pelo GoalOrchestrator. Antes o
     * planejador lia sempre `./skills`, e o agente a pasta configurada: com `SKILLS_DIR` em outra pasta, o planejador escolheria
     * nomes que o passo não acha. Sem injeção (testes), `./skills`, como antes.
     */
    private readonly skillLoader: SkillLoader;
    private skillsSummaryCache: { summary: string; loadedAt: number } | null = null;
    private static readonly SKILLS_CACHE_TTL_MS = 60_000;
    private readonly classifyContentStub: ContentStubClassifier;

    constructor(
        private readonly providerFactory: ProviderFactory,
        private readonly reflectionMemory: ReflectionMemory,
        /** Injeção de teste — quando omitido, usa o classificador LLM real via providerFactory. */
        classifyContentStub?: ContentStubClassifier,
        /** M2 (RFC-001) — opcional: sem ele, o bloco de conhecimento operacional aprendido
         *  simplesmente não aparece no prompt, mesmo fail-open que os demais Evidence Providers. */
        private readonly operationalKnowledge?: OperationalKnowledge,
        /** RFC-002 — opcional: sem ele, o bloco de Casos semelhantes simplesmente não aparece
         *  no prompt de plan(), mesmo fail-open que os demais Evidence Providers. */
        private readonly caseMemory?: CaseMemory,
        skillLoader?: SkillLoader,
    ) {
        this.classifyContentStub = classifyContentStub ?? makeContentStubClassifier(providerFactory);
        this.skillLoader = skillLoader ?? new SkillLoader();
    }

    setModel(model: string): void {
        if (model) this.model = model;
    }

    private loadSkillsSummary(): string {
        if (this.skillsSummaryCache &&
            Date.now() - this.skillsSummaryCache.loadedAt < GoalPlanner.SKILLS_CACHE_TTL_MS) {
            return this.skillsSummaryCache.summary;
        }
        try {
            const skills = this.skillLoader.loadAll();
            // ADR-059: a mesma lista de títulos do agente e do juiz de suficiência (descrição cortada e declarada, sem as de
            // outro sistema). Antes: a descrição inteira das 86 skills, ~4,4 mil tokens em todo plano e replano.
            const summary = indiceDeSkills(skills, { recuo: '  ' }).texto;
            this.skillsSummaryCache = { summary, loadedAt: Date.now() };
            return summary;
        } catch {
            return '';
        }
    }

    private async callPlannerLLM(messages: LLMMessage[], timeoutMs: number, phase: string = 'plan', goalId?: string): Promise<{ status: string; content: string }> {
        // Reusa a mesma cadeia de resiliência multi-provider que AgentLoop e a validação de
        // goal já usam (chatWithFallback) — antes esta chamada ia direto a getProviderWithModel(),
        // um único provider fixo, sem fallback: se o modelo desta role (ex: "analysis") estivesse
        // fora do ar, plan()/replan() degradavam direto para o plano genérico de 1 step, mesmo
        // havendo outro provider saudável disponível (achado do incidente River #2, 11/08/2026).
        // modelOverride=this.model preserva o modelo desta role na tentativa do provider padrão;
        // providers seguintes usam o próprio modelo default, conforme a semântica já corrigida
        // pela S173 (ownership do modelOverride).
        // Issue 038 (22/09/2026, reproduzido ao vivo gerando PPTX): planejamento raciocina bastante
        // antes de emitir o JSON do plano — o teto de "thinking" pensado pra chat curto abortava
        // esse raciocínio legítimo, cascateando pro fallback llamafile morto. reasoningIntensive
        // aplica o mesmo fator (4×) já calibrado pra chamadas de validação (auxTimeout.ts).
        const result = await this.providerFactory.chatWithFallback(messages, undefined, undefined, timeoutMs, undefined, this.model, { funcao: 'plannerModel', reasoningIntensive: true, diag: { component: 'GoalPlanner', role: 'planner', phase, goalId } });
        if (result.status !== 'success') {
            const lastAttempt = result.attempts[result.attempts.length - 1];
            log.warn(`[GoalPlanner] callPlannerLLM failed: model=${this.model} status=${result.status} providersTried=${result.attempts.length} lastError="${(lastAttempt?.errorMessage ?? '').slice(0, 300)}"`);
        }
        return { status: result.status, content: result.content };
    }

    setSkillContext(context: string): void {
        this.skillContext = context || undefined;
    }

    /**
     * Expõe a lista de skills disponíveis para Q1 (contextualize) e Q2 (RiskAnalyzer).
     * Reutiliza a instância e o cache já existentes — sem nova instância de SkillLoader.
     */
    getAvailableSkills(): import('../skills/SkillLoader').Skill[] {
        return this.skillLoader.loadAll();
    }

    async plan(goal: Goal, runtimeContext?: string, capabilityContext?: string, activeMilestone?: string): Promise<PlanResult> {
        log.info(`[GoalPlanner] plan start goal=${goal.id} model=${this.model} contextLen=${runtimeContext?.length ?? 0}`);

        const availableTools = ToolRegistry.getEnabled().map(t => t.name);

        // S4: "Existe evidência histórica de alta confiança relevante para a primeira
        // tentativa?" — reaproveita findHardConstraints() (S3a, mesmo método que já
        // serve o RiskAnalyzer), não uma API nova. Só a camada de CONSTRAINT (90% de
        // falha) se aplica aqui: não há blocker ainda (findBlockerLessons não cabe),
        // nenhuma tool foi escolhida (findToolFailures isolado não tem alvo), e
        // IntentCategory não existe no caminho de goal — é exclusivo do AgentLoop
        // direto (findCategoryHints não se aplica). Sucesso local (step/tool/commit)
        // deliberadamente NÃO é usado — nenhum deles comprova que uma ESTRATÉGIA
        // atingiu o objetivo do usuário, só que uma peça isolada funcionou (decisão
        // documentada no relatório da S4; memória de estratégias bem-sucedidas é a S5).
        // Enquadrado como evidência histórica, não ordem — mas como findHardConstraints
        // já filtra por 90% de falha, manter a linguagem direta ("NÃO use X") é
        // apropriado aqui (é o caso que as instruções da S4 já permitem).
        const priorEvidence = this.reflectionMemory.findHardConstraints(availableTools);
        let enrichedContext = runtimeContext ?? '';
        if (priorEvidence.length > 0) {
            log.debug(`[GoalPlanner] plan: evidência histórica injetada (${priorEvidence.length} restrição(ões))`);
            const evidenceBlock = `[EVIDÊNCIA HISTÓRICA — sinal a considerar antes de escolher a ferramenta]\n${priorEvidence.map(c => `- ${c}`).join('\n')}`;
            // ADR-047: no início — o orçamento de memória (enforceMemoryBudget) corta o FIM do contexto, e esta evidência
            // substituiu a poda do RiskAnalyzer (D3-b): cortada, o planejador não a veria de jeito nenhum.
            enrichedContext = enrichedContext ? `${evidenceBlock}\n\n${enrichedContext}` : evidenceBlock;
        }

        // RFC-002 (24/07): "já resolvi algo suficientemente relacionado a ESTE objetivo, com
        // operação compatível?" — só depende do objective, disponível antes de qualquer plano
        // existir. Substitui a consulta fire-and-forget que existia em GoalExecutionLoop (nunca
        // lida pelo chamador) por uma consulta real, cujo resultado efetivamente chega ao prompt.
        const caseEvidence = await this.caseMemory?.buildCaseEvidenceHint(goal.objective) ?? '';
        if (caseEvidence) {
            log.info(`[CASE-EVIDENCE-INJECT] goal=${goal.id} chars=${caseEvidence.length} — casos semelhantes incluídos no contexto de planejamento`);
            enrichedContext = enrichedContext ? `${enrichedContext}\n\n${caseEvidence}` : caseEvidence;
        }

        const skillsSummary  = this.loadSkillsSummary();
        const toolDescriptions = buildToolDescriptions(availableTools);
        const prompt         = buildPlanPrompt(goal, availableTools, this.skillContext, enrichedContext, capabilityContext, skillsSummary, activeMilestone, toolDescriptions);
        const capBlock       = PromptComposer.buildCompactEnv(capabilityContext ?? '', `${goal.objective} ${goal.userIntent}`);
        const messages: LLMMessage[] = [{ role: 'user', content: prompt }];

        PromptComposer.recordPlan(prompt.length, capBlock.length, 0, enrichedContext.length);

        try {
            // S7 apontou que um timeout fixo curto abortava planos iniciais complexos (goals de
            // slides/relatórios/código extenso), caindo no fallbackPlan degradado — a correção
            // na época foi só aumentar o número fixo (45s→90s). O mesmo padrão reapareceu no
            // replan (ver computeDynamicTimeout) porque um valor fixo nunca escala com o tamanho
            // real do prompt — agora escala com o contexto em vez de arriscar repetir o bug.
            const { timeoutMs } = computeDynamicTimeout(messages);
            const result = await this.callPlannerLLM(messages, timeoutMs, 'plan', goal.id);

            if (result.status !== 'success') {
                log.warn(`[GoalPlanner] plan failed: model=${this.model} status=${result.status} raw="${result.content.slice(0, 150)}"`);
                return this.fallbackPlan(goal);
            }

            let parsed = await this.parsePlanResponse(result.content, goal.userIntent);
            if (parsed.steps.length === 0) {
                log.warn(`[GoalPlanner] plan empty after parse: model=${this.model} raw="${result.content.slice(0, 200)}"`);
                const retried = await this.retryWithMinimalPrompt(goal, 'plan');
                if (retried) parsed = retried;
                else return this.fallbackPlan(goal);
            }

            const steps = this.prependPathValidation(goal, parsed.steps);
            log.info(`[GoalPlanner] plan ok: steps=${steps.length} strategy="${parsed.strategy}" tools=[${steps.map(s => s.toolName ?? 'agentloop').join(',')}]`);
            PromptComposer.logMetrics();
            // 18/12/2026: os critérios de sucesso que o planejador escreveu chegam ao objetivo. Desde o 1º commit do laço
            // (247c689, 29/05) o parse os lia e o plano os descartava — o trace real mostrava "criteria":[]. Eles entram
            // como fato para o juiz de conclusão, não como atalho de aprovação (validateGoalCompletion).
            return { steps, strategy: parsed.strategy, ...(parsed.skills ? { skills: parsed.skills } : {}),
                ...(parsed.successCriteria?.length ? { successCriteria: parsed.successCriteria } : {}),
                // Mesmo defeito, mesmo commit: o prompt de construção pede o roadmap ajustado e o laço o aplica
                // (GoalExecutionLoop.aplicarRoadmapAjustado), mas o plano o descartava.
                ...(parsed.adjustedRoadmap?.length ? { adjustedRoadmap: parsed.adjustedRoadmap } : {}),
                ...(parsed.avisoDeInicio ? { avisoDeInicio: parsed.avisoDeInicio } : {}) };
        } catch (err) {
            log.warn(`[GoalPlanner] plan exception: model=${this.model} err="${String(err).slice(0, 100)}"`);
            return this.fallbackPlan(goal);
        }
    }

    async replan(goal: Goal, blocker: GoalBlocker, runtimeContext?: string, capabilityContext?: string, activeMilestone?: string, progressModel?: GoalProgressModel): Promise<PlanResult> {
        log.info(`[GoalPlanner] replan start goal=${goal.id} model=${this.model} blocker=${blocker.kind} contextLen=${runtimeContext?.length ?? 0}`);

        // P4 observabilidade: registra a decisão de replanejamento com causa raiz detectável
        const lastFailedStep = (goal.currentPlan ?? [])
            .findLast(s => s.status === 'failed');
        const lastTool = lastFailedStep?.toolName;
        const retryWithCorrectedArgs = blocker.kind === 'goal_incomplete' && lastTool
            ? `retry ${lastTool} with corrected args`
            : 'new_strategy';
        log.info(
            `[REPLAN-DECISION]` +
            ` goal=${goal.id}` +
            ` failed_step=${lastFailedStep?.id ?? 'none'}` +
            ` failed_tool=${lastTool ?? 'none'}` +
            ` root_cause=${blocker.kind}` +
            ` blocker_desc="${blocker.description.slice(0, 120)}"` +
            ` selected_strategy=${retryWithCorrectedArgs}` +
            ` replan_budget=${goal.replanBudget}`
        );

        // S3b: "Dado o que acabou de bloquear/falhar, o que já aprendemos que evita
        // repetir a mesma estratégia?" — findBlockerLessons() decide internamente
        // se busca por tool_used (blocker.toolName presente) ou por failure_type
        // (blocker.kind, quando não há ferramenta específica) — elimina de vez o
        // mismatch de prefixo entre escrita (sempre tool_-prefixado) e leitura
        // (fallback sem prefixo) que existia aqui: a nova consulta não usa prefixo
        // de string em lugar nenhum, só colunas tipadas.
        const reflectionHint = this.reflectionMemory.findBlockerLessons(blocker);
        if (reflectionHint) {
            log.debug(`[GoalPlanner] reflectionHint injected (${reflectionHint.length} chars)`);
        }

        // M2 (RFC-001): só consulta quando o blocker tem uma dependência ausente identificada —
        // missingDependency (ex: 'yq'), NUNCA blocker.toolName (ex: 'exec_command', a tool que
        // falhou) — OperationalKnowledge é chaveado por (dependência, plataforma), não por tool.
        const operationalHint = blocker.missingDependency
            ? (this.operationalKnowledge?.buildEvidenceHint(blocker.missingDependency) ?? '')
            : '';
        if (operationalHint) {
            log.info(`[OPKNOW-INJECT] goal=${goal.id} dependency=${blocker.missingDependency} chars=${operationalHint.length} — conhecimento operacional incluído no contexto de replan`);
        }

        const skillsSummary     = this.loadSkillsSummary();
        const availableTools    = ToolRegistry.getEnabled().map(t => t.name);
        // ADR-047 (D3-b): a mesma evidência histórica do plan(). A taxa de falha ≥90% deixou de podar o passo no
        // RiskAnalyzer; chega ao replano como fato, e o planejador decide. No início do contexto, pelo mesmo motivo do plan().
        const evidenciaDoReplano = this.reflectionMemory.findHardConstraints(availableTools);
        if (evidenciaDoReplano.length > 0) {
            log.debug(`[GoalPlanner] replan: evidência histórica injetada (${evidenciaDoReplano.length} restrição(ões))`);
            const blocoDeEvidencia = `[EVIDÊNCIA HISTÓRICA — sinal a considerar antes de escolher a ferramenta]\n${evidenciaDoReplano.map(c => `- ${c}`).join('\n')}`;
            runtimeContext = runtimeContext ? `${blocoDeEvidencia}\n\n${runtimeContext}` : blocoDeEvidencia;
        }
        const compressedRefl    = PromptComposer.compressReflection(reflectionHint);
        const goalText          = `${goal.objective} ${goal.userIntent}`;
        const capBlock          = PromptComposer.buildCompactEnv(capabilityContext ?? '', goalText, undefined, compressedRefl);
        const diversityConstraints = StrategyDiversityGuard.buildConstraints(goal);
        log.debug(
            `[GoalPlanner] diversity constraints:` +
            ` forbidden=${diversityConstraints.forbiddenFingerprints.length}` +
            ` exhausted=${diversityConstraints.exhaustedTools.length}`
        );
        // Campanha A: bloco de fatos do histórico dos attempts. Opt-in explícito, lido a cada chamada:
        //   REPLAN_FACTS=shadow → só mede e loga [REPLAN-FACTS]; o prompt NÃO é alterado (S-A2).
        //   REPLAN_FACTS=on     → o bloco entra no prompt de replan (S-A4, exceção declarada à regra "acrescentar
        //                         sem retirar" — D1, sob flag, para medir efeito). `retryWithMinimalPrompt` NÃO o recebe (D6).
        //   qualquer outro valor/ausente → desligado: prompt idêntico, byte a byte, ao anterior.
        const factsMode  = process.env.REPLAN_FACTS;
        const factsBlock = factsMode === 'on' || factsMode === 'shadow' ? buildAttemptFactsBlock(goal.attempts) : '';
        const prompt            = buildReplanPrompt(goal, blocker, reflectionHint, availableTools, runtimeContext, capabilityContext, skillsSummary, activeMilestone, this.skillContext, diversityConstraints.promptBlock, progressModel, operationalHint, factsMode === 'on' ? factsBlock : undefined);
        if (factsMode === 'shadow' || factsMode === 'on') {
            log.info(
                `[REPLAN-FACTS] goal=${goal.id} mode=${factsMode} attempts=${goal.attempts.length} factsChars=${factsBlock.length}` +
                ` promptChars=${prompt.length} ratio=${(factsBlock.length / Math.max(prompt.length, 1)).toFixed(3)}`
            );
            if (factsBlock) log.debug(`[REPLAN-FACTS] block:\n${factsBlock}`);
        }
        const messages: LLMMessage[] = [{ role: 'user', content: prompt }];

        PromptComposer.recordReplan();
        PromptComposer.recordPlan(prompt.length, capBlock.length, compressedRefl.length, runtimeContext?.length ?? 0);

        try {
            // Timeout fixo de 45s abortava replans com contexto grande (reproduzido ao vivo em
            // 10/07: prompt ~73KB após SAFETY-GUARD context_growth, stream abortado aos exatos
            // 45021ms, "replan empty after parse" consumindo replanBudget à toa) — ver
            // computeDynamicTimeout e o mesmo problema já documentado em plan() (comentário S7).
            const { timeoutMs } = computeDynamicTimeout(messages);
            const result = await this.callPlannerLLM(messages, timeoutMs, 'replan', goal.id);

            if (result.status !== 'success') {
                log.warn(`[GoalPlanner] replan failed: model=${this.model} status=${result.status} raw="${result.content.slice(0, 150)}"`);
                return this.emergencyFallback(goal, blocker);
            }

            let parsed = await this.parsePlanResponse(result.content, goal.userIntent);
            if (parsed.steps.length === 0) {
                log.warn(`[GoalPlanner] replan empty after parse: model=${this.model} raw="${result.content.slice(0, 200)}"`);
                const retried = await this.retryWithMinimalPrompt(goal, 'replan');
                if (retried) parsed = retried;
                else return this.emergencyFallback(goal, blocker);
            }

            const steps = this.prependPathValidation(goal, parsed.steps);
            log.info(`[GoalPlanner] replan ok: steps=${steps.length} strategy="${parsed.strategy}" tools=[${steps.map(s => s.toolName ?? 'agentloop').join(',')}]`);

            const prevTools = (goal.currentPlan ?? []).map(s => (s as { toolName?: string }).toolName ?? 'agentloop').join(',');
            const newTools  = steps.map(s => s.toolName ?? 'agentloop').join(',');
            const prevStrategy = goal.cycleFocus ?? '';
            log.info('REPLAN_DIFF',
                `goal=${goal.id}` +
                ` prev_tools="${prevTools}"` +
                ` new_tools="${newTools}"` +
                ` structurally_identical=${prevTools === newTools}` +
                ` strategy_changed=${prevStrategy !== parsed.strategy}` +
                ` prev_strategy="${prevStrategy.slice(0, 80)}"` +
                ` new_strategy="${parsed.strategy.slice(0, 80)}"`
            );

            PromptComposer.logMetrics();
            // Os critérios do replano (ver plan()): o laço já os junta aos preservados (GoalExecutionLoop, replan).
            return { steps, strategy: parsed.strategy, ...(parsed.skills ? { skills: parsed.skills } : {}),
                ...(parsed.successCriteria?.length ? { successCriteria: parsed.successCriteria } : {}),
                ...(parsed.adjustedRoadmap?.length ? { adjustedRoadmap: parsed.adjustedRoadmap } : {}) };
        } catch (err) {
            log.warn(`[GoalPlanner] replan exception: model=${this.model} err="${String(err).slice(0, 100)}"`);
            return this.emergencyFallback(goal, blocker);
        }
    }

    async planRoadmap(goal: Goal, runtimeContext?: string, capabilityContext?: string): Promise<string[]> {
        log.info(`[GoalPlanner] planRoadmap start goal=${goal.id} model=${this.model}`);

        const availableTools = ToolRegistry.getEnabled().map(t => t.name);
        const skillsSummary  = this.loadSkillsSummary();
        const prompt         = buildRoadmapPrompt(goal, availableTools, this.skillContext, runtimeContext, capabilityContext, skillsSummary);
        const messages: LLMMessage[] = [{ role: 'user', content: prompt }];

        try {
            // Mesmo racional de plan()/replan() — ver computeDynamicTimeout.
            const { timeoutMs } = computeDynamicTimeout(messages);
            const result = await this.callPlannerLLM(messages, timeoutMs, 'roadmap', goal.id);

            if (result.status !== 'success') {
                log.warn(`[GoalPlanner] planRoadmap failed status=${result.status}`);
                return this.fallbackRoadmap(goal);
            }

            const cleaned = result.content
                .replace(/```json\n?/g, '')
                .replace(/```\n?/g, '')
                .trim();
            const parsed = JSON.parse(cleaned);
            const roadmap = Array.isArray(parsed.roadmap) ? parsed.roadmap : [];
            
            if (roadmap.length === 0) {
                return this.fallbackRoadmap(goal);
            }
            
            log.info(`[GoalPlanner] planned roadmap with ${roadmap.length} milestones`);
            return roadmap;
        } catch (err) {
            log.warn(`[GoalPlanner] planRoadmap exception: ${String(err)}`);
            return this.fallbackRoadmap(goal);
        }
    }

    private fallbackRoadmap(goal: Goal): string[] {
        return [
            "Marco 1: Analisar os requisitos do projeto, dependências do ambiente e preparar a estrutura de diretórios.",
            `Marco 2: Implementar e testar as funcionalidades necessárias para atingir o objetivo: ${goal.objective}`
        ];
    }

    // ── Parsing ───────────────────────────────────────────────────────────────

    /**
     * ADR-059, incremento 4: o campo `skills` do plano conferido contra as skills que valem neste sistema (o mesmo
     * `getSkillParaCarregar` do agente). Forma, não significado: nome que não existe sai, e o log diz qual. Campo ausente ou
     * que não é lista → `undefined` (o planejador não disse).
     */
    private skillsConferidas(campo: unknown): string[] | undefined {
        if (!Array.isArray(campo)) return undefined;
        const pedidas = [...new Set(campo.filter((n): n is string => typeof n === 'string').map(n => n.trim()).filter(Boolean))];
        const validas = pedidas.filter(n => this.skillLoader.getSkillParaCarregar(n));
        const desconhecidas = pedidas.filter(n => !validas.includes(n));
        log.info(`[SKILLS-DO-PLANO] escolhidas=${validas.join(',') || '-'}` + (desconhecidas.length ? ` desconhecidas=${desconhecidas.join(',')}` : ''));
        return validas;
    }

    private async parsePlanResponse(content: string, pedidoDoUsuario?: string): Promise<PlanResult> {
        try {
            const cleaned = content
                .replace(/```json\n?/g, '')
                .replace(/```\n?/g, '')
                .trim();

            const parsed = JSON.parse(cleaned);
            const rawSteps = Array.isArray(parsed.steps) ? parsed.steps : [];
            const adjustedRoadmap = Array.isArray(parsed.adjustedRoadmap) ? parsed.adjustedRoadmap : undefined;

            // P1 — telemetria de truncamento: mede se o limite de 6 steps está descartando
            // steps relevantes do LLM sem alterar comportamento do slice.
            const rawCount = rawSteps.length;
            const truncatedCount = Math.max(0, rawCount - 6);
            const containsWrite = rawSteps.some((s: Record<string, unknown>) => String(s['toolName'] ?? '') === 'write');
            const containsWriteInTruncated = rawSteps.slice(6).some((s: Record<string, unknown>) => String(s['toolName'] ?? '') === 'write');
            if (rawCount > 0) {
                log.info(
                    `[PLANNER-METRICS]` +
                    ` rawSteps=${rawCount}` +
                    ` truncatedSteps=${truncatedCount}` +
                    ` wasTruncated=${truncatedCount > 0}` +
                    ` containsWrite=${containsWrite}` +
                    ` writeInTruncated=${containsWriteInTruncated}`
                );
            }

            // Etapa 2 da consolidação do pipeline de planejamento: sanitização de steps
            // extraída para sanitizePlanSteps.ts (compartilhada com RiskAnalyzer na Etapa 3).
            // Comportamento idêntico ao que existia inline aqui antes.
            const { steps } = await sanitizePlanSteps(
                rawSteps.slice(0, 6),
                ToolRegistry,
                '[GoalPlanner]',
                detectMissingRequiredArgs,
                this.classifyContentStub,
                undefined,
                pedidoDoUsuario,   // Sprint V4
            );

            // Parseia e valida os successCriteria
            const VALID_CHECKS = new Set<string>(['tool_succeeded', 'output_not_contains', 'output_contains', 'file_exists', 'response_produced']);
            const rawCriteria = Array.isArray(parsed.successCriteria) ? parsed.successCriteria : [];
            const successCriteria: SuccessCriterion[] = rawCriteria
                .slice(0, 3)
                .filter((c: Record<string, unknown>) => c.id && c.description && VALID_CHECKS.has(String(c.check ?? '')))
                .map((c: Record<string, unknown>): SuccessCriterion => ({
                    id: String(c.id),
                    description: String(c.description),
                    check: String(c.check) as CriterionCheck,
                    tool: c.tool ? String(c.tool) : undefined,
                    value: c.value ? String(c.value) : undefined,
                    status: 'pending',
                }));

            const skills = this.skillsConferidas(parsed.skills);
            const avisoDeInicio = textoDoAvisoDeInicio(parsed.avisoDeInicio);
            return { steps, strategy: String(parsed.strategy ?? ''), adjustedRoadmap, successCriteria, ...(skills ? { skills } : {}),
                ...(avisoDeInicio ? { avisoDeInicio } : {}) };
        } catch (err) {
            // Issue 056 (F1): antes o erro era engolido em silêncio e o log só dizia "plan empty", com os
            // primeiros 120 chars — que num JSON válido no início não explicam nada (05/10/2026: modelo local,
            // plano completo e plano mínimo descartados, goal caiu no plano direto e terminou em falso
            // sucesso). O MOTIVO do parse e o FIM da resposta (onde costuma estar o texto extra ou o corte).
            const raw = String(content ?? '');
            log.warn(
                `[GoalPlanner] plan JSON inválido: ${errorMessage(err).slice(0, 160)}` +
                ` | chars=${raw.length} | fim="${raw.slice(-200).replace(/\s+/g, ' ')}"`
            );
            return { steps: [], strategy: '' };
        }
    }

    // ── Injeção determinística de validação de paths ──────────────────────────

    /**
     * Quando o userIntent menciona caminhos Unix absolutos, injeta um step de
     * verificação (exec_command ls) ANTES do primeiro step do plano.
     *
     * Motivação: o LLM de planejamento frequentemente trunca ou reconstrói paths
     * (ex: omite "workspace/" do meio do caminho), causando falhas de "No such
     * file or directory" que consomem todo o replanBudget em navegação de
     * diretório. Verificar o path com os dados literais do usuário, antes de
     * qualquer operação de escrita/leitura, falha rápido na primeira tentativa e
     * direciona o replan com a informação correta.
     *
     * Não injeta quando:
     *   - O plano não tem steps com exec_command/edit/read/write (sem file ops)
     *   - O primeiro step já é uma verificação de path (test -d, ls, find)
     *   - Nenhum path Unix foi encontrado no userIntent
     */
    private prependPathValidation(goal: Goal, steps: PlanStep[]): PlanStep[] {
        const userPaths = extractUnixPaths(goal.userIntent);
        if (userPaths.length === 0) return steps;

        // Só injeta se o plano envolve operações de arquivo
        const hasFileOps = steps.some(s =>
            s.toolName === 'exec_command' || s.toolName === 'edit' ||
            s.toolName === 'read' || s.toolName === 'write'
        );
        if (!hasFileOps) return steps;

        // Não injeta se o primeiro step já é uma verificação de path
        const firstCmd = String(steps[0]?.toolArgs?.command ?? '');
        if (steps[0]?.toolName === 'exec_command' && /\btest\s+-[de]\b|\bls\s|\bfind\s|\bif exist\b/.test(firstCmd)) {
            return steps;
        }

        // ls/2>/dev/null são sintaxe do shell POSIX — não existem no cmd.exe (shell padrão
        // do exec_command no Windows, ver exec_command.ts). "if exist" é o equivalente nativo.
        const topPaths = userPaths.slice(0, 2);
        const checkCmd = topPaths
            .map(p => isWindows
                ? `if exist "${p}" (echo PATH_OK: ${p}) else (echo PATH_MISSING: ${p})`
                : `ls "${p}" 2>/dev/null && echo "PATH_OK: ${p}" || echo "PATH_MISSING: ${p}"`)
            .join(isWindows ? ' & ' : '; ');

        const validationStep: PlanStep = {
            id: 'step_path_check',
            description: `Verificar existência do(s) caminho(s): ${topPaths.join(', ')}`,
            toolName: 'exec_command',
            toolArgs: { command: checkCmd },
            status: 'pending',
            fallbackSteps: [],
        };

        log.info(`[GoalPlanner] path validation step injected for ${topPaths.length} path(s): ${topPaths.join(', ')}`);
        return [validationStep, ...steps];
    }

    // ── Retry minimal — quando o modelo usa thinking-only e o JSON parse falha ──

    private buildMinimalPrompt(goal: Goal): string {
        const toolNames = ToolRegistry.getEnabled().map(t => t.name);
        // Reusa buildToolContracts() (mesma função do prompt completo) em vez de listar só os
        // nomes das ferramentas. Sem isso, o LLM tinha que adivinhar o formato de toolArgs de
        // qualquer tool com schema restrito — evidência real (2026-07-05, goal_1783269002590_inaml):
        // o retry minimal (acionado porque o prompt completo estourou o orçamento de thinking)
        // gerou um step de crypto_analysis tentando cobrir 3 moedas em 1 chamada só, algo que a
        // tool não suporta (aceita 1 symbol por vez em type="detail") — o schema completo já
        // avisa disso ("use chamadas separadas por moeda"), mas esse prompt reduzido nunca incluía
        // essa seção. A tool caiu no fallback silencioso dela (type inválido → "sangrando") e
        // devolveu dados de moedas completamente diferentes das pedidas.
        // Informação Completa para Decidir (Sprint V1): o pedido íntegro, não só o resumo.
        return `Objetivo: ${goal.objective}
Pedido original do usuário: ${goal.userIntent}
Ferramentas disponíveis: ${toolNames.join(', ')}
${buildToolContracts(toolNames)}

Decomponha em 2-3 steps executáveis. Responda APENAS com JSON válido (sem markdown):
{"steps":[{"id":"step_1","description":"descrição",${campoDoResumoParaOUsuario()},"toolName":"nome_da_tool","toolArgs":{"arg":"valor"}}],"strategy":"estratégia em 1 linha"}

Regras:
- Use EXATAMENTE os nomes de ferramenta listados acima
- Para arquivos grandes use exec_command com Python/sed em vez de read+write
- O step final deve ser send_document quando o resultado for um arquivo

${regraDoValorQueOutroPassoTraz()}`.trim();
    }

    private async retryWithMinimalPrompt(goal: Goal, context: 'plan' | 'replan'): Promise<PlanResult | null> {
        const prompt = this.buildMinimalPrompt(goal);
        const messages: LLMMessage[] = [{ role: 'user', content: prompt }];
        log.info(`[GoalPlanner] retry_minimal context=${context} goal=${goal.id} promptLen=${prompt.length}`);
        try {
            const result = await this.callPlannerLLM(messages, 30_000, 'retry-minimal-' + context, goal.id);
            if (result.status !== 'success' || !result.content) return null;
            const parsed = await this.parsePlanResponse(result.content, goal.userIntent);
            if (parsed.steps.length === 0) {
                log.warn(`[GoalPlanner] retry_minimal also empty: raw="${result.content.slice(0, 120)}"`);
                return null;
            }
            log.info(`[GoalPlanner] retry_minimal ok: steps=${parsed.steps.length} strategy="${parsed.strategy}"`);
            return parsed;
        } catch {
            return null;
        }
    }

    // ── Fallbacks sem LLM ─────────────────────────────────────────────────────

    private fallbackPlan(goal: Goal): PlanResult {
        // Plano minimalista: passa o objetivo direto para o AgentLoop sem decomposição.
        // Issue 056 (F2): o objetivo vai INTEIRO. Cortado em 100 chars, a tarefa da etapa terminava no meio do
        // pedido (05/10/2026: "...pasta aulas/ do workspace: u") — o modelo fez só a parte que estava na tarefa
        // (listar e ler), não gravou o arquivo pedido, e o goal foi dado como concluído.
        return {
            steps: [{
                id: 'step_direct',
                description: `Executar diretamente: ${goal.objective}`,
                status: 'pending',
                fallbackSteps: [],
            }],
            strategy: '',
        };
    }

    private emergencyFallback(goal: Goal, blocker: GoalBlocker): PlanResult {
        // Se o blocker é missing_tool, tenta uma instalação genérica — usa missingDependency (nome
        // real do binário ausente, ex: 'yq'), nunca blocker.toolName (a tool que falhou, ex:
        // 'exec_command' — verificar "where exec_command" nunca faria sentido).
        if (blocker.kind === 'missing_tool' && blocker.missingDependency) {
            const dep = blocker.missingDependency;
            return {
                steps: [
                    {
                        id: 'step_install',
                        description: `Instalar ${dep}`,
                        toolName: 'exec_command',
                        // 'which' não existe no cmd.exe (Windows) — 'where' é o equivalente nativo.
                        toolArgs: { command: isWindows
                            ? `where ${dep} || echo "NOT FOUND"`
                            : `which ${dep} || echo "NOT FOUND"` },
                        status: 'pending',
                        fallbackSteps: [],
                    },
                    {
                        id: 'step_retry',
                        description: `Tentar novamente após verificação`,
                        status: 'pending',
                        fallbackSteps: [],
                    },
                ],
                strategy: `instalar ${dep} e retry`,
            };
        }

        // Fallback genérico: tenta o objetivo com instrução diferente
        return {
            steps: [{
                id: 'step_fallback',
                description: `Abordagem alternativa para: ${goal.objective.slice(0, 100)}`,
                status: 'pending',
                fallbackSteps: [],
            }],
            strategy: '',
        };
    }
}
