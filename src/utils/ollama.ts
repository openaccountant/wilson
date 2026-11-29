/**
 * Ollama API utilities
 */

interface OllamaModel {
  name: string;
  modified_at: string;
  size: number;
  remote_model?: string;
  remote_host?: string;
}

interface OllamaTagsResponse {
  models: OllamaModel[];
}

let listed: { baseUrl: string; remote: ReadonlySet<string> } | null = null;

function ollamaName(model: string): string {
  const name = model
    .toLowerCase()
    .replace(/^ollama:/, '')
    .replace(/^registry\.ollama\.ai\//, '')
    .replace(/^library\//, '');
  return name.slice(name.lastIndexOf('/') + 1).includes(':') ? name : `${name}:latest`;
}

export function isRemoteOllamaModel(model: string): boolean {
  return listed?.remote.has(ollamaName(model)) ?? false;
}

export function ollamaModelsListedFrom(baseUrl: string | undefined): boolean {
  return listed !== null && listed.baseUrl === baseUrl;
}

export function resetOllamaModelsForTests(): void {
  listed = null;
}

/**
 * Fetches locally downloaded models from the Ollama API
 */
export async function getOllamaModels(): Promise<string[]> {
  return (await listOllamaModels()) ?? [];
}

/**
 * Like getOllamaModels, but null when Ollama could not be asked (not running,
 * unreachable, a non-OK reply) — so "no such model" is never claimed when the
 * truth is "couldn't check". Read-only GET to the configured Ollama only.
 */
export async function listOllamaModels(): Promise<string[] | null> {
  const baseUrl = process.env.OLLAMA_BASE_URL || 'http://localhost:11434';

  try {
    const response = await fetch(`${baseUrl}/api/tags`);

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as OllamaTagsResponse;
    const models = (data?.models ?? []).filter((m) => typeof m?.name === 'string');
    listed = { baseUrl, remote: new Set(models.filter((m) => m.remote_model || m.remote_host).map((m) => ollamaName(m.name))) };
    return models.map((m) => m.name);
  } catch {
    // Ollama not running or unreachable
    return null;
  }
}

/**
 * Whether `name` (an Ollama model name, no "ollama:" prefix) is in `installed`.
 * A bare name means its ":latest" tag, as `ollama pull` / `ollama run` read it.
 */
export function isOllamaModelInstalled(name: string, installed: Iterable<string>): boolean {
  const want = name.includes(':') ? name : `${name}:latest`;
  for (const have of installed) {
    if (have === name || have === want) return true;
  }
  return false;
}
