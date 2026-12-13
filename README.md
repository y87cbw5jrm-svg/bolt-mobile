# BOLT mobile backend

**Web app (test version):** https://bolt-mobile-test.expo.app

Backend for the BOLT mobile pilot in the Netherlands: free mobile data funded by sponsored messages, a €20 premium plan, and a promise that nobody gets cut off. BOLT is for everyone from 13 (`MIN_AGE`), teens and adults alike, with no upper age; under 16 a parent agrees first, and every ad, poll and survey a member sees fits their age.

The member app (iPhone and Android) lives in [`app/`](app/README.md). How member data is protected, and what advertisers can see, is in [SECURITY.md](SECURITY.md).

This first version covers the two parts that make BOLT different:

1. **The never-cut-off rule.** A SIM is always on one of four speed profiles. Running out of data or missing a payment changes the speed, never the connection.
2. **Proof that a sponsored message was watched** before any data is credited, for both direct-sold sponsors and AdMob rewarded ads.

Payments run through **Mollie** (iDEAL first payment, then a monthly SEPA direct debit) when `MOLLIE_API_KEY` is set, and through an in-memory fake otherwise. Ages are checked with the member's or parent's **bank** (iDIN, which itsme is taking over) through Signicat when `SIGNICAT_*` is set, and with a test form otherwise. The network (MVNE) is still a fake behind an interface, so the whole flow runs and is tested locally (see [What's next](#whats-next)).

## Speed profiles

| Profile | Speed | When |
| --- | --- | --- |
| `PREMIUM_MAX` | Full 5G | A paid premium period is running and this month's premium data (`PREMIUM_DATA_MB`, 10 GB) isn't used up |
| `FREE_1M` | 1 Mbit/s | Free member with sponsored data left, also during a brand's sponsored week |
| `FLOOR_32K` | 32 kbit/s | Free member whose data is used up (the app shows 0 MB). Still connected: messages, notifications and polls get through. Uses the hidden reserve (below), which is already paid for |

There is no "barred" profile in the code. `decideProfile` in `src/core/policy.ts` is the single place that picks a profile, and it can only return these three.

## Rules the code enforces

**The free plan pays for itself** (`src/free-plan.ts`, `src/core/economics.ts`)
- Sponsors and eSIM fees have to cover everything the free plan costs, without counting premium.
- **Every MB is paid for when it's given.** Of every sponsor payment, `FREE_MARGIN_PERCENT` (30%) is BOLT's margin and the rest buys the member's data, never more than `MB_PER_MESSAGE`. At €1.50 per GB, €5 per 1,000 views (about what ad networks pay for rewarded video in Western Europe) pays for 2 MB, €15 for 7 MB and €30 for 14 MB. A campaign whose price can't pay for `MIN_MB_PER_MESSAGE` (2 MB: €4.29 per 1,000 at those costs) can't be added. AdMob rewards are sized the same way from `ADMOB_FLOOR_ECPM_CENTS` (€5 by default), the floor set on the ad units in AdMob.
- **Age changes only what a law or binding rule requires** (`src/core/age.ts`, `src/core/campaigns.ts`). Everyone gets the same data, the same daily messages and polls, and sponsored weeks; these are the only differences:

  | Difference | Who | Why |
  | --- | --- | --- |
  | A parent agrees, pays the eSIM and proves with their bank that they're old enough to agree for a child, before BOLT starts | under 16 | GDPR art. 8, UAVG art. 5 (age of digital consent); art. 8(2) asks for reasonable efforts to check the consent |
  | Premium is paid by a parent | under 18 | Burgerlijk Wetboek art. 1:234 (a minor's contracts need a parent's consent) |
  | No alcohol ads | under 18 | Reclamecode voor Alcoholhoudende Dranken |
  | No gambling or lottery ads | under 24 | Wet op de kansspelen art. 4a; Besluit werving, reclame en verslavingspreventie kansspelen |
  | No credit ads | under 18 | Buy now, pay later is banned for under-18s from 2026; other consumer credit needs a parent's consent |
  | No ads chosen by gender | under 18 | GDPR recitals 38 and 71 (children's data in marketing and profiling); DSA art. 28(2) |
  | No surveys | under 16 | The age of digital consent, and each survey company's own minimum age (see "Survey companies": some start at 18) |
  | Google's child (under 16) or teen (16, 17) treatment | under 18 | Under the age of consent Google may not ask for consent; the treatment also keeps Google's alcohol and gambling ads from minors |

  Tobacco and e-cigarettes can't be advertised to anyone (Tabaks- en rookwarenwet). Each campaign has a category from a fixed list (`CATEGORY_MIN_AGE`); only those above carry an age, a campaign can raise its own minimum age but never go below its category's, and any other category is refused by the console and never shown. The same rules cover messages, polls and sponsored weeks. The Dutch food advertising code only restricts ads aimed at children of 12 and under, younger than BOLT's members.
- **Surveys pay for their own data, and a rejected one is paid back.** Opt-in rewarded surveys come from survey companies (BitLabs, TapResearch, ayeT-Studios, TheoremReach, inBrain, Prime Surveys; see "Survey companies" below). A member sees a company only when BOLT has its keys and the member is old enough for it: never under 16 (`SURVEY_MIN_AGE`, never lower), and from 18 where the company's own rule asks more. The app says who runs the surveys and what they see before the member opens one; a company gets a random id for the member only when the member opens that company. Each company pays BOLT per finished survey through a signed callback carrying the dollar amount; BOLT counts each dollar as `SURVEY_EUR_CENTS_PER_USD` (80) euro cents, deliberately below the real rate because the companies pay one to three months later, and the data is what that pays for after the margin ($1.00 → 373 MB at the default costs). No callback can pay more than $20 for one survey, and no member is credited more than `SURVEY_DAILY_CAP_USD` ($30) of surveys in any 24 hours, over all companies: more than a person can earn, so it only bites if a company's key is stolen. A callback past that is refused and not recorded; companies that retry later get it credited then. A company can take a payment back (BitLabs at any time, 95% within 30 days, its docs say; TapResearch within 90 days). A take-back of a payment BOLT never credited costs the member no data. Data already on the line can't be taken off it, so the member owes it and their next data pays it back first, like data used past the 32 kbit/s reserve; until then it's a shared cost the margin covers. After `SURVEY_REVERSAL_LIMIT` (3) take-backs, counted over all companies together, surveys stop for that member for good, and they also stop while BitLabs bans or reviews the member.
- **Ad and survey networks pay later, without a guarantee.** AdMob pays around the 21st of the next month, BitLabs and ayeT-Studios 30 days after the month ends (from $100), TheoremReach 60 days after (from $50) and TapResearch about 90 days after; all can deduct invalid traffic afterwards. BOLT gives the data straight away and doesn't limit what they owe: their terms can't be negotiated, Google rarely fails to pay, and the realistic loss (deductions for fraud) is kept small by the one-time ad tickets, the daily caps and the poll checks. The margin covers what is deducted.
- **A fee for getting money early is a cost of that money, not of BOLT.** If BOLT has sponsor invoices paid now by a factoring company, AdMob earnings advanced by a lender, or a survey network's faster payout, set its fee (`SPONSOR_ADVANCE_FEE_PERCENT`, `ADMOB_ADVANCE_FEE_PERCENT`, `SURVEY_ADVANCE_FEE_PERCENT`, e.g. `1.55`). It comes off before the margin: data is sized from what BOLT actually receives, the ledger counts that, and the lowest campaign prices go up to match, so BOLT's margin stays whole. With a 5% survey fee a $1.00 survey gives 354 MB instead of 373. What sponsors owe is still counted in full, since they owe the full amount (to BOLT, or to whoever paid early). The sponsor limit below stays: lift it only for invoices sold without recourse, where the factoring company carries the risk of non-payment.
- **A sponsor can owe at most `UNPAID_CAMPAIGN_LIMIT_CENTS` (€500) per campaign.** Sponsors are invoiced after their campaign runs (the report's CSV is the invoice basis). What a campaign earned less what staff recorded as paid is what its sponsor owes; at the limit the campaign waits ("awaiting payment", also in the sponsor portal) until staff record a payment in the console, then it runs again by itself. So the most BOLT can lose on a campaign whose sponsor never pays is the limit. Asking for payment up front is still the safest.
- **Sponsored weeks** must be priced to pay for their data after the margin: at least €2.15 per GB per member at those costs. 1 GB for €2.50 works; 5 GB for €3 doesn't.
- **The eSIM fee pays for the eSIM, its welcome data and the 32 kbit/s reserve**, and for the first month of a line fee if the network charges one. The server won't start in production with an eSIM or replacement price that can't, or an AdMob floor below the minimum.
- **Every line pays for itself, so BOLT is never left paying for a member who stopped using it.** Best is an MVNE that charges per eSIM once and per GB, with no monthly fee per line: then a line nobody uses costs nothing. If it does charge one (`LINE_COST_CENTS_PER_MONTH`; Telnyx, for example, publishes $2 per active SIM per month), every free line has its own fund (`Bolt.chargeLineFunds`): what the eSIM fee leaves after the eSIM and its data (€3.05 of a €5 fee: 49 days of a €1.85 fee), then BOLT's share of what that member's own messages, polls and sponsored weeks bring in after their data. The fee is taken from it daily. With `LINE_WARN_DAYS` (14) left the member gets a notification and a notice in the app; when it can't pay for the next day the line is closed at the network, so the fee stops. The account stays: a new eSIM order brings them back with a new line. Premium lines aren't charged from a fund: the premium price has to pay for the line fee as well as its data, or the server won't start in production.
- **A physical SIM costs the eSIM price plus delivery** (`PHYSICAL_SIM_PRICE_CENTS`, by default `ESIM_PRICE_CENTS` + `SIM_DELIVERY_COST_CENTS`: €7.50). Without VAT it has to pay for the card (`SIM_CARD_COST_CENTS`), the delivery, the welcome data and reserve, and the first month of a line fee; the server won't start in production if it doesn't. Ordering physical SIMs in the app isn't built yet: it waits for an MVNE that offers them.
- **The 32 kbit/s floor is paid for before it's used.** The last `FLOOR_RESERVE_MB` (5 MB) on every line is a hidden reserve: the member never sees it, and when the data they see is used up (0 MB) the line drops to 32 kbit/s and runs on the reserve, still connected. A new eSIM starts with the welcome data plus the reserve, paid by the eSIM fee. After that, data the member earns refills the reserve first and they see the rest: a 233 MB poll after 3 MB used at 32 kbit/s shows "+230 MB" (the app says where the 3 went), and the line holds all 233. A quick poll is the way back up: it works at 32 kbit/s and a whole poll takes under 2 kB from the server (a test holds it to that).
- **Videos only on Wi-Fi.** A video ad can take more data to watch than it earns, so the app plays sponsored videos (ad-network ads, BOLT's own messages, sponsored-week starts) only on Wi-Fi. On mobile data it offers polls.
- **Backstop: past the whole reserve.** A poll needs only a few kB; the reserve is there for what else the phone does at 32 kbit/s (chats, notifications, background updates) and for what's used in the moment before the network applies the slower speed. 5 MB is about 20 minutes of nonstop transfer at 32 kbit/s, or roughly a day of a phone idling with notifications on, for under 1 cent per line. If a line still uses it all, the network reports what it uses after that (`floorKb`); it's owed, and the next data the member earns pays it back first, before the reserve.
- **The margin pays for what no single action does**: line fees in total, eSIMs beyond what their fee paid, and data used past the reserve that's not paid back yet (a member who never earns again). Every sponsor payment and every cost goes into a ledger of daily totals (no member ids). When those shared costs over the last 30 days need more than the configured margin, the margin goes up by itself, up to 90%, and each message gives less data until the plan is covered again. Campaigns whose price pays for no data at the margin in force aren't shown.
- The staff console shows, for the last 30 days, what the free plan brought in and cost, the margin in force, and the lowest prices campaigns can have.
- Costs are settings (`DATA_COST_CENTS_PER_GB`, `ESIM_COST_CENTS`, `LINE_COST_CENTS_PER_MONTH`, `SIM_CARD_COST_CENTS`, `SIM_DELIVERY_COST_CENTS`, `VAT_PERCENT`, `FREE_MARGIN_PERCENT`). The defaults are placeholders: set the real numbers from the MVNE contract.
- **Limit:** only data used past the whole reserve is paid back later, and a member who never comes back never pays it back. At 32 kbit/s, after the reserve, it's small; the margin covers it and goes up if it doesn't.

**The eSIM costs a one-time fee** (`Bolt.orderEsim`, `Bolt.applyOrderEvent`)
- A new member pays `ESIM_PRICE_CENTS` once (€5.00 by default, including VAT) before their eSIM is created. Without VAT it has to cover the eSIM, its welcome data and the reserve (see above); 0 gives the eSIM away at sign-up, which is only allowed outside production.
- Until it's paid there is no eSIM, no data and nothing on the network: sponsored messages, ads and premium all answer `no_esim`.
- A paid order creates the eSIM and gives the welcome data. If the network is down at that moment, the next tick creates it.
- A second payment for the same member never creates a second eSIM. The extra order is marked `refund_due` for a manual refund.
- Through Mollie it is a normal one-off payment, so no direct-debit mandate is set up. Teens can pay with their own iDEAL, or the app shares the payment link with a parent.

**Payments** (`src/core/subscription.ts`, `Bolt.applyPaymentEvent`)
- Premium speed depends only on when the paid period ends (`premiumEndsAt`) and on the month's premium data. A missed webhook or a failed payment can only fall back to free.
- **Premium data.** Each successful premium payment gives `PREMIUM_DATA_MB` (10 GB) at full speed. Use counts against it first. Once it's used, the member stays premium but the free rules apply until the next payment: 1 Mbit/s on any free data, then 32 kbit/s, and messages and polls are open to them again; they get a notification. Premium data left at the next payment stays on the line as ordinary data. At €1.50/GB, 10 GB costs €15 of the €16.53 premium brings in without VAT; the server won't start in production if `PREMIUM_DATA_MB` costs more than that. Raise it when data gets cheaper.
- A SEPA debit takes several business days to settle, so a subscription in good standing keeps premium for a grace period (10 days by default) past its paid month. A failed payment or a cancellation ends the grace at once.
- A failed payment moves the subscription to `past_due`, sends one service text, and gives a one-off courtesy bucket if the member's bucket is empty.
- Retries run after 24, 72 and 168 hours by default. After the last one the subscription lapses to free. No fees at any point.
- When retries run out, BOLT also stops the monthly charge at the provider, so nobody is billed by surprise later.
- Paying later brings premium straight back.
- Cancelling keeps premium to the end of the paid month, without grace, then free.
- Payment webhooks are deduplicated by event id.

**Mollie** (`src/gateways/mollie.ts`)
- Premium starts with a Mollie "first" payment, which also sets up a SEPA direct-debit mandate. Once it's paid, a monthly Mollie subscription starts from the next month.
- Mollie's webhook posts only a payment id. BOLT reads the status back from Mollie's API with its own key, so a forged webhook can't fake a payment. Unknown ids get a plain 200.
- BOLT's retries are one-off recurring payments on the mandate, sent with an idempotency key.
- An abandoned checkout is ignored; only failed charges on the mandate count as failed payments.

**Logging back in, without texts** (`src/access.ts`)
- BOLT sends no texts, and needs no phone number or email address to log a member in. That also works with a data-only eSIM.
- **Passkeys**: a member adds one in the app, and logs in on a new phone with Face ID, their fingerprint or PIN. The passkey is kept by Apple or Google and synced to a new phone on the same account; BOLT keeps only its public key and a signature counter. Logging in needs no username (the phone finds the passkey itself). Checked with `@simplewebauthn/server`: the challenge works once for five minutes, the answer must come from BOLT's domain or app, and the user must be verified.
- **Recovery code**: shown once at sign-up (20 characters, 100 random bits), stored only as a hash. It logs in on a new phone without a passkey, is then used up, and the member gets a new one to keep. A member can ask for a new one at any time; the old one stops working. Typing is forgiving: any case, spaces or dashes, O for 0, I or L for 1.
- A new login replaces the old one: the old phone is logged out, gets a "BOLT was opened on another phone" notification, and stops getting notifications.
- For the phone apps, passkeys need the app's associated domain. Set `PASSKEY_RP_ID` to that domain and `IOS_APP_IDS`, `ANDROID_PACKAGE` and `ANDROID_CERT_SHA256`; the server then serves `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json`, and accepts answers from the Android app by its certificate.

**Notifications instead of texts** (`src/gateways/push.ts`, `src/core/messages.ts`)
- Data used up, a payment failed or came through, a new eSIM requested, and the account opened on another phone: sent as app notifications (free) in the member's language, to the phone that's logged in, if it allowed them. The app also shows each of these on its home screen.
- The app registers its Expo push token with `PUT /v1/me/push-token`. The token is sealed like other personal data. Set `PUSH=expo` to send through Expo's push service (and `EXPO_ACCESS_TOKEN` if push security is on); otherwise they're logged.

**New eSIM after a lost phone** (`Bolt.requestReplacement`, `Bolt.processReplacements`)
- A member who lost their phone logs in on a new one (passkey or recovery code) and asks for a new eSIM for the same line. It costs `ESIM_REPLACEMENT_PRICE_CENTS` (€5 by default; 0 makes it free).
- It could be someone else, so it waits `ESIM_REPLACEMENT_DELAY_HOURS` (24 by default). Logging in on the new phone already told the old phone ("opened on another phone"). If the real owner still has it, they log in again with their passkey or recovery code, which logs the other phone out, and stop the new eSIM; the payment is then marked for a refund.
- When the time is up, the network issues a new profile with the same number and data balance, the old one stops, and the app asks the member to install the new code.
- One waiting replacement at a time. If the network is down, it is retried on the next tick.

**Privacy** (`src/privacy.ts`)
- A member can download everything BOLT holds about them (`GET /v1/me/export`).
- A member can delete their account (`DELETE /v1/me`). Premium is cancelled and the line is ended at the network first; if either fails, nothing is deleted. Then birth date, numbers, eSIM details and history are erased. Payment records stay under the now-anonymous id for the 7 years Dutch tax rules require. Sponsor counts stay, without the link to the member.
- Retention runs at start-up and every six hours: passkey challenges after a day, sign-ups that never paid after 30 days, the link between a member and the messages they watched after 90 days (and which brand sponsored their week, 90 days after it ends), what a member earned by day and their support history after 90 days. The periods are in `RETENTION`.

**Limits per sender** (`src/rate-limit.ts`)
- Per IP address, per hour: 10 sign-ups, 10 login-code requests, 30 code guesses, 10 recovery-number codes, 20 eSIM orders. Over the limit the answer is `429 rate_limited` with `Retry-After`.
- Forwarded addresses (`X-Forwarded-For`) are only believed when `TRUST_PROXY` says the server sits behind a proxy, so they can't be forged to get around the limits.
- The counts live in the server's memory. With more than one server instance, move them to a shared store or the load balancer.

**What advertisers can see** (`src/campaigns.ts`, `src/core/campaigns.ts`)
- Only age group, gender and country, and only as totals. Members give gender (optional, "prefer not to say" is the default) and country at sign-up, and can change their gender in the app.
- Watching a message adds to counters per campaign, day, age group, gender and country (`campaign_stats`). No member id goes into them, and no per-viewer record keeps those details.
- Groups with fewer than 10 finished views are folded into "other groups" before a sponsor sees them, so a small group can't point at one person.
- Each sponsor has their own login (`/sponsor`) and sees only the campaigns linked to it. Someone else's campaign answers exactly like one that doesn't exist. A test checks every field a sponsor response can contain against a fixed list, and that no member id, number or eSIM detail ever appears.
- Targeting uses age range, country and gender only. Gender targeting is profiling, so it never reaches under-18s, and members who keep their gender to themselves are never matched by it.

**Sponsored messages** (`Bolt.startView`, `Bolt.completeView`, `src/verify/admob.ts`)
- Direct-sold: the server issues the view and a one-time token. Data is credited only if the token matches, the full duration has passed, the view hasn't been used, and it hasn't expired. How much is fixed when the view starts, from the campaign's price (see "The free plan pays for itself"), and the app shows it before the message plays.
- AdMob (ads from Google): only for members who opted in (Account; under 16 a parent allows it first on the parent page). The app starts Google's SDK only when it shows an ad. The server-side verification callback is checked against Google's ECDSA keys. The `ad_unit` must be one of BOLT's own: Google signs every publisher's callbacks with the same keys, so a valid signature alone isn't enough.
- Every credit is idempotent by transaction id, so replays credit nothing.
- **Videos play from BOLT's own server, never the sponsor's** (`src/core/video.ts`, `src/gateways/video-fetch.ts`). When staff save a campaign with a video link, BOLT downloads the MP4 once and keeps its own copy (or staff upload the file: *Campaigns* → *Video*); the app only ever gets BOLT's address (`/videos/<campaign>/<hash>`, with range requests for phones), so a sponsor never sees who watched or when. A campaign without its video isn't shown. The download is fenced in: https on the standard port, a host name that resolves only to public internet addresses (checked again on each of at most three redirects), at most 25 MB, MP4 checked by its bytes.
- A daily cap per member, counted in Amsterdam days.
- Premium members get no messages and earn no ad data while they have premium data left.

**Sponsored weeks** (`Bolt.offers`, `Bolt.claimOffer`, `Bolt.completeView`)
- A second way for brands to pay: a brand pays for a member's data for a week, for example 1 GB for €2.50 per member. Staff set it up as a campaign of kind `week` with the data per member (`weekMb`) and the price per member (`weekPriceCents`). It lasts `SPONSORED_DAYS` (7).
- A member joins by watching the brand's message once, through the same server-issued view and token as any message. Only when it has fully played does the week start: the data is credited. It runs at 1 Mbit/s like all free data: at full speed a phone can stream HD video and use 2 GB in an evening. Polls and other messages stay available during the week.
- For the 7 days the brand's ad stays on the member's home screen, marked as an ad (*Advertentie*), above their data: a banner image and a line of text that staff upload with the campaign (*Campaigns* → *Banner*; PNG, JPEG or WebP, at most 150 kB, 2 to 4 times as wide as high, 1200 × 400 works best). Without a banner the app shows the brand's name. BOLT serves the banner from its own server (`/banners/<campaign>/<hash>`), so the brand never sees who looks at it; the image is checked by its bytes (never SVG), cached for good under its hash, and a new banner gets a new address. In low-data mode (at 32 kbit/s, not on Wi-Fi) the app shows only the text. The brand's other messages come first in the member's rotation.
- One sponsored week at a time, each campaign once per member, never while a member has premium data left, or before the eSIM. Joining doesn't count towards the day's message cap.
- When the week ends the data left stays. When the data runs out first, it drops to 32 kbit/s like any free line: never cut off.
- The sponsor pays per member who joins, and the budget is a number of members. Two quick claims, or premium starting while the message plays, never start a second week or bill the sponsor twice.
- Sponsors see exactly what they see for messages: how many joined, by age group, gender and country, with small groups folded. Never who.

**Sponsored polls** (`Bolt.polls`, `Bolt.startPoll`, `Bolt.answerPoll`, `Campaigns.report`)
- The biggest earner for members: a brand pays per completed answer to a short poll (1 to 5 questions, 2 to 6 choices each, no free text). At €0.50 per answer, a member gets 233 MB (€1.50/GB, 30% margin), up to `POLL_MAX_MB`. A message at €15 per 1,000 views gives 7 MB. A poll's price must pay for at least `MIN_MB_PER_POLL` (50 MB: €0.11 per answer at those costs).
- The server hands out the poll with a one-time token, like a message, and takes the answers only after a few seconds per question. One answer per member per poll, at most `DAILY_POLL_CAP` (5) polls a day, not while a member has premium data left or before the eSIM, with the same age, gender, country and under-18 rules as messages.
- **Honest answers.** Members are told to answer truthfully, or polls switch off for a day. BOLT puts one check question into every poll by itself (`src/core/checks.ts`), new for each member and each poll, at a random place, in the app's language: usually an instruction (To show you're reading, pick "Blue"), and `POLL_LOGIC_PERCENT` (30%) of the time a simple logic question (a sum, the day after Tuesday, the biggest number, which one is an animal). Its right answer stays on the server; the phone gets only the question and its choices, and the brand never sees it. A wrong check: the answers aren't counted, the brand doesn't pay, the member gets no data and a strike. After `POLL_STRIKE_LIMIT` (3) wrong checks, polls are off for `POLL_BLOCK_HOURS` (24); then they're back by themselves and the count starts again. Staff can switch them back on early from the member page (logged). Only the number of wrong checks is kept, never what was answered.
- **One at a time.** Only the video or poll a member started last can be finished: starting another drops the one before. So nobody can run six videos side by side and be paid for all of them in the time of one, and a poll counts one answer per member however often it was started. The brand pays for people who watched and answered, once each.
- **Answers are anonymous.** They're stored only as totals per poll, question, choice, age group, gender and country: no member id, no time, and nothing that links one person's answers to different questions. The member's own records only say they took part.
- **The brand sees answers only after the poll closes** (it ends or its budget is used), so results can't be compared from day to day to single someone out, and only with at least 10 answers. Groups under 10 are folded into "other groups"; if that fold is under 10 too, the next-smallest groups are folded in so it can't be worked out from the total.
- Questions can't change once someone has answered.

**Ages are checked with a bank** (`src/gateways/age-check.ts`, `Bolt.finishAgeCheck`)
- The age a member types only decides which way they go. What counts is their bank's: the Dutch banks' identification, iDIN, which itsme bought in December 2025 and replaces by 31 December 2027 (itsme shows up inside iDIN from June 2026). Banks check their customers' identity documents under the anti-money-laundering act (Wwft). BOLT connects through Signicat with OpenID Connect (authorization code, PKCE, a nonce and a single-use state, the ID token's signature checked against Signicat's keys, sandbox tokens refused in production).
- **From 16:** after paying the eSIM, the member shows their age with their bank. BOLT asks only for the date of birth (iDIN's `date-of-birth`; itsme sends it with the name, which BOLT drops unread), and that date replaces the one they typed. If the bank shows they're under 16, a parent has to agree (without paying again); under `MIN_AGE`, the payment is marked for a refund and no eSIM is made.
- **Under 16:** the parent's bank check counts, and the parent says how old the child is. On the parent page the parent fills in the child's date of birth (BOLT goes by that, not by what the child typed), pays the eSIM (unless the member already did) and shows with their bank that they're at least `PARENT_MIN_AGE` (25). Consent is recorded once both are done, and the child's date of birth is the parent's from then on. If the parent's date makes the child 16 or over, the child decides and proves their own age with their bank; under `MIN_AGE`, nothing starts (and a payment is marked for a refund).
- **Why 25 for parents.** It isn't a legal rule: it stops older brothers, sisters or friends from posing as a parent. A parent of a 13-year-old is almost never younger. iDIN's age-only answer (`eighteen-or-older`) can't show 25, so the parent's bank gives their date of birth too; BOLT uses it for this one comparison and doesn't keep it. A real parent or guardian under 25 goes through support. Never below 18.
- **One bank login, one account.** BOLT keeps the bank's pseudonymous id for the person only as a keyed blind index: the same bank login can't verify a second account, nor the account of a child it agreed for as a parent. Deleting the account frees it.
- **Nothing shows who are siblings.** A parent's bank login is kept with each child's consent as a keyed hash of the login *and that child's account*, so it's different for every child. BOLT can check that a bank login is this child's parent's, but no record links two children to the same parent.
- **Every check is paid from the eSIM fee.** A check costs money whether it passes or not (`AGE_CHECK_COST_CENTS`, 50 by default: set it from the contract), so it comes after the payment, an account can start at most `AGE_CHECK_MAX_TRIES` (3), and production refuses an eSIM price that can't pay for all of them. Each check is in the free plan's books; what a line's checks didn't use goes to its line fund.
- The callback answers each check once; a replayed, unknown or late answer (after 30 minutes) changes nothing. Nothing from the bank is logged.

**Under-18s** (`src/core/age.ts`, `src/core/campaigns.ts`)
- Minimum age is 13 by default (`MIN_AGE`, never lower). Under 16, the Dutch age of digital consent (GDPR art. 8, UAVG art. 5), a parent has to agree before BOLT starts. The member can sign up, but can't order an eSIM or earn data; the app shares a parent link instead. On BOLT's parent page (`/parent`, Dutch and English) the parent reads what BOLT is, what it keeps and what it never shows their child (no surveys, no alcohol, gambling, tobacco or vape ads, Google's child setting), confirms they're the parent or guardian, fills in the child's date of birth, pays the eSIM with iDEAL and shows with their bank that they're at least 25. The payment and the bank check together are the record of consent; BOLT keeps no bank details. The link's token is in the URL fragment, which browsers never send to a server, so it's in no log; it works 14 days (and 14 days from the parent's payment, to finish with their bank), and once the parent agrees, until the child turns 16, so the parent can withdraw consent with it, which deletes the account. Once a parent paid, the child can't make a new link. Production refuses `MIN_AGE` under 16 with a free eSIM, since then nothing pays for the parent's bank check. Sign-ups whose parent never agrees are removed after 30 days, like any unpaid sign-up.
- Targeting is by age only. No browsing, location or network data is used.
- Alcohol, gambling, tobacco and vaping campaigns never reach under-18s, even if a campaign is missing its age limit.
- Premium checkout for under-18s is addressed to a parent.

**Network sync** (`Bolt.reconcile`)
- BOLT's database is the record. `reconcile` pushes data credits (idempotent by key), then the speed profile.
- If the MVNE is down, state is kept and the next tick (every 30 s) catches up.
- Balance reports older than BOLT's last bucket change are ignored, and credits not yet pushed are kept.

**Service notifications** (`src/core/messages.ts`) never contain sponsor content: sponsored messages stay in the app.

## API

Member app (header `Authorization: Bearer <token from signup>`):

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/v1/pricing` | eSIM and premium prices, no login needed |
| `GET` | `/v1/signup-options` | Countries BOLT serves and the gender options |
| `POST` | `/v1/members` | Sign up with `{ birthDate, gender?, country? }`. Returns the member token and status. No eSIM yet: it comes after the payment and the bank check of age |
| `PATCH` | `/v1/me` | `{ gender }`. Change what the member told us about their gender |
| `POST` | `/v1/me/esim-order` | Start the one-time eSIM payment. Returns a checkout URL |
| `POST` | `/v1/me/age-check` | From 16, after paying: start the bank check of age. Returns the bank's page (`url`) to open. `ageCheck` in `GET /v1/me` says whether it's needed and how many tries are left |
| `GET` | `/v1/age-check/callback` | Where the bank sends the member or parent back (`state`, `code`). Members get a short page telling them to go back to the app; parents go back to the parent page |
| `GET` | `/v1/me` | Plan, speed profile, data left, data earned today, messages left today, passkeys, notifications on or off, the survey companies the member may use |
| `GET` | `/v1/me/export` | Everything BOLT holds about the member, as JSON |
| `DELETE` | `/v1/me` | `{ confirm: "DELETE" }`. Deletes the account |
| `POST` | `/v1/me/esim-replacement` | Ask for a new eSIM for the same number. Returns a checkout URL unless it's free |
| `POST` | `/v1/me/esim-replacement/cancel` | Stop a waiting replacement |
| `POST` | `/v1/login/passkey/options` | Options for the phone's passkey sheet. No token needed |
| `POST` | `/v1/login/passkey` | `{ challengeId, response }`. Returns a new member token |
| `POST` | `/v1/login/recovery-code` | `{ code }`. Returns a new member token and a new recovery code |
| `POST` | `/v1/me/passkeys/options` and `/v1/me/passkeys` | Add a passkey: options, then `{ challengeId, response }` |
| `POST` | `/v1/me/recovery-code` | A new recovery code; the old one stops working |
| `PUT` | `/v1/me/push-token` | `{ token, lang? }`: this phone's Expo push token, or `null` to stop notifications |
| `POST` | `/v1/me/views` | Start a sponsored message. Returns the campaign and a view token |
| `PUT` | `/v1/me/google-ads` | `{ on }`: ads from Google (AdMob) on or off. Off until the member turns them on; under 16 only if a parent allowed them (`googleAds` in `GET /v1/me`) |
| `POST` | `/v1/me/ad-ticket` | Only with ads from Google on. A one-time ticket for the next AdMob ad. The app gives it to Google as the reward's user id instead of the member id; it credits one ad and expires after an hour |
| `POST` | `/v1/me/views/:viewId/complete` | `{ viewToken }` after the message has played. Credits data, or starts a sponsored week |
| `GET` | `/v1/me/offers` | Sponsored weeks the member can join now |
| `GET` | `/v1/me/polls` | Sponsored polls the member can answer now, and how many more today |
| `POST` | `/v1/me/polls/:campaignId/start` | Start a poll: its questions, a view token, and the data it gives |
| `POST` | `/v1/me/views/:viewId/answers` | `{ viewToken, answers }`: one choice per question. Credits data: `mb` is what the member sees, `keptMb` what refilled the reserve (and paid back data used past it). `?brief=true` returns only what changed, for phones at 32 kbit/s |
| `POST` | `/v1/me/offers/:campaignId/claim` | Join a sponsored week: starts a view of the brand's message, completed like any other |
| `POST` | `/v1/me/premium` | Start premium. Returns a checkout URL and who pays |
| `DELETE` | `/v1/me/premium` | Cancel premium. It runs to the end of the paid month |
| `POST` | `/v1/me/surveys/:company` | Open one company's surveys (`bitlabs`, `tapresearch`, `ayet`, `theoremreach`, `inbrain`, `primeearn`): turns surveys on and returns that company's survey wall link, with the member's random id for that company. Refused when the member is too young for it. The companies a member may open are in `surveys.companies` of `GET /v1/me` |
| `POST` | `/v1/me/surveys/:company/opt-in` | Say yes to one survey company, after the app showed who it is, where it's based and what it sees. Only companies the member said yes to can be opened (`optedIn` in `surveys.companies`) |
| `DELETE` | `/v1/me/surveys/:company` | Stop with one survey company: it's asked to delete what it holds, and can't be opened until the member says yes again |
| `DELETE` | `/v1/me/surveys` | Turn surveys off. Every company the member opened is asked to delete its profile of them; turning surveys on again uses new ids |
| `POST` | `/v1/me/parent-link` | Under 16: a link for a parent (`/parent#<token>`) to share from the app. Refused once a parent paid or agreed, so the parent's link keeps working |

Parent page (header `Authorization: Bearer <token from the parent link>`):

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/parent` | The page, in Dutch and English |
| `GET` | `/v1/parent` | The child's age, whether consent is given, whether the eSIM is paid, bank checks left, and the prices. Nothing that identifies the child |
| `POST` | `/v1/parent/consent` | `{ childBirthDate }`: agree, with the child's date of birth. Returns the next step: the eSIM payment (`checkoutUrl`, iDEAL), or once it's paid, the bank check (`ageCheckUrl`); or `childDecides` when the date makes the child 16 or over. Consent is recorded when both are done |
| `POST` | `/v1/parent/google-ads` | `{ allow }`: after agreeing, whether the child may turn on ads from Google (also asked, optionally, when agreeing: `googleAds` in `/v1/parent/consent`). Stopping turns them off at once |
| `POST` | `/v1/parent/withdraw` | `{ confirm: "DELETE" }`: withdraw consent. The account is deleted and the line ends |

Sponsor portal (header `Authorization: Bearer <sponsor token>`), for advertisers:

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/sponsor` | The portal page |
| `GET` | `/sponsor/api/campaigns` | The sponsor's own campaigns |
| `GET` | `/sponsor/api/campaigns/:id/report` and `report.csv` | Totals per day, and per age group, gender and country (small groups folded) |

Ad network:

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/v1/rewards/admob` | AdMob server-side verification callback. Its `user_id` is an ad ticket |

Survey companies (each callback is signed by the company with a secret only it and BOLT hold; set these URLs in the company's dashboard, starting with `PUBLIC_BASE_URL`):

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/v1/rewards/bitlabs` | BitLabs survey callback (HMAC-SHA1 over the whole URL). Set it as `…/v1/rewards/bitlabs?uid=[%USER:UID%]&tx=[%TX%]&usd=[%VALUE:USD%]&type=[%ACTIVITY:TYPE%]&ref=[%REF%]`, for completes and reconciliations |
| `GET` | `/v1/rewards/bitlabs/ban` | BitLabs ban callback: `…/v1/rewards/bitlabs/ban?uid=[%USER:UID%]&type=[%BAN:TYPE%]&status=[%BAN:STATUS%]` |
| `GET` | `/v1/rewards/tapresearch` | TapResearch reward postback (HMAC-MD5 over the query string). Set it as `…/v1/rewards/tapresearch`; TapResearch adds the parameters itself. BOLT credits `revenue` (dollars) once per `cpid`; a later postback with `status=Rejected` takes it back |
| `GET` | `/v1/rewards/theoremreach` | TheoremReach reward callback (HMAC-SHA1 over the whole URL). Set it as `…/v1/rewards/theoremreach?uid={user_id}&tx={tx_id}&usd={reward_amount_in_dollars}` and switch on "Include Reversals In Reward Callback". Test callbacks (`debug=true`) are never credited |
| `GET` | `/v1/rewards/ayet` | ayeT-Studios Surveywall callback (HMAC-SHA256 in the `X-Ayetstudios-Security-Hash` header). Set it as `…/v1/rewards/ayet?uid={external_identifier}&tx={transaction_id}&usd={payout_usd}&chargeback={is_chargeback}&survey={is_survey}`, with no other macros (not `{ip}` or `{advertising_id}`). Only survey conversions are credited |
| `GET` | `/v1/rewards/primeearn` | Prime Surveys postback (SHA-1 of the whole URL with the salt). Set it as `…/v1/rewards/primeearn?user={user}&tx={tx_id}&usd={payout}&type={type}`; Prime Earn adds `hash` itself. Types 1–3 are paid, 4 takes a payment back |
| `POST` | `/v1/rewards/inbrain` | inBrain callback, a JSON body (MD5 of member id, reward id and the callback secret). Set it as `…/v1/rewards/inbrain`. BOLT credits `RevenueAmount` (dollars) once per `RewardId`; test surveys (`IsTest`) are never credited |

Payment provider:

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/v1/webhooks/mollie` | Mollie payment webhook (only when `MOLLIE_API_KEY` is set) |

Internal (header `Authorization: Bearer $INTERNAL_TOKEN`), for the payment and network adapters:

| Method | Path | Body |
| --- | --- | --- |
| `POST` | `/internal/order-events` | `{ eventId, orderId, type: order.paid \| order.failed }` |
| `POST` | `/internal/payment-events` | `{ eventId, memberId, type: payment.succeeded \| payment.failed \| subscription.cancelled, paidThrough? }` |
| `POST` | `/internal/network-events` | `{ simId, remainingMb, observedAt, floorKb? }`. `remainingMb` includes the hidden reserve. `floorKb`: kB used at 32 kbit/s since the last report after the whole bucket, reserve included, ran out; owed and paid back from the member's next earned data |

## Survey companies

BOLT's own polls come from sponsors. Surveys come from survey companies: the member answers on the company's own survey wall, and the company pays BOLT per finished survey. Six are built in, from the United States, Germany and Sweden. Each is off until its keys are set, and each member only sees the companies whose age rule they meet.

| Company | Based in | Shown from | Why that age | Pays BOLT | Takes payments back | Deleting a member's profile |
| --- | --- | --- | --- | --- | --- | --- |
| BitLabs (Prodege) | Germany; owner in the United States | 16 | Its terms: 13, or the higher minimum the law sets where the member lives | 30 days after the month, from $100 | Yes, a signed callback | Through its API, automatically |
| TapResearch | United States | 16 | Its FAQ: "We do not allow children under 16 years old to use our service" | About 90 days after the month | Yes, a postback with `status=Rejected` | On request (staff console) |
| ayeT-Studios | Germany (Hannover) | 16 | Its privacy policy: "Our Services are not directed to children under 16 years of age" | 30 days after the month, from $100 | Yes, a callback with `is_chargeback=1` | On request (staff console) |
| TheoremReach | United States | 18 | Its privacy policy: not for under-16s outside the United States, and under 18 only "with the permission and in the presence of a parent or guardian", which BOLT can't check | 60 days after the month, from $50 | Yes, a callback with `reversal=true` | On request (staff console) |
| inBrain | United States | 18 | No minimum age in its public documents, so adults only until inBrain confirms one | Not in its public documents | No callback for it in its documents | On request (staff console) |
| Prime Surveys (Prime Insights AB) | Sweden | 18 | Its only published privacy policy is for United States residents (no under-16s there); nothing for the EU, so adults only until it confirms an age in writing | From $50; timing not in its public documents | Yes, a postback with `type=4` | On request (staff console) |

Two rules decide who sees what, and the stricter one wins:

1. **Dutch law and the research industry's code.** From 16 a young person can consent to online research themselves; under 16 a parent has to (GDPR art. 8, UAVG art. 5, Gedragscode Data & Insights Network 2023 art. 7.3). BOLT shows no company's surveys under 16, whatever a setting says.
2. **The company's own minimum age.** `<COMPANY>_MIN_AGE` can raise it. It can lower an 18 to 16, which is only right once that company has confirmed in writing that 16- and 17-year-olds in the Netherlands may take part on their own.

What every company gets from BOLT is one random id per member, different for each company and replaced when the member turns surveys on again: never the member id, number, birth date, gender or advertising id. TheoremReach's link also carries a random id per visit. What the company sees on its own (the phone's internet address, its own profile questions) is in SECURITY.md under Known limits.

**Data leaving the EU.** A random id is still personal data under the GDPR, so giving it to a company outside the EU needs a legal basis for the transfer (GDPR chapter V). On the official EU-US Data Privacy Framework list (`dataprivacyframework.gov`, checked 16 November 2026):

| Company | On the list | What the transfer needs |
| --- | --- | --- |
| TapResearch | Yes, active | The listing is enough; check it is still active before going live |
| BitLabs | Its owner Prodege: yes, active. BitLabs itself is in Germany | Nothing extra if BOLT contracts with the German company |
| TheoremReach | No | The EU standard contractual clauses, signed with it |
| inBrain | No | The EU standard contractual clauses, signed with it |
| ayeT-Studios, Prime Surveys | In the EU | Nothing extra |

Before switching a company on:

- Get in writing that mobile data is an accepted reward: these companies' terms are written for apps that pay in points or coins (ayeT-Studios' publisher terms already allow "premium services within the Publisher Property"). From BitLabs, TapResearch and ayeT-Studios, also get in writing that members of 16 and 17 in the Netherlands may take part on their own.
- Sign a data agreement with it, with the standard contractual clauses for TheoremReach and inBrain. From Prime Surveys, also get its privacy notice for people in the EU: the GDPR requires one, and none is published.
- Set the callback from the API table in its dashboard and run its callback test. In the company's dashboard, show surveys only, and set the reward shown to members to megabytes at the rate BOLT uses ($1.00 → 373 MB at the default costs), so the wall doesn't promise more than BOLT gives.
- TheoremReach: switch on "Include Reversals In Reward Callback". ayeT-Studios: use a Website placement with a Web Surveywall AdSlot, and enable reversal callbacks.

Looked at and left out, with the reason:

| Company | Why not |
| --- | --- |
| Peanut Labs (Dynata) | Its publisher documentation is offline and its website doesn't answer, so its current rules can't be checked; its EU-US Data Privacy Framework listing (under Research Now) has lapsed |
| Pureprofile | Registering a member needs their first and last name and date of birth, which BOLT doesn't give anyone |
| CPX Research | Its postback specification isn't public, minors need a guardian's consent, and its terms require the reward to be a virtual currency |
| RapidoReach | Its publisher rules and documentation couldn't be read without an account |
| Pollfish | Same owner as BitLabs (Prodege), only available as an SDK inside the app, and its own Data Privacy Framework listing has lapsed |
| PureSpectrum | Vets each partner before giving access; nothing to build against yet |
| Toluna | Needs the member's exact birth date and gender, which BOLT doesn't give anyone |
| Cint | Needs a hashed email address and the phone's advertising id, which BOLT doesn't give anyone |
| Dutch panels (YouGov, GfK, PanelClix, Bilendi/Maximiles, Norstat) | They recruit their own members directly and offer no integration for apps, so BOLT can't reward their surveys with data. A partnership would be a business deal with each |

Sources: `dashboard.bitlabs.ai/termsOfService`, `developer.bitlabs.ai/docs`; `tapresearch.com/publisher-monetization-faq`, `supply-docs.tapresearch.com/docs/3.x/hosted-link`; `info.theoremreach.com/privacy-policy`, `theoremreach.com/docs/routers`; `docs.inbrain.ai/docs/survey-link`; `ayetstudios.com/privacy`, `ayetstudios.com/publisher-terms`, `ayetstudios.com/imprint`, `docs.ayetstudios.com` (Surveywall); `primeearn.com/privacy-policy`, `docs.primeearn.com` (Surveys); `developers.pureprofile.com/partner/registration`; `dataprivacyframework.gov`. Read in November 2026: check them again before going live, since terms change.

## Staff console

Open `/admin` on the server and sign in with your own staff token. Staff logins are made on the server, never from the console, so a stolen token can't create more:

```sh
npm run staff -- add "Alice de Vries"   # prints her token once
npm run staff -- list
npm run staff -- disable stf_...        # her token stops working at once
```

- **Pilot**: whether the free plan paid for itself over the last 30 days (what it brought in and cost, the margin in force, the data a message gives at common prices, and the lowest prices campaigns can have); then the three numbers that decide the pilot (sponsor revenue and data given per free member per month, premium share), plus members, sponsored weeks, eSIM fees and premium payments for the last 7, 30 or 90 days.
- **Campaigns**: add a campaign of messages (price per 1,000 finished views, budget in views), a sponsored week (data and price per member, budget in members) or a poll (questions and price per answer, budget in answers), with dates, targeting (age range, countries, genders) and the sponsor login that may see it; pause and resume; record a sponsor's payment; upload a campaign's video or a sponsored week's banner. A campaign stops by itself when it ends or its budget is used, and waits while its sponsor owes the limit.
- **Report**: exactly what the sponsor sees: totals per day, and per age group, gender and country with small groups folded together, plus a CSV for the invoice. For a closed poll, the answers per choice, overall and per group.
- **Sponsors**: create a login for an advertiser (the token is shown once) or disable one.
- **Members**: find a member by the support code their app shows (their member id: BOLT has no name, phone number or email to search by); see their plan, orders, passkeys, data earned and history.
- **Refunds**: refund duplicate eSIM payments, and payments of members a bank check showed are too young, through the payment provider.
- **Surveys**: deletion requests to forward. When a member turns surveys off or deletes their account, BitLabs is asked automatically; the other companies have no way to ask automatically, so the console lists the random id to send each company, and staff mark it as sent.
- **Audit**: who on the staff searched or opened which member, refunded what, or changed which campaign or sponsor login. Only the members a search found are stored.

The console calls `/admin/api/*` with the same token: `me`, `audit`, `dashboard`, `free-plan`, `campaigns` (GET, POST, PATCH), `campaigns/:id/report` and `report.csv`, `campaigns/:id/payments` (POST), `sponsors` (GET, POST, `:id/disable`), `members?q=`, `members/:id`, `refunds`, `orders/:id/refund`, `survey-deletions` (GET, `:uid/sent`).

## Run it

Requires Node 22.13 or later (uses the built-in `node:sqlite`).

```sh
npm install
cp .env.example .env   # then set INTERNAL_TOKEN and the two DATA_* keys
npm run staff -- add "Your name"   # your login for /admin
npm run seed           # example campaigns, including a sponsored week
npm run dev            # http://127.0.0.1:3000
npm test
```

Surveys are off until a survey company's keys are set (see "Survey companies" below and `.env.example`; keep the keys in the secrets manager).

To try real payments, set `MOLLIE_API_KEY` to a Mollie **test** key and `PUBLIC_BASE_URL` to an address Mollie can reach (a tunnel works for local testing).

Without `SIGNICAT_DOMAIN`, `SIGNICAT_CLIENT_ID` and `SIGNICAT_CLIENT_SECRET` the age check is a test form, marked as a test, where you pick what the bank would answer. With a Signicat sandbox account it runs against Signicat's test banks: register `<PUBLIC_BASE_URL>/v1/age-check/callback` as the OIDC client's redirect URI, with the scopes `openid`, `date-of-birth` and `eighteen-or-older` (iDIN) or `profile` (itsme).

Without `MOLLIE_API_KEY` payments go to a test page on the server, marked as a test, where you pay or cancel.

The server refuses to start with `NODE_ENV=production` until a real MVNE adapter replaces the fake network, and without Mollie or Signicat.

There are no database migrations yet because there's no production data. If the schema changes, the server refuses an old development database with a clear message: delete the file and start again.

### Test server and test builds

The test builds of the app (`app/eas.json`) talk to a test server on Render, described in `render.yaml`. To create it: in Render, choose *New* → *Blueprint*, connect this GitHub repository, and confirm. Render builds the `Dockerfile` and runs it in Frankfurt on its free plan (no payment card needed), makes the encryption keys and internal token itself, and updates it when the checks on GitHub pass. The example campaigns go in at every start.

The free plan has no disk, so the database starts empty each time the server starts: after every update, and after 15 minutes without use (it then takes about a minute to wake up, and the app shows "can't reach BOLT" until it has). Testers sign up again then; the app tells them they were signed out. To keep data, choose a paid plan in Render and attach a disk at `/data`.

It runs in development mode: a fake network (its eSIM codes don't work on a phone), the eSIM at €5 as in the real app but paid on a page marked as a test (no money moves; Mollie isn't connected), the test form instead of the bank check of age, and no survey companies or AdMob until their keys are set in Render. Never put real member data on it. For a staff login, open the service's *Shell* in Render and run `node dist/staff-cli.js add "Your name"`. `TRUST_PROXY` is `true` there because only Render's proxy can reach the service; on a production server, set it to the exact number of proxies in front of BOLT.

## Layout

```
src/
  core/        pure rules: policy, subscription, age, campaigns, survey companies, economics, notification texts
  verify/      signature checks: AdMob and the survey companies
  gateways/    MVNE, payment and age-check interfaces, fakes, and the Mollie and Signicat adapters
  age-check/   the pages around the bank check (back to the app; the test form)
  bolt.ts      the service: members, views, rewards, payments, network sync
  admin.ts     staff console: campaigns, sponsor reports, pilot numbers, support
  admin/       the staff console page
  http.ts      Fastify routes
  db.ts        SQLite schema
  server.ts    entry point and 30-second tick
Dockerfile     the test server's container (render.yaml runs it on Render)
test/          unit and end-to-end tests
app/           the member app (Expo)
```

## What's next

- **MVNE adapter.** Implement `NetworkGateway` for the chosen MVNE: eSIM ordering, profile switching and bucket credits. Translate its usage notifications into `/internal/network-events`. Whether BOLT's eSIMs have a phone number is still open, to be settled in the deal with the MVNE (Firsty). BOLT works either way, and never stores the number. The test server's fake network gives none.
- **Bank check of age in production.** A Signicat contract (iDIN age verification and identification, later itsme), its price in `AGE_CHECK_COST_CENTS`, and the production redirect URI. Move `AGE_CHECK_IDP` to `itsme` before iDIN closes on 31 December 2027. A member who paid but can't do the check (no Dutch bank login) needs support for now: refund, or a parent who checks with their bank.
- **Refunds** for orders marked `refund_due` are manual for now.
- **Mollie chargebacks.** A SEPA debit can be reversed weeks later. Mollie reports it as a chargeback on a paid payment; BOLT doesn't act on those yet.
- **Device attestation** (Google Play Integrity, Apple App Attest) before crediting data for a message. It needs native code in the app (a development build) and credentials from Google and Apple.
- **Phone app builds** for passkeys and notifications: an EAS project id (`extra.eas.projectId`), the real bundle id and package, the associated domain, and the signing certificate fingerprint (see "Logging back in").
- **Campaign manager** for sponsors, with reporting on finished views.
- **Postgres** once the pilot outgrows a single SQLite file.
