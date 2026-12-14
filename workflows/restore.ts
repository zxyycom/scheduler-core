import { State } from '../src/state.ts';

const state = new State();
state.add({ id: 'source' });
const trial = state.fork().select();
const sent = state.select();
if (!trial || !sent) throw new Error('原图和推演分支都需要选出 source，才能比较执行身份');

state.add({ id: 'publish' });
console.log('改边前可选', state.eligible());
state.edit({
  update: [{ id: 'publish', dependsOn: [sent.id] }],
  add: [{ id: 'report', observes: [sent.id] }],
});
console.log('改边后可选', state.eligible());

const saved: unknown = JSON.parse(JSON.stringify(state.snapshot()));
const restored = State.restore(saved);
console.log('恢复后、回执前可选', restored.eligible());
console.log('用推演分支的身份取票', restored.ticket(trial.id, trial.run)?.id ?? null);
const accepted = restored.settle(sent);
console.log('旧票据结算', accepted, '在途', restored.query({ status: 'running' }));
const current = restored.ticket(sent.id, sent.run);
if (!current) throw new Error('恢复后无法按原执行身份取回在途票据');
const succeeded = false;
console.log(current.id, '宿主报告', succeeded ? '成功' : '失败', '结算受理', restored.settle(current, succeeded));
console.log('结算后首次可选', restored.eligible(), '阻断', restored.query({ status: 'blocked' }));
