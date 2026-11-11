import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { AdmobVerificationError, HttpAdmobKeyStore, StaticAdmobKeyStore, verifyAdmobCallback } from '../src/verify/admob.js';
import { signAdmobQuery } from './helpers.js';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const keys = new StaticAdmobKeyStore({ '42': publicKey });
const params = {
  ad_network: '5450213213286189855',
  ad_unit: '1111111111',
  custom_data: 'hello world',
  reward_amount: '50',
  reward_item: 'MB',
  timestamp: '1762851600000',
  transaction_id: 'tx-123',
  user_id: 'mbr_abc',
};

describe('verifyAdmobCallback', () => {
  it('accepts a correctly signed callback', async () => {
    const reward = await verifyAdmobCallback(signAdmobQuery(params, privateKey), keys);
    assert.equal(reward.transactionId, 'tx-123');
    assert.equal(reward.userId, 'mbr_abc');
    assert.equal(reward.adUnit, '1111111111');
    assert.equal(reward.customData, 'hello world');
    assert.equal(reward.rewardAmount, 50);
  });

  it('refuses a callback whose parameters were changed after signing', async () => {
    const tampered = signAdmobQuery(params, privateKey).replace('user_id=mbr_abc', 'user_id=mbr_xyz');
    await assert.rejects(verifyAdmobCallback(tampered, keys), AdmobVerificationError);
  });

  it('refuses a callback signed with another key', async () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
    await assert.rejects(verifyAdmobCallback(signAdmobQuery(params, other), keys), AdmobVerificationError);
  });

  it('refuses unknown key ids and unsigned callbacks', async () => {
    await assert.rejects(verifyAdmobCallback(signAdmobQuery(params, privateKey, '7'), keys), /unknown key_id/);
    await assert.rejects(verifyAdmobCallback(new URLSearchParams(params).toString(), keys), /missing signature/);
  });
});

describe('HttpAdmobKeyStore', () => {
  it('loads Google-format keys and refetches when an unknown key id appears', async () => {
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ keys: [{ keyId: 42, pem, base64: 'unused' }] }));
    }) as typeof fetch;
    const store = new HttpAdmobKeyStore('https://keys.example.invalid', fakeFetch, 24 * 3_600_000, 0);

    assert.ok(await store.get('42'));
    assert.equal(calls, 1);
    assert.ok(await store.get('42'));
    assert.equal(calls, 1, 'cached');
    assert.equal(await store.get('99'), undefined);
    assert.equal(calls, 2, 'unknown key triggers a refetch');
  });
});
