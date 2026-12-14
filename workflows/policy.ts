import { State } from '../src/state.ts';

const preferred = 'S2';

for (const fill of [false, true]) {
  console.log(fill ? '\n允许补位' : '只等首选');
  const state = new State({ limits: { submit: 1 } });
  const uses = { submit: 1 };
  state.add({ id: 'S1', uses });
  // 等待组回收 S1 后，首选 S2 排在 local 之后。
  state.add({ id: 'local' });
  state.add({ id: 'S2', uses });

  function choose(ids: readonly string[]) {
    const fallback = fill ? (ids[0] ?? null) : null;
    const choice = ids.includes(preferred) ? preferred : fallback;
    console.log('策略收到', ids, '返回', choice);
    return choice;
  }

  const first = state.select();
  if (!first) throw new Error('首次未取得票据，无法比较在途时的两种策略');
  console.log('首次发出', first.id);
  console.log('在途时选择', state.select(choose)?.id ?? null);
  console.log('回收', first.id, '结算', state.settle(first));
  console.log('回收后选择', state.select(choose)?.id ?? null);
}
