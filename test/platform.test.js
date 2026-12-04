'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TOKEN, CONTROL_CHARS, mkPlatform, startServer, jsonRoutes, tick } = require('./helpers');

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const AC = 'DEVICE_AIR_CONDITIONER';

const unhandled = [];
process.on('unhandledRejection', err => unhandled.push(err));

test('missing or malformed token: plugin stays idle and says why', async () => {
  for (const config of [{}, { accessToken: '' }, { accessToken: 42 }, { accessToken: 'a b' }, { accessToken: 'tok\r\nX-Injected: 1' }]) {
    const { platform, log, homebridge } = mkPlatform(undefined, config);
    let called = false;
    platform.thinqApi.getDevices = async () => { called = true; return []; };
    homebridge.handlers.didFinishLaunching();
    await tick();
    assert.equal(called, false, JSON.stringify(config));
    assert.ok(log.lines.some(l => l.startsWith('E ') && l.includes('accessToken')));
  }
});

test('token is trimmed and the country code validated', () => {
  let { platform, log } = mkPlatform(undefined, { accessToken: ` ${TOKEN}\n`, countryCode: 'D\r\nE' });
  assert.equal(platform.thinqApi.http.defaults.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(platform.thinqApi.http.defaults.headers['x-country'], 'DE');
  assert.ok(log.lines.some(l => l.startsWith('W ') && l.includes('countryCode')));

  ({ platform } = mkPlatform(undefined, { accessToken: TOKEN, countryCode: ' us ' }));
  assert.equal(platform.thinqApi.http.defaults.headers['x-country'], 'US');
  assert.equal(platform.thinqApi.http.defaults.baseURL, 'https://api-aic.lgthinq.com');
});

test('discovery survives duplicates, garbage and hostile names', async t => {
  const device = (id, alias) => ({ deviceId: id, deviceInfo: { deviceType: AC, alias } });
  const server = await startServer(t, jsonRoutes({
    '/devices': {
      response: [
        device('device-0001', `${ESC}]0;title${BEL}${ESC}[2J\n[Homebridge] forged line`),
        device('device-0001', 'Duplicate'),
        null, 'x', { deviceId: 'device-0002', deviceInfo: { deviceType: 'DEVICE_WASHER' } },
      ],
    },
    '/devices/device-0001/profile': { response: JSON.parse('{"property":{"__proto__":{"x":1}}}') },
  }));
  const { platform, log, homebridge } = mkPlatform(server.url);
  homebridge.handlers.didFinishLaunching();
  await tick(300);
  clearInterval(platform.pollTimer);

  assert.equal(homebridge.registered.size, 1);
  assert.equal(server.requests.filter(r => r.url.endsWith('/profile')).length, 1);
  for (const line of log.lines) {
    assert.doesNotMatch(line, CONTROL_CHARS, line);
  }
  assert.equal(unhandled.length, 0, String(unhandled[0]));
});

test('discovery sets up at most 100 devices', async t => {
  const many = Array.from({ length: 160 }, (_, i) => ({ deviceId: `device-${i}`, deviceInfo: { deviceType: AC, alias: `AC ${i}` } }));
  const server = await startServer(t, jsonRoutes({ '/devices': { response: many } }));
  const { platform, log, homebridge } = mkPlatform(server.url);
  homebridge.handlers.didFinishLaunching();
  for (let i = 0; i < 100 && homebridge.registered.size < 100; i++) {
    await tick(50);
  }
  await tick(200);
  clearInterval(platform.pollTimer);
  assert.equal(homebridge.registered.size, 100);
  assert.ok(log.lines.some(l => l.startsWith('W ') && l.includes('100')));
});

test('one device failing setup does not stop the others', async t => {
  const server = await startServer(t, jsonRoutes({
    '/devices': { response: [
      { deviceId: 'device-0001', deviceInfo: { deviceType: AC, alias: 'First' } },
      { deviceId: 'device-0002', deviceInfo: { deviceType: AC, alias: 'Second' } },
    ] },
  }));
  const { platform, log, homebridge } = mkPlatform(server.url);
  const register = homebridge.registerPlatformAccessories;
  let calls = 0;
  homebridge.registerPlatformAccessories = (...args) => {
    if (calls++ === 0) throw new Error('bridge refused');
    return register(...args);
  };
  homebridge.handlers.didFinishLaunching();
  await tick(300);
  clearInterval(platform.pollTimer);
  assert.equal(homebridge.registered.size, 1);
  assert.ok(log.lines.some(l => l.startsWith('E ') && l.includes('Setup failed')));
  assert.equal(unhandled.length, 0, String(unhandled[0]));
});

test('poll rounds never overlap', async () => {
  const { platform } = mkPlatform(undefined);
  platform.deviceAccessories.set('device-0001', { updateState() {} });
  let inFlight = 0;
  let maxInFlight = 0;
  platform.thinqApi.getDeviceStatus = async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await tick(30);
    inFlight--;
    return {};
  };
  await Promise.all([platform.pollAllDevices(), platform.pollAllDevices(), platform.pollAllDevices()]);
  assert.equal(maxInFlight, 1);
});

test('a non-Error thrown while polling is logged, not left unhandled', async () => {
  const { platform, log } = mkPlatform(undefined);
  platform.deviceAccessories.set('device-0001', { updateState() { throw null; } });
  platform.thinqApi.getDeviceStatus = async () => ({});
  await platform.pollAllDevices();
  assert.ok(log.lines.some(l => l.includes('Poll failed')));
  assert.equal(unhandled.length, 0, String(unhandled[0]));
});
