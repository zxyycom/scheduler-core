import { State } from '../src/state.ts';

const state = new State({ limits: { gpu: 3, cpu: 1 } });
state.edit({ add: [
  { id: 'A', uses: { gpu: 3, cpu: 1 } },
  { id: 'B' },
  { id: 'nextCPU', uses: { cpu: 1 } },
  { id: 'nextGPU', uses: { gpu: 1 } },
] });
const { result: a } = state.select();
const { result: b } = state.select();
if (a?.id !== 'A' || b?.id !== 'B') throw new Error('未取得 A、B 两张票据，无法观察在途转交');

function show(graph: State, step: string) {
  const running = graph.query({ status: 'running' });
  const uses = Object.fromEntries(running.map(id => [id, graph.get(id)?.task.uses]));
  console.log(step, '版本', graph.revision, '在途占用', uses, '额度', graph.usage().quotas);
  console.log('GPU 持有者', graph.query({ status: 'running', uses: 'gpu' }), '可选', graph.eligible());
}

state.setLimit('gpu', 1);
const snapshot = state.snapshot();
show(state, 'GPU 上限降至 1');
const reduced = state.setUsage(a, { gpu: 2, cpu: 1 });
console.log('A 减少一份 GPU', reduced.result);
show(state, '净减后');
if (!reduced.delta) throw new Error('缺少净减增量，无法从降额时恢复');

// CPU 净减一份不能抵消 GPU 净增一份；拒绝时连 CPU 也不能释放。
const denied = state.setUsage([{ ticket: a, uses: {} }, { ticket: b, uses: { gpu: 3 } }]);
console.log('A 归还全部，B 申请三份 GPU', denied.result, '增量', denied.delta);
show(state, '超额申请后');

// 把接收方排在前面，按单项依次检查会误拒这次等量转交。
const preview = state.setUsage([
  { ticket: b, uses: { gpu: 2 } },
  { ticket: a, uses: { cpu: 1 } },
], { preview: true });
if (!preview) throw new Error('缺少等量转交预演，无法比较提交前后');
show(state, '预演后');
const transferred = state.apply(preview);
console.log('提交等量转交', transferred.result);
show(state, '提交后');
if (!transferred.delta) throw new Error('缺少转交增量，无法恢复在途占用');

const saved: unknown = JSON.parse(JSON.stringify(snapshot));
const deltas: unknown = JSON.parse(JSON.stringify([reduced.delta, transferred.delta]));
const restored = State.restore(saved, deltas);
show(restored, '增量恢复后');
// 先让两个候选都实际受阻，再看每次结算能否唤醒对应的候选。
const early = restored.select().result;
if (early) throw new Error(`在途占用尚未释放，误派了 ${early.id}`);
for (const sent of [a, b]) {
  const current = restored.ticket(sent.id, sent.run);
  if (!current) throw new Error(`恢复后无法取回 ${sent.id} 的在途票据`);
  console.log('回收', sent.id, '结算', restored.settle(current).result);
  show(restored, '结算后');
  const next = restored.select().result;
  console.log('实际派发', next?.id ?? null);
  if (next) console.log('立即回收', next.id, '结算', restored.settle(next).result);
}
show(restored, '最后一次回收后');
