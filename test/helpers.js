'use strict';
// Shared fixtures for the test suite. Tests run against the compiled output in
// dist/, so `npm test` builds first.

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Use the exact HAP-NodeJS that Homebridge itself ships with, so the tests see
// the same characteristic validation the plugin meets at runtime.
const hapPath = require.resolve('@homebridge/hap-nodejs', {
  paths: [path.dirname(require.resolve('homebridge'))],
});
const hap = require(hapPath);
hap.HAPStorage.setCustomStoragePath(fs.mkdtempSync(path.join(os.tmpdir(), 'lg-thinq-test-')));

const dist = path.join(__dirname, '..', 'dist');
const { LgThinQAcPlatform } = require(path.join(dist, 'platform'));
const { AirConditionerAccessory } = require(path.join(dist, 'accessory'));
const api = require(path.join(dist, 'api'));

const TOKEN = 'test-token-0123456789';

function mkLog() {
  const lines = [];
  const at = level => (...args) => lines.push(`${level} ${args.map(String).join(' ')}`);
  return { lines, info: at('I'), warn: at('W'), error: at('E'), debug: at('D'), success: at('S'), log: at('L') };
}

/** Minimal stand-in for Homebridge's PlatformAccessory, backed by a real HAP accessory. */
class FakePlatformAccessory {
  constructor(name, uuid) {
    this._accessory = new hap.Accessory(name, uuid);
    this.UUID = uuid;
    this.displayName = name;
    this.context = {};
    this.category = 1;
  }

  getService(service) {
    return this._accessory.getService(service);
  }

  addService(service) {
    return this._accessory.addService(service);
  }
}

/** Minimal stand-in for Homebridge's API object. */
function mkHomebridgeApi() {
  const handlers = {};
  const registered = new Set();
  return {
    hap,
    handlers,
    registered,
    platformAccessory: FakePlatformAccessory,
    on: (event, fn) => { handlers[event] = fn; },
    // Like the real bridge, registering a second accessory with the same UUID throws.
    registerPlatformAccessories: (_plugin, _platform, accessories) => {
      for (const a of accessories) {
        if (registered.has(a.UUID)) {
          throw new Error('Cannot add a bridged Accessory with the same UUID');
        }
        registered.add(a.UUID);
      }
    },
    updatePlatformAccessories: () => {},
  };
}

/** Starts a local HTTP server standing in for the ThinQ API. Close it with `server.close()`. */
function startServer(t, handler) {
  return new Promise(resolve => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, headers: req.headers, body });
        handler(req, res, body);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      t.after(() => {
        server.closeAllConnections();
        server.close();
      });
      resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

/** JSON handler: `routes` maps a request path to the response body (or a function returning it). */
function jsonRoutes(routes) {
  return (req, res, body) => {
    const route = routes[req.url];
    const value = typeof route === 'function' ? route(req, body) : route;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(value === undefined ? { response: {} } : value));
  };
}

/** A platform whose API client talks to `baseUrl` instead of LG. */
function mkPlatform(baseUrl, config = { accessToken: TOKEN, countryCode: 'DE' }) {
  const log = mkLog();
  const homebridge = mkHomebridgeApi();
  const platform = new LgThinQAcPlatform(log, config, homebridge);
  if (baseUrl) {
    platform.thinqApi.http.defaults.baseURL = baseUrl;
  }
  return { platform, log, homebridge };
}

/** An accessory wired to a recording fake of the ThinQ API. */
function mkAccessory(profile, { status = {}, device = {} } = {}) {
  const sent = [];
  const log = mkLog();
  const platform = {
    log,
    api: { hap },
    Service: hap.Service,
    Characteristic: hap.Characteristic,
    thinqApi: {
      getDeviceStatus: async () => status,
      controlDevice: async (_deviceId, body) => { sent.push(body); },
    },
  };
  const info = { deviceId: 'device-0001', alias: 'Living Room', modelName: 'Model', deviceType: 'DEVICE_AIR_CONDITIONER', reportable: true, ...device };
  const accessory = new hap.Accessory(info.alias || 'Test', hap.uuid.generate(`${info.deviceId}-${Math.random()}`));
  const ac = new AirConditionerAccessory(platform, accessory, info, profile);
  return { ac, accessory, service: accessory.getService(hap.Service.HeaterCooler), sent, log };
}

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

/** Matches the characters that must never appear in a log line built from remote data. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]|\n/;

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

module.exports = {
  hap, api, TOKEN, CONTROL_CHARS,
  mkLog, mkHomebridgeApi, mkPlatform, mkAccessory, startServer, jsonRoutes, tick, fixture,
};
