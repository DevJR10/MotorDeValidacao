// Adaptador de teste: roda o motor novo (ResultStore compacto) e devolve o resultado no
// formato antigo (objetos por registro/campo), só para volumes pequenos de teste.
import { runValidation } from '../js/core/validationEngine.js';

export async function runLegacy(params) {
  const store = await runValidation(params);
  const legacy = store.toLegacy();
  legacy.store = store;
  return legacy;
}
