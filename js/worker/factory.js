// worker/factory.js — cria o Worker. No arquivo único, o código do worker vem embutido (Blob);
// na versão modular, carrega o módulo do disco.
export function createValidationWorker() {
  const src = globalThis.__WORKER_SOURCE__;
  if (src) return new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  return new Worker('./js/worker/validation.worker.js', { type: 'module' });
}
