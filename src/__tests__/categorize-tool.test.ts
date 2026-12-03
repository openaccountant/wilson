// @invariant NN-03
import { describe, expect, test, beforeEach, afterEach, spyOn } from 'bun:test';
import type { Database } from '../db/compat-sqlite.js';
import { initCategorizeTool, categorizeTool } from '../tools/categorize/categorize.js';
import { insertTransactions, getTransactions, addRule } from '../db/queries.js';
import {
  addPendingCategorizationReview,
  countPendingCategorizationReviews,
  getPendingCategorizationReviews,
} from '../db/categorization-review-queries.js';
import {
  setSetting,
  saveConfig,
  getConfiguredModel,
  CATEGORIZATION_CONFIDENCE_THRESHOLD_KEY,
  DEFAULT_CATEGORIZATION_CONFIDENCE_THRESHOLD,
  CATEGORIZATION_CONCURRENCY_KEY,
  getCategorizationConcurrency,
} from '../utils/config.js';
import { createTestDb } from './helpers.js';
import * as llmModule from '../model/llm.js';
import { LlmValidationError } from '../model/structured-output.js';
import { setTaskOverride } from '../model/task-models.js';
import { ensureTestProfile } from './helpers.js';

describe('categorize tool', () => {
  let db: Database;
  let llmSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    db = createTestDb();
    initCategorizeTool(db);
    // Mock callLlm to prevent actual LLM calls
    llmSpy = spyOn(llmModule, 'callLlm');
  });

  afterEach(() => {
    llmSpy.mockRestore();
  });

  test('all categorized returns message', async () => {
    insertTransactions(db, [
      { date: '2026-02-15', description: 'Store', amount: -50, category: 'Shopping' },
    ]);
    initCategorizeTool(db);

    const raw = await categorizeTool.func({});
    const result = JSON.parse(raw as string);
    expect(result.data.message).toContain('already categorized');
    expect(result.data.categorized).toBe(0);
  });

  test('rules path categorizes without LLM', async () => {
    insertTransactions(db, [
      { date: '2026-02-15', description: 'AMAZON PURCHASE', amount: -50 },
      { date: '2026-02-18', description: 'STARBUCKS COFFEE', amount: -5 },
    ]);
    // Add rules that match these transactions
    addRule(db, '*AMAZON*', 'Shopping');
    addRule(db, '*STARBUCKS*', 'Dining');
    initCategorizeTool(db);

    const raw = await categorizeTool.func({});
    const result = JSON.parse(raw as string);
    expect(result.data.success).toBe(true);
    expect(result.data.ruleMatched).toBe(2);
    expect(result.data.llmCategorized).toBe(0);
    // LLM should not have been called
    expect(llmSpy).not.toHaveBeenCalled();
  });

  test('rules apply correct categories', async () => {
    insertTransactions(db, [
      { date: '2026-02-15', description: 'AMAZON ORDER #123', amount: -75 },
    ]);
    addRule(db, '*AMAZON*', 'Shopping');
    initCategorizeTool(db);

    await categorizeTool.func({});
    const txns = getTransactions(db);
    expect(txns[0].category).toBe('Shopping');
  });

  test('LLM path called for unmatched transactions', async () => {
    insertTransactions(db, [
      { date: '2026-02-15', description: 'Mystery Store', amount: -50 },
    ]);
    initCategorizeTool(db);

    // Mock LLM response with valid categorization
    const txns = getTransactions(db);
    llmSpy.mockResolvedValue({
      response: {
        content: '',
        structured: {
          transactions: [{ id: txns[0].id, category: 'Shopping', confidence: 0.9 }],
        },
      },
      metadata: {},
    });

    const raw = await categorizeTool.func({});
    const result = JSON.parse(raw as string);
    expect(result.data.success).toBe(true);
    expect(result.data.llmCategorized).toBe(1);
    expect(llmSpy).toHaveBeenCalled();
    // Above threshold: applied exactly as before, nothing routed to review
    expect(result.data.routedForReview).toBe(0);
    const after = getTransactions(db);
    expect(after[0].category).toBe('Shopping');
    expect(countPendingCategorizationReviews(db)).toBe(0);
    // The call is tagged with its own call type so the Training per-task view
    // groups it under 'categorization' instead of the generic 'standalone'.
    expect(llmSpy.mock.calls.some((call: unknown[]) => (call[1] as { callType?: string })?.callType === 'categorization')).toBe(true);
  });

  test('mixed rules and LLM categorization', async () => {
    insertTransactions(db, [
      { date: '2026-02-15', description: 'AMAZON PURCHASE', amount: -50 },
      { date: '2026-02-18', description: 'Unknown Vendor', amount: -30 },
    ]);
    addRule(db, '*AMAZON*', 'Shopping');
    initCategorizeTool(db);

    const txns = getTransactions(db);
    const unknownTxn = txns.find(t => t.description === 'Unknown Vendor');
    llmSpy.mockResolvedValue({
      response: {
        content: '',
        structured: {
          transactions: [{ id: unknownTxn!.id, category: 'Other', confidence: 0.6 }],
        },
      },
      metadata: {},
    });

    const raw = await categorizeTool.func({});
    const result = JSON.parse(raw as string);
    expect(result.data.ruleMatched).toBe(1);
    // Below-threshold LLM suggestion is NOT applied — routed for review instead
    expect(result.data.routedForReview).toBe(1);
    expect(result.data.llmCategorized).toBe(0);
    expect(result.data.categorized).toBe(1); // only the rule match
    expect(result.data.message).toContain('routed for human review');

    // Guardrail: the transaction's category is untouched
    const after = getTransactions(db);
    const stillUncategorized = after.find(t => t.description === 'Unknown Vendor');
    expect(stillUncategorized!.category).toBeNull();
    expect(stillUncategorized!.category_confidence).toBeNull();

    // Exactly one pending review entry carrying the suggestion
    const queue = getPendingCategorizationReviews(db);
    expect(queue.length).toBe(1);
    expect(queue[0].transaction_id).toBe(unknownTxn!.id);
    expect(queue[0].suggested_category).toBe('Other');
    expect(queue[0].confidence).toBe(0.6);
    expect(queue[0].status).toBe('pending');
  });

  test('re-running categorize does not duplicate pending review rows', async () => {
    insertTransactions(db, [
      { date: '2026-02-15', description: 'Mystery Store', amount: -50 },
    ]);
    initCategorizeTool(db);

    const txns = getTransactions(db);
    llmSpy.mockResolvedValue({
      response: {
        content: '',
        structured: {
          transactions: [{ id: txns[0].id, category: 'Other', confidence: 0.6 }],
        },
      },
      metadata: {},
    });

    await categorizeTool.func({});
    await categorizeTool.func({});

    expect(countPendingCategorizationReviews(db)).toBe(1);
    const queue = getPendingCategorizationReviews(db);
    expect(queue.length).toBe(1);
    expect(queue[0].transaction_id).toBe(txns[0].id);
  });

  test('above-threshold suggestion clears a stale pending review row', async () => {
    insertTransactions(db, [
      { date: '2026-02-15', description: 'Mystery Store', amount: -50 },
    ]);
    initCategorizeTool(db);

    const txns = getTransactions(db);

    // Run 1: low confidence → pending review row
    llmSpy.mockResolvedValue({
      response: {
        content: '',
        structured: {
          transactions: [{ id: txns[0].id, category: 'Other', confidence: 0.6 }],
        },
      },
      metadata: {},
    });
    await categorizeTool.func({});
    expect(countPendingCategorizationReviews(db)).toBe(1);

    // Run 2: confident suggestion → applied, stale pending row removed
    llmSpy.mockResolvedValue({
      response: {
        content: '',
        structured: {
          transactions: [{ id: txns[0].id, category: 'Shopping', confidence: 0.9 }],
        },
      },
      metadata: {},
    });
    const raw = await categorizeTool.func({});
    const result = JSON.parse(raw as string);
    expect(result.data.llmCategorized).toBe(1);
    expect(result.data.routedForReview).toBe(0);

    const after = getTransactions(db);
    expect(after[0].category).toBe('Shopping');
    expect(countPendingCategorizationReviews(db)).toBe(0);
  });

  test('rule match clears a stale pending review row', async () => {
    insertTransactions(db, [
      { date: '2026-02-15', description: 'AMAZON PURCHASE', amount: -50 },
    ]);
    initCategorizeTool(db);
    const txns = getTransactions(db);

    // Simulate an earlier below-threshold suggestion awaiting review
    addPendingCategorizationReview(db, txns[0].id, 'Other', 0.6);
    expect(countPendingCategorizationReviews(db)).toBe(1);

    addRule(db, '*AMAZON*', 'Shopping');
    await categorizeTool.func({});

    const after = getTransactions(db);
    expect(after[0].category).toBe('Shopping');
    expect(countPendingCategorizationReviews(db)).toBe(0);
  });

  test('threshold override from settings gates applying', async () => {
    // Raise the bar above the mocked 0.6 confidence… and below it in the other case
    setSetting(CATEGORIZATION_CONFIDENCE_THRESHOLD_KEY, 0.5);
    try {
      insertTransactions(db, [
        { date: '2026-02-15', description: 'Mystery Store', amount: -50 },
      ]);
      initCategorizeTool(db);
      const txns = getTransactions(db);
      llmSpy.mockResolvedValue({
        response: {
          content: '',
          structured: {
            transactions: [{ id: txns[0].id, category: 'Shopping', confidence: 0.6 }],
          },
        },
        metadata: {},
      });

      const raw = await categorizeTool.func({});
      const result = JSON.parse(raw as string);
      // 0.6 >= 0.5 → applied exactly as before
      expect(result.data.routedForReview).toBe(0);
      expect(result.data.llmCategorized).toBe(1);
      expect(getTransactions(db)[0].category).toBe('Shopping');
    } finally {
      // Tests in this file share the profile's settings.json — restore the default
      setSetting(CATEGORIZATION_CONFIDENCE_THRESHOLD_KEY, DEFAULT_CATEGORIZATION_CONFIDENCE_THRESHOLD);
    }
  });

  test('raised threshold routes suggestions that would pass the default', async () => {
    setSetting(CATEGORIZATION_CONFIDENCE_THRESHOLD_KEY, 0.85);
    try {
      insertTransactions(db, [
        { date: '2026-02-15', description: 'Mystery Store', amount: -50 },
      ]);
      initCategorizeTool(db);
      const txns = getTransactions(db);
      llmSpy.mockResolvedValue({
        response: {
          content: '',
          structured: {
            transactions: [{ id: txns[0].id, category: 'Shopping', confidence: 0.8 }],
          },
        },
        metadata: {},
      });

      const raw = await categorizeTool.func({});
      const result = JSON.parse(raw as string);
      expect(result.data.routedForReview).toBe(1);
      expect(result.data.llmCategorized).toBe(0);
      expect(getTransactions(db)[0].category).toBeNull();
      expect(countPendingCategorizationReviews(db)).toBe(1);
    } finally {
      setSetting(CATEGORIZATION_CONFIDENCE_THRESHOLD_KEY, DEFAULT_CATEGORIZATION_CONFIDENCE_THRESHOLD);
    }
  });

  test('limit parameter restricts batch size', async () => {
    insertTransactions(db, [
      { date: '2026-02-15', description: 'AMAZON ONE', amount: -50 },
      { date: '2026-02-16', description: 'AMAZON TWO', amount: -30 },
      { date: '2026-02-17', description: 'AMAZON THREE', amount: -20 },
    ]);
    addRule(db, '*AMAZON*', 'Shopping');
    initCategorizeTool(db);

    const raw = await categorizeTool.func({ limit: 2 });
    const result = JSON.parse(raw as string);
    expect(result.data.categorized).toBe(2);
    expect(result.data.totalUncategorized).toBe(2);
  });

  test('skipPendingReview leaves held-for-review transactions out of the run', async () => {
    insertTransactions(db, [
      { date: '2026-03-01', description: 'HELD VENDOR', amount: -50 },
      { date: '2026-02-01', description: 'AMAZON OLD', amount: -20 },
    ]);
    addRule(db, '*AMAZON*', 'Shopping');
    const txns = getTransactions(db);
    const held = txns.find((t) => t.description === 'HELD VENDOR')!;
    addPendingCategorizationReview(db, held.id, 'Other', 0.5);
    initCategorizeTool(db);

    // limit 1 would pick the newest (held) row without the flag
    const raw = await categorizeTool.func({ limit: 1, skipPendingReview: true });
    const result = JSON.parse(raw as string);
    expect(result.data.totalUncategorized).toBe(1);
    expect(result.data.categorized).toBe(1);
    expect(result.data.stillUncategorized).toBe(1);
    expect(result.data.pendingReview).toBe(1);
    expect(llmSpy).not.toHaveBeenCalled();
  });

  test('skipPendingReview with only held transactions left reports the backlog', async () => {
    insertTransactions(db, [{ date: '2026-03-01', description: 'HELD VENDOR', amount: -50 }]);
    const [t] = getTransactions(db);
    addPendingCategorizationReview(db, t.id, 'Other', 0.5);
    initCategorizeTool(db);

    const result = JSON.parse((await categorizeTool.func({ skipPendingReview: true })) as string);
    expect(result.data.categorized).toBe(0);
    expect(result.data.stillUncategorized).toBe(1);
    expect(result.data.pendingReview).toBe(1);
    expect(result.data.message).toBe('No new transactions to categorize — 1 are waiting for your review in the Review tab.');
    expect(result.data.message).not.toContain('already categorized');
    expect(llmSpy).not.toHaveBeenCalled();
  });

  test('without skipPendingReview held transactions are retried and no pendingReview field is returned', async () => {
    insertTransactions(db, [{ date: '2026-03-01', description: 'HELD VENDOR', amount: -50 }]);
    const [t] = getTransactions(db);
    addPendingCategorizationReview(db, t.id, 'Other', 0.5);
    llmSpy.mockResolvedValue({
      response: { content: '', structured: { transactions: [{ id: t.id, category: 'Other', confidence: 0.95 }] } },
      metadata: {},
    });
    initCategorizeTool(db);

    const result = JSON.parse((await categorizeTool.func({})) as string);
    expect(result.data.categorized).toBe(1);
    expect(result.data.pendingReview).toBeUndefined();
  });

  test('LLM error is reported in errors array', async () => {
    insertTransactions(db, [
      { date: '2026-02-15', description: 'Mystery Store', amount: -50 },
    ]);
    initCategorizeTool(db);

    llmSpy.mockRejectedValue(new Error('LLM rate limited'));

    const raw = await categorizeTool.func({});
    const result = JSON.parse(raw as string);
    expect(result.data.errors).toBeDefined();
    expect(result.data.errors.length).toBeGreaterThan(0);
    expect(result.data.errors[0]).toContain('rate limited');
  });

  test('schema-rejected structured output reports the batch in errors and writes nothing', async () => {
    insertTransactions(db, [
      { date: '2026-02-15', description: 'Mystery Store', amount: -50 },
      { date: '2026-02-16', description: 'Unknown Vendor', amount: -30 },
    ]);
    initCategorizeTool(db);

    llmSpy.mockRejectedValue(
      new LlmValidationError(
        'LLM structured output failed schema validation after one repair attempt: transactions.0.confidence: Invalid input: expected number, received string',
        ['transactions.0.confidence: Invalid input: expected number, received string'],
        { content: '{"transactions":[{"id":1,"category":"Junk","confidence":"NaN?"}]}', toolCalls: [] },
      ),
    );

    const raw = await categorizeTool.func({});
    const result = JSON.parse(raw as string);

    // The rejected batch is reported through the existing errors channel…
    expect(result.data.errors).toBeDefined();
    expect(result.data.errors[0]).toContain('failed schema validation');
    expect(result.data.categorized).toBe(0);

    // …and the transactions are untouched: no category, no NaN confidence, no junk write.
    const txns = getTransactions(db);
    expect(txns).toHaveLength(2);
    for (const txn of txns) {
      expect(txn.category).toBeNull();
      expect(txn.category_confidence).toBeNull();
      expect(Number.isNaN(txn.category_confidence as number)).toBe(false);
    }
  });

  test('every batch asks for enough output tokens for its rows', async () => {
    insertTransactions(db, Array.from({ length: 3 }, (_, i) => ({ date: '2026-02-15', description: `Vendor ${i}`, amount: -10 })));
    initCategorizeTool(db);
    llmSpy.mockRejectedValue(new Error('boom'));
    await categorizeTool.func({});
    const opts = llmSpy.mock.calls[0][1] as { maxTokens?: number };
    // ~25 tokens per {"id","category","confidence"} row, plus the wrapper.
    expect(opts.maxTokens).toBeGreaterThanOrEqual(3 * 30);
  });

  test('local transformers models get small batches', async () => {
    ensureTestProfile();
    saveConfig({});
    setSetting('modelId', 'transformers:onnx-community/granite-4.0-micro-ONNX-web');
    setSetting('provider', 'transformers');
    try {
      insertTransactions(db, Array.from({ length: 25 }, (_, i) => ({ date: '2026-02-15', description: `Vendor ${i}`, amount: -10 })));
      initCategorizeTool(db);
      llmSpy.mockImplementation(async () => ({ response: { content: '', structured: { transactions: [] } }, metadata: {} }));
      await categorizeTool.func({});
      expect(llmSpy.mock.calls.length).toBe(3); // 10 + 10 + 5
    } finally {
      saveConfig({});
    }
  });

  test('stops after two consecutive failed batches instead of grinding through the rest', async () => {
    ensureTestProfile();
    saveConfig({});
    setSetting('modelId', 'transformers:onnx-community/granite-4.0-micro-ONNX-web');
    setSetting('provider', 'transformers');
    try {
      insertTransactions(db, Array.from({ length: 50 }, (_, i) => ({ date: '2026-02-15', description: `Vendor ${i}`, amount: -10 })));
      initCategorizeTool(db);
      llmSpy.mockRejectedValue(new Error('LLM structured output failed schema validation after one repair attempt'));
      const result = JSON.parse((await categorizeTool.func({})) as string);
      expect(llmSpy.mock.calls.length).toBe(2);
      expect(result.data.categorized).toBe(0);
      expect(result.data.message).toContain('Stopped after 2 failed batches in a row');
      expect(result.data.message).toContain('30 transactions were not attempted');
    } finally {
      saveConfig({});
    }
  });

  test('LLM model resolves the per-task pin at call time; reset restores the chat model', async () => {
    ensureTestProfile();
    saveConfig({});
    setSetting('modelId', 'gpt-5.2');
    setSetting('provider', 'openai');
    try {
      insertTransactions(db, [
        { date: '2026-02-15', description: 'Mystery Store', amount: -50 },
      ]);
      initCategorizeTool(db);
      const txns = getTransactions(db);
      llmSpy.mockResolvedValue({
        response: {
          content: '',
          structured: {
            transactions: [{ id: txns[0].id, category: 'Shopping', confidence: 0.9 }],
          },
        },
        metadata: {},
      });

      // Pin a different model to the task, run it: the very next call uses the pin.
      setTaskOverride('categorization', 'ollama:qwen3:0.6b');
      await categorizeTool.func({});
      let calls = llmSpy.mock.calls.filter(
        (call: unknown[]) => (call[1] as { callType?: string })?.callType === 'categorization',
      );
      expect(calls).toHaveLength(1);
      expect((calls[0][1] as { model?: string }).model).toBe('ollama:qwen3:0.6b');

      // Reset: the next run follows the chat model again (fresh uncategorized
      // txn so the LLM path actually runs).
      setTaskOverride('categorization', null);
      insertTransactions(db, [
        { date: '2026-02-16', description: 'Second Mystery', amount: -20 },
      ]);
      initCategorizeTool(db);
      const txns2 = getTransactions(db).filter((t) => t.category === null);
      llmSpy.mockResolvedValue({
        response: {
          content: '',
          structured: {
            transactions: [{ id: txns2[0].id, category: 'Other', confidence: 0.9 }],
          },
        },
        metadata: {},
      });
      await categorizeTool.func({});
      calls = llmSpy.mock.calls.filter(
        (call: unknown[]) => (call[1] as { callType?: string })?.callType === 'categorization',
      );
      expect(calls).toHaveLength(2);
      expect((calls[1][1] as { model?: string }).model).toBe(getConfiguredModel().model);
      expect((calls[1][1] as { model?: string }).model).toBe('gpt-5.2');
    } finally {
      saveConfig({});
    }
  });

  test('per-batch schema is narrowed only for local transformers models', async () => {
    insertTransactions(db, [
      { date: '2026-02-15', description: 'Mystery Store', amount: -50 },
      { date: '2026-02-16', description: 'Other Store', amount: -20 },
    ]);
    initCategorizeTool(db);
    const txns = getTransactions(db);
    llmSpy.mockResolvedValue({ response: { content: '', structured: { transactions: [{ id: txns[0].id, category: 'Shopping', confidence: 0.1 }] } }, metadata: {} });
    const schemaOf = () => (llmSpy.mock.calls.at(-1)![1] as { outputSchema: import('zod').ZodType }).outputSchema;
    const check = (schema: import('zod').ZodType) => (id: number, category: string) =>
      schema.safeParse({ transactions: [{ id, category, confidence: 0.9 }] }).success;

    // Providers that do not enforce the schema keep a loose one, so a near-miss
    // row falls back to 'Other' instead of failing the whole batch.
    await categorizeTool.func({});
    const loose = check(schemaOf());
    expect(loose(txns[0].id, 'Shopping')).toBe(true);
    expect(loose(txns[0].id + 9999, 'Totally Made Up')).toBe(true);

    ensureTestProfile();
    saveConfig({});
    setSetting('modelId', 'transformers:onnx-community/granite-4.0-micro-ONNX-web');
    setSetting('provider', 'transformers');
    try {
      await categorizeTool.func({});
      const schema = schemaOf();
      const ok = check(schema);
      expect(ok(txns[0].id, 'Shopping')).toBe(true);
      expect(ok(txns[0].id + 9999, 'Shopping')).toBe(false);
      expect(ok(txns[0].id, 'Totally Made Up')).toBe(false);
      expect(schema.safeParse({ transactions: [] }).success).toBe(false);
    } finally {
      saveConfig({});
    }
  });

  test('an id outside the batch is never written, whatever the provider enforced', async () => {
    insertTransactions(db, [{ date: '2026-02-15', description: 'Mystery Store', amount: -50 }]);
    initCategorizeTool(db);
    const txns = getTransactions(db);
    const strayId = txns[0].id + 5000;
    llmSpy.mockResolvedValue({
      response: { content: '', structured: { transactions: [{ id: strayId, category: 'Shopping', confidence: 0.9 }] } },
      metadata: {},
    });
    const result = JSON.parse((await categorizeTool.func({})) as string);
    expect(result.data.categorized).toBe(0);
    expect(result.data.errors[0]).toContain(`ignored id ${strayId}`);
    expect(getTransactions(db)[0].category).toBeNull();
  });
});


describe('categorize tool: concurrent batches (#202)', () => {
  let db: Database;
  let llmSpy: ReturnType<typeof spyOn>;

  /** Ids the prompt offered, in order. */
  const promptIds = (prompt: string) => [...prompt.matchAll(/"id": (\d+)/g)].map((m) => Number(m[1]));
  const answerAll = (prompt: string, confidence = 0.9) => ({
    response: { content: '', structured: { transactions: promptIds(prompt).map((id) => ({ id, category: 'Shopping', confidence })) } },
    metadata: {},
  });
  /** A gate the mock awaits, so the test decides when each batch's answer lands. */
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  };
  const seed = (n: number) => {
    insertTransactions(db, Array.from({ length: n }, (_, i) => ({ date: '2026-02-15', description: `Vendor ${i}`, amount: -10 })));
    initCategorizeTool(db);
  };

  beforeEach(() => {
    ensureTestProfile();
    saveConfig({});
    setSetting('modelId', 'gpt-5.2');
    setSetting('provider', 'openai');
    db = createTestDb();
    llmSpy = spyOn(llmModule, 'callLlm');
  });

  afterEach(() => {
    llmSpy.mockRestore();
    saveConfig({});
  });

  test('a cloud provider runs up to 4 batches at once by default and categorizes every row', async () => {
    seed(300); // 6 batches of 50
    let inFlight = 0;
    let peak = 0;
    llmSpy.mockImplementation(async (prompt: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return answerAll(prompt);
    });
    const result = JSON.parse((await categorizeTool.func({})) as string);
    expect(llmSpy.mock.calls.length).toBe(6);
    expect(peak).toBe(4);
    expect(result.data.categorized).toBe(300);
    expect(getTransactions(db).every((t) => t.category === 'Shopping')).toBe(true);
  });

  test('the categorizationConcurrency setting is honoured and clamped to 1–8', async () => {
    expect(getCategorizationConcurrency(false)).toBe(4);
    expect(getCategorizationConcurrency(true)).toBe(1);
    setSetting(CATEGORIZATION_CONCURRENCY_KEY, 2);
    expect(getCategorizationConcurrency(false)).toBe(2);
    expect(getCategorizationConcurrency(true)).toBe(2);
    setSetting(CATEGORIZATION_CONCURRENCY_KEY, 0);
    expect(getCategorizationConcurrency(false)).toBe(1);
    setSetting(CATEGORIZATION_CONCURRENCY_KEY, 64);
    expect(getCategorizationConcurrency(false)).toBe(8);
    setSetting(CATEGORIZATION_CONCURRENCY_KEY, 'lots');
    expect(getCategorizationConcurrency(false)).toBe(4);
    expect(getCategorizationConcurrency(true)).toBe(1);

    setSetting(CATEGORIZATION_CONCURRENCY_KEY, 1);
    seed(150);
    let inFlight = 0;
    let peak = 0;
    llmSpy.mockImplementation(async (prompt: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return answerAll(prompt);
    });
    await categorizeTool.func({});
    expect(peak).toBe(1);
  });

  test('local Ollama runs one batch at a time unless the user opts in', async () => {
    setSetting('modelId', 'ollama:gemma4:12b');
    setSetting('provider', 'ollama');
    const peakFor = async () => {
      db = createTestDb();
      seed(200);
      let inFlight = 0;
      let peak = 0;
      llmSpy.mockImplementation(async (prompt: string) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight--;
        return answerAll(prompt);
      });
      await categorizeTool.func({});
      return peak;
    };
    expect(await peakFor()).toBe(1);
    // Opted in (with OLLAMA_NUM_PARALLEL raised on the server): fans out.
    setSetting(CATEGORIZATION_CONCURRENCY_KEY, 4);
    expect(await peakFor()).toBe(4);
  });

  test('a local transformers model stays at one batch at a time whatever the setting', async () => {
    setSetting('modelId', 'transformers:onnx-community/granite-4.0-micro-ONNX-web');
    setSetting('provider', 'transformers');
    setSetting(CATEGORIZATION_CONCURRENCY_KEY, 8);
    seed(40);
    let inFlight = 0;
    let peak = 0;
    llmSpy.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return { response: { content: '', structured: { transactions: [] } }, metadata: {} };
    });
    await categorizeTool.func({});
    expect(llmSpy.mock.calls.length).toBe(4);
    expect(peak).toBe(1);
  });

  test('batches answering out of order: errors stay in batch order, progress stays monotonic', async () => {
    seed(200); // 4 batches, all in flight together
    const gates = [deferred(), deferred(), deferred(), deferred()];
    let call = 0;
    llmSpy.mockImplementation(async (prompt: string) => {
      const n = call++;
      await gates[n].promise;
      if (n === 1 || n === 3) throw new Error(`boom ${n + 1}`);
      return answerAll(prompt);
    });
    const progress: { done: number; batch: number }[] = [];
    const run = categorizeTool.func({}, { onProgress: (p: { done: number; batch: number }) => progress.push(p) } as never);
    // Land the answers last-to-first.
    for (const g of [...gates].reverse()) {
      g.resolve();
      await new Promise((r) => setTimeout(r, 1));
    }
    const result = JSON.parse((await run) as string);
    expect(result.data.categorized).toBe(100);
    expect(result.data.errors).toEqual(['Batch 2: boom 2', 'Batch 4: boom 4']);
    // Two failures arrived, but a success landed between them: no stop.
    expect(result.data.notAttempted).toBeUndefined();
    const dones = progress.map((p) => p.done);
    expect(dones).toEqual([...dones].sort((a, b) => a - b));
    expect(progress.at(-1)).toMatchObject({ done: 200, batch: 4 });
  });

  test('two failures in a row stop new batches; rows never started are reported', async () => {
    setSetting(CATEGORIZATION_CONCURRENCY_KEY, 2);
    seed(500); // 10 batches
    llmSpy.mockRejectedValue(new Error('model unavailable'));
    const result = JSON.parse((await categorizeTool.func({})) as string);
    // Both workers start one batch each; both fail; neither starts another.
    expect(llmSpy.mock.calls.length).toBe(2);
    expect(result.data.notAttempted).toBe(400);
    expect(result.data.message).toContain('400 transactions were not attempted');
  });

  test('a cancel stops new batches and nothing in flight writes, even after the run settles', async () => {
    seed(400); // 8 batches
    const controller = new AbortController();
    const gate = deferred();
    llmSpy.mockImplementation(async (prompt: string) => {
      await gate.promise;
      return answerAll(prompt);
    });
    const run = categorizeTool.func({}, { signal: controller.signal } as never);
    await new Promise((r) => setTimeout(r, 1));
    expect(llmSpy.mock.calls.length).toBe(4);
    controller.abort();
    gate.resolve(); // the 4 in-flight batches answer after the cancel
    await expect(run).rejects.toThrow('Categorization cancelled');
    expect(llmSpy.mock.calls.length).toBe(4);
    expect(getTransactions(db).every((t) => t.category === null)).toBe(true);
  });
});
