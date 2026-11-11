# BOLT mobile backend

Backend for the BOLT mobile pilot in the Netherlands: free mobile data funded by sponsored messages, a €20 premium plan, and a promise that nobody gets cut off.

This first version covers the two parts that make BOLT different:

1. **The never-cut-off rule.** A SIM is always on one of three speed profiles. Running out of data or missing a payment changes the speed, never the connection.
2. **Proof that a sponsored message was watched** before any data is credited, for both direct-sold sponsors and AdMob rewarded ads.

The network (MVNE) and payment provider are behind interfaces with in-memory fakes, so the whole flow runs and is tested locally. Real adapters come next (see [What's next](#whats-next)).

## Speed profiles

| Profile | Speed | When |
| --- | --- | --- |
| `PREMIUM_MAX` | Full 5G | A paid premium period is running |
| `FREE_1M` | 1 Mbit/s | Free member with sponsored data left |
| `LIFELINE_128K` | 128 kbit/s | Free member with an empty bucket. Always on, no ads |

There is no "barred" profile in the code. `decideProfile` in `src/core/policy.ts` is the single place that picks a profile, and it can only return these three.

## Rules the code enforces

**Payments** (`src/core/subscription.ts`, `Bolt.applyPaymentEvent`)
- Premium speed depends only on `paidThrough`. A missed webhook or a failed payment can only fall back to free.
- A failed payment moves the subscription to `past_due`, sends one service text, and gives a one-off courtesy bucket if the member's bucket is empty.
- Retries run after 24, 72 and 168 hours by default. After the last one the subscription lapses to free. No fees at any point.
- Paying later brings premium straight back.
- Payment webhooks are deduplicated by event id.

**Sponsored messages** (`Bolt.startView`, `Bolt.completeView`, `src/verify/admob.ts`)
- Direct-sold: the server issues the view and a one-time token. Data is credited only if the token matches, the full duration has passed, the view hasn't been used, and it hasn't expired.
- AdMob: the server-side verification callback is checked against Google's ECDSA keys. The `ad_unit` must be one of BOLT's own: Google signs every publisher's callbacks with the same keys, so a valid signature alone isn't enough.
- Every credit is idempotent by transaction id, so replays credit nothing.
- A daily cap per member, counted in Amsterdam days.
- Premium members get no messages and earn no ad data.

**Under-18s** (`src/core/age.ts`, `src/core/campaigns.ts`)
- Minimum age is 16 by default (`MIN_AGE`). If lowered (never below 13), under-16s need a parental-consent reference (GDPR art. 8, UAVG art. 5).
- Targeting is by age only. No browsing, location or network data is used.
- Alcohol, gambling, tobacco and vaping campaigns never reach under-18s, even if a campaign is missing its age limit.
- Premium checkout for under-18s is addressed to a parent.

**Network sync** (`Bolt.reconcile`)
- BOLT's database is the record. `reconcile` pushes data credits (idempotent by key), then the speed profile.
- If the MVNE is down, state is kept and the next tick (every 30 s) catches up.
- Balance reports older than BOLT's last bucket change are ignored, and credits not yet pushed are kept.

**Service texts** (`src/core/messages.ts`) never contain sponsor content. Marketing by SMS needs prior opt-in (Telecommunicatiewet art. 11.7), so sponsored messages stay in the app.

## API

Member app (header `Authorization: Bearer <token from signup>`):

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/v1/members` | Sign up with `{ birthDate, parentalConsentRef? }`. Returns the member token, eSIM activation code and status |
| `GET` | `/v1/me` | Plan, speed profile, data left, messages left today |
| `POST` | `/v1/me/views` | Start a sponsored message. Returns the campaign and a view token |
| `POST` | `/v1/me/views/:viewId/complete` | `{ viewToken }` after the message has played. Credits data |
| `POST` | `/v1/me/premium` | Start premium. Returns a checkout URL and who pays |

Ad network:

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/v1/rewards/admob` | AdMob server-side verification callback |

Internal (header `Authorization: Bearer $INTERNAL_TOKEN`), for adapters and admin:

| Method | Path | Body |
| --- | --- | --- |
| `POST` | `/internal/payment-events` | `{ eventId, memberId, type: payment.succeeded \| payment.failed \| subscription.cancelled, paidThrough? }` |
| `POST` | `/internal/network-events` | `{ simId, remainingMb, observedAt }` |
| `POST` | `/internal/campaigns` | `{ sponsor, creativeUrl, durationSec, category, minAge? }` |

## Run it

Requires Node 22.13 or later (uses the built-in `node:sqlite`).

```sh
npm install
cp .env.example .env   # then set INTERNAL_TOKEN
npm run seed           # three example campaigns
npm run dev            # http://127.0.0.1:3000
npm test
```

The server refuses to start with `NODE_ENV=production` until real network and payment adapters replace the fakes.

## Layout

```
src/
  core/        pure rules: policy, subscription, age, campaigns, texts
  verify/      AdMob signature verification
  gateways/    MVNE and payment interfaces, with fakes
  bolt.ts      the service: members, views, rewards, payments, network sync
  http.ts      Fastify routes
  db.ts        SQLite schema
  server.ts    entry point and 30-second tick
test/          unit and end-to-end tests
```

## What's next

- **MVNE adapter.** Implement `NetworkGateway` for the chosen MVNE: eSIM ordering, profile switching, bucket credits and service SMS. Translate its usage notifications into `/internal/network-events`.
- **Payment adapter.** Implement `PaymentProvider` with iDEAL for the first payment plus a SEPA direct-debit mandate. Translate the provider's webhooks into `/internal/payment-events`.
- **Device attestation** (Play Integrity, App Attest) on view completion, and one free SIM per verified person.
- **The member app**: sign-up and consent, eSIM install, data meter, sponsored messages, upgrade.
- **Campaign manager** for sponsors, with reporting on finished views.
- **Postgres** once the pilot outgrows a single SQLite file.
