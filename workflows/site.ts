import { State, type Ticket } from '../src/state.ts';

for (const replay of [false, true]) {
  console.log(replay ? '\n重送旧回执' : '正常回收');
  const state = new State({ limits: { submit: 1 }, conditions: { A: true, B: true } });
  const uses = { submit: 1 };
  const inFlight = new Set<Ticket>();

  function send(step: string) {
    const { result: ticket } = state.select();
    if (ticket) inFlight.add(ticket);
    console.log(step, '发出', ticket?.id ?? null, '宿主在途', [...inFlight].map(t => t.id));
    return ticket;
  }

  function finish(ticket: Ticket) {
    inFlight.delete(ticket);
    console.log('回收', ticket.id, '结算', state.settle(ticket).result);
  }

  state.add({ id: 'A1', requires: ['A'], uses });
  state.add({ id: 'A2', requires: ['A'], uses });
  const first = send('首次选择');
  if (!first) throw new Error('首次未取得票据，无法观察关站时的在途任务');

  state.setCondition('A', false);
  state.add({ id: 'B1', requires: ['B'], uses });
  send('追加 B1 后');
  finish(first);
  const second = send('首次回收后');
  if (!second) throw new Error('回收后未取得第二张票据，无法比较旧回执的影响');

  state.setCondition('A', true);
  if (replay) {
    const { result, delta } = state.settle(first);
    console.log('重送', first.id, '结算', result, '增量', delta);
  }
  send('开启 A 后');
  finish(second);
  send('第二次回收后');
}
