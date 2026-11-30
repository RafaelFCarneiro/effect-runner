# @rfc0/effect-runner

A small, **database-agnostic** effect runner for the functional-core / imperative-shell pattern.

Your domain **decides** a write and returns it as **data** — a batch of `Persistable`s (`insert` / `update` /
`delete` / `check`, each carrying an entity tag + model) plus the response the caller should get. The **shell** —
`runEffects` — applies that batch inside one transaction, with optimistic-concurrency version guards, optional
idempotency, and automatic retry on version conflicts and transient contention. The engine never touches a
database itself: you plug in a tiny **adapter port** for your store (libSQL/SQLite, Postgres, anything).

Pairs naturally with [neverthrow](https://github.com/supermacro/neverthrow) (Result) and
[zod](https://github.com/colinhacks/zod) (the version-token schema helper); `zod` is a peer dependency.

**Requirements:** Node 20+, `zod` 4.6.6+, and TypeScript 5.8+ for the types.

## Install

```bash
npm install @rfc0/effect-runner zod neverthrow
```

## The contract (what your domain returns)

```ts
import { PersistOp, type FlowOutcome } from '@rfc0/effect-runner';
import { okAsync, type ResultAsync } from 'neverthrow';

// A flow returns the writes as data + the response — it performs no I/O.
const createThing = (input: Input): ResultAsync<FlowOutcome<Thing>, MyError> =>
  okAsync({
    persist: [{ op: PersistOp.enum.insert, entity: 'thing', model: thing, idempotencyKey }],
    response: thing,
  });
```

`withPersistenceMeta(schema)` adds the optimistic-concurrency `version` token to a model's *entity* schema;
`INITIAL_VERSION` is where a fresh row starts.

### Validating a row you only read

When a decision depends on a row it doesn't write, add `checkVersion(entity, id, version)` to the batch. The
engine validates, inside the same transaction, that the row is still at the version you read; if not, the batch
rolls back and the flow re-runs (same bounded retry as a stale `update`). A check writes nothing and publishes
nothing, so prefer it to rewriting an unchanged row.

```ts
import { checkVersion, PersistOp } from '@rfc0/effect-runner';

persist: [checkVersion('account', account.id, account.version), { op: PersistOp.enum.insert, entity: 'entry', model: entry }]
```

Entities you check need an applier with the optional `check(tx, id, version)`: report `applied: false` when the
row is no longer at `version`. A plain `SELECT` is not enough on a concurrent store: `check` must hold the row until
commit (a row lock such as `FOR SHARE`, or serializable isolation with serialization failures reported as transient
contention), otherwise two transactions can still check each other's rows and both commit. See
[Read-set validation](docs/architecture.md#read-set-validation).

## The adapter port (what you implement for your DB)

`runEffects` is generic over an opaque transaction handle `TTx` and your error type `E`. It takes an
`EngineContext` (`runner`, `isTransientContention`, `conflictError`, optional `contentionBackoffMs`), an `ApplierRegistry`, and the flow:

- **`TransactionRunner<TTx>`** (`ctx.runner`) — `runInTransaction(work: (tx) => Promise<T>): Promise<T>`; opens a unit of work,
  commits on success, rolls back on throw.
- **`ApplierRegistry<TTx>`** — per entity tag, an **`EntityApplier<TTx>`** with `insert` / `update` / `delete`
  (and optionally `check`) that perform the mechanical write over `tx` and decide nothing. An applier reports `applied: false` on a stale version (the engine turns that into a
  `VersionConflict`), or may throw `VersionConflict` itself for a unique/FK race; the engine catches it and retries.
  `raiseConflictWhen(isConflict)(applier)` does that for you — it wraps `insert`, `update` and `delete` so a matching driver error becomes a `VersionConflict` (the original is kept as `cause`). Only `check` passes through, because it writes nothing:

  ```ts
  import * as R from 'remeda';

  const isUniqueViolation = (cause: unknown): boolean => cause instanceof DriverError && cause.code === 'UNIQUE';
  const isForeignKeyViolation = (cause: unknown): boolean => cause instanceof DriverError && cause.code === 'FOREIGN_KEY';
  const asConflict = raiseConflictWhen(R.anyPass([isUniqueViolation, isForeignKeyViolation]));
  const registry: ApplierRegistry<Tx> = { tag: asConflict(tagApplier), entry: asConflict(entryApplier) };
  ```
- **`serializeTransactions(runner)`** — decorates a runner so its transactions run one at a time, in arrival order.
- **`IsTransientContention`** (`ctx.isTransientContention`) — `(cause) => boolean`; tells the engine which driver errors are retryable
  transient contention (e.g. a busy lock).
- **`conflictError`** — a factory on `ctx` so the engine maps an exhausted retry into *your* error type `E` — the engine owns no
  error taxonomy.

```ts
import { runEffects } from '@rfc0/effect-runner';

const ctx = {
  runner,                    // your TransactionRunner<TTx>
  isTransientContention,     // your driver's busy/contention check
  conflictError: () => myConflict(), // maps retry exhaustion into your error type E
};

// `flow` is a thunk returning a neverthrow ResultAsync<FlowOutcome<T>, E>.
const result = await runEffects(ctx, registry, () => createThing(input));
// result: Result<T, E>; optional 4th argument `publish(entities)` fires after each commit that applied at least one write
```

### Serialized writes and contention backoff

A single-writer store gains nothing from concurrent transactions, and waiting for a lock
inside a synchronous driver blocks the event loop. Wrap the runner so transactions queue up, and give the context a
schedule so contention retries pause asynchronously instead:

```ts
import { runEffects, serializeTransactions } from '@rfc0/effect-runner';

const ctx = {
  runner: serializeTransactions(runner), // one transaction at a time, in arrival order
  isTransientContention,
  conflictError: () => myConflict(),
  contentionBackoffMs: [50, 150, 400, 1_000], // one pause per contention retry; spent → conflictError
};
```

Configure your driver to fail at once on a held lock (no lock timeout): the pause starts only after the driver
rejects, so a driver that blocks while waiting for a lock still freezes the event loop on every attempt.

Each contention failure waits the next pause (outside any transaction, event loop free) and re-runs the flow. A
`VersionConflict` still retries at once, within `MAX_RUN_EFFECTS_ATTEMPTS`, and the two budgets are separate. Without
`contentionBackoffMs` both causes retry immediately, as before. See [ADR 0004](docs/adr/0004-serialized-transactions-and-contention-backoff.md).

### Change notification

```ts
import { createChangeBus, runEffects } from '@rfc0/effect-runner';

const bus = createChangeBus({ onError: logListenerFailure });
const unsubscribe = bus.subscribe((entities) => refresh(entities)); // e.g. ['thing']

await runEffects({ ...ctx, onPublishError: logPublishFailure }, registry, flow, bus.publish);
```

`createChangeBus` is an in-memory transport; for several processes see [Across processes](#across-processes) or
implement the `ChangeBus` interface over your own transport. A failing notification never fails a committed write.

The bus is generic over its event (`createChangeBus<E>()`, default `readonly string[]`). `runEffects` always
publishes entity tags, so adapt them to your richer event once, at the composition root:

```ts
type CommitEvent = { entities: readonly string[]; at: Date };

const bus = createChangeBus<CommitEvent>({ onError: logListenerFailure });
bus.subscribe(({ entities, at }) => refresh(entities, at));

const publish: PublishChange = (entities) => bus.publish({ entities, at: new Date() });
await runEffects(ctx, registry, flow, publish);
```

#### Across processes

Provide a `ChangeLogStore` (a table or equivalent) and make two calls. Each process writes its own `origin`;
`publishLocal` is what the relay delivers on, so a relayed event is never recorded again.

```ts
import { createRelayedChangeBus, startChangeRelay, type ChangeLogStore } from '@rfc0/effect-runner';

type Event = { entities: readonly string[] };

type Row = { id: number; origin: string; createdAt: string; event: Event };

// A toy store; use a real table. Ids come from a counter, never rows.length + 1: after pruning removes the newest
// rows an id would be reused, and a relay whose cursor is already past it would skip the new record.
const rows: Row[] = [];
const ids = { last: 0 };
const store: ChangeLogStore<Event> = {
  append: async ({ event, origin, createdAt }) => {
    rows.push({ id: ++ids.last, origin, createdAt, event });
  },
  latestId: async () => ids.last,
  readAfter: async (afterId, excludeOrigin, limit) =>
    rows
      .filter((row) => row.id > afterId && row.origin !== excludeOrigin)
      .slice(0, limit)
      .map(({ id, origin, event }) => ({ id, origin, event })),
  pruneBefore: async (isoInstant) => {
    rows.splice(0, rows.length, ...rows.filter((row) => row.createdAt >= isoInstant));
  },
};

const origin = crypto.randomUUID();
const { bus, publishLocal, settled } = createRelayedChangeBus<Event>({ store, origin, onError: logFailure });
const relay = await startChangeRelay({
  store, publishLocal, origin, pollMs: 250, retentionMs: 3_600_000, pruneEveryMs: 60_000, batchLimit: 100,
  onError: logFailure,
});

bus.subscribe(({ entities }) => refresh(entities));
const publish: PublishChange = (entities) => bus.publish({ entities });
await runEffects(ctx, registry, flow, publish);

await relay.stop();
await settled();
```

Delivery across processes is at-most-once and best-effort. See [Across processes](docs/architecture.md#across-processes) for the port, the guarantees and how the pieces fit together, and [ADR 0003](docs/adr/0003-relayed-change-bus.md) for the decision.

`runEffectsSequence` runs a sequence of independent units (each its own transaction + retry), for batch imports.

## Documentation

- [Architecture](docs/architecture.md) — the engine's data contract, adapter port, and semantics
- [Functional Core, Imperative Shell](docs/functional-core-imperative-shell.md) — the principle it implements
- [Contributing](CONTRIBUTING.md) — conventions and the pre-PR gate
- [ADR 0001](docs/adr/0001-extracted-from-an-application.md) — why it exists and what counts as the public API
- [ADR 0002](docs/adr/0002-change-bus.md) — the change bus and post-commit failure isolation
- [ADR 0003](docs/adr/0003-relayed-change-bus.md) — the store-backed change bus across processes
- [ADR 0004](docs/adr/0004-serialized-transactions-and-contention-backoff.md) — serialized transactions and asynchronous contention backoff

Release notes are on [GitHub Releases](https://github.com/RafaelFCarneiro/effect-runner/releases).

## Why

Extracted from a personal-finance app so the write-path engine — the part that is pure plumbing, not domain —
could be reused across projects and database backends without dragging the app along. The engine imports only
`zod` / `neverthrow` / `remeda` and is lint-guarded against database-driver imports.

## License

MIT © Rafael Ferreira Carneiro
