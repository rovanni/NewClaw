import { configStore, providersStore, logAcaoUI, activeChatModel, situacaoDoNivel } from '../state.js';
import { showToast } from '../components/Toast.js';
import { updateDropdownModels } from '../components/ModelDropdown.js';
import { addCustomProvider, removeCustomProvider, editCustomProvider, reindexEmbeddings, testarModeloDeBusca, ativarBuscaPorSignificado, desativarBuscaPorSignificado, situacaoDaBuscaPorSignificado, getCloudCatalog, getJudgeCandidates, medirJuiz, testCustomProvider, getLocalModels, serveLocalModel, stopLocalModel, previewLocalCommand } from '../api.js';
import { loadProviders, doSave, guideBox } from '../app.js';
import { mountLocalModelWizard } from '../components/LocalModelWizard.js';
import { mountConfigWizard } from '../components/ConfigWizard.js';

// Funções (não const) porque t() precisa ser avaliado a cada render() — se fossem consts de
// módulo, ficariam presas no idioma ativo no momento em que o arquivo foi importado pela primeira
// vez e nunca atualizariam depois de uma troca de idioma (mesma classe de bug do header — ver
// newclawSetLang() em shared.js).
/**
 * As 6 categorias de tarefa MAIS os 3 componentes internos, na mesma lista — porque para quem usa
 * são a mesma decisão: "qual modelo cuida disto?". A diferença é só onde a chave é gravada
 * (`chat` vs `plannerModel`), detalhe de implementação que não deveria vazar para a tela.
 *
 * Antes os 3 internos eram campos de TEXTO LIVRE: o usuário tinha que digitar o nome exato do
 * modelo, com tag e tudo (`gemma-4-12B-it-Q4_K_M.gguf`), enquanto as outras 6 se escolhiam
 * clicando numa tabela. Um erro de digitação virava um 404 em runtime, sem aviso na tela — e para
 * um usuário leigo simplesmente não havia como acertar (relatado em 02/08/2026).
 */
function getCategoryMeta() {
  return [
    { key: 'chat',      icon: '💬', label: 'Chat' },
    { key: 'code',      icon: '💻', label: t('route_code_cat') },
    { key: 'vision',    icon: '👁️', label: t('route_vision_cat') },
    { key: 'light',     icon: '⚡', label: t('route_light_cat') },
    { key: 'analysis',  icon: '📊', label: t('route_analysis_cat') },
    { key: 'execution', icon: '🧠', label: t('route_execution_cat') },
    { key: 'classifierModel', icon: '🔎', label: t('classifier_model_label'), internal: true, medeVelocidade: true },
    { key: 'plannerModel',  icon: '📋', label: 'GoalPlanner',       internal: true },
    { key: 'riskModel',     icon: '🛡️', label: 'RiskAnalyzer',      internal: true, medeVelocidade: true },
    // O juiz tem destaque próprio (grupo e explicação): é decisivo para o funcionamento e precisa ser rápido.
    // A chave continua sendo a mesma (OBSERVER_MODEL) e ele segue "interno" no que toca a gravação (sem provider próprio).
    { key: 'observerModel', icon: '⚖️', label: t('judge_label'), internal: true, judge: true, medeVelocidade: true },
  ];
}

/**
 * O guia de cada item, em três perguntas que quem escolhe o modelo faz: para que serve, quando roda e que tipo de modelo
 * escolher. Vale para as 10 opções (antes só os componentes internos tinham uma frase, e nenhuma dizia que modelo escolher —
 * QA de 08/12/2026). O texto descreve o TIPO de modelo, nunca um nome: os modelos são escolha de quem usa.
 * `medeVelocidade`: itens em que a velocidade pesa (rodam muitas vezes ou travam o início do trabalho) e por isso a tabela
 * mostra o botão Medir e o tempo medido, não só no juiz.
 */
function guiaDaCategoria(key) {
  return { serve: t(`ml_guide_${key}_what`), roda: t(`ml_guide_${key}_when`), escolha: t(`ml_guide_${key}_pick`) };
}

/** Chaves dos componentes internos — usadas para distinguir o que é categoria de tarefa (que tem
 *  `provider_<cat>` próprio) do que é componente interno (que não tem). */
const INTERNAL_KEYS = ['classifierModel', 'plannerModel', 'riskModel', 'observerModel'];

// Capability mínima exigida por categoria — reaproveita as capabilities já calculadas no
// discovery (ModelRegistryService/modelCapabilityHeuristics), nenhuma regra nova é criada aqui.
//
// 'code' usa 'chat' (mesma exigência de chat/light/analysis), não 'code': diferente de vision e
// tool_calling — exigências técnicas reais, um modelo sem elas literalmente não processa imagem
// ou não chama ferramenta — não existe "modelo tecnicamente incapaz de código", só modelos mais
// ou menos especializados. Filtrar Código por capability 'code' escondia da lista modelos de
// propósito geral genuinamente capazes (achado 2026-07-25: glm-5.2:cloud, gpt-oss — sem "code" no
// nome nem flag real de FIM no Ollama, mas perfeitamente aptos). A tag "Código" continua aparecendo
// na tabela como informação — só não filtra mais quem pode ser escolhido.
const CATEGORY_CAPABILITY = {
  chat: 'chat', light: 'chat', analysis: 'chat',
  code: 'chat', vision: 'vision', execution: 'tool_calling',
  // Componentes internos: mesma exigência mínima de 'code' e pelo mesmo motivo — não existe
  // "modelo tecnicamente incapaz de planejar ou avaliar risco", só modelos melhores ou piores
  // nisso. Filtrar por tool_calling aqui esconderia modelos perfeitamente utilizáveis.
  plannerModel: 'chat', riskModel: 'chat', observerModel: 'chat', classifierModel: 'chat',
};

// Exportadas (além de usadas aqui mesmo) porque ConfigWizard.js referencia estes mesmos nomes/
// ícones pra montar o PROVIDER_DEFINITIONS da Tela 1 — decisão da Fase B (2026-08-19): o Wizard
// não duplica label/ícone, só adiciona metadado de fluxo que não existe em lugar nenhum hoje.
export const PROV_LABELS = {
  ollama: 'Ollama (Local + Cloud)', gemini: 'Google Gemini',
  openrouter: 'OpenRouter', deepseek: 'DeepSeek', groq: 'Groq',
  anthropic: 'Anthropic (Claude)',
};

export const CLOUD_PROVIDERS = [
  { key: 'gemini',     icon: '✨', name: 'Google Gemini',    placeholder: 'AIza...' },
  { key: 'deepseek',   icon: '🌊', name: 'DeepSeek',         placeholder: 'sk-...' },
  { key: 'groq',       icon: '⚡', name: 'Groq',             placeholder: 'gsk_...' },
  { key: 'openrouter', icon: '🔀', name: 'OpenRouter',       placeholder: 'sk-or-...' },
  { key: 'anthropic',  icon: '🧠', name: 'Anthropic (Claude)', placeholder: 'sk-ant-...' },
];

/** Label do provider criado automaticamente ao carregar um modelo local pelo dashboard. Fixo de
 *  propósito: carregar outro modelo depois reaponta ESTE provider em vez de acumular um por
 *  modelo já carregado alguma vez. */
export const LOCAL_PROVIDER_LABEL = 'Modelo local';

// Exportada pelo mesmo motivo de CLOUD_PROVIDERS/PROV_LABELS acima: o Wizard (etapa Custom/
// OpenAI-Compatible, C3) referencia os mesmos presets, não duplica.
export const CUSTOM_PROVIDER_PRESETS = [
  { label: 'OpenAI',     baseUrl: 'https://api.openai.com/v1' },
  { label: 'LM Studio',  baseUrl: 'http://localhost:1234/v1' },
  { label: 'vLLM',       baseUrl: 'http://localhost:8000/v1' },
  { label: 'llamafile',  baseUrl: 'http://localhost:8080/v1' },
];

function getCapabilityLabels() {
  return {
    chat: t('ml_cap_chat'), vision: t('ml_cap_vision'), embedding: t('ml_cap_embedding'),
    reasoning: t('ml_cap_reasoning'), code: t('ml_cap_code'), tool_calling: t('ml_cap_toolcalling'),
  };
}

/**
 * Quatro abas, não cinco. "Visão Geral" era uma aba inteira para 4 linhas de status e um guia —
 * respondia "o sistema está pronto?", pergunta que faz mais sentido respondida NO LUGAR onde o
 * usuário age (escolher o modelo) do que numa parada separada antes dele. O conteúdo não foi
 * removido: virou a faixa de status no topo de "Escolher Modelo", que passa a ser a primeira aba
 * — é o que a maioria das pessoas vem fazer aqui (2026-08-02).
 */
function getTabs() {
  // Ordem = a sequência de dependência real, a mesma que o guia de primeira vez já numerava:
  // é preciso ter um provedor para ter modelos, e ter modelos para poder escolher um. Antes as
  // abas estavam noutra ordem e a tela contradizia o próprio texto de ajuda (2026-08-02).
  //
  // "wizard" entra como primeira aba (i===0 já ganha .active automaticamente no template) — as
  // 4 abas manuais continuam exatamente como estavam, nenhuma removida/reordenada entre si
  // (Fase C, incremento 1, 2026-08-19: só a infraestrutura do Wizard, fluxos específicos ainda
  // não conectados — ver components/ConfigWizard.js).
  return [
    { id: 'wizard',    icon: '🧭', label: t('ml_tab_wizard') },
    { id: 'providers', icon: '🔌', label: t('ml_tab_providers') },
    { id: 'registry',  icon: '📚', label: t('ml_tab_registry') },
    { id: 'routing',   icon: '🧭', label: t('ml_tab_routing') },
    { id: 'advanced',  icon: '⚙️', label: t('ml_tab_advanced') },
  ];
}

// Estado local do filtro do Model Registry — reiniciado a cada render() (troca de página).
let registrySearch = '';
let registryFilters = new Set();

// Estado local do seletor de categoria em Routing — idem.
// Candidatos a juiz (ADR-016): fatos do servidor — o que o provedor declara, o que a soberania permite, o que foi medido.
let judgeCandidatos = [];
let judgeMostrarTodos = false;

async function carregarCandidatosAJuiz() {
  judgeCandidatos = await getJudgeCandidates();
  renderCategoryPicker();
}

let routingSelectedCategory = 'chat';
let routingPendingModel = null;
// Provider do modelo pendente — anda junto com routingPendingModel porque a escolha é o PAR
// (modelo, provider): o mesmo nome de modelo pode existir em endpoints diferentes.
let routingPendingProvider = '';

// Estado local do toggle Instalados/Cloud no Registry — idem. cloudCatalog é lazy (só busca no
// remoto quando o usuário troca pro modo cloud, não no carregamento da página).
let registryMode = 'installed';
let cloudCatalog = null;

// Modelos em disco — mesmo padrão lazy do cloudCatalog: só varre a pasta quando o usuário entra
// no modo Local. `localConfigured` distingue "nenhuma pasta informada" (estado inicial normal,
// nada de errado) de "pasta informada mas vazia/ilegível" — mensagens diferentes.
let localCatalog = null;
let localConfigured = false;
let localError = '';
// Executável de servidor achado na pasta (null = não há, e a UI precisa DIZER isso em vez de
// deixar o usuário sem entender por que não consegue usar um modelo que está ali listado) e
// modelo carregado por este dashboard agora.
let localServerBinary = null;
let localRunning = null;
// Modelo cujas opções de carregamento estão abertas para edição (null = painel fechado).
let localOptionsFor = null;
// Projetores multimodais (mmproj-*.gguf) encontrados na pasta — oferecidos numa lista para
// modelos de visão, em vez de exigir que o usuário lembre o nome do arquivo.
let localProjectors = [];

// Label do provider custom sendo editado no momento (null = formulário em modo "adicionar
// novo"). Achado real (2026-07-31): sem edição, corrigir uma URL digitada errada ou trocar o
// modelo exigia apagar o card inteiro e recriar do zero — e não havia como desfazer uma adição
// feita sem querer (ex.: clique duplo) a não ser apagando.
let editingProviderLabel = null;

export function render(container) {
  const tabs = getTabs();
  const capLabels = getCapabilityLabels();
  const categoryMeta = getCategoryMeta();
  container.innerHTML = `
    <div class="page-view">
      <div class="page-header">
        <h1>🤖 ${t('sidebar_models')}</h1>
        <p>${t('models_page_desc')}</p>
      </div>

      <!-- Modelo local rodando à toa (não é mais o provedor em uso) — ACIMA até do card de status
           de propósito: é a GPU/VRAM sendo desperdiçada agora, mais urgente que o status de
           rotina abaixo. Achado ao vivo (2026-08-24): a ação já existia no Dashboard, mas quem
           troca de provedor está NESTA tela, não lá — o aviso precisa estar onde a confusão
           acontece, e visível antes de qualquer outra coisa. Ver checkOrphanedLocalModel(). -->
      <div id="ov-orphanedlocal" style="display:none;margin-bottom:14px;"></div>

      <!-- Faixa de status — ACIMA das abas, de propósito: responde "está tudo certo?" em qualquer
           aba, sem gastar uma aba inteira nem obrigar a navegar até ela. Era a antiga "Visão
           Geral", que só informava e por isso quase ninguém abria; informação que vale sempre
           deve estar sempre visível, não atrás de um clique (2026-08-02). -->
      <div class="overview-card ml-statusbar">
        <div class="overview-row"><span class="overview-label">${t('ml_ov_provider')}</span><span class="overview-value"><span class="dot" id="ov-dot"></span> <span id="ov-provider">—</span></span></div>
        <div class="overview-row"><span class="overview-label">${t('ml_ov_models')}</span><span class="overview-value" id="ov-count">—</span></div>
        <div class="overview-row"><span class="overview-label">${t('ml_ov_defaultmodel')}</span><span class="overview-value" id="ov-defaultmodel">—</span></div>
        <div class="overview-row"><span class="overview-label">${t('ml_ov_ready')}</span><span class="overview-value" id="ov-ready">—</span></div>
      </div>
      <!-- Alterações feitas na tela e ainda não enviadas ao servidor. Fica FORA do cartão de
           status acima, que só fala do que está em vigor — misturar os dois foi o que fez a tela
           exibir "Ollama — Online / Sistema pronto: Sim" com o servidor rodando llamafile. -->
      <div id="ov-pending" style="display:none;margin-bottom:14px;"></div>
      <!-- Dois provedores no mesmo host:porta. Ver checkDuplicateEndpoints(). -->
      <div id="ov-dupendpoint" style="display:none;margin-bottom:14px;"></div>
      <div id="ov-coherence" style="display:none;margin-bottom:14px;"></div>
      <!-- "Seu modelo local não está carregado" + ação. Ver checkLocalModelDown(). -->
      <div id="ov-localdown" style="display:none;margin-bottom:14px;"></div>
      <!-- Assistente de Configuração Rápida — sibling da faixa de status, de propósito: aquela
           faixa é só leitura (label:valor), e um botão de ação misturado ali reproduziria o mesmo
           erro que fez #ov-pending ser separado do card acima. Nunca aparece sozinho por estado
           (ready===false não significa "quer modelo local") — só abre por clique explícito. Ver
           components/LocalModelWizard.js.
           (Sem crases neste comentário: ele vive dentro de um template literal.) -->
      <div id="ml-wizardEntry" style="margin-bottom:14px;"></div>

      <!-- title no badge ⚠️ da aba "routing": achado pelo /qa leigo (C4.5, 2026-08-23) — o badge
           aparecia sem nenhuma explicação, mesmo numa instância nova. Investigação (checkInternalModels())
           confirmou que ele significa "plannerModel/riskModel/observerModel sem valor" — reaproveita
           o MESMO texto (internal_warn_title/body) já usado no aviso completo mais abaixo na página,
           em vez de escrever um texto novo pro tooltip. -->
      <div class="ml-tabs" id="ml-tabs">
        ${tabs.map((tab, i) => `<button type="button" class="ml-tab${i === 0 ? ' active' : ''}" data-tab="${tab.id}">${tab.icon} ${tab.label}${tab.id === 'routing' ? ` <span id="ml-routingTabWarn" style="display:none;" title="${esc(t('internal_warn_title'))} ${esc(t('internal_warn_body'))}">⚠️</span>` : ''}</button>`).join('')}
      </div>

      <!-- ═══ Assistente de Configuração ═══ -->
      <div class="ml-panel active" data-panel="wizard">
        <div id="ml-configWizard"></div>
      </div>

      <!-- ═══ Registry ═══ -->
      <div class="ml-panel" data-panel="registry">
        ${guideBox(t('ml_tab_registry_guide'))}

        <!-- Buscar/instalar do catálogo — agrupado num card próprio (2026-07-25): toggle+busca+
             filtros+tabela estavam soltos direto no fundo da página, sem borda, inconsistente com
             o resto (Download rápido, Catálogo etc. já são cards).
             PROMOVIDO AO TOPO DA ABA (2026-08-02): o seletor Instalados/Nuvem/Meus arquivos vinha
             depois do card de métricas e do "Download rápido", e em 1280x900 nascia FORA da tela —
             quem tinha modelos no próprio computador não descobria a opção sem rolar a página
             (relatado pelo usuário: "não encontrei aonde colocar o caminho"). A escolha da origem
             é a primeira decisão desta aba, então é o primeiro elemento dela. -->
        <div class="ml-static-card">
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:16px;">
            <!-- Terceiro modo, irmão de Instalados/Cloud: arquivos de modelo que o usuário já tem
                 no disco. Mesma tabela, mesma busca, mesmos filtros de capacidade — o modo só troca
                 a ORIGEM da lista, exatamente como o modo Cloud já fazia. -->
            <div class="cat-selector" id="mr-modeToggle" style="margin-bottom:0;">
              <button type="button" class="cat-btn active" data-mode="installed">${t('ml_mode_installed')}</button>
              <button type="button" class="cat-btn" data-mode="cloud">${t('ml_mode_cloud')}</button>
              <button type="button" class="cat-btn" data-mode="local">${t('ml_mode_local')}</button>
            </div>
            <button class="btn btn-primary btn-sm" id="ml-syncBtn">${t('ml_ov_syncbtn')}</button>
          </div>
          <!-- Pasta de modelos locais — sem valor padrão no código de propósito: cada sistema
               operacional (e cada usuário) guarda seus modelos em um lugar diferente, e um caminho
               embutido só funcionaria na máquina de quem o escreveu. -->
          <div id="mr-localDirRow" style="display:none;margin-bottom:14px;">
            <label class="form-label">${t('ml_local_dir_label')}</label>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <input type="text" class="form-input" id="mr-localDir" placeholder="${t('ml_local_dir_placeholder')}" style="flex:1;min-width:220px;">
              <button class="btn btn-primary btn-sm" id="mr-localScanBtn">${t('ml_local_scan_btn')}</button>
            </div>
            <div class="form-hint" style="margin-top:6px;">${t('ml_local_dir_hint')}</div>
            <!-- Explica o estado atual e o próximo passo. Ver updateLocalExplainer(). -->
            <div id="mr-localExplain" style="display:none;margin-top:12px;"></div>
            <!-- Opções de carregamento do modelo selecionado. Ver renderLocalOptionsEditor(). -->
            <div id="mr-localOpts" style="display:none;margin-top:12px;"></div>
          </div>
          <div class="model-registry-toolbar">
            <input type="text" class="form-input" id="mr-search" placeholder="${t('ml_search_placeholder')}" style="max-width:260px;">
            <div class="model-filter-chips" id="mr-filters">
              <span class="model-filter-label">🔎 ${t('ml_filter_label')}</span>
              ${Object.keys(capLabels).map(cap => `<div class="chip" data-cap="${cap}">${capLabels[cap]}</div>`).join('')}
            </div>
          </div>
          <div class="model-table-wrap">
            <table class="model-table">
              <thead>
                <tr><th>${t('ml_col_name')}</th><th>${t('ml_col_provider')}</th><th>${t('ml_col_capabilities')}</th><th>${t('ml_col_context')}</th><th>${t('ml_col_status')}</th></tr>
              </thead>
              <tbody id="mr-tbody"></tbody>
            </table>
          </div>
        </div>

        <!-- Download rápido (Ollama) — desceu para depois da tabela (2026-08-02): é um atalho de
             conveniência para 5 modelos populares, não a ação principal da aba; ocupava o topo e
             empurrava a escolha da origem para fora da tela. -->
        <details class="cfg-details">
          <summary>${t('download_models_label')}</summary>
          <div class="cfg-details-body">
            <!-- Diretiva de 14/10/2026: nenhum modelo no código — saíram os 5 atalhos fixos; o nome vem do usuário
                 (campo abaixo) ou do catálogo do Registry. -->
            <div style="display:flex;gap:8px;">
              <input type="text" id="ml-customPull" placeholder="modelo:tag" class="form-input"
                style="flex:1;max-width:180px;padding:7px 10px;font-size:.77rem;">
              <button class="btn btn-primary btn-sm" id="ml-pullBtn">⬇️ ${t('ml_pull_btn')}</button>
            </div>
          </div>
        </details>

        <!-- Catálogo de Modelos — local canônico único das métricas de catálogo (2026-07-25).
             Também desceu: é informação de acompanhamento, não o começo do fluxo. -->
        <details class="cfg-details">
          <summary>${t('ml_cat_count')}</summary>
          <div class="cfg-details-body">
            <div class="overview-card">
              <div class="overview-row"><span class="overview-label">${t('ml_cat_count')}</span><span class="overview-value" id="cat-count">—</span></div>
              <div class="overview-row"><span class="overview-label">${t('ml_cat_lastsync')}</span><span class="overview-value" id="cat-lastsync">—</span></div>
              <div class="overview-row"><span class="overview-label">${t('ml_cat_origin')}</span><span class="overview-value" id="cat-origin">—</span></div>
              <div class="overview-row"><span class="overview-label">${t('ml_cat_syncstatus')}</span><span class="overview-value"><span class="dot" id="cat-dot"></span> <span id="cat-syncstatus">—</span></span></div>
            </div>
          </div>
        </details>
      </div>

      <!-- ═══ Routing ═══ -->
      <div class="ml-panel" data-panel="routing">
        <div class="cfg-efetiva">
          <div class="cfg-efetiva-title">📌 ${t('effective_config_title')}</div>
          <div class="cfg-efetiva-body">
            <div class="cfg-efetiva-routes">
              ${effRouteRow('chat',      '💬', 'Chat')}
              ${effRouteRow('code',      '💻', t('route_code_cat'))}
              ${effRouteRow('vision',    '👁️', t('route_vision_cat'))}
              ${effRouteRow('light',     '⚡', t('route_light_cat'))}
              ${effRouteRow('analysis',  '📊', t('route_analysis_cat'))}
              ${effRouteRow('execution', '🧠', t('route_execution_cat'))}
            </div>
            <div class="cfg-efetiva-meta">
              <div class="cfg-efetiva-meta-row">
                <span class="cfg-efetiva-meta-label">${t('provider_active_label')}</span>
                <span class="cfg-efetiva-meta-value" id="ml-eff-provider">—</span>
              </div>
              <div class="cfg-efetiva-meta-row">
                <span class="cfg-efetiva-meta-label">${t('classifier_model_label')}</span>
                <span class="cfg-efetiva-meta-value" id="ml-eff-classifier">—</span>
              </div>
            </div>
          </div>
        </div>

        <!-- Fluxo — recolhido por padrão: muda pouco na prática, não precisa ficar sempre visível -->
        <details class="cfg-details">
          <summary>${t('pipeline_title')}</summary>
          <div class="pipeline-wrap">
            <div class="pipeline">
              <div class="pipe-node">
                <div class="pipe-box">
                  <div class="pipe-icon">📩</div>
                  <div class="pipe-label">${t('pipe_input')}</div>
                  <div class="pipe-value">${t('pipe_message')}</div>
                </div>
              </div>
              <div class="pipe-arrow">→</div>
              <div class="pipe-node" style="min-width:130px;">
                <div class="pipe-box accent">
                  <div class="pipe-icon">🔎</div>
                  <div class="pipe-label">${t('pipe_classifier')}</div>
                  <div class="pipe-value" id="ml-pipeClassifier">—</div>
                </div>
              </div>
              <div class="pipe-arrow">→</div>
              <div class="pipe-node">
                <div class="pipe-box">
                  <div class="pipe-icon">📂</div>
                  <div class="pipe-label">${t('pipe_category')}</div>
                  <div class="pipe-value">${t('pipe_detected')}</div>
                </div>
              </div>
              <div class="pipe-arrow">→</div>
              <div class="pipe-expand">
                ${pipeRoute('chat',      '💬', 'chat')}
                ${pipeRoute('code',      '💻', t('route_code_cat'))}
                ${pipeRoute('vision',    '👁️', t('route_vision_cat'))}
                ${pipeRoute('light',     '⚡', t('route_light_cat'))}
                ${pipeRoute('analysis',  '📊', t('route_analysis_cat'))}
                ${pipeRoute('execution', '🧠', t('route_execution_cat'))}
              </div>
            </div>
          </div>
        </details>

        <!-- Seleção de modelo por categoria — reutiliza a tabela do Model Registry como seletor,
             em vez de 6 dropdowns/autocompletes independentes (Sprint UX-002). -->
        <div class="cfg-details">
          <div class="cfg-details-body">
            <!-- Dois grupos, um mecanismo só: tarefas do dia a dia e componentes internos do
                 agente. Separados por rótulo para não misturar conceitos, mas escolhidos
                 exatamente do mesmo jeito — clicando na tabela abaixo. -->
            <div class="cat-group-label">${t('ml_cat_group_tasks')}</div>
            <div class="cat-selector" id="rt-catSelector">
              ${categoryMeta.filter(c => !c.internal).map((c, i) => `<button type="button" class="cat-btn${i === 0 ? ' active' : ''}" data-cat="${c.key}"><span>${c.icon} ${c.label}</span><span class="cat-btn-model" id="rt-catmodel-${c.key}">—</span></button>`).join('')}
            </div>
            <!-- O juiz: explicado em linguagem de leigo e sempre visível, porque a escolha dele é crucial (ver ADR-016). -->
            <div class="cat-group-label">${t('ml_cat_group_judge')}</div>
            <div class="form-hint" id="rt-judgeExplain" style="margin:0 0 8px;line-height:1.5;">${t('judge_explain')}</div>
            <div class="cat-selector" id="rt-catSelectorJudge">
              ${categoryMeta.filter(c => c.judge).map(c => `<button type="button" class="cat-btn" data-cat="${c.key}"><span>${c.icon} ${c.label}</span><span class="cat-btn-model" id="rt-catmodel-${c.key}">—</span></button>`).join('')}
            </div>
            <div class="form-hint" id="rt-judgeStatus" style="margin:6px 0 0;"></div>
            <div class="cat-group-label">${t('ml_cat_group_internal')} <span id="ml-internalBadge" style="display:none;padding:2px 8px;border-radius:10px;font-size:.72rem;font-weight:600;background:rgba(255,160,0,.15);color:#f59e0b;border:1px solid rgba(255,160,0,.3);">⚠️ ${t('internal_unconfigured_badge')}</span></div>
            <div class="cat-selector" id="rt-catSelectorInternal">
              ${categoryMeta.filter(c => c.internal && !c.judge).map(c => `<button type="button" class="cat-btn" data-cat="${c.key}"><span>${c.icon} ${c.label}</span><span class="cat-btn-model" id="rt-catmodel-${c.key}">—</span></button>`).join('')}
            </div>
            <!-- Para QUEM é a escolha e o que esse item precisa. Antes a descrição ficava solta logo abaixo do último grupo de
                 botões e parecia falar do RiskAnalyzer, e o "Modelo atual" não dizia de qual item era (QA de 08/12/2026). -->
            <div class="rt-target" id="rt-target">
              <div class="rt-target-title" id="rt-targetTitle"></div>
              <dl class="rt-target-guide" id="rt-catDesc"></dl>
              <div class="form-hint rt-target-steps">${t('ml_routing_steps')}</div>
            </div>

            <div class="rt-picker-header">
              <div class="rt-picker-info">
                <span class="overview-label" id="rt-currentLabel">${t('ml_routing_current')}</span>
                <span class="rt-current-model" id="rt-currentModel">—</span>
              </div>
              <div class="rt-picker-info" id="rt-pendingWrap" style="display:none;">
                <span class="overview-label">${t('ml_routing_selected')}</span>
                <span class="rt-pending-model" id="rt-pendingModel">—</span>
              </div>
              <!-- Atalho de configuração inicial: um modelo bom o bastante para tudo, e só depois
                   troca-se o que precisa ser diferente (tipicamente Visão). Sem ele, uma
                   instalação nova exige 10 seleções em sequência antes de o sistema ficar
                   utilizável — pedido do usuário em 02/08/2026, e é o caminho que a maioria
                   percorre: começar simples, ajustar um caso depois. -->
              <button class="btn btn-ghost btn-sm" id="rt-applyAllBtn" disabled>${t('ml_routing_apply_all')}</button>
              <button class="btn btn-primary btn-sm" id="rt-applyBtn" disabled>${t('ml_routing_apply')}</button>
            </div>
            <!-- Por que o Aplicar está cinza. O atributo title cobre quem passa o mouse; esta
                 linha cobre quem não passa — e é a maioria.
                 (Sem crases neste comentário: ele vive dentro de um template literal.) -->
            <div class="form-hint" id="rt-applyHint" style="display:none;margin-top:6px;"></div>
            <!-- ADR-062: quanto o modelo desta função raciocina. Preenchido por renderNivelDeRaciocinio(). -->
            <div class="rt-nivel" id="rt-nivel"></div>

            <label id="rt-judgeShowAllWrap" class="form-hint" style="display:none;margin:6px 0;"><input type="checkbox" id="rt-judgeShowAll"> ${t('judge_show_all')}</label>
            <div class="model-table-wrap">
              <table class="model-table">
                <thead>
                  <tr><th></th><th>${t('ml_col_name')}</th><th>${t('ml_col_provider')}</th><th>${t('ml_col_capabilities')}</th><th>${t('ml_col_context')}</th><th>${t('ml_col_status')}</th></tr>
                </thead>
                <tbody id="rt-tbody"></tbody>
              </table>
            </div>
          </div>
        </div>

        <!-- O "Modelo de fallback do Ollama" e o "Modelo Padrão & Classificador" saíram daqui (10/10/2026): eram um cartão recolhido,
             no fim da página, com um campo de texto livre que o assistente e o "Usar para tudo" não atualizavam — o operador via um
             modelo velho que nunca escolheu. O modelo padrão do Ollama agora ACOMPANHA o modelo de Chat (uma fonte só); o endereço do
             classificador, que é infraestrutura, está em Provedores. -->

        <!-- Os campos de texto livre dos Modelos Internos foram REMOVIDOS (2026-08-02): os três
             agora são escolhidos no mesmo seletor das categorias, clicando na tabela. Manter os
             dois caminhos deixaria duas fontes de verdade na mesma tela para o mesmo valor. -->
        <div id="ml-internalWarning" style="display:none;margin-top:14px;padding:10px 14px;border-radius:8px;background:rgba(255,160,0,.08);border:1px solid rgba(255,160,0,.3);font-size:.82rem;line-height:1.5;color:var(--text-main);">
          ⚠️ <strong>${t('internal_warn_title')}</strong> ${t('internal_warn_body')}
        </div>
      </div>

      <!-- ═══ Providers (primeira aba: é o passo 1 do fluxo) ═══ -->
      <div class="ml-panel" data-panel="providers">
        <!-- Guia de primeira vez fica aqui, no começo do caminho que ele mesmo descreve. -->
        ${guideBox(t('ml_ov_guide'))}
        ${guideBox(t('ml_tab_providers_guide'))}
        <div class="provider-grid" id="ml-providerGrid"></div>

        <!-- Provider padrão — infraestrutura/conexão, fica em Provedores. Modelo Ollama Principal
             e Classificador voltaram pra "Escolher Modelo" (2026-07-25): são config de roteamento
             ("Modelo padrão" e "Model Router"), não de infraestrutura de provider. -->
        <details class="cfg-details">
          <summary>${t('provider_classifier_title')}</summary>
          <div class="cfg-details-body">
            <div class="form-group">
              <label class="form-label">${t('default_provider_label')}</label>
              <select class="form-select" id="ml-defaultProvider" style="max-width:280px;">
                <option value="ollama">Ollama (Local + Cloud)</option>
                <option value="gemini">Google Gemini</option>
                <option value="openrouter">🔀 OpenRouter</option>
                <option value="deepseek">DeepSeek</option>
                <option value="groq">Groq</option>
                <option value="anthropic">🧠 Anthropic (Claude)</option>
              </select>
            </div>
            <div class="form-group">
              <label class="form-label">${t('classifier_server_label')}</label>
              <input type="text" class="form-input" id="ml-classifierServer" placeholder="http://localhost:11434" style="max-width:320px;">
            </div>
            <div class="form-group">
              <label class="form-label">${t('vision_server_label')}</label>
              <input type="text" class="form-input" id="ml-visionServer" placeholder="http://localhost:11434" style="max-width:320px;">
            </div>
          </div>
        </details>

        <!-- Busca por significado (EMBED_MODEL) — opcional, escolha do usuário; vazio = busca só por palavras (ADR-018).
             A escolha só vale depois de um TESTE real do modelo (rotas /api/config/embeddings/*), e grava na hora:
             não passa pelo Salvar geral, para um nome digitado e nunca testado não virar configuração. -->
        <details class="cfg-details" id="ml-embedDetails">
          <summary>🔎 ${t('ml_embed_title')} <span id="ml-embedResumo" class="form-hint"></span></summary>
          <div class="cfg-details-body">
            <div class="form-hint" style="margin-bottom:10px;">${t('ml_embed_desc')}</div>
            <div id="ml-embedSituacao" style="margin-bottom:12px;font-weight:500;" aria-live="polite"></div>
            <div class="form-group">
              <label class="form-label" for="ml-embedModel">${t('ml_embed_label')}</label>
              <input type="text" class="form-input" id="ml-embedModel" list="ml-embedModels" style="max-width:320px;" placeholder="${t('ml_embed_placeholder')}">
              <datalist id="ml-embedModels"></datalist>
              <div class="form-hint">${t('ml_embed_hint')}</div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn btn-ghost btn-sm" id="ml-embedTestar">${t('ml_embed_test_btn')}</button>
              <button type="button" class="btn btn-primary btn-sm" id="ml-embedAtivar">${t('ml_embed_activate_btn')}</button>
              <button type="button" class="btn btn-ghost btn-sm" id="ml-embedDesligar" style="display:none;">${t('ml_embed_off_btn')}</button>
            </div>
            <div id="ml-embedResultado" style="margin-top:10px;" aria-live="polite"></div>
            <details style="margin-top:12px;">
              <summary class="form-hint">${t('ml_embed_more')}</summary>
              <div style="margin-top:8px;">
                <button type="button" class="btn btn-ghost btn-sm" id="ml-embedReindex">${t('ml_embed_reindex_btn')}</button>
                <div class="form-hint" style="margin-top:6px;">${t('ml_embed_reindex_hint')}</div>
              </div>
            </details>
          </div>
        </details>

        <!-- Provider por perfil — relocado de "Escolher Modelo" (2026-07-25), mesmo motivo. -->
        <details class="cfg-details">
          <summary>${t('provider_per_profile_title')}</summary>
          <div class="cfg-details-body">
            <div class="form-hint" style="margin-bottom:12px;">${t('provider_per_profile_hint')}</div>
            <div class="route-grid">
              ${providerCard('chat',      '💬', 'Chat')}
              ${providerCard('code',      '💻', t('route_code_cat'))}
              ${providerCard('vision',    '👁️', t('route_vision_cat'))}
              ${providerCard('light',     '⚡', t('route_light_cat'))}
              ${providerCard('analysis',  '📊', t('route_analysis_cat'))}
              ${providerCard('execution', '🧠', t('route_execution_cat'))}
            </div>
          </div>
        </details>

        <details class="cfg-details" id="ml-addProvDetails">
          <summary id="ml-addProvSummary">${t('ml_add_provider_title')}</summary>
          <div class="cfg-details-body">
            <div class="chips" style="margin-bottom:10px;" id="ml-addProvPresets">
              ${CUSTOM_PROVIDER_PRESETS.map(p => `<div class="chip" data-preset="${p.label}" data-url="${p.baseUrl}">${p.label}</div>`).join('')}
            </div>
            <div class="form-row">
              <div class="form-group">
                <label class="form-label">${t('ml_col_name')}</label>
                <input type="text" class="form-input" id="ml-newProvLabel" placeholder="Ex: LM Studio">
              </div>
              <div class="form-group">
                <label class="form-label">${t('ml_provider_baseurl_label')}</label>
                <input type="text" class="form-input" id="ml-newProvUrl" placeholder="http://localhost:1234/v1">
              </div>
              <div class="form-group">
                <label class="form-label">${t('ml_provider_apikey_optional')}</label>
                <input type="password" class="form-input" id="ml-newProvKey" placeholder="${t('ml_optional_placeholder')}">
              </div>
              <div class="form-group">
                <label class="form-label">${t('ml_provider_model_optional')}</label>
                <input type="text" class="form-input" id="ml-newProvModel" placeholder="${t('ml_optional_placeholder')}">
              </div>
              <div class="form-group">
                <label class="form-label" title="${t('ml_provider_thinking_hint')}">${t('ml_provider_thinking_label')}</label>
                <select class="form-input" id="ml-newProvThinking" title="${t('ml_provider_thinking_hint')}">
                  <option value="">${t('ml_provider_thinking_default')}</option>
                  <option value="off">${t('ml_provider_thinking_off')}</option>
                  <option value="on">${t('ml_provider_thinking_on')}</option>
                </select>
              </div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="btn btn-ghost btn-sm" id="ml-testProvBtn">${t('ml_provider_test_btn')}</button>
              <button class="btn btn-primary btn-sm" id="ml-addProvBtn">${t('ml_add_btn')}</button>
              <button class="btn btn-ghost btn-sm" id="ml-cancelEditProvBtn" style="display:none;">${t('ml_cancel_btn')}</button>
            </div>
            <!-- Resultado do teste de conexão — some a cada nova tentativa e reaparece com o
                 veredito. Lista os modelos que o endpoint expõe: em servidor de modelo único
                 (llamafile) é assim que o usuário descobre o id aceito, sem adivinhar. -->
            <div id="ml-testProvResult" style="display:none;margin-top:12px;"></div>
          </div>
        </details>
      </div>

      <!-- ═══ Advanced ═══ -->
      <div class="ml-panel" data-panel="advanced">
        ${guideBox(t('ml_tab_advanced_guide'))}
        <details class="cfg-details" id="ml-diagDetails">
          <summary>🔍 ${t('routing_diag_title')}</summary>
          <div class="cfg-details-body">
            <div id="ml-diagContent">
              <div class="routing-diag-empty">
                <span>📡</span>
                <span>${t('routing_diag_waiting')}</span>
              </div>
            </div>
          </div>
        </details>
      </div>
    </div>`;

  const cs = configStore;
  const s  = cs.snap();
  const r  = s.modelRouter || {};
  const el = id => document.getElementById(id);

  // Populate inputs
  populateDefaultProviderOptions(s.customProviders || []); // ANTES de setar .value — senão um
  // customProvider salvo como defaultProvider (ex.: llamafile local) não existiria ainda como
  // <option> e o browser ignoraria silenciosamente a atribuição, voltando pro primeiro item.
  el('ml-defaultProvider').value  = s.defaultProvider || 'ollama';
  el('mr-localDir')  && (el('mr-localDir').value = s.localModelsDir || '');
  el('ml-classifierServer').value = r.classifierServer || '';
  el('ml-visionServer').value     = r.visionServer     || '';
  // plannerModel/riskModel/observerModel não têm mais input próprio — são escolhidos no seletor
  // de categorias, e renderCategoryPicker() já mostra o valor atual em cada botão.

  updatePipeline(r);
  updateEffectiveConfig(r, s.defaultProvider);
  updateProviderHints(s.defaultProvider);
  updateModelStatus(providersStore.get('models') || [], r);
  checkInternalModels();

  montarBuscaPorSignificado();

  // Provider select
  el('ml-defaultProvider').addEventListener('change', e => {
    applyDefaultProviderChange(e.target.value);
  });

  // O modelo do classificador não tem mais campo próprio — é o slot 🔎 do seletor de categorias.

  // Classifier server / vision server
  el('ml-classifierServer').addEventListener('input', e => {
    const mr = { ...cs.get('modelRouter') };
    mr.classifierServer = e.target.value;
    cs.set('modelRouter', mr);
  });
  el('ml-visionServer').addEventListener('input', e => {
    const mr = { ...cs.get('modelRouter') };
    mr.visionServer = e.target.value;
    cs.set('modelRouter', mr);
  });

  // Per-profile provider selects
  ['chat','code','vision','light','analysis','execution'].forEach(cat => {
    const sel = el(`ml-prov-${cat}`);
    if (!sel) return;
    populateDefaultProviderOptions(s.customProviders || [], r[`provider_${cat}`] || '', sel);
    sel.value = r[`provider_${cat}`] || '';
    sel.addEventListener('change', e => {
      const mr = { ...cs.get('modelRouter') };
      // '' e não undefined — ver o comentário no botão Aplicar: escolher "— herdar padrão —" aqui
      // precisa APAGAR o override no servidor, e uma chave undefined some no JSON.stringify.
      mr[`provider_${cat}`] = e.target.value || '';
      cs.set('modelRouter', mr);
      updateProviderHints(cs.get('defaultProvider'));
    });
  });

  // Os componentes internos não têm mais listener de digitação: são escolhidos pelo seletor de
  // categorias (wireCategoryPicker), que já grava em modelRouter e persiste no Aplicar.

  // Download pelo nome digitado — mesmo comportamento do "Instalar" do Registry (pullIntoRegistry): baixa e
  // ressincroniza o catálogo, sem sobrescrever silenciosamente o "Modelo Ollama Principal".
  el('ml-pullBtn').addEventListener('click', () => {
    const name = el('ml-customPull').value.trim();
    if (name) pullIntoRegistry(name);
  });

  // Init model dropdowns (só os 2 campos que ainda são texto livre — o resto usa o seletor)
  updateDropdownModels(providersStore.get('models') || []);

  // ── Tabs ─────────────────────────────────────────────────────
  wireTabs(container);

  // ── Overview + Provider grid + Model Registry table ──────────
  registrySearch = '';
  registryFilters = new Set();
  registryMode = 'installed';
  cloudCatalog = null;
  localCatalog = null;
  localConfigured = false;
  localError = '';
  routingSelectedCategory = 'chat';
  routingPendingModel = null;
  routingPendingProvider = '';
  editingProviderLabel = null;

  renderProviderGrid();
  renderModelTable();
  renderCategoryPicker();
  carregarCandidatosAJuiz();
  updateOverview();
  wireProviderOverview();
  wireModelRegistry(container);
  wireCategoryPicker(container);

  // Assistente de Configuração Rápida — `ensureLocalProvider`/`computeSystemReady` passadas por
  // referência, não importadas pelo componente: os dois vivem neste módulo (o segundo é puro, o
  // primeiro repinta esta própria view), e `LocalModelWizard.js` já é importado por este arquivo
  // pra ser montado — importar de volta criaria um ciclo entre os dois módulos.
  const unsubWizard = mountLocalModelWizard(document.getElementById('ml-wizardEntry'), {
    ensureLocalProvider,
    computeSystemReady,
  });

  // Assistente de Configuração — primeira aba, incremento 1 (Fase C, 2026-08-19): infraestrutura
  // + Tela 1 real, fluxos específicos por família ainda não conectados. `CLOUD_PROVIDERS`/
  // `PROV_LABELS`/`LOCAL_PROVIDER_LABEL` por referência, mesmo motivo do wizard local acima —
  // são as mesmas constantes que a aba Provedores já usa, não uma cópia.
  const unsubConfigWizard = mountConfigWizard(document.getElementById('ml-configWizard'), {
    cloudProviders: CLOUD_PROVIDERS,
    provLabels: PROV_LABELS,
    localProviderLabel: LOCAL_PROVIDER_LABEL,
    customPresets: CUSTOM_PROVIDER_PRESETS,
    computeSystemReady,
    applyDefaultProviderChange,
    ensureLocalProvider,
    aplicarModeloATudo,
  });

  // Subscribe to providersStore
  const unsubModels = providersStore.on('models', models => {
    updateDropdownModels(models);
    updateModelStatus(models, cs.get('modelRouter') || {});
  });
  const unsubCatalog = providersStore.on('catalog', () => { renderModelTable(); renderCategoryPicker(); });
  // Atualização leve (só dots/texto de saúde) — NUNCA um renderProviderGrid() completo aqui:
  // isso recriaria os <input> do card (URL/API key) a cada poll e apagaria o que o usuário
  // estivesse digitando no meio de uma edição.
  const unsubHealthSync = providersStore.on('*', () => { updateProviderHealthUI(); updateOverview(); });

  // Subscribe to configStore router
  const unsubRouter = cs.on('modelRouter', mr => {
    updatePipeline(mr);
    updateEffectiveConfig(mr, cs.get('defaultProvider'));
    updateModelStatus(providersStore.get('models') || [], mr);
    renderCategoryPicker();
    // Os componentes internos agora são escolhidos pelo mesmo seletor, então o aviso de
    // "não configurado" precisa sumir assim que o usuário escolhe um — antes ele dependia do
    // evento de digitação dos campos de texto, que não existem mais.
    checkInternalModels();
    // O aviso de configuração inconsistente depende de modelo+provedor: precisa reavaliar assim
    // que qualquer um dos dois muda, não só no polling de saúde (senão o usuário troca um modelo
    // e o aviso só aparece — ou some — segundos depois, parecendo aleatório).
    checkConfigCoherence();
  });
  const unsubCustomProviders = cs.on('customProviders', custom => {
    renderProviderGrid();
    populateDefaultProviderOptions(custom || [], el('ml-defaultProvider')?.value);
  });

  // "Carregar agora" do aviso de modelo local fora do ar. Delegação no container porque o bloco é
  // recriado a cada atualização de status.
  document.getElementById('ov-localdown')?.addEventListener('click', async e => {
    const file = e.target.closest('[data-reload-local]')?.dataset.reloadLocal;
    if (!file) return;
    const btn = e.target.closest('[data-reload-local]');
    btn.disabled = true;
    const started = Date.now();
    const tick = () => {
      const s = Math.floor((Date.now() - started) / 1000);
      btn.textContent = `${t('ml_local_serving')} ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    };
    tick();
    const timer = setInterval(tick, 1000);
    try {
      await serveLocalModel(file);
      clearInterval(timer);
      showToast(t('ml_local_served_toast', { model: file }), 'success');
      await loadProviders(true);
    } catch (err) {
      clearInterval(timer);
      showToast('❌ ' + err.message, 'error');
      btn.disabled = false;
      btn.textContent = t('ml_local_down_btn');
    }
  });

  // "Descarregar" do aviso de modelo local órfão (rodando, mas não é mais o provedor em uso).
  document.getElementById('ov-orphanedlocal')?.addEventListener('click', async e => {
    const btn = e.target.closest('[data-unload-orphaned]');
    if (!btn) return;
    btn.disabled = true;
    try {
      await stopLocalModel();
      showToast(t('ml_local_unloaded_toast'), 'success');
      await loadProviders(true);
    } catch (err) {
      showToast('❌ ' + err.message, 'error');
      btn.disabled = false;
    }
  });

  // Routing diagnostics
  if (window._newclawLastRoutingDecision) {
    updateRoutingDiag(window._newclawLastRoutingDecision);
  }
  const diagHandler = e => updateRoutingDiag(e.detail);
  window.addEventListener('newclaw-routing-decision', diagHandler);

  return () => {
    unsubModels();
    unsubCatalog();
    unsubHealthSync();
    unsubRouter();
    unsubCustomProviders();
    unsubWizard();
    unsubConfigWizard();
    window.removeEventListener('newclaw-routing-decision', diagHandler);
  };

  function checkInternalModels() {
    const mr = cs.get('modelRouter') || {};
    const trim = v => (v || '').trim();
    const unconfigured = !trim(mr.plannerModel) || !trim(mr.riskModel) || !trim(mr.observerModel);
    const badge   = el('ml-internalBadge');
    const warning = el('ml-internalWarning');
    const tabWarn = el('ml-routingTabWarn');
    if (badge)   badge.style.display   = unconfigured ? 'inline' : 'none';
    if (warning) warning.style.display = unconfigured ? 'block'  : 'none';
    if (tabWarn) tabWarn.style.display = unconfigured ? 'inline' : 'none';
    // Não há mais <details> para abrir: os componentes internos estão sempre visíveis no seletor.
  }
}

// ─── Tabs ────────────────────────────────────────────────────

function wireTabs(container) {
  const tabs   = container.querySelectorAll('.ml-tab');
  const panels = container.querySelectorAll('.ml-panel');
  tabs.forEach(tabBtn => {
    tabBtn.addEventListener('click', () => {
      tabs.forEach(b => b.classList.toggle('active', b === tabBtn));
      panels.forEach(p => p.classList.toggle('active', p.dataset.panel === tabBtn.dataset.tab));
      // A aba vai para o endereço (#modelos/routing): recarregar a página volta à mesma aba (ver navigate() em app.js).
      history.replaceState(null, '', `#modelos/${tabBtn.dataset.tab}`);
    });
  });
  const abaDoEndereco = location.hash.slice(1).split('/')[1];
  if (abaDoEndereco) [...tabs].find(b => b.dataset.tab === abaDoEndereco)?.click();
}

// ─── Overview ───────────────────────────────────────────────

/**
 * Saúde do provider que está de fato em uso (o padrão), seja ele o Ollama ou um endpoint
 * OpenAI-Compatible. Antes a Visão Geral rotulava com o nome do provider padrão mas reportava
 * SEMPRE o estado do Ollama — quem usa outro provider via "Provedor: llamafile — Offline" com o
 * llamafile perfeitamente no ar, e "Sistema pronto: ⚠️ Não" sem nada de errado. ModelRegistryService
 * já publica health de todo provider descoberto (nativo e custom); é só perguntar ao certo.
 */
export function activeProviderHealth() {
  // `salvo()`, não `snap()`: a saúde reportada tem que ser a do provedor que está de fato em uso
  // no servidor. Lendo o rascunho, trocar o seletor fazia a tela exibir a saúde de um provedor
  // que ainda não está valendo — foi assim que ela mostrou "Ollama — Online, 6 disponíveis"
  // enquanto o servidor rodava com llamafile offline.
  const prov = configStore.salvo('defaultProvider') || 'ollama';
  const health = providersStore.get('health') || [];
  const entry = health.find(h => h.provider === prov);
  if (prov === 'ollama' || !entry) {
    // Ollama tem contadores próprios já mantidos pelo polling; sem entrada de health (provider de
    // nuvem por API key sem chave configurada, ou discovery ainda não rodou) cai no mesmo caminho
    // de antes. Os 5 provedores nativos (gemini/deepseek/groq/openrouter/anthropic) COM chave já
    // geram entrada via `ModelRegistryService.discoverAll()` — este ramo só sobra pra "sem chave".
    return {
      provider: prov,
      online: !!providersStore.get('ollamaOnline'),
      count: providersStore.get('ollamaModelCount') || 0,
      error: health.find(h => h.provider === 'ollama')?.error,
    };
  }
  return { provider: prov, online: !!entry.online, loading: !!entry.loading, count: entry.modelCount || 0, error: entry.error };
}

/**
 * Mostra, separado do cartão de status, o que foi alterado na tela e ainda não foi para o
 * servidor. Só nomeia os campos que o operador reconhece — chaves internas do store não
 * significam nada para quem está configurando.
 */
function renderPendingChanges() {
  const box = document.getElementById('ov-pending');
  if (!box) return;
  const cs = configStore;

  const ROTULOS = {
    defaultProvider: t('ml_ov_provider'),
    modelRouter: t('ml_ov_defaultmodel'),
    ollamaModel: t('ml_ov_defaultmodel'),
    ollamaUrl: 'URL Ollama',
    customProviders: t('ml_tab_providers'),
    localModelsDir: t('ml_local_dir_label'),
  };

  const alterados = cs.camposPendentes().filter(k => ROTULOS[k]);
  if (!alterados.length) { box.style.display = 'none'; box.replaceChildren(); return; }

  const nomes = [...new Set(alterados.map(k => ROTULOS[k]))];
  box.style.display = '';
  box.className = 'ml-test-result ml-test-pending';
  box.innerHTML = `
    <div class="ml-test-title">${t('ml_ov_pending_title')}</div>
    <div class="form-hint" style="margin-top:6px;">${t('ml_ov_pending_desc', { campos: esc(nomes.join(', ')) })}</div>`;
}

/**
 * Avisa quando dois provedores apontam para o MESMO endereço.
 *
 * `localhost:8080` e `127.0.0.1:8080` são a mesma máquina e a mesma porta — dois rótulos para um
 * servidor só. Enquanto tudo funciona isso é inofensivo; quando algo dá errado, torna o
 * diagnóstico impossível: os dois aparecem com a mesma saúde, o mesmo catálogo e o mesmo modelo,
 * e nada indica quem está atendendo.
 *
 * Evidência real (02/08/2026): o operador subiu um segundo servidor na 8080 por fora do NewClaw
 * enquanto um modelo já estava carregado ali. O painel passou horas alternando entre dois
 * modelos diferentes, o estado interno afirmava um terceiro, e não havia como perceber a colisão
 * pela tela — só comparando `.env`, `/v1/models` e a lista de processos à mão.
 *
 * É aviso, não bloqueio: apontar dois rótulos para o mesmo endpoint é legítimo (um como padrão,
 * outro como reserva do mesmo servidor). O que não pode é ser invisível.
 */
function checkDuplicateEndpoints() {
  const box = document.getElementById('ov-dupendpoint');
  if (!box) return;

  // Normaliza só o que é equivalência garantida: localhost e 127.0.0.1 são o mesmo host, e a
  // barra final não muda o destino. Nada de heurística além disso — nomes de máquina diferentes
  // PODEM resolver para o mesmo IP, mas afirmar isso sem consultar DNS seria adivinhação.
  const chave = url => String(url || '')
    .trim().toLowerCase()
    .replace(/\/+$/, '')
    .replace(/^https?:\/\//, '')
    .replace(/^localhost([:/]|$)/, '127.0.0.1$1');

  const grupos = new Map();
  for (const p of configStore.salvo('customProviders') || []) {
    if (!p?.baseUrl) continue;
    const k = chave(p.baseUrl);
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k).push(p.label);
  }

  const colisoes = [...grupos.entries()].filter(([, labels]) => labels.length > 1);
  if (!colisoes.length) { box.style.display = 'none'; box.replaceChildren(); return; }

  box.style.display = '';
  box.className = 'ml-test-result ml-test-pending';
  box.innerHTML = `
    <div class="ml-test-title">${t('ml_dup_endpoint_title')}</div>
    <ul style="margin:6px 0 0;padding-left:18px;">
      ${colisoes.map(([endereco, labels]) =>
        `<li>${t('ml_dup_endpoint_item', { labels: esc(labels.join(' e ')), endereco: esc(endereco) })}</li>`
      ).join('')}
    </ul>`;
}

/**
 * "Sistema pronto pra uso?" — mesmo critério que a Visão Geral sempre calculou, extraído de
 * `updateOverview()` pra função pura e exportada, reaproveitável pelo `LocalModelWizard` (passada
 * como referência no mount, não importada — evita o ciclo `ModelosView.js` ↔ `LocalModelWizard.js`,
 * já que este último é importado por `render()` pra ser montado). `updateOverview()` continua sendo
 * a única chamadora dentro deste módulo; nenhum comportamento mudou, só saiu do meio da função de
 * repintura da tela para poder ser chamada por fora dela também.
 */
export function computeSystemReady() {
  const cs = configStore;
  const h = activeProviderHealth();
  const provSalvo = cs.salvo('defaultProvider');
  const defaultModel = activeChatModel(cs); // regra única em state.js — ver S275/S180
  // Prontidão exige que o modelo configurado esteja ENTRE OS SERVIDOS pelo provedor em uso — não
  // basta o provedor estar no ar com algum modelo e haver um nome escrito na configuração.
  // Evidência real (02/08/2026): o painel deu "Sistema pronto ✅ Sim" com o provedor llamafile
  // servindo GLM-4.6V-Flash-Q3_K_M.gguf enquanto a configuração pedia glm-4.7-flash-Q4_K_M.gguf.
  //
  // Catálogo vazio (provedor de nuvem que não expõe /models, discovery ainda não rodou) NÃO
  // reprova: sem lista não há como afirmar ausência — mesma regra de checkConfigCoherence.
  const servidos = (providersStore.get('catalog') || [])
    .filter(m => m.provider === provSalvo)
    .map(m => m.id);
  const modeloServido = servidos.length === 0 || servidos.includes(defaultModel);
  return h.online && h.count > 0 && !!defaultModel && modeloServido;
}

function updateOverview() {
  const cs = configStore;
  const h = activeProviderHealth();
  // Toda a Visão Geral fala do que está EM VIGOR no servidor — nunca do rascunho da tela.
  // A regra do "modelo ativo da conversa" (precedência chat→currentModel→ollamaModel, sempre do
  // espelho) é autoridade única de activeChatModel() em state.js.
  const provSalvo = cs.salvo('defaultProvider');
  const defaultModel = activeChatModel(cs);

  const el = id => document.getElementById(id);
  const providerLabel = PROV_LABELS[provSalvo] || provSalvo || '—';
  // "carregando" tem texto próprio: dizer "fetch failed" enquanto o modelo sobe faz o operador
  // concluir que falhou e ir mexer na configuração — quando bastava esperar.
  const statusText = h.online
    ? t('ml_ov_online')
    : (h.loading ? t('ml_ov_loading') : (h.error || t('ml_ov_offline')));
  el('ov-provider')     && (el('ov-provider').textContent = `${providerLabel} — ${statusText}`);
  el('ov-dot')          && (el('ov-dot').className = `dot ${h.online ? 'online' : 'offline'}`);
  el('ov-count')        && (el('ov-count').textContent = `${h.count} ${t('ml_ov_available_suffix')}`);
  el('ov-defaultmodel') && (el('ov-defaultmodel').textContent = defaultModel || '—');

  // Agregado das 3 condições acima, é a resposta que a Visão Geral deve dar (nunca uma ação);
  // detalhe operacional (sync, catálogo) mora só em Instalar Modelo.
  const ready = computeSystemReady();
  el('ov-ready') && (el('ov-ready').textContent = ready ? t('ml_ov_ready_yes') : t('ml_ov_ready_no'));

  renderPendingChanges();
  checkDuplicateEndpoints();
  checkConfigCoherence();
  checkLocalModelDown();
  checkOrphanedLocalModel();
  updateCatalogCard();
}

/**
 * Avisa quando o provedor em uso é um endpoint local que não está respondendo, mas o dashboard
 * sabe qual modelo estava carregado — o cenário de "reiniciei o computador".
 *
 * Não religa sozinho de propósito: o servidor local ocupa a GPU, e quem reiniciou a máquina pode
 * estar querendo usá-la para outra coisa (jogar, renderizar). Subir um modelo de vários GB sem
 * ninguém pedir seria tomar um recurso caro por conta própria. Então: informa, explica e oferece
 * o botão — a decisão continua sendo de quem está na frente da máquina.
 */
function checkLocalModelDown() {
  const box = document.getElementById('ov-localdown');
  if (!box) return;
  const cs = configStore;
  const prov = cs.get('defaultProvider') || 'ollama';
  const isCustom = (cs.get('customProviders') || []).some(p => p.label === prov);
  const last = providersStore.get('lastKnownLocalModel');
  const health = (providersStore.get('health') || []).find(h => h.provider === prov);

  // Só quando as três coisas batem: o provedor em uso é local, ele não respondeu ao discovery, e
  // existe um modelo conhecido para oferecer. Sem qualquer uma delas não há o que dizer.
  if (!isCustom || !last || (health && health.online)) { box.style.display = 'none'; return; }

  box.style.display = '';
  box.className = 'ml-test-result ml-test-fail';
  box.innerHTML = `
    <div class="ml-test-title">${t('ml_local_down_title', { model: esc(last.file) })}</div>
    <div class="form-hint" style="margin:6px 0;">${t('ml_local_down_hint')}</div>
    <button type="button" class="btn btn-primary btn-sm" data-reload-local="${esc(last.file)}">${t('ml_local_down_btn')}</button>`;
}

/**
 * Inverso de checkLocalModelDown(): o modelo local está RODANDO, mas não é mais o provedor em
 * uso — a placa de vídeo continua ocupada por um modelo que ninguém está consultando mais.
 *
 * Achado ao vivo (2026-08-24): trocar o provedor padrão pra Ollama Cloud não descarrega o
 * servidor local sozinho — mesmo princípio de checkLocalModelDown() ao contrário (o NewClaw
 * nunca religa NEM desliga um modelo local sem pedido explícito, porque a GPU pode estar sendo
 * usada por outra coisa; a decisão continua sendo de quem está na frente da máquina). O botão de
 * descarregar já existia (Dashboard, e Adicionar Modelo → Meus arquivos) — o que faltava era
 * avisar NESTA tela, onde a troca de provedor de fato acontece, em vez de depender do usuário
 * lembrar de ir procurar em outra página.
 */
function checkOrphanedLocalModel() {
  const box = document.getElementById('ov-orphanedlocal');
  if (!box) return;
  const cs = configStore;
  const prov = cs.get('defaultProvider') || 'ollama';
  const isCustom = (cs.get('customProviders') || []).some(p => p.label === prov);
  const last = providersStore.get('lastKnownLocalModel');

  // Só quando o modelo local está DE FATO no ar (last.running) E não é mais o provedor em uso —
  // as duas condições precisam bater; sem elas não há recurso órfão para avisar.
  if (isCustom || !last?.running) { box.style.display = 'none'; return; }

  box.style.display = '';
  box.className = 'ml-test-result ml-test-fail';
  box.innerHTML = `
    <div class="ml-test-title">${t('ml_local_orphaned_title', { model: esc(last.file) })}</div>
    <div class="form-hint" style="margin:6px 0;">${t('ml_local_orphaned_hint')}</div>
    <button type="button" class="btn btn-primary btn-sm" data-unload-orphaned="1">${t('ml_local_unload_btn')}</button>`;
}

/**
 * Avisa quando um modelo escolhido pertence a um provedor DIFERENTE do que está em uso.
 *
 * Nasceu de uma falha real (02/08/2026): trocar o provedor deixava as categorias apontando para
 * modelos do provedor anterior, e o sistema continuava funcionando — até o próximo restart, quando
 * respondia `404 model not found`. O realinhamento automático em applyDefaultProviderChange() cobre
 * a troca feita pela UI; esta checagem cobre a CLASSE inteira: configuração vinda do .env editado à
 * mão, de uma versão anterior, de um provider removido, ou de um modelo desinstalado do Ollama.
 *
 * Só reporta o que dá para afirmar: um modelo ausente do catálogo não é acusado de nada — não há
 * como saber a que provedor pertence, e inventar um veredito seria pior que ficar calado.
 */
/**
 * Mapa `modelo → TODOS os provedores que o servem`.
 *
 * Um mesmo modelo pode ser oferecido por mais de um provedor: dois apelidos apontando para o
 * mesmo servidor local (`localhost:8080` e `127.0.0.1:8080` são a mesma máquina e a mesma porta),
 * ou dois serviços distintos que hospedam o mesmo modelo aberto. Antes, este mapa era construído
 * com `Object.fromEntries()`, que só admite UM valor por chave — a duplicata silenciosamente
 * descartava todos os provedores menos o último, e o provedor legítimo passava a ser acusado de
 * não ser o dono.
 *
 * Evidência real (02/08/2026, instância do operador): o catálogo trazia
 * `GLM-4.6V-Flash-Q3_K_M.gguf` duas vezes — `llamafile` e `Modelo local` —, ambos apontando para
 * 127.0.0.1:8080, servidor que de fato servia esse modelo (HTTP 200, id idêntico). A tela exibia
 * "Configuração inconsistente — os modelos abaixo pertencem a outro provedor e vão falhar quando
 * forem usados" nas 6 categorias, sobre uma configuração que estava funcionando, e mandava
 * corrigir de duas formas que não existiam: trocar de provedor (os dois estavam certos) ou trocar
 * de modelo (só havia um). O alerta afirmava o futuro — "vão falhar" — sem base para isso.
 */
function buildModelOwners(catalog) {
  const owners = new Map();
  for (const m of catalog) {
    if (!m || !m.id) continue;
    if (!owners.has(m.id)) owners.set(m.id, new Set());
    owners.get(m.id).add(m.provider);
  }
  return owners;
}

/**
 * O modelo está fora do provedor em uso? Só responde `true` quando o catálogo conhece o modelo
 * E nenhum dos provedores que o servem é o efetivo — modelo desconhecido continua sem veredito.
 */
function isModelOutsideProvider(owners, modelId, provider) {
  const servedBy = owners.get(modelId);
  return !!servedBy && servedBy.size > 0 && !servedBy.has(provider);
}

function checkConfigCoherence() {
  const box = document.getElementById('ov-coherence');
  if (!box) return;
  const cs = configStore;
  const catalog = providersStore.get('catalog') || [];
  if (!catalog.length) { box.style.display = 'none'; return; }

  const owners = buildModelOwners(catalog);
  const prov = cs.get('defaultProvider') || 'ollama';
  const mr = cs.get('modelRouter') || {};
  const labels = { chat: 'Chat', code: t('route_code_cat'), vision: t('route_vision_cat'),
                   light: t('route_light_cat'), analysis: t('route_analysis_cat'), execution: t('route_execution_cat') };

  const problems = [];
  for (const [cat, label] of Object.entries(labels)) {
    const model = mr[cat];
    if (!model) continue;
    // Um provider por categoria explícito manda nessa categoria — comparar contra o padrão daria
    // um falso alarme em quem configurou justamente essa combinação de propósito.
    const effective = mr[`provider_${cat}`] || prov;
    if (isModelOutsideProvider(owners, model, effective)) {
      // Lista todos os provedores que servem o modelo — dizer "é do provedor X" quando existem
      // dois é meia verdade, e é justamente o que tornava a instrução impossível de seguir.
      const owner = [...owners.get(model)].join(', ');
      problems.push({ label, model, owner, effective });
    }
  }

  if (!problems.length) { box.style.display = 'none'; return; }
  box.style.display = '';
  box.className = 'ml-test-result ml-test-fail';
  box.innerHTML = `
    <div class="ml-test-title">${t('ml_coherence_title')}</div>
    <div class="form-hint" style="margin:6px 0;">${t('ml_coherence_hint')}</div>
    <ul style="margin:0;padding-left:18px;">
      ${problems.map(p => `<li>${t('ml_coherence_item', { cat: esc(p.label), model: esc(p.model), owner: esc(p.owner), provider: esc(p.effective) })}</li>`).join('')}
    </ul>`;
}

/** Card "Catálogo de Modelos" (Instalar Modelo) — local canônico único pras métricas de catálogo
 * (contagem, última sincronização, origem, estado); Visão Geral só reflete prontidão agregada. */
function updateCatalogCard() {
  const cs = configStore;
  const s = cs.snap();
  // Mesma fonte da Visão Geral: o card diz "origem: <provider padrão>", então a contagem e o
  // estado ao lado precisam ser DESSE provider — não do Ollama por omissão.
  const h = activeProviderHealth();
  const lastSync = providersStore.get('lastSync');

  const el = id => document.getElementById(id);
  el('cat-count')      && (el('cat-count').textContent = `${h.count} ${t('ml_ov_available_suffix')}`);
  el('cat-lastsync')   && (el('cat-lastsync').textContent = lastSync ? new Date(lastSync).toLocaleTimeString() : '—');
  el('cat-origin')     && (el('cat-origin').textContent = PROV_LABELS[s.defaultProvider] || s.defaultProvider || '—');
  el('cat-syncstatus') && (el('cat-syncstatus').textContent = h.online ? t('ml_ov_online') : (h.error || t('ml_ov_offline')));
  el('cat-dot')        && (el('cat-dot').className = `dot ${h.online ? 'online' : 'offline'}`);
}

// ─── Provider Overview ─────────────────────────────────────────

function renderProviderGrid() {
  const grid = document.getElementById('ml-providerGrid');
  if (!grid) return;
  const cs = configStore;
  const s = cs.snap();
  const health = providersStore.get('health') || [];
  const healthByProvider = Object.fromEntries(health.map(h => [h.provider, h]));
  const ollamaHealth = healthByProvider['ollama'];
  const ollamaOnline = providersStore.get('ollamaOnline');
  const ollamaCount  = providersStore.get('ollamaModelCount') || 0;

  const cards = [];
  // Usado por todos os cards (Ollama e custom) para marcar qual é o principal hoje e esconder o
  // botão de "usar como principal" naquele que já é — precisa vir antes do primeiro card.
  const isCurrentDefault = label => label === (s.defaultProvider || 'ollama');

  // Ollama (sempre presente — provider local/cloud padrão)
  cards.push(`
    <div class="provider-card wide">
      <div class="provider-head">
        <div class="provider-name">🦙 Ollama <span class="badge badge-local">local</span><span class="badge badge-cloud">cloud</span>${isCurrentDefault('ollama') ? `<span class="badge badge-primary">${t('ml_provider_role_primary')}</span>` : ''}</div>
        <div class="provider-health" data-health="ollama">
          <span class="dot ${ollamaOnline ? 'online' : 'offline'}"></span>
          <span>${ollamaOnline ? t('ollama_models_count', { n: ollamaCount }) : (ollamaHealth?.error || t('offline'))}</span>
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">${t('server_url_label') || 'Endpoint'}</label>
          <input type="text" class="form-input" id="pv-ollamaUrl" placeholder="http://localhost:11434" value="${esc(s.ollamaUrl || '')}">
        </div>
        <div class="form-group">
          <label class="form-label">${t('ml_apikey_cloud_label')}</label>
          <input type="password" class="form-input" id="pv-ollamaApiKey" placeholder="${t('ml_optional_placeholder')}">
        </div>
      </div>
      <!-- O card do Ollama não tinha nenhum botão: quem trocasse para um provider local não
           encontrava o caminho de volta (só existia "Usar como Fallback" no card do OUTRO
           provider, um rótulo que não diz "voltar para o Ollama"). Percurso de volta testado como
           usuário em 02/08/2026. Mesmo mecanismo dos demais cards, nada novo. -->
      ${isCurrentDefault('ollama') ? '' : `
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
        <button class="btn btn-ghost btn-sm" data-use-as-primary="ollama">${t('ml_provider_use_as_primary_btn')}</button>
      </div>`}
    </div>`);

  // Custom providers (OpenAI-Compatible) — cada um pode ser usado como PRINCIPAL (tentado
  // primeiro em toda requisição) ou como FALLBACK (papel padrão: só entra automaticamente se
  // todo o resto falhar, via getFallbackOrder() no ProviderFactory — nenhuma ação extra
  // necessária). O botão aqui é só um atalho pro mesmo mecanismo do <select> "Provider padrão"
  // (defaultProvider) — não introduz nenhum conceito novo, só um jeito mais direto de acionar
  // o que já existe sem precisar navegar até outra seção da página.
  for (const p of (s.customProviders || [])) {
    const h = healthByProvider[p.label];
    const isPrimary = isCurrentDefault(p.label);
    cards.push(`
      <div class="provider-card">
        <div class="provider-head">
          <div class="provider-name">🔗 ${esc(p.label)} <span class="badge badge-cloud">OpenAI-Compatible</span>${isPrimary ? `<span class="badge badge-primary">${t('ml_provider_role_primary')}</span>` : ''}</div>
          <div class="provider-health" data-health="${esc(p.label)}">
            <span class="dot ${h ? (h.online ? 'online' : 'offline') : ''}"></span>
            <span>${h ? (h.online ? t('ollama_models_count', { n: h.modelCount }) : t('offline')) : '—'}</span>
          </div>
        </div>
        <div class="form-hint" style="margin-bottom:8px;word-break:break-all;">${esc(p.baseUrl)}</div>
        <div class="form-hint" style="margin-bottom:8px;">${isPrimary ? t('ml_provider_role_primary_hint') : t('ml_provider_role_fallback_hint')}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${isPrimary
            ? `<button class="btn btn-ghost btn-sm" data-use-as-fallback="${esc(p.label)}">${t('ml_provider_use_as_fallback_btn')}</button>`
            : `<button class="btn btn-ghost btn-sm" data-use-as-primary="${esc(p.label)}">${t('ml_provider_use_as_primary_btn')}</button>`}
          <button class="btn btn-ghost btn-sm" data-edit-provider="${esc(p.label)}">${t('ml_edit_btn')}</button>
          <button class="btn btn-ghost btn-sm btn-remove-key" data-remove-provider="${esc(p.label)}">${t('ml_remove_btn')}</button>
        </div>
      </div>`);
  }

  // Cloud providers (API key cards)
  for (const cp of CLOUD_PROVIDERS) {
    const hasKey = s[`has${cp.key.charAt(0).toUpperCase() + cp.key.slice(1)}Key`];
    const isPrimary = isCurrentDefault(cp.key);
    cards.push(`
      <div class="provider-card">
        <div class="provider-head">
          <div class="provider-name">${cp.icon} ${cp.name}${isPrimary ? `<span class="badge badge-primary">${t('ml_provider_role_primary')}</span>` : ''}</div>
          <div class="provider-health"><span class="dot ${hasKey ? 'online' : 'offline'}"></span></div>
        </div>
        <div class="form-group">
          <label class="form-label">${t('ml_apikey_label')}</label>
          <div class="api-key-group">
            <input type="password" class="form-input" id="pv-${cp.key}Key" placeholder="${cp.placeholder}">
            <span class="api-key-status">${hasKey ? '✓ OK' : t('key_missing')}</span>
            <button class="btn btn-ghost btn-sm btn-remove-key" data-remove-key="${cp.key}" style="${hasKey ? '' : 'display:none'}" title="${t('ml_remove_btn')}">✕</button>
          </div>
        </div>
        <!-- Só com chave configurada: eleger como principal um provider sem credencial deixaria
             o sistema apontando para algo que não pode responder. -->
        ${hasKey && !isPrimary ? `
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn btn-ghost btn-sm" data-use-as-primary="${cp.key}">${t('ml_provider_use_as_primary_btn')}</button>
        </div>` : ''}
      </div>`);
  }

  grid.innerHTML = cards.join('');
}

/**
 * Atualiza só os dots/texto de saúde dos cards já renderizados, sem tocar nos <input> —
 * usado no polling periódico para não apagar o que o usuário estiver digitando.
 */
function updateProviderHealthUI() {
  const health = providersStore.get('health') || [];
  const healthByProvider = Object.fromEntries(health.map(h => [h.provider, h]));
  const ollamaOnline = providersStore.get('ollamaOnline');
  const ollamaCount  = providersStore.get('ollamaModelCount') || 0;

  const ollamaEl = document.querySelector('[data-health="ollama"]');
  if (ollamaEl) {
    const ollamaHealth = healthByProvider['ollama'];
    ollamaEl.querySelector('.dot').className = `dot ${ollamaOnline ? 'online' : 'offline'}`;
    ollamaEl.querySelector('span:last-child').textContent = ollamaOnline ? t('ollama_models_count', { n: ollamaCount }) : (ollamaHealth?.error || t('offline'));
  }

  for (const [label, h] of Object.entries(healthByProvider)) {
    if (label === 'ollama') continue;
    const elHealth = document.querySelector(`[data-health="${CSS.escape(label)}"]`);
    if (!elHealth) continue;
    elHealth.querySelector('.dot').className = `dot ${h.online ? 'online' : 'offline'}`;
    elHealth.querySelector('span:last-child').textContent = h.online ? t('ollama_models_count', { n: h.modelCount }) : t('offline');
  }
}

function wireProviderOverview() {
  const cs = configStore;
  const el = id => document.getElementById(id);

  el('ml-syncBtn')?.addEventListener('click', async () => {
    showToast(t('ml_syncing_toast'), 'success');
    await loadProviders(true);
    showToast(t('ml_synced_toast'), 'success');
  });

  document.getElementById('ml-providerGrid')?.addEventListener('input', e => {
    if (e.target.id === 'pv-ollamaUrl')    cs.set('ollamaUrl', e.target.value);
    if (e.target.id === 'pv-ollamaApiKey') cs.set('ollamaApiKey', e.target.value);
    CLOUD_PROVIDERS.forEach(cp => {
      if (e.target.id === `pv-${cp.key}Key`) cs.set(`${cp.key}Key`, e.target.value);
    });
  });

  document.getElementById('ml-providerGrid')?.addEventListener('click', async e => {
    const removeKey = e.target.closest('[data-remove-key]')?.dataset.removeKey;
    if (removeKey) {
      if (!confirm(t('ml_remove_key_confirm', { provider: removeKey }))) return;
      try {
        const f = window.newclawFetch || fetch;
        const res = await f(`/api/providers/key/${removeKey}`, { method: 'DELETE' });
        if ((await res.json()).success) {
          const hasKey = `has${removeKey.charAt(0).toUpperCase() + removeKey.slice(1)}Key`;
          cs.set(hasKey, false);
          showToast(t('ml_key_removed_toast', { provider: removeKey }), 'success');
          renderProviderGrid();
        }
      } catch (err) { showToast('❌ ' + err.message, 'error'); }
      return;
    }
    const removeProvider = e.target.closest('[data-remove-provider]')?.dataset.removeProvider;
    if (removeProvider) {
      if (!confirm(t('ml_remove_provider_confirm', { label: removeProvider }))) return;
      try {
        await removeCustomProvider(removeProvider);
        cs.set('customProviders', (cs.get('customProviders') || []).filter(p => p.label !== removeProvider));
        showToast(t('ml_provider_removed_toast', { label: removeProvider }), 'success');
      } catch (err) { showToast('❌ ' + err.message, 'error'); }
      return;
    }

    // "Usar como Principal" / "Usar como Fallback" — atalho direto no card do provider custom
    // pro mesmo mecanismo do <select> "Provider padrão" (ver applyDefaultProviderChange acima).
    // "Fallback" aqui significa voltar ao Ollama (o padrão de fábrica) — não existe um conceito
    // de "nenhum principal": sempre há exatamente um provider preferido, os demais entram na
    // ordem de fallback automaticamente (getFallbackOrder no ProviderFactory).
    const useAsPrimary = e.target.closest('[data-use-as-primary]')?.dataset.useAsPrimary;
    if (useAsPrimary) {
      logAcaoUI('definir-provedor-principal', 'iniciando', useAsPrimary);
      // Toast do "virou principal" PRIMEIRO: applyDefaultProviderChange pode emitir logo depois o
      // aviso de modelos reajustados, que é a informação mais importante das duas — se viesse
      // antes, seria substituída na tela e o usuário nunca saberia que os modelos mudaram.
      showToast(t('ml_provider_set_primary_toast', { label: useAsPrimary }), 'success');
      applyDefaultProviderChange(useAsPrimary);
      return;
    }
    const useAsFallback = e.target.closest('[data-use-as-fallback]')?.dataset.useAsFallback;
    if (useAsFallback) {
      logAcaoUI('voltar-para-ollama', 'iniciando', useAsFallback);
      applyDefaultProviderChange('ollama');
      showToast(t('ml_provider_set_fallback_toast', { label: useAsFallback }), 'success');
      return;
    }

    const editProvider = e.target.closest('[data-edit-provider]')?.dataset.editProvider;
    if (editProvider) {
      startEditingCustomProvider(editProvider);
    }
  });

  // Presets do formulário de custom provider
  document.querySelectorAll('.chip[data-preset]').forEach(chip => {
    chip.addEventListener('click', () => {
      const labelInput = document.getElementById('ml-newProvLabel');
      const urlInput   = document.getElementById('ml-newProvUrl');
      if (labelInput) labelInput.value = chip.dataset.preset;
      if (urlInput)   urlInput.value   = chip.dataset.url;
    });
  });

  document.getElementById('ml-addProvBtn')?.addEventListener('click', async () => {
    const label   = document.getElementById('ml-newProvLabel')?.value.trim();
    const baseUrl = document.getElementById('ml-newProvUrl')?.value.trim();
    const apiKeyRaw = document.getElementById('ml-newProvKey')?.value.trim();
    const model   = document.getElementById('ml-newProvModel')?.value.trim();
    // Issue 057 (G4): '' = padrão do modelo (o servidor não grava o campo).
    const thinking = document.getElementById('ml-newProvThinking')?.value || '';
    if (!label || !baseUrl) { showToast(t('ml_provider_fill_required'), 'error'); return; }

    const btn = document.getElementById('ml-addProvBtn');
    btn.disabled = true; // evita duplo-clique disparar 2 requisições (ex.: rede lenta)
    try {
      if (editingProviderLabel) {
        // Campo de senha em branco → apiKey undefined → PUT preserva a chave já salva
        // (ver editCustomProvider em api.js). Label não muda (é a chave do provider).
        await editCustomProvider(editingProviderLabel, { baseUrl, apiKey: apiKeyRaw || undefined, model: model || undefined, thinking });
        cs.set('customProviders', (cs.get('customProviders') || []).map(p =>
          p.label === editingProviderLabel
            ? { ...p, baseUrl, model: model || undefined, thinking: thinking || undefined, hasKey: apiKeyRaw ? true : p.hasKey }
            : p
        ));
        showToast(t('ml_provider_updated_toast', { label: editingProviderLabel }), 'success');
        stopEditingCustomProvider();
      } else {
        await addCustomProvider({ label, baseUrl, apiKey: apiKeyRaw || undefined, model: model || undefined, thinking: thinking || undefined });
        cs.set('customProviders', [...(cs.get('customProviders') || []), { label, baseUrl, model: model || undefined, thinking: thinking || undefined, hasKey: !!apiKeyRaw }]);
        showToast(t('ml_provider_added_toast', { label }), 'success');
        document.getElementById('ml-newProvLabel').value = '';
        document.getElementById('ml-newProvUrl').value   = '';
        document.getElementById('ml-newProvKey').value   = '';
        document.getElementById('ml-newProvModel').value = '';
        document.getElementById('ml-newProvThinking').value = '';
      }
    } catch (err) { showToast(t('ui_error_prefix') + ': ' + err.message, 'error'); }
    finally { btn.disabled = false; }
  });

  document.getElementById('ml-cancelEditProvBtn')?.addEventListener('click', () => stopEditingCustomProvider());

  // Testar conexão — antes de cadastrar. Sem isto, um endereço errado (ou o servidor local
  // desligado) só se revelava depois de salvar, indiretamente, num dot cinza no card.
  document.getElementById('ml-testProvBtn')?.addEventListener('click', async () => {
    const baseUrl = document.getElementById('ml-newProvUrl')?.value.trim();
    const apiKey  = document.getElementById('ml-newProvKey')?.value.trim();
    const out = document.getElementById('ml-testProvResult');
    if (!baseUrl) { showToast(t('ml_provider_fill_url'), 'error'); return; }

    const btn = document.getElementById('ml-testProvBtn');
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = t('ml_provider_testing');
    if (out) { out.style.display = ''; out.innerHTML = `<div class="form-hint">${t('ml_provider_testing')}</div>`; }
    try {
      const r = await testCustomProvider({ baseUrl, apiKey: apiKey || undefined });
      renderProviderTestResult(r);
    } catch (err) {
      renderProviderTestResult({ online: false, models: [], error: err.message });
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // Clicar num modelo listado pelo teste preenche o campo "Modelo" — o id vem do servidor do
  // próprio usuário, então não há o que digitar errado. Delegação: o conteúdo é recriado a cada
  // teste. (Para endpoints de modelo único o campo pode ficar vazio; o servidor ignora o campo.)
  document.getElementById('ml-testProvResult')?.addEventListener('click', e => {
    const pick = e.target.closest('[data-pick-model]')?.dataset.pickModel;
    if (!pick) return;
    const input = document.getElementById('ml-newProvModel');
    if (input) input.value = pick;
    showToast(t('ml_provider_model_picked', { model: pick }), 'success');
  });
}

/** Veredito do teste de conexão. Em caso de falha mostra a mensagem real do servidor/rede —
 *  nunca um "erro" genérico: é ela que diz se o problema é porta errada, servidor desligado ou
 *  caminho sem o /v1 no fim. */
function renderProviderTestResult(r) {
  const out = document.getElementById('ml-testProvResult');
  if (!out) return;
  out.style.display = '';
  if (!r.online) {
    out.innerHTML = `
      <div class="ml-test-result ml-test-fail">
        <div class="ml-test-title">❌ ${t('ml_provider_test_fail')}</div>
        <div class="ml-test-detail">${esc(r.error || '')}</div>
        <div class="form-hint" style="margin-top:6px;">${t('ml_provider_test_hint')}</div>
      </div>`;
    return;
  }
  const models = r.models || [];
  out.innerHTML = `
    <div class="ml-test-result ml-test-ok">
      <div class="ml-test-title">✅ ${t('ml_provider_test_ok', { n: models.length })}</div>
      ${models.length
        ? `<div class="form-hint" style="margin:6px 0;">${t('ml_provider_test_pick_hint')}</div>
           <div class="chips">${models.map(m => `<div class="chip" data-pick-model="${esc(m)}">${esc(m)}</div>`).join('')}</div>`
        : `<div class="form-hint" style="margin-top:6px;">${t('ml_provider_test_nomodels')}</div>`}
    </div>`;
}

// ─── Model Registry (tabela reutilizada — browse em Registry, seleção em Routing) ─────

/**
 * Gera as linhas <tr> do catálogo. Único ponto de renderização de linha de modelo — a tabela de
 * consulta (Registry, modos Instalados/Cloud) e o seletor por categoria (Routing) chamam esta
 * mesma função, em vez de duplicar a lógica de escapamento/badges/capability tags (Sprint UX-002).
 *
 * installedIds !== null implica "modo cloud": a última coluna vira ação de instalar em vez de
 * status, e modelos já instalados ganham um badge "Instalado" em vez do botão — nunca escondidos.
 */
function buildModelRows(models, { selectable = false, selectedId = null, currentId = null, installedIds = null, localFiles = false, runningFile = null, canServe = false, extraTags = null } = {}) {
  if (!models.length) {
    return `<tr><td colspan="${selectable ? 6 : 5}" class="empty" style="padding:20px;color:var(--text-soft);">${t('ml_none_found')}</td></tr>`;
  }
  const capLabels = getCapabilityLabels();
  return models.map(m => {
    const isCurrent = !!currentId && m.id === currentId;
    const isSelected = selectable && !!selectedId && m.id === selectedId;
    const indisponivel = m.status === 'unavailable';
    // A linha escolhida tem destaque próprio — antes só o ícone do rádio mudava de tom (QA de 08/12/2026).
    const rowClass = [selectable && !indisponivel ? 'model-row-selectable' : '', isCurrent ? 'model-row-current' : '', isSelected ? 'model-row-selected' : '', indisponivel ? 'model-row-unavailable' : ''].filter(Boolean).join(' ');
    // Ação/status sempre na ÚLTIMA coluna — é o que o usuário mais precisa clicar (instalar/
    // selecionar), fica mais fácil de achar no final da linha em vez de no meio da tabela.
    // Arquivo em disco: o que importa saber é se ALGUM servidor já o está servindo agora — é a
    // diferença entre "posso escolher e usar" e "preciso carregá-lo antes". Fato verificado pelo
    // discovery (o id exposto pelo servidor é o nome do arquivo), nunca inferido.
    // Três estados distintos, cada um com a ação que faz sentido nele:
    //  - é o modelo que ESTE dashboard carregou  → pode descarregar (libera a RAM da máquina)
    //  - está sendo servido por fora             → só informa; não é nosso processo para encerrar
    //  - está no disco, parado                   → carregar, se houver executável de servidor
    const lastCell = localFiles
      ? (runningFile && m.id === runningFile
          ? `<span class="model-installed-badge">${t('ml_local_served_badge')}</span>
             <button type="button" class="btn btn-ghost btn-sm" data-unload-local="1">${t('ml_local_unload_btn')}</button>`
          : m.served
            ? `<span class="model-installed-badge">${t('ml_local_served_badge')}</span>`
            : canServe
              ? `<button type="button" class="btn btn-primary btn-sm" data-serve-local="${esc(m.id)}">${t('ml_local_serve_btn')}</button>`
              : `<span class="model-notserved-badge" title="${t('ml_local_notserved_hint')}">${t('ml_local_notserved_badge')}</span>`)
      : installedIds
        ? (installedIds.has(m.id)
            ? `<span class="model-installed-badge">${t('ml_installed_badge')}</span>`
            : `<button type="button" class="btn btn-primary btn-sm" data-activate-cloud="${esc(m.id)}">${t('ml_install_btn')}</button>`)
        : indisponivel
          ? `<span class="dot offline" style="display:inline-block;"></span> <span title="${esc(m.unavailableReason || '')}">${t('ml_unavailable_status')}</span>`
          : `<span class="dot online" style="display:inline-block;"></span> ${t('ml_available_status')}`;
    const sizeBadge = (localFiles && m.sizeBytes)
      ? ` <span class="model-size-badge">${esc(formatBytes(m.sizeBytes))}</span>` : '';
    // Engrenagem por modelo: opções de carregamento dependem da GPU/RAM da máquina e do modelo
    // (camadas na GPU, projetor de visão, contexto). Marcada quando já há algo configurado, para
    // o usuário ver de relance quais modelos ele já ajustou.
    const optionsBtn = localFiles
      ? ` <button type="button" class="btn btn-ghost btn-sm model-opts-btn${m.options ? ' has-options' : ''}" data-opts-local="${esc(m.id)}" title="${t('ml_local_opts_title')}">⚙️</button>`
      : '';
    return `
    <tr class="${rowClass}" data-model-id="${esc(m.id)}" data-model-provider="${esc(m.provider)}"${indisponivel ? ` data-unavailable="${esc(m.unavailableReason || t('ml_unavailable_status'))}"` : ''}>
      ${selectable ? `<td class="model-radio-cell">${isSelected ? '🔘' : '⚪'}</td>` : ''}
      <td class="model-table-id">${esc(m.id)}${sizeBadge}${isCurrent ? ` <span class="model-current-badge">${t('ml_current_badge')}</span>` : ''}</td>
      <td><span class="badge badge-${m.provider === 'ollama' ? 'local' : 'cloud'}">${esc(m.provider)}</span></td>
      <td>${(m.capabilities || []).map(c => `<span class="model-cap-tag">${capLabels[c] || c}</span>`).join(' ')}${extraTags ? extraTags(m) : ''}</td>
      <td>${esc(formatContextWindow(m.contextWindow))}</td>
      <td>${lastCell}${optionsBtn}</td>
    </tr>`;
  }).join('');
}

/**
 * Varre a pasta de modelos locais. Usa o valor digitado no campo (permite conferir um caminho
 * antes de salvá-lo) e cai para a pasta já salva na configuração quando o campo está vazio.
 */
async function loadLocalModels() {
  const typed = document.getElementById('mr-localDir')?.value.trim();
  try {
    const r = await getLocalModels(typed || undefined);
    localCatalog = r.models || [];
    localConfigured = !!r.configured;
    localError = r.error || '';
    localServerBinary = r.serverBinary || null;
    localProjectors = r.projectors || [];
    localRunning = r.running || null;
  } catch (err) {
    localCatalog = [];
    localConfigured = true;
    localError = err.message;
    localServerBinary = null;
    localRunning = null;
    localProjectors = [];
  }
}

/**
 * Parâmetros oferecidos como botão no editor de opções.
 *
 * São ATALHOS para quem não conhece a sintaxe, não uma lista fechada: o campo de texto continua
 * aceitando qualquer coisa, porque cada servidor local tem o seu vocabulário. Os nomes aqui são
 * os do ecossistema llama.cpp/llamafile, que é o caso de uso mais comum.
 *
 * Note que nenhum VALOR vem preenchido: `--n-gpu-layers 12` é a divisão certa numa placa de 16GB
 * e errada numa de 8GB. O botão oferece o parâmetro; o número é de quem conhece a própria máquina.
 */
function getServerParams() {
  return [
    { flag: '--n-gpu-layers',     value: true,  placeholder: 'ex.: 12',   desc: t('ml_param_ngl') },
    { flag: '-c',                 value: true,  placeholder: 'ex.: 8192', desc: t('ml_param_ctx') },
    { flag: '-fit',               value: true,  placeholder: 'off',       desc: t('ml_param_fit') },
    { flag: '-ctxcp',             value: true,  placeholder: '0',         desc: t('ml_param_ctxcp') },
    { flag: '--no-mmap',          value: false,                            desc: t('ml_param_nommap') },
    { flag: '--no-warmup',        value: false,                            desc: t('ml_param_nowarmup') },
    // Sampling — cada modelo costuma ter uma recomendação oficial diferente; o botão só oferece o
    // parâmetro, o valor é de quem leu a recomendação do modelo escolhido (mesma filosofia dos 4
    // parâmetros acima: nenhum vem preenchido).
    { flag: '--temp',             value: true,  placeholder: 'ex.: 0.8',  desc: t('ml_param_temp') },
    { flag: '--top-p',            value: true,  placeholder: 'ex.: 0.95', desc: t('ml_param_topp') },
    { flag: '--top-k',            value: true,  placeholder: 'ex.: 40',   desc: t('ml_param_topk') },
    { flag: '--min-p',            value: true,  placeholder: 'ex.: 0.05', desc: t('ml_param_minp') },
    { flag: '--repeat-penalty',   value: true,  placeholder: 'ex.: 1.1',  desc: t('ml_param_repeatpenalty') },
    { flag: '--presence-penalty', value: true,  placeholder: 'ex.: 0.0',  desc: t('ml_param_presencepenalty') },
    { flag: '--flash-attn',       value: true,  placeholder: 'auto',      desc: t('ml_param_flashattn') },
    { flag: '--jinja',            value: false,                           desc: t('ml_param_jinja') },
  ];
}

/** Lê o valor atual de um parâmetro na linha de opções (null = não está presente). */
function readParam(tokens, flag, hasValue) {
  const i = tokens.indexOf(flag);
  if (i === -1) return null;
  return hasValue ? (tokens[i + 1] ?? '') : '';
}

/** Reescreve a linha de opções com um parâmetro ligado (com valor) ou desligado. */
function writeParam(raw, flag, hasValue, valueOrNull) {
  const tokens = raw.trim() ? raw.trim().split(/\s+/) : [];
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === flag) { if (hasValue) i++; continue; }  // remove ocorrência anterior
    out.push(tokens[i]);
  }
  if (valueOrNull !== null) {
    out.push(flag);
    if (hasValue && valueOrNull) out.push(valueOrNull);
  }
  return out.join(' ');
}

/**
 * Editor das opções de carregamento de um modelo local.
 *
 * Existe porque o NewClaw sobe o servidor com o mínimo necessário para falar com ele, e cada
 * modelo/máquina precisa de mais: quantas camadas cabem na GPU, qual projetor de visão usar, se
 * o contexto precisa ser limitado para o cache não estourar a VRAM. Esses valores NÃO podem vir
 * embutidos no projeto — `--n-gpu-layers 12` é a divisão certa numa placa de 16GB e errada numa
 * de 8GB, e um projetor só existe para alguns modelos. É configuração de máquina, por modelo.
 */
function renderLocalOptionsEditor() {
  const box = document.getElementById('mr-localOpts');
  if (!box) return;
  if (!localOptionsFor) { box.style.display = 'none'; return; }
  const model = (localCatalog || []).find(m => m.id === localOptionsFor);
  if (!model) { box.style.display = 'none'; return; }

  const atual = (configStore.get('localModelOptions') || {})[localOptionsFor] || '';
  const tokens = atual.trim() ? atual.trim().split(/\s+/) : [];
  const params = getServerParams();

  // Botões de parâmetro: marcados quando presentes na linha. Clicar liga/desliga, e quem tem
  // valor ganha um campo ao lado. Assim ninguém precisa conhecer a sintaxe para configurar.
  const paramChips = params.map(p => {
    const val = readParam(tokens, p.flag, p.value);
    const on = val !== null;
    return `<div class="param-chip${on ? ' on' : ''}" title="${esc(p.desc)}">
      <button type="button" class="param-toggle" data-param="${esc(p.flag)}" data-hasvalue="${p.value}">${on ? '☑' : '☐'} <code>${esc(p.flag)}</code></button>
      ${p.value ? `<input type="text" class="param-value" data-param-value="${esc(p.flag)}" placeholder="${esc(p.placeholder)}" value="${esc(val ?? '')}" ${on ? '' : 'disabled'}>` : ''}
    </div>`;
  }).join('');

  // Projetor de visão. Separado em dois grupos porque o projetor errado não dá erro — o modelo
  // responde lixo, que é pior. A ordenação vem do servidor (por semelhança de nome com ESTE
  // modelo) e nenhum é escondido: é sugestão pelo nome, não verificação de compatibilidade.
  // A lista sai vazia aqui de propósito e é preenchida por buildMmprojOptions() assim que o
  // servidor responde COM A ORDEM PARA ESTE MODELO. Desenhar com o que estava em memória mostrava
  // a sugestão do modelo aberto anteriormente — visto na tela em 02/08/2026, e perigoso: o
  // projetor errado não falha, faz o modelo responder lixo.
  const mmVal = readParam(tokens, '--mmproj', true);
  const mmprojRow = `
    <div class="param-chip${mmVal !== null ? ' on' : ''}" id="mr-mmprojChip" title="${esc(t('ml_param_mmproj'))}" style="display:none;">
      <span class="param-toggle-static">🖼️ <code>--mmproj</code></span>
      <select class="param-value" id="mr-mmprojSelect" style="min-width:240px;"></select>
    </div>`;

  box.style.display = '';
  box.className = 'ml-test-result';
  box.innerHTML = `
    <div class="ml-test-title">⚙️ ${t('ml_local_opts_for', { model: esc(model.id) })}</div>
    <div class="form-hint" style="margin:6px 0;">${t('ml_local_opts_hint')}</div>

    <div class="form-hint" style="margin:10px 0 4px;">${t('ml_local_opts_click_hint')}</div>
    <div class="param-grid">${paramChips}${mmprojRow}</div>

    <div class="form-hint" style="margin:12px 0 4px;">${t('ml_local_opts_advanced')}</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
      <input type="text" class="form-input" id="mr-optsInput" style="flex:1;min-width:260px;font-family:var(--font-mono,monospace);font-size:.8rem;"
             placeholder="${t('ml_local_opts_placeholder')}" value="${esc(atual)}">
      <button type="button" class="btn btn-primary btn-sm" id="mr-optsSave">${t('ml_local_opts_save')}</button>
      <button type="button" class="btn btn-ghost btn-sm" id="mr-optsCancel">${t('ml_cancel_btn')}</button>
    </div>
    <!-- Comando final montado. É o que responde "como eu ia saber?": em vez de o usuário precisar
         entender o que o NewClaw acrescenta por baixo, ele VÊ a linha que será executada. -->
    <div class="form-hint" style="margin-top:10px;">${t('ml_local_opts_preview_label')}</div>
    <pre class="ml-cmd-preview" id="mr-optsPreview">…</pre>
    <!-- Flag conhecida sem valor (ex.: "-fit" sem "off") — mesma checagem que /local/serve rejeita
         antes de subir o processo; aqui é só aviso, porque o usuário ainda pode estar digitando. -->
    <div id="mr-optsWarnings" style="display:none;margin-top:8px;color:var(--warning,#f59e0b);font-size:.8rem;"></div>
    <div class="form-hint" style="margin-top:8px;">${t('ml_local_opts_examples')}</div>`;

  const input = document.getElementById('mr-optsInput');
  // Atualiza a cada digitação, com uma pequena espera para não disparar a cada tecla.
  let timer = null;
  const refresh = async () => {
    try {
      const r = await previewLocalCommand(localOptionsFor, input.value);
      const el = document.getElementById('mr-optsPreview');
      if (el) el.textContent = r.command || '';
      const warnEl = document.getElementById('mr-optsWarnings');
      if (warnEl) {
        const warnings = r.warnings || [];
        warnEl.style.display = warnings.length ? '' : 'none';
        warnEl.innerHTML = warnings.map(w => `⚠️ ${esc(w)}`).join('<br>');
      }
      // A ordenação dos projetores depende do modelo e vem junto com o preview; o select só é
      // preenchido aqui, quando existe resposta PARA ESTE modelo.
      if (r.projectors) { localProjectors = r.projectors; buildMmprojOptions(); }
    } catch { /* preview é auxiliar: falhar aqui não pode atrapalhar a edição */ }
  };
  const schedulePreview = () => { clearTimeout(timer); timer = setTimeout(refresh, 350); };
  input?.addEventListener('input', schedulePreview);

  // O campo de texto continua sendo a fonte de verdade; os botões apenas o reescrevem. Uma única
  // representação evita que botão e texto discordem — o que apareceria como uma opção "ligada"
  // que não está no comando, ou o contrário.
  box.querySelectorAll('.param-toggle').forEach(btn => {
    btn.addEventListener('click', () => {
      const flag = btn.dataset.param;
      const hasValue = btn.dataset.hasvalue === 'true';
      const ligado = input.value.trim().split(/\s+/).includes(flag);
      const campo = box.querySelector(`[data-param-value="${CSS.escape(flag)}"]`);
      input.value = writeParam(input.value, flag, hasValue, ligado ? null : (campo?.value || ''));
      renderLocalOptionsEditor();   // redesenha marcações e estados
      document.getElementById('mr-optsInput').value = input.value;
      schedulePreviewAfterRerender();
    });
  });

  box.querySelectorAll('[data-param-value]').forEach(campo => {
    campo.addEventListener('input', () => {
      const flag = campo.dataset.paramValue;
      const el = document.getElementById('mr-optsInput');
      el.value = writeParam(el.value, flag, true, campo.value);
      schedulePreview();
    });
  });

  document.getElementById('mr-mmprojSelect')?.addEventListener('change', e => {
    const el = document.getElementById('mr-optsInput');
    el.value = writeParam(el.value, '--mmproj', true, e.target.value || null);
    schedulePreview();
  });

  refresh();
}

/**
 * Preenche a lista de projetores com a ordem calculada para o modelo aberto. Separado do desenho
 * do editor porque depende de uma resposta do servidor: até ela chegar, o campo fica escondido em
 * vez de mostrar a lista do modelo anterior.
 */
function buildMmprojOptions() {
  const chip = document.getElementById('mr-mmprojChip');
  const sel = document.getElementById('mr-mmprojSelect');
  const input = document.getElementById('mr-optsInput');
  if (!chip || !sel || !input) return;

  const lista = localProjectors || [];
  if (!lista.length) { chip.style.display = 'none'; return; }

  const tokens = input.value.trim() ? input.value.trim().split(/\s+/) : [];
  const atual = readParam(tokens, '--mmproj', true);
  const sugeridos = lista.filter(p => p.likely);
  const outros = lista.filter(p => !p.likely);
  const opt = p => `<option value="${esc(p.file)}"${atual === p.file ? ' selected' : ''}>${esc(p.file)}</option>`;

  sel.innerHTML = `<option value="">${t('ml_param_mmproj_none')}</option>
    ${sugeridos.length ? `<optgroup label="${t('ml_param_mmproj_likely')}">${sugeridos.map(opt).join('')}</optgroup>` : ''}
    ${outros.length ? `<optgroup label="${t('ml_param_mmproj_others')}">${outros.map(opt).join('')}</optgroup>` : ''}`;
  chip.style.display = '';
  chip.classList.toggle('on', atual !== null);
}

/** Repete o preview depois de um redesenho do editor (o elemento anterior deixou de existir). */
function schedulePreviewAfterRerender() {
  setTimeout(async () => {
    const el = document.getElementById('mr-optsInput');
    const out = document.getElementById('mr-optsPreview');
    if (!el || !out) return;
    try { out.textContent = (await previewLocalCommand(localOptionsFor, el.value)).command || ''; } catch {}
  }, 50);
}

/**
 * Explica, em texto, o que está acontecendo e o que o usuário pode fazer. Existe porque a versão
 * anterior desta aba apenas listava arquivos e escrevia "Não carregado" — sem nada que dissesse
 * que era preciso carregar um modelo, nem como (relatado pelo usuário em 2026-08-02: "como a
 * pessoa vai saber que tem que subir? não tem nada explicando no navegador"). Uma tela que mostra
 * um estado sem oferecer nem explicar a ação correspondente é uma tela incompleta.
 */
function updateLocalExplainer() {
  const box = document.getElementById('mr-localExplain');
  if (!box) return;
  if (localRunning) {
    box.className = 'ml-test-result ml-test-ok';
    box.innerHTML = `<div class="ml-test-title">${t('ml_local_running_title', { model: esc(localRunning.file) })}</div>
      <div class="form-hint">${t('ml_local_running_hint')}</div>`;
  } else if (localServerBinary) {
    box.className = 'ml-guide-box';
    box.innerHTML = t('ml_local_ready_hint', { binary: esc(localServerBinary) });
  } else {
    // Sem executável: o usuário PRECISA saber por que não há botão, senão a tela vira um mistério.
    box.className = 'ml-test-result ml-test-fail';
    box.innerHTML = `<div class="ml-test-title">${t('ml_local_nobinary_title')}</div>
      <div class="form-hint">${t('ml_local_nobinary_hint')}</div>`;
  }
  box.style.display = '';
}

/** Busca + filtro de capability — mesmo critério nos três modos (Instalados/Cloud/Local). */
function filterCatalog(list) {
  const term = registrySearch.toLowerCase();
  return list.filter(m => {
    if (term && !m.id.toLowerCase().includes(term)) return false;
    if (registryFilters.size > 0 && !m.capabilities?.some(c => registryFilters.has(c))) return false;
    return true;
  });
}

async function renderModelTable() {
  const tbody = document.getElementById('mr-tbody');
  if (!tbody) return;

  // O campo de pasta só faz sentido no modo Local — nos outros dois a origem é remota.
  const dirRow = document.getElementById('mr-localDirRow');
  if (dirRow) dirRow.style.display = registryMode === 'local' ? '' : 'none';

  if (registryMode === 'local') {
    if (localCatalog === null) {
      tbody.innerHTML = `<tr><td colspan="5" class="empty" style="padding:20px;color:var(--text-soft);">${t('ml_local_loading')}</td></tr>`;
      await loadLocalModels();
      if (registryMode !== 'local') return; // usuário trocou de modo durante a varredura
    }
    if (!localConfigured) {
      tbody.innerHTML = `<tr><td colspan="5" class="empty" style="padding:20px;color:var(--text-soft);">${t('ml_local_notconfigured')}</td></tr>`;
      return;
    }
    if (localError) {
      tbody.innerHTML = `<tr><td colspan="5" class="empty" style="padding:20px;color:var(--text-soft);">${t('ml_local_dir_error')} <code>${esc(localError)}</code></td></tr>`;
      return;
    }
    const filtered = filterCatalog(localCatalog);
    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" class="empty" style="padding:20px;color:var(--text-soft);">
        ${localCatalog.length === 0 ? t('ml_local_empty') : t('ml_no_match_filter')}</td></tr>`;
      return;
    }
    tbody.innerHTML = buildModelRows(filtered, {
      localFiles: true,
      runningFile: localRunning?.file || null,
      canServe: !!localServerBinary,
    });
    updateLocalExplainer();
    renderLocalOptionsEditor();
    return;
  }

  if (registryMode === 'cloud') {
    if (cloudCatalog === null) {
      tbody.innerHTML = `<tr><td colspan="5" class="empty" style="padding:20px;color:var(--text-soft);">${t('ml_cloud_loading')}</td></tr>`;
      cloudCatalog = await getCloudCatalog();
      if (registryMode !== 'cloud') return; // usuário trocou de modo enquanto o fetch rodava
    }
    const filtered = filterCatalog(cloudCatalog);
    if (filtered.length === 0) {
      const term = registrySearch.trim();
      // Nada no catálogo dos ~18 modelos cloud conhecidos bate com a busca — ainda assim pode ser
      // um modelo real (custom/privado) que só não está nessa lista. Em vez de um campo de "puxar"
      // separado (confundia com a busca), a própria busca sem resultado já oferece essa saída.
      const fallback = (cloudCatalog.length > 0 && term)
        ? `<div style="margin-top:10px;">${t('ml_not_found_hint', { term: esc(term) })} <button type="button" class="btn btn-ghost btn-sm" data-pull-term="${esc(term)}">${t('ml_try_pull_btn', { term: esc(term) })}</button></div>`
        : '';
      tbody.innerHTML = `<tr><td colspan="5" class="empty" style="padding:20px;color:var(--text-soft);">
        ${cloudCatalog.length === 0 ? t('ml_cloud_unavailable') : t('ml_no_match_term', { term: esc(term) })}
        ${fallback}
      </td></tr>`;
      return;
    }
    const installedIds = new Set((providersStore.get('catalog') || []).map(m => m.id));
    tbody.innerHTML = buildModelRows(filtered, { installedIds });
    return;
  }

  const catalog = providersStore.get('catalog') || [];
  const filtered = filterCatalog(catalog);
  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty" style="padding:20px;color:var(--text-soft);">
      ${catalog.length === 0 ? t('ml_no_models_yet') : t('ml_no_match_filter')}
    </td></tr>`;
    return;
  }
  tbody.innerHTML = buildModelRows(filtered);
}

function wireModelRegistry(container) {
  const searchInput = document.getElementById('mr-search');
  searchInput?.addEventListener('input', e => {
    registrySearch = e.target.value;
    renderModelTable();
  });

  container.querySelectorAll('#mr-filters .chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const cap = chip.dataset.cap;
      if (registryFilters.has(cap)) { registryFilters.delete(cap); chip.classList.remove('chip-active'); }
      else { registryFilters.add(cap); chip.classList.add('chip-active'); }
      renderModelTable();
    });
  });

  container.querySelectorAll('#mr-modeToggle .cat-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      container.querySelectorAll('#mr-modeToggle .cat-btn').forEach(b => b.classList.toggle('active', b === btn));
      registryMode = btn.dataset.mode;
      renderModelTable();
    });
  });

  // Salvar/cancelar as opções de carregamento. Delegação no container porque o painel é recriado
  // a cada renderização da tabela.
  document.getElementById('mr-localOpts')?.addEventListener('click', async e => {
    if (e.target.id === 'mr-optsCancel') { localOptionsFor = null; renderLocalOptionsEditor(); return; }
    if (e.target.id !== 'mr-optsSave') return;
    const valor = document.getElementById('mr-optsInput')?.value.trim() || '';
    const mapa = { ...(configStore.get('localModelOptions') || {}) };
    // Campo vazio REMOVE a entrada em vez de guardar string vazia: assim o .env não acumula
    // modelos sem opção nenhuma, e "sem opções" tem uma representação só.
    if (valor) mapa[localOptionsFor] = valor; else delete mapa[localOptionsFor];
    configStore.set('localModelOptions', mapa);
    const btn = document.getElementById('mr-optsSave');
    btn.disabled = true;
    try {
      await doSave();
      showToast(t('ml_local_opts_saved', { model: localOptionsFor }), 'success');
      localOptionsFor = null;
      localCatalog = null;          // recarrega para o marcador da engrenagem refletir o estado
      await renderModelTable();
    } catch (err) {
      showToast('❌ ' + err.message, 'error');
      btn.disabled = false;
    }
  });

  // Pasta de modelos locais: digitar guarda no configStore (o Salvar global persiste, como
  // qualquer outro campo da página); buscar varre na hora, sem exigir salvar antes.
  const dirInput = document.getElementById('mr-localDir');
  dirInput?.addEventListener('input', e => configStore.set('localModelsDir', e.target.value));
  dirInput?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); if (e.isComposing || e.keyCode === 229) return; document.getElementById('mr-localScanBtn')?.click(); } });

  document.getElementById('mr-localScanBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('mr-localScanBtn');
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = t('ml_local_scanning');
    try {
      localCatalog = null;   // força nova varredura em vez de reusar o resultado anterior
      await renderModelTable();
      const n = (localCatalog || []).length;
      if (localError) {
        showToast('❌ ' + localError, 'error');
      } else {
        // Buscar com sucesso É a declaração "esta é a minha pasta" — persistir aqui evita a
        // armadilha observada ao percorrer a tela como usuário leigo (2026-08-02): os modelos
        // apareciam listados, mas "Usar este modelo" respondia "nenhuma pasta configurada",
        // porque carregar usa a pasta SALVA e o usuário ainda não tinha clicado em Salvar. Pedir
        // um Salvar entre ver a lista e usar um item dela não faz sentido para quem está usando.
        await doSave();
        showToast(t('ml_local_found_toast', { n }), 'success');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // Delegação — sobrevive ao innerHTML do tbody sendo trocado a cada renderModelTable().
  document.getElementById('mr-tbody')?.addEventListener('click', async e => {
    // ── Carregar um modelo que está no disco ────────────────────────────────
    const serveBtn = e.target.closest('[data-serve-local]');
    if (serveBtn) {
      const file = serveBtn.dataset.serveLocal;
      serveBtn.disabled = true;
      showToast(t('ml_local_serving_toast', { model: file }), 'success');
      // Contador de tempo no próprio botão: um .gguf de 16 GB leva minutos e o único sinal antes
      // era a palavra "Carregando…" parada — indistinguível de travamento, e o usuário clicava de
      // novo. Ver o tempo correr é a prova barata de que algo está acontecendo.
      const startedAt = Date.now();
      const tick = () => {
        const s = Math.floor((Date.now() - startedAt) / 1000);
        serveBtn.textContent = `${t('ml_local_serving')} ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      };
      tick();
      const timer = setInterval(tick, 1000);
      try {
        const r = await serveLocalModel(file);
        clearInterval(timer);
        // Carregar o modelo e não conectá-lo ao NewClaw deixaria o trabalho pela metade: o
        // usuário clicou em "usar", não em "iniciar um servidor". O provider é criado (ou
        // reapontado) aqui reusando as mesmas rotas de provider custom já existentes.
        await ensureLocalProvider(r.url, file);
        showToast(t('ml_local_served_toast', { model: file }), 'success');
        await loadProviders(true);   // catálogo e saúde refletem o modelo recém-carregado
        localCatalog = null;
        await renderModelTable();
      } catch (err) {
        clearInterval(timer);
        showToast('❌ ' + (err.message === 'no_server_binary' ? t('ml_local_nobinary_title') : err.message), 'error');
        serveBtn.disabled = false;
        serveBtn.textContent = t('ml_local_serve_btn');
      }
      return;
    }

    // ── Abrir as opções de carregamento daquele modelo ──────────────────────
    const optsBtn = e.target.closest('[data-opts-local]');
    if (optsBtn) {
      const file = optsBtn.dataset.optsLocal;
      localOptionsFor = (localOptionsFor === file) ? null : file; // clicar de novo fecha
      localProjectors = [];  // a ordem é por modelo — não reaproveitar a do anterior
      renderLocalOptionsEditor();
      document.getElementById('mr-optsInput')?.focus();
      return;
    }

    // ── Descarregar (libera a memória ocupada pelo modelo) ──────────────────
    if (e.target.closest('[data-unload-local]')) {
      try {
        await stopLocalModel();
        showToast(t('ml_local_unloaded_toast'), 'success');
        localCatalog = null;
        await renderModelTable();
        await loadProviders(true);
      } catch (err) { showToast('❌ ' + err.message, 'error'); }
      return;
    }

    const activateBtn = e.target.closest('[data-activate-cloud]');
    if (activateBtn) {
      const name = activateBtn.dataset.activateCloud;
      activateBtn.disabled = true;
      activateBtn.textContent = t('ml_installing_btn');
      await pullIntoRegistry(name); // já ressincroniza o catálogo local (loadProviders(true))
      renderModelTable(); // badge "Instalado" substitui o botão automaticamente
      return;
    }
    // Fallback: nada no catálogo cloud bateu com a busca, mas o usuário quer tentar o termo
    // digitado mesmo assim (ex: nome custom/privado que não está entre os ~18 conhecidos).
    const fallbackBtn = e.target.closest('[data-pull-term]');
    if (fallbackBtn) {
      const term = fallbackBtn.dataset.pullTerm;
      fallbackBtn.disabled = true;
      fallbackBtn.textContent = t('ml_trying_btn');
      await pullIntoRegistry(term);
      renderModelTable();
    }
  });
}

// ─── Seletor de modelo por categoria (Routing) ────────────────────────

function renderCategoryPicker() {
  const cs = configStore;
  const r = cs.get('modelRouter') || {};
  const currentModel = r[routingSelectedCategory] || '';
  const requiredCap = CATEGORY_CAPABILITY[routingSelectedCategory];
  const catalog = providersStore.get('catalog') || [];
  // Filtra por compatibilidade usando as capabilities já calculadas no discovery — nunca lista
  // um modelo incompatível (ex: nomic-embed na categoria Visão).
  let compatible = catalog.filter(m => !requiredCap || m.capabilities?.includes(requiredCap));

  // Juiz (ADR-016): a lista sai dos FATOS do servidor, como a de visão sai das capacidades — só que aqui nada é escondido por
  // incapacidade técnica, e sim ORDENADO e ETIQUETADO pela velocidade MEDIDA (a capacidade declarada não separa: quase todo
  // modelo declara raciocínio). Por padrão esconde só o que foi medido como lento e o que a soberania do operador não permite
  // (quem roda só local não recebe sugestão de nuvem); o modelo ATUAL aparece sempre.
  const ehJuiz = routingSelectedCategory === 'observerModel';
  const fatoDoJuiz = new Map(judgeCandidatos.map(c => [c.id, c]));
  if (ehJuiz) {
    const mostrar = (m) => {
      const c = fatoDoJuiz.get(m.id);
      if (m.id === currentModel) return true;
      if (c && !c.permitido) return false;
      return judgeMostrarTodos || !c || c.classe !== 'lento';
    };
    const filtrado = compatible.filter(mostrar);
    compatible = filtrado.length ? filtrado : compatible;
    const ordem = { rapido: 0, sem_medicao: 1, lento: 2 };
    compatible = compatible.toSorted((a, b) => (ordem[fatoDoJuiz.get(a.id)?.classe] ?? 1) - (ordem[fatoDoJuiz.get(b.id)?.classe] ?? 1));
  }
  // Modelo que o servidor diz que não roda (ex.: arquivos sumiram do disco) vai para o fim da lista e não pode ser escolhido.
  compatible = compatible.toSorted((a, b) => (a.status === 'unavailable') - (b.status === 'unavailable'));
  const wrapTodos = document.getElementById('rt-judgeShowAllWrap');
  if (wrapTodos) wrapTodos.style.display = ehJuiz ? '' : 'none';
  // O tempo medido e o botão Medir aparecem onde a velocidade pesa (juiz, classificador, RiskAnalyzer). A medição é a mesma
  // conferência curta de teste do juiz; fora do juiz mostra só os segundos, sem a classe rápido/lento, que é calibrada para ele.
  const metaSelecionada = getCategoryMeta().find(c => c.key === routingSelectedCategory);
  const etiquetasDeVelocidade = metaSelecionada?.medeVelocidade ? (m) => {
    if (m.status === 'unavailable') return '';
    const c = fatoDoJuiz.get(m.id);
    const sond = c && c.medido && c.medido.sondagem ? c.medido.sondagem : null;
    const seg = sond ? ` ≈ ${Math.round(sond.ms / 1000)} s` : '';
    let rotulo;
    if (ehJuiz) rotulo = c ? (c.classe === 'rapido' ? t('judge_tag_fast') : c.classe === 'lento' ? t('judge_tag_slow') : t('judge_tag_unmeasured')) + seg : '';
    else if (!sond) rotulo = t('judge_tag_unmeasured');
    else rotulo = t(sond.ok ? 'speed_tag_measured' : 'speed_tag_failed', { s: String(Math.round(sond.ms / 1000)) });
    return `${rotulo ? ` <span class="model-cap-tag">${rotulo}</span>` : ''} <button type="button" class="btn btn-ghost btn-sm" data-judge-measure="${esc(m.id)}">${t('judge_measure_btn')}</button>`;
  } : null;

  // Estado do juiz ATUAL, em palavras de leigo: medido > declarado > ainda sem dado (nunca um número inventado).
  const statusEl = document.getElementById('rt-judgeStatus');
  if (statusEl) {
    const atual = fatoDoJuiz.get(r.observerModel || '');
    const m = atual && atual.medido;
    const seg = m && m.sondagem ? String(Math.round(m.sondagem.ms / 1000)) : '';
    let texto = '';
    if (!(r.observerModel || '').trim() || !atual) texto = '';
    else if (m && m.disjuntorAberto) texto = t('judge_status_breaker');
    else if (atual.classe === 'rapido') texto = t('judge_status_fast', { s: seg });
    else if (atual.classe === 'lento') texto = t('judge_status_slow', { s: seg || '—' });
    else texto = t('judge_status_none');
    statusEl.textContent = texto;
    statusEl.style.display = texto ? '' : 'none';
  }

  const curEl = document.getElementById('rt-currentModel');
  if (curEl) curEl.textContent = currentModel || t('ml_routing_notconfigured');
  const curLabel = document.getElementById('rt-currentLabel');
  if (curLabel && metaSelecionada) curLabel.textContent = t('ml_routing_current_of', { label: metaSelecionada.label });

  // Modelo atribuído visível em cada botão — o slot se explica sem precisar clicar. Inclui os
  // componentes internos, que agora vivem no mesmo seletor.
  getCategoryMeta().forEach(c => {
    const sub = document.getElementById(`rt-catmodel-${c.key}`);
    if (sub) sub.textContent = r[c.key] || '—';
  });

  // Para quem é a escolha e o guia dele (para que serve, quando roda, que modelo escolher) — vale para os 10 itens.
  const tituloEl = document.getElementById('rt-targetTitle');
  if (tituloEl && metaSelecionada) tituloEl.textContent = t('ml_routing_target_title', { item: `${metaSelecionada.icon} ${metaSelecionada.label}` });
  const descEl = document.getElementById('rt-catDesc');
  if (descEl && metaSelecionada) {
    const g = guiaDaCategoria(metaSelecionada.key);
    descEl.innerHTML = [[t('ml_guide_label_what'), g.serve], [t('ml_guide_label_when'), g.roda], [t('ml_guide_label_pick'), g.escolha]]
      .map(([rotulo, texto]) => `<dt>${esc(rotulo)}</dt><dd>${esc(texto)}</dd>`).join('');
  }

  const pendingWrap = document.getElementById('rt-pendingWrap');
  const pendingEl = document.getElementById('rt-pendingModel');
  const showPending = !!routingPendingModel && routingPendingModel !== currentModel;
  if (pendingWrap) pendingWrap.style.display = showPending ? '' : 'none';
  if (pendingEl && showPending) pendingEl.textContent = routingPendingModel;

  // Um botão desabilitado sem explicação é indistinguível de um botão quebrado — foi esse o
  // relato ("os botões não respondem", 02/08/2026). Duas razões distintas levam ao mesmo estado
  // cinza, e nenhuma delas era dita: (a) nada selecionado; (b) o modelo clicado JÁ é o aplicado
  // nesta categoria, então clicar na linha parece não surtir efeito.
  const applyBtn = document.getElementById('rt-applyBtn');
  if (applyBtn) {
    applyBtn.disabled = !showPending;
    applyBtn.title = showPending
      ? ''
      : (routingPendingModel
        ? t('ml_routing_apply_why_same', { model: routingPendingModel })
        : t('ml_routing_apply_why_nosel'));
  }
  const applyHint = document.getElementById('rt-applyHint');
  if (applyHint) {
    applyHint.textContent = applyBtn && applyBtn.disabled ? applyBtn.title : '';
    applyHint.style.display = applyBtn && applyBtn.disabled ? '' : 'none';
  }
  // "Usar para tudo" continua disponível mesmo sem seleção pendente: aplicar a todos os slots o
  // modelo que já está neste é uma ação legítima (e comum) — só exige que exista algum modelo.
  const applyAllBtn = document.getElementById('rt-applyAllBtn');
  if (applyAllBtn) applyAllBtn.disabled = !(routingPendingModel || currentModel);

  renderNivelDeRaciocinio();

  const tbody = document.getElementById('rt-tbody');
  if (tbody) {
    tbody.innerHTML = buildModelRows(compatible, { selectable: true, selectedId: routingPendingModel || currentModel, currentId: currentModel, extraTags: etiquetasDeVelocidade });
  }
}

/**
 * ADR-062: o nível de raciocínio da função selecionada, para o modelo que ela usa AGORA (não o que está só marcado na lista). Os
 * níveis são os que o servidor declara; sem essa informação não há escolha. O juiz tem dois: um modelo só, dois trabalhos.
 */
function renderNivelDeRaciocinio() {
  const wrap = document.getElementById('rt-nivel');
  if (!wrap) return;
  const r = configStore.get('modelRouter') || {};
  const catalog = providersStore.get('catalog') || [];
  const provedor = (!INTERNAL_KEYS.includes(routingSelectedCategory) && r[`provider_${routingSelectedCategory}`]) || configStore.get('defaultProvider') || 'ollama';
  // Sem modelo próprio, a função usa o padrão do provedor; a visão não: sem escolha, ela fica desligada.
  const herdado = provedor === 'ollama' && routingSelectedCategory !== 'vision' ? configStore.get('ollamaModel') : '';
  const modelo = r[routingSelectedCategory] || herdado || '';
  if (!modelo || !catalog.length) { wrap.innerHTML = ''; return; }
  const info = provedor === 'ollama'
    ? catalog.find(m => m.provider === 'ollama' && m.id === modelo) || catalog.find(m => m.provider === 'ollama' && m.id === `${modelo}:latest`)
    : undefined;
  const nome = n => n === 'false' ? t('nivel_desligado') : n === 'true' ? t('nivel_ligado') : n;
  const linhas = routingSelectedCategory === 'observerModel'
    ? [['evidencia', t('nivel_juiz_evidencia')], ['conferencias', t('nivel_juiz_conferencias')]]
    : [[routingSelectedCategory, t('nivel_label')]];
  let temNiveis = false;
  wrap.innerHTML = linhas.map(([funcao, rotulo]) => {
    const s = situacaoDoNivel({ valor: r[`nivel_${funcao}`], modelo, info });
    if (s.niveis.length) temNiveis = true;
    const padrao = s.padrao ? t('nivel_padrao_com', { nivel: nome(s.padrao) }) : t('nivel_padrao');
    const aviso = s.aviso === 'outro_modelo' ? t('nivel_aviso_outro_modelo', { nivel: nome(s.nivel), modelo: s.para })
      : s.aviso ? t('nivel_aviso_nao_declarado', { nivel: nome(s.nivel), modelo }) : '';
    return `<label class="rt-nivel-linha"><span>${esc(rotulo)}</span>
      <select class="form-select" data-nivel="${esc(funcao)}" data-nivel-modelo="${esc(modelo)}"${s.niveis.length ? '' : ' disabled'}>
        <option value="">${esc(padrao)}</option>
        ${s.niveis.map(n => `<option value="${esc(n)}"${n === s.escolhido ? ' selected' : ''}>${esc(nome(n))}</option>`).join('')}
      </select></label>${aviso ? `<div class="form-hint rt-nivel-aviso">⚠️ ${esc(aviso)} <button type="button" class="btn btn-ghost btn-sm" data-nivel-apagar="${esc(funcao)}">${esc(t('nivel_apagar'))}</button></div>` : ''}`;
  }).join('') + `<div class="form-hint">${esc(temNiveis ? t('nivel_ajuda') : t('nivel_indisponivel', { modelo }))}</div>`;
}

function wireCategoryPicker(container) {
  // Escolher o nível grava na hora, como o Aplicar do modelo.
  const gravarNivel = async (controle, funcao, valor) => {
    configStore.set('modelRouter', { ...(configStore.get('modelRouter') || {}), [`nivel_${funcao}`]: valor });
    logAcaoUI('nivel-de-raciocinio', valor || 'padrão do modelo', funcao);
    controle.disabled = true;
    try { await doSave(); } finally { renderNivelDeRaciocinio(); }
  };
  document.getElementById('rt-nivel')?.addEventListener('change', e => {
    const sel = e.target.closest('select[data-nivel]');
    if (sel) gravarNivel(sel, sel.dataset.nivel, sel.value ? `${sel.value}@${sel.dataset.nivelModelo}` : '');
  });
  // O seletor já mostra o padrão quando a escolha não vale mais: sem este botão não haveria como apagá-la.
  document.getElementById('rt-nivel')?.addEventListener('click', e => {
    const btn = e.target.closest('button[data-nivel-apagar]');
    if (btn) gravarNivel(btn, btn.dataset.nivelApagar, '');
  });

  // Os dois grupos (tarefas e componentes internos) são um seletor só do ponto de vista da
  // seleção: escolher em um desmarca o outro, porque a tabela abaixo serve a um alvo por vez.
  const allCatBtns = container.querySelectorAll('#rt-catSelector .cat-btn, #rt-catSelectorJudge .cat-btn, #rt-catSelectorInternal .cat-btn');
  allCatBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      allCatBtns.forEach(b => b.classList.toggle('active', b === btn));
      routingSelectedCategory = btn.dataset.cat;
      routingPendingModel = null;
      routingPendingProvider = '';
      renderCategoryPicker();
      if (getCategoryMeta().find(c => c.key === routingSelectedCategory)?.medeVelocidade) carregarCandidatosAJuiz();
    });
  });
  document.getElementById('rt-judgeShowAll')?.addEventListener('change', e => {
    judgeMostrarTodos = !!e.target.checked;
    renderCategoryPicker();
  });

  // Delegação de evento — sobrevive a innerHTML sendo trocado a cada renderCategoryPicker().
  document.getElementById('rt-tbody')?.addEventListener('click', e => {
    if (e.target.closest('[data-judge-measure]')) return; // o botão Medir tem o próprio tratamento (abaixo)
    const tr = e.target.closest('tr[data-model-id]');
    if (!tr) { logAcaoUI('selecionar-modelo', 'ignorado — clique fora de uma linha'); return; }
    if (tr.dataset.unavailable) {
      // Escolher um modelo que o servidor diz que não roda só trocaria o erro de lugar: avisa o motivo e não seleciona.
      logAcaoUI('selecionar-modelo', 'recusado — modelo indisponível', tr.dataset.modelId);
      showToast(t('ml_unavailable_pick_toast', { model: tr.dataset.modelId, motivo: tr.dataset.unavailable }), 'warn');
      return;
    }
    routingPendingModel = tr.dataset.modelId;
    routingPendingProvider = tr.dataset.modelProvider || '';
    logAcaoUI('selecionar-modelo', 'selecionado', `${routingPendingModel} (${routingPendingProvider || 'provedor desconhecido'})`);
    renderCategoryPicker();
  });

  // Medir a velocidade de um modelo como juiz: UMA conferência de teste, a pedido (ADR-016).
  document.getElementById('rt-tbody')?.addEventListener('click', async e => {
    const btn = e.target.closest('[data-judge-measure]');
    if (!btn) return;
    const modelo = btn.dataset.judgeMeasure;
    btn.disabled = true;
    btn.textContent = t('judge_measuring');
    try {
      const res = await medirJuiz(modelo);
      const seg = String(Math.round(res.ms / 1000));
      if (routingSelectedCategory !== 'observerModel') showToast(t(res.ok ? 'speed_measure_done' : 'speed_measure_failed', { model: modelo, s: seg }), res.ok ? 'success' : 'warn');
      else showToast(res.classe === 'rapido' ? t('judge_measure_ok', { model: modelo, s: seg }) : t('judge_measure_slow', { model: modelo, s: seg }), res.classe === 'rapido' ? 'success' : 'warn');
    } catch (err) {
      showToast(t('judge_measure_error', { model: modelo, erro: String(err && err.message || err) }), 'warn');
    }
    await carregarCandidatosAJuiz();
  });

  // ── "Usar para tudo" ──────────────────────────────────────────────────────
  document.getElementById('rt-applyAllBtn')?.addEventListener('click', async e => {
    const model = routingPendingModel || (configStore.get('modelRouter') || {})[routingSelectedCategory];
    if (!model) {
      logAcaoUI('usar-para-tudo', 'NADA FEITO — nenhum modelo selecionado e a categoria atual está vazia');
      // Este botão não é desabilitado (aplicar a todos o modelo já vigente é ação legítima), então
      // sem aviso ele simplesmente não fazia nada visível. Console não serve para o operador.
      showToast(t('ml_routing_apply_why_nosel'), 'warn');
      return;
    }
    logAcaoUI('usar-para-tudo', 'iniciando', model);
    const cs = configStore;
    const mr = { ...(cs.get('modelRouter') || {}) };
    const catalog = providersStore.get('catalog') || [];
    const info = catalog.find(m => m.id === model);
    const provider = routingPendingProvider || info?.provider || '';
    const def = cs.get('defaultProvider') || 'ollama';

    // Slots que este modelo NÃO consegue atender ficam como estão. É melhor manter o modelo de
    // visão anterior do que apontar Visão para um modelo que não processa imagem — e o aviso
    // explica o que foi pulado, para a exceção não virar surpresa depois.
    if (info?.status === 'unavailable') {
      logAcaoUI('usar-para-tudo', 'NADA FEITO — modelo indisponível', model);
      showToast(t('ml_unavailable_pick_toast', { model, motivo: info.unavailableReason || t('ml_unavailable_status') }), 'warn');
      return;
    }
    const skipped = [];
    const trocados = [];
    for (const meta of getCategoryMeta()) {
      const required = CATEGORY_CAPABILITY[meta.key];
      if (required && info?.capabilities && !info.capabilities.includes(required)) {
        skipped.push(meta.label);
        continue;
      }
      if ((mr[meta.key] || '') !== model) trocados.push(`${meta.icon} ${meta.label}: ${mr[meta.key] || t('ml_routing_notconfigured')} → ${model}`);
      mr[meta.key] = model;
      if (!meta.internal && provider) {
        mr[`provider_${meta.key}`] = provider === def ? '' : provider;
      }
    }
    // Troca até 10 escolhas de uma vez — o juiz inclusive (decisão do operador, 08/10) — e não tem desfazer: confirma mostrando
    // o que muda. Antes trocava o juiz escolhido sem perguntar (QA de 08/12/2026).
    if (trocados.length && !confirm(t('ml_routing_apply_all_confirm', { model, lista: trocados.join('\n') }))) {
      logAcaoUI('usar-para-tudo', 'cancelado pelo operador', model);
      return;
    }
    cs.set('modelRouter', mr);
    acompanharPadraoDoOllama(model, provider);

    const btn = e.currentTarget;
    btn.disabled = true;
    try { await doSave(); } finally { btn.disabled = false; }
    routingPendingModel = null;
    routingPendingProvider = '';
    renderCategoryPicker();
    updateProviderHints(def);
    showToast(skipped.length
      ? t('ml_routing_applied_all_partial', { model, skipped: skipped.join(', ') })
      : t('ml_routing_applied_all', { model }), 'success');
    // O juiz acompanha "usar para tudo" (decisão do operador, 08/10). O aviso sai da MEDIÇÃO do modelo como juiz, não da
    // etiqueta "Raciocínio": quase todo modelo declara raciocínio, e o aviso chamava de "pensa muito" um modelo medido como
    // rápido (QA de 08/12/2026). Sem medição, diz que não há medição; medido rápido, não avisa nada.
    await carregarCandidatosAJuiz();
    const fato = judgeCandidatos.find(c => c.id === model);
    if (fato?.classe === 'lento') {
      const sond = fato.medido && fato.medido.sondagem;
      showToast(t('judge_applyall_warn', { model, s: sond ? String(Math.round(sond.ms / 1000)) : '—' }), 'warn');
    } else if (!fato || fato.classe !== 'rapido') {
      showToast(t('judge_applyall_unmeasured', { model }), 'warn');
    }
  });

  document.getElementById('rt-applyBtn')?.addEventListener('click', async e => {
    if (!routingPendingModel) {
      logAcaoUI('aplicar', `NADA FEITO — nenhum modelo selecionado (categoria alvo: ${routingSelectedCategory})`);
      return;
    }
    logAcaoUI('aplicar', `iniciando para categoria '${routingSelectedCategory}'`, routingPendingModel);
    const cs = configStore;
    const mr = { ...cs.get('modelRouter') };
    mr[routingSelectedCategory] = routingPendingModel;

    // Modelo e provider são UMA escolha, não duas. Cada linha do catálogo já sabe de qual
    // provider o modelo veio (ModelInfo.provider, vindo do discovery) — antes esse dado era
    // descartado no Aplicar e o provider da categoria continuava apontando para outro lugar,
    // então escolher um modelo de um endpoint local mandava o nome dele para o Ollama. Grava-se
    // o par junto, o que elimina a classe inteira de "modelo existe, mas no provider errado".
    // `provider_<cat>` só existe para as 6 categorias de tarefa; componentes internos não têm
    // provider próprio (usam o padrão), então gravar aqui criaria uma chave que ninguém lê.
    if (routingPendingProvider && !INTERNAL_KEYS.includes(routingSelectedCategory)) {
      const def = cs.get('defaultProvider') || 'ollama';
      // Igual ao provider padrão → limpa o override e deixa herdar (o "— herdar padrão —" do
      // select por perfil). Assim trocar o Provider padrão depois continua valendo para todas as
      // categorias que não escolheram um provider diferente de propósito.
      // String vazia, NUNCA undefined: o POST /api/config funde com {...antigo, ...novo} e
      // JSON.stringify descarta chaves undefined — o campo nem chegaria ao servidor e o override
      // anterior sobreviveria calado. Achado rodando a app de verdade (2026-08-01): a tela já
      // mostrava "Herdando", mas o .env continuava com o PROVIDER_<CAT> antigo. '' é falsy tanto
      // em persistConfigToEnv (`|| ''`) quanto no ModelProfileRegistry (`if (config[key])`),
      // então significa exatamente "sem override" nas duas pontas.
      mr[`provider_${routingSelectedCategory}`] =
        routingPendingProvider === def ? '' : routingPendingProvider;
      const sel = document.getElementById(`ml-prov-${routingSelectedCategory}`);
      if (sel) sel.value = mr[`provider_${routingSelectedCategory}`] || '';
    }
    cs.set('modelRouter', mr);
    if (routingSelectedCategory === 'chat') acompanharPadraoDoOllama(routingPendingModel, routingPendingProvider);
    updateProviderHints(cs.get('defaultProvider'));
    // Aplicar grava direto em disco (mesmo caminho do botão Salvar global) — clicar Aplicar e
    // precisar clicar num Salvar separado depois, em outro lugar da página, pra essa mudança
    // não se perder era o comportamento reportado como confuso (2026-07-25).
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await doSave();
    } finally {
      btn.disabled = false;
    }
    routingPendingModel = null;
    routingPendingProvider = '';
    renderCategoryPicker();
  });
}

/**
 * Garante que existe um provider apontando para o servidor local recém-carregado, e que ele é o
 * provider padrão. Reusa addCustomProvider/editCustomProvider (as mesmas rotas do cadastro manual)
 * em vez de um caminho paralelo — um único mecanismo de provider, dois pontos de entrada na UI.
 */
/**
 * Issue 071 — a escolha feita no assistente vale para TUDO (decisão do operador, 08/10/2026: "selecionei tudo via
 * assistente; ele deveria deixar tudo como o modelo que eu selecionei"). Antes cada caminho do assistente aplicava de um
 * jeito: o modelo local aplicava a todos os perfis e componentes internos; Ollama e OpenAI-compatível só ao perfil de
 * conversa; provedores nativos a nenhum — e os nomes antigos (ex.: glm-5.3:cloud) ficavam escondidos nos demais.
 *
 * Fonte única, usada pelos quatro caminhos: todos os perfis de texto e os quatro componentes internos recebem o modelo
 * escolhido (vazio = o modelo padrão do provedor), e os provedores por perfil são limpos. Visão: `mesmo_modelo` só no
 * caminho do modelo local (o projetor de imagem é opção do servidor que o operador configurou); nos demais, só se o
 * catálogo disser que o modelo lê imagem — senão fica "não configurada" (Nunca Adivinhar).
 */
export function aplicarModeloATudo(modelo, { visao = 'se_o_catalogo_disser' } = {}) {
  const cs = configStore;
  const valor = modelo || '';
  const mr = { ...(cs.get('modelRouter') || {}) };
  ['chat', 'code', 'light', 'analysis', 'execution'].forEach(cat => { mr[cat] = valor; mr[`provider_${cat}`] = ''; });
  const doCatalogo = (providersStore.get('catalog') || []).find(m => m.id === valor);
  // Issue 070: 'nao' = o operador declarou que o modelo não lê imagens — vale mais que o catálogo.
  const leImagem = visao === 'mesmo_modelo' || (visao !== 'nao' && !!(doCatalogo?.capabilities || []).includes('vision'));
  mr.vision = valor && leImagem ? valor : '';
  mr.provider_vision = '';
  ['classifierModel', 'plannerModel', 'riskModel', 'observerModel'].forEach(k => { mr[k] = valor; });
  cs.set('modelRouter', mr);
  acompanharPadraoDoOllama(valor, '');
  ['chat', 'code', 'vision', 'light', 'analysis', 'execution'].forEach(cat => {
    const sel = document.getElementById(`ml-prov-${cat}`);
    if (sel) sel.value = '';
  });
}

export async function ensureLocalProvider(url, file) {
  const cs = configStore;
  // Apontar TAMBÉM as categorias do Model Router para o modelo carregado. Sem isto o roteador
  // continuava pedindo o modelo que estava configurado antes (ex.: 'glm-5.2:cloud', do Ollama)
  // ao provider local — visto ao vivo em 02/08: `provider=Modelo local/glm-5.2:cloud`. Servidores
  // de modelo único ignoram o campo e funcionam por acidente; LM Studio/vLLM responderiam "modelo
  // não encontrado". Como o servidor local serve UM modelo, todas as categorias vão para ele de
  // qualquer forma — deixar nomes de outro provider ali seria só uma mentira na tela.
  // Componentes internos e o classificador também (observado ao vivo, 02/08) — agora pela fonte única (issue 071).
  if (file) aplicarModeloATudo(file, { visao: 'mesmo_modelo' });
  const existing = (cs.get('customProviders') || []).find(p => p.label === LOCAL_PROVIDER_LABEL);
  if (existing) {
    await editCustomProvider(LOCAL_PROVIDER_LABEL, { baseUrl: url });
    cs.set('customProviders', (cs.get('customProviders') || []).map(p =>
      p.label === LOCAL_PROVIDER_LABEL ? { ...p, baseUrl: url } : p));
  } else {
    await addCustomProvider({ label: LOCAL_PROVIDER_LABEL, baseUrl: url });
    cs.set('customProviders', [...(cs.get('customProviders') || []), { label: LOCAL_PROVIDER_LABEL, baseUrl: url, hasKey: false }]);
  }
  applyDefaultProviderChange(LOCAL_PROVIDER_LABEL);
  await doSave();
}

/** Tamanho de arquivo em disco — fato lido do filesystem, não estimativa. */
function formatBytes(bytes) {
  if (!bytes) return '';
  const gb = bytes / (1024 ** 3);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.round(bytes / (1024 ** 2))} MB`;
}

function formatContextWindow(tokens) {
  if (!tokens) return '—';
  if (tokens >= 1_000_000) return `${Math.round(tokens / 1_000_000)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1024)}K`;
  return String(tokens);
}

// ─── HTML helpers ─────────────────────────────────────────────

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Caixa de ajuda passo a passo no topo de cada aba — usuário leigo entende o que fazer ali
 * antes de ver a UI técnica embaixo. Um único ponto de estilo pras 5 abas (Overview/Registry/
 * Routing/Providers/Advanced), via classe dedicada em config.css (.ml-guide-box) — sem
 * max-width próprio, então ocupa a mesma largura da tabela/barra de busca abaixo dela. */
function effRouteRow(cat, icon, label) {
  return `
    <div class="cfg-efetiva-row">
      <span class="cfg-efetiva-row-icon">${icon}</span>
      <span class="cfg-efetiva-row-label">${label}</span>
      <span class="cfg-efetiva-row-arrow">→</span>
      <span class="cfg-efetiva-row-model" id="ml-eff-${cat}">—</span>
    </div>`;
}

function pipeRoute(cat, icon, label) {
  return `
    <div class="pipe-route">
      <span class="pipe-route-icon">${icon}</span>
      <span class="pipe-route-cat">${label}</span>
      <span class="pipe-route-model" id="ml-pr-${cat}">—</span>
      <span class="dot" id="ml-status-${cat}" title=""></span>
    </div>`;
}

function providerCard(cat, icon, label) {
  return `
    <div class="route-card">
      <div class="route-card-header">
        <span class="route-card-icon">${icon}</span>
        <div class="route-card-label">${label}</div>
      </div>
      <select class="form-select" id="ml-prov-${cat}" style="font-size:.78rem;">
        <option value="">— ${t('prov_inherit_default')} —</option>
        <option value="ollama">Ollama</option>
        <option value="openrouter">OpenRouter</option>
        <option value="gemini">Gemini</option>
        <option value="deepseek">DeepSeek</option>
        <option value="groq">Groq</option>
        <option value="anthropic">Anthropic (Claude)</option>
      </select>
      <div class="prov-hint" id="ml-prov-hint-${cat}"></div>
    </div>`;
}

/** Lista vertical em vez de cards de grid (2026-07-25): descrições mais longas ficam legíveis em
 * largura total, e escala melhor se mais componentes internos forem adicionados no futuro — basta
 * uma linha nova, sem depender de reflow de grid. */
// internalCompRow() foi removida com os campos de texto livre dos componentes internos
// (2026-08-02) — eles passaram a ser escolhidos pelo seletor de categorias, na tabela.

// ─── Reactive update functions ────────────────────────────────

/**
 * Preenche o painel "CONFIGURAÇÃO EFETIVA".
 *
 * Os argumentos são IGNORADOS de propósito — o painel lê o espelho do servidor
 * (`configStore.salvo`), não o rascunho da tela. Ele se chama "efetiva"; exibir uma escolha
 * ainda não salva ali é a contradição mais direta possível.
 *
 * Evidência real (02/08/2026): durante um teste ponta a ponta, o cabeçalho do topo dizia
 * "llamafile" (correto, era o que estava em vigor) e este painel, cinco centímetros abaixo,
 * dizia "PROVEDOR ATIVO: Ollama" — o rascunho. Dois painéis da mesma tela, discordando, e o
 * que prometia ser o efetivo era o errado. A assinatura foi mantida para não tocar nos três
 * pontos de chamada; o que muda é de onde o dado vem.
 */
function updateEffectiveConfig(_rIgnorado, _defaultProviderIgnorado) {
  const r = configStore.salvo('modelRouter') || {};
  const defaultProvider = configStore.salvo('defaultProvider');
  const s = v => v || '—';
  // Issue 068: o código não escolhe modelo nenhum — esta tela mostra o que VALE de fato, não só o campo
  // gravado. Mesma regra de ModelProfileRegistry.sanitizeProfile: conversa vazia → modelo padrão do provedor;
  // demais perfis de texto vazios → herdam o da conversa; visão vazia → não configurada.
  const padrao = defaultProvider === 'ollama' ? configStore.salvo('ollamaModel') : '';
  const daConversa = r.chat || padrao;
  ['chat','code','vision','light','analysis','execution'].forEach(cat => {
    const e = document.getElementById(`ml-eff-${cat}`);
    if (!e) return;
    if (r[cat]) { e.textContent = r[cat]; return; }
    if (cat === 'vision') { e.textContent = t('ml_eff_vision_off'); return; }
    if (cat === 'chat') { e.textContent = padrao ? t('ml_eff_default_model', { model: padrao }) : t('ml_eff_provider_default'); return; }
    e.textContent = r.chat ? t('ml_eff_inherits_chat', { model: daConversa })
      : padrao ? t('ml_eff_default_model', { model: padrao }) : t('ml_eff_provider_default');
  });
  const provEl = document.getElementById('ml-eff-provider');
  if (provEl) provEl.textContent = PROV_LABELS[defaultProvider] || defaultProvider || '—';
  const clsEl = document.getElementById('ml-eff-classifier');
  if (clsEl) clsEl.textContent = s(r.classifierModel);
}

function updateModelStatus(models, r) {
  const available = new Set(models || []);
  const isCloud = m => m && (m.endsWith(':cloud') || m.includes('-cloud'));
  ['chat','code','vision','light','analysis','execution'].forEach(cat => {
    const statusEl = document.getElementById(`ml-status-${cat}`);
    if (!statusEl) return;
    const model = r ? r[cat] : '';
    if (!model) {
      statusEl.className = 'dot';
      statusEl.title = '';
    } else if (isCloud(model)) {
      statusEl.className = 'dot dot-cloud';
      statusEl.title = t('ml_status_cloud');
    } else if (available.has(model)) {
      statusEl.className = 'dot online';
      statusEl.title = t('ml_status_local_ok');
    } else {
      statusEl.className = 'dot dot-missing';
      statusEl.title = t('ml_status_missing');
    }
  });
}

function updateProviderHints(defaultProvider) {
  const provName = PROV_LABELS[defaultProvider] || defaultProvider || '—';
  ['chat','code','vision','light','analysis','execution'].forEach(cat => {
    const hint = document.getElementById(`ml-prov-hint-${cat}`);
    const sel  = document.getElementById(`ml-prov-${cat}`);
    if (!hint || !sel) return;
    const val = sel.value;
    if (!val) {
      hint.textContent = `↑ ${t('prov_inheriting')}: ${provName}`;
      hint.className = 'prov-hint prov-hint-inherit';
    } else {
      hint.textContent = `↑ ${t('prov_overriding')}: ${PROV_LABELS[val] || val}`;
      hint.className = 'prov-hint prov-hint-override';
    }
  });
}

function updateRoutingDiag(decision) {
  const el = document.getElementById('ml-diagContent');
  if (!el || !decision) return;
  const escd = s => String(s || '—').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  el.innerHTML = `
    <div class="routing-diag-grid">
      <div class="routing-diag-row"><span class="rd-label">${t('rd_message')}</span><span class="rd-value">${escd(decision.message)}</span></div>
      <div class="routing-diag-row"><span class="rd-label">${t('rd_classifier')}</span><span class="rd-value">${escd(decision.classifier)}</span></div>
      <div class="routing-diag-row"><span class="rd-label">${t('rd_category')}</span><span class="rd-value rd-cat">${escd(decision.category)}</span></div>
      <div class="routing-diag-row"><span class="rd-label">${t('rd_model')}</span><span class="rd-value rd-model">${escd(decision.model)}</span></div>
      <div class="routing-diag-row"><span class="rd-label">${t('rd_provider')}</span><span class="rd-value">${escd(decision.provider)}</span></div>
      ${decision.elapsed != null ? `<div class="routing-diag-row"><span class="rd-label">${t('rd_elapsed')}</span><span class="rd-value">${escd(decision.elapsed)} ms</span></div>` : ''}
    </div>`;
  const details = document.getElementById('ml-diagDetails');
  if (details) details.open = true;
}

// O <select> de provider padrão (linha ~348) só listava os 6 providers nativos, hardcoded no
// template — um customProvider (LM Studio/vLLM/llamafile local) nunca aparecia como opção,
// mesmo já sendo um provider "de verdade" no ProviderFactory (ver addCustomProvider()). Sem
// isso, não havia como escolher via UI usar o modelo local como PRIMÁRIO — só como fallback
// automático (que já funciona por conta da ordem de getFallbackOrder(), sem UI nenhuma).
// Idempotente: remove as <option> customizadas antigas antes de reinserir, então pode ser
// chamada de novo sempre que customProviders mudar sem duplicar nem acumular opções obsoletas.
// Generalizada (2026-07-31) para popular QUALQUER <select> de provider — antes só cobria
// "Provider padrão" (ml-defaultProvider); "Provider por perfil" (ml-prov-${cat}, um por
// categoria: chat/code/vision/light/analysis/execution) tinha a MESMA lista hardcoded e o
// MESMO buraco, achado ao investigar como o usuário selecionaria um modelo llamafile por
// categoria depois de cadastrar o provider.
function populateDefaultProviderOptions(customProviders, preserveValue, selectEl) {
    const select = selectEl || document.getElementById('ml-defaultProvider');
    if (!select) return;
    const currentValue = preserveValue ?? select.value;
    select.querySelectorAll('option[data-custom-provider]').forEach(opt => opt.remove());
    for (const p of (customProviders || [])) {
        if (!p?.label) continue;
        const opt = document.createElement('option');
        opt.value = p.label;
        opt.dataset.customProvider = 'true';
        opt.textContent = `🔗 ${p.label} (OpenAI-Compatible)`;
        select.appendChild(opt);
    }
    if (currentValue && select.querySelector(`option[value="${CSS.escape(currentValue)}"]`)) {
        select.value = currentValue;
    }
}

/**
 * Único ponto que muda o provider padrão (principal) — usado pelo <select> "Provider padrão"
 * E pelos botões "Usar como Principal/Fallback" nos cards de provider custom (mesmo mecanismo,
 * dois pontos de entrada na UI, sem duplicar lógica). cs.set('defaultProvider', ...) já dispara
 * o rastreio de "alterações não salvas" (configStore.on('*', ...) em app.js) — o usuário ainda
 * precisa clicar em Salvar pra persistir, igual a qualquer outro campo desta página.
 */
/**
 * Reaponta os modelos por categoria quando o provider padrão muda, para modelos que o NOVO
 * provider realmente serve.
 *
 * Sem isto, trocar de provider deixava a configuração quebrada de um jeito especialmente cruel:
 * as categorias continuavam com os modelos do provider anterior (ex.: voltar do modelo local para
 * o Ollama mantinha `MODEL_CHAT=Qwen2.5-...gguf`), e como o registro de perfis já estava carregado
 * em memória, tudo parecia funcionar — até o próximo restart, quando o Ollama respondia
 * `404 model not found`. Reproduzido ao vivo em 02/08/2026: a falha só apareceu depois de reiniciar.
 *
 * Não adivinha nada: só troca modelos cujo provider de origem é CONHECIDO pelo catálogo e difere
 * do novo provider, e o destino é um modelo que o próprio usuário já configurou (o modelo
 * principal do Ollama, ou o modelo do provider custom). Sem destino conhecido, não mexe.
 */
function realignRouterToProvider(prov) {
    const cs = configStore;
    const catalog = providersStore.get('catalog') || [];
    if (!catalog.length) return null;
    const owners = buildModelOwners(catalog);

    let target = '';
    if (prov === 'ollama') {
        target = cs.get('ollamaModel') || '';
    } else {
        const custom = (cs.get('customProviders') || []).find(p => p.label === prov);
        target = custom?.model || catalog.find(m => m.provider === prov)?.id || '';
    }
    if (!target) return null;

    const mr = { ...(cs.get('modelRouter') || {}) };
    const keys = ['chat', 'code', 'vision', 'light', 'analysis', 'execution', 'classifierModel', 'plannerModel', 'riskModel', 'observerModel'];
    // Um modelo ausente do catálogo (ex.: modelo de nuvem ainda não instalado) fica como está —
    // não dá para afirmar a que provider pertence, e o certo diante de dado desconhecido é não mexer.
    // Mesma regra da checagem de coerência: um modelo que o provedor de destino JÁ serve não é
    // stale — realinhá-lo trocaria uma configuração correta por outra sem motivo.
    const stale = keys.filter(k => mr[k] && isModelOutsideProvider(owners, mr[k], prov));
    if (!stale.length) return null;

    stale.forEach(k => { mr[k] = target; });
    cs.set('modelRouter', mr);
    ['chat', 'code', 'vision', 'light', 'analysis', 'execution'].forEach(cat => {
        const sel = document.getElementById(`ml-prov-${cat}`);
        if (sel && mr[`provider_${cat}`]) { mr[`provider_${cat}`] = ''; sel.value = ''; }
    });
    return { count: stale.length, target };
}

// Exportada pro Wizard (ConfigWizard.js): é o único ponto que já existe pra trocar o provedor
// padrão SEM deixar `modelRouter` com nomes de modelo do provedor anterior — `realignRouterToProvider()`
// detecta e corrige contra o catálogo real. Achado durante a investigação de C4 (2026-08-23): o C2/C3
// trocavam `defaultProvider` direto via `configStore.set()`, sem passar por aqui — exatamente o
// mecanismo que já existia pra evitar a classe de bug do `modelRouter` obsoleto encontrada ao vivo
// no C2 (nome de arquivo .gguf tratado como tag Ollama). Corrigido nos dois, não só registrado como dívida.
//
// O CASO que `realignRouterToProvider()` corretamente recusa corrigir (catálogo sem evidência,
// Nunca Adivinhar — ver comentário logo abaixo, e o mesmo em app.js) é a causa raiz de "Ollama API
// error: 404" recorrente em produção — não um problema novo e separado. Ver
// `ModelProfileRegistry.sanitizeProfile()` (S264): o lado do consumo agora invalida o par
// impossível antes de ele alcançar `chatWithFallback`, sem tentar adivinhar o provider certo aqui.
export function applyDefaultProviderChange(prov) {
    const cs = configStore;
    cs.set('defaultProvider', prov);
    const realigned = realignRouterToProvider(prov);
    if (realigned) {
        // Avisar sempre: o usuário precisa saber que os modelos mudaram junto com o provider —
        // uma troca silenciosa de modelo é tão confusa quanto a configuração quebrada de antes.
        showToast(t('ml_provider_models_realigned', { n: realigned.count, model: realigned.target }), 'success');
    }
    const select = document.getElementById('ml-defaultProvider');
    if (select) select.value = prov;
    updateProviderHints(prov);
    updateEffectiveConfig(cs.get('modelRouter') || {}, prov);
    updateOverview();
    renderProviderGrid(); // atualiza os badges/botões "Principal"/"Usar como..." nos cards
}

/**
 * Abre o formulário "Adicionar provider" em modo edição, pré-preenchido com os dados do
 * provider custom clicado. Label fica travada (não é editável — é a chave de identidade do
 * provider; renomear equivale a remover+adicionar, já coberto pelos botões existentes). apiKey
 * fica em branco de propósito mesmo se já configurada (nunca ecoa segredo salvo de volta pro
 * campo) — o placeholder avisa que deixar em branco preserva a chave atual.
 */
function startEditingCustomProvider(label) {
    const p = (configStore.get('customProviders') || []).find(cp => cp.label === label);
    if (!p) return;
    editingProviderLabel = label;

    const details = document.getElementById('ml-addProvDetails');
    if (details) details.open = true;

    const labelInput = document.getElementById('ml-newProvLabel');
    if (labelInput) { labelInput.value = p.label; labelInput.disabled = true; }
    const urlInput = document.getElementById('ml-newProvUrl');
    if (urlInput) urlInput.value = p.baseUrl || '';
    const keyInput = document.getElementById('ml-newProvKey');
    if (keyInput) { keyInput.value = ''; keyInput.placeholder = p.hasKey ? t('ml_provider_key_unchanged_placeholder') : t('ml_optional_placeholder'); }
    const modelInput = document.getElementById('ml-newProvModel');
    if (modelInput) modelInput.value = p.model || '';
    const thinkingInput = document.getElementById('ml-newProvThinking');
    if (thinkingInput) thinkingInput.value = p.thinking || '';

    const summary = document.getElementById('ml-addProvSummary');
    if (summary) summary.textContent = t('ml_edit_provider_title', { label: p.label });
    const presets = document.getElementById('ml-addProvPresets');
    if (presets) presets.style.display = 'none'; // presets são só pra criar novo, não fazem sentido editando
    const addBtn = document.getElementById('ml-addProvBtn');
    if (addBtn) addBtn.textContent = t('save_btn');
    const cancelBtn = document.getElementById('ml-cancelEditProvBtn');
    if (cancelBtn) cancelBtn.style.display = '';

    details?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/** Volta o formulário "Adicionar provider" ao modo normal (criar novo) — chamado após salvar
 *  uma edição com sucesso, ou pelo botão Cancelar. */
function stopEditingCustomProvider() {
    editingProviderLabel = null;
    const labelInput = document.getElementById('ml-newProvLabel');
    if (labelInput) { labelInput.value = ''; labelInput.disabled = false; }
    const urlInput = document.getElementById('ml-newProvUrl');
    if (urlInput) urlInput.value = '';
    const keyInput = document.getElementById('ml-newProvKey');
    if (keyInput) { keyInput.value = ''; keyInput.placeholder = t('ml_optional_placeholder'); }
    const modelInput = document.getElementById('ml-newProvModel');
    if (modelInput) modelInput.value = '';
    const thinkingInput = document.getElementById('ml-newProvThinking');
    if (thinkingInput) thinkingInput.value = '';

    const summary = document.getElementById('ml-addProvSummary');
    if (summary) summary.textContent = t('ml_add_provider_title');
    const presets = document.getElementById('ml-addProvPresets');
    if (presets) presets.style.display = '';
    const addBtn = document.getElementById('ml-addProvBtn');
    if (addBtn) addBtn.textContent = t('ml_add_btn');
    const cancelBtn = document.getElementById('ml-cancelEditProvBtn');
    if (cancelBtn) cancelBtn.style.display = 'none';
}

/**
 * O "modelo padrão do Ollama" (OLLAMA_MODEL: o que o provedor usa quando uma chamada não pede modelo) não é uma escolha à parte:
 * é o modelo da conversa quando ele vem do Ollama. Uma fonte só — acompanha o Chat em TODOS os caminhos que o definem (seletor,
 * "Usar para tudo", assistente). Antes era um campo escondido que nenhum deles atualizava e ficava com um modelo velho.
 */
function acompanharPadraoDoOllama(modelo, provedor) {
  const def = configStore.get('defaultProvider') || 'ollama';
  if (modelo && (provedor || def) === 'ollama') configStore.set('ollamaModel', modelo);
}

function updatePipeline(r) {
  const short = m => m ? (m.length > 16 ? m.slice(0, 14) + '…' : m) : '—';
  const el    = id => document.getElementById(id);
  const s = r || {};
  el('ml-pipeClassifier') && (el('ml-pipeClassifier').textContent = short(s.classifierModel));
  el('ml-pr-chat')        && (el('ml-pr-chat').textContent        = short(s.chat));
  el('ml-pr-code')        && (el('ml-pr-code').textContent        = short(s.code));
  el('ml-pr-vision')      && (el('ml-pr-vision').textContent      = short(s.vision));
  el('ml-pr-light')       && (el('ml-pr-light').textContent       = short(s.light));
  el('ml-pr-analysis')    && (el('ml-pr-analysis').textContent    = short(s.analysis));
  el('ml-pr-execution')   && (el('ml-pr-execution').textContent   = short(s.execution));
}

/**
 * Busca por significado (EMBED_MODEL), para quem não sabe o que é "embedding": a situação fica sempre à vista (ligada,
 * preparando, desligada — com quantas lembranças estão prontas), e a escolha só vale depois de um teste DE VERDADE no
 * servidor (modelo baixado com esse nome exato? o Ollama o declara de busca? gerou um vetor?). Cada falha vira uma frase
 * com o que fazer — inclusive baixar o modelo ali mesmo. Ativar grava na hora (sem o Salvar geral) e prepara a memória.
 */
function montarBuscaPorSignificado() {
  const el = id => document.getElementById(id);
  if (!el('ml-embedModel')) return;
  const campo = el('ml-embedModel');
  const resultado = el('ml-embedResultado');
  const botoes = ['ml-embedTestar', 'ml-embedAtivar', 'ml-embedDesligar', 'ml-embedReindex'].map(el);
  const ocupado = (sim) => botoes.forEach(b => { if (b) b.disabled = sim; });
  campo.value = configStore.salvo('embedModel') || '';
  let proximaConsulta = null;

  const atualizarSituacao = async () => {
    clearTimeout(proximaConsulta);
    if (!document.body.contains(campo)) return;   // a aba foi trocada: para de consultar
    let s;
    try { s = await situacaoDaBuscaPorSignificado(); } catch { return; }
    const numeros = { modelo: s.modelo, prontas: s.prontas ?? 0, total: s.total ?? 0 };
    let texto;
    if (!s.modelo) { texto = t('ml_embed_state_off'); el('ml-embedResumo').textContent = t('ml_embed_summary_off'); }
    else if (s.reindexando) { texto = t('ml_embed_state_preparing', numeros); el('ml-embedResumo').textContent = t('ml_embed_summary_preparing'); }
    else { texto = t('ml_embed_state_on', numeros); el('ml-embedResumo').textContent = t('ml_embed_summary_on'); }
    el('ml-embedSituacao').textContent = texto + (s.ultimaFalha ? ' ' + t('ml_embed_state_failed', { erro: s.ultimaFalha }) : '');
    el('ml-embedDesligar').style.display = s.modelo ? '' : 'none';
    el('ml-embedModels').innerHTML = (s.modelosDeBusca || []).map(id => `<option value="${esc(id)}">`).join('');
    if (s.reindexando) proximaConsulta = setTimeout(atualizarSituacao, 3000);
  };

  /** Explica o resultado do teste em linguagem simples, com a ação que resolve (baixar, escolher um que já existe). */
  const explicar = (v, modelosDeBusca = []) => {
    if (v.ok) { resultado.textContent = t('ml_embed_ok', { modelo: v.modelo }); return; }
    const detalhe = v.detalhe ? `<div class="form-hint" style="margin-top:4px;">${esc(v.detalhe)}</div>` : '';
    const jaTem = modelosDeBusca.length
      ? `<div style="margin-top:8px;">${t('ml_embed_you_have')} ${modelosDeBusca.map(id =>
          `<button type="button" class="btn btn-ghost btn-sm" data-usar-modelo="${esc(id)}">${esc(id)}</button>`).join(' ')}</div>`
      : '';
    const frases = {
      sem_modelo: esc(t('ml_embed_err_empty')),
      sem_ollama: esc(t('ml_embed_err_no_ollama', { url: configStore.salvo('ollamaUrl') || 'http://localhost:11434' })) + detalhe,
      nao_baixado: esc(t('ml_embed_err_not_downloaded', { modelo: v.modelo }))
        + ` <button type="button" class="btn btn-primary btn-sm" data-baixar-modelo="${esc(v.modelo)}">${t('ml_embed_download_btn')}</button>`,
      nao_serve: esc(t('ml_embed_err_not_embedding', { modelo: v.modelo })) + detalhe,
      erro: esc(t('ml_embed_err_other', { detalhe: v.detalhe || '' })),
    };
    resultado.innerHTML = (frases[v.motivo] || frases.erro) + jaTem;
  };

  const testar = async () => {
    const modelo = campo.value.trim();
    if (!modelo) { resultado.textContent = t('ml_embed_err_empty'); return; }
    ocupado(true);
    resultado.textContent = t('ml_embed_testing');
    try {
      const r = await testarModeloDeBusca(modelo);
      if (r.verificacao) explicar(r.verificacao, r.modelosDeBusca); else resultado.textContent = '❌ ' + (r.error || 'error');
      logAcaoUI('embedding:testar', r.verificacao?.ok ? 'ok' : (r.verificacao?.motivo || 'erro'));
    } catch (err) { resultado.textContent = '❌ ' + err.message; } finally { ocupado(false); }
  };

  el('ml-embedTestar').addEventListener('click', testar);

  el('ml-embedAtivar').addEventListener('click', async () => {
    const modelo = campo.value.trim();
    if (!modelo) { resultado.textContent = t('ml_embed_err_empty'); return; }
    ocupado(true);
    resultado.textContent = t('ml_embed_testing');
    try {
      const r = await ativarBuscaPorSignificado(modelo);
      if (r.success) {
        configStore.patch({ embedModel: modelo });   // o servidor já gravou: rascunho e espelho batem
        resultado.textContent = t('ml_embed_activated', { modelo, pendentes: r.pendentes ?? 0 }) + (r.envError ? ' ⚠️ ' + r.envError : '');
      } else if (r.verificacao) {
        explicar(r.verificacao, r.modelosDeBusca);
      } else {
        resultado.textContent = '❌ ' + (r.error || 'error');
      }
      logAcaoUI('embedding:ativar', r.success ? 'ok' : (r.verificacao?.motivo || 'erro'));
    } catch (err) { resultado.textContent = '❌ ' + err.message; } finally { ocupado(false); atualizarSituacao(); }
  });

  el('ml-embedDesligar').addEventListener('click', async () => {
    ocupado(true);
    try {
      const r = await desativarBuscaPorSignificado();
      if (r.success) {
        configStore.patch({ embedModel: '' });
        campo.value = '';
        resultado.textContent = t('ml_embed_off_done') + (r.envError ? ' ⚠️ ' + r.envError : '');
      } else resultado.textContent = '❌ ' + (r.error || 'error');
      logAcaoUI('embedding:desligar', r.success ? 'ok' : 'erro');
    } catch (err) { resultado.textContent = '❌ ' + err.message; } finally { ocupado(false); atualizarSituacao(); }
  });

  el('ml-embedReindex').addEventListener('click', async () => {
    ocupado(true);
    try {
      const r = await reindexEmbeddings();
      if (r.success) resultado.textContent = t('ml_embed_reindex_started', { pendentes: r.pendentes ?? 0 });
      else if (r.verificacao) explicar(r.verificacao);
      else resultado.textContent = '❌ ' + (r.error || 'error');
    } catch (err) { resultado.textContent = '❌ ' + err.message; } finally { ocupado(false); atualizarSituacao(); }
  });

  // Ações dentro da explicação: baixar o modelo que faltou (e testar sozinho ao terminar) ou usar um que já está baixado.
  resultado.addEventListener('click', async (e) => {
    const usar = e.target.closest('[data-usar-modelo]');
    if (usar) { campo.value = usar.dataset.usarModelo; testar(); return; }
    const baixar = e.target.closest('[data-baixar-modelo]');
    if (!baixar) return;
    const modelo = baixar.dataset.baixarModelo;
    ocupado(true);
    resultado.textContent = t('ml_embed_downloading', { modelo });
    try {
      const r = await pullOllamaModel(modelo);
      logAcaoUI('embedding:baixar', r.success ? 'ok' : 'erro');
      if (!r.success) { resultado.textContent = '❌ ' + (r.error || 'error'); return; }
      campo.value = modelo;
      ocupado(false);
      await testar();
    } catch (err) { resultado.textContent = '❌ ' + err.message; } finally { ocupado(false); }
  });

  atualizarSituacao();
}

/** POST /api/ollama/pull cru — único ponto de chamada desse endpoint nesta view. */
async function pullOllamaModel(name) {
  const f = window.newclawFetch || fetch;
  const res = await f('/api/ollama/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: name }) });
  return res.json();
}

/**
 * Caminho único de download de modelo nesta view (Registry "Instalar", chips e Pull custom do
 * Routing): registra o modelo no Ollama e ressincroniza o catálogo. Nunca troca o "Modelo Ollama
 * Principal" nem nenhuma categoria — instalar amplia o catálogo; usar é decisão explícita do
 * usuário no Roteamento (o toast aponta esse próximo passo).
 */
async function pullIntoRegistry(name) {
  if (!name?.trim()) return;
  name = name.trim();
  showToast(t('ml_pulling_toast', { model: name }), 'success');
  try {
    const data = await pullOllamaModel(name);
    if (data.success) {
      showToast(t('ml_pull_registered_toast', { model: name }), 'success');
      await loadProviders(true);
    } else {
      showToast('❌ ' + (data.error || 'error'), 'error');
    }
  } catch (e) {
    showToast('❌ ' + e.message, 'error');
  }
}
