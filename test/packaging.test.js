'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

// Homebridge passes its API in at runtime. Installs that keep Homebridge in a
// separate node_modules tree cannot resolve the package from here, so the
// compiled plugin may import types from it but must never load it.
test('the compiled plugin loads without resolving the homebridge package', () => {
  const script = `
    const Module = require('node:module');
    const resolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...args) {
      if (request === 'homebridge' || request.startsWith('homebridge/')) {
        throw new Error('runtime import of homebridge');
      }
      return resolve.call(this, request, ...args);
    };
    const plugin = require(${JSON.stringify(path.join(__dirname, '..', 'dist', 'index.js'))});
    process.stdout.write(typeof (plugin.default ?? plugin));
  `;
  assert.equal(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', stdio: 'pipe' }), 'function');
});

// The Homebridge UI reads these keywords. With neither it reports that the plugin
// has no Matter support; with only supports-matter it turns HomeKit off by default
// for new child bridges.
test('package keywords announce both HomeKit and Matter support', () => {
  const { keywords } = require('../package.json');
  assert.ok(keywords.includes('supports-matter'));
  assert.ok(keywords.includes('supports-hap'));
});
