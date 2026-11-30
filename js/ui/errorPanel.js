// ui/errorPanel.js — painel de erro/aviso traduzido (causa real, nunca "verifique o ID" genérico).
import { describeError, translateNativeError, AppError } from '../utils/errors.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function toAppError(err, context = {}) {
  if (err instanceof AppError) return err;
  if (err && err.code && err.params !== undefined) return err;
  return translateNativeError(err, context);
}

export function showError(err, context = {}) {
  const el = document.getElementById('errorPanel');
  const d = describeError(toAppError(err, context));
  el.hidden = false;
  el.innerHTML = `
    <div class="error-panel__head"><strong>⚠ ${esc(d.title)}</strong><button type="button" class="error-panel__close" aria-label="Fechar">×</button></div>
    <p class="error-panel__msg">${esc(d.message)}</p>
    ${d.cause ? `<p class="error-panel__cause"><b>Causa:</b> ${esc(d.cause)}</p>` : ''}
    ${d.actions?.length ? `<ul class="error-panel__actions">${d.actions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` : ''}
    <details class="error-panel__tech"><summary>Detalhe técnico</summary><code>${esc(d.code)}${d.technical ? ' — ' + esc(d.technical) : ''}</code></details>`;
  el.querySelector('.error-panel__close').onclick = hideError;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
export function hideError() {
  const el = document.getElementById('errorPanel');
  el.hidden = true;
  el.innerHTML = '';
}

/** Avisos não fatais (colunas só em um lado, linhas sem ID...). */
export function renderWarnings(container, warnings = []) {
  if (!warnings.length) { container.hidden = true; container.innerHTML = ''; return; }
  const fmt = (n) => Number(n).toLocaleString('pt-BR');
  const lines = warnings.map((w) => {
    if (w.code === 'ROWS_WITHOUT_ID') return `Linhas ignoradas por ID vazio — origem: ${fmt(w.origin || 0)}, destino: ${fmt(w.dest || 0)}.`;
    if (w.code === 'COLUMNS_ONLY_ONE_SIDE') {
      const cut = (l) => l.slice(0, 15).join(', ') + (l.length > 15 ? '…' : '');
      const parts = [];
      if (w.onlyOrigin?.length) parts.push(`só na origem: ${cut(w.onlyOrigin)}`);
      if (w.onlyDest?.length) parts.push(`só no destino: ${cut(w.onlyDest)}`);
      return `Colunas não comparadas (existem em apenas um dos arquivos) — ${parts.join(' | ')}.`;
    }
    return `${w.code}${w.detail ? ': ' + w.detail : ''}`;
  });
  container.hidden = false;
  container.innerHTML = `<strong>Avisos</strong><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`;
}
