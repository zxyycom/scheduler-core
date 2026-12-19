import { sameUses, type Entry, type QueueData, type QueuedUsage, type Registration, type Uses } from "./model.ts";
import type { Ready } from "./ready.ts";

export type UsageStall = QueuedUsage & { reason: "paused" | "external" | "deadlock" | "blocked" };

function units(uses: Uses, key: string) {
  return Object.hasOwn(uses, key) ? uses[key]! : 0;
}

// A queued replacement competes for positive differences only. Its old usage
// stays on the ticket until State commits the entire replacement.
function increases(held: Uses, target: Uses): Uses {
  const result: Record<string, number> = Object.create(null);
  for (const [key, amount] of Object.entries(target)) {
    const before = units(held, key);
    if (amount > before) result[key] = amount - before;
  }
  return result;
}

export class UsageQueue {
  #ready: Ready;
  #tasks: ReadonlyMap<string, Entry>;
  #pools: ReadonlyMap<string, { limit: number; used: number }>;
  #history = new Map<string, Registration>();
  #lastGrant = new Map<string, string>();
  #byTask = new Map<string, Set<string>>();
  #retired = new Set<string>();
  #active = new Map<string, QueuedUsage>();
  #byQuota = new Map<string, Set<string>>();
  #holders = new Map<string, Uses>();
  #waitingUnits = new Map<string, number>();
  readonly residents = new Set<string>();

  constructor(ready: Ready, tasks: ReadonlyMap<string, Entry>, pools: ReadonlyMap<string, { limit: number; used: number }>) {
    this.#ready = ready;
    this.#tasks = tasks;
    this.#pools = pools;
  }

  get size() { return this.#active.size; }
  get used() { return this.#history.size > 0 || this.#retired.size > 0; }
  get(requestId: string) { return this.#history.get(requestId)?.request ?? null; }
  all() { return Array.from(this.#history.values(), row => row.request); }
  pending(id: string) { return this.#active.get(id) ?? null; }
  increasing(name: string): Iterable<string> { return this.#byQuota.get(name) ?? []; }

  #held(id: string) { return this.#tasks.get(id)!.task.uses; }

  // Pending tickets cannot change their holdings. This subtotal lets an
  // unrelated holder join a busy queue without walking all earlier waiters.
  #account(id: string, sign: 1 | -1) {
    for (const [key, amount] of Object.entries(this.#held(id))) {
      const units = (this.#waitingUnits.get(key) ?? 0) + sign * amount;
      if (units) this.#waitingUnits.set(key, units);
      else this.#waitingUnits.delete(key);
    }
  }

  check(requestId: string, id: string, target: Uses, cancelled: boolean) {
    if (this.#history.has(requestId) || this.#retired.has(requestId)) {
      throw new Error(`Duplicate usage request ${requestId}`);
    }
    if (this.#active.has(id)) throw new Error(`Already waiting for usage on ${id}`);
    if (cancelled) return "cancelled";
    if (this.residents.has(id)) throw new Error(`Resident ${id} cannot promise completion after admission`);
    const held = this.#held(id);
    const need = increases(held, target);
    let blocked = false;
    for (const [name, amount] of Object.entries(need)) {
      const { limit, used } = this.#pools.get(name)!;
      if (target[name]! > limit) return "exceeded";
      const waiting = this.#waitingUnits.get(name) ?? 0;
      if (amount > limit - used && waiting && (this.residents.size || target[name]! > limit - waiting)) blocked = true;
    }
    // A non-holder cannot close a resource cycle. A holder that fits after
    // independent completions can go first, preserving existing escape paths.
    if (blocked && Object.keys(held).length) {
      const { remaining } = this.#reduce(true, { id, need });
      // A bystander behind a pre-existing stall is not closing a new loop.
      if (remaining.has(id) && remaining.size > this.#reduce(true).remaining.size + 1) return "deadlock";
    }
    return "pending";
  }

  // Diagnostics never assume a resume or an external release. A rejection
  // needs stronger evidence: even allowing resumption, a shortage must depend
  // on another waiting holder, not just on a resident or the ticket itself.
  #reduce(proveCycle: boolean, candidate?: { id: string; need: Uses }) {
    const resident = new Map<string, number>();
    for (const id of this.residents) {
      for (const [key, n] of Object.entries(this.#held(id))) resident.set(key, (resident.get(key) ?? 0) + n);
    }
    const held = new Map(this.#waitingUnits);
    const remaining = new Map(this.#holders);
    if (candidate) {
      remaining.set(candidate.id, candidate.need);
      for (const [key, n] of Object.entries(this.#held(candidate.id))) held.set(key, (held.get(key) ?? 0) + n);
    }
    const fits = (id: string, demand: Uses) => Object.entries(demand).every(([key, n]) => {
      const waiting = held.get(key) ?? 0;
      const balance = this.#pools.get(key)!.limit - (resident.get(key) ?? 0) - waiting;
      return n <= balance || (proveCycle && waiting === units(this.#held(id), key));
    });
    let previous: number;
    do {
      previous = remaining.size;
      for (const [id, demand] of remaining) {
        if (!proveCycle && this.pending(id)?.status === "paused") continue;
        if (!fits(id, demand)) continue;
        remaining.delete(id);
        // After granting and completing, only the original holdings are
        // returned to the pre-grant balance, not the entire target.
        for (const [key, n] of Object.entries(this.#held(id))) held.set(key, held.get(key)! - n);
      }
    } while (remaining.size && remaining.size < previous);
    return { remaining, fits };
  }

  stalled(): UsageStall[] {
    const { remaining, fits } = this.#reduce(false);
    const closed = remaining.size ? this.#reduce(true) : undefined;
    const result: UsageStall[] = [];
    for (const row of this.#active.values()) {
      const { id } = row;
      if (row.status === "paused") result.push({ ...row, reason: "paused" });
      else if (remaining.has(id)) result.push({ ...row, reason: closed?.remaining.has(id) ? "deadlock" : "external" });
      else if (!this.#holders.has(id) && !fits(id, row.uses)) {
        result.push({ ...row, reason: closed && !closed.fits(id, row.uses) ? "blocked" : "external" });
      }
    }
    return result;
  }

  exceeding(name: string, limit: number) {
    const ids: string[] = [];
    for (const id of this.#byQuota.get(name) ?? []) {
      const request = this.#active.get(id)!;
      if (request.uses[name]! > limit) ids.push(request.requestId);
    }
    return ids;
  }

  #insert({ order, queuedAt, request }: Registration, uses: Uses) {
    const { id } = request;
    const { priority } = this.#tasks.get(id)!.task;
    this.#ready.insert({ order, queuedAt, task: { id, priority, uses, requires: [], mutex: [] } });
  }

  register(row: Registration) {
    const { request } = row;
    const { id, requestId, status, uses } = request;
    this.#history.set(requestId, row);
    if (status === "granted") this.#lastGrant.set(id, requestId);
    let group = this.#byTask.get(id);
    if (!group) this.#byTask.set(id, group = new Set());
    group.add(requestId);
    if (status !== "pending" && status !== "paused") return;
    const held = this.#held(id);
    const need = increases(held, uses);
    this.#active.set(id, request);
    if (Object.keys(held).length) {
      this.#holders.set(id, need);
      this.#account(id, 1);
    }
    for (const key of Object.keys(need)) {
      let bucket = this.#byQuota.get(key);
      if (!bucket) this.#byQuota.set(key, bucket = new Set());
      bucket.add(id);
    }
    if (status === "pending") this.#insert(row, need);
  }

  transition(requestId: string, status: QueuedUsage["status"], statusAt: number) {
    const row = this.#history.get(requestId)!;
    const { id, uses } = row.request;
    const request = Object.freeze({ ...row.request, status });
    const updated = { ...row, request, statusAt };
    this.#history.set(requestId, updated);
    if (status === "granted") this.#lastGrant.set(id, requestId);
    if (row.request.status === "pending") this.#ready.remove(id);
    if (status === "pending" || status === "paused") {
      this.#active.set(id, request);
      if (status === "pending") this.#insert(updated, increases(this.#held(id), uses));
    } else {
      this.#active.delete(id);
      if (this.#holders.delete(id)) this.#account(id, -1);
      for (const key of Object.keys(uses)) {
        const bucket = this.#byQuota.get(key);
        if (bucket?.delete(id) && !bucket.size) this.#byQuota.delete(key);
      }
    }
    return request;
  }

  // An immediate usage change can legitimately supersede the last grant.
  // Preserve that fact for validation without changing the original receipt.
  replace(id: string, replacedAt: number) {
    const key = this.#lastGrant.get(id);
    if (!key) return;
    const row = this.#history.get(key)!;
    if (!row.replacedAt) this.#history.set(key, { ...row, replacedAt });
  }

  drop(id: string) {
    for (const requestId of this.#byTask.get(id) ?? []) {
      this.#history.delete(requestId);
      this.#retired.add(requestId);
    }
    this.#byTask.delete(id);
    this.#lastGrant.delete(id);
  }

  snapshot(): QueueData | undefined {
    if (!this.#history.size && !this.#retired.size && !this.residents.size) return;
    return { requests: [...this.#history.values()], retired: [...this.#retired], residents: [...this.residents] };
  }

  restore(data: QueueData, issued: number, revision: number) {
    this.#retired = new Set(data.retired);
    if (this.#retired.size !== data.retired.length) throw new Error("Duplicate retired usage request");
    for (const id of data.residents) {
      if (this.residents.has(id) || this.#tasks.get(id)?.status !== "running") {
        throw new Error(`Invalid resident ${id}`);
      }
      this.residents.add(id);
    }
    let lastTime = 0, lastOrder = 0;
    const lastChange = new Map<string, number>();
    const occupied = new Set<number>();
    for (const row of data.requests) {
      const { request, order, queuedAt, statusAt, replacedAt } = row;
      const { id, requestId, run, status, uses } = request;
      const entry = this.#tasks.get(id);
      // Older snapshots kept registration time only. Even then, a grant
      // cannot share the registration revision or follow a later request.
      const earliest = queuedAt + (status === "pending" || status === "cancelled" ? 0 : 1);
      const changed = statusAt ?? earliest;
      if (!entry || entry.run !== run || this.#active.has(id) ||
          this.#history.has(requestId) || this.#retired.has(requestId) ||
          queuedAt <= lastTime || queuedAt <= (lastChange.get(id) ?? 0) || occupied.has(queuedAt) ||
          changed < earliest || changed > revision || (statusAt && occupied.has(statusAt)) ||
          (status === "pending" && statusAt === queuedAt + 1) ||
          (status === "granted" && entry.status !== "running" && changed >= revision) ||
          (replacedAt && (status !== "granted" || replacedAt <= changed || replacedAt > revision)) ||
          order < lastOrder || order < entry.order || order > issued ||
          Object.keys(uses).some(key => !this.#pools.has(key))) {
        throw new Error(`Invalid usage request ${requestId}`);
      }
      occupied.add(queuedAt);
      if (statusAt && status === "granted") occupied.add(statusAt);
      lastChange.set(id, changed);
      if (status === "pending" || status === "paused") {
        // A limit cut can stall a valid queue. Do not repeat the original
        // deadlock check against the new balances when rebuilding it.
        const need = increases(entry.task.uses, uses);
        if (entry.status !== "running" || this.residents.has(id) ||
            Object.keys(need).some(key => uses[key]! > this.#pools.get(key)!.limit)) {
          throw new Error(`Invalid pending usage request ${requestId}`);
        }
      }
      lastTime = queuedAt;
      lastOrder = order;
      this.register(row);
    }
    for (const [id, key] of this.#lastGrant) {
      const row = this.#history.get(key)!;
      if (!row.replacedAt && !sameUses(row.request.uses, this.#held(id))) {
        throw new Error(`Grant ${key} does not match the ticket usage`);
      }
    }
  }
}
