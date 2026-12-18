import assert from "node:assert/strict";
import { test } from "node:test";
import { TriggerDriver, Triggers } from "../src/triggers.ts";

const start = 1_800_000_000_123;
const minute = (n: number) => start + n * 60_000;
const second = (n: number) => start + n * 1_000;

// 连续实例和中途重启的实例分别与同一份手算轨迹比较。
function branches(live: Triggers) {
  const saved: unknown = JSON.parse(JSON.stringify(live.snapshot()));
  return [live, Triggers.restore(saved)];
}

test("单次只发一次；每五分钟巡检在 16 分钟只补 15，20 分钟回到原节奏", () => {
  const once = { rule: "once", object: "A" };
  const poll = { rule: "poll", object: "A" };
  const live = new Triggers([
    { ...once, kind: "time", at: minute(5) },
    { ...poll, kind: "time", at: minute(5), everyMs: 300_000 },
  ]);
  assert.deepEqual(live.tick(minute(5) - 1), []);
  assert.deepEqual(live.tick(minute(5)), [
    { ...once, at: minute(5), occurrence: 1 }, { ...poll, at: minute(5), occurrence: 1 },
  ]);
  for (const t of branches(live)) {
    assert.deepEqual(t.tick(minute(5)), []);
    assert.equal(t.next(), minute(10));
    assert.deepEqual(t.tick(minute(16)), [{ ...poll, at: minute(15), occurrence: 2 }]);
    assert.equal(t.next(), minute(20));
    assert.deepEqual(t.tick(minute(20)), [{ ...poll, at: minute(20), occurrence: 3 }]);
    t.setPaused("poll", true);
    assert.equal(t.next(), null);
    assert.deepEqual(t.tick(minute(36)), []);
    t.setPaused("poll", false);
    assert.deepEqual(t.tick(minute(36)), [{ ...poll, at: minute(35), occurrence: 4 }]);
    assert.equal(t.next(), minute(40));
  }
});

test("策略提前 A、停检 B；旧计划、原唤醒和暂停期间不派发", () => {
  const a = { rule: "check", object: "A" };
  const b = { rule: "check", object: "B" };
  const live = new Triggers([a, b].map(key => ({ ...key, kind: "time", at: minute(10) })));
  assert.ok(live.plan({ ...a, at: minute(3), version: 2 }));
  assert.ok(live.plan({ ...b, at: null, version: 2 }));
  assert.equal(live.next(), minute(3));
  assert.deepEqual(live.tick(minute(3)), [{ ...a, at: minute(3), occurrence: 1 }]);
  assert.deepEqual(live.tick(minute(10)), []);
  live.setPaused("check", true, "A");
  live.plan({ ...a, at: minute(12), version: 3 });
  for (const t of branches(live)) {
    assert.equal(t.plan({ ...a, at: minute(10), version: 2 }), false);
    assert.equal(t.plan({ ...b, at: minute(10), version: 2 }), false);
    assert.equal(t.next(), null);
    assert.deepEqual(t.tick(minute(13)), []);
    t.setPaused("check", false);
    assert.deepEqual(t.tick(minute(13)), [{ ...a, at: minute(12), occurrence: 2 }]);
    assert.equal(t.next(), null);
  }
});

const balance = { rule: "low", object: "A" };
const threshold = { ...balance, kind: "threshold", below: 20, reset: 30 } as const;

test("40、19、18、21、30、19：低于 20 提醒，到 30 才重新允许", () => {
  const live = new Triggers([threshold]);
  assert.deepEqual(live.observe({ ...balance, at: second(0), version: 0, value: 40 }), []);
  assert.deepEqual(live.observe({ ...balance, at: second(1), version: 1, value: 19 }),
    [{ ...balance, at: second(1), occurrence: 1 }]);
  for (const t of branches(live)) {
    const alerts = [18, 21, 30, 19].flatMap((value, i) =>
      t.observe({ ...balance, at: second(i + 2), version: i + 2, value }));
    assert.deepEqual(alerts, [{ ...balance, at: second(5), occurrence: 2 }]);
  }
});

test("同步 100 → 10 → 100 留住低水位；预演、同值和旧序号不能额外提醒或复位", () => {
  const live = new Triggers([threshold]);
  const input = { ...balance, at: start };
  const alerts = [100, 10, 100].flatMap((value, version) => live.observe({ ...input, version, value }));
  assert.deepEqual(alerts, [{ ...input, occurrence: 1 }]);
  for (const t of branches(live)) {
    assert.deepEqual(t.observe({ ...input, version: 2, value: 10 }), []);
    assert.deepEqual(t.observe({ ...input, version: 3, value: 20 }), []);
    assert.deepEqual(t.observe({ ...input, version: 4, value: 10, preview: true }), []);
    assert.deepEqual(t.observe({ ...input, version: 4, value: 10 }), [{ ...input, occurrence: 2 }]);
    assert.deepEqual(t.observe({ ...input, version: 3, value: 100 }), []);
    assert.deepEqual(t.observe({ ...input, version: 5, value: 10 }), []);
    assert.deepEqual(t.observe({ ...input, version: 6, value: 29 }), []);
    assert.deepEqual(t.observe({ ...input, version: 7, value: 19 }), []);
  }
});

const a = { rule: "change", object: "A" };
const b = { rule: "change", object: "B" };
const changed = { ...a, kind: "event", debounceMs: 10_000 } as const;

test("即时事件只暂停 A，不阻塞 B；恢复后重送暂停期的旧版本仍无效", () => {
  const live = new Triggers([a, b].map(key => ({ ...key, kind: "event" })));
  live.setPaused(a.rule, true, a.object);
  assert.deepEqual(live.observe({ ...a, at: start, version: 0 }), []);
  assert.deepEqual(live.observe({ ...b, at: start, version: 0 }), [{ ...b, at: start, occurrence: 1 }]);
  for (const t of branches(live)) {
    t.setPaused(a.rule, false);
    assert.deepEqual(t.observe({ ...a, at: start, version: 0 }), []);
    assert.deepEqual(t.observe({ ...a, at: second(1), version: 1 }), [{ ...a, at: second(1), occurrence: 1 }]);
  }
});

test("A 在 0、4 秒，B 在 2 秒变化：各自静默 10 秒，B 先 A 后", () => {
  const live = new Triggers([changed, { ...changed, ...b }]);
  assert.deepEqual(live.observe({ ...a, at: second(0), version: 0 }), []);
  assert.deepEqual(live.observe({ ...b, at: second(2), version: 0 }), []);
  assert.deepEqual(live.observe({ ...a, at: second(4), version: 1 }), []);
  for (const t of branches(live)) {
    assert.deepEqual(t.observe({ ...a, at: second(8), version: 1 }), []);
    assert.deepEqual(t.tick(second(10)), []);
    assert.equal(t.next(), second(12));
    assert.deepEqual(t.tick(second(12)), [{ ...b, at: second(12), occurrence: 1 }]);
    assert.equal(t.next(), second(14));
    assert.deepEqual(t.tick(second(14)), [{ ...a, at: second(14), occurrence: 1 }]);
    assert.equal(t.next(), null);
  }
});

test("定时器迟到，新事件不能吞掉已到期的一轮；回拨也不缩短静默期", () => {
  const t = new Triggers([changed]);
  t.observe({ ...a, at: second(0), version: 0 });
  assert.deepEqual(t.observe({ ...a, at: second(12), version: 1 }), [{ ...a, at: second(10), occurrence: 1 }]);
  assert.deepEqual(t.observe({ ...a, at: second(11), version: 2 }), []);
  assert.equal(t.next(), second(22));
  assert.deepEqual(t.tick(second(22)), [{ ...a, at: second(22), occurrence: 2 }]);
});

test("重排、撤销和关闭后即使旧回调已经出队也失效；早醒重等，迟醒取实际时间", () => {
  let now = start;
  const calls: number[] = [];
  const waiting = new Map<() => void, number>();
  const driver = new TriggerDriver(at => calls.push(at), {
    now: () => now,
    schedule(at, wake) {
      waiting.set(wake, at);
      return () => waiting.delete(wake);
    },
  });
  function pending(at: number) {
    assert.equal(waiting.size, 1);
    const [wake] = waiting.keys();
    assert.ok(wake);
    assert.equal(waiting.get(wake), at);
    return wake;
  }
  driver.arm(second(10));
  const old = pending(second(10));
  driver.arm(second(5));
  const early = pending(second(5));
  waiting.delete(early);
  early();
  const active = pending(second(5));
  now = second(11);
  old();
  assert.deepEqual(calls, []);
  waiting.delete(active);
  active();
  active();
  assert.deepEqual(calls, [now]);
  driver.arm(second(15));
  const paused = pending(second(15));
  driver.arm(null);
  now = second(15);
  paused();
  assert.equal(waiting.size, 0);
  assert.deepEqual(calls, [second(11)]);
  driver.arm(second(20));
  const closed = pending(second(20));
  driver.close();
  driver.arm(second(25));
  now = second(30);
  closed();
  assert.equal(waiting.size, 0);
  assert.deepEqual(calls, [second(11)]);
});

test("拒绝零周期、重复身份、未知快照版本和带到期时刻的阈值快照", () => {
  assert.throws(() => new Triggers([{ ...a, kind: "time", at: start, everyMs: 0 }]), /everyMs/);
  assert.throws(() => new Triggers([changed, changed]), /Duplicate trigger/);
  const saved = new Triggers([threshold]).snapshot();
  assert.throws(() => Triggers.restore({ ...saved, version: 2 }), /snapshot.version/);
  const [entry] = saved.entries;
  assert.ok(entry);
  entry.next = start;
  assert.throws(() => Triggers.restore(saved), /next/);
});
