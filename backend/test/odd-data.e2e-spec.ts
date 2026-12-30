import { RequestMethod, Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import {
  GATEWAY_METADATA,
  GATEWAY_OPTIONS,
  MESSAGE_MAPPING_METADATA,
  MESSAGE_METADATA,
} from '@nestjs/websockets/constants';
import { createHash, createHmac, randomUUID } from 'crypto';
import { getMetadataStorage } from 'class-validator';
import * as http from 'http';
import { io, Socket } from 'socket.io-client';
import Stripe from 'stripe';
import { AgentKey } from '../src/agents/agent-key.entity';
import { ChatMessage } from '../src/chat/chat-message.entity';
import { SafetyService } from '../src/safety/safety.service';
import { Order } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/**
 * Odd data in every place of every route and socket event, and every id as
 * somebody it doesn't belong to. Routes and events are read from the running
 * app, so new ones are included without touching this file.
 */
jest.setTimeout(60_000);

let h: Harness;
const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const sockets: Socket[] = [];
const crashes: string[] = [];
const onCrash = (error: unknown) => crashes.push(String(error));

interface Route {
  method: string;
  path: string;
  key: string;
  params: string[];
  /** Field names of @Body and @Query, as far as the code says them. */
  body: string[] | null;
  query: string[];
}
interface Event {
  namespace: string;
  name: string;
}
let routes: Route[] = [];
let events: Event[] = [];

/** For handlers whose body has no DTO class. A new one of those gets every known field. */
const UNTYPED_BODIES: Record<string, string[]> = {
  'POST /auth/verify-email': ['code'],
  'POST /auth/forget-phone': ['expoPushToken'],
  'POST /users/push-token': ['expoPushToken'],
  'POST /wallet/transfer': ['toUserId', 'amount', 'platformFeePercentage'],
  'POST /mcp': ['jsonrpc', 'id', 'method', 'params'],
};

const dtoFields = (dto: any): string[] =>
  typeof dto === 'function' && dto !== Object
    ? [...new Set(getMetadataStorage().getTargetValidationMetadatas(dto, '', false, false).map((m) => m.propertyName))]
    : [];

function discover() {
  const server = (h as any).app.getHttpAdapter().getInstance();
  const registered: Array<{ method: string; path: string }> = server._router.stack
    .filter((layer: any) => layer.route)
    .flatMap((layer: any) =>
      Object.keys(layer.route.methods).map((method) => ({ method: method.toUpperCase(), path: layer.route.path })),
    );

  const handlers = new Map<string, { body: any[]; query: string[] }>();
  const known = new Set<string>();
  for (const module of h.get(ModulesContainer as Type<ModulesContainer>).values()) {
    for (const { metatype, instance } of [...module.controllers.values(), ...module.providers.values()]) {
      if (!metatype || !instance || typeof metatype !== 'function') continue;
      const proto = metatype.prototype;
      if (!proto) continue;
      const methods = Object.getOwnPropertyNames(proto).filter((name) => name !== 'constructor');
      const read = (key: string, name: string) => {
        const fn = Object.getOwnPropertyDescriptor(proto, name)?.value;
        return typeof fn === 'function' ? Reflect.getMetadata(key, fn) : undefined;
      };
      if (Reflect.getMetadata(GATEWAY_METADATA, metatype)) {
        const namespace = Reflect.getMetadata(GATEWAY_OPTIONS, metatype)?.namespace ?? '';
        for (const name of methods) {
          if (read(MESSAGE_MAPPING_METADATA, name)) events.push({ namespace, name: read(MESSAGE_METADATA, name) });
        }
        continue;
      }
      const prefix = Reflect.getMetadata(PATH_METADATA, metatype);
      if (prefix === undefined) continue;
      for (const name of methods) {
        const verb = read(METHOD_METADATA, name);
        if (verb === undefined) continue;
        const path = `/${prefix}/${read(PATH_METADATA, name)}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
        const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, metatype, name) ?? {};
        const types = Reflect.getMetadata('design:paramtypes', proto, name) ?? [];
        const info = { body: [] as any[], query: [] as string[] };
        for (const [key, { index, data }] of Object.entries<any>(args)) {
          const kind = key.split(':')[0];
          const fields = data ? [data] : dtoFields(types[index]);
          fields.forEach((f) => known.add(f));
          if (kind === '3') info.body.push(fields);
          if (kind === '4') info.query.push(...fields);
        }
        handlers.set(`${RequestMethod[verb]} ${path}`, info);
      }
    }
  }
  // @All registers every method there is, WebDAV's too
  const usual = registered.filter(
    ({ method, path }) => !handlers.has(`ALL ${path}`) || ['GET', 'POST', 'DELETE'].includes(method),
  );
  routes = usual.map(({ method, path }) => {
    const key = `${method} ${path}`;
    const info = handlers.get(key) ?? handlers.get(`ALL ${path}`);
    if (!info) throw new Error(`No handler found for ${key}`);
    const fields = info.body.flat();
    return {
      method,
      path,
      key,
      params: (path.match(/:\w+/g) ?? []).map((p) => p.slice(1)),
      body: info.body.length || UNTYPED_BODIES[key] ? (fields.length ? fields : (UNTYPED_BODIES[key] ?? [...known, 'code', 'expoPushToken'])) : null,
      query: info.query,
    };
  });
}

// ---------------------------------------------------------------------------
// Sending, and what no answer may ever do
// ---------------------------------------------------------------------------

const LEAKS =
  /"(password|\w+CodeHash|sessionsValidFrom|\w+Attempts)":|\$2[aby]\$|QueryFailed|TypeORM|node_modules|\bat \S+ \(\S+:\d+|"stack"|select .+ from |syntax error at|invalid input (syntax|value)|violates .* constraint|duplicate key|(relation|column) \\?"|chat_messages|user_blocks|monthly_payouts|team_notices/i;

interface Send {
  method: string;
  path: string;
  headers?: Record<string, string | string[]>;
  body?: string | Buffer;
}
interface Answer {
  status: number;
  text: string;
}
let sent = 0;

/** `problems` gets one line per kind of trouble and place. */
async function send(problems: Map<string, string>, where: string, { method, path, headers = {}, body }: Send): Promise<Answer> {
  sent++;
  const note = (what: string, detail: string) => {
    const key = `${where}: ${what}`;
    if (!problems.has(key)) problems.set(key, detail.slice(0, 160));
  };
  const answer = await new Promise<Answer>((resolve) => {
    let done = false;
    const finish = (a: Answer) => {
      if (!done) resolve(a);
      done = true;
    };
    try {
      const request = http.request(
        h.url + path,
        {
          method,
          agent,
          headers: {
            'X-Forwarded-For': `10.${sent % 250}.${(sent >> 8) % 250}.${Math.floor(Math.random() * 250)}`,
            ...(body !== undefined && { 'Content-Length': String(Buffer.byteLength(body)) }),
            ...headers,
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (c) => chunks.push(c));
          response.on('end', () => finish({ status: response.statusCode, text: Buffer.concat(chunks).toString() }));
          response.on('error', () => finish({ status: response.statusCode, text: '' }));
        },
      );
      request.setTimeout(8000, () => {
        finish({ status: 0, text: 'timeout' });
        request.destroy();
      });
      // Node hangs up on oversized headers, sometimes before its 431 is read
      request.on('error', (error: any) =>
        finish({ status: ['ECONNRESET', 'EPIPE'].includes(error.code) ? -1 : 0, text: error.message }),
      );
      request.end(body);
    } catch (error) {
      finish({ status: -2, text: error.message }); // Node itself won't send this
    }
  });
  if (answer.status >= 500) note(`answered ${answer.status}`, `${path.slice(0, 80)} ${String(body ?? '').slice(0, 80)}`);
  if (answer.status === 0) note('no answer', answer.text);
  const leak = answer.text.match(LEAKS);
  if (leak) note(`gave away ${leak[0]}`, answer.text);
  return answer;
}

const json = { 'Content-Type': 'application/json' };
/** An AI agent logs in with the key its owner gave it. */
const isForAgents = (route?: Route) => /^\/(agent\/|mcp)/.test(route?.path ?? '');
const agentKey = (user: Pick<User, 'id'>) => `pingig_agent_${user.id}`;
const connectAgent = ({ id }: User) =>
  h.db.getRepository(AgentKey).save({
    userId: id,
    name: 'Claude',
    keyHash: createHash('sha256').update(agentKey({ id })).digest('hex'),
    lastFour: id.slice(-4),
    maxRewardUsd: 50,
    createdAt: new Date(),
  });
const bearer = (user: Pick<User, 'id'>, route?: Route) => ({
  Authorization: `Bearer ${isForAgents(route) ? agentKey(user) : h.token(user)}`,
});

async function pool<T>(items: T[], work: (item: T) => Promise<unknown>, width = 8) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (queue.length) await work(queue.shift());
    }),
  );
}
const list = (problems: Map<string, string>) => [...problems].map(([what, detail]) => `${what}  <${detail}>`);

// ---------------------------------------------------------------------------
// A request for each route that would do something, if nothing in it were odd
// ---------------------------------------------------------------------------

const WHERE = { latitude: 40.8, longitude: -73.9 };

interface Valid {
  actor?: User;
  params: Record<string, string>;
  query: string;
  body?: Record<string, unknown>;
}

async function unverified() {
  const user = await h.user('New', false, { emailVerified: false });
  await h.db.getRepository(User).update(user.id, {
    emailVerificationCodeHash: createHash('sha256').update(`${user.id}:123456`).digest('hex'),
    emailVerificationExpiresAt: new Date(Date.now() + 600_000),
  });
  return user;
}

async function valid(route: Route): Promise<Valid> {
  const [actor, other] = [await h.user('Act'), await h.user('Oth')];
  const request: Valid = { actor, params: { id: randomUUID() }, query: '', body: {} };
  const own = async () => (request.params.id = (await h.paidOrder(actor)).id);
  const helping = async (columns: Partial<Order> = {}) => {
    const { id } = await h.acceptedOrder(other, actor);
    await h.set(id, columns);
    request.params.id = id;
  };
  const asking = async (columns: Partial<Order> = {}) => {
    const { id } = await h.acceptedOrder(actor, other);
    await h.set(id, columns);
    request.params.id = id;
  };
  const key = isForAgents(route) || route.path.startsWith('/agent-keys') ? await connectAgent(actor) : null;
  const draft = { title: 'Is it open?', description: 'Go there and tell me the opening hours', ...WHERE };
  switch (route.key) {
    case 'POST /agent-keys':
      request.body = { name: 'Claude' };
      break;
    case 'DELETE /agent-keys/:id':
      request.params.id = key.id;
      break;
    case 'POST /agent/gigs':
      request.body = { ...draft, rewardAmount: 20 };
      break;
    case 'GET /agent/gigs/:id':
    case 'DELETE /agent/gigs/:id':
      request.params.id = (await h.orders.createOrder(actor.id, { ...draft, rewardAmount: 20 })).id;
      await h.set(request.params.id, { agentKeyId: key.id });
      break;
    case 'POST /agent/gigs/:id/messages':
      await asking({ agentKeyId: key.id });
      request.body = { message: 'Are you there yet?' };
      break;
    case 'POST /mcp':
      request.body = {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'draft_gig', arguments: { ...draft, reward_usd: 20 } },
      };
      break;
    case 'POST /auth/register':
      request.body = { email: `${randomUUID()}@test.com`, password: 'Sunny123day', name: 'Eve' };
      break;
    case 'POST /auth/login':
      request.body = { identifier: actor.email, password: 'Sunny123day' };
      break;
    case 'POST /auth/forgot-password':
      request.body = { email: actor.email };
      break;
    case 'POST /auth/reset-password': {
      await h.db.getRepository(User).update(actor.id, {
        passwordResetCodeHash: createHash('sha256').update(`reset:${actor.id}:12345678`).digest('hex'),
        passwordResetSentAt: new Date(),
      });
      request.body = { email: actor.email, code: '12345678', newPassword: 'Rainy456day' };
      break;
    }
    case 'POST /auth/verify-email':
      request.actor = await unverified();
      request.body = { code: '123456' };
      break;
    case 'POST /auth/resend-verification':
      request.actor = await h.user('New', false, { emailVerified: false });
      break;
    case 'POST /auth/forget-phone':
    case 'POST /users/push-token':
      request.body = { expoPushToken: `ExponentPushToken[${actor.id}]` };
      break;
    case 'PATCH /users/me':
      request.body = { name: 'Eva' };
      break;
    case 'POST /users/:id/block':
    case 'DELETE /users/:id/block':
      request.params.id = other.id;
      break;
    case 'POST /reports':
      request.body = { reportedUserId: other.id, reason: 'SPAM' };
      break;
    case 'POST /orders':
      request.body = { title: 'Carry boxes', rewardAmount: 20, ...WHERE };
      break;
    case 'GET /orders/nearby':
      request.query = 'latitude=40.8&longitude=-73.9';
      break;
    case 'GET /orders/:id':
    case 'PUT /orders/:id':
      await own();
      request.body = { title: 'New title' };
      break;
    case 'POST /orders/:id/accept':
      request.params.id = (await h.paidOrder(other)).id;
      break;
    case 'POST /orders/:id/complete':
    case 'POST /orders/:id/cancel':
      await asking();
      break;
    case 'GET /chat/:orderId/messages':
      await asking();
      break;
    case 'POST /orders/:id/mark-done':
      await helping();
      break;
    case 'POST /orders/:id/dispute':
      await asking({ doneAt: new Date() });
      break;
    case 'POST /orders/:id/cancel-request/:answer':
      await helping({ cancelRequestedAt: new Date() });
      request.params.answer = 'decline';
      break;
    case 'POST /payments/orders/:id/payment-sheet':
      request.params.id = (
        await h.orders.createOrder(actor.id, { title: 'Unpaid', rewardAmount: 20, ...WHERE })
      ).id;
      break;
    case 'POST /wallet/transfer':
      request.body = { toUserId: other.id, amount: 1 };
      break;
  }
  // Parameters under another name, and new routes, get an id of the actor's own
  for (const name of route.params) {
    if (request.params[name]) continue;
    request.params[name] = request.params.id;
  }
  return request;
}

const fill = (route: Route, params: Record<string, string>) =>
  route.path.replace(/:(\w+)/g, (_, name) => params[name]);
const address = (route: Route, { params, query }: Valid, extra = '') => {
  const all = [query, extra].filter(Boolean).join('&');
  return fill(route, params) + (all ? `?${all}` : '');
};

/** Routes that end or use up the login, so every request needs its own person. */
const FRESH_EACH_TIME = ['DELETE /users/me', 'POST /auth/verify-email', 'POST /auth/reset-password'];

// ---------------------------------------------------------------------------
// The odd values
// ---------------------------------------------------------------------------

const BIG = 99_000;
/** As JSON text, so that __proto__ and numbers no double can hold get through. */
const VALUES: Array<string | undefined> = [
  undefined, 'null', '0', '-1', '-0', '1.5', '1e308', '-1e308', '1e400', '9'.repeat(400), '"NaN"', '"Infinity"',
  '"-1"', '"1e999"', '"0x10"', '""', '" "', 'true', 'false', '[]', '["a"]', '[null]', '[[1]]', '{}', '{"a":{"b":1}}',
  '{"__proto__":{"isAdmin":true}}', '{"constructor":{"prototype":{"isAdmin":true}}}', '{"constructor":1}',
  '{"toString":1,"valueOf":1}', '{"length":1e9}', '"__proto__"', '"constructor"', '"not-a-uuid"',
  '"00000000-0000-0000-0000-000000000000"', `"${randomUUID()}\\u0000"`, '"\\u0000"', '"a\\u0000b"', '"\\ud800"',
  '"\\udfff x"', '"a\\ud800@test.com"', `"${'x'.repeat(BIG)}"`, `"${'x'.repeat(101_000)}"`,
];
const object = (fields: Record<string, unknown>, field?: string, raw?: string) => {
  const parts = Object.entries(fields)
    .filter(([name]) => name !== field)
    .map(([name, value]) => `${JSON.stringify(name)}:${JSON.stringify(value)}`);
  if (field !== undefined && raw !== undefined) parts.push(`${JSON.stringify(field)}:${raw}`);
  return `{${parts.join(',')}}`;
};

const IN_PATH = [
  '', '1', '-1', '0', '1.5', '1e999', 'NaN', 'null', 'undefined', 'true', '__proto__', 'constructor', 'toString',
  '%00', '%ED%A0%80', '%', '%zz', '%c0%ae', '%ff', '%20', '..%2F..%2Fetc', '%2e%2e', '[object%20Object]', 'a;b', "'", '"',
  '1%0d%0aX-Bad:1', '00000000-0000-0000-0000-000000000000', `${randomUUID()}%00`, `${randomUUID()}%20`,
  `%7B${randomUUID()}%7D`, randomUUID().toUpperCase(), 'x'.repeat(2000), 'x'.repeat(100_000),
];

const queryFor = (name: string) => [
  `${name}=`, `${name}`, `${name}=1&${name}=2`, `${name}[]=1`, `${name}[a]=1`, `${name}[a][b][c]=1`, `${name}[toString]=1`,
  `${name}[valueOf]=1&${name}[toString]=1`, `${name}[constructor]=1`, `${name}[__proto__]=1`, `${name}[length]=999999999`,
  `${name}[999999999]=1`, `${name}=NaN`, `${name}=Infinity`, `${name}=-1`, `${name}=1e999`, `${name}=${'9'.repeat(400)}`,
  `${name}=0x10`, `${name}=1.5`, `${name}=true`, `${name}=null`, `${name}=%00`, `${name}=%ED%A0%80`, `${name}=%`,
  `${name}=not-a-uuid`, `${name}=${'x'.repeat(8000)}`, `${name}=${'x'.repeat(100_000)}`,
];

beforeAll(async () => {
  process.env.RATE_LIMITS = 'off';
  process.on('uncaughtException', onCrash);
  process.on('unhandledRejection', onCrash);
  h = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  discover();
});

afterAll(async () => {
  delete process.env.RATE_LIMITS;
  sockets.forEach((s) => s.disconnect());
  agent.destroy();
  process.off('uncaughtException', onCrash);
  process.off('unhandledRejection', onCrash);
  await h.stop();
});

it('finds the routes and events of the running app', () => {
  expect(routes.length).toBeGreaterThanOrEqual(30);
  expect(routes.map((r) => r.key)).toEqual(expect.arrayContaining(['GET /orders/:id', 'POST /payments/webhook']));
  expect(events.map((e) => `${e.namespace}:${e.name}`)).toEqual(
    expect.arrayContaining(['/chat:send_message', ':update_location']),
  );
});

describe('Every route takes odd data without breaking', () => {
  const none = new Map<string, string>();

  it('in every part of the address', async () => {
    const problems = new Map(none);
    for (const route of routes.filter((r) => r.params.length)) {
      const request = await valid(route);
      const jobs = route.params.flatMap((name) => IN_PATH.map((value) => ({ name, value })));
      await pool(jobs, ({ name, value }) =>
        send(problems, `${route.key} :${name}`, {
          method: route.method,
          path: address(route, { ...request, params: { ...request.params, [name]: value } }),
          headers: { ...bearer(request.actor, route), ...json },
          body: route.method === 'GET' ? undefined : object(request.body),
        }),
      );
    }
    expect(list(problems)).toEqual([]);
  });

  it('in every query parameter', async () => {
    const problems = new Map(none);
    for (const route of routes) {
      if (route.method !== 'GET' && !route.query.length) continue;
      const request = await valid(route);
      const names = [...new Set([...route.query, 'id', 'limit', 'token'])];
      const jobs = names.flatMap((name) => queryFor(name).map((query) => ({ name, query })));
      jobs.push({ name: 'many', query: Array.from({ length: 2000 }, (_, i) => `a${i}=1`).join('&') });
      await pool(jobs, ({ name, query }) => {
        // In place of the valid one, so that it gets as far as it can
        const kept = request.query.split('&').filter((part) => !part.startsWith(`${name}=`)).join('&');
        return send(problems, `${route.key} ?${name}`, {
          method: route.method,
          path: address(route, { ...request, query: kept }, query),
          headers: bearer(request.actor, route),
        });
      });
    }
    expect(list(problems)).toEqual([]);
  });

  it('in every body field', async () => {
    const problems = new Map(none);
    for (const route of routes.filter((r) => r.body)) {
      const shared = await valid(route);
      const jobs = route.body.flatMap((field) => VALUES.map((raw) => ({ field, raw })));
      await pool(jobs, async ({ field, raw }) => {
        const request = FRESH_EACH_TIME.includes(route.key) || route.key === 'POST /auth/register' ? await valid(route) : shared;
        await send(problems, `${route.key} body.${field}`, {
          method: route.method,
          path: address(route, request),
          headers: { ...bearer(request.actor, route), ...json },
          body: object(request.body, field, raw),
        });
      });
    }
    expect(({} as any).isAdmin).toBeUndefined();
    expect(list(problems)).toEqual([]);
  });

  it('as a whole body, in any content type', async () => {
    const problems = new Map(none);
    const BODIES: Array<string | Buffer> = [
      '', 'null', '[]', '[null]', '1', 'true', '"text"', '{', '{"a":1,}', "{'a':1}", '{"a":NaN}', 'hello',
      '{"__proto__":{"isAdmin":true},"constructor":{"prototype":{"isAdmin":true}}}', '{"a":'.repeat(2000) + '1' + '}'.repeat(2000),
      '['.repeat(40_000) + ']'.repeat(40_000), `{${Array.from({ length: 5000 }, (_, i) => `"k${i}":1`).join(',')}}`,
      Buffer.from([0xff, 0xfe, 0x00, 0x01, 0xc0]), 'x'.repeat(200_000),
    ];
    const TYPES: Array<Record<string, string>> = [
      {}, { 'Content-Type': 'text/plain' }, { 'Content-Type': 'application/xml' }, { 'Content-Type': 'garbage;;;' },
      { 'Content-Type': 'application/json; charset=utf-16' }, { 'Content-Type': 'application/json; charset=nope' },
      { 'Content-Type': 'multipart/form-data; boundary=x' }, { 'Content-Type': 'application/octet-stream' },
      { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      { 'Content-Type': 'application/json', 'Content-Encoding': 'nope' },
    ];
    const FORMS = ['a=1&a=2', 'name[toString]=1', 'code[toString]=1', 'title[constructor]=1', 'email[__proto__]=1', 'a'.repeat(2000) + '=1'];
    for (const route of routes) {
      const shared = await valid(route);
      const fields = route.body ?? [];
      const jobs: Array<{ what: string; headers: Record<string, string>; body: string | Buffer }> = [
        ...BODIES.map((body) => ({ what: 'JSON', headers: json, body })),
        ...TYPES.map((headers) => ({ what: 'content type', headers, body: object(shared.body) })),
        ...[...FORMS, ...fields.flatMap((f) => [`${f}=1&${f}=2`, `${f}[toString]=1`, `${f}[a]=1`])].map((body) => ({
          what: 'form',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
        })),
      ];
      await pool(jobs, async ({ what, headers, body }) => {
        const request = FRESH_EACH_TIME.includes(route.key) ? await valid(route) : shared;
        await send(problems, `${route.key} ${what}`, {
          method: route.method,
          path: address(route, request),
          headers: { ...bearer(request.actor, route), ...headers },
          body,
        });
      });
    }
    expect(({} as any).isAdmin).toBeUndefined();
    expect(list(problems)).toEqual([]);
  });

  it('in every header it reads, with tokens that are no good', async () => {
    const problems = new Map(none);
    const user = await h.user('Act');
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const signed = (payload: unknown, secret: string) => {
      const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`;
      return `${head}.${createHmac('sha256', secret).update(head).digest('base64url')}`;
    };
    const tokens = [
      '', ' ', 'x', 'a.b', 'a.b.c', '...', 'null', 'undefined', `${b64(null)}.${b64(null)}.`,
      `${b64({ alg: 'none' })}.${b64({ sub: user.id })}.`, `${b64({ alg: 'RS256' })}.${b64({ sub: user.id })}.AAAA`,
      signed({ sub: user.id }, 'foreign'), signed(null, 'foreign'), signed('text', 'foreign'),
      h.token(user, { expiresIn: -10 }), h.token({ id: randomUUID() }), `${h.token(user)}x`, h.token(user).slice(0, -3),
      'x'.repeat(8000), 'x'.repeat(100_000), '\u00ff\u00fe',
    ];
    const headers: Array<[string, Record<string, string | string[]>, boolean]> = [
      ...tokens.map((t): [string, Record<string, string>, boolean] => ['token', { Authorization: `Bearer ${t}` }, true]),
      ...['Bearer', 'Basic YTpi', 'Token x', h.token(user)].map(
        (v): [string, Record<string, string>, boolean] => ['authorization', { Authorization: v }, true],
      ),
      ...['', ',,,,', 'x'.repeat(8000), '::1, ::1', '__proto__', 'constructor', "' OR 1=1", '\u00ff'].map(
        (v): [string, Record<string, string>, boolean] => ['x-forwarded-for', { 'X-Forwarded-For': v }, false],
      ),
      ['x-forwarded-for', { 'X-Forwarded-For': ['1.1.1.1', '2.2.2.2'] }, false],
      ['stripe-signature', { 'Stripe-Signature': 'x'.repeat(8000) }, false],
      ['origin', { Origin: 'null' }, false],
      ['origin', { Origin: 'x'.repeat(8000) }, false],
      ['accept', { Accept: 'x/y', 'Accept-Encoding': 'nope', 'Accept-Language': '*'.repeat(4000) }, false],
      ['conditional', { 'If-None-Match': '*', 'If-Modified-Since': 'x', Range: 'bytes=999999-' }, false],
    ];
    const letIn: string[] = [];
    for (const route of routes) {
      const request = await valid(route);
      const guarded =
        (await send(problems, `${route.key} no token`, { method: route.method, path: address(route, request), headers: json }))
          .status === 401;
      await pool(headers, async ([name, extra, login]) => {
        const { status } = await send(problems, `${route.key} ${name}`, {
          method: route.method,
          path: address(route, request),
          headers: { ...(login ? {} : bearer(request.actor, route)), ...json, ...extra },
          body: route.method === 'GET' ? undefined : object(request.body),
        });
        if (guarded && login && ![401, 431, -1, -2].includes(status)) {
          letIn.push(`${route.key} ${JSON.stringify(extra).slice(0, 60)} → ${status}`);
        }
      });
    }
    expect(letIn).toEqual([]);
    expect(list(problems)).toEqual([]);
  });

  it('with any method, and with a body on GET', async () => {
    const problems = new Map(none);
    for (const route of routes) {
      const request = await valid(route);
      await pool(['HEAD', 'OPTIONS', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'TRACE', 'PROPFIND'], async (method) => {
        if (method === route.method && method !== 'GET') return;
        // Another method on this address may be a route of its own, which would act
        const real = routes.some((r) => r.path === route.path && r.method === method);
        const anonymous = real && method !== 'GET';
        await send(problems, `${method} ${route.path}`, {
          method,
          path: address(route, request),
          headers: { ...(anonymous ? {} : bearer(request.actor, route)), ...json },
          body: ['HEAD', 'OPTIONS', 'TRACE'].includes(method) ? undefined : '{"a":1}',
        });
        if (method === 'GET') {
          await send(problems, `GET ${route.path} broken body`, {
            method,
            path: address(route, request),
            headers: { ...bearer(request.actor, route), ...json },
            body: '{',
          });
        }
      });
    }
    expect(list(problems)).toEqual([]);
  });

  /** The tests' stand-in accepts anything, so here the real signature check is in place. */
  it('from whoever calls itself Stripe', async () => {
    const problems = new Map(none);
    const stripe = new Stripe('sk_test_none');
    const real = jest
      .spyOn(h.stripe, 'constructWebhookEvent')
      .mockImplementation(((raw: Buffer, signature?: string) =>
        stripe.webhooks.constructEvent(raw, signature ?? '', 'whsec_test')) as any);
    const body = '{"type":"payment_intent.succeeded","data":{"object":{}}}';
    const now = Math.floor(Date.now() / 1000);
    const good = stripe.webhooks.generateTestHeaderString({ payload: body, secret: 'whsec_test' });
    const signatures = [
      undefined, '', 'x', 't=', 't=abc,v1=', `t=${now},v1=00`, `t=1e999,v1=00`, 'v1=00', ',,,,', '=====',
      `t=${now},${'v1=00,'.repeat(1000)}`, stripe.webhooks.generateTestHeaderString({ payload: body, secret: 'other' }),
      stripe.webhooks.generateTestHeaderString({ payload: body, secret: 'whsec_test', timestamp: now - 3600 }),
    ];
    try {
      for (const signature of signatures) {
        for (const type of ['application/json', 'text/plain', 'application/x-www-form-urlencoded']) {
          const answer = await send(problems, `webhook ${String(signature).slice(0, 20)} ${type}`, {
            method: 'POST',
            path: '/payments/webhook',
            headers: { 'Content-Type': type, ...(signature !== undefined && { 'Stripe-Signature': signature }) },
            body,
          });
          expect(answer.status).toBe(400);
        }
      }
      // And the check itself does let the real one through
      const headers = { ...json, 'Stripe-Signature': good };
      expect((await send(problems, 'signed', { method: 'POST', path: '/payments/webhook', headers, body })).status).toBe(200);
    } finally {
      real.mockRestore();
    }
    expect(list(problems)).toEqual([]);
  });
});

describe('Fields nobody asked for', () => {
  it('are never written to the database, on any route', async () => {
    const problems = new Map<string, string>();
    const mark = `zz${randomUUID().slice(0, 8)}`;
    const evil = randomUUID();
    const extras: Record<string, unknown> = {
      role: mark, isAdmin: true, emailVerified: true, isDemo: true, demoGroup: mark, paymentStatus: 'PAID_OUT',
      status: mark, helperId: evil, requesterId: evil, reporterId: evil, senderId: evil, userId: evil, fromUserId: evil,
      stripeAccountId: `acct_${mark}`, stripeCustomerId: `cus_${mark}`, stripeChargeId: mark, stripeTransferId: mark,
      stripePayoutsEnabled: true, balance: 987654.32, rating: 4.87, avatar: mark, escrowedAmount: 987654.32,
      createdAt: '1999-01-01T00:00:00Z', deletedAt: '1999-01-01T00:00:00Z', mailedAt: '1999-01-01T00:00:00Z',
      sessionsValidFrom: '2999-01-01T00:00:00Z',
    };
    const asQuery = Object.entries(extras).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
    const written = async () => {
      const found: string[] = [];
      for (const table of ['users', 'orders', 'chat_messages', 'reports', 'transactions', 'user_blocks']) {
        const [{ count }] = await h.db.query(
          `SELECT COUNT(*)::int AS count FROM ${table} t WHERE t::text LIKE $1 OR t::text LIKE $2 OR t::text LIKE '%1999-01-01%' OR t::text LIKE '%2999-01-01%'`,
          [`%${mark}%`, `%${evil}%`],
        );
        if (count) found.push(table);
      }
      return found;
    };
    expect(await written()).toEqual([]);

    for (const route of routes.filter((r) => r.method !== 'GET' && r.key !== 'POST /payments/webhook')) {
      const variants: Array<[string, (v: Valid) => string, string]> = [
        ['body', (v) => object({ ...extras, ...v.body }), ''],
        ['__proto__', (v) => `{"__proto__":${JSON.stringify(extras)},"constructor":{"prototype":${JSON.stringify(extras)}}${Object.keys(v.body).length ? ',' + object(v.body).slice(1, -1) : ''}}`, ''],
        ['query', (v) => object(v.body), asQuery],
      ];
      for (const [what, body, query] of variants) {
        const request = await valid(route);
        const before = await h.db.getRepository(User).findOneByOrFail({ id: request.actor.id });
        const { status } = await send(problems, `${route.key} ${what}`, {
          method: route.method,
          path: address(route, request, query),
          headers: { ...bearer(request.actor, route), ...json },
          body: body(request),
        });
        const after = await h.db.getRepository(User).findOneByOrFail({ id: request.actor.id });
        const kept = ['stripeAccountId', 'stripePayoutsEnabled', 'rating', 'avatar'].filter(
          (k) => route.key !== 'DELETE /users/me' && String(after[k]) !== String(before[k]),
        );
        const proven = ['POST /auth/verify-email', 'POST /auth/reset-password'].includes(route.key);
        if (!proven && after.emailVerified !== before.emailVerified) kept.push('emailVerified');
        if (Number(after.balance) > 100) kept.push('balance');
        if (await h.db.getRepository(Order).countBy({ requesterId: request.actor.id, isDemo: true })) kept.push('isDemo');
        if (kept.length) problems.set(`${route.key} ${what}: changed ${kept}`, String(status));
      }
      const found = await written();
      if (found.length) {
        problems.set(`${route.key}: wrote an unknown field into ${found}`, '');
        break;
      }
    }
    expect(list(problems)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Sockets
// ---------------------------------------------------------------------------

async function connect(namespace: string, user: Pick<User, 'id'>) {
  const socket = io(h.url + namespace, { auth: { token: h.token(user) }, reconnection: false, forceNew: true });
  sockets.push(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(null));
    socket.once('connect_error', reject);
  });
  return socket;
}
const ask = (socket: Socket, event: string, ...data: unknown[]) =>
  socket.timeout(2000).emitWithAck(event, ...data).catch(() => 'NO ANSWER');

const SOCKET_FIELDS = ['orderId', 'id', 'message', 'isTyping', 'latitude', 'longitude'];
const socketValues = (): unknown[] => [
  undefined, null, 0, -1, 1.5, 1e308, -1e308, NaN, 'NaN', '', ' ', true, false, [], ['a'], [null], {}, { a: { b: 1 } },
  JSON.parse('{"__proto__":{"isAdmin":true}}'), { constructor: { prototype: { isAdmin: true } } }, { constructor: 1 },
  { toString: 1, valueOf: 1 }, { length: 1e9 }, '__proto__', 'constructor', 'not-a-uuid', '\u0000', 'a\u0000b', '\ud800',
  'x'.repeat(100_000), Buffer.from([0, 1, 255]), Array(10_000).fill(1),
];

describe('Every socket event', () => {
  it('answers anything it is sent and stays connected', async () => {
    const problems = new Map<string, string>();
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const order = await h.acceptedOrder(ann, ben);
    const base = { orderId: order.id, message: 'Hi', isTyping: true, ...WHERE };
    for (const { namespace, name } of events) {
      let socket = await connect(namespace, ann);
      const payloads: Array<[string, unknown[]]> = [
        ...socketValues().map((v): [string, unknown[]] => ['as a whole', [v]]),
        ...SOCKET_FIELDS.flatMap((field) => socketValues().map((v): [string, unknown[]] => [`.${field}`, [{ ...base, [field]: v }]])),
        ['without anything', []],
        ['with many arguments', [base, base, 1, null]],
      ];
      await pool(
        payloads,
        async ([what, data]) => {
          const answer = await ask(socket, name, ...data);
          const text = JSON.stringify(answer) ?? 'undefined';
          const where = `${namespace}:${name} ${what}`;
          if (answer === 'NO ANSWER') problems.set(`${where}: no answer`, String(data[0]).slice(0, 80));
          else if (!answer?.success && typeof answer?.error !== 'string') problems.set(`${where}: odd answer`, text.slice(0, 160));
          const leak = text.match(LEAKS);
          if (leak) problems.set(`${where}: gave away ${leak[0]}`, text.slice(0, 160));
          if (!socket.connected) {
            problems.set(`${where}: hung up`, String(data[0]).slice(0, 80));
            socket = await connect(namespace, ann);
          }
        },
        4,
      );
      // Without asking for an answer, and then as usual
      for (const value of [undefined, null, { toString: 1 }, 'x']) socket.emit(name, value);
      socket.emit('no_such_event', { a: 1 });
      socket.emit('constructor', {});
      socket.emit('__proto__', {});
      expect(await ask(socket, name, base)).not.toBe('NO ANSWER');
      expect(socket.connected).toBe(true);
    }
    expect(({} as any).isAdmin).toBeUndefined();
    expect(list(problems)).toEqual([]);
  });

  it('ignores extra fields', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const order = await h.acceptedOrder(ann, ben);
    const extras = { senderId: ben.id, userId: ben.id, createdAt: '1999-01-01', emailVerified: false, role: 'admin', balance: 9 };
    for (const { namespace, name } of events) {
      const socket = await connect(namespace, ann);
      await ask(socket, name, { orderId: order.id, message: `from ${name}`, isTyping: true, ...WHERE, ...extras });
    }
    const messages = await h.db.getRepository(ChatMessage).findBy({ orderId: order.id });
    expect(messages.map((m) => m.senderId)).toEqual([ann.id]);
    expect(messages[0].createdAt.getFullYear()).not.toBe(1999);
    const { emailVerified, balance } = await h.db.getRepository(User).findOneByOrFail({ id: ann.id });
    expect([emailVerified, Number(balance)]).toEqual([true, 100]);
  });

  it('survives packets that are no packets, and logins of any shape', async () => {
    const ann = await h.user('Ann');
    for (const namespace of new Set(events.map((e) => e.namespace))) {
      for (const packet of ['', '9', '2', '2[', '2{}', '2[1]', '2[{}]', `2${namespace || '/'},[`, '2["send_message",{', '51-["x"]', '4', 'x'.repeat(1000)]) {
        const socket = await connect(namespace, ann);
        socket.io.engine.send(packet);
      }
      for (const auth of [null, 'x', [], { token: null }, { token: ['a'] }, { token: { toString: 1 } }, { token: 'x'.repeat(100_000) }]) {
        const socket = io(h.url + namespace, { auth: auth as any, reconnection: false, forceNew: true });
        sockets.push(socket);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      const after = await connect(namespace, ann);
      expect(await ask(after, events.find((e) => e.namespace === namespace).name, {})).not.toBe('NO ANSWER');
    }
  });
});

// ---------------------------------------------------------------------------
// Ids that belong to somebody else
// ---------------------------------------------------------------------------

describe('Somebody else’s gig', () => {
  type Who = 'stranger' | 'blocked by the requester' | 'blocker of the requester' | 'former helper' | 'deleted account';
  const people = {} as Record<Who, User>;
  const orders = {} as Record<'open' | 'unpaid' | 'accepted' | 'finished' | 'to cancel' | 'completed', Order>;
  let owner: User, helper: User;
  const secret = `Zebra${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    owner = await h.user(`Own${secret}`);
    helper = await h.user(`Help${secret}`);
    people.stranger = await h.user('Str');
    people['blocked by the requester'] = await h.user('Blocked');
    people['blocker of the requester'] = await h.user('Blocker');
    people['former helper'] = await h.user('Former');
    people['deleted account'] = await h.user('Deleted');

    /** A gig that the former helper once had, wrote in, and dropped. */
    const gig = async (end: (id: string) => Promise<unknown>) => {
      const { id } = await h.acceptedOrder(owner, people['former helper']);
      await h.say(await h.order(id), people['former helper'], `${secret} old`);
      await h.orders.cancelOrder(id, people['former helper'].id);
      await h.set(id, { title: secret, description: `${secret} inside` });
      await end(id);
      return h.order(id);
    };
    const taken = async (id: string) => {
      await h.orders.acceptOrder(id, helper.id);
      await h.say(await h.order(id), owner, `${secret} door code`);
    };
    orders.open = await gig(async () => undefined);
    orders.accepted = await gig(taken);
    orders.finished = await gig(async (id) => {
      await taken(id);
      await h.orders.markDone(id, helper.id);
    });
    orders['to cancel'] = await gig(async (id) => {
      await taken(id);
      await h.orders.cancelOrder(id, owner.id);
    });
    orders.completed = await gig(async (id) => {
      await taken(id);
      await h.orders.completeOrder(id, owner.id);
    });
    const { id } = await h.orders.createOrder(owner.id, { title: secret, rewardAmount: 20, ...WHERE });
    orders.unpaid = await h.order(id);

    for (const who of Object.values(people)) await connectAgent(who);
    const safety = h.get(SafetyService);
    await safety.blockUser(owner.id, people['blocked by the requester'].id);
    await safety.blockUser(people['blocker of the requester'].id, owner.id);
    await h.db.getRepository(User).update(people['deleted account'].id, { deletedAt: new Date() });
  });

  const snapshot = async () => {
    const ids = Object.values(orders).map((o) => o.id);
    return {
      orders: await h.db.query(`SELECT * FROM orders WHERE id = ANY($1) ORDER BY id`, [ids]),
      messages: await h.db.query(`SELECT id FROM chat_messages WHERE "orderId" = ANY($1) ORDER BY id`, [ids]),
      people: await h.db.query(`SELECT id, balance, name, "deletedAt" FROM users WHERE id = ANY($1) ORDER BY id`, [[owner.id, helper.id]]),
      blocks: await h.db.query(`SELECT "blockerId", "blockedId" FROM user_blocks WHERE "blockerId" = $1 OR "blockedId" = $1 ORDER BY 1, 2`, [owner.id]),
    };
  };
  const tells = (text: string) =>
    [secret, helper.id, helper.email, owner.email, owner.stripeAccountId, helper.stripeAccountId].find((s) => text.includes(s));
  const onOrders = () => routes.filter((r) => r.params.length && !r.path.startsWith('/users/'));
  const paths = (route: Route, id: string) =>
    (route.params.includes('answer') ? ['approve', 'decline'] : [undefined]).map((answer) =>
      fill(route, Object.fromEntries(route.params.map((p) => [p, p === 'answer' ? answer : id]))),
    );
  const request = (who: User, route: Route, path: string): Send => ({
    method: route.method,
    path,
    headers: { ...bearer(who, route), ...json },
    body: route.method === 'GET' ? undefined : '{"title":"Mine now","description":"Mine"}',
  });

  it('is refused on every route with its id, says nothing and stays as it was', async () => {
    const problems = new Map<string, string>();
    const before = await snapshot();
    for (const [name, who] of Object.entries(people)) {
      for (const [state, order] of Object.entries(orders)) {
        for (const route of onOrders()) {
          // An open gig is there for any helper to read and take
          const open = state === 'open' && ['stranger', 'former helper'].includes(name);
          if (open && ['GET /orders/:id', 'POST /orders/:id/accept'].includes(route.key)) continue;
          for (const path of paths(route, order.id)) {
            const where = `${name}, ${state}: ${route.key}`;
            const { status, text } = await send(problems, where, request(who, route, path));
            const allowed = name === 'deleted account' ? [401] : [400, 403, 404];
            if (!allowed.includes(status)) problems.set(`${where}: answered ${status}`, text.slice(0, 160));
            if (tells(text)) problems.set(`${where}: told ${tells(text)}`, text.slice(0, 160));
          }
        }
      }
    }
    expect(await snapshot()).toEqual(before);
    expect(list(problems)).toEqual([]);
  });

  it('that is not theirs to see looks like one that doesn’t exist', async () => {
    const differences: string[] = [];
    const route = routes.find((r) => r.key === 'GET /orders/:id');
    const look = async (who: User, id: string) => {
      const { status, text } = await send(new Map(), route.key, request(who, route, fill(route, { id })));
      return `${status} ${String(JSON.parse(text).message).split(id).join('ID')}`;
    };
    for (const [name, who] of Object.entries(people)) {
      for (const state of ['accepted', 'completed', 'unpaid', 'open'] as const) {
        if (state === 'open' && !name.includes('requester')) continue;
        const [real, none] = [await look(who, orders[state].id), await look(who, randomUUID())];
        if (real !== none) differences.push(`${name}, ${state}: "${real}" but for no gig "${none}"`);
      }
    }
    expect(differences).toEqual([]);
  });

  it('shows up in none of their lists', async () => {
    const problems = new Map<string, string>();
    for (const [name, who] of Object.entries(people)) {
      for (const route of routes.filter((r) => r.method === 'GET' && !r.params.length)) {
        const { query } = await valid(route);
        const where = `${name}: ${route.key}`;
        const { text } = await send(problems, where, request(who, route, route.path + (query && `?${query}`)));
        const told = [helper.id, helper.email, owner.email, `${secret} door code`].find((s) => text.includes(s));
        if (told) problems.set(`${where}: told ${told}`, text.slice(0, 160));
      }
    }
    expect(list(problems)).toEqual([]);
  });

  it('stays closed on the live connections', async () => {
    const heard: string[] = [];
    const listening = await connect('/chat', owner);
    await ask(listening, 'join_chat', { orderId: orders.accepted.id });
    for (const event of ['new_message', 'user_typing']) listening.on(event, () => heard.push(event));
    const before = await snapshot();
    for (const [name, who] of Object.entries(people)) {
      if (name === 'deleted account') continue;
      const socket = await connect('/chat', who);
      socket.on('new_message', () => heard.push(`to ${name}`));
      for (const { namespace, name: event } of events) {
        // Leaving is harmless, whoever asks
        if (namespace !== '/chat' || event === 'leave_chat') continue;
        for (const order of [orders.accepted, orders.completed]) {
          const answer = await ask(socket, event, { orderId: order.id, message: 'Hi', isTyping: true });
          expect([name, event, typeof answer?.error]).toEqual([name, event, 'string']);
          expect(tells(JSON.stringify(answer))).toBeUndefined();
        }
      }
    }
    expect(heard).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it('nobody can lift another person’s block', async () => {
    const before = await snapshot();
    const target = people['blocked by the requester'];
    for (const route of routes.filter((r) => r.method === 'DELETE' && r.path.startsWith('/users/:'))) {
      for (const who of [people.stranger, target, helper]) {
        for (const id of [target.id, owner.id]) {
          await send(new Map(), route.key, request(who, route, fill(route, { id })));
        }
      }
    }
    expect((await snapshot()).blocks).toEqual(before.blocks);
  });
});

it('still works normally after all of it', async () => {
  const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
  expect((await h.http('GET', '/health/deep')).status).toBe(200);
  const posted = await h.http('POST', '/orders', { as: ann, body: { title: 'After', rewardAmount: 20, ...WHERE } });
  expect(posted.status).toBe(201);
  const { id } = await h.paidOrder(ann);
  expect((await h.http('POST', `/orders/${id}/accept`, { as: ben })).status).toBe(201);
  const socket = await connect('/chat', ann);
  expect(await ask(socket, 'send_message', { orderId: id, message: 'Still here' })).toHaveProperty('success', true);
  expect((await h.http('POST', `/orders/${id}/complete`, { as: ann })).status).toBe(201);
  expect(crashes).toEqual([]);
});
