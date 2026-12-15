import { hash } from "node:crypto";
import {
  definition, flag, integer, items, name, names, readRun, readTask, readUses, record,
  type Definition, type Snapshot, type SnapshotData, type Task, type Uses,
} from "./model.ts";

export type Configuration =
  | { kind: "condition"; name: string; enabled: boolean }
  | { kind: "limit"; name: string; limit: number };

export type UsageUpdate = Readonly<{ id: string; run: string; uses: Uses }>;

export type Change = Readonly<
  | Configuration
  | { kind: "graph"; add: readonly Definition[]; update: readonly Readonly<Task>[];
      remove: readonly string[]; blocked: readonly string[] }
  | { kind: "retired" | "paused" | "pending"; ids: readonly string[] }
  | { kind: "stopped"; ids: readonly string[]; blocked: readonly string[] }
  | { kind: "running"; id: string; run: string }
  | { kind: "usage"; update: readonly UsageUpdate[] }
  | { kind: "succeeded" | "failed"; id: string; blocked: readonly string[] }
>;

export type Preview = { preview: true };
declare const resultType: unique symbol;

// The result type travels with a preview at compile time only. A live State
// owns its publication capability; neither tickets nor callbacks are serialized.
export type Delta<T = unknown> = Readonly<{
  version: 1;
  baseRevision: number;
  revision: number;
  baseId: string;
  identity: string | null;
  change: Change;
  [resultType]?: T;
}>;

export type Commit<T> = { result: T; delta: Delta<T> | null };
export type Mutation<T, P> = P extends Preview ? Delta<T> | null : Commit<T>;

function digest(value: unknown): string {
  return hash("sha256", JSON.stringify(value));
}

// Only checkpoints bind a complete image. Each subsequent link hashes the
// normalized changed fields, never the unchanged graph or retired history.
export function checksum(data: SnapshotData, revision: number, identity: string): string {
  return digest([revision, identity, data.lastRun, data.limits,
    data.conditions, data.retired, data.tasks]);
}

export function checkpoint(data: SnapshotData, revision: number, identity: string): Snapshot {
  return { ...data, version: 1, revision, identity, checksum: checksum(data, revision, identity) };
}

export function deltaFor<T>(baseRevision: number, baseId: string, change: Change, preview: boolean): Delta<T> {
  const revision = integer(baseRevision + 1, "revision", 1);
  const identity = preview ? null : digest([baseId, revision, change]);
  return Object.freeze({ version: 1, baseRevision, revision, baseId, identity, change: Object.freeze(change) });
}

function readChange(value: unknown, path: string): Change {
  const raw = record(value, path);
  const { kind } = raw;
  function fields(...keys: string[]) {
    record(raw, path, ["kind", ...keys], true);
  }
  switch (kind) {
    case "condition":
      fields("name", "enabled");
      return { kind, name: name(raw.name, `${path}.name`), enabled: flag(raw.enabled, `${path}.enabled`) };
    case "limit":
      fields("name", "limit");
      return { kind, name: name(raw.name, `${path}.name`), limit: integer(raw.limit, `${path}.limit`) };
    case "graph":
      fields("add", "update", "remove", "blocked");
      return {
        kind,
        add: items(raw.add, `${path}.add`).map((row, i) => definition(readTask(row, `${path}.add[${i}]`, "snapshot"))),
        update: items(raw.update, `${path}.update`).map((row, i) => readTask(row, `${path}.update[${i}]`, "update")),
        remove: names(raw.remove, `${path}.remove`), blocked: names(raw.blocked, `${path}.blocked`),
      };
    case "retired": case "paused": case "pending":
      fields("ids");
      return { kind, ids: names(raw.ids, `${path}.ids`) };
    case "stopped":
      fields("ids", "blocked");
      return { kind, ids: names(raw.ids, `${path}.ids`), blocked: names(raw.blocked, `${path}.blocked`) };
    case "running":
      fields("id", "run");
      return { kind, id: name(raw.id, `${path}.id`), run: readRun(raw.run, `${path}.run`) };
    case "usage":
      fields("update");
      return {
        kind,
        update: items(raw.update, `${path}.update`).map((item, i) => {
          const key = `${path}.update[${i}]`;
          const row = record(item, key, ["id", "run", "uses"], true);
          return {
            id: name(row.id, `${key}.id`), run: readRun(row.run, `${key}.run`), uses: readUses(row.uses, `${key}.uses`),
          };
        }),
      };
    case "succeeded": case "failed":
      fields("id", "blocked");
      return { kind, id: name(raw.id, `${path}.id`), blocked: names(raw.blocked, `${path}.blocked`) };
    default: throw new TypeError(`${path}.kind: unknown state change`);
  }
}

export function readDelta(value: unknown, path: string, revision: number, baseId: string) {
  const raw = record(value, path, ["version", "baseRevision", "revision", "baseId", "identity", "change"], true);
  if (raw.version !== 1) throw new Error(`${path}.version: expected 1`);
  if (raw.baseRevision !== revision || raw.revision !== revision + 1 || raw.baseId !== baseId) {
    throw new Error(`${path}: expected a continuous delta from revision ${revision} of this state`);
  }
  if (raw.identity === null) throw new Error(`${path}: cannot replay a preview`);
  const change = readChange(raw.change, `${path}.change`);
  const delta = deltaFor(revision, baseId, change, false);
  if (delta.identity !== raw.identity) throw new Error(`${path}.identity: inconsistent change`);
  return delta;
}
