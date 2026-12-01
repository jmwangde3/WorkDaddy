'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createSponsorCache } = require('../scripts/sponsor-cache.js');

const HOUR = 3600000;
const image = Buffer.from('sponsor image fixture');
const key = createHash('sha256').update(image).digest('hex') + '.webp';

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-ad-cache-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let now = Date.now();
  const ad = { id: 'about-list', brand: 'Daddy AI', copy: '新用户注册送 30 元额度', image: key, expiresAt: now + 24 * HOUR };
  let state = 'online';
  const ads = [ad];
  let etag = '"v1"';
  const requests = [];
  const make = () => createSponsorCache({
    dataDir, now: () => now, random: () => 0,
    async fetcher(url, options) {
      assert.equal(new URL(url).origin, 'https://workdaddy.dev');
      requests.push(url);
      if (state === 'offline') throw new Error('offline');
      if (state === 'missing') return new Response(null, { status: 404 });
      if (url.endsWith('/manifest')) {
        if (options.headers['If-None-Match'] === etag) return new Response(null, { status: 304 });
        const schema = ads.some(entry => entry.placement) ? 2 : 1;
        return Response.json({ schema, slots: state === 'empty' ? [] : ads }, { headers: { etag } });
      }
      return new Response(state === 'bad-image' ? 'bad image' : image, { headers: { 'Content-Type': 'image/webp' } });
    },
  });
  return {
    ad, ads, make, requests,
    advance(hours) { now += hours * HOUR; },
    change(value, tag) { state = value; if (tag) etag = tag; },
  };
}

test('both profiles share one network refresh and reuse persisted images across restarts', async t => {
  const f = fixture(t);
  const cn = f.make(), ai = f.make();
  await Promise.all([cn.refresh(), ai.refresh(), cn.refresh()]);
  assert.equal(f.requests.length, 2);
  const first = cn.snapshot();
  assert.equal(first.managed, true);
  assert.match(first.slots['about-list'][0].image, /^data:image\/webp;base64,/);
  assert.deepEqual(ai.snapshot(first.revision), { same: true, revision: first.revision });
  await f.make().refresh();
  assert.equal(f.requests.length, 2);

  f.advance(12);
  await ai.refresh();
  assert.equal(f.requests.length, 3);
  assert.deepEqual(ai.snapshot(first.revision), { same: true, revision: first.revision });

  f.ad.copy = '领取活动额度';
  f.ad.expiresAt += 24 * HOUR;
  f.change('online', '"v2"');
  f.advance(12);
  await cn.refresh();
  assert.equal(f.requests.length, 4);
  assert.equal(cn.snapshot().slots['about-list'][0].copy, '领取活动额度');
});

test('network or image errors back off, cached ads expire offline, and an empty manifest stays managed', async t => {
  const f = fixture(t);
  const cache = f.make();
  f.change('bad-image');
  await cache.refresh();
  assert.equal(cache.snapshot().managed, false);
  f.change('online');
  await cache.refresh();
  assert.equal(f.requests.length, 2);
  f.advance(3);
  await cache.refresh();
  assert.equal(cache.snapshot().managed, true);

  f.change('offline');
  f.advance(12);
  await cache.refresh();
  assert.equal(cache.snapshot().slots['about-list'][0].brand, 'Daddy AI');
  f.advance(9);
  assert.deepEqual(cache.snapshot().slots, {});

  f.change('empty', '"v2"');
  await cache.refresh();
  const restarted = f.make().snapshot();
  assert.equal(restarted.managed, true);
  assert.deepEqual(restarted.slots, {});
  assert.equal(f.requests.filter(url => url.includes('/images/')).length, 2);
});

test('a site without the ad Worker causes one daily retry', async t => {
  const f = fixture(t);
  f.change('missing');
  await f.make().refresh();
  f.advance(23);
  await f.make().refresh();
  assert.equal(f.requests.length, 1);
  assert.equal(f.make().snapshot().managed, false);
  f.advance(1);
  await f.make().refresh();
  assert.equal(f.requests.length, 2);
});

test('multiple brand and model ads use one manifest and reuse matching images across placements', async t => {
  const f = fixture(t);
  f.ad.placement = 'about-list';
  f.ads.push(
    { ...f.ad, id: 'about-list-' + 'a'.repeat(32), brand: 'Another brand' },
    { ...f.ad, id: 'model-picker', placement: 'model-recommendations', endpoint: 'https://example.com/v1', modelId: 'one' },
    { ...f.ad, id: 'model-recommendations-' + 'b'.repeat(32), placement: 'model-recommendations', endpoint: 'https://example.com/v1', modelId: 'two' },
  );
  const cache = f.make();
  await cache.refresh();
  const { slots } = cache.snapshot();
  assert.equal(f.requests.length, 2);
  assert.deepEqual(slots['about-list'].map(ad => ad.brand), ['Daddy AI', 'Another brand']);
  assert.deepEqual(slots['model-recommendations'].map(ad => ad.modelId), ['one', 'two']);
});
