import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { installSolarisId } from './solaris-id.js';
import { originCsrf } from './staff.js';

const base = new URL('https://links.example.test');
const settings = {
  enabled: true, issuer: 'https://identity.example.test/realms/solaris-id',
  clientId: 'solarlink', clientSecret: 'test-only'
};

async function serve(t, enabled, accountLinked) {
  const app = express();
  const pool = {
    execute: async (sql, parameters) => {
      assert.match(sql, /FROM solaris_id_accounts WHERE user_id=\?/);
      assert.deepEqual(parameters, ['5']);
      return [accountLinked ? [{ linked: 1 }] : []];
    }
  };
  const auth = (req, res, next) => {
    if (!req.get('test-session')) return res.sendStatus(401);
    req.account = { id: '5' };
    next();
  };
  installSolarisId(app, { settings: { ...settings, enabled }, base, pool, auth, csrf: originCsrf(base.origin) });
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('Solaris ID routes are absent when the provider is disabled', async t => {
  const url = await serve(t, false, false);
  assert.deepEqual(await fetch(url + '/api/auth/providers').then(res => res.json()), { solarisId: false });
  assert.equal((await fetch(url + '/auth/solaris-id')).status, 404);
  assert.equal((await fetch(url + '/api/auth/solaris-id/status')).status, 404);
});

test('Solaris ID connection status and linking require a live local account', async t => {
  const linked = await serve(t, true, true);
  const unlinked = await serve(t, true, false);
  const status = '/api/auth/solaris-id/status';
  assert.deepEqual(await fetch(linked + '/api/auth/providers').then(res => res.json()), { solarisId: true });
  assert.equal((await fetch(linked + status)).status, 401);
  for (const [url, expected] of [[linked, true], [unlinked, false]]) {
    const response = await fetch(url + status, { headers: { 'test-session': 'active' } });
    assert.deepEqual(await response.json(), { linked: expected });
  }
  const link = linked + '/auth/solaris-id/link';
  assert.equal((await fetch(link, { method: 'POST', headers: { Origin: base.origin } })).status, 401);
  assert.equal((await fetch(link, {
    method: 'POST', headers: { Origin: 'https://elsewhere.example.test', 'test-session': 'active' }
  })).status, 403);
});
