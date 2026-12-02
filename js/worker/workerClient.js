// worker/workerClient.js
// -----------------------------------------------------------------------------
// Cliente (thread principal) do Worker persistente: transforma o protocolo de
// mensagens em chamadas assíncronas (Promises) e vigia o worker.
//
// VIGILÂNCIA: se o worker morrer (o navegador derruba o worker quando falta
// memória, geralmente SEM nenhuma mensagem de erro) ou ficar sem dar sinal
// de vida durante uma operação longa, a Promise é rejeitada com um erro
// preciso (WORKER_CRASH) — em vez de a tela ficar parada para sempre ou
// mostrar um erro enganoso.
// -----------------------------------------------------------------------------

import { AppError } from '../utils/errors.js';

const SILENCE_LIMIT_MS = 45000;

export function createWorkerClient({ createWorker, onProgress = () => {} }) {
  let worker = null;
  let seq = 0;
  const pending = new Map(); // reqId -> { resolve, reject, long }
  let lastSignal = Date.now();
  let watchdog = null;

  function ensure() {
    if (worker) return worker;
    worker = createWorker();
    worker.onmessage = (e) => {
      lastSignal = Date.now();
      const m = e.data;
      if (m.type === 'progress') return onProgress(m);
      if (m.type === 'reply') {
        const p = pending.get(m.reqId);
        if (!p) return;
        pending.delete(m.reqId);
        if (m.ok) p.resolve(m.data);
        else p.reject(Object.assign(new AppError(m.error.code, m.error.params, m.error.technical), { serialized: true }));
        stopWatchdogIfIdle();
      }
    };
    // Falha fatal do worker (script, memória...). Rejeita tudo que estava em andamento.
    worker.onerror = (e) => {
      e.preventDefault?.();
      fail(new AppError('WORKER_CRASH', { detail: e.message }, e.message || 'worker error'));
    };
    worker.onmessageerror = () => fail(new AppError('WORKER_CRASH', {}, 'messageerror'));
    return worker;
  }

  function fail(err) {
    for (const [, p] of pending) p.reject(err);
    pending.clear();
    kill();
  }

  function kill() {
    if (worker) worker.terminate();
    worker = null;
    stopWatchdog();
  }

  function startWatchdog() {
    if (watchdog) return;
    lastSignal = Date.now();
    watchdog = setInterval(() => {
      const silent = Date.now() - lastSignal;
      if (pending.size && silent > SILENCE_LIMIT_MS) {
        fail(new AppError('WORKER_CRASH', { silentSeconds: Math.round(silent / 1000) }, `sem sinal por ${Math.round(silent / 1000)}s`));
      }
    }, 3000);
  }
  function stopWatchdog() {
    if (watchdog) clearInterval(watchdog);
    watchdog = null;
  }
  function stopWatchdogIfIdle() {
    if (!pending.size) stopWatchdog();
  }

  function call(message, transfer) {
    const w = ensure();
    const reqId = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(reqId, { resolve, reject });
      startWatchdog();
      try {
        w.postMessage({ ...message, reqId }, transfer || []);
      } catch (e) {
        pending.delete(reqId);
        reject(e);
      }
    });
  }

  return {
    peek: (source, side) => call({ op: 'peek', source, side }),
    run: (payload) => call({ op: 'run', payload }),
    query: (name, args) => call({ op: 'query', name, args }),
    export: (kind, args) => call({ op: 'export', kind, args }),
    /** Cancela tudo (ex.: "Nova validação" durante uma execução) e libera a memória do worker. */
    reset() {
      for (const [, p] of pending) p.reject(new AppError('ABORTED'));
      pending.clear();
      kill();
    },
  };
}
