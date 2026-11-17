import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { checkVideo } from '../src/core/video.js';
import { isPublicAddress, safeVideoFetcher, VideoFetchError } from '../src/gateways/video-fetch.js';
import { harness, STAFF, TEST_VIDEO } from './helpers.js';

const SAMPLE = readFileSync(new URL('../src/seed-assets/example-video.mp4', import.meta.url));

describe('sponsor videos: downloading them safely', () => {
  it('knows which addresses are on the public internet', () => {
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
    for (const ip of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.16.5.4', '192.168.1.1', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1']) {
      assert.equal(isPublicAddress(ip), false, ip);
    }
  });

  it('only fetches https links to public hosts, follows few redirects, and stops at the size limit', async () => {
    const dns: Record<string, string[]> = { 'videos.example.com': ['93.184.216.34'], 'inside.example.com': ['10.0.0.5'], 'mixed.example.com': ['93.184.216.34', '127.0.0.1'] };
    const lookup = async (host: string) => {
      const a = dns[host];
      if (!a) throw new Error('ENOTFOUND');
      return a.map((address) => ({ address }));
    };
    const fetched: string[] = [];
    const fetchImpl = (async (url: string) => {
      fetched.push(url);
      const u = new URL(url);
      if (u.pathname === '/moved') return new Response(null, { status: 302, headers: { location: 'https://inside.example.com/secret.mp4' } });
      if (u.pathname === '/loop') return new Response(null, { status: 302, headers: { location: '/loop' } });
      if (u.pathname === '/big.mp4') return new Response(new Uint8Array(2_000), { status: 200 });
      return new Response(SAMPLE, { status: 200 });
    }) as typeof fetch;
    const get = safeVideoFetcher({ maxBytes: 1_000_000, fetchImpl, lookup });
    assert.ok((await get('https://videos.example.com/ad.mp4')).equals(SAMPLE));

    const refused = async (url: string, why: RegExp) => {
      await assert.rejects(get(url), (err: Error) => err instanceof VideoFetchError && why.test(err.message), url);
    };
    await refused('http://videos.example.com/ad.mp4', /only https/);
    await refused('https://93.184.216.34/ad.mp4', /not an IP address/);
    await refused('https://user:pw@videos.example.com/ad.mp4', /no names or passwords/);
    await refused('https://videos.example.com:8443/ad.mp4', /standard https port/);
    await refused('https://localhost/ad.mp4', /public internet/);
    await refused('https://inside.example.com/ad.mp4', /not on the public internet/);
    await refused('https://mixed.example.com/ad.mp4', /not on the public internet/);
    await refused('https://nowhere.example.com/ad.mp4', /could not be found/);
    // A redirect into BOLT's own network is checked like the first link, and never fetched.
    await refused('https://videos.example.com/moved', /not on the public internet/);
    assert.ok(!fetched.some((u) => u.includes('inside.example.com')));
    await refused('https://videos.example.com/loop', /too many redirects/);
    const small = safeVideoFetcher({ maxBytes: 1_000, fetchImpl, lookup });
    await assert.rejects(small('https://videos.example.com/big.mp4'), /too big/);
  });

  it('keeps only MP4 files, recognised by their bytes', () => {
    assert.equal(checkVideo(SAMPLE).ok, true);
    assert.equal(checkVideo(TEST_VIDEO).ok, true);
    assert.equal(checkVideo(Buffer.from('<html>not a video</html>')).ok, false);
    assert.equal(checkVideo(Buffer.alloc(0)).ok, false);
  });
});

describe('sponsor videos: played from BOLT, never from the sponsor', () => {
  it('downloads the video when the campaign is saved, and gives the app only BOLT’s copy', async () => {
    const h = harness();
    h.db.exec("DELETE FROM campaign_videos; DELETE FROM campaigns");
    const created = await h.app.inject({
      method: 'POST',
      url: '/admin/api/campaigns',
      headers: STAFF,
      payload: { sponsor: 'Bike shop', creativeUrl: 'https://cdn.example.invalid/ad.mp4', durationSec: 15, category: 'retail', cpmCents: 1500 },
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.deepEqual(h.videoDownloads, ['https://cdn.example.invalid/ad.mp4'], 'once, by BOLT, when saved');

    const m = await h.join(20);
    const view = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
    assert.equal(view.campaign.creativeUrl, undefined, "the sponsor's link never reaches the phone");
    const url = new URL(view.campaign.videoUrl);
    assert.equal(url.origin, h.config.publicBaseUrl);
    assert.equal(h.videoDownloads.length, 1, 'watching downloads nothing from the sponsor');

    const whole = await h.app.inject({ method: 'GET', url: url.pathname });
    assert.equal(whole.statusCode, 200);
    assert.equal(whole.headers['content-type'], 'video/mp4');
    assert.equal(whole.headers['accept-ranges'], 'bytes');
    assert.ok(whole.rawPayload.equals(TEST_VIDEO));
    assert.match(String(whole.headers['content-security-policy']), /sandbox/);
    // Phones fetch videos in parts.
    const part = await h.app.inject({ method: 'GET', url: url.pathname, headers: { range: 'bytes=4-11' } });
    assert.equal(part.statusCode, 206);
    assert.equal(part.headers['content-range'], `bytes 4-11/${TEST_VIDEO.length}`);
    assert.equal(part.rawPayload.toString('latin1'), 'ftypisom');
    const tail = await h.app.inject({ method: 'GET', url: url.pathname, headers: { range: 'bytes=-8' } });
    assert.ok(tail.rawPayload.equals(TEST_VIDEO.subarray(-8)));
    assert.equal((await h.app.inject({ method: 'GET', url: url.pathname, headers: { range: `bytes=${TEST_VIDEO.length}-` } })).statusCode, 416);
  });

  it('refuses a link BOLT can’t download, and doesn’t show a campaign until it has its video', async () => {
    const h = harness();
    h.db.exec("DELETE FROM campaign_videos; DELETE FROM campaigns");
    const bad = await h.app.inject({
      method: 'POST',
      url: '/admin/api/campaigns',
      headers: STAFF,
      payload: { sponsor: 'Bike shop', creativeUrl: 'https://sponsor.example.com/ad.mp4', durationSec: 15, category: 'retail', cpmCents: 1500 },
    });
    assert.deepEqual([bad.statusCode, bad.json().error], [400, 'video_unavailable']);
    assert.match(bad.json().message, /upload the file/);
    assert.equal((await h.app.inject({ method: 'GET', url: '/admin/api/campaigns', headers: STAFF })).json().length, 0, 'nothing saved');

    // Saved without a link: not shown until staff upload the file.
    const created = await h.app.inject({ method: 'POST', url: '/admin/api/campaigns', headers: STAFF, payload: { sponsor: 'Bike shop', durationSec: 15, category: 'retail', cpmCents: 1500 } });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id;
    const m = await h.join(20);
    assert.equal((await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json().error, 'no_campaign');

    const upload = await h.app.inject({ method: 'PUT', url: `/admin/api/campaigns/${id}/video`, headers: { ...STAFF, 'content-type': 'video/mp4' }, payload: SAMPLE });
    assert.equal(upload.statusCode, 200, upload.body);
    assert.equal(upload.json().source, 'upload');
    const notVideo = await h.app.inject({ method: 'PUT', url: `/admin/api/campaigns/${id}/video`, headers: { ...STAFF, 'content-type': 'video/mp4' }, payload: Buffer.from('<html></html>') });
    assert.equal(notVideo.json().error, 'invalid_video');
    const view = (await h.app.inject({ method: 'POST', url: '/v1/me/views', headers: m.auth })).json();
    assert.equal(view.campaign.id, id);
    assert.equal((await h.app.inject({ method: 'GET', url: new URL(view.campaign.videoUrl).pathname })).rawPayload.length, SAMPLE.length);

    // A new link replaces the copy; the old address stops working.
    const old = new URL(view.campaign.videoUrl).pathname;
    const patched = await h.app.inject({ method: 'PATCH', url: `/admin/api/campaigns/${id}`, headers: STAFF, payload: { creativeUrl: 'https://cdn.example.invalid/new.mp4' } });
    assert.equal(patched.json().video.source, 'link');
    assert.equal((await h.app.inject({ method: 'GET', url: old })).statusCode, 404);
    const audit = (await h.app.inject({ method: 'GET', url: '/admin/api/audit', headers: STAFF })).json().map((e: { action: string }) => e.action);
    assert.ok(audit.includes('campaign.video_uploaded'));
  });
});
