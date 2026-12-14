import { State } from '../src/state.ts';

type Ticket = NonNullable<ReturnType<State['select']>>;

for (const replay of [false, true]) {
  console.log(replay ? '\n重送旧回执' : '正常回收');
  const state = new State({ limits: { submit: 1 }, conditions: { A: true, B: true } });
  const uses = { submit: 1 };
  const inFlight = new Set<Ticket>();

  function send(step: string) {
    const ticket = state.select();
    if (ticket) inFlight.add(ticket);
    console.log(step, '发出', ticket, '宿主在途', [...inFlight]);
    return ticket;
  }

  function finish(ticket: Ticket) {
    inFlight.delete(ticket);
    console.log('宿主回收', ticket, '宿主在途', [...inFlight]);
    state.settle(ticket);
  }

  state.add({ id: 'A1', requires: ['A'], uses });
  state.add({ id: 'A2', requires: ['A'], uses });
  const first = send('首次选择');
  if (!first) continue;

  state.setCondition('A', false);
  state.add({ id: 'B1', requires: ['B'], uses });
  send('关闭 A 并追加 B1 后');
  finish(first);
  const second = send('首次回收后');
  if (!second) continue;

  state.setCondition('A', true);
  if (replay) console.log('重送', first, 'settle 返回', state.settle(first));
  send('恢复 A 后');
  finish(second);
  send('第二次回收后');
}
