import { State } from '../src/state.ts';

const state = new State();
state.add({ id: 'source' });
const sent = state.select();
if (!sent) throw new Error('未发出 source，无法观察在途恢复');

state.add({ id: 'publish' });
console.log('改边前可选', state.eligible());
state.edit({
  update: [{ id: 'publish', dependsOn: [sent.id] }],
  add: [{ id: 'report', observes: [sent.id] }],
});
console.log('改边后可选', state.eligible());

const restored = State.restore(JSON.parse(JSON.stringify(state.snapshot())));
console.log('旧票据结算', restored.settle(sent), '仍在途', restored.query({ status: 'running' }));
const current = restored.ticket(sent.id, sent.run);
if (!current) throw new Error('恢复后无法按原执行身份取回在途票据');
const succeeded = false;
console.log(current.id, '任务成功', succeeded, '结算受理', restored.settle(current, succeeded));
console.log('首次可选', restored.eligible(), '阻断', restored.query({ status: 'blocked' }));
