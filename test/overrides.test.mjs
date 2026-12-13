import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localOverride } from '../js/overrides.js';

// Page addresses as the browser has them (a URL has the same hostname and search as location).
const page = (address) => new URL(address);

test('development settings work when the page is served from this computer', () => {
  for (const host of ['localhost:8080', '127.0.0.1:8080', '[::1]:8080']) {
    assert.equal(localOverride('horizon', page(`http://${host}/?horizon=http://localhost:8082/v1/`)), 'http://localhost:8082/v1/');
    assert.equal(localOverride('terrain', page(`http://${host}/batch.html?terrain=http://127.0.0.1:8081&lang=is`)), 'http://127.0.0.1:8081');
  }
});

test('anywhere else they are ignored, with a note in the console', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  for (const site of ['https://tf5nn.github.io/sightline/', 'https://localhost.example.com/', 'http://192.168.1.20:8080/']) {
    assert.equal(localOverride('horizon', page(`${site}?horizon=https://example.com/#a=64.1,-21.9`)), null);
    assert.equal(localOverride('terrain', page(`${site}?terrain=https://example.com`)), null);
  }
  assert.equal(warn.mock.callCount(), 6);
});

test('no setting in the address: nothing, and no note', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(localOverride('horizon', page('https://tf5nn.github.io/sightline/?lang=en#a=64.1,-21.9')), null);
  assert.equal(localOverride('terrain', page('http://localhost:8080/')), null);
  assert.equal(warn.mock.callCount(), 0);
});
