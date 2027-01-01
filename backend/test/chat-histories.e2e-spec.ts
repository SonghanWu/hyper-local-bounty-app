/**
 * Random histories of one gig's chat on two servers, checked after every step
 * against a simple model. A failure prints its seed and steps: CHAT_SEEDS=17
 * replays it, CHAT_SEED_COUNT=200 runs more.
 */
import { randomUUID } from 'crypto';
import { io, Socket } from 'socket.io-client';
import { AgentsService } from '../src/agents/agents.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { OrderStatus } from '../src/orders/order.entity';
import { SafetyService } from '../src/safety/safety.service';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';
import { secondServer } from './two-servers';

const SEEDS =
  process.env.CHAT_SEEDS?.split(',').map(Number) ??
  Array.from({ length: Number(process.env.CHAT_SEED_COUNT ?? 40) }, (_, i) => i + 1);

jest.setTimeout(30000);

/** mulberry32, as in money-journeys */
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let h: Harness;
let other: Harness;
const pushes: string[] = [];

beforeAll(async () => {
  h = await Harness.start();
  other = await secondServer(h);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const server of [h, other]) {
    jest.spyOn(server.get(NotificationsService), 'sendToUser').mockImplementation(async (to, _title, _body, data: any) => {
      if (data?.type === 'CHAT_MESSAGE') pushes.push(to);
    });
  }
});
afterAll(async () => {
  await other.stop();
  await h.stop();
});

interface Said {
  id: string;
  from: User;
  /** Which acceptance it was written under */
  turn: string;
  agent: boolean;
}

async function history(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T>(of: T[]) => of[Math.floor(r() * of.length)];
  const server = () => pick([h, other]);
  const [ann, ben, cat] = [await h.user('Ann'), await h.user('Ben'), await h.user('Cat')];
  const everyone = [ann, ben, cat];
  const { agent } = await h.get(AgentsService).createKey(ann, { name: 'Robo' });
  const { id: orderId } = await h.paidOrder(ann);
  await h.set(orderId, { agentKeyId: agent.id });

  const said: Said[] = [];
  const blocked = new Set<string>();
  const deleted = new Set<string>();
  const sockets = new Map<string, Socket>();
  const got = new Map<Socket, string[]>();
  const open: Socket[] = [];
  const turnOf = (o: { helperId: string; acceptedAt: Date }) => `${o.helperId} ${o.acceptedAt?.getTime()}`;

  const helpers = new Set<string>();
  /** Whether the helper of now reads what was written in that turn: their own, or any if nobody else ever helped. */
  const isTheirs = (turn: string, now: string) => turn === now || helpers.size === 1;

  const connect = async (user: User) => {
    sockets.get(user.id)?.disconnect();
    const socket = io(server().url + '/chat', { auth: { token: h.token(user) }, reconnection: false, forceNew: true });
    open.push(socket);
    sockets.set(user.id, socket);
    got.set(socket, []);
    socket.on('new_message', (m) => got.get(socket).push(m.id));
    await new Promise((resolve) => socket.once('connect', () => resolve(null)));
  };
  const join = async () => {
    for (const [id, socket] of sockets) if (!deleted.has(id)) await socket.timeout(3000).emitWithAck('join_chat', { orderId });
  };

  /** Who the helper was when the agent last read the gig. */
  let agentRead: string | undefined;
  /** Sends, and checks the answer, what each socket heard and who was buzzed. */
  const say = async (from: User, how: 'new' | 'again' | 'agent') => {
    const order = await h.order(orderId);
    const earlier = how === 'again' ? pick(said.filter((s) => s.from === from && !s.agent)) : undefined;
    const id = earlier?.id ?? randomUUID();
    // The helper they have in mind, who may be gone by now
    const to = how === 'agent' ? order.helperId : from === ann ? pick([ben.id, cat.id, order.helperId, undefined]) : ann.id;
    const otherId = from === ann ? order.helperId : ann.id;
    let fits =
      (from === ann || from.id === order.helperId) &&
      !!otherId &&
      (!to || to === otherId) &&
      !blocked.has([from.id, otherId].sort().join()) &&
      !deleted.has(otherId) &&
      order.status !== OrderStatus.CANCELLED;
    if (how === 'agent') {
      const now = said.filter((s) => isTheirs(s.turn, turnOf(order)));
      const lastReply = now.map((s) => s.from !== ann).lastIndexOf(true);
      fits &&= order.status === OrderStatus.ACCEPTED && now.slice(lastReply + 1).filter((s) => s.agent).length < 3;
      // After a handover it has to look who it is writing to
      fits &&= !agentRead || agentRead === order.helperId;
    }
    const heard = new Map([...got].map(([socket, ids]) => [socket, ids.length]));
    const buzzed = pushes.length;
    let ok: boolean;
    if (how === 'agent') {
      ok = await server().get(AgentsService).sendMessage(agent, orderId, 'news?', id).then(() => true, () => false);
    } else {
      const answer = await sockets.get(from.id).timeout(3000).emitWithAck('send_message', { id, orderId, message: 'Hi', to });
      ok = !!answer.success;
    }
    if (how === 'agent' && !ok) await server().get(AgentsService).getGig(agent, orderId);
    if (how === 'agent' && order.helperId) agentRead = order.helperId;
    log.push(`${from.name} ${how} to=${everyone.find((u) => u.id === to)?.name} -> ${ok}`);
    expect(ok).toBe(!!earlier || fits);
    if (ok && !earlier) said.push({ id, from, turn: turnOf(order), agent: how === 'agent' });
    await new Promise((resolve) => setTimeout(resolve, 40));

    const turn = turnOf(order);
    // Sent again by one who left: the owner's chat must not turn back to them
    const isHere = from === ann || from.id === order.helperId;
    for (const [userId, socket] of sockets) {
      const reads = userId === ann.id || (userId === order.helperId && isTheirs((earlier ?? { turn }).turn, turn));
      const expected = ok && isHere && reads && !deleted.has(userId) && socket.connected ? [id] : [];
      expect([userId === ann.id, got.get(socket).slice(heard.get(socket))]).toEqual([userId === ann.id, expected]);
    }
    expect(pushes.slice(buzzed)).toEqual(ok && !earlier ? [otherId] : []);
  };

  const check = async () => {
    const order = await h.order(orderId);
    for (const user of everyone.filter((u) => !deleted.has(u.id))) {
      const { status, body } = await server().http('GET', `/chat/${orderId}/messages`, { as: user });
      if (user !== ann && user.id !== order.helperId) {
        expect(status).toBe(403);
        continue;
      }
      const mine = said.filter((s) => user === ann || isTheirs(s.turn, turnOf(order)));
      expect(body.messages.map((m: any) => m.id)).toEqual(mine.map((s) => s.id));
    }
  };

  try {
    for (const user of everyone) await connect(user);
    for (let step = 0; step < 20 && !deleted.has(ann.id); step++) {
      const order = await h.order(orderId);
      const alive = everyone.filter((u) => !deleted.has(u.id));
      const helper = alive.find((u) => u.id === order.helperId);
      const op = pick(['send', 'send', 'send', 'send', 'again', 'agent', 'agent', 'accept', 'accept', 'drop', 'block', 'unblock', 'cancel', 'delete', 'reconnect']);
      const who = pick(alive);
      await join();
      const tried = async (name: string, work: () => Promise<unknown>) =>
        log.push(`${name} -> ${await work().then(() => 'ok', (e) => e.message)}`);
      if (op === 'send') await say(helper && r() < 0.4 ? helper : who, 'new');
      else if (op === 'again' && said.some((s) => s.from === who && !s.agent)) await say(who, 'again');
      else if (op === 'agent') await say(ann, 'agent');
      else if (op === 'accept') {
        const next = pick([ben, cat].filter((u) => !deleted.has(u.id)));
        if (next) await tried(`${next.name} accepts`, () => server().orders.acceptOrder(orderId, next.id).then(() => helpers.add(next.id)));
      } else if (op === 'drop' && helper) {
        await tried(`${helper.name} drops`, () => server().orders.cancelOrder(orderId, helper.id));
      } else if (op === 'block' || op === 'unblock') {
        const [one, two] = r() < 0.5 ? [ann, pick([ben, cat])] : [pick([ben, cat]), ann];
        const safety = server().get(SafetyService);
        const pair = [one.id, two.id].sort().join();
        if (op === 'block' && !deleted.has(one.id) && !deleted.has(two.id)) {
          await safety.blockUser(one.id, two.id);
          blocked.add(pair);
          log.push(`${one.name} blocks ${two.name}`);
        } else if (op === 'unblock') {
          await safety.unblockUser(one.id, two.id);
          await safety.unblockUser(two.id, one.id);
          blocked.delete(pair);
          log.push(`unblock ${one.name} ${two.name}`);
        }
      } else if (op === 'cancel' && r() < 0.3) {
        await tried('Ann cancels', () => server().orders.cancelOrder(orderId, ann.id));
      } else if (op === 'delete' && r() < 0.3) {
        const { status } = await server().http('DELETE', '/users/me', { as: who });
        log.push(`${who.name} deletes -> ${status}`);
        if (status < 300) deleted.add(who.id);
      } else if (op === 'reconnect') {
        await connect(who);
        log.push(`${who.name} reconnects`);
      }
      await check();
    }
  } finally {
    open.forEach((socket) => socket.disconnect());
  }
}

it.each(SEEDS)('seed %i', async (seed) => {
  const log: string[] = [];
  try {
    await history(seed, log);
  } catch (error) {
    error.message = `seed ${seed}\n${log.join('\n')}\n${error.message}`;
    throw error;
  }
});
