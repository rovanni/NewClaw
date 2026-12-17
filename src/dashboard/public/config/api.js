/**
 * API service layer — all network calls in one place.
 * Uses window.newclawFetch (auth-aware wrapper from shared.js) when available.
 */
const f = (...a) => (window.newclawFetch || fetch)(...a);

async function json(promise) {
  const res = await promise;
  const data = await res.json();
  if (!data.success) throw new Error(data.error || 'API error');
  return data;
}

// ── Config ──────────────────────────────────────────────────────────────────

export async function getConfig() {
  const d = await json(f('/api/config'));
  return d.config;
}

export async function saveConfig(config) {
  return json(f('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  }));
}

// ── Runtime ──────────────────────────────────────────────────────────────────

export async function getStatus() {
  const d = await json(f('/api/status'));
  return d.status;
}

export async function restartAgent() {
  return f('/api/restart', { method: 'POST' });
}

// ── Providers ────────────────────────────────────────────────────────────────

// Devolve a resposta inteira, não só `d.providers`: o servidor manda junto `health` (estado de
// CADA provider descoberto, nativo e custom) e `currentProvider`/`currentModel`, e todos eram
// descartados aqui. Efeito real: providersStore.health ficava permanentemente [], então os cards
// de provider OpenAI-Compatible mostravam "—" para sempre e a Visão Geral não tinha como saber o
// estado de nada que não fosse o Ollama.
export async function getProviders(forceRefresh = false) {
  // `refresh=1` obriga o servidor a redescobrir em vez de responder do cache de 30s. Sem isso,
  // quem acabou de carregar um modelo local recebia a saúde de ANTES do modelo ficar pronto, e a
  // tela continuava dizendo "não está carregado" sobre um servidor que já estava no ar.
  return json(f('/api/providers' + (forceRefresh ? '?refresh=1' : '')));
}

export async function pullModel(name) {
  return json(f('/api/ollama/pull', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: name }),
  }));
}

/**
 * Teto de espera para verificações AUXILIARES da interface — as que existem só para decidir se
 * vale a pena oferecer algo a mais, nunca para concluir a ação principal.
 *
 * Motivo (diagnóstico 02/08/2026): `doSave()` chama `modelExists()` uma vez por modelo
 * configurado, em série. Sem teto, um provedor fora do ar (llamafile, `fetch failed` a cada
 * minuto no log) pendurava a chamada, `doSave()` nunca resolvia, e o `finally` de quem chamou
 * nunca devolvia o botão — que ficava `disabled` para sempre, em silêncio. Do lado de fora:
 * "os botões não respondem".
 */
const TIMEOUT_VERIFICACAO_MS = 4000;

/**
 * O modelo existe no servidor?
 *
 * Três respostas, não duas: `true`, `false` e `null` = NÃO FOI POSSÍVEL VERIFICAR. Antes o
 * `catch` devolvia `false`, isto é, afirmava "não existe" a partir de uma falha em checar —
 * e quem chamava então oferecia baixar um modelo que talvez já estivesse lá. Falha de
 * verificação não é evidência de ausência (diretriz "Nunca Adivinhar").
 */
export async function modelExists(name) {
  try {
    const d = await json(f(`/api/ollama/exists/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(TIMEOUT_VERIFICACAO_MS) }));
    return d.exists;
  } catch {
    return null;
  }
}

export async function addModel(name) {
  return f('/api/models/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: name }),
  });
}

// ── Model Registry ──────────────────────────────────────────────────────────

export async function getModelCatalog(refresh = false) {
  const d = await json(f(`/api/models/catalog${refresh ? '?refresh=true' : ''}`));
  return d;
}

// Busca por significado. testar/ativar/reindex devolvem `verificacao` (o teste real do modelo) mesmo quando ele não passa —
// por isso NÃO passam por json(), que lançaria e perderia o motivo que a tela precisa explicar.
const postEmbedding = async (acao, corpo) => (await f(`/api/config/embeddings/${acao}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo || {}),
})).json();
export const testarModeloDeBusca = (modelo) => postEmbedding('testar', { modelo });
export const ativarBuscaPorSignificado = (modelo) => postEmbedding('ativar', { modelo });
export const desativarBuscaPorSignificado = () => postEmbedding('desativar');
export async function situacaoDaBuscaPorSignificado() {
  return json(f('/api/config/embeddings/status'));
}

// Prepara a memória de novo: apaga vetores de outro modelo e gera os que faltam, em segundo plano.
export async function reindexEmbeddings() {
  return postEmbedding('reindex');
}

export async function getCloudCatalog() {
  try {
    const d = await json(f('/api/models/cloud-catalog'));
    return d.models || [];
  } catch { return []; }
}

/** Candidatos a juiz: por modelo, o que o provedor declara, se a soberania permite e o que o motor mediu (best-effort). */
export async function getJudgeCandidates() {
  try {
    const d = await json(f('/api/models/judge'));
    return d.modelos || [];
  } catch { return []; }
}

/** Mede UM modelo como juiz (uma conferência de teste). Lança em erro — a tela mostra o motivo. */
export async function medirJuiz(model) {
  const d = await json(f('/api/models/judge/medir', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }) }));
  return d.resultado;
}

/** O que cada juiz relatou de si mesmo (faltou/dificuldade) — tela Validadores. */
export async function getValidatorReports() {
  return json(f('/api/validators/reports'));
}

export async function addCustomProvider({ label, baseUrl, apiKey, model, thinking }) {
  return json(f('/api/providers/custom', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label, baseUrl, apiKey, model, thinking }),
  }));
}

export async function removeCustomProvider(label) {
  return json(f(`/api/providers/custom/${encodeURIComponent(label)}`, { method: 'DELETE' }));
}

// apiKey ausente (undefined, não string vazia) preserva a chave já salva no servidor — deixar o
// campo de senha em branco no formulário de edição significa "não mudar", não "apagar".
export async function editCustomProvider(label, { baseUrl, apiKey, model, thinking }) {
  return json(f(`/api/providers/custom/${encodeURIComponent(label)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl, apiKey, model, thinking }),
  }));
}

// Modelos que o usuário já tem em disco (.gguf). `dir` opcional sobrescreve a pasta salva —
// permite pré-visualizar um caminho digitado antes de salvar a configuração.
export async function getLocalModels(dir) {
  const q = dir ? `?dir=${encodeURIComponent(dir)}` : '';
  return json(f(`/api/models/local${q}`));
}

// Carrega um modelo local no servidor embutido. Demora o tempo de ler o modelo do disco (pode
// passar de um minuto em arquivos grandes) — a rota só responde quando ele está pronto de fato.
export async function serveLocalModel(file) {
  return json(f('/api/models/local/serve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file }),
  }));
}

// Comando final que será executado com aquelas opções. Vem do servidor, e não montado aqui, para
// que a tela nunca mostre algo diferente do que roda de verdade.
export async function previewLocalCommand(file, options) {
  return json(f('/api/models/local/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file, options }),
  }));
}

export async function stopLocalModel() {
  return json(f('/api/models/local/stop', { method: 'POST' }));
}

// WebDirectoryPicker — navega a partir do hint (o que já está no campo) ou de um `dir` específico
// dentro da mesma sessão de navegação. Nunca uma lista de raízes do computador inteiro.
export async function browseLocalDirectory({ hint, dir } = {}) {
  const params = new URLSearchParams();
  if (hint) params.set('hint', hint);
  if (dir) params.set('dir', dir);
  const qs = params.toString();
  return json(f(`/api/models/local/browse${qs ? `?${qs}` : ''}`));
}

// NativeDirectoryPicker — bloqueia até o usuário escolher/cancelar no diálogo do SO, ou até o
// timeout do servidor. `outcome.kind` é 'selected' | 'cancelled' | 'unavailable' — o chamador
// nunca trata 'unavailable' como erro visível, só como sinal pra cair no WebDirectoryPicker.
export async function triggerNativeDirectoryPicker(hint) {
  const d = await json(f('/api/models/local/native-picker', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hint }),
  }));
  return d.outcome;
}

// Testa um endpoint OpenAI-Compatible sem cadastrá-lo. A rota responde 200 mesmo quando o
// endpoint do usuário está fora do ar (online:false + error) — por isso o retorno é o objeto
// inteiro, não um booleano: a UI mostra o motivo da falha e a lista de modelos do sucesso.
export async function testCustomProvider({ baseUrl, apiKey }) {
  return json(f('/api/providers/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl, apiKey }),
  }));
}

// ── Tools ─────────────────────────────────────────────────────────────────────

export async function getTools() {
  const d = await json(f('/api/tools/status'));
  return d.tools;
}

export async function toggleTool(name, enable) {
  return f(`/api/tools/${name}/${enable ? 'enable' : 'disable'}`, { method: 'POST' });
}

// ── Skills ────────────────────────────────────────────────────────────────────

export async function getSkills() {
  try {
    const d = await json(f('/api/skills/auto'));
    return d.skills;
  } catch { return []; }
}

// ADR-035: portabilidade das skills em arquivo.
export async function getSkillPortability() {
  return json(f('/api/skills/portabilidade'));
}

export async function markSkillWorkedHere(pasta) {
  return json(f(`/api/skills/portabilidade/${encodeURIComponent(pasta)}/funcionou`, { method: 'POST' }));
}

export async function saveSkillFolders(pastas) {
  return json(f('/api/skills/pastas', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pastas }),
  }));
}

export async function getPatterns() {
  try {
    const d = await json(f('/api/skills/patterns'));
    return d.patterns;
  } catch { return []; }
}

export async function reviewSkill(id, action) {
  return json(f(`/api/skills/auto/${id}/${action}`, { method: 'POST' }));
}

export async function activateSkill(id) {
  return json(f(`/api/skills/auto/${id}/activate`, { method: 'POST' }));
}

export async function deactivateSkill(id) {
  return json(f(`/api/skills/auto/${id}/deactivate`, { method: 'POST' }));
}

export async function deleteAutoSkill(id) {
  return json(f(`/api/skills/auto/${id}`, { method: 'DELETE' }));
}

// ── Maintenance ───────────────────────────────────────────────────────────────

export async function checkUpdate({ channel, branch } = {}) {
  const qs = new URLSearchParams();
  if (channel) qs.set('channel', channel);
  if (branch) qs.set('branch', branch);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const d = await json(f(`/api/maintenance/update/check${suffix}`));
  return d;
}

export async function applyUpdate({ channel, branch } = {}) {
  return json(f('/api/maintenance/update/apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel, branch }),
  }));
}

export async function getUpdateBranches() {
  const d = await json(f('/api/maintenance/update/branches'));
  return d.branches || [];
}

export async function getBackupSchedule() {
  try {
    return await json(f('/api/maintenance/backup/schedule'));
  } catch { return { found: false }; }
}

export async function listBackups() {
  const d = await json(f('/api/maintenance/backup/list'));
  return d.backups;
}

export async function createSystemBackup() {
  const d = await json(f('/api/maintenance/backup/system', { method: 'POST' }));
  return d.backup;
}

export async function createDatabaseBackup() {
  const d = await json(f('/api/maintenance/backup/database', { method: 'POST' }));
  return d.backup;
}

export async function backupDownloadUrl(filename) {
  // O download nativo do navegador nem sempre leva o cookie SameSite=Strict (ex.: "tentar de novo" na barra de
  // downloads). A URL leva um ticket de um minuto, válido só para este arquivo — nunca o token da sessão, que não
  // expira e ficaria no histórico e nos logs (achado A1, ADR-056).
  const base = `/api/maintenance/backup/${encodeURIComponent(filename)}`;
  const d = await json(f('/api/auth/download-ticket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: base }),
  }));
  return `${base}?ticket=${encodeURIComponent(d.ticket)}`;
}

export async function getBackupConfig() {
  const d = await json(f('/api/maintenance/backup/config'));
  return d.config;
}

export async function saveBackupConfig(config) {
  const d = await json(f('/api/maintenance/backup/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  }));
  return d.config;
}

export async function restoreBackup(filename) {
  return json(f('/api/maintenance/backup/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename }),
  }));
}

// ADR-020: pacote único com o conhecimento (banco, skills, perfil dos juízes; opcionais: histórico, workspace, segredos).
export async function createKnowledgeBackup(opcoes) {
  return json(f('/api/maintenance/backup/conhecimento', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opcoes || {}),
  }));
}

export async function inspectKnowledgeBackup(filename) {
  return json(f('/api/maintenance/backup/conhecimento/inspecionar', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename }),
  }));
}

export async function restoreKnowledgeBackup(filename, restaurarSegredos) {
  return json(f('/api/maintenance/backup/conhecimento/restaurar', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename, restaurarSegredos: restaurarSegredos === true }),
  }));
}

// ADR-020 Sprint B: traz o conhecimento de OUTRA instalação sem sobrescrever nada local.
export async function importKnowledgeBackup(filename) {
  return json(f('/api/maintenance/backup/conhecimento/importar', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename }),
  }));
}

// ADR-034: Sincronização de Conhecimento (Sync Agent).
export async function getSyncState() {
  return json(f('/api/maintenance/sync'));
}

export async function saveSyncConfig(cfg) {
  return json(f('/api/maintenance/sync/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cfg || {}),
  }));
}

export async function syncNow() {
  return json(f('/api/maintenance/sync/agora', { method: 'POST' }));
}

export async function uploadBackup(file) {
  return json(f('/api/maintenance/backup/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Filename': file.name,
    },
    body: file,
  }));
}

// ── Auth ─────────────────────────────────────────────────────────────────────

export async function getAuthStatus() {
  try {
    const d = await json(f('/api/auth/status'));
    return d.auth;
  } catch { return { enabled: false, hasPassword: false }; }
}

export async function changePassword(newPassword, enable) {
  return json(f('/api/auth/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: newPassword, enabled: enable }),
  }));
}

// ── Utils ─────────────────────────────────────────────────────────────────────

/** Aggregate per-tool stats from the patterns list. */
export function aggregateToolStats(patterns = []) {
  const stats = {};
  for (const p of patterns) {
    const t = p.tool_name;
    if (!t) continue;
    if (!stats[t]) stats[t] = { calls: 0, success: 0, latSum: 0 };
    const c = (p.success_count || 0) + (p.fail_count || 0);
    stats[t].calls   += c;
    stats[t].success += (p.success_count || 0);
    stats[t].latSum  += (p.avg_latency_ms || 0) * c;
  }
  for (const s of Object.values(stats)) {
    s.successRate = s.calls > 0 ? Math.round(s.success / s.calls * 100) : 0;
    s.avgLat      = s.calls > 0 ? Math.round(s.latSum  / s.calls)       : 0;
  }
  return stats;
}
