import { flag, integer, items, name, record } from "./model.ts";

export type TriggerKey = { rule: string; object: string };
export type TriggerRule = TriggerKey & (
  | { kind: "time"; at: number | null; everyMs?: number }
  | { kind: "threshold"; below: number; reset: number }
  | { kind: "event"; debounceMs?: number }
);

// at 与 now 均为绝对毫秒。version 在同一 (rule, object) 内严格递增，首个版本可为 0。
export type TriggerPlan = TriggerKey & { version: number; at: number | null };
export type TriggerObservation = TriggerKey & { version: number; at: number; value?: number; preview?: boolean };
export type TriggerRecord = TriggerKey & { occurrence: number; at: number };

type Progress = {
  rule: TriggerRule;
  paused: boolean;
  occurrence: number;
  version: number | null;
  next: number | null;
  armed: boolean;
};
export type TriggerSnapshot = { version: 1; entries: Progress[] };

export interface TriggerClock {
  now(): number;
  schedule(at: number, wake: () => void): () => void;
}

function finite(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`${path}: expected a finite number`);
  return value;
}

function instant(value: unknown, path: string) {
  return value === null ? null : integer(value, path);
}

function readRule(input: unknown, path: string): TriggerRule {
  const raw = record(input, path);
  const rule = name(raw.rule, `${path}.rule`);
  const object = name(raw.object, `${path}.object`);
  const { kind } = raw;
  switch (kind) {
    case "time": {
      record(raw, path, ["rule", "object", "kind", "at", "everyMs"]);
      const at = instant(raw.at, `${path}.at`);
      const everyMs = raw.everyMs === undefined ? undefined : integer(raw.everyMs, `${path}.everyMs`, 1);
      return everyMs ? { rule, object, kind, at, everyMs } : { rule, object, kind, at };
    }
    case "threshold": {
      record(raw, path, ["rule", "object", "kind", "below", "reset"]);
      const below = finite(raw.below, `${path}.below`);
      const reset = finite(raw.reset, `${path}.reset`);
      if (reset < below) throw new RangeError(`${path}.reset: expected >= below`);
      return { rule, object, kind, below, reset };
    }
    case "event": {
      record(raw, path, ["rule", "object", "kind", "debounceMs"]);
      const debounceMs = raw.debounceMs === undefined ? 0 : integer(raw.debounceMs, `${path}.debounceMs`);
      return { rule, object, kind, debounceMs };
    }
    default: throw new TypeError(`${path}.kind: expected time, threshold or event`);
  }
}

function key(rule: string, object: string) {
  return JSON.stringify([rule, object]);
}

function occurrence(entry: Progress, at: number): TriggerRecord {
  const { rule, object } = entry.rule;
  return { rule, object, at, occurrence: integer(entry.occurrence + 1, "occurrence") };
}

export class Triggers {
  #entries = new Map<string, Progress>();

  constructor(rules: readonly TriggerRule[]) {
    for (const [i, input] of items(rules, "rules").entries()) {
      const rule = readRule(input, `rules[${i}]`);
      this.#add({
        rule, paused: false, occurrence: 0, version: null,
        next: rule.kind === "time" ? rule.at : null, armed: rule.kind === "threshold",
      });
    }
  }

  #add(entry: Progress) {
    const id = key(entry.rule.rule, entry.rule.object);
    if (this.#entries.has(id)) throw new Error(`Duplicate trigger ${id}`);
    this.#entries.set(id, entry);
  }

  #entry(input: Record<string, unknown>, path: string) {
    const id = key(name(input.rule, `${path}.rule`), name(input.object, `${path}.object`));
    const entry = this.#entries.get(id);
    if (!entry) throw new Error(`${path}: unknown trigger ${id}`);
    return entry;
  }

  snapshot(): TriggerSnapshot {
    return { version: 1, entries: structuredClone([...this.#entries.values()]) };
  }

  static restore(input: unknown): Triggers {
    const data = record(input, "snapshot", ["version", "entries"], true);
    if (data.version !== 1) throw new Error("snapshot.version: expected 1");
    const triggers = new Triggers([]);
    for (const [i, row] of items(data.entries, "snapshot.entries").entries()) {
      const path = `snapshot.entries[${i}]`;
      const raw = record(row, path, ["rule", "paused", "occurrence", "version", "next", "armed"], true);
      const rule = readRule(raw.rule, `${path}.rule`);
      const next = instant(raw.next, `${path}.next`);
      const armed = flag(raw.armed, `${path}.armed`);
      if (armed && rule.kind !== "threshold") throw new Error(`${path}.armed: expected threshold rule`);
      if (next !== null && (rule.kind === "threshold" || (rule.kind === "event" && !rule.debounceMs))) {
        throw new Error(`${path}.next: unexpected deadline`);
      }
      triggers.#add({
        rule, next, armed, paused: flag(raw.paused, `${path}.paused`),
        occurrence: integer(raw.occurrence, `${path}.occurrence`),
        version: raw.version === null ? null : integer(raw.version, `${path}.version`),
      });
    }
    return triggers;
  }

  next(): number | null {
    let earliest: number | null = null;
    for (const { paused, next } of this.#entries.values()) {
      if (!paused && next !== null && (earliest === null || next < earliest)) earliest = next;
    }
    return earliest;
  }

  tick(now: number): TriggerRecord[] {
    integer(now, "now");
    const due = [];
    for (const entry of this.#entries.values()) {
      const { rule, next } = entry;
      if (entry.paused || next === null || next > now) continue;
      // 只补最近一轮，按原节奏算下一次，不从实际醒来的时刻起算。
      const step = rule.kind === "time" ? rule.everyMs : undefined;
      const at = step ? now - (now - next) % step : next;
      due.push({ entry, event: occurrence(entry, at), next: step ? integer(at + step, "next") : null });
    }
    // 所有时刻和序号都可表示后，再一起推进。
    for (const { entry, event, next } of due) {
      entry.occurrence = event.occurrence;
      entry.next = next;
    }
    return due.map(item => item.event).sort((a, b) => a.at - b.at);
  }

  plan(input: TriggerPlan): boolean {
    const raw = record(input, "plan", ["rule", "object", "version", "at"], true);
    const entry = this.#entry(raw, "plan");
    if (entry.rule.kind !== "time") throw new TypeError("plan: expected time rule");
    const version = integer(raw.version, "plan.version");
    const at = instant(raw.at, "plan.at");
    if (entry.version !== null && version <= entry.version) return false;
    entry.next = at;
    entry.version = version;
    return true;
  }

  observe(input: TriggerObservation): TriggerRecord[] {
    const raw = record(input, "observation", ["rule", "object", "version", "at", "value", "preview"]);
    const entry = this.#entry(raw, "observation");
    const { rule } = entry;
    if (rule.kind === "time") throw new TypeError("observation: expected threshold or event rule");
    const at = integer(raw.at, "observation.at");
    const version = integer(raw.version, "observation.version");
    if (raw.preview !== undefined && flag(raw.preview, "observation.preview")) return [];
    if (entry.version !== null && version <= entry.version) return [];

    let { next, armed } = entry;
    let due: number | null = null;
    if (rule.kind === "threshold") {
      const value = finite(raw.value, "observation.value");
      if (value < rule.below) {
        if (armed) due = at;
        armed = false;
      } else if (value >= rule.reset) armed = true;
    } else if (rule.debounceMs) {
      // 唤醒可能排在新事件之后；不要用新窗口覆盖已静默到期的旧窗口。
      if (next !== null && next <= at) due = next;
      next = Math.max(next ?? 0, integer(at + rule.debounceMs, "observation deadline"));
    } else {
      due = at;
    }
    const event = !entry.paused && due !== null ? occurrence(entry, due) : null;
    entry.version = version;
    entry.next = next;
    entry.armed = armed;
    if (!event) return [];
    entry.occurrence = event.occurrence;
    return [event];
  }

  setPaused(rule: string, paused: boolean, object?: string): void {
    flag(paused, "paused");
    if (object !== undefined) {
      this.#entry({ rule, object }, "setPaused").paused = paused;
      return;
    }
    name(rule, "rule");
    let found = false;
    for (const entry of this.#entries.values()) {
      if (entry.rule.rule !== rule) continue;
      entry.paused = paused;
      found = true;
    }
    if (!found) throw new Error(`setPaused: unknown rule ${rule}`);
  }
}

const systemClock: TriggerClock = {
  now: () => Date.now(),
  schedule(at, wake) {
    // 超过平台上限的延迟会被 setTimeout 缩为 1ms。分段等待，回调处重读时钟。
    const timer = setTimeout(wake, Math.min(0x7fff_ffff, Math.max(0, at - Date.now())));
    return () => clearTimeout(timer);
  },
};

// 先登记本轮身份，再向时钟取撤销函数；已出队的旧回调仍须核对身份。
type WakeTimer = { cancel?: () => void };

// 一次性唤醒；宿主每次变更后调 arm(triggers.next())，关闭时调 close()。
export class TriggerDriver {
  #clock: TriggerClock;
  #wake: (now: number) => void;
  #timer: WakeTimer | undefined;
  #closed = false;

  constructor(wake: (now: number) => void, clock: TriggerClock = systemClock) {
    this.#wake = wake;
    this.#clock = clock;
  }

  arm(at: number | null): void {
    if (this.#closed) return;
    instant(at, "arm.at");
    const old = this.#timer;
    this.#timer = undefined;
    old?.cancel?.();
    if (at === null) return;
    const timer: WakeTimer = {};
    this.#timer = timer;
    timer.cancel = this.#clock.schedule(at, () => {
      if (this.#timer !== timer) return;
      this.#timer = undefined;
      const now = integer(this.#clock.now(), "clock.now");
      if (now < at) this.arm(at);
      else this.#wake(now);
    });
  }

  close(): void {
    this.arm(null);
    this.#closed = true;
  }
}
