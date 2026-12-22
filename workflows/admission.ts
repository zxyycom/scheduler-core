import { State } from '../src/state.ts';

const state = new State({ conditions: { A: false }, limits: { submit: 2 } });
const shared = { requires: ['A'], mutex: ['writer'] };
state.edit({ add: [
  { id: 'small', ...shared, uses: { submit: 1 } },
  { id: 'large', ...shared, uses: { submit: 2 } },
], revision: state.revision, move: [
  { target: { kind: 'start', id: 'large' }, before: { kind: 'start', id: 'small' } },
] });

function pick(graph: State, step: string) {
  const { result } = graph.select();
  console.log(step, '选中', result?.id ?? null);
  return result;
}

pick(state, 'A 关闭，额度 2');
state.setLimit('submit', 0);
state.setCondition('A', true);
pick(state, 'A 开启，额度 0');
state.setLimit('submit', 2);
const preview = state.select(undefined, { preview: true });
if (!preview) throw new Error('两项均满足额度，但选择预演为空，无法比较队列顺序');
if (preview.change.kind !== 'running') throw new Error(`选择预演返回了意外的变更：${preview.change.kind}`);
console.log('额度 2，预演选中', preview.change.id, '实际在途', state.usage().running);
state.setLimit('submit', 1);
const sent = pick(state, '额度降至 1');
if (sent?.id !== 'small') throw new Error('未取得 small 的票据，无法对比改锁和等待回收');

const expanded = 3;
state.setLimit('submit', expanded);
const trial = state.fork();
pick(trial, `分支：额度升至 ${expanded}，仍共用 writer`);
trial.edit({ update: [{ id: 'large', mutex: ['backup'] }] });
pick(trial, '分支：large 改用 backup');

pick(state, `原图：额度同为 ${expanded}，仍共用 writer`);
console.log('原图回收', sent.id, '结算', state.settle(sent).result);
pick(state, '原图：回收后');
