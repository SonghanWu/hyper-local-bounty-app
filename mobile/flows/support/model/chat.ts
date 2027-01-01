/** A message or three: long and odd ones, over bad connections, to someone who is away. */
import type { Days, Move } from './days';
import { NAMES, type Gig, type Name, blocked, called, keyOf } from './world';

const ODD = [
  '',
  '',
  ' 👩‍👩‍👧 🇯🇵 👍🏽',
  ' 明天下午三点，可以吗？',
  ' مرحبا، أنا في الطريق',
  '\nsecond line\n\nfourth line',
  ' see www.example.com/a?b=1, thanks',
  ' <b>&amp;</b> %s ${x} \\n null',
  ' word'.repeat(500),
];
/** The field's own limit. */
const MAX = 2000;
/** More follows when a decision is near: where to explain instead. */
const CLOSED = /^No message can be sent in this chat\./;

export function chatMove(days: Days, who: Name, g: Gig, peer: Name): Move {
  const phone = days.phones[who];
  // A word for the judge, in some
  const marker = days.roll(3) ? '' : who === g.by ? ' [fake:refund]' : ' [fake:payout]';
  const refused = blocked(days.world, who, peer);
  /** Opened since the block, the chat has no field at all, unless an unsent text waits in it. */
  let isClosed = false;
  const trouble = refused || !days.faultsOn || days.roll(4) ? null : days.pick(['deaf', 'blink', 'down'] as const);
  // The other one has the chat open and loses their signal for a moment
  const away = !refused && !trouble && days.faultsOn && days.roll(5) === 0;
  const count = !refused && (!trouble || trouble === 'deaf') && days.roll(5) === 0 ? 3 : 1;
  // As typed, now and then with spaces around
  const texts = Array.from({ length: count }, () => {
    const space = days.roll(8) ? '' : '  ';
    return `${space}Note ${++days.serial} from ${who}${marker}${days.pick(ODD)}${space}`.slice(0, MAX);
  });
  const sent = texts.map((text) => text.trim());
  const shown = (text: string) => JSON.stringify(text.length > 80 ? `${text.slice(0, 60)}… (${text.length})` : text);
  return {
    who,
    say:
      `writes ${sent.map(shown).join(', ')} about "${g.title}"${refused ? ' (blocked)' : ''}` +
      `${trouble ? ` [connection: ${trouble}]` : ''}${away ? ` [${peer} loses the signal]` : ''}`,
    gig: g,
    after: (world) => {
      const chat = world.gigs.find((x) => x.title === g.title)!.chat;
      if (!refused) chat.push(...sent.map((text) => ({ from: who, text, mine: true })));
    },
    prepare: async () => {
      if (refused) {
        await days.openGig(who, g);
        await phone.tap(`Chat with ${called(days.world, peer)}`);
        await phone.until(() => phone.reads(CLOSED) || phone.hasButton('send'), 'the chat or why it is closed');
        isClosed = phone.reads(CLOSED);
        return;
      }
      // The other phone of the same person, with the chat open
      if (who === 'Ann' || peer === 'Ann') await days.openChat('Ann', g, peer === 'Ann' ? who : peer, days.spare.phone);
      await days.openChat(who, g, peer);
      if (away) {
        await days.openChat(peer, g, who);
        await days.connected(peer);
        await days.quiet(peer, 300);
        days.links[peer].cut();
      }
    },
    commit: async () => {
      if (isClosed) return;
      await days.send(who, g, texts, trouble);
      if (away) days.links[peer].restore();
    },
    shows: async () => {
      if (refused) return phone.sees(isClosed ? CLOSED : 'Message not sent');
      await days.reads(phone, g, who, sent);
      // The other one reads it, with everything meant for them
      if (!away) await days.openChat(peer, g, who);
      await days.reads(days.phones[peer], g, peer, sent);
      await days.home(peer);
      if (who === 'Ann' || peer === 'Ann') await days.reads(days.spare.phone, g, 'Ann', sent);
      // Nobody else gets to read it
      const other = NAMES.find((name) => name !== who && name !== peer)!;
      const asked = days.phones[other].call('get', `/chat/${days.orderIds.get(keyOf(g))}/messages`);
      await expect(asked).rejects.toMatchObject({ response: { status: 403 } });
    },
    dialogs: refused ? ['Message not sent'] : [],
  };
}
