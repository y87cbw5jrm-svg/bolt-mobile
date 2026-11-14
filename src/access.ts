import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Config } from './config.js';
import { hashToken, newId } from './core/tokens.js';
import { BoltError as AccessError } from './errors.js';


const CHALLENGE_TTL_MS = 5 * 60_000;
/** Crockford base32: no I, L, O or U, so codes are easy to read back and type. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A new recovery code: 20 characters (100 bits) in groups of five, e.g. "7KQ2M-XW4PD-9H3TB-RC8NV". */
export function newRecoveryCode(): string {
  const bytes = randomBytes(20);
  const chars = [...bytes].map((b) => ALPHABET[b & 31]).join('');
  return chars.match(/.{5}/g)!.join('-');
}

/** Read a typed recovery code the forgiving way: any case, any separators, O for 0 and I or L for 1. */
export function normalizeRecoveryCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/[^0-9A-Z]/g, '');
}

const recoveryHash = (code: string) => hashToken(`recovery:${normalizeRecoveryCode(code)}`);

const b64url = {
  encode: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url'),
  decode: (text: string) => new Uint8Array(Buffer.from(text, 'base64url')),
};

/**
 * How members get back into their account without text messages.
 *
 * - **Passkeys**: the phone's own sign-in (Face ID, fingerprint or PIN), kept by Apple or Google and
 *   synced to a new phone on the same account. BOLT keeps only the public key.
 * - **A recovery code**, shown once at sign-up and stored only as a hash. Using it gives a new one.
 *
 * Neither needs a phone number or an email address, and nothing here costs anything to send.
 */
export class Access {
  constructor(
    private readonly deps: {
      db: DatabaseSync;
      config: Config;
      now: () => Date;
      /** Start a new session for a member (logging out the old one) and say what they see. */
      startSession: (memberId: string, reason: 'passkey' | 'recovery_code') => { token: string };
      status: (memberId: string) => unknown;
      memberExists: (memberId: string) => boolean;
      logEvent: (memberId: string, type: string, detail: unknown) => void;
    },
  ) {}

  private get db() {
    return this.deps.db;
  }

  // -------------------------------------------------------------- recovery code

  /** Give a member a new recovery code. The old one stops working. Shown once: only its hash is kept. */
  newRecoveryCode(memberId: string): { recoveryCode: string } {
    const code = newRecoveryCode();
    this.db.prepare('UPDATE members SET recovery_code_hash = ? WHERE id = ?').run(recoveryHash(code), memberId);
    return { recoveryCode: code };
  }

  /** Log in with a recovery code. It's used up: the member gets a new one to keep. */
  loginWithRecoveryCode(code: string) {
    const row = this.db
      .prepare('SELECT id FROM members WHERE recovery_code_hash = ? AND deleted_at IS NULL')
      .get(recoveryHash(code)) as { id: string } | undefined;
    if (!row) throw new AccessError('bad_recovery_code', 400, "That recovery code isn't right.");
    const { recoveryCode } = this.newRecoveryCode(row.id);
    const { token } = this.deps.startSession(row.id, 'recovery_code');
    return { memberId: row.id, token, recoveryCode, status: this.deps.status(row.id) };
  }

  // ------------------------------------------------------------------- passkeys

  /** Options for the phone to create a passkey for this member. */
  async registrationOptions(memberId: string) {
    const { passkeyRpId, passkeyRpName } = this.deps.config;
    const existing = this.passkeysOf(memberId);
    const options = await generateRegistrationOptions({
      rpName: passkeyRpName,
      rpID: passkeyRpId,
      // No userID: the library makes a random one, so Apple's or Google's passkey store never holds the
      // member id. Logins find the account by the passkey's own id. No name, number or email either.
      userName: `BOLT ${memberId.slice(-6)}`,
      userDisplayName: 'BOLT mobile',
      attestationType: 'none',
      excludeCredentials: existing.map((p) => ({ id: p.id, transports: p.transports ? (JSON.parse(p.transports) as string[]) : undefined })),
      // A passkey the phone keeps and can find by itself, so logging in needs no username.
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    return { challengeId: this.saveChallenge('register', memberId, options.challenge), options };
  }

  /** Check the phone's answer and keep the new passkey's public key. */
  async registerPasskey(memberId: string, challengeId: string, response: RegistrationResponseJSON) {
    const challenge = this.useChallenge(challengeId, 'register', memberId);
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.deps.config.passkeyOrigins,
        expectedRPID: this.deps.config.passkeyRpId,
        requireUserVerification: true,
      });
    } catch (err) {
      throw new AccessError('passkey_rejected', 400, `That passkey couldn't be added: ${(err as Error).message}`);
    }
    if (!verification.verified) throw new AccessError('passkey_rejected', 400, "That passkey couldn't be added.");
    const { credential } = verification.registrationInfo;
    this.db
      .prepare('INSERT INTO passkeys (id, member_id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(credential.id, memberId, b64url.encode(credential.publicKey), credential.counter, JSON.stringify(credential.transports ?? []), this.deps.now().toISOString());
    this.deps.logEvent(memberId, 'passkey.added', {});
    return { passkeys: this.passkeysOf(memberId).length, status: this.deps.status(memberId) };
  }

  /** Options to log in with any passkey this phone has for BOLT. */
  async loginOptions() {
    const options = await generateAuthenticationOptions({ rpID: this.deps.config.passkeyRpId, userVerification: 'required' });
    return { challengeId: this.saveChallenge('login', null, options.challenge), options };
  }

  /** Check a passkey login. The new session replaces the old one, so a lost phone is logged out. */
  async loginWithPasskey(challengeId: string, response: AuthenticationResponseJSON) {
    const challenge = this.useChallenge(challengeId, 'login', null);
    const passkey = this.db
      .prepare('SELECT p.* FROM passkeys p JOIN members m ON m.id = p.member_id WHERE p.id = ? AND m.deleted_at IS NULL')
      .get(response.id) as PasskeyRow | undefined;
    if (!passkey) throw new AccessError('unknown_passkey', 400, "This passkey isn't linked to a BOLT account.");
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.deps.config.passkeyOrigins,
        expectedRPID: this.deps.config.passkeyRpId,
        credential: {
          id: passkey.id,
          publicKey: b64url.decode(passkey.public_key),
          counter: passkey.counter,
          transports: passkey.transports ? (JSON.parse(passkey.transports) as string[]) : undefined,
        },
        requireUserVerification: true,
      });
    } catch (err) {
      throw new AccessError('passkey_rejected', 400, `That passkey didn't work: ${(err as Error).message}`);
    }
    if (!verification.verified) throw new AccessError('passkey_rejected', 400, "That passkey didn't work.");
    this.db
      .prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?')
      .run(verification.authenticationInfo.newCounter, this.deps.now().toISOString(), passkey.id);
    const { token } = this.deps.startSession(passkey.member_id, 'passkey');
    return { memberId: passkey.member_id, token, status: this.deps.status(passkey.member_id) };
  }

  /** How many passkeys a member has; for their status. */
  passkeyCount(memberId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE member_id = ?').get(memberId) as { n: number }).n;
  }

  private passkeysOf(memberId: string): PasskeyRow[] {
    return this.db.prepare('SELECT * FROM passkeys WHERE member_id = ?').all(memberId) as unknown as PasskeyRow[];
  }

  private saveChallenge(purpose: 'register' | 'login', memberId: string | null, challenge: string): string {
    const id = newId('pkc');
    const now = this.deps.now();
    this.db
      .prepare('INSERT INTO passkey_challenges (id, purpose, member_id, challenge, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, purpose, memberId, challenge, now.toISOString(), new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString());
    return id;
  }

  /** A challenge works once, for a few minutes, for the purpose (and member) it was made for. */
  private useChallenge(id: string, purpose: 'register' | 'login', memberId: string | null): string {
    const row = this.db.prepare('SELECT * FROM passkey_challenges WHERE id = ? AND purpose = ?').get(id, purpose) as
      | { member_id: string | null; challenge: string; expires_at: string; used_at: string | null }
      | undefined;
    if (!row || row.used_at || row.member_id !== memberId) throw new AccessError('bad_challenge', 400, 'Start again.');
    if (Date.parse(row.expires_at) < this.deps.now().getTime()) throw new AccessError('challenge_expired', 410, 'That took too long. Start again.');
    const used = this.db.prepare('UPDATE passkey_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL').run(this.deps.now().toISOString(), id);
    if (Number(used.changes) !== 1) throw new AccessError('bad_challenge', 400, 'Start again.');
    return row.challenge;
  }
}

interface PasskeyRow {
  id: string;
  member_id: string;
  public_key: string;
  counter: number;
  transports: string | null;
  created_at: string;
  last_used_at: string | null;
}
