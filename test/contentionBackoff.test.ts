import { okAsync } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_RUN_EFFECTS_ATTEMPTS,
  runEffects,
  runEffectsSequence,
  VersionConflict,
  type ApplierRegistry,
  type EngineContext,
} from '../src/engine.js';
import { PersistOp, type Persistable } from '../src/persistable.js';

const BUSY = new Error('database is locked');
const FIRST_PAUSE_MS = 100;
const SECOND_PAUSE_MS = 200;
const SCHEDULE = [FIRST_PAUSE_MS, SECOND_PAUSE_MS] as const;

type Step = 'busy' | 'conflict' | 'ok';

// Each transaction consumes one scripted step; past the script's end it keeps repeating the last one.
const makeHarness = (script: readonly Step[], contentionBackoffMs?: readonly number[]) => {
  const remaining = [...script];
  const nextStep = (): Step => (remaining.length > 1 ? remaining.shift()! : remaining[0]!);
  const ctx: EngineContext<null, string> = {
    runner: { runInTransaction: (work) => work(null) },
    isTransientContention: (cause) => cause === BUSY,
    conflictError: () => 'conflict',
    ...(contentionBackoffMs && { contentionBackoffMs }),
  };
  const registry: ApplierRegistry<null> = {
    thing: {
      insert: async () => {
        const step = nextStep();
        if (step === 'busy') throw BUSY;
        if (step === 'conflict') throw new VersionConflict();
        return { applied: true };
      },
      update: async () => ({ applied: true }),
      delete: async () => ({ applied: true }),
    },
  };
  const flow = vi.fn(() => okAsync({ persist: [insertThing], response: 'done' }));
  return { ctx, registry, flow };
};

const insertThing: Persistable = { op: PersistOp.enum.insert, entity: 'thing', model: {} };

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('contention backoff', () => {
  it('re-runs the flow only after each pause, and succeeds once contention clears', async () => {
    const { ctx, registry, flow } = makeHarness(['busy', 'busy', 'ok'], SCHEDULE);

    const result = runEffects(ctx, registry, flow);
    await vi.advanceTimersByTimeAsync(0);
    expect(flow).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(FIRST_PAUSE_MS - 1);
    expect(flow).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(flow).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(SECOND_PAUSE_MS - 1);
    expect(flow).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    expect((await result)._unsafeUnwrap()).toBe('done');
    expect(flow).toHaveBeenCalledTimes(3);
  });

  it('yields conflictError once the schedule is spent', async () => {
    const { ctx, registry, flow } = makeHarness(['busy'], SCHEDULE);

    const result = runEffects(ctx, registry, flow);
    await vi.advanceTimersByTimeAsync(FIRST_PAUSE_MS + SECOND_PAUSE_MS);

    expect((await result)._unsafeUnwrapErr()).toBe('conflict');
    expect(flow).toHaveBeenCalledTimes(SCHEDULE.length + 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('yields conflictError at once for an empty schedule', async () => {
    const { ctx, registry, flow } = makeHarness(['busy'], []);

    const result = await runEffects(ctx, registry, flow);

    expect(result._unsafeUnwrapErr()).toBe('conflict');
    expect(flow).toHaveBeenCalledTimes(1);
  });

  it('retries contention immediately within MAX_RUN_EFFECTS_ATTEMPTS when no schedule is given', async () => {
    const { ctx, registry, flow } = makeHarness(['busy']);

    const result = await runEffects(ctx, registry, flow);

    expect(result._unsafeUnwrapErr()).toBe('conflict');
    expect(flow).toHaveBeenCalledTimes(MAX_RUN_EFFECTS_ATTEMPTS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries a version conflict immediately, without a pause or touching the schedule', async () => {
    const { ctx, registry, flow } = makeHarness(['conflict', 'conflict', 'ok'], SCHEDULE);

    const result = await runEffects(ctx, registry, flow);

    expect(result._unsafeUnwrap()).toBe('done');
    expect(flow).toHaveBeenCalledTimes(MAX_RUN_EFFECTS_ATTEMPTS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('yields conflictError after MAX_RUN_EFFECTS_ATTEMPTS version conflicts, leaving the schedule unspent', async () => {
    const { ctx, registry, flow } = makeHarness(['conflict'], SCHEDULE);

    const result = await runEffects(ctx, registry, flow);

    expect(result._unsafeUnwrapErr()).toBe('conflict');
    expect(flow).toHaveBeenCalledTimes(MAX_RUN_EFFECTS_ATTEMPTS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps both budgets when causes alternate', async () => {
    const { ctx, registry, flow } = makeHarness(['conflict', 'busy', 'conflict', 'ok'], [FIRST_PAUSE_MS]);

    const result = runEffects(ctx, registry, flow);
    await vi.advanceTimersByTimeAsync(FIRST_PAUSE_MS);

    expect((await result)._unsafeUnwrap()).toBe('done');
    expect(flow).toHaveBeenCalledTimes(4);
  });

  it('spends the conflict budget on conflicts only, not on the pauses taken before them', async () => {
    const { ctx, registry, flow } = makeHarness(['busy', 'busy', 'conflict', 'conflict', 'conflict'], SCHEDULE);

    const result = runEffects(ctx, registry, flow);
    await vi.advanceTimersByTimeAsync(FIRST_PAUSE_MS + SECOND_PAUSE_MS);

    expect((await result)._unsafeUnwrapErr()).toBe('conflict');
    expect(flow).toHaveBeenCalledTimes(SCHEDULE.length + MAX_RUN_EFFECTS_ATTEMPTS);
  });

  it('applies the same semantics to each unit of runEffectsSequence', async () => {
    const { ctx, registry, flow } = makeHarness(['busy', 'ok', 'busy'], [FIRST_PAUSE_MS]);

    const results = runEffectsSequence(ctx, registry, [1, 2], () => flow);
    await vi.advanceTimersByTimeAsync(0);
    expect(flow).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FIRST_PAUSE_MS);
    await vi.advanceTimersByTimeAsync(FIRST_PAUSE_MS);

    expect((await results).map((r) => r.match((value) => value, (error) => error))).toEqual(['done', 'conflict']);
    expect(flow).toHaveBeenCalledTimes(4);
  });

  it('keeps the old behavior in runEffectsSequence without a schedule', async () => {
    const { ctx, registry, flow } = makeHarness(['busy']);

    const results = await runEffectsSequence(ctx, registry, [1], () => flow);

    expect(results[0]!._unsafeUnwrapErr()).toBe('conflict');
    expect(flow).toHaveBeenCalledTimes(MAX_RUN_EFFECTS_ATTEMPTS);
  });
});
