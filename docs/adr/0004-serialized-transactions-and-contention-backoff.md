# ADR 0004: Serialize a runner's transactions and pause asynchronously between contention retries

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

A single-writer store makes a second writer wait for the first. The wait can
happen in two places:

- **Inside the driver**, as a lock timeout. With a synchronous driver the wait blocks the event loop, so a lock held
  by another transaction of the *same* process cannot be released while the process waits for it: the process
  freezes for the whole timeout, and everything else it serves freezes with it.
- **In the engine**, as a retry. `runEffects` retried transient contention immediately, three times in total, which
  spends the whole budget in microseconds against a lock that needs milliseconds to clear, and returns the conflict
  error for writes that would have landed a moment later.

Concurrent write transactions inside one process gain nothing on such a store, and across processes the contention
is real and must resolve without freezing either one.

## Decision

1. **`serializeTransactions(runner)`** decorates a `TransactionRunner` so its `runInTransaction` calls run one after
   another, in arrival order, through an asynchronous queue (a promise chain, never a busy wait). A run that rejects
   or throws releases the next one and still reaches its own caller. It is generic: it knows nothing of any store.
2. **`EngineContext.contentionBackoffMs`**, an optional schedule of pauses in milliseconds. When an attempt fails
   with transient contention, the engine waits the schedule's next pause with a timer, outside any transaction and
   with the event loop free, then re-runs the flow. The schedule's length bounds those retries.
3. **Separate budgets.** A `VersionConflict` keeps its immediate retry within `MAX_RUN_EFFECTS_ATTEMPTS`. A conflict
   never consumes a pause and a pause never consumes a conflict attempt. Spending either budget yields
   `conflictError()`. `runEffectsSequence` shares the same attempt, so it has the same semantics.
4. **Opt-in.** Without `contentionBackoffMs`, contention retries immediately within `MAX_RUN_EFFECTS_ATTEMPTS`
   exactly as before.

## Consequences

- Additive: a new export and an optional field, so semver-minor.
- The driver must be configured to fail at once on a held lock (no lock timeout). The pause starts only after the
  driver rejects, so a driver that blocks while waiting still freezes the process on every attempt.
- With the runner serialized and the driver told never to wait for a lock, the only contention left is with other
  processes, and the schedule waits for it without blocking anyone.
- Only transactions that go through the decorated runner are queued. A write that bypasses it would fail at once on a
  held lock instead of waiting its turn; reads need not go through it.
- A transaction must never start another through the same serialized runner: the inner one would queue behind the
  outer one forever.
- The total wait before a contention failure surfaces is the sum of the schedule; the consumer picks it. The pause
  is a plain delay, with no jitter.
- A pending pause holds the retrying call open, and its timer keeps the process alive until it fires.

## Alternatives considered

- **A lock timeout in the driver.** The smallest change, but every wait freezes the process for as long as the other
  writer takes.
- **Serializing in each consumer.** Works, but the queue knows nothing store-specific, so it belongs next to
  `TransactionRunner` rather than being rewritten per consumer.
- **A fixed number of immediate retries.** What the engine did; too short a window to outlast a held lock.
