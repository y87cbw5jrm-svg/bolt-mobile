import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import { checkBanner, imageInfo } from '../src/core/banner.js';
import { harness, STAFF } from './helpers.js';

type H = ReturnType<typeof harness>;

/** A real PNG of the given size, one colour. */
function png(width: number, height: number): Buffer {
  const crc = (buf: Buffer) => {
    let c = ~0;
    for (const b of buf) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (~c >>> 0);
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0xff)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const EXAMPLE = readFileSync(new URL('../src/seed-assets/example-week-banner.jpg', import.meta.url));

async function weekCampaign(h: H) {
  const res = await h.app.inject({
    method: 'POST',
    url: '/admin/api/campaigns',
    headers: STAFF,
    payload: { sponsor: 'Snack brand (example)', creativeUrl: 'https://cdn.example.invalid/week.mp4', durationSec: 20, category: 'food', kind: 'week', weekMb: 2000, weekPriceCents: 500 },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().id as string;
}

const putBanner = (h: H, id: string, data: Buffer, text: string | null = null) =>
  h.app.inject({ method: 'PUT', url: `/admin/api/campaigns/${id}/banner`, headers: STAFF, payload: { dataBase64: data.toString('base64'), text } });

describe('sponsored week banners: the images', () => {
  it('reads PNG, JPEG and WebP by their bytes, and nothing else', () => {
    assert.deepEqual(imageInfo(png(1200, 400)), { contentType: 'image/png', width: 1200, height: 400 });
    assert.deepEqual(imageInfo(EXAMPLE), { contentType: 'image/jpeg', width: 1200, height: 400 });
    // A WebP header (VP8X: 1200 × 400).
    const webp = Buffer.alloc(40);
    webp.write('RIFF', 0, 'latin1');
    webp.write('WEBP', 8, 'latin1');
    webp.write('VP8X', 12, 'latin1');
    webp.writeUIntLE(1199, 24, 3);
    webp.writeUIntLE(399, 27, 3);
    assert.deepEqual(imageInfo(webp), { contentType: 'image/webp', width: 1200, height: 400 });
    // An SVG can carry scripts: never an image here, whatever it's called.
    assert.equal(imageInfo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), null);
    assert.equal(imageInfo(Buffer.from('GIF89a')), null);
  });

  it('accepts only small, wide banners and one line of text', () => {
    assert.equal(checkBanner(png(1200, 400), 'Knapperig.').ok, true);
    assert.match(String((checkBanner(png(800, 800), null) as { problem: string }).problem), /2 to 4 times as wide as high.*800 × 800/);
    assert.match(String((checkBanner(png(300, 100), null) as { problem: string }).problem), /600 to 2400 pixels wide/);
    assert.match(String((checkBanner(Buffer.alloc(200_000, 1), null) as { problem: string }).problem), /at most 150 kB/);
    assert.match(String((checkBanner(png(1200, 400), 'two\nlines') as { problem: string }).problem), /one line/);
    assert.match(String((checkBanner(png(1200, 400), 'x'.repeat(91)) as { problem: string }).problem), /90 characters/);
  });
});

describe('sponsored week banners: in the app', () => {
  it('stays on the home screen of members who joined, for the whole week, served by BOLT itself', async () => {
    const h = harness();
    const id = await weekCampaign(h);
    const saved = await putBanner(h, id, EXAMPLE, '  Knapperig. Altijd.  ');
    assert.equal(saved.statusCode, 200, saved.body);
    const savedBanner = saved.json() as { path: string; width: number; height: number; text: string };
    assert.deepEqual([savedBanner.width, savedBanner.height, savedBanner.text], [1200, 400, 'Knapperig. Altijd.']);

    const m = await h.join(20);
    const me = async () => (await h.app.inject({ method: 'GET', url: '/v1/me', headers: m.auth })).json();
    assert.equal((await me()).sponsoredWeek, null, 'only for members who joined');
    const claim = (await h.app.inject({ method: 'POST', url: `/v1/me/offers/${id}/claim`, headers: m.auth })).json();
    h.clock.advance(claim.campaign.durationSec * 1000);
    await h.app.inject({ method: 'POST', url: `/v1/me/views/${claim.viewId}/complete`, headers: m.auth, payload: { viewToken: claim.viewToken } });

    const week = (await me()).sponsoredWeek as { sponsor: string; banner: { url: string; width: number; height: number; text: string } };
    assert.equal(week.sponsor, 'Snack brand (example)');
    assert.deepEqual({ ...week.banner, url: undefined }, { url: undefined, width: 1200, height: 400, text: 'Knapperig. Altijd.' });
    const url = new URL(week.banner.url);
    assert.equal(url.origin, h.config.publicBaseUrl, "on BOLT's own server: the sponsor never sees who looks at it");

    const image = await h.app.inject({ method: 'GET', url: url.pathname });
    assert.equal(image.statusCode, 200);
    assert.equal(image.headers['content-type'], 'image/jpeg');
    assert.ok(image.rawPayload.equals(EXAMPLE));
    assert.equal(image.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.match(String(image.headers['content-security-policy']), /default-src 'none'; sandbox/);
    assert.equal(image.headers['x-content-type-options'], 'nosniff');

    // Still there on the last day; gone after the week.
    h.clock.advance(6 * 24 * 3_600_000);
    assert.ok((await me()).sponsoredWeek.banner);
    h.clock.advance(2 * 24 * 3_600_000);
    assert.equal((await me()).sponsoredWeek, null);

    // A new banner gets a new address; the old one stops working, so no phone keeps showing an old ad.
    const next = await putBanner(h, id, png(1500, 500));
    assert.notEqual(next.json().path, url.pathname);
    assert.equal((await h.app.inject({ method: 'GET', url: url.pathname })).statusCode, 404);
  });

  it('only for sponsored weeks, only by staff, and every change is in the audit log', async () => {
    const h = harness();
    const week = await weekCampaign(h);
    assert.equal((await putBanner(h, 'cmp_bikes', png(1200, 400))).json().error, 'not_a_week');
    assert.equal((await putBanner(h, week, Buffer.from('<svg/>'))).json().error, 'invalid_banner');
    const anonymous = await h.app.inject({ method: 'PUT', url: `/admin/api/campaigns/${week}/banner`, payload: { dataBase64: png(1200, 400).toString('base64') } });
    assert.equal(anonymous.statusCode, 401);

    await putBanner(h, week, png(1200, 400), 'Hi');
    const listed = (await h.app.inject({ method: 'GET', url: '/admin/api/campaigns', headers: STAFF })).json().find((c: { id: string }) => c.id === week);
    assert.equal(listed.banner.text, 'Hi');
    assert.equal((await h.app.inject({ method: 'DELETE', url: `/admin/api/campaigns/${week}/banner`, headers: STAFF })).statusCode, 200);
    assert.equal((await h.app.inject({ method: 'GET', url: listed.banner.path })).statusCode, 404);
    const audit = (await h.app.inject({ method: 'GET', url: '/admin/api/audit', headers: STAFF })).json().map((e: { action: string }) => e.action);
    assert.ok(audit.includes('campaign.banner_set') && audit.includes('campaign.banner_removed'));
  });
});
