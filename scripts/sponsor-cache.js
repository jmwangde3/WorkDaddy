'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ORIGIN = 'https://workdaddy.dev';
const HOUR = 3600000;
const MAX_IMAGE = 1024 * 1024;
const MAX_GROUP_ITEMS = 20;
const IMAGE_KEY = /^[a-f0-9]{64}\.(png|webp|jpg)$/;
const IMAGE_TYPES = { png: 'image/png', webp: 'image/webp', jpg: 'image/jpeg' };
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function safeUrl(value, endpoint = false) {
  if (!value) return '';
  if (typeof value !== 'string' || value.length > 1024 || /[\s\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || (endpoint && (url.search || url.hash))) return null;
    return url.href;
  } catch (_) { return null; }
}

function validateManifest(value) {
  if (![1, 2].includes(value?.schema) || !Array.isArray(value.slots) || value.slots.length > 1 + 2 * MAX_GROUP_ITEMS) {
    throw new Error('invalid ad manifest');
  }
  const seen = new Set();
  const counts = { 'about-banner': 0, 'about-list': 0, 'model-recommendations': 0 };
  return value.slots.map(slot => {
    const id = slot?.id, brand = slot?.brand, copy = slot?.copy, image = slot?.image, expiresAt = slot?.expiresAt;
    let placement = '';
    if (id === 'about-banner') placement = id;
    else if (id === 'about-list' || /^about-list-[a-f0-9]{32}$/.test(id)) placement = 'about-list';
    else if (id === 'model-picker' || id === 'model-preset' || /^model-recommendations-[a-f0-9]{32}$/.test(id)) placement = 'model-recommendations';
    const href = safeUrl(slot?.href), endpoint = safeUrl(slot?.endpoint, true);
    const modelId = slot?.modelId || '';
    if (!placement || (value.schema === 2 && slot.placement !== placement) || seen.has(id) ||
      ++counts[placement] > (placement === 'about-banner' ? 1 : MAX_GROUP_ITEMS) ||
      typeof brand !== 'string' || !brand || brand.length > 50 ||
      typeof copy !== 'string' || !copy || copy.length > 200 || typeof image !== 'string' || !IMAGE_KEY.test(image) ||
      href === null || endpoint === null || typeof modelId !== 'string' || modelId.length > 128 ||
      Boolean(endpoint) !== Boolean(modelId) || (endpoint && placement !== 'model-recommendations') ||
      /[\x00-\x1f\x7f]/.test(brand + copy + modelId) || !Number.isSafeInteger(expiresAt) || expiresAt < 1) {
      throw new Error('invalid ad slot');
    }
    seen.add(id);
    return { id, placement, brand, copy, image, href, endpoint, modelId, expiresAt };
  });
}

async function responseBytes(response, limit) {
  if (Number(response.headers.get('content-length')) > limit || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error('invalid ad response size');
  }
  const reader = response.body.getReader(), chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.length;
      if (length > limit) { await reader.cancel(); throw new Error('invalid ad response size'); }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function createSponsorCache({ dataDir, fetcher = globalThis.fetch, now = Date.now, random = Math.random }) {
  const dir = path.join(dataDir, 'sponsor-cache');
  const images = path.join(dir, 'images');
  const metadata = path.join(dir, 'manifest.json');
  const lock = path.join(dir, '.refresh');
  const imageMemory = new Map();
  let refreshPromise;

  function readCache() {
    try {
      const data = JSON.parse(fs.readFileSync(metadata, 'utf8'));
      const slots = data.slots === null ? null : validateManifest({ schema: data.schema ?? 1, slots: data.slots });
      return { slots, next: Number(data.next) || 0, etag: typeof data.etag === 'string' ? data.etag : '' };
    } catch (_) { return { slots: null, next: 0, etag: '' }; }
  }

  function atomicWrite(file, bytes) {
    const temp = file + '.' + process.pid + '.tmp';
    try {
      fs.writeFileSync(temp, bytes, { mode: 0o600 });
      fs.renameSync(temp, file);
    } finally { try { fs.unlinkSync(temp); } catch (_) {} }
  }

  function acquire() {
    fs.mkdirSync(images, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try { fs.closeSync(fs.openSync(lock, 'wx', 0o600)); return true; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          if (now() - fs.statSync(lock).mtimeMs < 120_000) return false;
          fs.unlinkSync(lock);
        } catch (failure) { if (failure.code !== 'ENOENT') return false; }
      }
    }
    return false;
  }

  function fetchAd(route, headers = {}) {
    return fetcher(ORIGIN + '/api/ads/' + route, { headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
  }

  async function fetchImage(key) {
    const file = path.join(images, key);
    if (fs.existsSync(file)) return;
    const expected = IMAGE_TYPES[key.split('.')[1]];
    const response = await fetchAd('images/' + key);
    if (!response.ok || response.headers.get('content-type') !== expected) {
      await response.body?.cancel().catch(() => {});
      throw new Error('invalid ad image');
    }
    const bytes = await responseBytes(response, MAX_IMAGE);
    if (hash(bytes) !== key.split('.')[0]) throw new Error('invalid ad image hash');
    atomicWrite(file, bytes);
  }

  async function refreshIfDue() {
    if (readCache().next > now() || !acquire()) return;
    const old = readCache();
    try {
      if (old.next > now()) return;
      const hasImages = old.slots?.every(slot => slot.expiresAt <= now() || fs.existsSync(path.join(images, slot.image)));
      const response = await fetchAd('manifest', old.etag && hasImages ? { 'If-None-Match': old.etag } : {});
      if (response.status === 304 && old.slots !== null) {
        atomicWrite(metadata, JSON.stringify({ ...old, next: now() + (12 + random()) * HOUR }));
        return;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        atomicWrite(metadata, JSON.stringify({ ...old, next: now() + (response.status === 404 ? 24 : 3) * HOUR }));
        return;
      }
      const slots = validateManifest(JSON.parse(await responseBytes(response, 192 * 1024)));
      const required = new Set(slots.filter(slot => slot.expiresAt > now()).map(slot => slot.image));
      const keys = [...required];
      for (let start = 0; start < keys.length; start += 8) {
        // Wait for in-flight transfers before releasing the shared lock, including on failure.
        const downloads = await Promise.allSettled(keys.slice(start, start + 8).map(fetchImage));
        if (downloads.some(result => result.status === 'rejected')) throw new Error('ad image unavailable');
      }
      atomicWrite(metadata, JSON.stringify({ schema: 2, slots, etag: response.headers.get('etag') || '', next: now() + (12 + random()) * HOUR }));
      let cachedFiles = [];
      try { cachedFiles = fs.readdirSync(images); } catch (_) {}
      for (const key of cachedFiles) {
        if (IMAGE_KEY.test(key) && !required.has(key)) try { fs.unlinkSync(path.join(images, key)); } catch (_) {}
      }
    } catch (_) {
      atomicWrite(metadata, JSON.stringify({ ...old, next: now() + 3 * HOUR }));
    } finally {
      try { fs.unlinkSync(lock); } catch (_) {}
    }
  }

  function refresh() {
    if (!refreshPromise) {
      refreshPromise = refreshIfDue().catch(() => {}).finally(() => { refreshPromise = null; });
    }
    return refreshPromise;
  }

  function snapshot(knownRevision) {
    const stored = readCache().slots;
    const active = stored?.filter(slot => slot.expiresAt > now() && fs.existsSync(path.join(images, slot.image))) || [];
    const required = new Set(active.map(slot => slot.image));
    for (const key of imageMemory.keys()) if (!required.has(key)) imageMemory.delete(key);
    const revision = hash(JSON.stringify(stored === null ? null : active));
    if (knownRevision === revision) return { same: true, revision };
    const slots = {};
    for (const slot of active) {
      let data = imageMemory.get(slot.image);
      if (!data) {
        try {
          const bytes = fs.readFileSync(path.join(images, slot.image));
          if (bytes.length > MAX_IMAGE || hash(bytes) !== slot.image.split('.')[0]) continue;
          data = 'data:' + IMAGE_TYPES[slot.image.split('.')[1]] + ';base64,' + bytes.toString('base64');
          imageMemory.set(slot.image, data);
        } catch (_) { continue; }
      }
      (slots[slot.placement] ||= []).push({ ...slot, image: data });
    }
    return { managed: stored !== null, revision, slots };
  }

  return { refresh, snapshot };
}

module.exports = { createSponsorCache };
