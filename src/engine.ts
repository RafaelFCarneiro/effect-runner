import { errAsync, okAsync, type Result, ResultAsync } from 'neverthrow';
import * as R from 'remeda';
import { z } from 'zod';
import { runIsolated } from './isolate.js';
import { PersistOp, type FlowOutcome, type Persistable, type PersistOutcome } from './persistable.js';

/** Post-commit hook: receives the entity tags a committed batch changed; skipped when nothing was applied. */
export type PublishChange = (entities: readonly string[]) => void;

// Optional for callers, so `publish` defaults to this no-op.
const noopPublish: PublishChange = () => {};

// Total attempts per flow; exported so tests assert the policy, not a duplicated literal.
export const MAX_RUN_EFFECTS_ATTEMPTS = 3;

/** Opens a unit of work, commits on success, rolls back on throw. `TTx` is an opaque transaction handle. */
export type TransactionRunner<TTx> = {
  runInTransaction: <T>(work: (tx: TTx) => Promise<T>) => Promise<T>;
};

const ignoreSettled = (): void => {};

/**
 * Decorates a runner so its transactions run one at a time, in arrival order, queued asynchronously. A run that
 * rejects or throws frees its place and still rejects to its own caller. For a store with one writer at a time,
 * where waiting on a lock inside a synchronous driver would block the very work that must release it. A transaction
 * must never start another through the same serialized runner: the inner one would queue behind the outer forever.
 */
export const serializeTransactions = <TTx>(runner: TransactionRunner<TTx>): TransactionRunner<TTx> => {
  // The tail settles whether the previous run succeeded or not, so one failure never stalls the queue.
  let tail: Promise<void> = Promise.resolve();
  return {
    runInTransaction: <T>(work: (tx: TTx) => Promise<T>): Promise<T> => {
      const run = tail.then(() => runner.runInTransaction(work));
      tail = run.then(ignoreSettled, ignoreSettled);
      return run;
    },
  };
};

/** Classifies a thrown failure as retryable transient contention (e.g. a busy lock) vs a genuine error. */
export type IsTransientContention = (cause: unknown) => boolean;

/** The adapter port plus `conflictError`, so the engine returns the consumer's own error type `E`. */
export type EngineContext<TTx, E> = {
  runner: TransactionRunner<TTx>;
  isTransientContention: IsTransientContention;
  conflictError: () => E;
  /**
   * Pauses (ms) taken, one per retry, after an attempt fails with transient contention: the engine waits outside any
   * transaction with the event loop free, then re-runs the flow. Its length bounds those retries, separately from
   * `MAX_RUN_EFFECTS_ATTEMPTS`, which then bounds only version conflicts. Absent, contention retries immediately
   * within `MAX_RUN_EFFECTS_ATTEMPTS`, like a version conflict. An empty schedule means no contention retries.
   */
  contentionBackoffMs?: readonly number[];
  /** Receives a failure (throw or async rejection) from `publish`; a committed write is never failed by its notification. */
  onPublishError?: (cause: unknown) => void;
};

/** An applier never states its own entity tag; the engine stamps it from the `Persistable`. */
type ApplierOutcome = Omit<PersistOutcome, 'entity'>;

/** Mechanical per-entity writes over `tx`; `model` is already row-shaped, hence `unknown`. */
export type EntityApplier<TTx> = {
  insert: (tx: TTx, model: unknown, idempotencyKey?: string) => Promise<ApplierOutcome>;
  update: (tx: TTx, model: unknown) => Promise<ApplierOutcome>;
  delete: (tx: TTx, id: string, version: number) => Promise<ApplierOutcome>;
  /** Read-only: `applied: false` when the row is no longer at `version`. Required only for entities a flow checks.
   *  Must hold the row against concurrent change until commit (e.g. a row lock, or a serializable transaction whose
   *  serialization failures `isTransientContention` classifies as retryable); a bare read leaves write skew open. */
  check?: (tx: TTx, id: string, version: number) => Promise<ApplierOutcome>;
};

/** Entity tag → applier. Adding an entity is registration, never a new engine branch. */
export type ApplierRegistry<TTx> = Record<string, EntityApplier<TTx>>;

/** Optional post-write projection populating `PersistOutcome.read`, given the id of the row that persisted.
 *  The one sanctioned entity-supplied read inside the unit of work (see `docs/architecture.md`). */
export type ReadBack<TTx> = (tx: TTx, id: string) => Promise<unknown>;

/** Rolls back the batch and re-runs the flow. Exported so an applier can raise it for its own conflicts. */
export class VersionConflict extends Error {}

/** Classifies a failure as another writer winning (a unique or FK race), so the flow re-runs and gives its ordinary answer. */
export type IsConflict = (cause: unknown) => boolean;

const rethrowAsConflict = async <T>(isConflict: IsConflict, work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (cause) {
    throw isConflict(cause) ? new VersionConflict(undefined, { cause }) : cause;
  }
};

const forwardCheck = <TTx>(applier: EntityApplier<TTx>): EntityApplier<TTx>['check'] => {
  const { check } = applier;
  return check && ((tx, id, version) => check.call(applier, tx, id, version));
};

/**
 * Wraps an applier's `insert`, `update` and `delete` so a failure `isConflict` matches raises `VersionConflict`
 * (keeping the original as `cause`); any other failure rethrows untouched. `check` only reads, so it passes through.
 */
// Curried rather than purried: a factory built once and applied to many appliers, never used in a pipe.
export const raiseConflictWhen =
  (isConflict: IsConflict) =>
  <TTx>(applier: EntityApplier<TTx>): EntityApplier<TTx> => ({
    // Forwarded member by member: a spread would drop a class-based applier's prototype methods.
    insert: (tx, model, idempotencyKey) =>
      rethrowAsConflict(isConflict, () => applier.insert(tx, model, idempotencyKey)),
    update: (tx, model) => rethrowAsConflict(isConflict, () => applier.update(tx, model)),
    delete: (tx, id, version) => rethrowAsConflict(isConflict, () => applier.delete(tx, id, version)),
    check: forwardCheck(applier),
  });

const resolveApplier = <TTx>(registry: ApplierRegistry<TTx>, entity: string): EntityApplier<TTx> => {
  const applier = registry[entity];
  if (!applier) throw new Error(`runEffects: no applier registered for entity "${entity}"`);
  return applier;
};

type CheckPersistable = Extract<Persistable, { op: typeof PersistOp.enum.check }>;

// A check writes nothing, so it yields no PersistOutcome and never reaches the published change set.
const verifyRead = async <TTx>(tx: TTx, registry: ApplierRegistry<TTx>, p: CheckPersistable): Promise<void> => {
  const applier = resolveApplier(registry, p.entity);
  if (!applier.check) throw new Error(`runEffects: applier for entity "${p.entity}" does not implement check`);
  const outcome = await applier.check(tx, p.id, p.version);
  if (!outcome.applied) throw new VersionConflict();
};

const applyPersistable = async <TTx>(
  tx: TTx,
  registry: ApplierRegistry<TTx>,
  p: Exclude<Persistable, CheckPersistable>,
): Promise<PersistOutcome> => {
  const applier = resolveApplier(registry, p.entity);
  const outcome = await (async (): Promise<ApplierOutcome> => {
    switch (p.op) {
      case PersistOp.enum.insert:
        // An idempotent-duplicate no-op reports `applied: false` — inserts never retry here.
        return applier.insert(tx, p.model, p.idempotencyKey);
      case PersistOp.enum.update: {
        const updateOutcome = await applier.update(tx, p.model);
        if (!updateOutcome.applied) throw new VersionConflict();
        return updateOutcome;
      }
      case PersistOp.enum.delete: {
        const deleteOutcome = await applier.delete(tx, p.id, p.version);
        if (!deleteOutcome.applied) throw new VersionConflict();
        return deleteOutcome;
      }
      default: {
        const _exhaustive: never = p;
        throw new Error(`runEffects: unhandled persistable op ${JSON.stringify(_exhaustive)}`);
      }
    }
  })();
  return { ...outcome, entity: p.entity };
};

/** A `VersionConflict` or adapter-classified transient contention retries; anything else propagates. */
export const isRetryable = (cause: unknown, isTransientContention: IsTransientContention): boolean =>
  toRetryStatus(cause, isTransientContention) !== undefined;

/** Why a batch did not apply: another writer won (`conflict`) or the store was momentarily busy (`contention`). */
const ApplyStatus = z.enum(['applied', 'conflict', 'contention']);

type ApplyResult =
  | { status: typeof ApplyStatus.enum.applied; outcomes: PersistOutcome[] }
  | { status: typeof ApplyStatus.enum.conflict | typeof ApplyStatus.enum.contention };

const toRetryStatus = (cause: unknown, isTransientContention: IsTransientContention): ApplyResult | undefined => {
  if (cause instanceof VersionConflict) return { status: ApplyStatus.enum.conflict };
  return isTransientContention(cause) ? { status: ApplyStatus.enum.contention } : undefined;
};

/** Applies the batch in one transaction; any status but `applied` means rolled back and retryable.
 *  An empty batch skips the transaction. */
const applyBatch = async <TTx>(
  runner: TransactionRunner<TTx>,
  isTransientContention: IsTransientContention,
  registry: ApplierRegistry<TTx>,
  persist: Persistable[],
): Promise<ApplyResult> => {
  if (persist.length === 0) return { status: ApplyStatus.enum.applied, outcomes: [] };

  const outcomes: PersistOutcome[] = [];
  try {
    await runner.runInTransaction(async (tx) => {
      for (const p of persist) {
        if (p.op === PersistOp.enum.check) await verifyRead(tx, registry, p);
        else outcomes.push(await applyPersistable(tx, registry, p));
      }
    });
    return { status: ApplyStatus.enum.applied, outcomes };
  } catch (cause) {
    const retry = toRetryStatus(cause, isTransientContention);
    if (retry) return retry;
    throw cause;
  }
};

type Flow<T, E> = () => ResultAsync<FlowOutcome<T>, E>;

/** Plain response, or the function an idempotency-aware flow supplied, given the outcomes. */
const resolveResponse = <T>(response: T | ((outcomes: PersistOutcome[]) => T), outcomes: PersistOutcome[]): T =>
  typeof response === 'function' ? (response as (o: PersistOutcome[]) => T)(outcomes) : response;

/** Publishes the deduped tags of outcomes that actually wrote; idempotent duplicates publish nothing.
 *  Runs after commit, so a throwing or rejecting `publish` is routed to `onPublishError` instead of failing the write. */
const publishChangedEntities = <TTx, E>(
  ctx: EngineContext<TTx, E>,
  outcomes: PersistOutcome[],
  publish: PublishChange,
): void => {
  const entities = R.pipe(
    outcomes,
    R.filter((o) => o.applied),
    R.map((o) => o.entity),
    R.unique(),
  );
  if (entities.length === 0) return;
  runIsolated(() => publish(entities), ctx.onPublishError);
};

/** Retries left: immediate attempts (version conflicts, and contention without a schedule) and scheduled pauses. */
type RetryBudget = { attemptsLeft: number; pausesLeft: readonly number[] };

type Retry = { budget: RetryBudget; pauseMs?: number };

const initialBudget = <TTx, E>(ctx: EngineContext<TTx, E>): RetryBudget => ({
  attemptsLeft: MAX_RUN_EFFECTS_ATTEMPTS,
  pausesLeft: ctx.contentionBackoffMs ?? [],
});

/** The next retry, or `undefined` once the budget for this failure's cause is spent. */
const planRetry = (
  isScheduled: boolean,
  budget: RetryBudget,
  status: typeof ApplyStatus.enum.conflict | typeof ApplyStatus.enum.contention,
): Retry | undefined => {
  if (isScheduled && status === ApplyStatus.enum.contention) {
    const [pauseMs, ...pausesLeft] = budget.pausesLeft;
    return pauseMs === undefined ? undefined : { budget: { ...budget, pausesLeft }, pauseMs };
  }
  return budget.attemptsLeft <= 1 ? undefined : { budget: { ...budget, attemptsLeft: budget.attemptsLeft - 1 } };
};

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const attempt = <T, E, TTx>(
  ctx: EngineContext<TTx, E>,
  registry: ApplierRegistry<TTx>,
  flow: Flow<T, E>,
  budget: RetryBudget,
  publish: PublishChange,
): ResultAsync<T, E> =>
  flow().andThen(({ persist, response }) =>
    ResultAsync.fromSafePromise(
      applyBatch(ctx.runner, ctx.isTransientContention, registry, persist),
    ).andThen((result) => {
      if (result.status === ApplyStatus.enum.applied) {
        publishChangedEntities(ctx, result.outcomes, publish);
        return okAsync(resolveResponse(response, result.outcomes));
      }
      const retry = planRetry(ctx.contentionBackoffMs !== undefined, budget, result.status);
      if (!retry) return errAsync<T, E>(ctx.conflictError());
      const rerun = (): ResultAsync<T, E> => attempt(ctx, registry, flow, retry.budget, publish);
      return retry.pauseMs === undefined ? rerun() : ResultAsync.fromSafePromise(pause(retry.pauseMs)).andThen(rerun);
    }),
  );

/**
 * Runs `flow`, applies its `persist` batch atomically via the registry's appliers, and returns its response.
 * A version conflict rolls back and re-runs `flow` up to `MAX_RUN_EFFECTS_ATTEMPTS` times in
 * total, then yields `ctx.conflictError()`; transient contention does the same, unless `ctx.contentionBackoffMs` is
 * set, in which case it re-runs after each of those pauses and yields the error once they are spent.
 * `publish` fires after a commit that applied at least one write, not for empty or all-duplicate batches.
 */
export const runEffects = <T, E, TTx>(
  ctx: EngineContext<TTx, E>,
  registry: ApplierRegistry<TTx>,
  flow: Flow<T, E>,
  publish: PublishChange = noopPublish,
): ResultAsync<T, E> => attempt(ctx, registry, flow, initialBudget(ctx), publish);

/** One unit's result: its response, or the error it failed with. */
export type SequenceOutcome<T, E> = Result<T, E>;

/**
 * Applies independent units in order, each with its own transaction and retry (same semantics as `runEffects`).
 * `flowFor(item)` runs only after earlier units settle, so each sees the previous unit's commits. A unit's
 * error is recorded and the loop continues (partial success); an unexpected throw still propagates.
 */
export const runEffectsSequence = async <I, T, E, TTx>(
  ctx: EngineContext<TTx, E>,
  registry: ApplierRegistry<TTx>,
  items: readonly I[],
  flowFor: (item: I) => Flow<T, E>,
  publish: PublishChange = noopPublish,
): Promise<SequenceOutcome<T, E>[]> => {
  const outcomes: SequenceOutcome<T, E>[] = [];
  for (const item of items) {
    outcomes.push(await attempt(ctx, registry, flowFor(item), initialBudget(ctx), publish));
  }
  return outcomes;
};
