// app.js — orquestra a SPA. Tudo roda no navegador: o worker lê os arquivos (só as colunas
// necessárias), compara e GUARDA o resultado; a página pede só o que vai mostrar.
import { initUploadController, getFormState } from './ui/uploadController.js';
import { resetProgress, updateProgress } from './ui/progressController.js';
import { initResults, showResults, onExportProgress } from './ui/resultsController.js';
import { initHistoryPanel, refreshHistoryPanel, bindShowView } from './ui/historyPanel.js';
import { showError, hideError } from './ui/errorPanel.js';
import { createWorkerClient } from './worker/workerClient.js';
import { createValidationWorker } from './worker/factory.js';
import { logger } from './utils/logger.js';
import { showFatalError } from './utils/errorBanner.js';

const views = ['view-upload', 'view-progress', 'view-results'];
function showView(id) { for (const v of views) document.getElementById(v).classList.toggle('is-active', v === id); window.scrollTo(0, 0); }
bindShowView(showView);

const client = createWorkerClient({ createWorker: createValidationWorker, onProgress: (m) => (m.stage === 'export' ? onExportProgress(m) : updateProgress(m)) });

async function startValidation(payload) {
  hideError();
  showView('view-progress');
  resetProgress();
  const restore = getFormState();
  try {
    const summary = await client.run(payload);
    await showResults(summary, restore);
    showView('view-results');
  } catch (err) {
    if (err?.code === 'ABORTED') return;
    logger.error('Falha na validação', err);
    showView('view-upload');
    showError(err, { phase: 'run' });
  }
}

document.getElementById('backToUpload').addEventListener('click', () => { hideError(); showView('view-upload'); });
document.getElementById('cancelBtn')?.addEventListener('click', () => { client.reset(); showView('view-upload'); });

window.addEventListener('unhandledrejection', (e) => { logger.error('Promise rejeitada:', e.reason); showError(e.reason || new Error('Erro desconhecido')); });
window.addEventListener('error', (e) => { logger.error('Erro não tratado:', e.error || e.message); showError(e.error || new Error(e.message)); });

async function boot() {
try {
  initResults({ workerClient: client, onHistory: refreshHistoryPanel });
  initHistoryPanel();
  await initUploadController({ workerClient: client, onStart: startValidation });
} catch (err) {
  logger.error('Falha ao inicializar:', err);
  showFatalError(err.message || String(err), { hint: location.protocol === 'file:' ? 'Use o arquivo único <code>Validador-de-Dados-V2.html</code> (duplo clique) ou rode <code>npm start</code>.' : 'Verifique se o servidor local está rodando (<code>npm start</code>).' });
}
}
boot();
