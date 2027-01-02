import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { AgentMessageDto, AGENT_DESCRIPTION_MAX, CreateAgentGigDto } from '../agents/dto/agent-gig.dto';
import { CreateAgentKeyDto } from '../agents/dto/create-agent-key.dto';
import { LoginDto } from '../auth/dto/login.dto';
import { ForgotPasswordDto, ResetPasswordDto } from '../auth/dto/password-reset.dto';
import { RegisterDto } from '../auth/dto/register.dto';
import { AcceptOrderDto } from '../orders/dto/accept-order.dto';
import { CancelOrderDto } from '../orders/dto/cancel-order.dto';
import { CompleteOrderDto } from '../orders/dto/complete-order.dto';
import { CreateOrderDto } from '../orders/dto/create-order.dto';
import { NearbyOrdersDto } from '../orders/dto/nearby-orders.dto';
import { UpdateOrderDto } from '../orders/dto/update-order.dto';
import { CreateReportDto } from '../safety/dto/create-report.dto';
import { UpdateProfileDto } from '../users/dto/update-profile.dto';

/**
 * Every field the server accepts, at the edges of what it takes: the last value
 * that is fine and the first that isn't, and what is left out or null.
 */
const pipe = new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true });
const MISSING = Symbol('left out');
const UUID = '6f1b1c1e-3c55-4c8a-9a53-0d5d3a1f0a11';
const long = (length: number) => 'a'.repeat(length);
const Strong = (length: number) => `Aa1${long(length - 3)}`;

/** Fine ones come as they are, or as [sent, kept]. */
type Field = { fine: unknown[]; kept?: Array<[unknown, unknown]>; refused: unknown[] };

const name: Field = {
  fine: ['A', long(50)],
  kept: [['  Ann  ', 'Ann'], ['Ann\nBcc: you', 'Ann Bcc: you']],
  refused: [MISSING, null, '', '   ', '\u200b', long(51), 5, ['Ann']],
};
const title: Field = { fine: ['A', long(100)], kept: [[' Two\n lines ', 'Two lines']], refused: [null, '', ' ', long(101), 5] };
const description: Field = { fine: [MISSING, null, '', long(1000)], kept: [[' a\nb ', 'a\nb']], refused: [long(1001), 5, {}] };
const email: Field = {
  fine: ['ann@example.com'],
  kept: [['  Ann@Example.COM ', 'ann@example.com']],
  refused: [MISSING, null, '', 'ann', 'ann@', 'ann@example', ['ann@example.com'], 5],
};
const password: Field = {
  fine: [Strong(8), Strong(128), 'Straße1Ü'],
  refused: [null, '', Strong(7), Strong(129), 'alllower1', 'ALLUPPER1', 'NoDigits', 12345678, [Strong(8)]],
};
const withMissing = (field: Field): Field => ({ ...field, refused: [MISSING, ...field.refused] });
const mayBeMissing = (field: Field): Field => ({
  ...field,
  fine: [MISSING, ...field.fine],
  refused: field.refused.filter((value) => value !== MISSING),
});
const id: Field = { fine: [MISSING, null, UUID], refused: ['', 'abc', 5, `${UUID}0`] };
const words: Field = { fine: [MISSING, null, '', 'x', long(5000)], refused: [5, {}, ['x']] };
const number: Field = { fine: [MISSING, null, 0, -1, 12.345], refused: ['12', NaN, Infinity] };
const place = (most: number): Field => ({
  fine: [0, most, -most, 40.123456],
  refused: [MISSING, null, '40', most + 0.001, -most - 0.001, NaN],
});
const placeInAddress = (most: number): Field => ({
  fine: [],
  kept: [['0', 0], [String(most), most], [String(-most), -most], ['40.5', 40.5]],
  refused: [MISSING, '', ' ', 'here', String(most + 0.001), String(-most - 0.001)],
});
const gig = { title: 'Carry boxes', rewardAmount: 20, latitude: 40, longitude: -73 };
const reward: Field = { fine: [0.01, 12.34, 10_000], refused: [MISSING, null, 0, -5, 0.001, 12.345, 10_000.01, '20', NaN] };

const RULES: Array<[new () => object, object, Record<string, Field>]> = [
  [CreateOrderDto, gig, {
    id: { ...id, fine: [MISSING, UUID], refused: [null, ...id.refused] },
    title: withMissing(title),
    description,
    rewardAmount: reward,
    latitude: place(90),
    longitude: place(180),
  }],
  [CreateAgentGigDto, { ...gig, description: long(20) }, {
    title: withMissing(title),
    // Left out is refused by the service, as a person's gig may go without
    description: { fine: [MISSING, null, long(20), long(AGENT_DESCRIPTION_MAX)], refused: [long(19), `${long(19)}   `, long(AGENT_DESCRIPTION_MAX + 1)] },
    rewardAmount: reward,
  }],
  [UpdateOrderDto, {}, {
    title: mayBeMissing(title),
    description,
    rewardAmount: { fine: [MISSING, 0, 12.34, 10_000], refused: [null, -0.01, 12.345, 10_000.01, '20'] },
    reopens: { fine: [MISSING, null, true, false], refused: ['true', 1] },
  }],
  [AcceptOrderDto, {}, { title: words, description: words, rewardAmount: number }],
  [CancelOrderDto, {}, { outcome: { fine: [MISSING, null, 'CANCELLED', 'ASKED', 'REOPENED'], refused: ['', 'cancelled', 'DONE', 5] } }],
  [CompleteOrderDto, {}, { helperId: words }],
  [NearbyOrdersDto, { latitude: '40', longitude: '-73' }, {
    latitude: placeInAddress(90),
    longitude: placeInAddress(180),
    radius: { fine: [MISSING], kept: [['100', 100], ['50000', 50_000]], refused: ['99', '50001', 'far', ''] },
  }],
  [AgentMessageDto, { message: 'Hi' }, {
    message: { fine: ['x', long(1000)], kept: [[' a\nb ', 'a\nb']], refused: [MISSING, null, '', ' ', long(1001), 5] },
    id,
  }],
  [CreateAgentKeyDto, { name: 'Bot' }, {
    name,
    maxRewardUsd: { fine: [MISSING, null, 10, 12.34, 200], refused: [9.99, 200.01, 12.345, '20', NaN] },
  }],
  [UpdateProfileDto, {}, {
    name: mayBeMissing(name),
    currentPassword: { ...words, fine: words.fine.filter((value) => value !== null), refused: [null, ...words.refused] },
    newPassword: mayBeMissing(password),
    notificationRadius: { fine: [MISSING, 500, 1000, 2000, 5000], refused: [null, 0, 750, 10_000, '500'] },
  }],
  [LoginDto, { identifier: 'ann@example.com', password: 'x' }, {
    identifier: { fine: ['x', long(300)], refused: [MISSING, null, 5, {}] },
    password: { fine: ['x', long(300)], refused: [MISSING, null, 5, {}] },
  }],
  [ForgotPasswordDto, {}, { email }],
  [ResetPasswordDto, { email: 'ann@example.com', code: '12345678', newPassword: Strong(8) }, {
    email,
    code: { fine: ['00000000'], refused: [MISSING, null, '1234567', '123456789', '1234567a', ' 12345678'] },
    newPassword: withMissing(password),
  }],
  [RegisterDto, { email: 'ann@example.com', password: Strong(8), name: 'Ann' }, {
    email,
    password: withMissing(password),
    name,
    phone: {
      fine: [MISSING, '+12125550123', `+${'1'.repeat(31)}`],
      kept: [['', undefined], [' ', undefined], [null, undefined], ['(212) 555-0123', '2125550123'], ['none', undefined], ['+١٢١٢٥٥٥٠١٢٣', '+12125550123'], ['０１２３４５６７８９', '0123456789'], ['๐๑๒๓๔๕๖๗๘๙', '0123456789']],
      refused: [`+${'1'.repeat(32)}`, 5, ['1']],
    },
  }],
  [CreateReportDto, { reason: 'SPAM' }, {
    reportedUserId: id,
    orderId: id,
    messageId: id,
    reason: { fine: ['SPAM', 'INAPPROPRIATE', 'HARASSMENT', 'SCAM', 'SAFETY', 'OTHER'], refused: [MISSING, null, '', 'spam', 'RUDE'] },
    details: { fine: [MISSING, null, '', long(1000)], refused: [long(1001), 5] },
  }],
];

const show = (value: unknown) => {
  if (typeof value === 'symbol') return 'left out';
  if (typeof value === 'number') return String(value);
  const text = JSON.stringify(value);
  return text.length > 40 ? `${text.slice(0, 12)}… (${(value as string).length})` : text;
};

describe.each(RULES.map(([type, rest, fields]) => ({ of: type.name, type, rest, fields })))('$of', ({ type, rest, fields }) => {
  const send = (body: object) => pipe.transform(body, { type: 'body', metatype: type }) as Promise<Record<string, unknown>>;
  const withField = (field: string, value: unknown) => {
    const body: Record<string, unknown> = { ...rest, [field]: value };
    if (value === MISSING) delete body[field];
    return body;
  };

  describe.each(Object.keys(fields))('%s', (field) => {
    const { fine, kept = [], refused } = fields[field];
    it.each([...fine.map((value) => [value, value === MISSING ? undefined : value]), ...kept].map(([sent, is]) => [show(sent), sent, is]))(
      'takes %s', async (_, sent, is) => {
        expect((await send(withField(field, sent)))[field]).toEqual(is);
      },
    );
    it.each(refused.map((value) => [show(value), value]))('refuses %s', async (_, value) => {
      await expect(send(withField(field, value))).rejects.toMatchObject({ status: 400 });
    });
  });

  if ('name' in fields && !('maxRewardUsd' in fields)) {
    it('says in words how long a name may be', async () => {
      await expect(send({ ...rest, name: long(51) })).rejects.toMatchObject({ response: { message: ['Enter a name of up to 50 characters.'] } });
    });
  }

  it('refuses what it does not know', async () => {
    await expect(send({ ...rest, isAdmin: true })).rejects.toMatchObject({ status: 400 });
  });
});
