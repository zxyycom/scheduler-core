type Quotas = Readonly<Record<string, number>>;

export type StateOptions = {
  limits?: Quotas;
  conditions?: Readonly<Record<string, boolean>>;
};

export type Task = {
  id: string;
  requires?: readonly string[];
  uses?: Quotas;
  dependsOn?: readonly string[];
  observes?: readonly string[];
};

export type Policy = (eligible: readonly string[]) => string | null;
export type Ticket = Readonly<{ id: string; run: number }>;

type Pool = { free: number };
type Claim = { pool: Pool; amount: number };
type Pending = {
  requires: string[];
  uses: Claim[];
  dependsOn: string[];
  waitsFor: string[];
};

function checkName(name: string) {
  if (typeof name !== "string" || !name.trim()) {
    throw new TypeError("Expected a non-empty name");
  }
}

function names(input: readonly string[] = []): string[] {
  if (!Array.isArray(input)) throw new TypeError("Expected an array of names");
  const copy = [...input];
  copy.forEach(checkName);
  return copy;
}

function entries<T>(input: Readonly<Record<string, T>>): [string, T][] {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Expected a dictionary");
  }
  return Object.entries(input);
}

export class State {
  #conditions = new Set<string>();
  #pools = new Map<string, Pool>();
  #outcomes = new Map<string, "open" | "succeeded" | "failed" | "blocked">();
  #pending = new Map<string, Pending>();
  #running = new Map<Ticket, Claim[]>();
  #run = 0;
  #choosing = false;

  constructor({ limits = {}, conditions = {} }: StateOptions = {}) {
    for (const [name, free] of entries(limits)) {
      checkName(name);
      if (!Number.isSafeInteger(free) || free < 0) {
        throw new RangeError(`Invalid limit for ${name}`);
      }
      this.#pools.set(name, { free });
    }
    for (const [name, enabled] of entries(conditions)) {
      this.setCondition(name, enabled);
    }
  }

  #assertMutable() {
    if (this.#choosing) throw new Error("A policy cannot modify its State");
  }

  setCondition(name: string, enabled: boolean): void {
    this.#assertMutable();
    checkName(name);
    if (typeof enabled !== "boolean") throw new TypeError(`Invalid condition ${name}`);
    if (enabled) this.#conditions.add(name);
    else this.#conditions.delete(name);
  }

  add(task: Task): void {
    this.#assertMutable();
    const { id, uses = {} } = task;
    checkName(id);
    const requires = names(task.requires);
    const dependsOn = names(task.dependsOn);
    const waitsFor = [...dependsOn, ...names(task.observes)];
    const claims = entries(uses).map(([name, amount]) => {
      const pool = this.#pools.get(name);
      if (!pool) throw new RangeError(`Unknown quota ${name}`);
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw new RangeError(`Invalid quota request for ${name}`);
      }
      return { pool, amount };
    });

    if (this.#outcomes.has(id)) throw new Error(`Duplicate task ${id}`);
    // Edges point backwards, so insertion order is also a topological order.
    for (const other of waitsFor) {
      if (!this.#outcomes.has(other)) throw new RangeError(`Unknown task ${other}`);
    }
    this.#outcomes.set(id, "open");
    this.#pending.set(id, { requires, uses: claims, dependsOn, waitsFor });
  }

  select(policy?: Policy): Ticket | null {
    this.#assertMutable();
    const eligible: string[] = [];
    for (const [id, task] of this.#pending) {
      // Propagate failure before checking gates, even for a closed branch.
      if (task.dependsOn.some(other => {
        const outcome = this.#outcomes.get(other);
        return outcome === "failed" || outcome === "blocked";
      })) {
        this.#outcomes.set(id, "blocked");
        this.#pending.delete(id);
        continue;
      }
      if (task.waitsFor.some(other => this.#outcomes.get(other) === "open")) continue;
      if (task.requires.some(name => !this.#conditions.has(name))) continue;
      if (task.uses.some(({ pool, amount }) => pool.free < amount)) continue;
      if (policy === undefined) return this.#claim(id, task);
      eligible.push(id);
    }

    if (policy === undefined || eligible.length === 0) return null;
    this.#choosing = true;
    try {
      const id = policy(Object.freeze(eligible));
      if (id === null) return null;
      const task = this.#pending.get(id);
      if (!task || !eligible.includes(id)) {
        throw new RangeError("Policy must return an eligible ID or null");
      }
      return this.#claim(id, task);
    } finally {
      this.#choosing = false;
    }
  }

  #claim(id: string, task: Pending): Ticket {
    const ticket = Object.freeze({ id, run: ++this.#run });
    for (const { pool, amount } of task.uses) pool.free -= amount;
    this.#pending.delete(id);
    this.#running.set(ticket, task.uses);
    return ticket;
  }

  // Ticket identity keeps equal id/run pairs from different states separate.
  settle(ticket: Ticket, ok = true): boolean {
    this.#assertMutable();
    const uses = this.#running.get(ticket);
    if (!uses) return false;
    if (typeof ok !== "boolean") throw new TypeError("Expected a boolean outcome");
    this.#running.delete(ticket);
    for (const { pool, amount } of uses) pool.free += amount;
    this.#outcomes.set(ticket.id, ok ? "succeeded" : "failed");
    return true;
  }
}
