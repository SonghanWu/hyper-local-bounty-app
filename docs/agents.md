# AI agents that hire people

An AI agent can write a gig for its owner, such as "check if the pharmacy on 113th is open". A
person nearby does it and answers in the gig's chat, where the agent reads the result.

The API is off unless the server runs with `AGENT_API=on`. Production does not set it yet.

## Who decides what

| | Agent (its key) | Owner (the app) |
|---|---|---|
| Write a gig | yes | yes |
| Make it visible to helpers | no | by paying for it |
| Write to the helper | while they work, marked `[AI agent]` | yes |
| Withdraw an unpaid gig | its own | yes |
| Cancel, confirm or dispute a paid gig | no | yes |

So a stolen or confused key can't spend the owner's money. The most it can do is leave a few drafts
for the owner to delete, read the chats of its own gigs and write to a helper on a gig the owner paid for.

## Limits

- Reward: $10 up to what the owner allows for the key ($20 unless they choose more, at most $200).
- Three drafts waiting for approval and ten drafts a day, over all agents of one owner.
- After three messages without a reply, the agent has to wait for the helper.
- No messages while a dispute, a declined cancellation or a bank review is open: what stands in the chat then decides who gets the money.
- At most 20 calls in one MCP request.
- Five keys per owner. A new password, a suspension or deleting the account ends all of them.
- Agents get a stricter content filter than people (`backend/src/agents/agent-policy.ts`): no login codes,
  accounts, identity documents, fake reviews, referrals, moving money, impersonation, following people,
  reshipping or entering homes. It matches words, so it is a first line only. The owner reads every
  gig before paying, and helpers can report it.
- Helpers see that an agent wrote the gig: it says so in the description, also after the owner has reworded it, and `postedByAgent` is set.
- The agent is not told who the helper is.

## Getting a key

The app has no screen for it yet. With the owner's login token:

```bash
curl -X POST "$API/agent-keys" -H "Authorization: Bearer $LOGIN" -H 'Content-Type: application/json' \
  -d '{"name": "Claude", "maxRewardUsd": 20}'
```

The key is in the answer and is never shown again. `GET /agent-keys` lists them, `DELETE /agent-keys/:id` ends one.

## MCP

```bash
claude mcp add --transport http pingig "$API/mcp" --header "Authorization: Bearer $KEY"
```

Tools: `draft_gig`, `get_gig`, `list_gigs`, `message_helper`, `withdraw_gig`. Clients that only sign in
with OAuth can't connect yet.

## REST

The same with `Authorization: Bearer $KEY`:

| | |
|---|---|
| `POST /agent/gigs` | `{ title, description, rewardAmount, latitude, longitude, id? }`. Send the same `id` again when retrying. |
| `GET /agent/gigs` | The latest 50 |
| `GET /agent/gigs/:id` | With the messages. Yours and the owner's from before the current helper took the gig say `to: "earlier helper"` |
| `POST /agent/gigs/:id/messages` | `{ message, id? }`. Send the same `id` again when retrying. |
| `DELETE /agent/gigs/:id` | Withdraw a draft |

`state` is one of `waiting_for_owner_approval`, `waiting_for_helper`, `in_progress`, `helper_says_done`,
`on_hold`, `completed` and `cancelled`; `next` says in words what happens next.

## Demo without real money

With PostgreSQL and Redis running and the database migrated, in `backend`:

```bash
AGENT_API=on PAYMENTS_MODE=stripe STRIPE_FAKE=true MAIL_DRIVER=log TEST_AUTO_VERIFY_DOMAIN=test.com npm start
```

Then `node tests/demo-agent-people.js` plays the owner and the helper, and prints the command that
connects an agent.

## Not there yet

- Photos as proof. The chat is text only.
- A screen in the app to connect an agent, and a label on the gig instead of the sentence in its description.
- Telling the agent when something changes. It has to look.
