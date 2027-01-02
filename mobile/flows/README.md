# Click-through tests

Each test hands one to three people a simulated phone running the real app
(`App.tsx`, every screen, real HTTP and sockets) and lets them tap, type, answer
dialogs and go back. All phones talk to one real backend.

```bash
cd mobile
npm run test:flows                                # needs PostgreSQL and Redis on localhost
npx jest -c jest.flows.config.js cancel           # one file, without rebuilding the backend
SEEDS=7,8,9 STEPS=600 npx jest -c jest.flows.config.js random   # other random walks
SEEDS=7,8,9 STEPS=40 npx jest -c jest.flows.config.js model-days   # other random days
SEEDS=7,8,9 STEPS=200 npx jest -c jest.flows.config.js neighbourhood   # five people, SHRINK=1 to cut a failure down
FLOW_LATE_MS=300 npx jest -c jest.flows.config.js wallet   # every answer 150 to 450 ms late; tests that count requests may fail this way
FLOW_OS=android npx jest -c jest.flows.config.js interruptions   # Android phones
FLOW_NET=phone npx jest -c jest.flows.config.js weak-network   # axios, socket.io and React Native's XMLHttpRequest and WebSocket as in the app on a phone; only the native part under them is made here
TZ=America/Los_Angeles npx jest -c jest.flows.config.js dates   # phones somewhere else than the server, which stays on UTC
ROUNDS=20 npx jest -c jest.flows.config.js lifecycle            # more gigs in a row
```

The run builds a fresh `bounty_flow_test_<port>` database and starts its own
backend with the in-memory Stripe and dispute judge, so it can't reach real
services. It also fails if the backend logged an error that no screen showed.

| File | What happens in it |
|---|---|
| `full-lifecycle` | Sign up, post, pay, accept, chat, finish, get paid; repeated with roles swapped; closing the payment sheet over and over |
| `cancel-and-dispute` | Cancelling, dropping out, reported problems, chargebacks, two helpers racing for one gig |
| `accounts-and-screens` | Tabs and map, late verification, shared phone, editing, deleting, blocking, no location, impatient taps |
| `slow-gps` | A phone that takes seconds to find itself: nothing waits for it, a rough position will do for the list, a wrong last known position gets corrected |
| `weak-network` | Slow, lossy and broken connections (`support/network.ts`): in the chat, while paying, at the start, for longer than 20 seconds |
| `interruptions` | App killed while paying or chatting, tapped notifications, refused permissions, expired logins, updating and reinstalling |
| `busy-week` | One helper, two neighbours and a gig of their own: lists and wallets stay right without restarting |
| `same-gig` | Acting on a gig that someone else is changing: cancelled, taken from the map, accepted while being edited, finished mid-chat |
| `account-life` | Forgotten password, changing it while another phone is mid-task, blocking mid-gig, deleting an account |
| `money-cents` | Rewards with cents: what the helper is shown against what is really sent |
| `payout-setup` | Leaving bank details half way, the help icon, coming back from the browser |
| `chat-habits` | Quick and long messages on three phones, a refused one, a new helper, links, typing while the signal blinks |
| `demo-accounts` | What an app reviewer does, testers sharing one account, far-away tester gigs, blocking |
| `dispute-two-sides` | A verdict arriving while each person is somewhere else, and what each reads about the money |
| `random-taps` | Seeded random tapping; no crash, no nonsense text, and the books must be right at the end |
| `model-days` | Three people, one of them on two phones, live seeded random days: gigs posted, edited, taken, done and cancelled; long and odd chat messages; blocking and reporting; new names and passwords, logging out, deleted accounts; lost answers, 502s, cut connections and the app killed midway; days and months going by and late, repeated or out-of-order news from Stripe. A small model checks the server, the money, every chat and every screen (`support/model`) |
| `model-days-found` | What building `model-days` and its model turned up, each as a short fixed story |
| `android` | Android phones: a whole gig, three-button dialogs, the back button on every screen, sheet and dialog |
| `notification-taps` | Old notifications (gig cancelled, taken, another account's), and a tap while a sheet is open, a block answered after the tap |
| `moving-around` | Location off, refused for good or allowed late, going across town, distance alerts for gigs that ended |
| `editing-and-reopening` | Odd rewards and titles, rewording a gig before and after paying, testers editing and reopening free gigs |
| `yes-on-old-facts` | A yes given while the phone heard nothing: starting again after verifying elsewhere, saving a gig cancelled meanwhile |
| `long-histories` | Seventy messages, 26 finished gigs against the wallet, a crowded list, tabs switched faster than a slow network |
| `blocking` | Blocking and reporting from a gig, the chat and the wallet, on iPhone and Android, then unblocking |
| `server-trouble` | Restarts, 500, 502 pages, 429 and late answers (`support/server-trouble.ts`): nothing done twice, no programmer's words |
| `two-phones` | One account on two phones, two accounts on one phone: who gets the notifications, logins that ended elsewhere |
| `old-and-new-phone` | One account on two phones: a tablet with location refused, one chat typed in from both, the same button on both |
| `gig-page-waits` | What the gig page asks and says while the bank holds the payment; a day of three gigs with every page checked against the server after each step |
| `time-and-dates` | Time zones, New Year, "… ago", a wrong phone clock, the 48 and 72 hours running out on screen |
| `typed-text` | Emoji, Chinese, Arabic, very long text, pasted spaces and line breaks, amounts, words wrongly taken as banned |
| `typed-and-refused` | The account forms where phone and server could disagree: "go" pressed over and over, pasted codes, numbers with dashes, emoji passwords |
| `round-after-round` | The same two people, gig after gig with roles swapped, taken and dropped again |
| `away-and-back` | The app reopened after the world changed: gig done, taken or ended, blocked, notification for the open gig |
| `paying-again` | Cards declined, sheets closed, lost answers, gigs cancelled elsewhere: nobody pays twice |
| `handing-over` | Wallet and payout setup offline, logging out offline, the next person on the same phone |
| `lists-while-waiting` | The distance changed while the list still waits: for the phone during a pull-to-refresh, or for an older answer |
| `who-says-what` | By ear: whose each chat message is, page headings, and no location alert after a log out |
| `screen-reader` | Every screen and sheet read aloud (`support/walker.ts`): labels, roles, no two alike, busy states |
| `first-day` | Clumsy sign-up, the mailed code late, wrong, expired or pasted, killed half way, forgotten password, a first gig |
| `permissions-and-map` | Location refused, switched off, taken away or approximate, notifications allowed late, pins against the list |
| `edits-and-double-taps` | A gig reworded while the helper reads it or takes it, and a second tap on every main button |
| `all-day` | Hundreds of page changes and lost connections: nothing piles up; the location watch and the map's polling stop |
| `news-on-screen` | News arriving at a list, a chat being typed in, an open question or a gig page |
| `links-and-verify` | Links, mail addresses and stated rules against the website and server; verifying the email late |
| `forms` | Every form filled in badly (one-character and over-long names, mistyped mail, huge rewards, pasted codes), then well; refusals read aloud |
| `changed-under-you` | A gig reworded, taken or cancelled, an account deleted or a second phone saving, while someone is in a form or dialog |
| `long-session` | Eight gigs between two people with every ending, lists and wallets checked each time, then the phone changes hands |
| `lost-answers` | Sign up, log in, codes, passwords, profile, account deletion, block, report, gig buttons, payouts, log out: done but never answered, a 502, or 20 seconds |
| `wallet-truth` | Every ending, chargebacks, support refunds, payout day and a returned payout: wallets against what Stripe did, to the cent |
| `where-am-i` | Only approximate location, a late fix, moving with the form open or the app away, the date line and the pole |
| `whereabouts` | Found by `alert-days`: location refused, or logged out and in again, without signal; the server then knows where they are exactly if it may |
| `reviewer` | A store reviewer on the two demo accounts: refused permissions, links, report, block, filter, the next day's reviewer, money wording, password and deletion |
| `every-way-back` | Back, swipe, Android back, tabs, notifications, cold starts and ended logins: where each one lands and what is still typed |
| `shared-phone` | A household on one phone, an account deleted and made again, and answers that arrive after the next person has logged in |
| `one-building` | Many gigs on one spot, from list and map; helpers rushing them; three chats at once; a requester with a gig at every stage |
| `old-news` | Buttons tapped late on screens the world has moved past: the refusal is in plain words, says "gig", and the screen then shows the truth |
| `coming-back` | The app put away mid-task without signal and opened again: news at once, typing at once, a connection that died unnoticed, a gig cancelled or paid, a password changed or a log out meanwhile |
| `deploy-midway` | The backend really killed and started again, or replaced by a new one, while a message, Accept, a cancel request, Mark as done or Confirm is half way (`support/deploys.ts`, a backend of the file's own) |
| `dropped-midway` | Outages, a failed or hanging request and a changed password while two people accept, finish, cancel and chat: each thing happens once, and both screens end up right |
| `getting-in` | Logins that answer after the person has moved on, a forgotten password with the usual detours, verifying late or on another phone, a login that ends mid-task |
| `staying-in` | Gig updates after the server has hung up (a backend of the file's own that loses its database), and a push address that arrives after logout or after the next login |
| `neighbourhood` | Five people on four phones (two share one and swap logins) post, find, accept, chat, finish, argue, block and look at their money, while signals drop, apps sleep or are killed and answers are slow or lost. Screens are left open while others act. A small model checks the server, pop-ups, open screens, every list and the books; a failing run can be replayed and cut down to the steps that matter |
| `half-written` | A new gig or an edit half done: closed and reopened, the app away, no signal or a lost answer on Post and Save, a refused word, location off, the email still unverified |
| `half-done` | A chat message, a sign-up, a new password or a report half done: refused or unsent messages, one account on two phones, a block, a taken or mistyped address, the app closed before verifying |
| `notifications-on-and-off` | Notification permission refused, allowed late and taken away; registering through a 502 or no signal; a new push address; logging out and in; the "Share my location" switch against what the server then sends |
| `live-updates` | Screens left open: the server hanging up the live connections or the signal dropping, days in a pocket, both on one gig page, the chat and each tab during a change, a slow answer overtaken by a newer one |
| `neighbourhood-found` | What `neighbourhood` turned up, each as a short fixed story |
| `many-hands` | One gig through three or four helpers, dropped, cancelled and reopened: old notifications, second phones, open chats, problems and pushes never reach the next helper's gig; an earlier helper can still be blocked |
| `both-sides` | Two people who each work for the other, over two weeks: buttons, chats, lists, wallets, pushes and deadlines stay with their own gig and role, through blocking, late payout setup and account deletion |
| `stamps` | The small rewards for finished gigs: earned by both people, shown on the gig and in the profile, and kept without signal |
| `kept-on-the-phone` | What stays in storage and the Keychain: left by an older version, cut off, missing, restored onto a new phone, unreadable at startup, a full disk, the app killed midway, a login that expired weeks ago |
| `login-unreadable` | Android: a saved login that can never be decrypted does not stop signing in. |
| `quiet-messages` | Messages nothing else reads: alerts switched on with location off (Android), no signal when sending a code or a report. |
| `walked-away` | A button tapped, then on to something else before the server answers: no pop-up about the wrong gig, no payment sheet over other work, nothing typed is lost |
| `anything-goes` | Seeded random walks on three phones (one Android, one account on two) where the signal, the server, the app, storage, the Keychain, location, the card and the login go wrong between taps, load balancer pages appear, killed apps come back as a fresh copy, the map is used, alerts are switched and tabs opened mid-action; then everything is repaired and phones, server and money are compared (`SEEDS`, `STEPS`) |
| `anything-goes-found` | What `anything-goes` turned up, each as a short fixed story |
| `android-whole-days` | A gig's whole life between two Android phones with Back at each step, news over an open question, a notification tapped with the app closed, notifications allowed later in Settings |
| `android-days` | Whole gigs on Android: the Back button at every moment, walking away before the answer, leaving the app and coming back |
| `a-day-later` | New-gig alerts for a day after the app was opened, and none after switching them off, logging out or losing permission |
| `held-answers` | The load balancer answers 502, 503 or 504, at once or late, whether or not the server did the work: nothing twice, nothing untrue |
| `unnoticed` | Mistakes in the app's code that no other test noticed: stale answers, a deadline shown while the bank holds the money, the next person on the phone |
| `regulars` | The same few people doing many gigs for each other over weeks: lists, chats, wallets and money keep agreeing |
| `map-days` | People who use the map as their main screen: pins, cards, distances, Back, walking with the map open, gigs that go while a card shows them |
| `every-label` | A walker over every screen in long stories: labels for screen readers, amounts, dates, plurals, long names, large text |
| `swiped-away` | The app closed at the worst moment of every action and opened again: nothing twice, nothing lost without a word |
| `signal-comes-back` | Opened or used without signal, which returns after seconds, minutes or hours: every screen recovers by itself |
| `after-the-update` | What older versions left on the phone meets the current app, and the current app meets a server that is one version behind |
| `told-to-tap` | Every notification the server sends, tapped in every situation: the right page, nothing typed is lost, nobody else's things |
| `taken-down` | The team removes a gig or suspends an account (scripts/moderate) while the app is open, in the background, offline, in the chat or paying |
| `like-the-real-phone` | What the real libraries do and the stand-ins used to leave out: Android pausing the app for each permission request, its location dialog, a refused permission while the signal comes and goes, the link that ends a bank page |
| `like-the-real-phone-2` | The same for notifications that are remembered, the Android keyboard, and a phone with no app to open a link |
| `read-and-found` | What reading the app's code turned up: the 24 hours before a dispute is decided, location or notifications refused, a tap on the "far from this gig" notification, a chargeback for the requester |
| `faraway-phones` | Other languages and number keyboards (Arabic digits, decimal commas), time zones and daylight saving, a clock set back, the equator, 0,0 and the 180° meridian, emoji names |
| `fresh-eyes` | What a first-time requester, an everyday helper and two who disagree can tell from the screen: refunds, deadlines, who decided, what waits for them |
| `costs-of-staying` | What the app costs a phone it is left open on: timers, listeners, requests, connections, redraws, GPS and storage |
| `agent-and-owner` | An AI agent drafts gigs through the API; the owner checks, rewords, pays or cancels in the app, a helper does them, the agent withdraws at the worst moment |
| `open-chat-endings` | A gig cancelled, settled or dropped while someone sits in its chat, also without signal; three gigs both ways ending three ways |
| `every-button-in-a-hurry` | The main buttons tapped twice, followed at once by leaving the app, or by going back before the answer: one effect, both phones true, nothing popping up out of place |
| `overtaken` | What the app was still waiting for when it stopped mattering: the bank's "paid" or GPS after a log out, a reload answered after a newer save or unblock |
| `side-roads` | Ways no other test took: alerts switched on where location is refused, a list with nothing near, a gig cancelled while its payment is on the way, a message given up on after its chat was left, an email verified on another phone meanwhile |
| `out-of-order` | An answer that arrives after a newer one, or after news of a change: chat, map, wallet, stamps and distance alerts keep the newer truth |
| `news-over-questions` | News landing on what is open over a gig's page: the edit sheet, "Accept this gig?" and the other questions, the reasons for a report |
| `codes-and-locks` | Locked out by wrong passwords and back in with a new one, a code that runs out while typed, no more code mails today, a new password set on a second phone while the first waits on the code screen or at "Accept this gig?" |
| `post-to-paid` | From "Post a gig" to paid: ten rounds of closed sheets, late payments, edits and cancels; killed while the card page loads or on the bank's page; a card page so slow that they pay from the gig page first |
| `chat-not-open` | A chat that failed to open: notifications about its messages are still shown, and are quiet again once it opens |
| `chat-both-ends` | A chat left and opened again with messages still to go |
| `words-for-someone` | Chat words that don't get through are kept, once, and only for the helper they were written to |
| `stuck-and-stale` | A phone that never finds itself, a new gig at the pin of the open card, a sign-up code that was not mailed, paying a gig that is paid already, a refund while the Wallet is open |
| `said-and-kept` | Location allowed but no position, location switched off under the Map, a code mail that fails late, words for a helper who has gone, drafts over an expired login |
| `long-days` | The same accounts all day: requester and helper at once with three chats and drafts, a helper swap in an open chat before the first helper takes another gig, and a bad afternoon (code mail, location, swallowed messages, killed while paying) with one payout |
| `large-text-and-by-ear` | One gig from sign-up to report, and failed lists, map and chat: names and states for a screen reader, errors read out, room for large text, targets of 44 points |
| `keyboards` | Every field: which keyboard it brings up, what the phone may fill in, correct or capitalise, and its return key |
| `busy-people` | Much going on at once: a helper with three gigs in different stages, four gigs posted back to back, both roles with one person, two gigs with one title, a notification over a half written gig, payouts Stripe cannot send to, a late "verify your email" |
| `asked-and-answered` | Yes to a question the gig has moved past, a code from an older mail or typed after the app was closed, a chat nobody can write in |
| `release-review` | Remembered too long: a code mail that fails after "Send a new code" was refused, and a lost answer to a password change before a new code was asked for |
| `release-services` | Closed while a chat message was on its way and opened after the login ended: the words are back in the field after logging in again |
| `first-questions` | First start on a phone that has never asked: one question about notifications and one about location, "turned off" only after a no, asked once more at Android's next start, and Settings turned off later |
| `other-pages-waits` | Logged out while a change was still being saved and an ended login noticed afterwards, a gig title with a sum of money in the wallet, a notification tapped while "Log out?" is asked |
| `bank-review` | While the bank reviews a payment: confirming and reporting a problem, a cancel request left over 48 hours, and a refund that fails afterwards |
| `heard-of-it` | The exact position never comes: the rough one still tells the server where they are, so gigs there are news to them |
| `by-ear-all-the-way` | What changes while someone is elsewhere on the page (a chat message, the gig count on the map, the payout state) is announced; names are not cut at large text; notices and history steps are read in one piece |
| `two-phones-one-away` | One account on two phones, one without signal: missed messages read out, unsent words after the gig moved on, old buttons, a lost answer, a changed password |
| `changed-while-waiting` | A gig edit whose answers are slow: saved and left before the page reloaded, then changed on another phone; the form closed while saving |
| `years-behind-them` | Hundreds of payments, gigs and 1,500 messages: only rows near the screen are drawn, the oldest still open, an old gig waiting for an answer says so, sixty gigs at one pin |
| `chat-days` | Seeded random days in one chat on two phones: cut and dead connections, lost answers, closed apps, blocks. Every word written ends up in the chat once, or back in its writer's field |
| `news-days` | Seeded random taps on new and old notifications, with the app open, in a pocket, closed, offline, on a form or in a chat, on a phone that changes hands. Each leads to its own gig as it is now, or says there is nothing to see |
| `post-days` | Seeded random days of writing and posting gigs: the form closed and reopened, no signal, lost answers, refused cards, the app killed mid-way, gigs paid later or cancelled. What was written is in the form or on the server, and never posted twice |
| `place-days` | Seeded random days of looking for gigs: walking, other distances, list and map in turns, slow answers that overtake each other, location taken away and given back. Once quiet, both show what the server has around the phone |
| `walk-days` | Seeded random days of both people of a gig walking about while gigs are taken, dropped and held up: whoever shares their location is told when they leave a gig they were at, and no warning stays once they are back or it is over |
| `watch-days` | Seeded random days of leaving a screen open on two phones while the other person acts, answers come late or fail and the live connection drops. Each ends up saying what it says when opened anew |
| `edit-days` | Seeded random days of one person rewording two gigs on two phones, with lost and late answers and killed apps. Words typed here are never lost, and words not touched here follow the other phone |
| `race-days` | Seeded random days of three people pressing buttons on the same gig at the same moment. One of them gets it, the others are told why not, and the pages and the money agree afterwards |
| `profile-days` | Seeded random days of a name and an alert distance changed on two phones, with lost and late answers. What is being typed stays, and the rest says what the server says |
| `family-days` | Seeded random days of two people with one phone: half-written and just-sent words, logging out at once, logins that end, the app killed. Nobody sees a word of the other, and whose login ended finds theirs again |
| `payout-days` | Seeded random days of a helper setting up payouts: Stripe's page left half way, checks, refusals, closed accounts, lost answers. The Wallet says how it is, and a gig can be accepted exactly when they can be paid |
| `whats-waiting-first` | My gigs starts with what needs an answer and ends with what is over; the payout button shows that it is working |
| `one-answer-lost` | Each page, with each thing that it asks the server for refused once (`TIMES=2`: twice): told of, or there soon after by itself |
| `same-after-restart` | After a gig is accepted, done, cancelled, reworded, …, every page shows what it shows when the app is opened anew (`ALL=1` for all twelve) |
| `just-looking` | Android: every button of every page, then the back button. Nothing is sent, and the page is as it was |
| `refused-once` | Accepting, cancelling, confirming, blocking, saving, deleting the account, … each refused once with a 429, a 500 or no answer at all: told in plain words, as it was before, and done by the same button the next time |
| `slow-phone` | Posting, paying, accepting, saving the profile, … then logging out at once, with one answer of the phone itself (storage, keychain, permissions, Stripe's sheet) still to come: nothing of it reaches the housemate who logs in. `ALL=1` holds back every answer in turn |
| `killed-anywhere` | The phone closes the app half way through posting, paying, accepting, saving, logging in and out, … at an answer of the phone itself. Opened again, the person goes on with what they see: done once, paid once, no words lost, nobody stuck. `ALL=1` closes it at every answer in turn |
| `said-in-full` | The gig page in fifteen states, whole sentences for both people; empty pages, a half-filled password change and a message too long to send |
| `small-things` | Found by planting bugs that no test noticed: an unsent message back in its field, the first position with a slow GPS, a name as it was saved, whose news a refund is, a refusal said again by ear |
| `about-where` | People who have not taken a gig see about where it is; the requester and the helper see the exact place, each from the moment they may |
| `account-days` | Seeded random days of two accounts on three phones: sign up, log in and out, forgotten and changed passwords, new names, deleted accounts, lost answers |
| `against-the-clock` | The 48 and 72 hours running out while questions are open, requests crossing each other, a problem reported in the last minute |
| `alert-days` | Seeded random days of the alert switch, permissions, walking and no signal: afterwards the server knows where they are only while they want alerts |
| `android-alerts` | Android has room for one dialog: questions, news and refused words take turns and none gets lost |
| `brand-new` | The first minutes: a mistyped or taken email, starting again, nothing near yet |
| `codes-by-mail` | A forgotten password and the mailed code with somebody else guessing, a second phone, the app closed to read the mail |
| `distance-alerts` | "You are far from this gig": when it is due, when it is not, and how often |
| `earnings-and-bank-news` | Money over months, and the bank's news while both people are looking |
| `fair-use` | No helper for 30 days, five gigs at a time, three paid gigs cancelled in a day: what each limit says and when it is over |
| `late-taps` | Old notifications tapped after a block, a deleted account, a settled problem, or over an open question |
| `map-and-my-gigs` | Map, list and My gigs over a long stretch show the same gigs |
| `off-the-beaten-path` | Empty and failed lists, empty forms, a gig that no longer exists |
| `out-of-turn` | Answers and failures that arrive late do not bring back an older state |
| `people-moving` | A day's walk, a tunnel, a wandering GPS, the sharing switch, and who is told about a new gig |
| `price-and-card` | A price typed wrong, one unpaid gig on two phones, a card or bank in the way, Stripe answering much later |
| `profile-over-weeks` | A new name in the middle of a gig, settings on two phones, blocking again and again, leaving with gigs open |
| `said-which` | News and failures that arrive over another page say which gig or person they are about |
| `settings-in-real-life` | Typing on during a slow save, a first load that fails, and whether the alert distance decides who hears of a gig |
| `several-chats` | Several conversations at once: messages, drafts and notifications belong to their own chat |
| `switch-in-a-hurry` | "Share my location" tapped while it is still being switched on: off means off |
| `wallet-in-full` | Every line of the Wallet for everything that can happen to a payment; it adds up with the gig page |
| `wallet-order` | The newest entry of the Wallet is on top |

`support/phone.tsx` only does what a person can: tapping something hidden,
disabled or behind a dialog fails. When a step fails, it prints what was on screen.

`phoneFor(name, network, 'android')` gives an Android phone: React Native's real
`Alert` (at most three buttons) and `BackHandler` run, `back()` and dialogs that
can't be dismissed behave as there, a new alert takes the place of the one that
is up, and a modal's `onDismiss` never fires.

## What these can't catch

Stand-ins replace the native parts (`support/device.tsx`): Stripe's sheet, the
map, GPS, push, and iOS's own animations. The rule that a modal gets stuck when
the payment sheet opens too early is copied from a real iPhone, but layout,
touch areas and native crashes still need a look on a device.
