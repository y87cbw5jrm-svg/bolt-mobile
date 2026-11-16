import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, createApi } from '../src/lib/api';
import { readSavedStatus } from '../src/lib/saved-status';
import { connectionOf } from '../src/lib/connection';
import { COPY, langFor, type Copy } from '../src/lib/copy';
import { formatEuros, formatList, formatMb, formatPhone, toIsoDate } from '../src/lib/format';
import { appleEsimInstallUrl, parseLpa } from '../src/lib/lpa';

describe('eSIM activation codes', () => {
  it('splits an LPA code into the two fields phones ask for', () => {
    assert.deepEqual(parseLpa('LPA:1$smdp.example.net$K2-ABC-123'), {
      raw: 'LPA:1$smdp.example.net$K2-ABC-123',
      smdpAddress: 'smdp.example.net',
      matchingId: 'K2-ABC-123',
    });
    assert.equal(parseLpa('  LPA:1$smdp.example.net$X$1.3.6$1 ')?.matchingId, 'X');
    assert.equal(parseLpa('not a code'), null);
  });

  it("builds Apple's install link with the code encoded", () => {
    assert.equal(
      appleEsimInstallUrl('LPA:1$smdp.example.net$K2'),
      'https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=LPA%3A1%24smdp.example.net%24K2',
    );
  });
});

describe('date of birth entry', () => {
  it('accepts real dates only', () => {
    assert.equal(toIsoDate('4', '5', '2009'), '2009-05-04');
    assert.equal(toIsoDate('31', '02', '2009'), null);
    assert.equal(toIsoDate('1', '1', '09'), null);
    assert.equal(toIsoDate('', '', ''), null);
  });
});

describe('formatting', () => {
  it('shows MB, and GB from 1,000 MB in the right number style', () => {
    assert.equal(formatMb(48, 'en'), '48 MB');
    assert.equal(formatMb(1250, 'en'), '1.3 GB');
    assert.equal(formatMb(1250, 'nl'), '1,3 GB');
  });
});

describe('prices', () => {
  it('shows whole euros without cents, and cents in the local style', () => {
    assert.equal(formatEuros(500, 'en'), '€5');
    assert.equal(formatEuros(750, 'en'), '€7.50');
    assert.equal(formatEuros(750, 'nl'), '€7,50');
    assert.equal(formatEuros(2000, 'nl'), '€20');
  });

  it('writes lists the way people do', () => {
    assert.equal(formatList(['BitLabs'], 'en'), 'BitLabs');
    assert.equal(formatList(['BitLabs', 'TapResearch'], 'nl'), 'BitLabs en TapResearch');
    assert.equal(formatList(['BitLabs', 'TapResearch', 'inBrain'], 'en'), 'BitLabs, TapResearch and inBrain');
  });
});

describe('phone numbers', () => {
  it('shows Dutch mobile numbers the Dutch way', () => {
    assert.equal(formatPhone('+31612345678'), '06 1234 5678');
    assert.equal(formatPhone('+31201234567'), '0201234567');
    assert.equal(formatPhone('+447700900123'), '+447700900123');
  });
});

describe('copy', () => {
  it('picks Dutch for Dutch phones and English otherwise', () => {
    assert.equal(langFor('nl'), 'nl');
    assert.equal(langFor('NL'), 'nl');
    assert.equal(langFor('en'), 'en');
    assert.equal(langFor(null), 'en');
  });

  it('has every English line in Dutch too, with nothing empty', () => {
    const walk = (a: unknown, b: unknown, path: string) => {
      if (typeof a === 'function') {
        assert.equal(typeof b, 'function', path);
        assert.ok(String((b as (x: never) => string)('X' as never)).length > 0, path);
        return;
      }
      if (typeof a === 'string') {
        assert.equal(typeof b, 'string', path);
        assert.ok((b as string).trim().length > 0, path);
        return;
      }
      if (Array.isArray(a)) {
        assert.ok(Array.isArray(b), path);
        assert.equal((b as unknown[]).length, a.length, path);
        return;
      }
      for (const key of Object.keys(a as object)) walk((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`);
    };
    walk(COPY.en, COPY.nl satisfies Copy, 'copy');
  });
});

describe('API client', () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const respond = (status: number, body: unknown) => async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status });
  };

  it('sends the member token and turns backend errors into ApiError codes', async () => {
    const api = createApi('http://bolt.test/', () => 'tok', respond(429, { error: 'daily_cap', message: 'More tomorrow.' }) as typeof fetch);
    await assert.rejects(api.startView(), (err: unknown) => err instanceof ApiError && err.code === 'daily_cap' && err.status === 429);
    const last = calls.at(-1)!;
    assert.equal(last.url, 'http://bolt.test/v1/me/views');
    assert.equal((last.init?.headers as Record<string, string>).authorization, 'Bearer tok');
  });

  it('reports a network failure as offline', async () => {
    const api = createApi('http://bolt.test', () => null, (async () => {
      throw new TypeError('Network request failed');
    }) as typeof fetch);
    await assert.rejects(api.me(), (err: unknown) => err instanceof ApiError && err.code === 'offline' && err.status === 0);
  });

  it('gives up on a request that hangs, and calls it offline', async () => {
    // A server that never answers: the request only ends when the app aborts it.
    const hanging = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as typeof fetch;
    const api = createApi('http://bolt.test', () => 'tok', hanging, { timeoutMs: 30 });
    const started = Date.now();
    await assert.rejects(api.me(), (err: unknown) => err instanceof ApiError && err.code === 'offline');
    assert.ok(Date.now() - started < 2000, 'well before the default 25 seconds');
  });

  it('tells the app when the server no longer accepts this phone, and only then', async () => {
    let signedOut = 0;
    const refused = respond(401, { error: 'unauthorized', message: 'Sign in again.' }) as typeof fetch;
    const opts = { onUnauthorized: () => void signedOut++ };
    await assert.rejects(createApi('http://bolt.test', () => 'old-token', refused, opts).me(), (err: unknown) => err instanceof ApiError && err.status === 401);
    assert.equal(signedOut, 1);
    // Not logged in (a wrong recovery code, say): nothing to sign out of.
    await assert.rejects(createApi('http://bolt.test', () => null, refused, opts).loginRecoveryCode('x'));
    assert.equal(signedOut, 1);
    // Another error while logged in isn't a sign-out.
    await assert.rejects(createApi('http://bolt.test', () => 'tok', respond(409, { error: 'view_superseded' }) as typeof fetch, opts).me());
    assert.equal(signedOut, 1);
  });

  it('opens one survey company at a time', async () => {
    const api = createApi('http://bolt.test', () => 'tok', respond(200, { url: 'https://surveys.example/x' }) as typeof fetch);
    await api.openSurveys('ayet');
    assert.equal(calls.at(-1)!.url, 'http://bolt.test/v1/me/surveys/ayet');
  });

  it('joins a sponsored week by starting a view of the offer', async () => {
    const api = createApi('http://bolt.test', () => 'tok', respond(201, { viewId: 'v', viewToken: 'vt' }) as typeof fetch);
    await api.claimOffer('cmp_a/b');
    const last = calls.at(-1)!;
    assert.equal(last.url, 'http://bolt.test/v1/me/offers/cmp_a%2Fb/claim');
    assert.equal(last.init?.method, 'POST');
  });

  it('sends one answer per poll question with the view token', async () => {
    const api = createApi('http://bolt.test', () => 'tok', respond(200, { outcome: 'credited', mb: 233 }) as typeof fetch);
    await api.answerPoll('view_a', 'vt', [2, 0]);
    const last = calls.at(-1)!;
    assert.equal(last.url, 'http://bolt.test/v1/me/views/view_a/answers');
    assert.equal(last.init?.body, JSON.stringify({ viewToken: 'vt', answers: [2, 0] }));
  });

  it('posts the view token to complete a message', async () => {
    const api = createApi('http://bolt.test', () => 'tok', respond(200, { outcome: 'credited', mb: 50 }) as typeof fetch);
    await api.completeView('view_a/b', 'vt');
    const last = calls.at(-1)!;
    assert.equal(last.url, 'http://bolt.test/v1/me/views/view_a%2Fb/complete');
    assert.equal(last.init?.body, JSON.stringify({ viewToken: 'vt' }));
  });
});

describe('videos only on Wi-Fi', () => {
  it('counts only Wi-Fi and cable as Wi-Fi; anything else, or not knowing yet, is not', () => {
    assert.equal(connectionOf('ios', 'WIFI'), 'wifi');
    assert.equal(connectionOf('android', 'ETHERNET'), 'wifi');
    for (const type of ['CELLULAR', 'VPN', 'BLUETOOTH', 'WIMAX', 'OTHER', 'NONE']) assert.equal(connectionOf('android', type), 'mobile', type);
    assert.equal(connectionOf('ios', undefined), 'unknown');
    assert.equal(connectionOf('ios', 'UNKNOWN'), 'unknown');
    assert.equal(connectionOf('web', undefined), 'wifi', 'the web preview runs on a computer');
  });
});

describe('the last numbers kept on the phone', () => {
  const status = { memberId: 'mem_1', bucketMb: 283, earnedTodayMb: 233, profile: 'FREE_1M', esim: { state: 'ready' }, polls: { strikesLeft: 3 }, surveys: { on: false, off: null, owedMb: 0, companies: [] } };

  it("are shown again when they are this member's and complete", () => {
    assert.equal(readSavedStatus(JSON.stringify(status), 'mem_1')?.bucketMb, 283);
    assert.equal(readSavedStatus(JSON.stringify({ ...status, surveys: null }), 'mem_1')?.earnedTodayMb, 233);
  });

  it('are ignored when they belong to someone else, are from an older app, or are damaged', () => {
    assert.equal(readSavedStatus(JSON.stringify(status), 'mem_2'), null, 'another member logged in on this phone');
    const { earnedTodayMb: _gone, ...older } = status;
    assert.equal(readSavedStatus(JSON.stringify(older), 'mem_1'), null, 'saved by a version without this field');
    assert.equal(readSavedStatus(JSON.stringify({ ...status, surveys: { on: true } }), 'mem_1'), null);
    assert.equal(readSavedStatus('{not json', 'mem_1'), null);
    assert.equal(readSavedStatus('null', 'mem_1'), null);
    assert.equal(readSavedStatus(null, 'mem_1'), null);
  });
});
