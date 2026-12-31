# Breakday backend

[![CI](https://github.com/UseBreakday/breakday-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/UseBreakday/breakday-backend/actions/workflows/ci.yml)
![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-43853D)
![TypeScript 7](https://img.shields.io/badge/TypeScript-7-3178C6)
![Fastify 5](https://img.shields.io/badge/Fastify-5-202020)
![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-4169A1)
![network Testnet](https://img.shields.io/badge/network-Testnet-007ACC)
[![license MIT](https://img.shields.io/badge/license-MIT-70A500)](LICENSE)

Messages, reminders and history for Breakday vaults.

When someone asks to open their savings early, this service tells the one friend they chose. It also reminds people when a vault is about to open, and keeps a history of each one.

> **Testnet only.** It works with test money, and nobody outside the project has checked its security.

## For judges

**A student can undo a panic withdrawal of tuition money.** This service only sends the messages around it and never controls funds. [Proof for each judging criterion and how Breakday differs](https://github.com/UseBreakday/breakday-deploy#for-judges).

## What it can't do

It can't take, hold or lock anyone's money, and it has no key that controls funds. It reads the [contract](https://github.com/UseBreakday/breakday-contract) and sends one kind of transaction: making an automatic saving that the owner set up, which the auto-save contract only allows from their wallet into their own vault. That needs `AUTO_CONTRACT_ID` and `KEEPER_SECRET` (an account that pays the network fee), and is off without them. If this service is down, people can still save and open their vaults, because the app talks to the contract directly.

## Run it

You need Node.js 22 or newer, and Docker for the database.

```bash
npm ci
cp .env.example .env        # then fill in the empty values, below
docker compose up -d db
npm run dev
```

It sets up the database by itself. Without an email service, it prints emails to the screen.

Make the values `.env` needs:

```bash
openssl rand -base64 32     # EMAIL_ENCRYPTION_KEY
openssl rand -base64 32     # HASH_KEY, a different one
openssl rand -base64 32     # SEP10_SIGNING_SECRET, different again
```

Every setting is explained in [`.env.example`](.env.example). The service checks them all at startup, and lists everything that needs fixing.

### Online

Build the `Dockerfile`, give it a Postgres database and the settings, and set `NODE_ENV=production`. Production needs `https://` addresses and a real email service. `ROLE=all` runs everything in one process. For more traffic, run several with `ROLE=web` and one with `ROLE=worker`.

The app reaches it through its own address, at `/api`, so browsers treat sign-in cookies as the app's own. [breakday-deploy](https://github.com/UseBreakday/breakday-deploy) sets all of this up.

Request limits are counted in each process's memory, so they are looser when you run several.

## API

The running service describes itself at `/openapi.json`. Amounts are text, in USDC's smallest unit (1 USDC is `10000000`). Times are Unix seconds.

| Who | Path | What it does |
|---|---|---|
| Anyone | `GET /v1/auth/challenge?address=` | Starts signing in |
| Anyone | `POST /v1/auth/verify` | Finishes signing in, and sets a cookie |
| Owner | `POST /v1/auth/signout` | Signs out |
| Owner | `GET /v1/me` | Their address and email |
| Owner | `PUT` or `DELETE /v1/me/email` | Sets or removes their email |
| Owner | `GET` or `PUT /v1/me/settings` | Name, currency, reminders and other preferences |
| Owner | `DELETE /v1/me` | Erases everything we hold about them |
| Link | `POST /v1/email/confirm` | Confirms an email |
| Owner | `GET /v1/vaults` | Each vault's friend |
| Owner | `PUT` or `DELETE /v1/vaults/:id/friend` | Invites or removes a friend |
| Owner | `GET /v1/plans`, `PUT` or `DELETE /v1/vaults/:id/plan` | Saving plans, which only remind |
| Owner | `GET` or `POST /v1/skips` | Deposits marked "I didn't spend it" |
| Owner | `GET /v1/activity` | Everything that happened to all their vaults |
| Anyone | `GET /v1/features` | Whether emails are on |
| Anyone | `GET /v1/rates` | Exchange rates, for showing amounts and simulated transfers only |
| Anyone | `GET /v1/founding` | Founding 100 totals, with no names or addresses |
| Owner | `GET` or `POST /v1/me/founding` | Their place in the Founding 100, and joining it |
| Owner | `PUT /v1/me/founding/feedback` | A rating and an optional comment |
| Owner | `GET /v1/vaults/:id/history` | What happened, newest first |
| Owner | `GET /v1/vaults/:id/messages` | What the friend wrote |
| Owner | `POST /v1/vaults/:id/friend/link`, `PUT .../friend/share` | A link to share themselves, and what the friend may see |
| Owner | `/v1/groups` and below | Groups, where everyone keeps their own vault |
| Owner | `/v1/pots`, `/v1/vaults/:id/pot`, `/v1/added` | A link that lets others add to a vault, and what they added |
| Anyone signed in | `/v1/notes`, `/v1/cards` | A name and message with a payment, and the card with a gift |
| Anyone signed in | `PUT /v1/devices`, `POST /v1/devices/forget` | Notifications on or off for one phone or browser |
| Anyone with the link | `/v1/pot/:token`, `/v1/card/:token` | What they see before they add money or accept a gift |
| Friend | `POST /v1/friend/:token/email` | Asks for alerts, which their own inbox must confirm |
| Friend | `GET /v1/friend/:token` | What their page shows |
| Friend | `POST /v1/friend/:token/accept`, `/decline`, `/stop` | Their answer |
| Friend | `POST /v1/friend/:token/messages` | Writes to the owner |
| Host | `GET /healthz`, `GET /readyz` | Whether it's running, and whether it's up to date |

Signing in follows [SEP-10](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0010.md): the wallet signs a transaction that can never be sent. It checks the account's own key, so accounts that need several signers can't sign in yet.

## How messages work

1. The owner invites one friend for a vault. The friend gets **one** email.
2. Nothing more is sent unless the friend says yes. Opening a link never answers for them.
3. From then on, the friend hears when the owner asks to open early, changes their mind, or opens the vault.
4. Every email has a link to stop. Stopping lasts, and the owner can't invite that address to the same vault again.

Each email is saved in the same step as the event that caused it, then checked again just before it's sent. An alert that is no longer true is dropped. If the service crashes at the exact moment of sending, it repeats the same key, which the email provider uses to ignore the copy.

The friend never sees the wallet address, and sees progress or the amount only if the owner turns that on. The vault's name and dates are on the public ledger.

## Receipts and the welcome

- **A receipt for each save** is off until someone turns it on. It goes only after Stellar confirms the deposit, only to a confirmed email, and at most 20 times a day. It gives the exact amount, the opening date and a link to the public record. The amount is never in the subject, because phones show that while they are locked. Money added by someone else has its own notification.
- **One welcome** goes out the first time someone confirms an email. Changing the address later doesn't send another. People who never add an email are never asked for one.

## Groups

A group is a shared goal, and never holds money. Everyone links one of their own vaults, and only they can open it. The total is always shown, and someone's own amount only if they choose. With two people, the total gives both amounts away, so the app says so. The invite link shows the goal, the date and how many people joined, but not who.

## Notifications

People can ask for notifications on a phone or browser: a day before a vault opens, on the day, when a plan is due, when a friend writes, and when someone adds money. They follow the same choices and quiet hours as emails.

- Each one is encrypted for that device. The browser's push service carries it, and can't read it.
- They never show an amount or a friend's words, because a phone shows them while it is locked.
- `PUSH_KEY` is 32 random bytes. Without it, notifications are off. Changing it turns them off for everyone, until they turn them on again.
- Only the push services of real browsers are ever contacted, whatever address someone sends.

## Two contracts

`CONTRACT_ID` is the first contract, and `VAULTS_CONTRACT_ID` the second, which adds other kinds of lock, money from other people, and gifts. Each counts its vaults up from 0, so here a vault in the second one is known by its id plus 1,000,000,000.

A message left with a payment only shows once Stellar confirms that payment, from the wallet that signed in to write it. This service never moves money, so it can't make a contribution or a gift itself.

## What it keeps

| What | How it's kept | For how long |
|---|---|---|
| Addresses for notifications | Encrypted with AES-256-GCM | Until the person turns them off, erases them, or their device says it is gone |
| Emails, first names, messages, preferences and group names | Encrypted with AES-256-GCM | Until the owner erases them. A removed or declined friend is deleted after 30 days |
| Sign-in cookies and friends' links | Only a hash of the cookie. Links are encrypted, because later emails need them | 7 days for cookies |
| Saving plans, and what a deposit was instead of | As they are | Until the owner erases them |
| Vault details and history | A copy of the public ledger | While the service runs |
| Sent email records, without their text | As they are | 30 days, except reminders |

Logs never hold emails, names, messages, cookies or links. Erasing can't touch the blockchain: anything a vault put there stays public.

## If Stellar forgets

Public servers keep events only for a limited time. If this service is off for longer than that, it reads each vault's current state from the contract and carries on. `gapBeforeLedger` in `/readyz` then says where the history may be incomplete. It never makes up what it missed.

Testnet is reset now and then. That needs a new contract and an empty database, and the service says so instead of guessing.

## Exchange rates

They come from [ExchangeRate-API](https://www.exchangerate-api.com)'s open access, which needs no key, changes once a day, and asks for a link wherever they are shown. The service checks twice a day and keeps the last good rates if an update fails. They are never used for payments. The website also uses them for its simulated deposits and withdrawals, where only test USDC moves.

## Tests

They need Postgres, and use a new schema each time:

```bash
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm test
npm run test:live           # reads the real contract on Testnet
```

## The other parts

- [breakday-contract](https://github.com/UseBreakday/breakday-contract): the lock
- [breakday-frontend](https://github.com/UseBreakday/breakday-frontend): the web app
- [breakday-deploy](https://github.com/UseBreakday/breakday-deploy): setup and end-to-end tests

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately, as [SECURITY.md](SECURITY.md) explains.

## Design

Breakday's UI was designed by [DesignByDami](https://github.com/DesignByDami).

## Research and testing

Research and testing by [zbpchocolate-ship-it](https://github.com/zbpchocolate-ship-it).

## Licence

[MIT](LICENSE)

## Founding 100

Deploy this backend before the matching frontend. Startup runs migration 008. Set VAULTS_CONTRACT_ID to the frontend's second Testnet contract, keep the reader running (ROLE=all or a separate worker), and check /readyz and the sync timestamp in GET /v1/founding. Existing history gaps can make activity counts incomplete.

Joining requires a signed wallet session. The first join fixes the referral, if any. A new vault needs both a created event and a positive owner deposit after joining to count. Counts measure distinct enrolled wallets, not unique people. The target of 100 does not block additional participants. The dashboard includes any new funded vault, regardless of duration. Finishing means opening on or after its original date. It does not establish that the vault reached a specific balance. Erasing an account also erases its campaign data and removes referral credit.

Set `FEEDBACK_EMAIL` to get each answer by email, without the wallet address. Only the newest answer goes out, at most three a day from one wallet and 40 a day in all. Erasing an account can't take back an email already sent. Without `FEEDBACK_EMAIL`, answers stay in the database.

One rating and optional encrypted comment per enrolled wallet. Resubmission replaces the prior response. Read feedback only in a private terminal with the running backend environment using `node dist/feedback.js` after building. It emits JSON lines without wallet addresses. Never publish raw feedback or use a comment as a testimonial without separate consent.
