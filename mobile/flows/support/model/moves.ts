/** What the three people do. */
import { accept, fillInGig, logIn, logOut } from '../people';
import { setUpPayouts } from '../seed';
import type { Days, Move, Weighted } from './days';
import { NAMES, type Gig, type Name, blocked, cancelPending, openTo, otherOn, toRefund, keyOf, type World } from './world';

export function peopleMoves(days: Days, who: Name): Weighted[] {
  const w = days.world;
  const phone = days.phones[who];
  const moves: Weighted[] = [];
  const add = (weight: number, move: () => Move) => moves.push([weight, move]);
  const change = (title: string, edit: (g: Gig) => void) => (world: World) =>
    edit(world.gigs.find((g) => g.title === title)!);
  /** A button on the gig page, then an answer in the dialog it opens. */
  const onPage = (
    say: string,
    g: Gig,
    button: string,
    [title, answer]: [string, string],
    edit: (g: Gig) => void,
    rest: Pick<Move, 'shows' | 'dialogs' | 'again'> & { watcher?: Name | null },
  ): Move => ({
    who,
    say: `${say} "${g.title}"`,
    gig: g,
    after: change(g.title, edit),
    prepare: async () => {
      await days.openGig(who, g);
      await phone.tap(button);
    },
    commit: () => phone.answer(title, answer).then(() => undefined),
    again: async (stale) => {
      await stale.tap(button);
      // A stale page words the question as things stood
      await stale.answer(title, answer);
    },
    breakable: true,
    ...rest,
    watcher: rest.watcher ?? undefined,
  });
  const told = (name: Name | null) => (name && days.roll(2) ? name : undefined);
  /** The server says no, and the page stays as it was. */
  const refused = (title: string): Pick<Move, 'shows' | 'dialogs' | 'again'> => ({
    shows: async () => {
      await phone.sees(title);
    },
    dialogs: [title],
    again: undefined,
  });

  if (w.gigs.length < 8) {
    add(w.gigs.length < 3 ? 14 : 5, () => {
      const title = `Errand ${++days.serial}`;
      const reward = days.pick([10, 20, 33.33, 200, 15.5]);
      const card = days.pick(['pay', 'pay', 'pay', 'late', 'cancel', 'decline'] as const);
      return {
        who,
        say: `posts "${title}" for ${reward} (card: ${card})`,
        posts: true,
        after: (world) =>
          void world.gigs.push({
            title,
            by: who,
            reward,
            status: 'PENDING',
            money: card === 'pay' ? 'PAID' : 'REQUIRES_PAYMENT',
            helper: null,
            done: false,
            disputed: false,
            asked: false,
            declined: false,
            onHold: false,
            takenBack: false,
            chat: [],
          }),
        prepare: async () => {
          days.useCard(who, card);
          await days.home(who);
          await fillInGig(phone, title, String(reward));
        },
        // fillInGig ends with the tap that sends it
        commit: async () => {},
        shows: async () => {
          await phone.sees(card === 'pay' || card === 'late' ? 'Gig posted' : 'Payment needed');
        },
        dialogs:
          card === 'pay' || card === 'late' ? ['Gig posted'] : card === 'decline' ? ['Payment failed', 'Payment needed'] : ['Payment needed'],
        breakable: true,
      };
    });
    add(1, () => ({
      who,
      say: 'fills in a gig and closes the sheet',
      after: () => {},
      prepare: async () => {
        await days.home(who);
        await phone.tap('Post a gig');
        await phone.type('What do you need done?', 'Never mind');
        await phone.type('Reward in dollars', '12');
      },
      commit: () => phone.tap('Close'),
      shows: () => phone.sees('Gigs near you'),
      dialogs: [],
    }));
  }

  for (const g of w.gigs) {
    const mine = g.by === who;
    const helping = g.helper === who;
    const running = g.status === 'ACCEPTED';
    if (mine && g.status === 'PENDING' && g.money === 'REQUIRES_PAYMENT' && !days.awaitsNews(g)) {
      add(6, () => {
        const card = days.pick(['pay', 'pay', 'late', 'cancel', 'decline'] as const);
        return {
          who,
          say: `pays for "${g.title}" (card: ${card})`,
          gig: g,
          after: change(g.title, (x) => void (card === 'pay' && (x.money = 'PAID'))),
          prepare: async () => {
            await days.openGig(who, g);
            days.useCard(who, card);
          },
          commit: () => phone.tap(/^Pay \$/),
          shows: async () => {
            if (card === 'pay' || card === 'late') await phone.sees('Payment received');
            else if (card === 'decline') await phone.sees('Payment failed');
            else await days.quiet(who);
          },
          dialogs: card === 'pay' || card === 'late' ? ['Payment received'] : card === 'decline' ? ['Payment failed'] : [],
          breakable: true,
          // Only after a card that went through and was heard of: a second tap would pay otherwise,
          // and the fake Stripe can't say "already paid" before the server has heard
          again: card === 'pay' ? (stale) => stale.tap(/^Pay \$/) : undefined,
        };
      });
    }
    if (mine && g.status === 'PENDING') {
      add(2, () => {
        const title = `${g.title.split(',')[0]}, reworded ${++days.serial}`;
        return {
          who,
          say: `renames "${g.title}" to "${title}"`,
          gig: g,
          after: change(g.title, (x) => (x.title = title)),
          prepare: async () => {
            await days.openGig(who, g);
            await phone.tap('Edit gig');
            await phone.type('What do you need done?', title);
          },
          commit: () => phone.tap('Save changes'),
          again: async (stale) => {
            await stale.tap('Edit gig');
            await stale.type('What do you need done?', title);
            await stale.tap('Save changes');
          },
          shows: async () => {
            await phone.sees(title);
            await days.until(
              () => !phone.hasButton('Save changes'),
              () => `the edit sheet of ${who} stays open`,
            );
          },
          dialogs: [],
          breakable: true,
        };
      });
      add(2, () =>
        onPage('cancels', g, 'Cancel gig', ['Cancel this gig?', 'Cancel gig'], toRefund, {
          shows: () => phone.sees('Gig cancelled'),
          dialogs: ['Gig cancelled'],
        }),
      );
    }
    if (openTo(w, who).includes(g)) {
      add(8, () => ({
        who,
        say: `accepts "${g.title}"`,
        gig: g,
        watcher: told(g.by),
        after: change(g.title, (x) => {
          x.status = 'ACCEPTED';
          x.helper = who;
          x.chat.forEach((m) => (m.mine = false));
        }),
        prepare: async () => {
          // The fake Stripe forgets bank details once the wallet asked about them
          if (days.roll(3)) await setUpPayouts(phone);
          await days.openGig(who, g);
        },
        commit: async () => {
          // With trouble on the way there is no telling which dialogs come
          if (!days.faulty) return accept(phone);
          await setUpPayouts(phone);
          await phone.tap(/^Accept for /);
          days.arm();
          await phone.answer('Accept this gig?', 'Accept');
        },
        shows: () => phone.sees('In progress'),
        dialogs: [],
        breakable: true,
        armsItself: true,
        again: async (stale) => {
          await stale.tap(/^Accept for /);
          await stale.answer('Accept this gig?', 'Accept');
        },
      }));
      const rival = NAMES.find((n) => n !== who && n !== g.by)!;
      add(2, () => {
        const gone = days.roll(2) === 0 || !openTo(w, rival).includes(g);
        return {
          who,
          say: `accepts "${g.title}" after ${gone ? `${g.by} cancelled it` : `${rival} took it`} unseen`,
          gig: g,
          after: change(g.title, (x) => {
            if (gone) return toRefund(x);
            x.status = 'ACCEPTED';
            x.helper = rival;
            x.chat.forEach((m) => (m.mine = false));
          }),
          prepare: async () => {
            await days.openGig(who, g);
            const id = days.orderIds.get(keyOf(g))!;
            // The fake Stripe forgets bank details once the wallet asked about them
            if (!gone) await setUpPayouts(days.phones[rival]);
            await days.phones[gone ? g.by : rival].call('post', `/orders/${id}/${gone ? 'cancel' : 'accept'}`);
            await phone.tap(/^Accept for /);
          },
          commit: () => phone.answer('Accept this gig?', 'Accept').then(() => undefined),
          shows: async () => {
            await phone.sees('Could not accept this gig');
            await days.quiet(who);
            await days.until(
              () => !phone.reads('Requester'),
              () => `${who} is left on a gig that is gone: ${phone.lines().join(' | ')}`,
            );
          },
          dialogs: ['Could not accept this gig'],
        };
      });
    }
    if (running && (mine || helping)) {
      const peer = (mine ? g.helper : g.by)!;
      add(5, () => chatMove(days, who, g, peer));
    }
    if (running && helping && !g.done && !g.asked) {
      add(6, () =>
        onPage('marks as done', g, 'Mark as done', ['Work finished?', 'Mark as done'], (x) => (x.done = true), {
          watcher: told(g.by),
          shows: () => phone.sees('Waiting for confirmation'),
          dialogs: [],
        }),
      );
    }
    if (running && mine) {
      add(g.disputed ? 1 : g.done ? 5 : 2, () =>
        onPage(
          'confirms',
          g,
          "Confirm it's done",
          ['Is the work done?', 'Complete'],
          (x) => {
            if (x.onHold) return;
            x.status = 'COMPLETED';
            x.money = 'PAID_OUT';
          },
          g.onHold
            ? refused('Could not complete this gig')
            : { watcher: told(g.helper), shows: () => phone.sees('Completed'), dialogs: ['Gig completed'] },
        ),
      );
    }
    if (running && mine && g.done && !g.disputed) {
      const late = days.age(g, 'done') >= 72;
      add(14, () =>
        onPage(
          'reports a problem with',
          g,
          'Report a problem',
          ['Report a problem?', 'Report problem'],
          (x) => void (late || (x.disputed = true)),
          late ? refused('Error') : { watcher: told(g.helper), shows: () => phone.sees('Problem reported'), dialogs: [] },
        ),
      );
    }
    if (running && mine && !g.done && !g.asked && !g.declined && !g.disputed) {
      add(3, () =>
        onPage('asks to cancel', g, 'Cancel gig', ['Cancel this gig?', 'Cancel gig'], (x) => (x.asked = true), {
          watcher: told(g.helper),
          shows: () => phone.sees('Cancellation requested'),
          dialogs: ['Cancellation requested'],
        }),
      );
    }
    if (helping && cancelPending(g)) {
      add(5, () =>
        onPage(
          'agrees to cancel',
          g,
          'Agree to cancel',
          ['Agree to cancel?', 'Agree'],
          (x) => void (x.onHold || toRefund(x)),
          g.onHold ? refused('Error') : { watcher: told(g.by), shows: () => phone.sees('Cancelled'), dialogs: [] },
        ),
      );
      add(12, () =>
        onPage(
          'declines to cancel',
          g,
          'Decline',
          ['Decline cancellation?', 'Decline'],
          (x) => void (days.age(g, 'asked') >= 48 || (x.declined = true)),
          days.age(g, 'asked') >= 48
            ? refused('Error')
            : { watcher: told(g.by), shows: () => phone.sees('Cancellation declined'), dialogs: [] },
        ),
      );
    }
    if (running && helping && !cancelPending(g)) {
      const dropsOut = !g.disputed && !g.asked;
      // Giving up refunds the requester, which a chargeback doesn't allow
      const stuck = !dropsOut && g.onHold;
      add(2, () =>
        onPage(
          dropsOut ? 'drops out of' : 'gives up',
          g,
          'Cancel gig',
          [dropsOut ? 'Drop out of this gig?' : 'Cancel this gig?', dropsOut ? 'Drop out' : 'Cancel gig'],
          (x) => {
            if (stuck) return;
            // While the bank looks at the payment nobody else may start on it
            if (!dropsOut) return toRefund(x);
            if (x.onHold) return void (x.status = 'CANCELLED');
            x.status = 'PENDING';
            x.helper = null;
            x.done = false;
            x.chat.forEach((m) => (m.mine = false));
          },
          stuck
            ? refused('Could not cancel this gig')
            : {
                watcher: told(g.by),
                shows: async () => {
                  await phone.sees(dropsOut ? 'You dropped out' : 'Gig cancelled');
                  await days.quiet(who);
                },
                dialogs: [dropsOut ? 'You dropped out' : 'Gig cancelled'],
              },
        ),
      );
    }
    const other = otherOn(g, who);
    if ((mine || helping) && other && !w.blocks.includes(`${who}>${other}`)) {
      add(1, () => ({
        who,
        say: `blocks ${other} from "${g.title}"`,
        gig: g,
        after: (world) => void world.blocks.push(`${who}>${other}`),
        prepare: async () => {
          await days.openGig(who, g);
          await phone.tap('Report or block');
          await phone.answer('Options', 'Block user');
        },
        commit: () => phone.answer(`Block ${other}?`, 'Block').then(() => undefined),
        shows: () => phone.sees('Blocked'),
        dialogs: ['Blocked'],
        breakable: true,
      }));
    }
  }

  for (const block of w.blocks.filter((b) => b.startsWith(`${who}>`))) {
    const other = block.split('>')[1];
    add(5, () => ({
      who,
      say: `unblocks ${other}`,
      after: (world) => void (world.blocks = world.blocks.filter((b) => b !== block)),
      prepare: async () => {
        await days.home(who);
        await phone.tap('Profile');
        await phone.tap(`Unblock ${other}`);
      },
      commit: () => phone.answer(`Unblock ${other}?`, 'Unblock').then(() => undefined),
      shows: async () => {
        await days.until(
          () => !phone.hasButton(`Unblock ${other}`),
          () => `${other} stays in ${who}'s blocked list`,
        );
      },
      dialogs: [],
      breakable: true,
    }));
  }

  const lifecycle = (say: string, act: () => Promise<void>): (() => Move) => () => ({
    who,
    say,
    after: () => {},
    prepare: async () => {},
    commit: act,
    shows: async () => {},
    dialogs: [],
  });
  const open = w.gigs.filter((g) => g.by === who || g.helper === who);
  add(1, () => {
    const g = open.length ? days.pick(open) : undefined;
    return lifecycle(g ? `leaves the app on "${g.title}" and comes back` : 'leaves the app and comes back', async () => {
      if (g) await days.openGig(who, g);
      else await days.home(who);
      await phone.leaveAndReturn();
      await days.quiet(who);
      if (g) await days.checkGigPage(who, g);
    })();
  });
  add(1, () =>
    lifecycle('kills the app and opens it again', async () => {
      await phone.closeApp();
      await phone.openApp();
      await phone.sees('Gigs near you');
    })(),
  );
  add(1, () =>
    lifecycle('logs out and in again', async () => {
      await days.home(who);
      await logOut(phone);
      await logIn(phone, days.emails[who]);
      await phone.sees('Gigs near you');
    })(),
  );
  return moves;
}

/** A message, sometimes with a word for the judge, sometimes over a bad connection. */
function chatMove(days: Days, who: Name, g: Gig, peer: Name): Move {
  const phone = days.phones[who];
  const marker = days.roll(3) ? '' : who === g.by ? ' [fake:refund]' : ' [fake:payout]';
  const text = `Note ${++days.serial} from ${who}${marker}`;
  const refused = blocked(days.world, who, peer);
  const trouble = refused || !days.faultsOn || days.roll(4) ? null : days.pick(['deaf', 'blink', 'down'] as const);
  return {
    who,
    say: `writes "${text}" about "${g.title}"${refused ? ' (blocked)' : ''}${trouble ? ` [connection: ${trouble}]` : ''}`,
    gig: g,
    after: (world) => {
      if (!refused) world.gigs.find((x) => x.title === g.title)!.chat.push({ from: who, text, mine: true });
    },
    prepare: async () => {
      // The other phone of the same person, with the chat open
      if (who === 'Ann' || peer === 'Ann') await days.openSpareChat(g, peer === 'Ann' ? who : peer);
      await days.openGig(who, g);
      await phone.tap(`Chat with ${peer}`);
      await phone.type('Type a message', text);
    },
    commit: () => days.send(who, g, text, trouble),
    shows: async () => {
      if (refused) return phone.sees('Message not sent');
      await days.reads(phone, g, who, text);
      // The other one reads it, with everything meant for them
      await days.openGig(peer, g);
      await days.phones[peer].tap(`Chat with ${who}`);
      await days.reads(days.phones[peer], g, peer, text);
      await days.home(peer);
      if (who === 'Ann' || peer === 'Ann') await days.reads(days.spare.phone, g, 'Ann', text);
    },
    dialogs: refused ? ['Message not sent'] : [],
  };
}
