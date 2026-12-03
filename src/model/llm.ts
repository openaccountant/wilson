import { z } from 'zod';
import { DEFAULT_SYSTEM_PROMPT } from '../agent/prompts.js';
import type { LlmResponse, ToolDef } from './types.js';
import { getAdapter } from './providers/index.js';
import { buildRepairPrompt, LlmValidationError, validateStructuredOutput } from './structured-output.js';
import { logger } from '../utils/logger.js';
import { classifyError, isNonRetryableError } from '../utils/errors.js';
import { resolveProvider, getProviderById } from '../providers.js';
import { getLocalLlmTimeoutMs, LOCAL_NO_RETRY_AFTER_MS } from './local-timeout.js';
import { traceStore } from '../utils/trace-store.js';
import { interactionStore } from '../utils/interaction-store.js';

export const DEFAULT_PROVIDER = 'ollama';
export const DEFAULT_MODEL = 'ollama:qwen3:8b';

/**
 * Gets the fast model variant for the given provider.
 * Falls back to the provided model if no fast variant is configured (e.g., Ollama).
 */
export function getFastModel(modelProvider: string, fallbackModel: string): string {
  return getProviderById(modelProvider)?.fastModel ?? fallbackModel;
}

// Generic retry helper with exponential backoff
export async function withRetry<T>(
  fn: () => Promise<T>,
  provider: string,
  maxAttempts = 3,
  opts: { signal?: AbortSignal; retryTimeouts?: boolean; noRetryAfterMs?: number; mayCall?: () => boolean } = {},
): Promise<T> {
  const { mayCall } = opts;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const attemptStart = Date.now();
    try {
      // Asked before every attempt, so a retry after Agent access was turned off never sends the prompt.
      if (mayCall && !mayCall()) throw new ModelCallRefusedError();
      return await fn();
    } catch (e) {
      if (e instanceof ModelCallRefusedError) throw e;
      const message = e instanceof Error ? e.message : String(e);
      const errorType = classifyError(message);
      logger.error(`[${provider} API] ${errorType} error (attempt ${attempt + 1}/${maxAttempts}): ${message}`);

      // A caller abort is final: never retry, never wrap away the cause.
      if (opts.signal?.aborted) throw e;

      if (isNonRetryableError(message)) {
        throw new Error(`[${provider} API] ${message}`);
      }

      // The same oversized request against the same busy local server times out
      // the same way, so a local timeout is not retried (#209).
      if (errorType === 'timeout' && opts.retryTimeouts === false) {
        throw new Error(`[${provider} API] ${message}`);
      }

      // Same reasoning when the error text says nothing useful (a bare 500,
      // "context canceled"): an attempt that ran for minutes before failing
      // will run for minutes again, so it is not retried either (#209).
      if (opts.noRetryAfterMs !== undefined && Date.now() - attemptStart >= opts.noRetryAfterMs) {
        throw new Error(`[${provider} API] ${message}`);
      }

      if (attempt === maxAttempts - 1) {
        throw new Error(`[${provider} API] ${message}`);
      }
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
  throw new Error('Unreachable');
}

export interface CallLlmOptions {
  model?: string;
  systemPrompt?: string;
  outputSchema?: z.ZodType<unknown>;
  tools?: ToolDef[];
  /** Names-only tool index for local tool selection (see ProviderCallOptions.toolIndex). */
  toolIndex?: string[];
  signal?: AbortSignal;
  runId?: string;
  sequenceNum?: number;
  callType?: string;
  /** Generation cap. Honored by the Transformers adapter; other adapters ignore it in this slice. */
  maxTokens?: number;
  /**
   * The caller's authority to make this call at all (the dashboard chat's Agent access switch), asked right before
   * the provider is reached. When it says no, the call throws ModelCallRefusedError and no prompt leaves the
   * process, so data a tool read just before the switch was turned off never reaches another model call.
   */
  mayCall?: () => boolean;
}

/** Thrown by callLlm when `mayCall` refuses: the run stops before any provider sees the prompt. */
export class ModelCallRefusedError extends Error {
  constructor() {
    super('Model call refused: Agent access is off');
    this.name = 'ModelCallRefusedError';
  }
}

export interface LlmResult {
  response: LlmResponse;
  usage?: LlmResponse['usage'];
  interactionId?: number | null;
  /** Id of the trace row recorded for this call (see trace-store.ts). */
  traceId: string;
  /** The real measured wall-clock duration of this call, in ms. */
  durationMs: number;
}

/**
 * Central LLM call facade.
 * Resolves provider → gets adapter → calls adapter.call().
 * Always returns LlmResponse — no string | AIMessage branching downstream.
 */
export async function callLlm(prompt: string, options: CallLlmOptions = {}): Promise<LlmResult> {
  const { model = DEFAULT_MODEL, systemPrompt, outputSchema, tools, toolIndex, signal, runId, sequenceNum, callType, maxTokens } = options;
  const finalSystemPrompt = systemPrompt || DEFAULT_SYSTEM_PROMPT;

  const provider = resolveProvider(model);

  // Strip prefix for providers that use it for routing but not for the API call
  let apiModel = model;
  if (provider.id === 'openrouter') {
    apiModel = model.replace(/^openrouter:/, '');
  } else if (provider.id === 'litellm') {
    apiModel = model.replace(/^litellm:/, '');
  } else if (provider.id === 'ollama') {
    apiModel = model.replace(/^ollama:/, '');
  } else if (provider.id === 'transformers') {
    apiModel = model.replace(/^transformers:/, '');
  }

  const adapter = getAdapter(provider.id);
  // Local Transformers.js runs greedy (do_sample: false) in-process: a failed
  // call fails identically on retry — and a failed WebGPU prefill on a large
  // prompt can take a minute and a half — so it gets exactly one attempt.
  const maxAttempts = provider.id === 'transformers' ? 1 : 3;
  const isOllama = provider.id === 'ollama';
  const timeoutMs = isOllama ? getLocalLlmTimeoutMs() : undefined;
  const retryOpts = {
    signal,
    retryTimeouts: !isOllama,
    noRetryAfterMs: isOllama ? LOCAL_NO_RETRY_AFTER_MS : undefined,
    // Agent access gate (kill switch): asked before every attempt, retries included.
    mayCall: options.mayCall,
  };
  const startTime = Date.now();
  const promptChars = prompt.length + finalSystemPrompt.length;
  const toolCount = tools?.length ?? 0;

  logger.debug(`LLM call start`, { model: apiModel, provider: provider.id, promptChars, tools: toolCount });

  try {
    const response = await withRetry(
      () =>
        adapter.call({
          model: apiModel,
          systemPrompt: finalSystemPrompt,
          userPrompt: prompt,
          tools,
          ...(toolIndex ? { toolIndex } : {}),
          outputSchema,
          signal,
          timeoutMs,
          maxTokens,
        }),
      provider.displayName,
      maxAttempts,
      retryOpts,
    );

    // Structured-output gate: when a schema was supplied, validate what came back
    // (falling back to parsing the response content) and give the model exactly one
    // schema-aware repair re-prompt. If the repair still violates the schema, reject
    // with a typed error instead of returning unvalidated data.
    let finalResponse = response;
    if (outputSchema) {
      const first = validateStructuredOutput(response, outputSchema);
      if (first.ok) {
        finalResponse = first.response;
      } else {
        logger.warn(`Structured output failed schema validation; requesting one repair`, {
          model: apiModel,
          provider: provider.id,
          issues: first.issues,
        });
        finalResponse = await withRetry(
          () =>
            adapter.call({
              model: apiModel,
              systemPrompt: finalSystemPrompt,
              userPrompt: buildRepairPrompt(prompt, response, outputSchema, first.issues, {
                compact: provider.id === 'transformers',
              }),
              outputSchema,
              signal,
              timeoutMs,
              maxTokens,
            }),
          provider.displayName,
          maxAttempts,
          retryOpts,
        );
        const second = validateStructuredOutput(finalResponse, outputSchema);
        if (!second.ok) {
          throw new LlmValidationError(
            `LLM structured output failed schema validation after one repair attempt: ${second.issues.join('; ')}`,
            second.issues,
            finalResponse,
          );
        }
        finalResponse = second.response;
      }
    }

    const durationMs = Date.now() - startTime;
    const inputTokens = finalResponse.usage?.inputTokens ?? 0;
    const outputTokens = finalResponse.usage?.outputTokens ?? 0;
    const totalTokens = finalResponse.usage?.totalTokens ?? 0;
    const toolCallCount = finalResponse.toolCalls?.length ?? 0;

    const trace = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      timestamp: new Date().toISOString(),
      model: apiModel,
      provider: provider.id,
      promptLength: promptChars,
      responseLength: finalResponse.content.length,
      inputTokens,
      outputTokens,
      totalTokens,
      durationMs,
      status: 'ok' as const,
    };

    traceStore.record(trace);

    const interactionId = interactionStore.recordInteraction({
      runId: runId ?? 'standalone',
      sequenceNum: sequenceNum ?? 0,
      callType: callType ?? 'standalone',
      model: apiModel,
      provider: provider.id,
      systemPrompt: finalSystemPrompt,
      userPrompt: prompt,
      responseContent: finalResponse.content,
      toolCalls: finalResponse.toolCalls ?? [],
      toolDefs: (tools ?? []).map(t => t.name),
      usage: { inputTokens, outputTokens, totalTokens },
      durationMs,
      status: 'ok',
    });

    logger.info(`LLM call completed`, {
      model: apiModel,
      provider: provider.id,
      durationMs,
      inputTokens,
      outputTokens,
      totalTokens,
      responseChars: finalResponse.content.length,
      toolCalls: toolCallCount,
    });

    // Trace id + measured duration ride back to callers so every on-screen
    // timer can be sourced from a recorded trace row (see demo/showdown.ts).
    return {
      response: finalResponse,
      usage: finalResponse.usage,
      interactionId,
      traceId: trace.id,
      durationMs: trace.durationMs,
    };
  } catch (error) {
    const durationMs = Date.now() - startTime;
    const errorMsg = error instanceof Error ? error.message : String(error);

    traceStore.record({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      timestamp: new Date().toISOString(),
      model: apiModel,
      provider: provider.id,
      promptLength: promptChars,
      responseLength: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      durationMs,
      status: 'error',
      error: errorMsg,
    });

    logger.error(`LLM call failed`, { model: apiModel, provider: provider.id, durationMs, error: errorMsg });
    throw error;
  }
}
