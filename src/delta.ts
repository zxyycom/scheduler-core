import { hash } from "node:crypto";
import {
  definition, flag, integer, items, name, names, readControl, readMoves, readPlacement, readRun, readTask, readUsageTarget, record,
  type Definition, type Placement, type QueueMove, type Snapshot, type SnapshotData, type TaskPatch, type Uses, type WorkControl,
} from "./model.ts";

export type Configuration =
  | { kind: "condition"; name: string; enabled: boolean }
  | { kind: "limit"; name: string; limit: number; exceeded?: readonly string[];
      initialExceeded?: readonly string[]; blocked?: readonly string[] };

export type UsageUpdate = Readonly<{ id: string; run: string; uses: Uses }>;
export type UsageControl = "usagePaused" | "usageResumed" | "cancelled";

export type Change = Readonly<
  | Configuration
  | { kind: "graph"; add: readonly Definition[]; update: readonly Readonly<TaskPatch>[];
      remove: readonly string[]; blocked: readonly string[]; move: readonly QueueMove[]; control?: Required<WorkControl> }
  | { kind: "retired"; ids: readonly string[]; limits?: readonly string[] }
  | { kind: "paused" | "pending"; ids: readonly string[] }
  | { kind: "stopped" | "initialExceeded"; ids: readonly string[]; blocked: readonly string[] }
  | { kind: "running"; id: string; run: string; policy?: true; deferred?: readonly string[] }
  | { kind: "usage"; update: readonly UsageUpdate[] }
  | ({ kind: "queued"; requestId: string; position?: Placement } & UsageUpdate)
  | ({ kind: "granted"; requestId: string; deferred?: readonly string[] } & UsageUpdate)
  | ({ kind: "preCancelled"; requestId: string } & UsageUpdate)
  | { kind: UsageControl; requestId: string }
  | { kind: "resident"; id: string; run: string; resident: boolean }
  | { kind: "succeeded" | "failed"; id: string; blocked: readonly string[] }
>;

export type Preview = { preview: true };
declare const resultType: unique symbol;

// The result type travels with a preview at compile time only. A live State
// owns its publication capability; neither tickets nor callbacks are serialized.
export type Delta<T = unknown> = Readonly<{
  version: 2;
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
  const fields: unknown[] = [revision, identity, data.lastRun, data.limits, data.conditions, data.retired, data.tasks, data.admission];
  if (data.queue) fields.push(data.queue);
  if (data.initialCapacity) fields.push(data.initialCapacity);
  if (data.initialExceeded) fields.push(data.initialExceeded);
  if (data.suspended) fields.push({ suspended: data.suspended });
  return digest(fields);
}

export function checkpoint(data: SnapshotData, revision: number, identity: string): Snapshot {
  return { ...data, version: 2, revision, identity, checksum: checksum(data, revision, identity) };
}

export function deltaFor<T>(baseRevision: number, baseId: string, change: Change, preview: boolean): Delta<T> {
  const revision = integer(baseRevision + 1, "revision", 1);
  const identity = preview ? null : digest([baseId, revision, change]);
  return Object.freeze({ version: 2, baseRevision, revision, baseId, identity, change: Object.freeze(change) });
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
    case "limit": {
      fields("name", "limit", ...["exceeded", "initialExceeded", "blocked"].filter(key => key in raw));
      return {
        kind, name: name(raw.name, `${path}.name`), limit: integer(raw.limit, `${path}.limit`),
        ...("exceeded" in raw && { exceeded: names(raw.exceeded, `${path}.exceeded`) }),
        ...("initialExceeded" in raw && { initialExceeded: names(raw.initialExceeded, `${path}.initialExceeded`) }),
        ...("blocked" in raw && { blocked: names(raw.blocked, `${path}.blocked`) }),
      };
    }
    case "graph":
      fields("add", "update", "remove", "blocked", "move", ...("control" in raw ? ["control"] : []));
      return {
        kind,
        add: items(raw.add, `${path}.add`).map((row, i) => definition(readTask(row, `${path}.add[${i}]`, "snapshot"))),
        update: items(raw.update, `${path}.update`).map((row, i) => readTask(row, `${path}.update[${i}]`, "update")),
        remove: names(raw.remove, `${path}.remove`), blocked: names(raw.blocked, `${path}.blocked`),
        move: readMoves(raw.move, `${path}.move`),
        ...("control" in raw && { control: readControl(raw.control, `${path}.control`) }),
      };
    case "retired":
      fields("ids", ...("limits" in raw ? ["limits"] : []));
      return {
        kind, ids: names(raw.ids, `${path}.ids`),
        ...("limits" in raw && { limits: names(raw.limits, `${path}.limits`) }),
      };
    case "paused": case "pending":
      fields("ids");
      return { kind, ids: names(raw.ids, `${path}.ids`) };
    case "stopped": case "initialExceeded":
      fields("ids", "blocked");
      return { kind, ids: names(raw.ids, `${path}.ids`), blocked: names(raw.blocked, `${path}.blocked`) };
    case "running": {
      const id = name(raw.id, `${path}.id`);
      const run = readRun(raw.run, `${path}.run`);
      if ("policy" in raw) {
        fields("id", "run", "policy");
        if (raw.policy !== true) throw new TypeError(`${path}.policy: expected true`);
        return { kind, id, run, policy: true };
      }
      fields("id", "run", ...("deferred" in raw ? ["deferred"] : []));
      return { kind, id, run, ...("deferred" in raw && { deferred: names(raw.deferred, `${path}.deferred`) }) };
    }
    case "queued": case "granted": case "preCancelled":
      fields("requestId", "id", "run", "uses",
        ...(kind === "queued" && "position" in raw ? ["position"] : []),
        ...(kind === "granted" && "deferred" in raw ? ["deferred"] : []));
      return {
        kind, requestId: name(raw.requestId, `${path}.requestId`), ...readUsageTarget(raw, path),
        ...("deferred" in raw && { deferred: names(raw.deferred, `${path}.deferred`) }),
        ...("position" in raw && { position: readPlacement(record(raw.position, path + ".position", ["before", "after"]), path + ".position") }),
      };
    case "usagePaused": case "usageResumed": case "cancelled":
      fields("requestId");
      return { kind, requestId: name(raw.requestId, `${path}.requestId`) };
    case "resident":
      fields("id", "run", "resident");
      return {
        kind, id: name(raw.id, `${path}.id`), run: readRun(raw.run, `${path}.run`),
        resident: flag(raw.resident, `${path}.resident`),
      };
    case "usage":
      fields("update");
      return {
        kind,
        update: items(raw.update, `${path}.update`).map((item, i) => {
          const key = `${path}.update[${i}]`;
          return readUsageTarget(record(item, key, ["id", "run", "uses"], true), key);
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
  if (raw.version !== 2) throw new Error(`${path}.version: expected 2`);
  if (raw.baseRevision !== revision || raw.revision !== revision + 1 || raw.baseId !== baseId) {
    throw new Error(`${path}: expected a continuous delta from revision ${revision} of this state`);
  }
  if (raw.identity === null) throw new Error(`${path}: cannot replay a preview`);
  const change = readChange(raw.change, `${path}.change`);
  const delta = deltaFor(revision, baseId, change, false);
  if (delta.identity !== raw.identity) throw new Error(`${path}.identity: inconsistent change`);
  return delta;
}
