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
   * the floor speed that members haven't paid back yet. Raised automatically
   * when those costs need more.
   */
  marginPercent: number;
  /**
   * Share of every sponsor euro, in percent, that buys fallback data (128 kbit/s)
   * for the member who earned it. What's left after the margin and this share
   * buys their full data.
   */
  fallbackPercent: number;
}

/**
 * The margin and the fallback share together never go above this: members always
 * get data for watching.
 */
export const MAX_MARGIN_PERCENT = 90;

/** The highest margin in force: what's left of MAX_MARGIN_PERCENT after the fallback share. */
export const maxMargin = (costs: CostModel): number => MAX_MARGIN_PERCENT - costs.fallbackPercent;

/** Share of a sponsor payment, in percent, that buys the member's data at full speed. */
const dataShare = (marginPercent: number, costs: CostModel): number => 100 - marginPercent - costs.fallbackPercent;

export const MC_PER_CENT = 1000;

/** What `mb` of data costs, in millicents. */
export const dataCostMc = (mb: number, costs: CostModel): number => mb * costs.dataCentsPerGb;

/** A member price without its VAT, in cents (rounded down: never overstate what BOLT keeps). */
export const netOfVatCents = (cents: number, vatPercent: number): number => Math.floor((cents * 100) / (100 + vatPercent));

/** How much data a payment may buy once the margin and the fallback share are kept back. */
export function fundedMb(revenueMc: number, marginPercent: number, costs: CostModel): number {
  if (revenueMc <= 0) return 0;
  if (costs.dataCentsPerGb <= 0) return Number.MAX_SAFE_INTEGER;
  return Math.floor((revenueMc * dataShare(marginPercent, costs)) / (100 * costs.dataCentsPerGb));
}

/**
 * Fallback data a payment buys for the member who earned it, in kB (1 MB = 1,000 kB):
 * kB because one ad's share is often less than a megabyte.
 */
export function fallbackKb(revenueMc: number, costs: CostModel): number {
  if (revenueMc <= 0 || costs.fallbackPercent <= 0) return 0;
  if (costs.dataCentsPerGb <= 0) return Number.MAX_SAFE_INTEGER;
  return Math.floor((revenueMc * costs.fallbackPercent * 1000) / (100 * costs.dataCentsPerGb));
}

/** What `kb` of data costs, in millicents. */
export const kbCostMc = (kb: number, costs: CostModel): number => (kb * costs.dataCentsPerGb) / 1000;

/**
 * Data for one finished message: what the sponsor's price per 1,000 views pays
 * for after the margin, and never more than the cap.
 */
export function messageRewardMb(cpmCents: number, marginPercent: number, capMb: number, costs: CostModel): number {
  return Math.min(capMb, fundedMb(cpmCents, marginPercent, costs));
}

/** The lowest price per 1,000 views, in cents, that pays for `mb` of data per message. */
export function minCpmCents(mb: number, marginPercent: number, costs: CostModel): number {
  return Math.ceil((mb * costs.dataCentsPerGb * 100) / dataShare(marginPercent, costs));
}

/** The lowest price per member, in cents, that pays for a sponsored month of `mb`. */
export function minMonthPriceCents(mb: number, marginPercent: number, costs: CostModel): number {
  return Math.ceil((dataCostMc(mb, costs) * 100) / dataShare(marginPercent, costs) / MC_PER_CENT);
}

/** Free-plan money over a period, in millicents. Premium money and premium costs are not in it. */
export interface FreeLedger {
  /** Sponsors paying for messages: direct campaigns and the ad network. */
  revMessages: number;
  /** Sponsors paying for sponsored months. */
  revMonths: number;
  /** Sponsors paying for poll answers. */
  revPolls: number;
  /** eSIM fees members paid, without VAT. */
  revEsim: number;
  /** Data members earned from messages. */
  costMessageData: number;
  /** Data given with sponsored months. */
  costMonthData: number;
  /** Data members earned by answering polls. */
  costPollData: number;
  /** The welcome data (and starting fallback budget) that comes with a new eSIM. */
  costWelcome: number;
  /** Fallback data members earned with their share of sponsor payments. */
  costFallback: number;
  /** eSIM profiles, new and replacement. */
  costEsim: number;
  /** Data used at the floor speed beyond members' fallback budgets, less what they've paid back since. */
  costFloor: number;
  /** Monthly line fees for free lines, if the network charges them. */
  costLines: number;
}

export const EMPTY_LEDGER: FreeLedger = {
  revMessages: 0,
  revMonths: 0,
  revPolls: 0,
  revEsim: 0,
  costMessageData: 0,
  costMonthData: 0,
  costPollData: 0,
  costWelcome: 0,
  costFallback: 0,
  costEsim: 0,
  costFloor: 0,
  costLines: 0,
};

/** Costs no single message or month pays for, after the eSIM fees: what the margin has to cover. */
export function sharedCostsMc(l: FreeLedger): number {
  return l.costFloor + l.costLines + l.costEsim + l.costWelcome - l.revEsim;
}

/**
 * The margin that keeps the free plan covered.
 *
 * Messages and polls may spend (100 - margin)% of what they earn on data, and sponsored
 * months were priced with the configured margin. What both keep back has to
 * cover the shared costs; if the configured margin doesn't, messages keep back
 * more, so each message gives less data until it does. `covered` is false when
 * even the maximum margin isn't enough: then prices or costs have to change.
 */
export function coveringMargin(l: FreeLedger, costs: CostModel): { marginPercent: number; covered: boolean } {
  const configured = costs.marginPercent;
  const fromMonths = (l.revMonths * configured) / 100;
  const rest = sharedCostsMc(l) - fromMonths;
  // Messages and polls are sized at the margin in force, so they're what it can adjust.
  const adjustable = l.revMessages + l.revPolls;
  if (rest <= (adjustable * configured) / 100) return { marginPercent: configured, covered: true };
  const most = maxMargin(costs);
  if (adjustable <= 0) return { marginPercent: most, covered: false };
  const needed = Math.ceil((100 * rest) / adjustable);
  return { marginPercent: Math.min(most, Math.max(configured, needed)), covered: needed <= most };
}

/** Revenue minus costs, in millicents. Negative means the free plan cost more than it brought in. */
export function balanceMc(l: FreeLedger): number {
  return (
    l.revMessages +
    l.revMonths +
    l.revPolls +
    l.revEsim -
    (l.costMessageData + l.costMonthData + l.costPollData + l.costWelcome + l.costFallback + l.costEsim + l.costFloor + l.costLines)
  );
}
