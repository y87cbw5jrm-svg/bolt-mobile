import type { Profile } from '../core/policy.js';

/**
 * What BOLT needs from its MVNE (the platform that runs the core network,
 * charging and eSIM server on top of the host network). Each MVNE has its own
 * API; an adapter per MVNE implements this interface.
 */
export interface NetworkGateway {
  /**
   * Order a consumer eSIM profile (GSMA SGP.22) with a phone number. Returns the
   * ICCID, the number (E.164) and the LPA activation code for the QR. Must be
   * idempotent by member.
   */
  provisionEsim(memberId: string): Promise<{ simId: string; msisdn: string; activationCode: string }>;
  /** Switch the SIM's speed profile. Must be idempotent. */
  setProfile(simId: string, profile: Profile): Promise<void>;
  /** Add data to the SIM's bucket. Must be idempotent by key: the same key never credits twice. */
  creditBucket(simId: string, mb: number, idempotencyKey: string): Promise<void>;
  /** Send a service text to the SIM. */
  sendServiceSms(simId: string, text: string): Promise<void>;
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
  readonly sms: { simId: string; text: string }[] = [];
  /** Every profile ever applied, in order, per SIM. */
  readonly profileHistory: { simId: string; profile: Profile }[] = [];
  /** Set to true to simulate an MVNE outage. */
  down = false;
  readonly provisioned = new Map<string, { simId: string; msisdn: string; activationCode: string }>();
  private readonly appliedKeys = new Set<string>();
  private seq: number;

  /** `firstNumber`: where SIM and phone numbers start. The development server picks a random start, so a restart keeps a saved database's numbers unique. */
  constructor(opts: { firstNumber?: number } = {}) {
    this.seq = opts.firstNumber ?? 0;
  }

  async provisionEsim(memberId: string) {
    this.check();
    const existing = this.provisioned.get(memberId);
    if (existing) return existing;
    this.seq += 1;
    // 89 = telecom, 31 = Netherlands
    const esim = {
      simId: `8931${String(this.seq).padStart(15, '0')}`,
      msisdn: `+3161${String(this.seq).padStart(7, '0')}`,
      activationCode: `LPA:1$smdp.example.invalid$${memberId.toUpperCase()}`,
    };
    this.provisioned.set(memberId, esim);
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

  async sendServiceSms(simId: string, text: string) {
    this.check();
    this.sms.push({ simId, text });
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
