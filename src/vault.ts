import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

/**
 * Encryption for personal data at rest.
 *
 * Each value is sealed with AES-256-GCM under a fresh 12-byte nonce, with the
 * column name as associated data: a ciphertext copied into another column (or
 * changed by a single bit) fails to open. Values that BOLT must look up, such
 * as phone numbers, also get a blind index: an HMAC-SHA256 under a separate
 * key, so the database can match a number without ever holding it in clear.
 *
 * Ciphertexts start with a key version ("v1."), so keys can be rotated later
 * by adding v2 and re-sealing.
 */
export type Field =
  | 'birth_date'
  | 'consent_ref'
  | 'msisdn'
  | 'activation_code'
  | 'push_token'
  | 'gender'
  | 'country'
  // The PKCE verifier of a bank check in progress (a secret until used).
  | 'age_check_verifier'
  // The child's date of birth as a parent gave it, kept with their bank check until it passes.
  | 'child_birth_date'
  // Blind index only: the bank identity (Signicat's pseudonymous id) behind a member's own check of age.
  | 'bank_identity'
  // Blind index only: a parent's bank identity together with one child's account (different for every child).
  | 'parent_bank_identity';

export interface VaultKeys {
  /** 32 bytes, for AES-256-GCM. */
  encryption: Buffer;
  /** 32 bytes, for blind indexes. Separate from the encryption key. */
  index: Buffer;
}

const VERSION = 'v1';

export class Vault {
  constructor(private readonly keys: VaultKeys) {
    if (keys.encryption.length !== 32 || keys.index.length !== 32) throw new Error('Vault keys must be 32 bytes each');
    if (keys.encryption.equals(keys.index)) throw new Error('The encryption key and the index key must differ');
  }

  /** Decode keys given as base64 (as in DATA_ENCRYPTION_KEY and DATA_INDEX_KEY). */
  static fromBase64(encryption: string, index: string): Vault {
    return new Vault({ encryption: Buffer.from(encryption, 'base64'), index: Buffer.from(index, 'base64') });
  }

  seal(field: Field, plain: string): string;
  seal(field: Field, plain: string | null): string | null;
  seal(field: Field, plain: string | null): string | null {
    if (plain === null) return null;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.encryption, nonce);
    cipher.setAAD(Buffer.from(field));
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return `${VERSION}.${Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url')}`;
  }

  open(field: Field, sealed: string): string;
  open(field: Field, sealed: string | null): string | null;
  open(field: Field, sealed: string | null): string | null {
    if (sealed === null) return null;
    const [version, payload] = sealed.split('.', 2);
    if (version !== VERSION || !payload) throw new Error(`Unknown sealed value format for ${field}`);
    const raw = Buffer.from(payload, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', this.keys.encryption, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(field));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  }

  /** Blind index for exact-match lookups. Same input, same output; not reversible without the key. */
  index(field: Field, value: string): string;
  index(field: Field, value: string | null): string | null;
  index(field: Field, value: string | null): string | null {
    if (value === null) return null;
    return createHmac('sha256', this.keys.index).update(`${field}\u0000${value}`).digest('base64url');
  }
}

/** Fixed keys for development and tests. Never use them for real data. */
export function developmentVault(): Vault {
  return new Vault({ encryption: Buffer.alloc(32, 1), index: Buffer.alloc(32, 2) });
}
