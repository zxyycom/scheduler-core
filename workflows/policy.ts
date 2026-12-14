import { State } from '../src/state.ts';

const preferred = 'S2';

for (const fill of [false, true]) {
  console.log(fill ? '\n允许补位' : '只等首选');
  const state = new State({ limits: { submit: 1 } });
  state.add({ id: 'S1', uses: { submit: 1 } });
  state.add({ id: 'S2', uses: { submit: 1 } });
  state.add({ id: 'local' });

  function choose(ids: readonly string[]) {
    console.log('可选', ids);
    if (ids.includes(preferred)) return preferred;
    return fill ? (ids[0] ?? null) : null;
  }

  const first = state.select();
  console.log('首次发出', first);
  if (!first) continue;
  console.log('在途时选择', state.select(choose));
  console.log('宿主回收', first);
  state.settle(first);
  console.log('回收后选择', state.select(choose));
}
