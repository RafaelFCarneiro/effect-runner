import { z } from 'zod';

/** Effect intent (`check` is a read-set guard, not a write); construct via `.enum.*`, never a bare string. */
export const PersistOp = z.enum(['insert', 'update', 'delete', 'check']);
export type PersistOp = z.infer<typeof PersistOp>;

/** Where every new row starts. Supplied by the adapter when shaping the insert row, not by the core. */
export const INITIAL_VERSION = 0;

/** The optimistic-concurrency token, declared once and applied via `withPersistenceMeta`, never baked into the model. */
export const PersistenceMeta = z.object({
  version: z.number().int().nonnegative().describe('Optimistic-concurrency token; internal, never on wire/out'),
});

/** Pure model schema → entity schema with the `version` field. */
export const withPersistenceMeta = <T extends z.ZodRawShape>(model: z.ZodObject<T>) =>
  model.extend(PersistenceMeta.shape);

/**
 * A write intent from the core to the shell: `update`, `delete` and `check` carry the version read, `insert` none.
 * `idempotencyKey` is optional dedup metadata on `insert`, not a model field.
 */
export type Persistable<Tag extends string = string, Model = unknown> =
  | { op: typeof PersistOp.enum.insert; entity: Tag; model: Model; idempotencyKey?: string }
  | { op: typeof PersistOp.enum.update; entity: Tag; model: Model & { version: number } }
  | { op: typeof PersistOp.enum.delete; entity: Tag; id: string; version: number }
  | { op: typeof PersistOp.enum.check; entity: Tag; id: string; version: number };

/** Builds a `check` persistable: the batch conflicts and retries if the row has moved past `version`. */
export const checkVersion = <Tag extends string>(
  entity: Tag,
  id: string,
  version: number,
): Extract<Persistable<Tag>, { op: typeof PersistOp.enum.check }> => ({
  op: PersistOp.enum.check,
  entity,
  id,
  version,
});

/** Result of applying one `Persistable`. `applied: false` marks an idempotent duplicate, with `read` reflecting
 *  the existing row. A stale update/delete never reports an outcome; it conflicts and retries. */
export type PersistOutcome = { entity: string; applied: boolean; read?: unknown };

/** What a flow returns instead of performing writes. `response` is a plain value, or a pure sync function of
 *  the outcomes for idempotency-aware flows. It never performs I/O. */
export type FlowOutcome<T> = {
  persist: Persistable[];
  response: T | ((outcomes: PersistOutcome[]) => T);
};
