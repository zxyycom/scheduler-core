import assert from "node:assert/strict";

// Each driver receives a fresh State. Expectations come from the input order,
// not from another query of the index under test.
function take(state, id) {
  const { result, delta } = state.select();
  if (id === null) {
    assert.equal(result, null);
    assert.equal(delta, null);
  } else {
    assert.equal(result?.id, id);
  }
  return result;
}

function finish(state, ticket, ok = true) {
  assert.equal(state.settle(ticket, ok).result, true);
}

function run(state, id) {
  finish(state, take(state, id));
}

function peek(state, id) {
  const before = state.revision;
  const preview = state.select(undefined, { preview: true });
  assert.equal(state.revision, before);
  if (id === null) return assert.equal(preview, null);
  assert.equal(preview?.change.kind, "running");
  assert.equal(preview.change.id, id);
  assert.equal(preview.identity, null);
}

function pairs(state, n, high, low = {}) {
  const add = [];
  for (let i = 0; i < n; i++) {
    add.push({ id: `L${i}`, ...low }, { id: `H${i}`, priority: 1, ...high(i) });
  }
  state.edit({ add });
}

function lows(state, n) {
  for (let i = 0; i < n; i++) run(state, `L${i}`);
}

// Same committed operations in both variants. First establish the blocked
// prefix, then cross all n thresholds twice between successive dispatches.
function swing(state, n, observe) {
  state.setLimit("q", 1);
  pairs(state, n, i => ({ uses: { q: i + 2 } }), { uses: { q: 1 } });
  run(state, "L0");
  for (let i = 1; i < n; i++) {
    state.setLimit("q", n + 1);
    if (observe) peek(state, "H0");
    state.setLimit("q", 1);
    run(state, `L${i}`);
  }
}

export const scenarios = {
  plain(state, n) {
    state.edit({ add: Array.from({ length: n }, (_, i) => ({ id: `L${i}` })) });
    lows(state, n);
  },

  shared(state, n) {
    state.setCondition("gate", false);
    pairs(state, n, () => ({ requires: ["gate"] }));
    lows(state, n);
  },

  privateGates(state, n) {
    // An undefined gate is closed. No two high tasks share a blocker.
    pairs(state, n, i => ({ requires: [`gate${i}`] }));
    lows(state, n);
  },

  sparse(state, n) {
    // One briefly blocked head per 16 independent tasks.
    state.edit({ add: Array.from({ length: n }, (_, i) => ({
      id: `T${i}`, mutex: [`lock${i}`], requires: i % 16 ? [] : [`gate${i}`],
    })) });
    for (let i = 0; i < n; i += 16) {
      run(state, `T${i + 1}`);
      state.setCondition(`gate${i}`, true);
      run(state, `T${i}`);
      for (let j = i + 2; j < i + 16; j++) run(state, `T${j}`);
    }
  },

  mutex(state, n) {
    pairs(state, n, () => ({ mutex: ["shared"] }));
    for (let i = 0; i < n; i++) {
      const holder = take(state, `H${i}`);
      run(state, `L${i}`);
      finish(state, holder);
    }
  },

  alternate(state, n) {
    pairs(state, n, () => ({ requires: ["a", "b"] }));
    for (let i = 0; i < n; i++) {
      state.setCondition(i % 2 ? "a" : "b", false);
      state.setCondition(i % 2 ? "b" : "a", true);
      run(state, `L${i}`);
    }
  },

  wide(state, n) { swing(state, n, false); },
  widePreview(state, n) { swing(state, n, true); },

  anti(state, n) {
    state.setLimit("a", 1);
    state.setLimit("b", 1);
    pairs(state, n, i => ({ uses: i % 2 ? { a: 2, b: 1 } : { a: 1, b: 2 } }),
      { uses: { a: 1, b: 1 } });
    lows(state, n);
  },

  overdrawn(state, n) {
    state.setLimit("a", 2);
    state.setLimit("b", 1);
    pairs(state, n, () => ({ uses: { a: 2 } }), { uses: { b: 1 } });
    for (let i = 0; i < n; i++) {
      const holder = take(state, `H${i}`);
      state.setLimit("a", 1);
      run(state, `L${i}`); // no requirement on the overdrawn pool
      finish(state, holder);
      state.setLimit("a", 2);
    }
  },

  reopen(state, n) {
    state.edit({ add: Array.from({ length: n }, (_, i) => ({
      id: `T${i}`, requires: [i % 2 ? "b" : "a"],
    })) });
    take(state, null);
    state.setCondition("b", true);
    run(state, "T1");
    state.setCondition("a", true);
    // Waking later must not demote T0 behind T3, or T2 behind T3.
    run(state, "T0");
    for (let i = 2; i < n; i++) run(state, `T${i}`);
  },

  online(state, n) {
    state.setLimit("q", 1);
    pairs(state, n, () => ({ requires: ["gate"] }), { uses: { q: 2 } });
    take(state, null);
    for (let i = 0; i < n; i++) {
      state.edit({
        remove: [`H${i}`],
        update: [{ id: `L${i}`, priority: 2, uses: { q: 1 } }],
        add: [{ id: `N${i}`, priority: 2 }],
      });
      run(state, `L${i}`); // same priority as the new task, but older
      run(state, `N${i}`);
    }
    state.setCondition("gate", true);
    state.setLimit("q", 2);
    take(state, null);
  },

  relations(state, n) {
    const add = [];
    const paused = [];
    for (let i = 0; i < n; i++) {
      const root = `R${i}`;
      const child = `C${i}`;
      add.push({ id: root }, { id: child, priority: 1, dependsOn: [root, root] },
        { id: `O${i}`, priority: 2, observes: [child, child] });
      if (i % 4 >= 2) paused.push(child);
    }
    state.edit({ add });
    state.pause(paused);
    for (let i = 0; i < n; i++) {
      const ok = i % 2 === 0;
      finish(state, take(state, `R${i}`), ok);
      if (ok) {
        if (i % 4 === 2) {
          peek(state, `R${i + 1}`);
          state.resume([`C${i}`]);
        }
        run(state, `C${i}`);
      } else {
        assert.equal(state.get(`C${i}`).status, "blocked");
      }
      run(state, `O${i}`);
    }
  },

  full(state, n) {
    state.setMaxParallel(1);
    state.edit({ add: Array.from({ length: n }, (_, i) => ({ id: `L${i}` })) });
    for (let i = 0; i < n; i++) {
      const ticket = take(state, `L${i}`);
      peek(state, null);
      take(state, null);
      finish(state, ticket);
    }
  },
};
