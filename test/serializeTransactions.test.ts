import { describe, expect, it } from 'vitest';
import { serializeTransactions, type TransactionRunner } from '../src/engine.js';

type Deferred = { promise: Promise<void>; release: () => void };

const defer = (): Deferred => {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

// A runner that only opens and closes a unit of work, recording the order of enters and exits.
const makeRecordingRunner = () => {
  const events: string[] = [];
  const runner: TransactionRunner<string> = {
    runInTransaction: async (work) => {
      events.push('enter');
      try {
        return await work('tx');
      } finally {
        events.push('exit');
      }
    },
  };
  return { runner, events };
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('serializeTransactions', () => {
  it('never lets two runs overlap', async () => {
    const { runner, events } = makeRecordingRunner();
    const serialized = serializeTransactions(runner);
    const gate = defer();

    const first = serialized.runInTransaction(() => gate.promise);
    const second = serialized.runInTransaction(async () => undefined);
    await flush();

    expect(events).toEqual(['enter']);

    gate.release();
    await Promise.all([first, second]);

    expect(events).toEqual(['enter', 'exit', 'enter', 'exit']);
  });

  it('keeps arrival order', async () => {
    const { runner } = makeRecordingRunner();
    const serialized = serializeTransactions(runner);
    const finished: number[] = [];
    const gate = defer();
    const run = (n: number, wait: Promise<void>) =>
      serialized.runInTransaction(async () => {
        await wait;
        finished.push(n);
      });

    const runs = [run(1, gate.promise), run(2, Promise.resolve()), run(3, Promise.resolve())];
    await flush();
    gate.release();
    await Promise.all(runs);

    expect(finished).toEqual([1, 2, 3]);
  });

  it('frees the next run when one rejects, and the rejection reaches only its own caller', async () => {
    const { runner } = makeRecordingRunner();
    const serialized = serializeTransactions(runner);
    const failure = new Error('rolled back');

    const failing = serialized.runInTransaction(async () => {
      throw failure;
    });
    const following = serialized.runInTransaction(async () => 'next');

    await expect(failing).rejects.toBe(failure);
    await expect(following).resolves.toBe('next');
  });

  it('frees the next run when the underlying runner throws synchronously', async () => {
    const failure = new Error('could not open');
    const opens = ['fails', 'works'];
    const serialized = serializeTransactions<string>({
      runInTransaction: (work) => {
        if (opens.shift() === 'fails') throw failure;
        return work('tx');
      },
    });

    const failing = serialized.runInTransaction(async () => 'never');
    const following = serialized.runInTransaction(async (tx) => tx);

    await expect(failing).rejects.toBe(failure);
    await expect(following).resolves.toBe('tx');
  });

  it('returns each run its own result', async () => {
    const { runner } = makeRecordingRunner();
    const serialized = serializeTransactions(runner);

    const results = await Promise.all([
      serialized.runInTransaction(async (tx) => `a:${tx}`),
      serialized.runInTransaction(async () => 2),
    ]);

    expect(results).toEqual(['a:tx', 2]);
  });
});
