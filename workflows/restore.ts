import { State } from '../src/state.ts';

const state = new State();
state.add({ id: 'source' });
state.add({ id: 'publish' });
const snapshot = state.snapshot();
const { result: trial } = state.fork().select();
const { result: sent, delta: selected } = state.select();
if (!trial || !sent || !selected) throw new Error('缺少分支票据、原图票据或选择增量，无法比较执行身份');

console.log('改边前可选', state.eligible());
const { delta: edited } = state.edit({
  update: [{ id: 'publish', dependsOn: [sent.id] }],
  add: [{ id: 'report', observes: [sent.id] }],
});
if (!edited) throw new Error('缺少改边增量，无法恢复两种前置关系');
console.log('改边后可选', state.eligible(), '版本', state.revision);

const saved: unknown = JSON.parse(JSON.stringify(snapshot));
const deltas: unknown = JSON.parse(JSON.stringify([selected, edited]));
const restored = State.restore(saved, deltas);
console.log('恢复后、回执前可选', restored.eligible(), '版本', restored.revision);
console.log('用推演分支的身份取票', restored.ticket(trial.id, trial.run)?.id ?? null);
const receipt = restored.settle(sent);
console.log('旧票据结算', receipt.result, '增量', receipt.delta, '在途', restored.query({ status: 'running' }));
const current = restored.ticket(sent.id, sent.run);
if (!current) throw new Error('恢复后无法按原执行身份取回在途票据');
const succeeded = false;
const { result: accepted } = restored.settle(current, succeeded);
console.log(current.id, '宿主报告', succeeded ? '成功' : '失败', '结算受理', accepted);
console.log('结算后首次可选', restored.eligible(), '阻断', restored.query({ status: 'blocked' }));

const before = restored.revision;
const preview = restored.select(ids => {
  console.log('调用策略，候选', ids);
  return ids.includes('report') ? 'report' : null;
}, { preview: true });
console.log('预演后可选', restored.eligible(), '版本未变', restored.revision === before);
if (!preview) throw new Error('未得到 report 的选择预演，无法观察提交');
const { result: ticket } = restored.apply(preview);
console.log('提交取票', ticket?.id ?? null, '在途', restored.query({ status: 'running' }), '版本已变', restored.revision !== before);
