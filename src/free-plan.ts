import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.js';
import {
  balanceMc,
  coveringMargin,
  dataCostMc,
  EMPTY_LEDGER,
  fundedMb,
  kbCostMc,
  MC_PER_CENT,
  messageRewardMb,
  minCpmCents,
  minPriceForMbCents,
  netOfVatCents,
  type FreeLedger,
} from './core/economics.js';
import { localDate } from './core/age.js';

/** Where free-plan money goes. Only totals per day: no member ids. */
export const ACCOUNTS = {
  revMessages: 'rev_messages',
  revWeeks: 'rev_weeks',
  revPolls: 'rev_polls',
  revSurveys: 'rev_surveys',
  revEsim: 'rev_esim',
  costMessageData: 'cost_message_data',
  costWeekData: 'cost_week_data',
  costPollData: 'cost_poll_data',
  costSurveyData: 'cost_survey_data',
  costSurveyReversed: 'cost_survey_reversed',
  costWelcome: 'cost_welcome',
  costEsim: 'cost_esim',
  costAgeChecks: 'cost_age_checks',
  costFloor: 'cost_floor',
  costLines: 'cost_lines',
} as const satisfies Record<keyof FreeLedger, string>;

export type Account = keyof typeof ACCOUNTS;

/** Where money comes from, for the fee to get it paid early (see Config.advanceFeePercent). */
export type MoneySource = 'sponsors' | 'admob' | 'surveys';

const DAY_MS = 86_400_000;
/** The free plan has to pay for itself over every rolling period of this many days. */
export const WINDOW_DAYS = 30;

/**
 * Keeps the free plan paying for itself.
 *
 * Every sponsor payment and every free-plan cost is added to a ledger of daily
 * totals. Data for a message or a sponsored week is sized from what its sponsor
 * pays, after the margin. The 32 kbit/s floor runs on a hidden reserve on every
 * line, paid by the eSIM fee and refilled first from the data the member earns.
 * Data used past the whole reserve is owed and paid back from what they earn next.
 * The margin covers the costs no single action pays for (line fees, eSIMs
 * beyond what their fee paid, and data not paid back yet), and rises by itself
 * when those costs need more.
 */
export class FreePlan {
  constructor(private readonly deps: { db: DatabaseSync; config: Config; now: () => Date }) {}

  /** Add to today's total. Amounts in millicents; units are MB (kB for floor data), answers or eSIMs. */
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

  /** What BOLT receives of an amount from `source` after the fee for getting it paid early. */
  received(source: MoneySource, amount: number): number {
    return (amount * (100 - this.deps.config.advanceFeePercent[source])) / 100;
  }

  /** The price that leaves at least `cents` after that fee: for minimum prices. */
  private beforeFee(source: MoneySource, cents: number): number {
    const fee = this.deps.config.advanceFeePercent[source];
    return fee === 0 ? cents : Math.ceil((cents * 100) / (100 - fee));
  }

  // Shorthands for the places that spend or earn. Amounts are what the sponsor or network pays; the ledger
  // counts what BOLT receives of it.
  messageEarned(cpmCents: number, source: MoneySource = 'sponsors') {
    this.record('revMessages', this.received(source, cpmCents), 1);
  }
  messageData(mb: number) {
    this.record('costMessageData', dataCostMc(mb, this.costs), mb);
  }
  weekJoined(priceCents: number, mb: number) {
    this.record('revWeeks', this.received('sponsors', priceCents * MC_PER_CENT), 1);
    this.record('costWeekData', dataCostMc(mb, this.costs), mb);
  }
  pollAnswered(priceCents: number, mb: number) {
    this.record('revPolls', this.received('sponsors', priceCents * MC_PER_CENT), 1);
    this.record('costPollData', dataCostMc(mb, this.costs), mb);
  }
  surveyEarned(revenueMc: number, mb: number) {
    this.record('revSurveys', this.received('surveys', revenueMc), 1);
    this.record('costSurveyData', dataCostMc(mb, this.costs), mb);
  }
  /** The network took a survey's payment back: its data becomes a shared cost until the member pays it back. */
  surveyReversed(revenueMc: number, mb: number) {
    this.record('revSurveys', -this.received('surveys', revenueMc), -1);
    this.record('costSurveyData', -dataCostMc(mb, this.costs), -mb);
    this.record('costSurveyReversed', dataCostMc(mb, this.costs), mb);
  }
  /** Data for taken-back surveys that the member paid back from data they earned later. */
  surveyRepaid(mb: number) {
    this.record('costSurveyReversed', -dataCostMc(mb, this.costs), -mb);
  }
  /** Data for one survey that paid `revenueMc`, after the fee to get it early and the margin in force. */
  rewardForSurvey(revenueMc: number): number {
    return fundedMb(this.received('surveys', revenueMc), this.margin().marginPercent, this.costs);
  }
  esimPaid(amountCents: number) {
    this.record('revEsim', netOfVatCents(amountCents, this.costs.vatPercent) * MC_PER_CENT, 1);
  }
  esimRefunded(amountCents: number) {
    this.record('revEsim', -netOfVatCents(amountCents, this.costs.vatPercent) * MC_PER_CENT, -1);
  }
  /** A new eSIM, with its welcome data and 32 kbit/s reserve. */
  esimCreated(welcomeMb: number) {
    this.record('costEsim', this.costs.esimCents * MC_PER_CENT, 1);
    this.record('costWelcome', dataCostMc(welcomeMb, this.costs), welcomeMb);
  }
  /** A bank check of age was started: it costs whether or not it passes. */
  ageCheckStarted() {
    this.record('costAgeChecks', this.deps.config.ageCheckCostCents * MC_PER_CENT, 1);
  }
  /** Data used at 32 kbit/s past the reserve (positive), or paid back from data the member earned (negative). */
  floorUsed(kb: number) {
    this.record('costFloor', kbCostMc(kb, this.costs), kb);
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
  rewardForCpm(cpmCents: number, marginPercent = this.margin().marginPercent, source: MoneySource = 'sponsors'): number {
    return messageRewardMb(this.received(source, cpmCents), marginPercent, this.deps.config.mbPerMessage, this.costs);
  }

  /** Data one completed answer to a poll gives now: what its price pays for after the margin, never more than the poll cap. */
  rewardForPoll(priceCents: number, marginPercent = this.margin().marginPercent): number {
    return Math.min(this.deps.config.pollMaxMb, fundedMb(this.received('sponsors', priceCents * MC_PER_CENT), marginPercent, this.costs));
  }

  /** Whether a poll's price pays for at least the minimum data per answer. Returns the minimum price when it doesn't. */
  checkPoll(priceCents: number): number | null {
    const { costs, pollMaxMb, minMbPerPoll } = this.deps.config;
    const mb = Math.min(pollMaxMb, fundedMb(this.received('sponsors', priceCents * MC_PER_CENT), costs.marginPercent, costs));
    return mb >= minMbPerPoll ? null : this.beforeFee('sponsors', minPriceForMbCents(minMbPerPoll, costs.marginPercent, costs));
  }

  /** Data one AdMob rewarded view gives now, sized from the floor BOLT sets in AdMob. */
  admobReward(): number {
    return this.rewardForCpm(this.deps.config.admobFloorEcpmCents, undefined, 'admob');
  }

  /** The lowest prices a campaign can have, at the configured margin. */
  minimumPrices() {
    const { costs, minMbPerMessage } = this.deps.config;
    return {
      cpmCents: this.beforeFee('sponsors', minCpmCents(minMbPerMessage, costs.marginPercent, costs)),
      weekCentsPerGb: this.beforeFee('sponsors', minPriceForMbCents(1000, costs.marginPercent, costs)),
      pollCents: this.beforeFee('sponsors', minPriceForMbCents(this.deps.config.minMbPerPoll, costs.marginPercent, costs)),
      minMbPerMessage,
      minMbPerPoll: this.deps.config.minMbPerPoll,
    };
  }

  /** Whether a message campaign's price pays for at least the minimum data per message. */
  checkCpm(cpmCents: number): number | null {
    const { costs, mbPerMessage, minMbPerMessage } = this.deps.config;
    return messageRewardMb(this.received('sponsors', cpmCents), costs.marginPercent, mbPerMessage, costs) >= minMbPerMessage
      ? null
      : this.beforeFee('sponsors', minCpmCents(minMbPerMessage, costs.marginPercent, costs));
  }

  /** Whether a sponsored week's price pays for its data. Returns the minimum price when it doesn't. */
  checkWeek(weekMb: number, priceCents: number): number | null {
    const { costs } = this.deps.config;
    const min = this.beforeFee('sponsors', minPriceForMbCents(weekMb, costs.marginPercent, costs));
    return priceCents >= min ? null : min;
  }

  /** For the staff dashboard: the last 30 days, and the rules in force. */
  report() {
    const { money, units } = this.ledger();
    const { marginPercent, covered } = coveringMargin(money, this.costs);
    const cents = (mc: number) => Math.round(mc / MC_PER_CENT);
    const revenue = cents(money.revMessages + money.revWeeks + money.revPolls + money.revSurveys + money.revEsim);
    return {
      windowDays: WINDOW_DAYS,
      revenueCents: {
        messages: cents(money.revMessages),
        sponsoredWeeks: cents(money.revWeeks),
        polls: cents(money.revPolls),
        surveys: cents(money.revSurveys),
        esimFees: cents(money.revEsim),
        total: revenue,
      },
      costCents: {
        messageData: cents(money.costMessageData),
        sponsoredWeekData: cents(money.costWeekData),
        pollData: cents(money.costPollData),
        surveyData: cents(money.costSurveyData),
        surveysTakenBack: cents(money.costSurveyReversed),
        welcomeData: cents(money.costWelcome),
        esims: cents(money.costEsim),
        ageChecks: cents(money.costAgeChecks),
        floorData: cents(money.costFloor),
        lineFees: cents(money.costLines),
      },
      units: {
        messagesPaid: units.revMessages,
        weeksJoined: units.revWeeks,
        pollAnswers: units.revPolls,
        mbFromPolls: units.costPollData,
        surveysPaid: units.revSurveys,
        mbFromSurveys: units.costSurveyData,
        mbTakenBack: units.costSurveyReversed,
        mbFromMessages: units.costMessageData,
        mbFromWeeks: units.costWeekData,
        mbFloor: Math.round(units.costFloor / 1000),
        esims: units.costEsim,
        ageChecks: units.costAgeChecks,
      },
      balanceCents: cents(balanceMc(money)),
      configuredMarginPercent: this.costs.marginPercent,
      marginPercent,
      covered,
      rewardAtCpm: [1000, 1500, 2000, 3000].map((cpmCents) => ({ cpmCents, mb: this.rewardForCpm(cpmCents, marginPercent) })),
      admobRewardMb: this.rewardForCpm(this.deps.config.admobFloorEcpmCents, marginPercent, 'admob'),
      advanceFeePercent: this.deps.config.advanceFeePercent,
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
  const welcomeCents = Math.ceil(dataCostMc(config.welcomeBucketMb + config.floorReserveMb, costs) / MC_PER_CENT);
  // A monthly fee per line, if the network charges one: every line has to prepay its first month.
  const lineMonth = costs.lineCentsPerMonth;
  // Every bank check of age a member may start (theirs and a parent's together) is paid from the fee.
  const checks = config.ageCheckCostCents * config.ageCheckMaxTries;
  const esimNet = netOfVatCents(config.esimPriceCents, costs.vatPercent);
  if (esimNet < costs.esimCents + welcomeCents + checks + lineMonth) {
    problems.push(
      `ESIM_PRICE_CENTS (${config.esimPriceCents}, ${esimNet} without VAT) must pay for the eSIM (${costs.esimCents}), the welcome data and 32 kbit/s reserve (${welcomeCents}), ` +
        `${config.ageCheckMaxTries} bank checks of age (${checks})` +
        (lineMonth > 0 ? ` and the first month's line fee (${lineMonth}).` : '.'),
    );
  }
  // A physical SIM: the eSIM price plus delivery, and enough to pay for the card, delivery, data and the first month.
  if (config.physicalSimPriceCents < config.esimPriceCents + config.simDeliveryCostCents) {
    problems.push(
      `PHYSICAL_SIM_PRICE_CENTS (${config.physicalSimPriceCents}) must be at least the eSIM price plus delivery (${config.esimPriceCents} + ${config.simDeliveryCostCents}).`,
    );
  }
  const physicalNet = netOfVatCents(config.physicalSimPriceCents, costs.vatPercent);
  const physicalCost = config.simCardCostCents + config.simDeliveryCostCents + welcomeCents + checks + lineMonth;
  if (physicalNet < physicalCost) {
    problems.push(
      `PHYSICAL_SIM_PRICE_CENTS (${config.physicalSimPriceCents}, ${physicalNet} without VAT) must pay for the card (${config.simCardCostCents}), delivery (${config.simDeliveryCostCents}), the welcome data and reserve (${welcomeCents}), the bank checks of age (${checks})` +
        (lineMonth > 0 ? ` and the first month's line fee (${lineMonth}).` : '.'),
    );
  }
  // Premium isn't part of the free plan, but its data has to be paid for by its price too.
  const premiumDataCents = Math.ceil(dataCostMc(config.premiumDataMb, costs) / MC_PER_CENT);
  const premiumNet = netOfVatCents(config.premiumPriceCents, costs.vatPercent);
  if (premiumNet < premiumDataCents + lineMonth) {
    problems.push(
      `PREMIUM_DATA_MB (${config.premiumDataMb}) costs ${premiumDataCents} cents of data` +
        (lineMonth > 0 ? ` plus a ${lineMonth} line fee` : '') +
        `, more than premium brings in without VAT (${premiumNet}). Lower it, or raise PREMIUM_PRICE_CENTS.`,
    );
  }
  // Under 16 the parent pays the eSIM, and the fee pays for their bank check: a free eSIM would leave neither.
  if (config.minAge < 16 && config.esimPriceCents === 0) {
    problems.push(`MIN_AGE (${config.minAge}) is below 16, so ESIM_PRICE_CENTS must be above 0: the parent pays the eSIM, and the fee pays for their bank check of age.`);
  }
  if (netOfVatCents(config.replacementPriceCents, costs.vatPercent) < costs.esimCents) {
    problems.push(`ESIM_REPLACEMENT_PRICE_CENTS (${config.replacementPriceCents}) must pay for a new eSIM (${costs.esimCents}) without VAT.`);
  }
  if (config.mbPerMessage < config.minMbPerMessage) {
    problems.push(`MB_PER_MESSAGE (${config.mbPerMessage}) is below MIN_MB_PER_MESSAGE (${config.minMbPerMessage}).`);
  }
  if (config.admobAdUnits.length > 0) {
    // What BOLT receives per ad, after the fee for getting AdMob's money early.
    const fee = config.advanceFeePercent.admob;
    const admobMb = messageRewardMb((config.admobFloorEcpmCents * (100 - fee)) / 100, costs.marginPercent, config.mbPerMessage, costs);
    if (admobMb < config.minMbPerMessage) {
      const needed = Math.ceil((minCpmCents(config.minMbPerMessage, costs.marginPercent, costs) * 100) / (100 - fee));
      problems.push(`ADMOB_FLOOR_ECPM_CENTS (${config.admobFloorEcpmCents}) pays for ${admobMb} MB per ad; at least ${needed} is needed for ${config.minMbPerMessage} MB.`);
    }
  }
  return problems;
}
