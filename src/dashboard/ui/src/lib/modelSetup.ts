/**
 * Missing-model setup hints (#182, #189). Pure: the Settings → Models rows and
 * the chat's failed-turn bubble both read from here.
 */

import type { CatalogModel, ModelAvailability } from '../types';

/** Where the fix lives — the same words the server's error text uses (src/utils/errors.ts). */
export const MODELS_SETTINGS_LABEL = 'Settings → Models';

export interface AvailabilityHint {
  /** Short chip text shown next to the execution badge. */
  badge: string;
  /** The one step that fixes it, in plain language. */
  fix: string;
}

/**
 * Chip + fixing step for an Ollama row whose model can't run yet, or null when
 * there is nothing to say (installed, not an Ollama row, not checked). The
 * "Runs on this device" badge stays: it says where data goes, not whether the
 * model is there.
 */
export function availabilityHint(
  availability: ModelAvailability | null | undefined,
  model: string | null,
  canChange: boolean,
): AvailabilityHint | null {
  const name = model?.replace(/^ollama:/, '') ?? '';
  const other = canChange ? ', or pick an installed model below' : ', or ask an admin to pick an installed model';
  if (availability === 'not-installed') {
    return {
      badge: 'Not installed',
      fix: `Not installed in Ollama yet — run \`ollama pull ${name || '<model>'}\` in a terminal${other}.`,
    };
  }
  if (availability === 'unreachable') {
    return {
      badge: 'Ollama not running',
      fix: `Ollama didn't answer, so this model can't run — start Ollama (open the app, or run \`ollama serve\`)${other}.`,
    };
  }
  return null;
}

/**
 * True when an assistant bubble is a failed turn whose fix is in Settings →
 * Models (the server's missing-model message), so the chat can offer a button
 * to go there.
 */
export function pointsToModelSettings(content: string): boolean {
  const failed = content.startsWith('Error:') || content.startsWith('**Categorization failed:**');
  return failed && content.includes(MODELS_SETTINGS_LABEL);
}

/**
 * Dropdown text for a catalog entry. Wilson never pulls Ollama models, so an uninstalled one
 * says what to run; only models Wilson itself downloads (in-tab/transformers) flag a first-use download.
 * When Ollama didn't answer, whether a model is installed is unknown, and the label says only that (NN-09).
 */
export function catalogOptionLabel(model: CatalogModel): string {
  if (!model.isLocal || model.cached) return model.displayName;
  if (model.provider === 'ollama' || model.id.startsWith('ollama:')) {
    if (model.installKnown === false) return `${model.displayName} (Ollama didn't answer — can't check if installed)`;
    return `${model.displayName} (not installed — run ollama pull ${model.id.replace(/^ollama:/, '')})`;
  }
  const size = model.downloadSize?.startsWith('~') ? model.downloadSize : model.downloadSize ? `~${model.downloadSize}` : null;
  return size
    ? `${model.displayName} (${size} — downloads on first use)`
    : `${model.displayName} (downloads on first use)`;
}

/**
 * What the Chat tab says before the first question when the server's chat model can't run (first-timer, 2026-10-25),
 * or null when it can or it's unknown. Read from GET /api/models, so the visitor learns it before a question fails.
 */
export function chatModelNotice(models: { tasks: { task: string; model: string | null; availability: ModelAvailability | null }[] } | null | undefined): string | null {
  const row = models?.tasks.find((t) => t.task === 'chat');
  if (!row) return null;
  const name = row.model?.replace(/^ollama:/, '') ?? '';
  if (row.availability === 'not-installed') {
    return `Chat can't answer yet: its model (${name || 'the chat model'}) isn't installed on this computer. Run \`ollama pull ${name || '<model>'}\` in a terminal, or pick another model in ${MODELS_SETTINGS_LABEL}.`;
  }
  if (row.availability === 'unreachable') {
    return `Chat can't answer yet: Ollama, which runs its model on this computer, isn't running. Start Ollama, or pick another model in ${MODELS_SETTINGS_LABEL}.`;
  }
  return null;
}

/** One plain line per Settings → Models task: what it does for the user (#203). */
export function taskDescription(task: string): string {
  switch (task) {
    case 'chat':
      return 'Answers your questions in Chat.';
    case 'categorization':
      return 'Suggests categories for new transactions.';
    case 'entity-classification':
      return 'Works out which business or person a transaction belongs to.';
    case 'embeddings':
      return 'Not used yet. Will find similar transactions by meaning once a feature needs it.';
    default:
      return '';
  }
}

/** Rows tucked under the "Advanced" disclosure; Chat and Categorization stay up front (#203). */
export function isAdvancedTask(task: string): boolean {
  return task === 'entity-classification' || task === 'embeddings';
}
