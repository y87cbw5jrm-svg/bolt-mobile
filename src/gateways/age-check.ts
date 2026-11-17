import { createHash, createPublicKey, randomBytes, verify as verifySignature, constants, type JsonWebKey, type KeyObject } from 'node:crypto';
import { isValidDate } from '../core/age.js';

/**
 * Proof of age from a trusted identity provider.
 *
 * BOLT uses the Dutch banks' identification: iDIN, which itsme® is taking over (itsme bought iDIN in December 2025;
 * iDIN closes on 31 December 2027). Both rest on the bank's own identity check under the anti-money-laundering
 * act (Wwft). BOLT connects through Signicat, with OpenID Connect: the member or parent logs in with their bank,
 * and BOLT gets back only what it asked for:
 *
 * - member: their date of birth (it replaces the one they typed);
 * - parent: only whether they are 18 or older.
 *
 * Name, address and other details are never asked for (iDIN), or dropped unread (itsme, whose date of birth comes
 * with the name). The bank identity itself reaches BOLT only as Signicat's pseudonymous `sub`, which BOLT stores
 * as a keyed blind index: enough to stop one bank identity from verifying many BOLT accounts.
 */

export type AgeCheckPurpose = 'member' | 'parent';

export interface AgeCheckStart {
  purpose: AgeCheckPurpose;
  /** Random, single use: ties the bank's answer to this check (CSRF). */
  state: string;
  /** Random, single use: ties the ID token to this check (replay). */
  nonce: string;
  /** PKCE (S256): the token exchange only works with the verifier BOLT kept. */
  codeChallenge: string;
  redirectUri: string;
}

export interface AgeCheckRedeem {
  purpose: AgeCheckPurpose;
  code: string;
  codeVerifier: string;
  nonce: string;
  redirectUri: string;
}

export interface AgeCheckResult {
  /** The provider and its pseudonymous id for the person (stable per person), e.g. "idin:VsQF…". */
  subject: string;
  /** Member checks: the verified date of birth (YYYY-MM-DD). */
  birthDate: string | null;
  /** Parent checks: whether the person is 18 or older. */
  adult: boolean | null;
}

export interface AgeChecker {
  /** 'signicat' is the real check; 'test' is for development and the test server, and refused in production. */
  readonly kind: 'signicat' | 'test';
  authorizeUrl(start: AgeCheckStart): Promise<string>;
  redeem(redeem: AgeCheckRedeem): Promise<AgeCheckResult>;
}

/** The provider answered, but not with a usable proof. The message is for logs, never shown with personal data. */
export class AgeCheckError extends Error {}

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

// ------------------------------------------------------------------ Signicat

export interface SignicatOptions {
  /** The account domain from Signicat's dashboard, e.g. "bolt.sandbox.signicat.com". */
  domain: string;
  clientId: string;
  clientSecret: string;
  /** 'idin' until iDIN closes (itsme also shows up inside it from June 2026), then 'itsme'. */
  idp: 'idin' | 'itsme';
  /** Production refuses ID tokens from Signicat's sandbox. */
  production: boolean;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  jwks_uri: string;
}

const HOUR_MS = 3_600_000;
const TIMEOUT_MS = 10_000;
/** Clock difference tolerated between BOLT and Signicat. */
const SKEW_SEC = 120;

/** What BOLT asks for. iDIN has an age-only scope; itsme gives the date of birth with the name (dropped unread). */
function scopeFor(idp: 'idin' | 'itsme', purpose: AgeCheckPurpose): string {
  if (idp === 'idin') return purpose === 'parent' ? 'openid eighteen-or-older' : 'openid date-of-birth';
  return 'openid profile';
}

export class SignicatAgeChecker implements AgeChecker {
  readonly kind = 'signicat' as const;
  private readonly issuer: string;
  private readonly fetchImpl: typeof fetch;
  private discovery: { at: number; doc: Discovery } | null = null;
  private keys: { at: number; byKid: Map<string, KeyObject> } | null = null;

  constructor(private readonly opts: SignicatOptions) {
    if (!/^[a-z0-9.-]+$/.test(opts.domain)) throw new Error('SIGNICAT_DOMAIN must be a host name, like bolt.sandbox.signicat.com');
    this.issuer = `https://${opts.domain}/auth/open`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async authorizeUrl(s: AgeCheckStart): Promise<string> {
    const d = await this.getDiscovery();
    const params = new URLSearchParams({
      client_id: this.opts.clientId,
      response_type: 'code',
      redirect_uri: s.redirectUri,
      scope: scopeFor(this.opts.idp, s.purpose),
      state: s.state,
      nonce: s.nonce,
      acr_values: `idp:${this.opts.idp}`,
      // Always a fresh bank login: never an earlier session on this browser (a parent's, say).
      prompt: 'login',
      code_challenge: s.codeChallenge,
      code_challenge_method: 'S256',
    });
    return `${d.authorization_endpoint}?${params.toString()}`;
  }

  async redeem(r: AgeCheckRedeem): Promise<AgeCheckResult> {
    const d = await this.getDiscovery();
    const basic = Buffer.from(`${encodeURIComponent(this.opts.clientId)}:${encodeURIComponent(this.opts.clientSecret)}`).toString('base64');
    const tokenRes = await this.call(d.token_endpoint, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: r.code, redirect_uri: r.redirectUri, code_verifier: r.codeVerifier }).toString(),
    });
    const tokens = tokenRes as { id_token?: unknown; access_token?: unknown };
    if (typeof tokens.id_token !== 'string' || typeof tokens.access_token !== 'string') throw new AgeCheckError('token response without tokens');

    const claims = await this.verifyIdToken(tokens.id_token, r.nonce);
    const sub = claims.sub as string;
    // The claims themselves come from UserInfo, over TLS with the access token; its sub must be the ID token's.
    const info = (await this.call(d.userinfo_endpoint, { method: 'GET', headers: { authorization: `Bearer ${tokens.access_token}` } })) as Record<string, unknown>;
    if (info.sub !== sub) throw new AgeCheckError('userinfo is for another subject');

    const birthDate = typeof info.birthdate === 'string' && isValidDate(info.birthdate) ? info.birthdate : null;
    const raw = info.eighteen_or_older;
    const adult = raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null;
    if (r.purpose === 'member' && !birthDate) throw new AgeCheckError('no date of birth in the answer');
    if (r.purpose === 'parent' && adult === null && !birthDate) throw new AgeCheckError('no age in the answer');
    return { subject: `${this.opts.idp}:${sub}`, birthDate, adult };
  }

  /** Signature, issuer, audience, expiry, nonce and identity provider of an ID token. Returns its claims. */
  private async verifyIdToken(token: string, nonce: string): Promise<Record<string, unknown>> {
    const parts = token.split('.');
    if (parts.length !== 3) throw new AgeCheckError('malformed ID token');
    const [h, p, s] = parts as [string, string, string];
    let header: { alg?: string; kid?: string };
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as { alg?: string; kid?: string };
      claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new AgeCheckError('malformed ID token');
    }
    const key = await this.key(header.kid);
    if (!checkSignature(header.alg, `${h}.${p}`, Buffer.from(s, 'base64url'), key)) throw new AgeCheckError('bad ID token signature');

    const nowSec = Math.floor((this.opts.now ? this.opts.now() : new Date()).getTime() / 1000);
    const aud = claims.aud;
    if (claims.iss !== this.issuer) throw new AgeCheckError('ID token from another issuer');
    if (!(aud === this.opts.clientId || (Array.isArray(aud) && aud.includes(this.opts.clientId)))) throw new AgeCheckError('ID token for another client');
    if (typeof claims.exp !== 'number' || claims.exp + SKEW_SEC < nowSec) throw new AgeCheckError('expired ID token');
    if (typeof claims.iat === 'number' && claims.iat - SKEW_SEC > nowSec) throw new AgeCheckError('ID token from the future');
    if (claims.nonce !== nonce) throw new AgeCheckError('ID token for another check');
    if (typeof claims.sub !== 'string' || claims.sub === '') throw new AgeCheckError('ID token without subject');
    if (claims.idp !== undefined && claims.idp !== this.opts.idp) throw new AgeCheckError('ID token from another identity provider');
    // Signicat marks sandbox logins (test bank users). Never accepted for real members.
    if (this.opts.production && claims.sandbox === true) throw new AgeCheckError('sandbox ID token in production');
    return claims;
  }

  private async key(kid: string | undefined): Promise<KeyObject> {
    const fresh = this.keys && Date.now() - this.keys.at < HOUR_MS;
    let found = fresh && kid ? this.keys!.byKid.get(kid) : undefined;
    if (!found) {
      // Unknown key: Signicat may have rotated its keys. Fetch them again (at most once per check).
      const d = await this.getDiscovery();
      const jwks = (await this.call(d.jwks_uri, { method: 'GET' })) as { keys?: (JsonWebKey & { kid?: string; use?: string })[] };
      const byKid = new Map<string, KeyObject>();
      for (const jwk of jwks.keys ?? []) {
        if (jwk.use && jwk.use !== 'sig') continue;
        try {
          byKid.set(jwk.kid ?? '', createPublicKey({ key: jwk, format: 'jwk' }));
        } catch {
          // A key type Node can't read: skip it.
        }
      }
      this.keys = { at: Date.now(), byKid };
      found = kid ? byKid.get(kid) : byKid.size === 1 ? [...byKid.values()][0] : undefined;
    }
    if (!found) throw new AgeCheckError('ID token signed with an unknown key');
    return found;
  }

  private async getDiscovery(): Promise<Discovery> {
    if (this.discovery && Date.now() - this.discovery.at < HOUR_MS) return this.discovery.doc;
    const doc = (await this.call(`${this.issuer}/.well-known/openid-configuration`, { method: 'GET' })) as Partial<Discovery>;
    if (doc.issuer !== this.issuer) throw new AgeCheckError('discovery document for another issuer');
    for (const k of ['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri'] as const) {
      const v = doc[k];
      // Every endpoint on Signicat's own host, over HTTPS.
      if (typeof v !== 'string' || !v.startsWith(`https://${this.opts.domain}/`)) throw new AgeCheckError(`discovery: bad ${k}`);
    }
    this.discovery = { at: Date.now(), doc: doc as Discovery };
    return this.discovery.doc;
  }

  private async call(url: string, init: RequestInit): Promise<unknown> {
    const res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      const err = body && typeof body === 'object' && 'error' in body ? String((body as { error: unknown }).error) : `HTTP ${res.status}`;
      throw new AgeCheckError(`Signicat refused: ${err}`);
    }
    if (body === null || typeof body !== 'object') throw new AgeCheckError('Signicat answered without JSON');
    return body;
  }
}

function checkSignature(alg: string | undefined, signed: string, sig: Buffer, key: KeyObject): boolean {
  const data = Buffer.from(signed);
  // The algorithm has to fit the key: an RSA key only for RS256/PS256, an EC key only for ES256.
  const type = key.asymmetricKeyType;
  if ((alg === 'RS256' || alg === 'PS256') && type !== 'rsa') return false;
  if (alg === 'ES256' && type !== 'ec') return false;
  switch (alg) {
    case 'RS256':
      return verifySignature('sha256', data, key, sig);
    case 'PS256':
      return verifySignature('sha256', data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, sig);
    case 'ES256':
      return verifySignature('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig);
    default:
      // Never "none", never HMAC with a public key.
      return false;
  }
}

// ---------------------------------------------------------------------- test

/**
 * For development and the test server only: a form where the tester picks the answer the bank would give. It is
 * labelled as a test on every screen, and the server refuses to start in production with it. It still runs the
 * whole flow (state, PKCE, single-use codes), so everything around the real check is exercised.
 */
export class TestAgeChecker implements AgeChecker {
  readonly kind = 'test' as const;
  private readonly pending = new Map<string, { challenge: string; purpose: AgeCheckPurpose }>();
  private readonly codes = new Map<string, { challenge: string; purpose: AgeCheckPurpose; result: AgeCheckResult }>();

  constructor(private readonly baseUrl: string) {}

  async authorizeUrl(s: AgeCheckStart): Promise<string> {
    this.pending.set(s.state, { challenge: s.codeChallenge, purpose: s.purpose });
    return `${this.baseUrl}/age-check/test?${new URLSearchParams({ state: s.state, purpose: s.purpose }).toString()}`;
  }

  /** The tester's answer on the test page. Returns the callback URL, like a bank redirect would. */
  answer(state: string, answer: { birthDate?: string; adult?: boolean; person?: string }, redirectUri: string): string {
    const p = this.pending.get(state);
    if (!p) return `${redirectUri}?${new URLSearchParams({ state, error: 'invalid_request' }).toString()}`;
    this.pending.delete(state);
    const code = randomToken();
    const birthDate = answer.birthDate && isValidDate(answer.birthDate) ? answer.birthDate : null;
    this.codes.set(code, {
      challenge: p.challenge,
      purpose: p.purpose,
      result: { subject: `test:${answer.person || randomToken()}`, birthDate, adult: p.purpose === 'parent' ? (answer.adult ?? null) : null },
    });
    return `${redirectUri}?${new URLSearchParams({ state, code }).toString()}`;
  }

  async redeem(r: AgeCheckRedeem): Promise<AgeCheckResult> {
    const c = this.codes.get(r.code);
    this.codes.delete(r.code);
    if (!c || c.purpose !== r.purpose || pkceChallenge(r.codeVerifier) !== c.challenge) throw new AgeCheckError('unknown or reused code');
    if (r.purpose === 'member' && !c.result.birthDate) throw new AgeCheckError('no date of birth in the answer');
    return c.result;
  }
}
