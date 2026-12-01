'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeCustomModel, addCustomModel } = require('../scripts/lib');

const model = { id: 'vendor/model', url: 'https://relay.example/v1', apiKey: 'fixture-key' };

test('manual model configuration accepts base URLs and full chat endpoints', () => {
  assert.deepEqual(normalizeCustomModel({ ...model, supportsImages: true }), {
    id: model.id, name: model.id, vendor: 'Custom', url: 'https://relay.example/v1/chat/completions',
    apiKey: model.apiKey, useCustomProtocol: false, supportsToolCall: true, supportsImages: true, supportsReasoning: false,
  });
  assert.equal(normalizeCustomModel({ ...model, url: 'https://relay.example' }).url, 'https://relay.example/v1/chat/completions');
  assert.equal(normalizeCustomModel({ ...model, url: 'https://relay.example/proxy/v1/chat/completions/' }).url, 'https://relay.example/proxy/v1/chat/completions');
  assert.equal(normalizeCustomModel({ ...model, supportsToolCall: false }).supportsToolCall, false);
  for (const url of ['file:///tmp/models', 'https://user:pass@relay.example', 'https://relay.example/?key=fixture', 'https://relay.example/v1/responses']) {
    assert.throws(() => normalizeCustomModel({ ...model, url }), /接口地址/);
  }
  assert.throws(() => normalizeCustomModel({ ...model, apiKey: 'bad\nkey' }), /API Key/);
  assert.throws(() => normalizeCustomModel({ ...model, id: ' ' }), /模型 ID/);
});

test('adding or explicitly replacing a model preserves the wrapper and unrelated entries', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-custom-models-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'models.json');
  const existing = { id: 'existing', exampleMetadata: true };
  const wrapper = { models: [existing], availableModels: [{ id: 'available' }] };
  fs.writeFileSync(file, JSON.stringify(wrapper));

  const added = addCustomModel(file, model);
  assert.equal(added.replaced, false);
  assert.ok(!JSON.stringify(added).includes(model.apiKey));
  const afterAdd = fs.readFileSync(file, 'utf8');
  const next = { ...model, url: 'https://other.example' };
  assert.deepEqual(addCustomModel(file, next), { confirmationRequired: true });
  assert.equal(fs.readFileSync(file, 'utf8'), afterAdd);
  assert.equal(addCustomModel(file, { ...next, replace: true }).replaced, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    ...wrapper, models: [existing, normalizeCustomModel(next)],
  });
});
