import type { AskUserQuestion } from './ask-user';
import type { ToolFailureTracker } from './tool-failure-tracker';

type Failure = NonNullable<ReturnType<ToolFailureTracker['observe']>>;
const reads = new Set(['read_stage', 'read_stage_outline', 'list_scenes']);
const mutations = new Set([
  'create_stage',
  'rename_stage',
  'edit_deck',
  'generate_scene',
  'duplicate_scene',
  'patch_stage',
  'generate_actions',
  'generate_tts',
  'generate_image',
  'generate_video',
]);
const immediate = new Set(['authentication', 'configuration', 'persistence', 'rate-limit']);

// Only the model can propose a correction. Never replay the original call here.
export function retryQuestion(
  tool: string,
  failure: Failure,
  locale: string,
): AskUserQuestion | undefined {
  if (!reads.has(tool) && !mutations.has(tool)) return;
  const uncertain = mutations.has(tool) && ['transient', 'unknown'].includes(failure.category);
  if (
    !uncertain &&
    !immediate.has(failure.category) &&
    failure.occurrences < 2 &&
    failure.toolFailures < 4
  )
    return;
  const es = locale.startsWith('es');
  const zh = locale.startsWith('zh');
  const reason = {
    validation: 'argumentos inválidos',
    reference: 'referencia no válida',
    content: 'contenido inválido',
    transient: 'fallo temporal',
    unknown: 'causa desconocida',
    authentication: 'problema de acceso',
    configuration: 'configuración o cuota del proveedor',
    persistence: 'problema de guardado',
    'rate-limit': 'límite de solicitudes',
  }[failure.category];
  // No recommendation: the workbench must never auto-confirm a retry.
  return {
    question: es
      ? `Pausé ${tool} por ${reason}. ¿Cómo quieres continuar?`
      : zh
        ? `${tool} 已暂停（${failure.category}）。如何继续？`
        : `Paused ${tool} (${failure.category}). How should I continue?`,
    details: es
      ? `Fallos de esta herramienta en el curso desde el último avance: ${failure.toolFailures}. Antes de reintentar se debe comprobar qué se guardó para evitar duplicados.`
      : zh
        ? '重试前请先检查已保存的内容，避免重复。'
        : 'Check the saved state before retrying to avoid duplicates.',
    options: [
      {
        id: 'review',
        label: es
          ? 'Revisa el estado y reintenta solo si es seguro'
          : zh
            ? '检查状态，仅在安全时重试'
            : 'Check the state and retry only if safe',
      },
      {
        id: 'stop',
        label: es
          ? 'Detente y resume lo que quedó guardado'
          : zh
            ? '停止并总结已保存的内容'
            : 'Stop and summarize saved progress',
      },
    ],
  };
}
