import type { DatabaseSync } from 'node:sqlite';
import { BoltError, type Bolt } from './bolt.js';
import { newToken } from './core/tokens.js';
import { transaction } from './db.js';
import type { NetworkGateway } from './gateways/network.js';
import type { PaymentProvider } from './gateways/payments.js';
import type { Vault } from './vault.js';

/**
 * The member's GDPR rights and BOLT's retention rules.
 *
 * - Access: a member can download everything BOLT holds about them.
 * - Erasure: a member can delete their account. Their line ends, premium is
 *   cancelled and personal data is erased. Payment records stay, under an
 *   anonymous id, for the 7 years Dutch tax rules require.
 * - Retention: data nobody needs any more is removed on a schedule.
 */
export const RETENTION = {
  /** One-time passkey challenges (they expire after five minutes anyway) and AdMob tickets (after an hour). */
  challengeDays: 1,
  /** Sign-ups that never paid for an eSIM. */
  abandonedSignupDays: 30,
  /**
   * Which member watched which message, and which brand sponsored whose week (used to check completions, rotate
   * messages and offer each campaign once), counted from the view or from the week's end. Sponsor counts are separate and stay.
   */
  viewDays: 90,
  /** The per-member history used for support. */
  eventDays: 90,
  /**
   * What a member earned, from what, by day (the data credits). Days that matter for limits are recent; older ones
   * only told what someone did. The free plan keeps its own totals, with no members in them.
   */
  creditDays: 90,
  /**
   * What the survey network paid per survey, and the ids it knew a member by after it deleted its profile: kept
   * so a late take-back (BitLabs can reverse a survey at any time, 95% within 30 days) still finds its payment.
   */
  surveyDays: 400,
  /** The record of what staff did. */
  staffAuditDays: 730,
};

const DAY_MS = 86_400_000;

export interface PrivacyDeps {
  db: DatabaseSync;
  bolt: Bolt;
  network: NetworkGateway;
  payments: PaymentProvider;
  vault: Vault;
  now?: () => Date;
}

export class Privacy {
  private readonly db: DatabaseSync;

  constructor(private readonly deps: PrivacyDeps) {
    this.db = deps.db;
  }

  /** Everything BOLT holds about the member, in one JSON document. */
  exportData(memberId: string) {
    const status = this.deps.bolt.status(memberId);
    const all = (sql: string) => this.db.prepare(sql).all(memberId);
    const row = this.db
      .prepare(
        'SELECT id, birth_date_enc, consent_ref_enc, parent_consent_at, age_checked_at, parent_checked_at, gender_enc, country_enc, push_token_enc, sim_id, created_at FROM members WHERE id = ?',
      )
      .get(memberId) as Record<string, string | null>;
    const v = this.deps.vault;
    const member = {
      id: row.id,
      birthDate: v.open('birth_date', row.birth_date_enc ?? null),
      parentalConsentRef: v.open('consent_ref', row.consent_ref_enc ?? null),
      parentConsentAt: row.parent_consent_at ?? null,
      // When the member's own bank check of age passed (their birth date above is then the bank's), and a parent's.
      ageCheckedAt: row.age_checked_at ?? null,
      parentAgeCheckedAt: row.parent_checked_at ?? null,
      gender: v.open('gender', row.gender_enc ?? null),
      country: v.open('country', row.country_enc ?? null),
      notificationToken: v.open('push_token', row.push_token_enc ?? null),
      simId: row.sim_id,
      createdAt: row.created_at,
    };
    return {
      exportedAt: this.now().toISOString(),
      member,
      status,
      subscription: this.db.prepare('SELECT status, paid_through, failed_attempts, next_retry_at FROM subscriptions WHERE member_id = ?').get(memberId) ?? null,
      esimOrders: all('SELECT id, amount_cents, status, created_at, paid_at, refunded_at FROM esim_orders WHERE member_id = ? ORDER BY created_at'),
      payments: all('SELECT type, received_at FROM payment_events WHERE member_id = ? ORDER BY received_at'),
      esimReplacements: all('SELECT status, requested_at, effective_at, done_at FROM esim_replacements WHERE member_id = ? ORDER BY requested_at'),
      dataEarned: all('SELECT source, outcome, mb, created_at FROM credits WHERE member_id = ? ORDER BY created_at'),
      passkeys: all('SELECT created_at, last_used_at FROM passkeys WHERE member_id = ? ORDER BY created_at'),
      ageChecks: all('SELECT purpose, created_at, finished_at, outcome FROM age_checks WHERE member_id = ? ORDER BY created_at'),
      // What the member said yes to: each survey company, and ads from Google (in status.googleAds).
      surveyOptIns: all('SELECT provider, opted_in_at FROM survey_optins WHERE member_id = ? ORDER BY opted_in_at'),
      sponsoredWeeks: all(
        `SELECT c.sponsor, s.starts_at, s.ends_at FROM sponsored_weeks s JOIN campaigns c ON c.id = s.campaign_id
         WHERE s.member_id = ? ORDER BY s.starts_at`,
      ),
      sponsoredMessages: all(
        `SELECT c.sponsor, v.started_at, v.completed_at FROM views v JOIN campaigns c ON c.id = v.campaign_id
         WHERE v.member_id = ? ORDER BY v.started_at`,
      ),
      surveys: {
        // The id each survey company knows the member by: what to give that company for a request of their own.
        ids: all('SELECT provider AS company, uid, created_at, forget_at, forgotten_at FROM survey_ids WHERE member_id = ? ORDER BY created_at'),
        payments: all('SELECT mb, created_at FROM survey_payments WHERE member_id = ? ORDER BY created_at'),
      },
      history: all('SELECT type, detail, at FROM events WHERE member_id = ? ORDER BY id'),
    };
  }

  /**
   * Delete the member's account. Stops premium and ends the line first; if
   * either fails nothing is deleted, so the member is never left paying for,
   * or using, a line that has no account.
   */
  async deleteAccount(memberId: string) {
    const m = this.db.prepare('SELECT id, sim_id FROM members WHERE id = ? AND deleted_at IS NULL').get(memberId) as
      | { id: string; sim_id: string | null }
      | undefined;
    if (!m) throw new BoltError('unknown_member', 404, 'Member not found.');

    const sub = this.db.prepare('SELECT status FROM subscriptions WHERE member_id = ?').get(memberId) as { status: string } | undefined;
    if (sub && sub.status !== 'cancelled' && sub.status !== 'lapsed') {
      try {
        await this.deps.payments.cancelSubscription(memberId);
      } catch {
        throw new BoltError('payments_unavailable', 503, "We couldn't stop your premium payments right now. Try again in a few minutes.");
      }
    }
    if (m.sim_id) {
      try {
        await this.deps.network.terminateLine(m.sim_id);
      } catch {
        throw new BoltError('network_unavailable', 503, "We couldn't end your line right now. Try again in a few minutes.");
      }
    }

    const now = this.now().toISOString();
    transaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE members SET birth_date_enc = NULL, consent_ref_enc = NULL, gender_enc = NULL, country_enc = NULL, token_hash = ?,
             sim_id = NULL, activation_code_enc = NULL, recovery_code_hash = NULL, push_token_enc = NULL,
             bucket_mb = 0, applied_profile = NULL, surveys_on_at = NULL, survey_owed_mb = 0, google_ads_at = NULL, parent_token_hash = NULL, parent_token_expires = NULL,
             age_check_idx = NULL, parent_check_idx = NULL,
             deleted_at = ? WHERE id = ?`,
        )
        // An unguessable token nobody holds: every session of this account ends.
        .run(`deleted:${newToken()}`, now, memberId);
      if (sub) this.db.prepare("UPDATE subscriptions SET status = 'cancelled', next_retry_at = NULL, updated_at = ? WHERE member_id = ?").run(now, memberId);
      this.db.prepare("UPDATE esim_replacements SET status = 'cancelled' WHERE member_id = ? AND status = 'waiting'").run(memberId);
      this.db.prepare('DELETE FROM passkey_challenges WHERE member_id = ?').run(memberId);
      this.db.prepare('DELETE FROM ad_tickets WHERE member_id = ?').run(memberId);
      this.db.prepare('DELETE FROM passkeys WHERE member_id = ?').run(memberId);
      this.db.prepare('DELETE FROM views WHERE member_id = ?').run(memberId);
      this.db.prepare('DELETE FROM sponsored_weeks WHERE member_id = ?').run(memberId);
      this.db.prepare('DELETE FROM survey_payments WHERE member_id = ?').run(memberId);
      this.db.prepare('DELETE FROM age_checks WHERE member_id = ?').run(memberId);
      this.db.prepare('DELETE FROM survey_optins WHERE member_id = ?').run(memberId);
      // Each survey company deletes its profile of the member's id: BitLabs through its API (Bolt.forgetSurveyIds, retried
      // on every tick), the others on a request staff forward from the console. Then the id goes.
      this.db.prepare('DELETE FROM survey_ids WHERE member_id = ? AND forgotten_at IS NOT NULL').run(memberId);
      this.db.prepare('UPDATE survey_ids SET forget_at = ? WHERE member_id = ? AND forget_at IS NULL').run(now, memberId);
      this.db.prepare('DELETE FROM events WHERE member_id = ?').run(memberId);
      this.db.prepare('INSERT INTO events (member_id, type, detail, at) VALUES (?, ?, NULL, ?)').run(memberId, 'member.deleted', now);
    });
    // Best effort now; whatever fails is retried on the next tick.
    await this.deps.bolt.forgetSurveyIds();
    return { deleted: true };
  }

  /** Remove what is past its retention period. Safe to run as often as you like. */
  runRetention() {
    const now = this.now().getTime();
    const before = (days: number) => new Date(now - days * DAY_MS).toISOString();

    return transaction(this.db, () => {
      const challenges = this.db.prepare('DELETE FROM passkey_challenges WHERE created_at < ?').run(before(RETENTION.challengeDays)).changes;
      this.db.prepare('DELETE FROM ad_tickets WHERE created_at < ?').run(before(RETENTION.challengeDays));
      const views = this.db.prepare('DELETE FROM views WHERE started_at < ?').run(before(RETENTION.viewDays)).changes;
      const weeks = this.db.prepare('DELETE FROM sponsored_weeks WHERE ends_at < ?').run(before(RETENTION.viewDays)).changes;
      const events = this.db.prepare('DELETE FROM events WHERE at < ?').run(before(RETENTION.eventDays)).changes;
      // Credits already on the line; one not yet pushed to the network is kept until it is.
      this.db.prepare('DELETE FROM credits WHERE created_at < ? AND pushed_at IS NOT NULL').run(before(RETENTION.creditDays));
      this.db.prepare('DELETE FROM staff_audit WHERE at < ?').run(before(RETENTION.staffAuditDays));
      this.db.prepare('DELETE FROM survey_payments WHERE created_at < ?').run(before(RETENTION.surveyDays));
      this.db.prepare('DELETE FROM survey_ids WHERE forgotten_at < ?').run(before(RETENTION.surveyDays));

      // Sign-ups that never paid hold only a birth date: remove them completely.
      const abandoned = (
        this.db
          .prepare(
            `SELECT id FROM members m WHERE m.deleted_at IS NULL AND m.sim_id IS NULL AND m.created_at < ?
             AND NOT EXISTS (SELECT 1 FROM esim_orders o WHERE o.member_id = m.id AND o.status IN ('paid', 'refund_due', 'refunded'))`,
          )
          .all(before(RETENTION.abandonedSignupDays)) as { id: string }[]
      ).map((r) => r.id);
      for (const id of abandoned) {
        for (const table of ['passkey_challenges', 'ad_tickets', 'passkeys', 'payment_events', 'esim_replacements', 'esim_orders', 'payment_accounts', 'sponsored_weeks', 'survey_payments', 'survey_ids', 'survey_optins', 'age_checks', 'events']) {
          this.db.prepare(`DELETE FROM ${table} WHERE member_id = ?`).run(id);
        }
        this.db.prepare('DELETE FROM views WHERE member_id = ?').run(id);
        this.db.prepare('DELETE FROM members WHERE id = ?').run(id);
      }
      return {
        challenges: Number(challenges),
        views: Number(views),
        sponsoredWeeks: Number(weeks),
        events: Number(events),
        abandonedSignups: abandoned.length,
      };
    });
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }
}
