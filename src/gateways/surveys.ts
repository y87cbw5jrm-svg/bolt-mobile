/**
 * The survey network BOLT's rewarded surveys come from (BitLabs, owned by Prodege). Members answer it directly
 * in its own survey wall; BOLT only gives it a random id per member and is paid per finished survey through a
 * signed callback (see Bolt.handleBitlabsCallback). This is what BOLT asks of it besides that.
 */
export interface SurveyNetwork {
  /** Delete everything the network holds under this id. Must be safe to repeat. */
  deleteUser(uid: string): Promise<void>;
}

/** BitLabs' publisher API. https://developer.bitlabs.ai/docs/user-privacy-requests-gdpr */
export class BitLabsApi implements SurveyNetwork {
  constructor(
    private readonly s2sToken: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly baseUrl = 'https://api.bitlabs.ai',
  ) {}

  async deleteUser(uid: string): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/publishers/users/${encodeURIComponent(uid)}`, {
      method: 'DELETE',
      headers: { 'X-S2S-Token': this.s2sToken },
      signal: AbortSignal.timeout(10_000),
    });
    // 202: deletion started. 404: BitLabs never saw this id (the member never opened the wall). 409: already asked.
    if (res.ok || res.status === 404 || res.status === 409) return;
    throw new Error(`BitLabs user deletion failed: HTTP ${res.status}`);
  }
}

/** In-memory survey network for development and tests. */
export class FakeSurveyNetwork implements SurveyNetwork {
  readonly deleted: string[] = [];
  /** Set to true to simulate an outage. */
  down = false;

  async deleteUser(uid: string): Promise<void> {
    if (this.down) throw new Error('survey network unavailable');
    if (!this.deleted.includes(uid)) this.deleted.push(uid);
  }
}
