import type { Profile } from '../core/policy.js';

/**
 * What BOLT needs from its MVNE (the platform that runs the core network,
 * charging and eSIM server on top of the host network). Each MVNE has its own
 * API; an adapter per MVNE implements this interface.
 */
export interface NetworkGateway {
  /**
   * Order a consumer eSIM profile (GSMA SGP.22). Returns the ICCID, the phone number
   * (E.164) if the network gives the eSIM one, and the LPA activation code for the QR.
   * BOLT is data only, so it has no use for a number: ask the MVNE for data-only
   * profiles without one where it offers them (null here), and BOLT stores nothing.
   * Must be idempotent by `lineKey`: the member id for their first line, and a new key
   * for a line after one was closed (BOLT adds when it was closed).
   */
  provisionEsim(lineKey: string): Promise<{ simId: string; msisdn: string | null; activationCode: string }>;
  /** Switch the SIM's speed profile. Must be idempotent. */
  setProfile(simId: string, profile: Profile): Promise<void>;
  /** Add data to the SIM's bucket. Must be idempotent by key: the same key never credits twice. */
  creditBucket(simId: string, mb: number, idempotencyKey: string): Promise<void>;
  /**
   * Issue a new eSIM profile for the same line (same number, same data balance).
   * The old profile stops working. Must be idempotent by the old SIM.
   */
  replaceEsim(simId: string): Promise<{ simId: string; activationCode: string }>;
  /** End the line for good: the eSIM stops working and the number is released. Must be idempotent. */
  terminateLine(simId: string): Promise<void>;
}

/** In-memory network for development and tests. */
export class FakeNetwork implements NetworkGateway {
  readonly profiles = new Map<string, Profile>();
  readonly buckets = new Map<string, number>();
  /** Every profile ever applied, in order, per SIM. */
  readonly profileHistory: { simId: string; profile: Profile }[] = [];
  /** Set to true to simulate an MVNE outage. */
  down = false;
  readonly provisioned = new Map<string, { simId: string; msisdn: string | null; activationCode: string }>();
  /** Whether new eSIMs get a phone number. Off: data-only eSIMs without one. */
  numbers = true;
  private readonly appliedKeys = new Set<string>();
  private seq: number;

  /** `firstNumber`: where SIM and phone numbers start. The development server picks a random start, so a restart keeps a saved database's numbers unique. */
  constructor(opts: { firstNumber?: number } = {}) {
    this.seq = opts.firstNumber ?? 0;
  }

  async provisionEsim(lineKey: string) {
    this.check();
    const existing = this.provisioned.get(lineKey);
    if (existing) return existing;
    const memberId = lineKey.split(':')[0]!;
    this.seq += 1;
    // 89 = telecom, 31 = Netherlands
    const esim = {
      simId: `8931${String(this.seq).padStart(15, '0')}`,
      msisdn: this.numbers ? `+3161${String(this.seq).padStart(7, '0')}` : null,
      activationCode: `LPA:1$smdp.example.invalid$${memberId.toUpperCase()}`,
    };
    this.provisioned.set(lineKey, esim);
    return esim;
  }

  async setProfile(simId: string, profile: Profile) {
    this.check();
    this.profiles.set(simId, profile);
    this.profileHistory.push({ simId, profile });
  }

  async creditBucket(simId: string, mb: number, idempotencyKey: string) {
    this.check();
    if (this.appliedKeys.has(idempotencyKey)) return;
    this.appliedKeys.add(idempotencyKey);
    this.buckets.set(simId, (this.buckets.get(simId) ?? 0) + mb);
  }


  readonly terminated = new Set<string>();
  readonly replaced = new Map<string, { simId: string; activationCode: string }>();

  async replaceEsim(oldSimId: string) {
    this.check();
    const done = this.replaced.get(oldSimId);
    if (done) return done;
    this.seq += 1;
    const next = { simId: `8931${String(this.seq).padStart(15, '0')}`, activationCode: `LPA:1$smdp.example.invalid$NEW-${this.seq}` };
    this.replaced.set(oldSimId, next);
    // Same line: the data balance and speed move to the new profile; the old one stops.
    const bucket = this.buckets.get(oldSimId);
    if (bucket !== undefined) this.buckets.set(next.simId, bucket);
    this.buckets.delete(oldSimId);
    this.profiles.delete(oldSimId);
    this.terminated.add(oldSimId);
    return next;
  }

  async terminateLine(simId: string) {
    this.check();
    this.terminated.add(simId);
    this.profiles.delete(simId);
  }

  private check() {
    if (this.down) throw new Error('MVNE unavailable');
  }
}
