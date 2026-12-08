// Onde chegam os avisos agendados (ADR-049, D2): o dono troca o canal aqui. As opções vêm do servidor (GET
// /api/avisos/canal), medidas nesta instalação: só os canais que avisam sozinhos, com as conversas conhecidas, e o
// Painel/desktop. Nenhum nome de canal é escrito aqui.
import { showToast } from '../components/Toast.js';

const API = '/api/avisos/canal';
const pedir = (url, opcoes) => (window.newclawFetch || fetch)(url, opcoes);

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function json(url, opcoes) {
  const r = await pedir(url, opcoes);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

export function renderCanalDosAvisos(alvo) {
  let parado = false;
  alvo.innerHTML = `<div class="provider-card wide" style="color: var(--text-soft);">⏳</div>`;

  async function carregar() {
    try {
      const dados = await json(API);
      if (!parado) desenhar(dados);
    } catch (e) {
      alvo.innerHTML = `<div class="provider-card wide" style="color: var(--danger);">${esc(t('avisos_channel_title'))}: ${esc(e.message)}</div>`;
    }
  }

  function desenhar({ preferencia, descricao, opcoes }) {
    const atual = preferencia ? t('avisos_channel_now', { destino: descricao }) : t('avisos_channel_none');
    const opcoesHtml = opcoes.map(o => {
      const sel = preferencia && preferencia.canal === o.canal ? 'selected' : '';
      const dis = o.motivo ? 'disabled' : '';
      const rotulo = o.motivo ? `${o.nome} — ${o.motivo}` : o.nome;
      return `<option value="${esc(o.canal)}" ${sel} ${dis}>${esc(rotulo)}</option>`;
    }).join('');
    alvo.innerHTML = `
      <div class="provider-card wide" style="display: flex; flex-direction: column; gap: 12px;">
        <div>
          <div style="font-size: 1.1rem; font-weight: 600; margin-bottom: 6px;">🔔 ${esc(t('avisos_channel_title'))}</div>
          <p style="font-size: 0.9rem; color: var(--text-soft); line-height: 1.4; margin: 0;">${esc(t('avisos_channel_desc'))}</p>
          <p id="ca-atual" style="font-size: 0.9rem; margin: 8px 0 0;">${esc(atual)}</p>
        </div>
        <div style="display: flex; gap: 8px; flex-wrap: wrap; align-items: center;">
          <select id="ca-canal" class="form-input" style="max-width: 360px;">${preferencia ? '' : '<option value="" selected disabled>—</option>'}${opcoesHtml}</select>
          <select id="ca-conversa" class="form-input" style="max-width: 240px;" hidden></select>
          <button id="ca-salvar" class="btn btn-primary">${esc(t('avisos_channel_save'))}</button>
        </div>
      </div>`;

    const canal = alvo.querySelector('#ca-canal');
    const conversa = alvo.querySelector('#ca-conversa');
    const conversas = () => (opcoes.find(o => o.canal === canal.value)?.conversas) || [];
    function atualizarConversas() {
      const lista = conversas();
      conversa.hidden = lista.length < 2;
      conversa.innerHTML = lista.map(c => {
        const sel = preferencia && preferencia.canal === canal.value && preferencia.conversa === c ? 'selected' : '';
        return `<option value="${esc(c)}" ${sel}>${esc(t('avisos_channel_conversation'))} ${esc(c)}</option>`;
      }).join('');
    }
    canal.addEventListener('change', atualizarConversas);
    atualizarConversas();

    alvo.querySelector('#ca-salvar').addEventListener('click', async () => {
      if (!canal.value) return;
      try {
        const corpo = { canal: canal.value };
        if (!conversa.hidden && conversa.value) corpo.conversa = conversa.value;
        await json(API, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) });
        showToast(t('avisos_channel_saved'), 'success');
        carregar();
      } catch (e) {
        showToast(e.message, 'error');
      }
    });
  }

  carregar();
  return () => { parado = true; };
}
