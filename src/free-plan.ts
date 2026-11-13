import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.js';
import {
  balanceMc,
  coveringMargin,
  dataCostMc,
  EMPTY_LEDGER,
  fallbackKb,
  fundedMb,
  kbCostMc,
  MC_PER_CENT,
  messageRewardMb,
  minCpmCents,
  minMonthPriceCents,
  netOfVatCents,
  type FreeLedger,
} from './core/economics.js';
import { localDate } from './core/age.js';

/** Where free-plan money goes. Only totals per day: no member ids. */
export const ACCOUNTS = {
  revMessages: 'rev_messages',
  revMonths: 'rev_months',
  revPolls: 'rev_polls',
  revEsim: 'rev_esim',
  costMessageData: 'cost_message_data',
  costMonthData: 'cost_month_data',
  costPollData: 'cost_poll_data',
  costWelcome: 'cost_welcome',
  costEsim: 'cost_esim',
  costFallback: 'cost_fallback',
  costFloor: 'cost_floor',
  costLines: 'cost_lines',
} as const satisfies Record<keyof FreeLedger, string>;

export type Account = keyof typeof ACCOUNTS;

const DAY_MS = 86_400_000;
/** The free plan has to pay for itself over every rolling period of this many days. */
export const WINDOW_DAYS = 30;

/**
 * Keeps the free plan paying for itself.
 *
 * Every sponsor payment and every free-plan cost is added to a ledger of daily
 * totals. Data for a message or a sponsored month is sized from what its sponsor
 * pays, after the margin and the fallback share; the fallback share buys that
 * member's fallback data (128 kbit/s), so ads pay for it. The margin covers the
 * costs no single action pays for (line fees, eSIMs beyond what their fee paid,
 * and floor-speed data members haven't paid back yet), and rises by itself when
 * those costs need more.
 */
export class FreePlan {
  constructor(private readonly deps: { db: DatabaseSync; config: Config; now: () => Date }) {}

  /** Add to today's total. Amounts in millicents; units are MB (kB for fallback and floor data), answers or eSIMs. */
  record(account: Account, amountMc: number, units = 0) {
    if (amountMc === 0 && units === 0) return;
    const day = localDate(this.deps.now(), this.deps.config.timezone);
    this.deps.db
      .prepare(
        `INSERT INTO free_ledger (day, account, amount_mc, units) VALUES (?, ?, ?, ?)
         ON CONFLICT (day, account) DO UPDATE SET amount_mc = amount_mc + excluded.amount_mc, units = units + excluded.units`,
      )
      .run(day, ACCOUNTS[account], Math.round(amountMc), units);
  }

  // Shorthands for the places that spend or earn.
  messageEarned(cpmCents: number) {
    this.record('revMessages', cpmCents, 1);
  }
  messageData(mb: number) {
    this.record('costMessageData', dataCostMc(mb, this.costs), mb);
  }
  monthJoined(priceCents: number, mb: number) {
    this.record('revMonths', priceCents * MC_PER_CENT, 1);
    this.record('costMonthData', dataCostMc(mb, this.costs), mb);
  }
  pollAnswered(priceCents: number, mb: number) {
    this.record('revPolls', priceCents * MC_PER_CENT, 1);
    this.record('costPollData', dataCostMc(mb, this.costs), mb);
  }
  esimPaid(amountCents: number) {
    this.record('revEsim', netOfVatCents(amountCents, this.costs.vatPercent) * MC_PER_CENT, 1);
  }
  esimRefunded(amountCents: number) {
    this.record('revEsim', -netOfVatCents(amountCents, this.costs.vatPercent) * MC_PER_CENT, -1);
  }
  esimCreated(welcomeMb: number) {
    this.record('costEsim', this.costs.esimCents * MC_PER_CENT, 1);
    this.record('costWelcome', dataCostMc(welcomeMb, this.costs), welcomeMb);
  }
  /** Fallback data a member earned with the fallback share of a sponsor payment. */
  fallbackEarned(kb: number) {
    this.record('costFallback', kbCostMc(kb, this.costs), kb);
  }
  /** Data used at the floor speed beyond a member's fallback budget (positive), or paid back (negative). */
  floorUsed(kb: number) {
    this.record('costFloor', kbCostMc(kb, this.costs), kb);
  }
  /** Fallback data one sponsor payment buys for the member who earned it, in kB. */
  fallbackFor(revenueMc: number): number {
    return fallbackKb(revenueMc, this.costs);
  }

  /** Charge today's share of the monthly line fee for every free line. Once a day; safe to call on every tick. */
  accrueLineFees(freeLines: number) {
    if (this.costs.lineCentsPerMonth <= 0) return;
    const day = localDate(this.deps.now(), this.deps.config.timezone);
    const done = this.deps.db.prepare('SELECT 1 FROM free_ledger WHERE day = ? AND account = ?').get(day, ACCOUNTS.costLines);
    if (done) return;
    // A row even for zero lines, so the day is marked as charged.
    this.deps.db
      .prepare('INSERT INTO free_ledger (day, account, amount_mc, units) VALUES (?, ?, ?, ?)')
      .run(day, ACCOUNTS.costLines, Math.round((freeLines * this.costs.lineCentsPerMonth * MC_PER_CENT) / 30), freeLines);
  }

  /** Totals over the last `days` days (today included). */
  ledger(days = WINDOW_DAYS): { money: FreeLedger; units: FreeLedger } {
    const since = localDate(new Date(this.deps.now().getTime() - days * DAY_MS), this.deps.config.timezone);
    const rows = this.deps.db
      .prepare('SELECT account, SUM(amount_mc) AS mc, SUM(units) AS units FROM free_ledger WHERE day > ? GROUP BY account')
      .all(since) as { account: string; mc: number; units: number }[];
    const money: FreeLedger = { ...EMPTY_LEDGER };
    const units: FreeLedger = { ...EMPTY_LEDGER };
    for (const [key, account] of Object.entries(ACCOUNTS) as [keyof FreeLedger, string][]) {
      const row = rows.find((r) => r.account === account);
      money[key] = row?.mc ?? 0;
      units[key] = row?.units ?? 0;
    }
    return { money, units };
  }

  /** The margin in force now: the configured one, or more if the shared costs need it. */
  margin() {
    return coveringMargin(this.ledger().money, this.costs);
  }

  /** Data one finished message of a campaign gives now. */
  rewardForCpm(cpmCents: number, marginPercent = this.margin().marginPercent): number {
    return messageRewardMb(cpmCents, marginPercent, this.deps.config.mbPerMessage, this.costs);
  }

  /** Data one completed answer to a poll gives now: what its price pays for after the margin, never more than the poll cap. */
  rewardForPoll(priceCents: number, marginPercent = this.margin().marginPercent): number {
    return Math.min(this.deps.config.pollMaxMb, fundedMb(priceCents * MC_PER_CENT, marginPercent, this.costs));
  }

  /** Whether a poll's price pays for at least the minimum data per answer. Returns the minimum price when it doesn't. */
  checkPoll(priceCents: number): number | null {
    const { costs, pollMaxMb, minMbPerPoll } = this.deps.config;
    const mb = Math.min(pollMaxMb, fundedMb(priceCents * MC_PER_CENT, costs.marginPercent, costs));
    return mb >= minMbPerPoll ? null : minMonthPriceCents(minMbPerPoll, costs.marginPercent, costs);
  }

  /** Data one AdMob rewarded view gives now, sized from the floor BOLT sets in AdMob. */
  admobReward(): number {
    return this.rewardForCpm(this.deps.config.admobFloorEcpmCents);
  }

  /** The lowest prices a campaign can have, at the configured margin. */
  minimumPrices() {
    const { costs, minMbPerMessage } = this.deps.config;
    return {
      cpmCents: minCpmCents(minMbPerMessage, costs.marginPercent, costs),
      monthCentsPerGb: minMonthPriceCents(1000, costs.marginPercent, costs),
      pollCents: minMonthPriceCents(this.deps.config.minMbPerPoll, costs.marginPercent, costs),
      minMbPerMessage,
      minMbPerPoll: this.deps.config.minMbPerPoll,
    };
  }

  /** Whether a message campaign's price pays for at least the minimum data per message. */
  checkCpm(cpmCents: number): number | null {
    const { costs, mbPerMessage, minMbPerMessage } = this.deps.config;
    return messageRewardMb(cpmCents, costs.marginPercent, mbPerMessage, costs) >= minMbPerMessage ? null : minCpmCents(minMbPerMessage, costs.marginPercent, costs);
  }

  /** Whether a sponsored month's price pays for its data. Returns the minimum price when it doesn't. */
  checkMonth(monthMb: number, priceCents: number): number | null {
    const { costs } = this.deps.config;
    const min = minMonthPriceCents(monthMb, costs.marginPercent, costs);
    return priceCents >= min ? null : min;
  }

  /** For the staff dashboard: the last 30 days, and the rules in force. */
  report() {
    const { money, units } = this.ledger();
    const { marginPercent, covered } = coveringMargin(money, this.costs);
    const cents = (mc: number) => Math.round(mc / MC_PER_CENT);
    const revenue = cents(money.revMessages + money.revMonths + money.revPolls + money.revEsim);
    return {
      windowDays: WINDOW_DAYS,
      revenueCents: {
        messages: cents(money.revMessages),
        sponsoredMonths: cents(money.revMonths),
        polls: cents(money.revPolls),
        esimFees: cents(money.revEsim),
        total: revenue,
      },
      costCents: {
        messageData: cents(money.costMessageData),
        sponsoredMonthData: cents(money.costMonthData),
        pollData: cents(money.costPollData),
        welcomeData: cents(money.costWelcome),
        fallbackData: cents(money.costFallback),
        esims: cents(money.costEsim),
        floorData: cents(money.costFloor),
        lineFees: cents(money.costLines),
      },
      units: {
        messagesPaid: units.revMessages,
        monthsJoined: units.revMonths,
        pollAnswers: units.revPolls,
        mbFromPolls: units.costPollData,
        mbFromMessages: units.costMessageData,
        mbFromMonths: units.costMonthData,
        mbFallback: Math.round(units.costFallback / 1000),
        mbFloor: Math.round(units.costFloor / 1000),
        esims: units.costEsim,
      },
      balanceCents: cents(balanceMc(money)),
      configuredMarginPercent: this.costs.marginPercent,
      fallbackPercent: this.costs.fallbackPercent,
      fallbackMbPerAdAt: [500, 1500].map((cpmCents) => ({ cpmCents, mb: Math.round(fallbackKb(cpmCents, this.costs) / 100) / 10 })),
      marginPercent,
      covered,
      rewardAtCpm: [1000, 1500, 2000, 3000].map((cpmCents) => ({ cpmCents, mb: this.rewardForCpm(cpmCents, marginPercent) })),
      admobRewardMb: this.rewardForCpm(this.deps.config.admobFloorEcpmCents, marginPercent),
      rewardForPollAt: [25, 50, 100].map((priceCents) => ({ priceCents, mb: this.rewardForPoll(priceCents, marginPercent) })),
      minimumPrices: this.minimumPrices(),
      costs: this.costs,
    };
  }

  private get costs() {
    return this.deps.config.costs;
  }
}

/**
 * Settings under which the free plan can't pay for itself by construction.
 * The server refuses to start in production while any are listed.
 */
export function fundingProblems(config: Config): string[] {
  const { costs } = config;
  const problems: string[] = [];
  const welcomeCents = Math.ceil(dataCostMc(config.welcomeBucketMb + config.fallbackStartMb, costs) / MC_PER_CENT);
  const esimNet = netOfVatCents(config.esimPriceCents, costs.vatPercent);
  if (esimNet < costs.esimCents + welcomeCents) {
    problems.push(
      `ESIM_PRICE_CENTS (${config.esimPriceCents}, ${esimNet} without VAT) must pay for the eSIM (${costs.esimCents}) and the welcome and starting fallback data (${welcomeCents}).`,
    );
  }
  if (netOfVatCents(config.replacementPriceCents, costs.vatPercent) < costs.esimCents) {
    problems.push(`ESIM_REPLACEMENT_PRICE_CENTS (${config.replacementPriceCents}) must pay for a new eSIM (${costs.esimCents}) without VAT.`);
  }
  if (config.mbPerMessage < config.minMbPerMessage) {
    problems.push(`MB_PER_MESSAGE (${config.mbPerMessage}) is below MIN_MB_PER_MESSAGE (${config.minMbPerMessage}).`);
  }
  if (config.admobAdUnits.length > 0) {
    const admobMb = messageRewardMb(config.admobFloorEcpmCents, costs.marginPercent, config.mbPerMessage, costs);
    if (admobMb < config.minMbPerMessage) {
      problems.push(
        `ADMOB_FLOOR_ECPM_CENTS (${config.admobFloorEcpmCents}) pays for ${admobMb} MB per ad; at least ${minCpmCents(config.minMbPerMessage, costs.marginPercent, costs)} is needed for ${config.minMbPerMessage} MB.`,
      );
    }
  }
  return problems;
}
