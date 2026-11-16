# Security at BOLT

BOLT serves teenagers and holds phone numbers, birth dates and payment records. This page says what protects them, against whom, what is still open, and what has to happen before launch.

No system is perfectly secure. The aim is that no single mistake or breach exposes members, and that advertisers never learn anything about an individual.

## What advertisers can see

Only **age group, gender and country**, and only **as totals**.

- Watching a sponsored message adds to a counter per campaign, day, age group, gender and country. No member id goes into those counters, and no per-viewer record keeps those details. The link between a member and the messages they watched exists only to check completions, and is deleted after 90 days.
- Before a sponsor sees a report, every group with fewer than **10** finished views is folded into "other groups", so a small group can't point at one person.
- Each sponsor has their own login and sees only their own campaigns. Someone else's campaign answers exactly like one that doesn't exist.
- A test checks every field any sponsor response can contain against a fixed list, and checks that no member id, phone number, SIM id or activation code ever appears in what a sponsor can fetch.
- **Poll answers** are never stored with a member: only totals per poll, question, choice, age group, gender and country, with no time and no link between one person's answers. Sponsors see them only after the poll closes, only with at least 10 answers, and with small groups folded so that the fold is never under 10 either. Polls have choices only, no free text, and staff must not ask about health, religion, politics, sexuality or ethnicity (GDPR special categories), or anything that identifies someone. The check question BOLT adds to every poll is marked right or wrong while the answers come in; only the number of wrong checks is kept with the member, never the answers themselves.
- Sponsored weeks work the same way: the sponsor sees how many members joined, per age group, gender and country, with groups under 10 folded. Which member a brand sponsored is kept only to run the week, and deleted 90 days after it ends.
- **AdMob (Google)** gets no member id, number or birth date. Before each ad the app asks BOLT for a one-time ticket and gives Google that as the reward's user id; Google sends it back when the ad is watched. A ticket credits one ad and stops working after an hour, so Google never holds a BOLT value that's the same from one ad to the next. What Google's own SDK collects is under Known limits.
- **Parents of members under 16** see only their child's age, whether they agreed, and BOLT's prices on the parent page: nothing that identifies the child. The link's token is in the URL fragment, never sent to the server or logged, stored hashed, and valid 14 days (then until the child turns 16, for withdrawing consent). BOLT keeps no parent details; the consent record is the eSIM order the parent paid.
- **Surveys** are opt-in, from 16, and come from survey companies (BitLabs, TapResearch, ayeT-Studios, TheoremReach, inBrain, Prime Surveys). A member only sees the companies whose own age rule they meet (TheoremReach, inBrain and Prime Surveys: from 18), and the server enforces that, not only the app. BOLT gives a company one random id for a member, made when the member first opens that company's surveys, different for every company so they can't link the member between them, and replaced when surveys are turned on again: never the member id, number, birth date, gender or advertising id. An id only works at the company it was given to. Every callback is checked against the company's signature. When a member turns surveys off or deletes their account, BOLT asks BitLabs to delete its profile through its API, and retries until it has; the other five have no API for that, so the staff console lists each random id to send them and staff mark it as sent. What the companies see on their own is under Known limits.
- Targeting can only use age range, country and gender. Choosing ads by gender is profiling, so gender targeting never reaches under-18s, and members who keep their gender to themselves are never matched by it.

## Threats and protections

| Threat | Protection | Where |
| --- | --- | --- |
| A copy of the database leaks (stolen backup, misconfigured disk) | Birth dates, phone numbers, push tokens, eSIM activation codes, gender and country are encrypted per field with AES-256-GCM. Each value is bound to its column, so ciphertexts can't be swapped around. Phone numbers are looked up through keyed blind indexes (HMAC-SHA256), so the database never holds them readable. Session tokens, recovery codes and ad tickets are stored only as hashes; passkeys only as public keys. A test fills every table through real use and checks that none of these values appears readable anywhere. | `src/vault.ts` |
| An advertiser tries to learn about individuals | Totals only, small groups folded, own campaigns only, fixed list of fields. Poll answers only after the poll closes, never linked to a member or to each other. | `src/campaigns.ts` |
| Someone guesses or steals a member's login | No texted codes to intercept or SIM-swap. Passkeys can't be phished: the phone signs only for BOLT's own domain or app, after Face ID, fingerprint or PIN, and each challenge works once for five minutes. Recovery codes have 100 random bits, are used up on use, and are rate-limited per sender. Session tokens are 256-bit, stored hashed. A new login logs out the old phone and tells it. A passkey's user handle is random, so Apple's or Google's passkey store never holds the member id. | `src/access.ts`, `src/rate-limit.ts` |
| Account takeover to move the line to a new eSIM | A new eSIM waits 24 hours. The real owner's phone was told the moment someone logged in elsewhere; logging back in with their passkey or recovery code logs the other phone out, and they can stop the new eSIM. | `Bolt.requestReplacement`, `Bolt.startSession` |
| Someone finds out who is a BOLT member | Logging in takes no phone number or email, so there's nothing to probe. Sponsors' campaigns answer like missing ones. | `src/access.ts` |
| A staff member misuses access, or a staff token is stolen | One login per person, made only on the server. Every search, member view, refund and campaign change is logged with who did it. Searched numbers are not logged; the members found are. Disabling a login takes effect at once. | `src/staff.ts` |
| Forged payment, ad-network or survey messages | Mollie webhooks are read back from Mollie's API with BOLT's key. AdMob callbacks are checked against Google's signature and BOLT's own ad units. Survey callbacks are checked against each company's signature, compared in constant time: BitLabs and TheoremReach an HMAC-SHA1 over the whole URL, TapResearch an HMAC-MD5 over the query string, ayeT-Studios an HMAC-SHA256 over all parameters (in a header), Prime Surveys a SHA-1 of the whole URL with a secret salt after it, inBrain an MD5 of the member's id, the reward id and a shared secret. Each check is tested against the company's own worked example where it publishes one. Each survey payment counts once, a take-back that arrives before its payment stops that payment from being credited, and no callback can pay more than $20 for one survey. Internal adapter calls need their own token. | `src/gateways/mollie.ts`, `src/verify/admob.ts`, `src/verify/bitlabs.ts`, `src/verify/surveys.ts` |
| Browser attacks on the consoles | Strict Content Security Policy: only each page's own script, identified by hash. No framing, no third-party requests, and nothing personal cached. | `src/security-headers.ts` |
| A lost or stolen phone | The token sits in the phone's secure keychain or keystore, this device only and readable only while unlocked. It is never in iCloud Keychain or Android backups. | `app/src/lib/storage.ts` |
| Eavesdropping | Release builds of the app on phones refuse plain HTTP. HSTS on every response. TLS itself is set up at the load balancer. | `app/src/lib/session.tsx` |
| Personal data in server logs | Request logs keep the method, path and sender, never the query string (a staff search can be a phone number; callbacks carry tickets and signatures). Tokens travel in headers, which aren't logged. A test checks the log for numbers, tokens, tickets and member ids. | `src/http.ts` |
| Keeping data longer than needed | Codes and unpaid sign-ups: 30 days. Who watched what: 90 days. Support history: 400 days. Staff audit: 2 years. Payment records: 7 years, as Dutch tax rules require, under an anonymous id once an account is deleted. | `src/privacy.ts` |
| Vulnerable dependencies | CI fails on known vulnerabilities: moderate or worse for the server, high or worse for the app. | `.github/workflows/ci.yml` |

## Where zero-knowledge proofs fit

**Proving age without sharing a birth date.** This is the one place they would add real protection. Today members type their birth date, which BOLT encrypts and uses only to work out age group and the under-16 and under-18 rules. The EU age-verification app and the EU Digital Identity Wallet are meant to let someone prove "over 16" or "over 18" with selective disclosure or zero-knowledge proofs, without revealing who they are or when they were born. Both are still being rolled out across EU countries. When one is available in the Netherlands, BOLT should:

- accept that proof at sign-up;
- store only the facts proven (for example "over 16", "over 18" and an age group);
- stop collecting birth dates.

That also makes the age check real; today it relies on the member's own answer.

**Advertisers.** Proofs aren't needed here. Advertisers never receive anything about an individual, only totals, so there's nothing to prove or hide.

**Running the service.** Proofs can't help here. The network operator has to know which SIM uses which number, and payments need a payer. Those parties are bound by contracts (data processing agreements) instead.

## Known limits

- **A running server can read the data it works with.** Encryption protects data at rest: a stolen disk or backup. Someone who fully controls the running server and its keys can read what it reads. This is why keys belong in a secrets manager, access to production must be narrow, and the audit log exists.
- **Phone numbers have few possible values.** If the index key leaked along with the database, phone numbers could be found by trying them all. Keep the two keys apart from the database and from each other.
- **A recovery code is only as safe as where it's kept.** Anyone with it can log in. It's shown once, used up on use, and the owner's phone is told about any new login. Members with a passkey can ignore it.
- **Passkeys follow the member's Apple or Google account.** Whoever controls that account can use the passkey. That's the protection Apple and Google give (with their own two-factor), not BOLT's.
- **Age is self-declared** until an age proof can be accepted (see above).
- **Rate limits live in one server's memory.** With several instances, move them to a shared store or the load balancer.
- **Sponsors can compare reports over overlapping date ranges** and work out what kind of viewer watched on a given day. They still never learn who.
- **Google's AdMob SDK sees the phone itself**: its IP address, model and system version. That's how ad SDKs work; BOLT can't stop it while it uses AdMob. On iPhone it gets no advertising ID, because the app never asks to track. On Android it can read the phone's advertising ID, which Google uses with non-personalised ads to count ads, limit how often one is shown and stop fraud. The app tells Android members this next to the ad button, with a link to the setting that deletes the ID. BOLT asks only for non-personalised ads, uses Google's teen treatment for 16 and 17 (child treatment under 16, the Dutch age of consent) and limits ads to rating T, and gives Google nothing of its own about the member: no member id, number, birth date or gender. Ads served by BOLT itself (messages, polls, sponsored weeks) don't involve Google at all.
- **Survey companies see more than advertisers do.** Surveys run on the company's own site: it sees the phone's IP address and browser, and the member answers the company's own profile questions (age, postcode, and what each survey asks) directly. BOLT can't limit that; the app names the companies and says so before a member opens one, and surveys are off unless the member turns them on.
- **Five survey companies can't be asked to delete automatically.** TapResearch, ayeT-Studios, TheoremReach, inBrain and Prime Surveys have no API for deleting a member's profile, so that depends on staff forwarding the request from the console, and on the company acting on it. Until staff mark a request as sent it stays on the list.
- **Three survey companies sign with weak or partial signatures.** TapResearch's signature is an HMAC-MD5, Prime Surveys' a plain SHA-1 (salt last, so it can't be extended to a changed URL; its docs call SHA-1 legacy and offer stronger options through the account manager), and inBrain's a plain MD5 that doesn't cover the amount paid. None can be changed by BOLT. Someone who could alter an inBrain callback on its way could raise the amount, but only up to the $20 cap for one survey, once per reward id, and only over a connection they had already broken into (callbacks arrive over HTTPS). TapResearch's postback also carries the member's IP address; BOLT doesn't store or log it. ayeT-Studios and Prime Surveys publish the IP addresses their callbacks come from; the server's firewall can be limited to them as an extra layer.
- **Two survey companies are in the United States without the EU-US Data Privacy Framework.** TheoremReach and inBrain weren't on the official list on 16 November 2026, so they need the EU standard contractual clauses before they're switched on (README, "Data leaving the EU").
- **No device attestation yet.** Play Integrity and App Attest need native app code and Google and Apple accounts.

## Before launch

1. **External penetration test** of the backend, the app and the consoles, by a firm that tests telecom or fintech.
2. **Secrets manager** for `DATA_ENCRYPTION_KEY`, `DATA_INDEX_KEY`, `INTERNAL_TOKEN`, the Mollie key and every survey company's keys, with a written key-rotation procedure. Losing the data keys makes personal data unreadable, so back them up separately from the database.
3. **Encrypted disks and encrypted backups**, with backups stored apart from the keys.
4. **TLS** at the load balancer with a modern configuration, and `TRUST_PROXY` set to match it.
5. **Single sign-on with two-factor** in front of `/admin` (for example at the proxy), on top of the personal staff tokens.
6. **Data protection impact assessment** (DPIA) with a privacy lawyer. The members are minors, so it is very likely required.
7. **Data processing agreements** with the MVNE, Mollie, the push service (Expo, Apple, Google), each survey company that is switched on and the hosting provider.
8. **Incident plan**: who does what, and how to notify the Dutch data protection authority (Autoriteit Persoonsgegevens) within 72 hours of a breach (GDPR art. 33).
9. **Security contact**: a monitored address, published in `/.well-known/security.txt`.
10. **Monitoring and alerts** for failed logins, rate-limit hits, refund volumes and staff activity outside working hours.
