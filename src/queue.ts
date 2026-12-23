import type { Change, UsageUpdate } from "./delta.ts";
import { sameUses, waiting, type Entry, type QueueData, type QueuedUsage, type Registration, type Uses } from "./model.ts";
import type { Ready } from "./ready.ts";
import { waitingCycles, type Shortage } from "./waiting.ts";

export type UsageStall = QueuedUsage & { reason: "paused" | "external" | "deadlock" | "blocked" };
export type RegistrationChange = Extract<Change, { kind: "queued" | "preCancelled" }>;
type Admission = { status: "pending"; need: Uses } | { status: "cancelled" | "exceeded" | "deadlock"; need?: never };
type RegistrationCandidate = { id: string; need: Uses; held: Uses };
type CompletionSearch =
  | { mode: "current"; candidate?: never }
  | { mode: "cycles"; candidate?: RegistrationCandidate }
  | { mode: "replay"; candidate: RegistrationCandidate };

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
  #pools: ReadonlyMap<string, { limit: number }>;
  #suspended: ReadonlySet<string>;
  #history = new Map<string, Registration>();
  // Unlike #byQuota, receipts reference the entire target even after cancellation or grant.
  #historyRefs = new Map<string, number>();
  #lastGrant = new Map<string, string>();
  #byTask = new Map<string, Set<string>>();
  #retired = new Set<string>();
  #active = new Map<string, QueuedUsage>();
  #byQuota = new Map<string, Set<string>>();
  #holders = new Map<string, Uses>();
  #waiting = new Map<string, { total: number; owners: Set<string> }>();
  #residents = new Set<string>();
  #residentUnits = new Map<string, number>();

  constructor(
    ready: Ready, tasks: ReadonlyMap<string, Entry>, pools: ReadonlyMap<string, { limit: number }>,
    suspended: ReadonlySet<string>,
  ) {
    this.#ready = ready;
    this.#tasks = tasks;
    this.#pools = pools;
    this.#suspended = suspended;
  }

  get size() { return this.#active.size; }
  get used() { return this.#history.size > 0 || this.#retired.size > 0; }
  #effective({ request }: Registration) {
    return waiting(request.status) ? this.#active.get(request.id)! : request;
  }
  get(requestId: string) {
    const row = this.#history.get(requestId);
    return row ? this.#effective(row) : null;
  }
  all() { return Array.from(this.#history.values(), row => this.#effective(row)); }
  pending(id: string) { return this.#active.get(id) ?? null; }
  requestPaused(requestId: string) { return this.#history.get(requestId)?.request.status === "paused"; }
  increasing(name: string): Iterable<string> { return this.#byQuota.get(name) ?? []; }

  // Holdings cannot change while waiting. With no holdings the whole
  // target is the increase, so only holders need a separate entry.
  pendingNeed(request: QueuedUsage) {
    return this.#holders.get(request.id) ?? request.uses;
  }

  #held(id: string) { return this.#tasks.get(id)!.task.uses; }

  #accountResident(uses: Uses, sign: 1 | -1) {
    for (const [key, amount] of Object.entries(uses)) {
      const total = (this.#residentUnits.get(key) ?? 0) + sign * amount;
      if (total) this.#residentUnits.set(key, total);
      else this.#residentUnits.delete(key);
    }
  }

  isResident(id: string) { return this.#residents.has(id); }

  setResident(id: string, resident: boolean) {
    if (this.isResident(id) === resident) return;
    if (resident) this.#residents.add(id);
    else this.#residents.delete(id);
    this.#accountResident(this.#held(id), resident ? 1 : -1);
  }

  checkRegistration({ requestId, id, uses: target, kind }: RegistrationChange, source: "live" | "replay"): Admission {
    if (this.#history.has(requestId) || this.#retired.has(requestId)) {
      throw new Error(`Duplicate usage request ${requestId}`);
    }
    if (this.#active.has(id)) throw new Error(`Already waiting for usage on ${id}`);
    if (kind === "preCancelled") return { status: "cancelled" };
    if (this.isResident(id)) throw new Error(`Resident ${id} cannot promise completion after admission`);
    const held = this.#held(id);
    const need = increases(held, target);
    let blocked = false;
    for (const name of Object.keys(need)) {
      const { limit } = this.#pools.get(name)!;
      if (target[name]! > limit) return { status: "exceeded" };
      const waiting = this.#waiting.get(name);
      if (waiting && target[name]! > limit - (this.#residentUnits.get(name) ?? 0) - waiting.total) blocked = true;
    }
    // Joining cannot close a cycle unless an existing waiter needs a pool
    // held by this ticket. This also excludes every non-holder.
    if (blocked && Object.keys(held).some(key => this.#byQuota.has(key))) {
      const candidate = { id, need, held };
      const { cycleMembers } = this.#simulateCompletions({ mode: "cycles", candidate });
      if (cycleMembers?.has(id) && (source === "live" || this.#legacyRejects(candidate))) {
        return { status: "deadlock" };
      }
    }
    return { status: "pending", need };
  }

  // Older v2 writers accepted a cycle if returning this ticket alone
  // could not satisfy another holder's entire multi-pool request.
  #legacyRejects(candidate: RegistrationCandidate) {
    const { remaining, fits } = this.#simulateCompletions({ mode: "replay", candidate });
    for (const other of remaining.keys()) {
      const need = this.#holders.get(other);
      if (need && fits(other, need, candidate.held)) return true;
    }
    return false;
  }

  // Diagnostics never assume a resume or an external release. A rejection
  // needs stronger evidence: even allowing resumption, a shortage must depend
  // on another waiting holder, not just on a resident or the ticket itself.
  #simulateCompletions({ mode, candidate }: CompletionSearch) {
    // Diagnostics start with all holders. A registration follows only its
    // shortages. The old replay test also asks about holders waiting for us,
    // who need not be reachable in that direction.
    let scope: Map<string, Uses> | undefined;
    if (candidate) {
      scope = new Map([[candidate.id, candidate.need]]);
      if (mode === "replay") for (const key of Object.keys(candidate.held)) {
        for (const other of this.increasing(key)) {
          const need = this.#holders.get(other);
          if (need) scope.set(other, need);
        }
      }
    }

    // The candidate is not in the index. Overlay its holdings once, then
    // keep only totals changed by simulated completions.
    const held = new Map<string, number>();
    const totalHeld = (key: string) => held.get(key) ??
      (this.#waiting.get(key)?.total ?? 0) + (candidate ? units(candidate.held, key) : 0);
    const threshold = (id: string, key: string, n: number) => {
      const available = this.#pools.get(key)!.limit - (this.#residentUnits.get(key) ?? 0) - n;
      return mode === "current" ? available : Math.max(available, units(this.#held(id), key));
    };
    const remaining = new Map<string, number>();
    const shortages = new Map<string, Shortage[]>();
    const ready: string[] = [];
    for (const [id, need] of scope ?? this.#holders) {
      if (mode === "current" && this.pending(id)?.status === "paused") {
        remaining.set(id, 0);
        continue;
      }
      let count = 0;
      for (const [key, n] of Object.entries(need)) {
        const maxHeld = threshold(id, key, n);
        if (totalHeld(key) <= maxHeld) continue;
        let bucket = shortages.get(key);
        if (!bucket) {
          shortages.set(key, bucket = []);
          // Totals only decrease. On the first actual shortage, append
          // every owner to this iteration; a pool that fits need not expand.
          if (scope) for (const owner of this.#waiting.get(key)?.owners ?? []) {
            scope.set(owner, this.#holders.get(owner)!);
          }
        }
        bucket.push({ taskId: id, maxHeld });
        count++;
      }
      if (count) remaining.set(id, count);
      else ready.push(id);
    }
    for (const id of ready) {
      // Completion returns the original holdings, not the entire target.
      for (const [key, n] of Object.entries(this.#held(id))) {
        const bucket = shortages.get(key);
        if (scope && !bucket) continue;
        // Only a return to this pool can clear its shortages. The first
        // return records its new total in held; later ones reuse the order.
        if (bucket && bucket.length > 1 && !held.has(key)) bucket.sort((a, b) => a.maxHeld - b.maxHeld);
        const total = totalHeld(key) - n;
        held.set(key, total);
        while (bucket?.length && bucket[bucket.length - 1]!.maxHeld >= total) {
          const next = bucket.pop()!.taskId;
          const count = remaining.get(next)! - 1;
          if (count) remaining.set(next, count);
          else {
            remaining.delete(next);
            ready.push(next);
          }
        }
      }
    }
    const fits = (id: string, demand: Uses, without?: Uses) => Object.entries(demand).every(([key, n]) =>
      totalHeld(key) - (without ? units(without, key) : 0) <= threshold(id, key, n));
    const cycleMembers = mode === "cycles" && remaining.size > 1 && (!candidate || remaining.has(candidate.id))
      ? waitingCycles(remaining.keys(), shortages, id => this.#held(id))
      : undefined;
    return { remaining, fits, cycleMembers };
  }

  stalled(): UsageStall[] {
    if (!this.size) return [];
    const { remaining, fits } = this.#simulateCompletions({ mode: "current" });
    const check = remaining.size ? this.#simulateCompletions({ mode: "cycles" }) : undefined;
    const result: UsageStall[] = [];
    for (const row of this.#active.values()) {
      const { id } = row;
      if (row.status === "paused") result.push({ ...row, reason: "paused" });
      else if (check?.cycleMembers?.has(id)) result.push({ ...row, reason: "deadlock" });
      else if (remaining.has(id)) result.push({ ...row, reason: check?.remaining.has(id) ? "blocked" : "external" });
      else if (!this.#holders.has(id) && !fits(id, row.uses)) {
        result.push({ ...row, reason: check && !check.fits(id, row.uses) ? "blocked" : "external" });
      }
    }
    return result;
  }

  exceeding(name: string, limit: number) {
    const ids: string[] = [];
    for (const id of this.increasing(name)) {
      const request = this.#active.get(id)!;
      if (request.uses[name]! > limit) ids.push(request.requestId);
    }
    return ids;
  }

  // History records the request's own pause only. A work restriction also
  // blocks positive increases, even if the request arrived after the pause.
  refresh(requestId: string) {
    const { request } = this.#history.get(requestId)!;
    const { id } = request;
    const need = this.pendingNeed(request);
    const current = this.#active.get(id);
    const status = this.#suspended.has(id) && Object.keys(need).length ? "paused" : request.status;
    if (current?.status === status) return current;
    const effective = request.status === status ? request : Object.freeze({ ...request, status });
    this.#active.set(id, effective);
    if (status === "pending") this.#ready.activate({ id, uses: need, requires: [], mutex: [] }, "usage");
    else this.#ready.deactivate(id);
    return effective;
  }

  register(row: Registration, need: Uses | undefined) {
    const { request } = row;
    const { id, requestId, status } = request;
    this.#history.set(requestId, row);
    for (const key of Object.keys(request.uses)) this.#historyRefs.set(key, (this.#historyRefs.get(key) ?? 0) + 1);
    if (status === "granted") this.#lastGrant.set(id, requestId);
    let group = this.#byTask.get(id);
    if (!group) this.#byTask.set(id, group = new Set());
    group.add(requestId);
    if (!need) return request;
    const held = Object.entries(this.#held(id));
    if (held.length) this.#holders.set(id, need);
    for (const [key, amount] of held) {
      let pool = this.#waiting.get(key);
      if (!pool) this.#waiting.set(key, pool = { total: 0, owners: new Set() });
      pool.total += amount;
      pool.owners.add(id);
    }
    for (const key of Object.keys(need)) {
      let bucket = this.#byQuota.get(key);
      if (!bucket) this.#byQuota.set(key, bucket = new Set());
      bucket.add(id);
    }
    return this.refresh(requestId);
  }

  transition(requestId: string, status: Exclude<QueuedUsage["status"], "deadlock">, statusAt: number) {
    const row = this.#history.get(requestId)!;
    const { id } = row.request;
    const request = Object.freeze({ ...row.request, status });
    this.#history.set(requestId, { ...row, request, statusAt });
    if (waiting(status)) return this.refresh(requestId);

    if (status === "granted") this.#lastGrant.set(id, requestId);
    const need = this.pendingNeed(row.request);
    this.#ready.leave(id);
    this.#active.delete(id);
    if (this.#holders.delete(id)) {
      for (const [key, amount] of Object.entries(this.#held(id))) {
        const pool = this.#waiting.get(key)!;
        pool.total -= amount;
        pool.owners.delete(id);
        if (!pool.total) this.#waiting.delete(key);
      }
    }
    for (const key of Object.keys(need)) {
      const bucket = this.#byQuota.get(key);
      if (bucket?.delete(id) && !bucket.size) this.#byQuota.delete(key);
    }
    return request;
  }

  // An immediate usage change can legitimately supersede the last grant.
  // Preserve that fact for validation without changing the original receipt.
  replaceUsage(update: readonly UsageUpdate[], replacedAt: number) {
    for (const { id } of update) {
      if (this.isResident(id)) this.#accountResident(this.#held(id), -1);
      const key = this.#lastGrant.get(id);
      if (!key) continue;
      const row = this.#history.get(key)!;
      if (!row.replacedAt) this.#history.set(key, { ...row, replacedAt });
    }
    // Even a net-zero transfer can change the resident share. Subtract
    // all old shares first so a receiver-first batch stays in safe integers.
    if (this.#residents.size) for (const { id, uses } of update) {
      if (this.isResident(id)) this.#accountResident(uses, 1);
    }
  }

  #subtractRequest(refs: Map<string, number>, requestId: string) {
    for (const key of Object.keys(this.#history.get(requestId)!.request.uses)) {
      const count = refs.get(key);
      if (count === 1) refs.delete(key);
      else if (count) refs.set(key, count - 1);
    }
  }

  checkLimitRemoval(limits: readonly string[], removed: ReadonlySet<string>) {
    // Check the proposed remainder without copying or scanning unrelated history.
    const remaining = new Map<string, number>();
    for (const key of limits) {
      const count = this.#historyRefs.get(key);
      if (count) remaining.set(key, count);
    }
    for (const id of removed) {
      if (!remaining.size) return;
      for (const requestId of this.#byTask.get(id) ?? []) this.#subtractRequest(remaining, requestId);
    }
    if (remaining.size) throw new Error(`Quota ${remaining.keys().next().value} still referenced by usage history`);
  }

  drop(id: string) {
    for (const requestId of this.#byTask.get(id) ?? []) {
      this.#subtractRequest(this.#historyRefs, requestId);
      this.#history.delete(requestId);
      this.#retired.add(requestId);
    }
    this.#byTask.delete(id);
    this.#lastGrant.delete(id);
  }

  snapshot(): QueueData | undefined {
    if (!this.used && !this.#residents.size) return;
    return { requests: [...this.#history.values()], retired: [...this.#retired], residents: [...this.#residents] };
  }

  restore(data: QueueData, revision: number) {
    this.#retired = new Set(data.retired);
    if (this.#retired.size !== data.retired.length) throw new Error("Duplicate retired usage request");
    for (const id of data.residents) {
      if (this.isResident(id) || this.#tasks.get(id)?.status !== "running") {
        throw new Error(`Invalid resident ${id}`);
      }
      this.setResident(id, true);
    }
    let lastTime = 0;
    const lastChange = new Map<string, number>();
    // A limit cut or batch replacement can affect multiple tickets in one
    // revision. Registrations, grants and individual controls cannot share it.
    type RevisionUse = "exclusive" | "exceeded" | "usage";
    const occupied = new Map<number, RevisionUse>();
    function reserve(requestId: string, time: number, kind: RevisionUse = "exclusive") {
      const previous = occupied.get(time);
      if (previous && (kind === "exclusive" || previous !== kind)) {
        throw new Error(`Invalid usage request ${requestId}: conflicting revision ${time}`);
      }
      occupied.set(time, kind);
    }
    for (const row of data.requests) {
      const { request, queuedAt, statusAt: changed, replacedAt } = row;
      const { id, requestId, run, status, uses } = request;
      const entry = this.#tasks.get(id);
      const earliest = queuedAt + (status === "pending" || status === "cancelled" ? 0 : 1);
      if (!entry || entry.run !== run || this.#active.has(id) ||
          this.#history.has(requestId) || this.#retired.has(requestId) ||
          queuedAt <= lastTime || queuedAt <= (lastChange.get(id) ?? 0) ||
          changed < earliest || changed > revision ||
          (status === "pending" && changed === queuedAt + 1) ||
          (status === "granted" && entry.status !== "running" && changed >= revision) ||
          (replacedAt && (status !== "granted" || replacedAt <= changed || replacedAt > revision ||
            (entry.status !== "running" && replacedAt === revision))) ||
          Object.keys(uses).some(key => !this.#pools.has(key))) {
        throw new Error(`Invalid usage request ${requestId}`);
      }
      // Only an immediate change marks a grant as replaced. It cannot occur
      // during a later wait or after a newer grant on the same ticket.
      const previous = this.#lastGrant.get(id);
      const replacement = previous && this.#history.get(previous)!.replacedAt;
      if (replacement && replacement >= queuedAt &&
          (waiting(status) || status === "granted" || replacement <= changed)) {
        throw new Error(`Invalid usage request ${requestId}: overlapping replacement`);
      }
      reserve(requestId, queuedAt);
      if (changed !== queuedAt) {
        reserve(requestId, changed, status === "exceeded" ? "exceeded" : "exclusive");
      }
      if (replacedAt) reserve(requestId, replacedAt, "usage");
      lastChange.set(id, changed);
      let need: Uses | undefined;
      if (waiting(status)) {
        // A limit cut can stall a valid queue. Do not repeat the original
        // deadlock check against the new balances when rebuilding it.
        need = increases(entry.task.uses, uses);
        if (entry.status !== "running" || this.isResident(id) ||
            Object.keys(need).some(key => uses[key]! > this.#pools.get(key)!.limit)) {
          throw new Error(`Invalid pending usage request ${requestId}`);
        }
      }
      lastTime = queuedAt;
      this.register(row, need);
    }
    for (const [id, key] of this.#lastGrant) {
      const row = this.#history.get(key)!;
      if (!row.replacedAt && !sameUses(row.request.uses, this.#held(id))) {
        throw new Error(`Grant ${key} does not match the ticket usage`);
      }
    }
  }
}
