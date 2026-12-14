import assert from 'node:assert/strict';

const json = value => JSON.parse(JSON.stringify(value));

// Probe the default path before a full enumeration could repair stale entries.
function checkOrder(state, ...ids) {
  const head = state.select(undefined, { preview: true });
  assert.equal(head?.change.id, ids[0]);
  assert.deepEqual(state.eligible(), ids);
  return head;
}

export function checkIsolation(State) {
  const state = new State({ conditions: { open: false }, limits: { q: 1 } });
  state.edit({ add: [
    { id: 'local' },
    { id: 'gate', priority: 3, requires: ['open'] },
    { id: 'lock', priority: 2, mutex: ['m'] },
    { id: 'quota', priority: 2, uses: { q: 1 } },
    { id: 'tail' },
    { id: 'warm', priority: 1 },
    { id: 'owner', priority: 4, mutex: ['m'], uses: { q: 1 } },
  ] });
  const { result: owner } = state.select();
  assert.equal(owner.id, 'owner');
  assert.equal(state.select().result.id, 'warm');
  const base = json(state.snapshot());
  const stale = checkOrder(state, 'local', 'tail');

  const branch = state.fork();
  checkOrder(branch, 'local', 'tail');
  branch.edit({ update: [{ id: 'gate', requires: [] }] });
  checkOrder(branch, 'gate', 'local', 'tail');
  checkOrder(state, 'local', 'tail');

  const calls = [];
  const preview = state.select(ids => {
    calls.push([...ids]);
    return ids.at(-1);
  }, { preview: true });
  assert.equal(preview.identity, null);
  assert.deepEqual(state.snapshot(), base);
  const restored = State.restore(base);
  assert.throws(() => restored.apply(preview));
  checkOrder(restored, 'local', 'tail');
  const { result: ticket, delta } = state.apply(preview);
  assert.deepEqual(calls, [['local', 'tail']]);
  assert.equal(ticket.id, 'tail');
  assert.deepEqual(delta.change, { kind: 'running', id: 'tail', run: ticket.run });
  assert.deepEqual(delta.change, preview.change);
  assert.throws(() => state.apply(stale));
  checkOrder(state, 'local');

  // quota wakes first; lock was registered earlier at the same priority.
  const raised = state.setLimit('q', 2);
  checkOrder(state, 'quota', 'local');
  const released = state.settle(owner);
  assert.equal(released.result, true);
  checkOrder(state, 'lock', 'quota', 'local');
  const history = json([delta, raised.delta, released.delta]);
  assert.equal(state.revision, base.revision + history.length);
  const replay = State.restore(base, history);
  assert.deepEqual(replay.snapshot(), state.snapshot());
  checkOrder(replay, 'lock', 'quota', 'local');
  assert.deepEqual(replay.settle(ticket), { result: false, delta: null });
  assert.equal(replay.settle(replay.ticket(ticket.id, ticket.run)).result, true);
  replay.setCondition('open', true);
  checkOrder(replay, 'gate', 'lock', 'quota', 'local');
  assert.equal(state.ticket(ticket.id, ticket.run), ticket);
  assert.equal(state.select().result.id, 'lock');
}
