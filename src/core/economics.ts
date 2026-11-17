/**
 * The free plan must pay for itself from what sponsors and members pay, without
 * counting premium. These are the rules, as pure functions.
 *
 * Money here is in millicents (1/1000 of a cent) so data costs of a fraction of
 * a cent per MB add up exactly. 1 MB at N cents per GB costs N millicents, and
 * one view at a price of N cents per 1,000 views earns N millicents.
 */

export interface CostModel {
  /** What the network charges per GB (1,000 MB) of data, in cents. */
  dataCentsPerGb: number;
  /** What one eSIM profile costs, in cents. */
  esimCents: number;
  /** What the network charges per line per month, in cents. 0 when it charges only for data. */
  lineCentsPerMonth: number;
  /** VAT included in member prices, in percent. Sponsors are invoiced without VAT. */
  vatPercent: number;
  /**
   * Share of every sponsor euro BOLT keeps back, in percent, for the costs no
   * single action pays for: line fees, eSIMs beyond their fee, and data used at
   * 32 kbit/s past the reserve that members haven't paid back yet. The rest buys the member's
   * data. Raised automatically when those costs need more.
   */
  marginPercent: number;
}

/** The margin never goes above this: members always get data for watching. */
export const MAX_MARGIN_PERCENT = 90;

export const MC_PER_CENT = 1000;

/** What `mb` of data costs, in millicents. */
export const dataCostMc = (mb: number, costs: CostModel): number => mb * costs.dataCentsPerGb;

/** What `kb` of data costs, in millicents (1 MB = 1,000 kB). */
export const kbCostMc = (kb: number, costs: CostModel): number => (kb * costs.dataCentsPerGb) / 1000;

/** A member price without its VAT, in cents (rounded down: never overstate what BOLT keeps). */
export const netOfVatCents = (cents: number, vatPercent: number): number => Math.floor((cents * 100) / (100 + vatPercent));

/** How much data a payment may buy once the margin is kept back. */
export function fundedMb(revenueMc: number, marginPercent: number, costs: CostModel): number {
  if (revenueMc <= 0) return 0;
  if (costs.dataCentsPerGb <= 0) return Number.MAX_SAFE_INTEGER;
  return Math.floor((revenueMc * (100 - marginPercent)) / (100 * costs.dataCentsPerGb));
}


/**
 * Data for one finished message: what the sponsor's price per 1,000 views pays
 * for after the margin, and never more than the cap.
 */
export function messageRewardMb(cpmCents: number, marginPercent: number, capMb: number, costs: CostModel): number {
  return Math.min(capMb, fundedMb(cpmCents, marginPercent, costs));
}

/** The lowest price per 1,000 views, in cents, that pays for `mb` of data per message. */
export function minCpmCents(mb: number, marginPercent: number, costs: CostModel): number {
  return Math.ceil((mb * costs.dataCentsPerGb * 100) / (100 - marginPercent));
}

/** The lowest price per member, in cents, that pays for a sponsored week of `mb`. */
export function minPriceForMbCents(mb: number, marginPercent: number, costs: CostModel): number {
  return Math.ceil((dataCostMc(mb, costs) * 100) / (100 - marginPercent) / MC_PER_CENT);
}

/** Free-plan money over a period, in millicents. Premium money and premium costs are not in it. */
export interface FreeLedger {
  /** Sponsors paying for messages: direct campaigns and the ad network. */
  revMessages: number;
  /** Sponsors paying for sponsored weeks. */
  revWeeks: number;
  /** Sponsors paying for poll answers. */
  revPolls: number;
  /** What the survey network paid for surveys members finished, less what it took back. */
  revSurveys: number;
  /** eSIM fees members paid, without VAT. */
  revEsim: number;
  /** Data members earned from messages. */
  costMessageData: number;
  /** Data given with sponsored weeks. */
  costWeekData: number;
  /** Data members earned by answering polls. */
  costPollData: number;
  /** Data members earned from surveys the network still pays for. */
  costSurveyData: number;
  /** Data given for surveys the network took back, less what members paid back from data they earned since. */
  costSurveyReversed: number;
  /** The welcome data and 32 kbit/s reserve that come with a new eSIM. */
  costWelcome: number;
  /** eSIM profiles, new and replacement. */
  costEsim: number;
  /** Bank checks of age (members 16 and over, and parents), paid from the eSIM fee. */
  costAgeChecks: number;
  /** Data used at 32 kbit/s past the reserve, less what members have paid back from data they earned since. */
  costFloor: number;
  /** Monthly line fees for free lines, if the network charges them. */
  costLines: number;
}

export const EMPTY_LEDGER: FreeLedger = {
  revMessages: 0,
  revWeeks: 0,
  revPolls: 0,
  revSurveys: 0,
  revEsim: 0,
  costMessageData: 0,
  costWeekData: 0,
  costPollData: 0,
  costSurveyData: 0,
  costSurveyReversed: 0,
  costWelcome: 0,
  costEsim: 0,
  costAgeChecks: 0,
  costFloor: 0,
  costLines: 0,
};

/** Costs no single message or sponsored week pays for, after the eSIM fees: what the margin has to cover. */
export function sharedCostsMc(l: FreeLedger): number {
  return l.costFloor + l.costLines + l.costEsim + l.costAgeChecks + l.costWelcome + l.costSurveyReversed - l.revEsim;
}

/**
 * The margin that keeps the free plan covered.
 *
 * Messages, polls and surveys may spend (100 - margin)% of what they earn on data, and sponsored
 * weeks were priced with the configured margin. What both keep back has to
 * cover the shared costs; if the configured margin doesn't, messages keep back
 * more, so each message gives less data until it does. `covered` is false when
 * even the maximum margin isn't enough: then prices or costs have to change.
 */
export function coveringMargin(l: FreeLedger, costs: CostModel): { marginPercent: number; covered: boolean } {
  const configured = costs.marginPercent;
  const fromWeeks = (l.revWeeks * configured) / 100;
  const rest = sharedCostsMc(l) - fromWeeks;
  // Messages, polls and surveys are sized at the margin in force, so they're what it can adjust.
  const adjustable = l.revMessages + l.revPolls + l.revSurveys;
  if (rest <= (adjustable * configured) / 100) return { marginPercent: configured, covered: true };
  if (adjustable <= 0) return { marginPercent: MAX_MARGIN_PERCENT, covered: false };
  const needed = Math.ceil((100 * rest) / adjustable);
  return { marginPercent: Math.min(MAX_MARGIN_PERCENT, Math.max(configured, needed)), covered: needed <= MAX_MARGIN_PERCENT };
}

/** Revenue minus costs, in millicents. Negative means the free plan cost more than it brought in. */
export function balanceMc(l: FreeLedger): number {
  return (
    l.revMessages +
    l.revWeeks +
    l.revPolls +
    l.revSurveys +
    l.revEsim -
    (l.costMessageData +
      l.costWeekData +
      l.costPollData +
      l.costSurveyData +
      l.costSurveyReversed +
      l.costWelcome +
      l.costEsim +
      l.costAgeChecks +
      l.costFloor +
      l.costLines)
  );
}
