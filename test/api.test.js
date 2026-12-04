'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { api, TOKEN, CONTROL_CHARS, mkPlatform, startServer, jsonRoutes } = require('./helpers');

const ESC = String.fromCharCode(27);
const AC = 'DEVICE_AIR_CONDITIONER';

test('API client is bounded: no redirects, timeout and response size limit', () => {
  const client = new api.ThinQApi(TOKEN, 'DE', 'client-id');
  assert.equal(client.http.defaults.maxRedirects, 0);
  assert.ok(client.http.defaults.timeout > 0);
  assert.ok(client.http.defaults.maxContentLength > 0);
  assert.ok(client.http.defaults.maxBodyLength > 0);
});

test('redirects are not followed, so the token never reaches another host', async t => {
  const other = await startServer(t, (req, res) => res.end('{}'));
  const redirecting = await startServer(t, (req, res) => {
    res.writeHead(302, { Location: `${other.url}/elsewhere` });
    res.end();
  });
  const { platform } = mkPlatform(redirecting.url);
  await assert.rejects(platform.thinqApi.getDevices());
  await assert.rejects(platform.thinqApi.controlDevice('device-0001', { a: 1 }));
  assert.equal(other.requests.length, 0);
});

test('a hanging server is abandoned after the timeout', async t => {
  const silent = await startServer(t, () => { /* never answers */ });
  const { platform } = mkPlatform(silent.url);
  platform.thinqApi.http.defaults.timeout = 200;
  await assert.rejects(platform.thinqApi.getDevices(), err => ['ECONNABORTED', 'ETIMEDOUT'].includes(err.code));
});

test('oversized and endless responses are rejected', async t => {
  const big = await startServer(t, (req, res) => res.end(`{"response":"${'A'.repeat(3 * 1024 * 1024)}"}`));
  let { platform } = mkPlatform(big.url);
  await assert.rejects(platform.thinqApi.getDeviceStatus('device-0001'));

  const endless = await startServer(t, (req, res) => {
    res.writeHead(200);
    const timer = setInterval(() => res.write('A'.repeat(65536)), 1);
    res.on('close', () => clearInterval(timer));
  });
  ({ platform } = mkPlatform(endless.url));
  platform.thinqApi.http.defaults.timeout = 5000;
  await assert.rejects(platform.thinqApi.getDeviceStatus('device-0001'));
});

test('device ids are encoded so requests stay on /devices/<id>/...', async t => {
  const server = await startServer(t, jsonRoutes({}));
  const { platform } = mkPlatform(server.url);
  for (const id of ['../../admin', 'a/b', 'a?x=1', 'a#f', '%2e%2e']) {
    await platform.thinqApi.getDeviceStatus(id);
    await platform.thinqApi.getDeviceProfile(id);
    await platform.thinqApi.controlDevice(id, {});
  }
  for (const r of server.requests) {
    assert.match(r.url, /^\/devices\/[^/?#]+\/(state|profile|control)$/);
    assert.equal(r.headers.authorization, `Bearer ${TOKEN}`);
  }
});

test('device list: malformed entries are dropped and text fields are cleaned', async t => {
  const server = await startServer(t, jsonRoutes({
    '/devices': {
      response: [
        { deviceId: 'device-0001', deviceInfo: { deviceType: AC, alias: `Living${ESC}[31m\nRoom`, modelName: 'M' } },
        { deviceId: 'bad\nid', deviceInfo: { deviceType: AC } },
        { deviceId: 42 }, null, 'text', [],
        { deviceId: 'device-0002' },
        { deviceId: 'device-0003', deviceInfo: { alias: 'x'.repeat(500), reportable: 'yes' } },
      ],
    },
  }));
  const { platform } = mkPlatform(server.url);
  const devices = await platform.thinqApi.getDevices();
  assert.deepEqual(devices.map(d => d.deviceId), ['device-0001', 'device-0002', 'device-0003']);
  assert.equal(devices[0].alias, 'Living[31mRoom');
  assert.equal(devices[1].alias, '');
  assert.ok(devices[2].alias.length <= 64);
  assert.equal(devices[2].reportable, true);
});

test('non-object API payloads are treated as empty', async t => {
  for (const payload of ['text', null, [], { response: 'x' }, { response: [1, 2] }]) {
    const server = await startServer(t, jsonRoutes({ '/devices': payload, '/devices/d1/state': payload }));
    const { platform } = mkPlatform(server.url);
    assert.deepEqual(await platform.thinqApi.getDevices(), []);
    assert.deepEqual(await platform.thinqApi.getDeviceStatus('d1'), {});
  }
});

test('control error detail is single-line, bounded and token-free', async t => {
  const server = await startServer(t, (req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `${ESC}[31mX\nY${'Z'.repeat(50000)}` } }));
  });
  const { platform } = mkPlatform(server.url);
  const err = await platform.thinqApi.controlDevice('device-0001', {}).catch(e => e);
  const detail = api.controlErrorDetail(err);
  assert.doesNotMatch(detail, CONTROL_CHARS);
  assert.ok(detail.length < 2000);
  assert.ok(!detail.includes(TOKEN));
  assert.match(detail, /^400: /);
});
