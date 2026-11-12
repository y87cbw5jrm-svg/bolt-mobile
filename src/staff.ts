import type { DatabaseSync } from 'node:sqlite';
import { BoltError } from './bolt.js';
import { hashToken, newId, newToken } from './core/tokens.js';

/**
 * BOLT staff: one login per person, and an audit log of what each person did
 * with member data or money. Accounts are created on the server with
 * `npm run staff -- add "Name"`, never from the console itself, so a stolen
 * staff token can't be used to make more of them.
 */
export interface StaffMember {
  id: string;
  name: string;
}

export class StaffAccounts {
  constructor(private readonly deps: { db: DatabaseSync; now?: () => Date }) {}

  private get db() {
    return this.deps.db;
  }

  /** The token is returned once; only its hash is kept. */
  create(name: string): StaffMember & { token: string } {
    const id = newId('stf');
    const token = `stk_${newToken()}`;
    this.db
      .prepare('INSERT INTO staff_accounts (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(id, name.trim(), hashToken(token), this.now().toISOString());
    return { id, name: name.trim(), token };
  }

  list() {
    return (
      this.db.prepare('SELECT id, name, created_at, disabled_at FROM staff_accounts ORDER BY name').all() as {
        id: string;
        name: string;
        created_at: string;
        disabled_at: string | null;
      }[]
    ).map((s) => ({ id: s.id, name: s.name, createdAt: s.created_at, disabled: s.disabled_at !== null }));
  }

  disable(id: string) {
    const changed = this.db.prepare('UPDATE staff_accounts SET disabled_at = ? WHERE id = ? AND disabled_at IS NULL').run(this.now().toISOString(), id);
    if (Number(changed.changes) !== 1) throw new BoltError('unknown_staff', 404, 'Staff account not found or already disabled.');
  }

  authenticate(token: string): StaffMember | null {
    const row = this.db.prepare('SELECT id, name FROM staff_accounts WHERE token_hash = ? AND disabled_at IS NULL').get(hashToken(token)) as
      | StaffMember
      | undefined;
    return row ?? null;
  }

  /** Record who did what. Targets are ids, never phone numbers or other personal details. */
  record(who: StaffMember, action: string, target: string | null = null) {
    this.db
      .prepare('INSERT INTO staff_audit (staff_id, staff_name, action, target, at) VALUES (?, ?, ?, ?, ?)')
      .run(who.id, who.name, action, target, this.now().toISOString());
  }

  recent(limit = 200) {
    return this.db
      .prepare('SELECT staff_name AS staff, action, target, at FROM staff_audit ORDER BY id DESC LIMIT ?')
      .all(limit) as { staff: string; action: string; target: string | null; at: string }[];
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }
}
