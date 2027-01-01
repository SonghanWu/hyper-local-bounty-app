/** Reporting someone, a new name or password, and deleting the account. */
import { PASSWORD, emailFor, logIn, signUp } from '../people';
import type { Days, Move, Weighted } from './days';
import { type Gig, type Name, called, holdsAccount, leaveAs } from './world';

const REASONS = ['Inappropriate content', 'Harassment', 'Scam or fraud', 'Safety concern', 'Spam', 'Other'];

export function reportMove(days: Days, who: Name, g: Gig, other: Name): Move {
  const phone = days.phones[who];
  const reason = days.roll(REASONS.length);
  return {
    who,
    say: `reports ${other} from "${g.title}": ${REASONS[reason]}`,
    gig: g,
    after: () => {},
    prepare: async () => {
      await days.openGig(who, g);
      await phone.tap('Report or block');
      await phone.answer('Options', 'Report');
      // Android shows the reasons two at a time
      if (phone.device.os === 'android') {
        for (let page = 0; page < Math.floor(reason / 2); page++) await phone.answer('Why are you reporting this?', 'More…');
      }
    },
    commit: () => phone.answer('Why are you reporting this?', REASONS[reason]).then(() => undefined),
    shows: () => phone.sees('Report sent'),
    dialogs: ['Report sent'],
    breakable: true,
  };
}

/** Change what is on the Profile screen and save it. */
async function saveProfile(days: Days, who: Name, fill: () => Promise<void>) {
  const phone = days.phones[who];
  await days.home(who);
  await phone.tap('Profile');
  // The screen may still show a name from before it was changed on the other phone,
  // and would put it back (see model-days-found)
  await phone.type('Name', called(days.world, who));
  await fill();
  await phone.tap('Save changes');
  await phone.answer('Changes saved');
}

/** Ann's other phone still has the old login: it has to log in again. */
async function otherPhoneLogsInAgain(days: Days, old: string) {
  const { phone } = days.spare;
  await phone.goHome();
  await phone.tap('My gigs');
  await phone.answer('Please log in again');
  await phone.sees('New to PinGig?');
  if (old !== days.passwords.Ann) {
    await logIn(phone, days.emails.Ann, old);
    await phone.sees('Wrong email, phone number or password.');
  }
  await logIn(phone, days.emails.Ann, days.passwords.Ann);
  await phone.sees('Gigs near you');
}

export function accountMoves(days: Days, who: Name): Weighted[] {
  const phone = days.phones[who];
  const held = holdsAccount(days.world, who);
  const move = (say: string, after: Move['after'], commit: Move['commit']): Move => ({
    who,
    say,
    after,
    prepare: async () => {},
    commit,
    shows: async () => {},
    dialogs: [],
  });

  return [
    [
      1,
      () => {
        const name = `${who} ${days.pick(['Lee', '王', "O'Brien", '🌻'])} ${++days.serial}`;
        return move(
          `is now called "${name}"`,
          (world) => void (world.names[who] = name),
          async () => {
            await saveProfile(days, who, () => phone.type('Name', name));
          },
        );
      },
    ],
    [
      1,
      () => {
        const next = `Rainy${++days.serial}day`;
        return move(
          'changes the password',
          () => {},
          async () => {
            const old = days.passwords[who];
            await saveProfile(days, who, async () => {
              await phone.tap('Change password');
              await phone.type('Current password', old);
              await phone.type('New password', next);
              await phone.type('Confirm new password', next);
            });
            days.passwords[who] = next;
            // This phone stays signed in
            await phone.tap('My gigs');
            await phone.pullToRefresh();
            expect(phone.reads('New to PinGig?')).toBe(false);
            if (who === 'Ann') await otherPhoneLogsInAgain(days, old);
          },
        );
      },
    ],
    [
      held ? 1 : 2,
      () => {
        // The number this account will go by once it is gone
        const ghost = `Gone${days.gone.size + 1}`;
        return move(
          held ? 'tries to delete the account' : 'deletes the account and signs up again',
          (world) => void (held || leaveAs(world, who, ghost)),
          async () => {
            await days.home(who);
            await phone.tap('Profile');
            await phone.tap('Delete account');
            await phone.answer('Delete account?', 'Delete');
            if (held) return void (await phone.answer('Could not delete account'));
            await phone.answer('Account deleted');
            days.forget(who);
            const old = days.emails[who];
            await logIn(phone, old, days.passwords[who]);
            await phone.sees('Wrong email, phone number or password.');
            // Back from the login screen's fields to a new account
            days.emails[who] = emailFor(who);
            days.passwords[who] = PASSWORD;
            await signUp(phone, days.emails[who]);
            await phone.sees('Gigs near you');
            days.ids[who] = (await phone.call('get', '/users/me')).user.id;
            if (who === 'Ann') await otherPhoneLogsInAgain(days, PASSWORD);
          },
        );
      },
    ],
  ];
}
