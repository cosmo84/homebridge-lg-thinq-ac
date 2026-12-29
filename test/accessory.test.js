'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { hap, mkAccessory, tick, fixture } = require('./helpers');

const C = hap.Characteristic;
const realProfile = fixture('aircon-profile.json').response;

/** Sends a value the way a paired HomeKit controller does (HAP validates it first). */
const controllerSet = (service, char, value) => service.getCharacteristic(char).handleSetRequest(value, {});
/** Sets a value from inside Homebridge (other plugins, setValue()), which HAP does not validate. */
const internalSet = (service, char, value) => service.getCharacteristic(char).handleSetRequest(value);

test('real device profile: capabilities and HomeKit bounds', () => {
  const { ac, service } = mkAccessory(realProfile);
  assert.equal(ac.caps.swingField, 'rotateUpDown');
  assert.deepEqual(ac.windStrengthPct, { LOW: 25, MID: 50, HIGH: 75, AUTO: 100 });
  assert.deepEqual([...ac.caps.modes].sort(), ['AIR_DRY', 'AUTO', 'COOL', 'FAN', 'HEAT']);
  assert.deepEqual(ac.caps.heatTempRange, { min: 16, max: 30, step: 0.5 });
  assert.deepEqual(ac.caps.coolTempRange, { min: 18, max: 30, step: 0.5 });
  const cool = service.getCharacteristic(C.CoolingThresholdTemperature).props;
  assert.deepEqual([cool.minValue, cool.maxValue, cool.minStep], [18, 30, 0.5]);
  assert.equal(service.getCharacteristic(C.RotationSpeed).props.minStep, 25);
});

test('controls send the expected commands', async () => {
  const { service, sent } = mkAccessory(realProfile);
  await controllerSet(service, C.Active, C.Active.ACTIVE);
  await controllerSet(service, C.TargetHeaterCoolerState, C.TargetHeaterCoolerState.HEAT);
  await controllerSet(service, C.HeatingThresholdTemperature, 21.5);
  await controllerSet(service, C.RotationSpeed, 50);
  await controllerSet(service, C.SwingMode, C.SwingMode.SWING_ENABLED);
  await controllerSet(service, C.Active, C.Active.INACTIVE);
  await service.getCharacteristic(C.Active).setValue(true);
  await tick(20);
  assert.deepEqual(sent, [
    { operation: { airConOperationMode: 'POWER_ON' } },
    { airConJobMode: { currentJobMode: 'HEAT' } },
    { temperature: { targetTemperature: 21.5 } },
    { airFlow: { windStrength: 'MID' } },
    { windDirection: { rotateUpDown: true } },
    { operation: { airConOperationMode: 'POWER_OFF' } },
    { operation: { airConOperationMode: 'POWER_ON' } },
  ]);
});

test('invalid values set from inside Homebridge are refused, not forwarded', async () => {
  const { service, sent } = mkAccessory(realProfile);
  const attempts = [
    [C.Active, [2, -1, 'on', null, NaN, {}]],
    [C.TargetHeaterCoolerState, [3, 7, -1, 'HEAT', null]],
    [C.CoolingThresholdTemperature, [-1, 1e9, 17.9, 30.1, NaN, Infinity, '22', null, true]],
    [C.HeatingThresholdTemperature, [15.9, 31, NaN, '22']],
    [C.RotationSpeed, [-1, 101, NaN, '50', null]],
    [C.SwingMode, [2, 'on', null]],
  ];
  for (const [char, values] of attempts) {
    for (const value of values) {
      await assert.rejects(internalSet(service, char, value), `${char.name ?? char.UUID} accepted ${String(value)}`);
    }
  }
  await tick(20);
  assert.deepEqual(sent, []);
});

test('scene with many simultaneous writes sends them one at a time', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const { ac, service } = mkAccessory(realProfile);
  ac.platform.thinqApi.controlDevice = async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await tick(1);
    inFlight--;
  };
  await Promise.all(Array.from({ length: 200 }, (_, i) => controllerSet(service, C.Active, i % 2)));
  assert.equal(maxInFlight, 1);
});

test('state updates ignore values of the wrong type', () => {
  const { ac, service } = mkAccessory(realProfile);
  ac.updateState({
    operation: { airConOperationMode: 'POWER_ON' },
    temperature: { currentTemperature: 'hot', targetTemperature: NaN },
    airConJobMode: { currentJobMode: { x: 1 } },
    airFlow: { windStrength: 7 },
    windDirection: { rotateUpDown: 'true' },
  });
  assert.equal(ac.state.isOn, true);
  assert.equal(ac.state.currentTempC, 22);
  assert.equal(ac.state.targetTempC, 22);
  assert.equal(ac.state.mode, 'COOL');
  assert.equal(ac.state.windStrength, 'AUTO');
  assert.equal(ac.state.swingUpDown, false);

  ac.updateState(JSON.parse('{"airFlow":{"windStrength":"__proto__"}}'));
  assert.equal(service.getCharacteristic(C.RotationSpeed).value, 100);

  ac.updateState({ temperature: { currentTemperature: 23.5, targetTemperature: 24 }, airConJobMode: { currentJobMode: 'HEAT' } });
  assert.equal(service.getCharacteristic(C.CurrentTemperature).value, 23.5);
  assert.equal(service.getCharacteristic(C.HeatingThresholdTemperature).value, 24);
  assert.equal(ac.state.lastConventionalMode, 'HEAT');
});

test('hostile profiles cannot unlock features or break HomeKit bounds', () => {
  const profile = JSON.parse(`{"property":[
    {"__proto__":{"airFlow":{"windStrength":{"mode":["w"]}}}},
    {"temperature":{
      "coolTargetTemperature":{"value":{"w":{"min":30,"max":18,"step":0}}},
      "heatTargetTemperature":{"value":{"w":{"min":16,"max":30,"step":-1}}}}},
    {"airConJobMode":{"currentJobMode":{"mode":["w"],"value":{"w":["COOL",{"x":1},"HEAT"]}}}},
    {"windDirection":{"rotateUpDown":{"mode":"w"}}}
  ]}`);
  const { ac, service } = mkAccessory(profile);
  assert.equal(service.testCharacteristic(C.RotationSpeed), false);
  assert.equal(service.testCharacteristic(C.SwingMode), false);
  assert.equal(ac.caps.coolTempRange, undefined);
  assert.deepEqual(ac.caps.heatTempRange, { min: 16, max: 30, step: 0.5 });
  assert.deepEqual([...ac.caps.modes], ['COOL', 'HEAT']);
});

test('writable wind strength without any known value exposes no speed control', () => {
  const { service } = mkAccessory({ property: { airFlow: { windStrength: { mode: ['w'], value: { w: ['TURBO'] } } } } });
  assert.equal(service.testCharacteristic(C.RotationSpeed), false);
});

// HAP snaps RotationSpeed to multiples of minStep and caps it at the last
// multiple below maxValue. With six speeds a 17-step slider ended at 85, so
// AUTO (100) could neither be shown nor selected from HomeKit.
test('every named wind strength survives a HomeKit round trip', async () => {
  const sixSpeeds = { property: { airFlow: { windStrength: {
    mode: ['r', 'w'], value: { w: ['LOW', 'LOW_MID', 'MID', 'MID_HIGH', 'HIGH', 'AUTO'] },
  } } } };
  const cases = [
    ['four speeds (real profile)', realProfile, ['LOW', 'MID', 'HIGH', 'AUTO']],
    ['six speeds', sixSpeeds, ['LOW', 'LOW_MID', 'MID', 'MID_HIGH', 'HIGH', 'AUTO']],
    ['no profile (all speeds exposed)', undefined, ['LOW', 'LOW_MID', 'MID', 'MID_HIGH', 'HIGH', 'AUTO']],
  ];
  for (const [label, profile, speeds] of cases) {
    const { ac, service, sent } = mkAccessory(profile);
    const speed = service.getCharacteristic(C.RotationSpeed);
    const warnings = [];
    speed.on('characteristic-warning', (_type, message) => warnings.push(message));
    for (const name of speeds) {
      ac.updateState({ airFlow: { windStrength: name } });
      // What HomeKit shows for this speed, sent back as a controller would.
      await controllerSet(service, C.RotationSpeed, speed.value);
      await tick();
      assert.deepEqual(sent.at(-1), { airFlow: { windStrength: name } }, `${label}: ${name} shown as ${speed.value}`);
    }
    assert.deepEqual(warnings, [], `${label}: HAP had to correct a value`);
  }
});

// Deterministic fuzzing of profile and state data from the ThinQ API.
test('fuzz: random profiles and states keep HomeKit values sane', async () => {
  let seed = 1337;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const pick = list => list[Math.floor(rnd() * list.length)];
  const KEYS = ['property', 'airConJobMode', 'currentJobMode', 'operation', 'airConOperationMode', 'temperature',
    'currentTemperature', 'targetTemperature', 'coolTargetTemperature', 'heatTargetTemperature', 'autoTargetTemperature',
    'airFlow', 'windStrength', 'windDirection', 'rotateUpDown', 'rotateLeftRight', 'mode', 'value', 'w', 'min', 'max', 'step',
    '__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty'];
  const LEAVES = [null, true, false, 0, -1, 1e308, -1e308, 0.5, 16, 18, 30, 1e-300, 'w', 'r', ['w'], ['r', 'w'],
    'COOL', 'HEAT', 'AUTO', 'FAN', 'AIR_DRY', 'LOW', 'MID', 'HIGH', '__proto__', 'POWER_ON', 'POWER_OFF', '', 'x'.repeat(5000), {}, [], [{}]];
  const gen = depth => {
    if (depth > 5 || rnd() < 0.3) return pick(LEAVES);
    if (rnd() < 0.2) return Array.from({ length: Math.floor(rnd() * 4) }, () => gen(depth + 1));
    const obj = {};
    for (let i = 1 + Math.floor(rnd() * 4); i > 0; i--) {
      Object.defineProperty(obj, pick(KEYS), { value: gen(depth + 1), enumerable: true, configurable: true, writable: true });
    }
    return obj;
  };
  const viaJson = value => JSON.parse(JSON.stringify(value));

  const checkService = (service, label) => {
    for (const ch of service.characteristics) {
      const { value, props } = ch;
      if (typeof value === 'number') assert.ok(Number.isFinite(value), `${label}: ${ch.displayName}=${value}`);
      assert.ok(value === null || typeof value !== 'object', `${label}: ${ch.displayName} holds an object`);
      for (const key of ['minValue', 'maxValue', 'minStep']) {
        if (props[key] !== undefined) assert.ok(Number.isFinite(props[key]), `${label}: ${ch.displayName}.${key}`);
      }
      if (props.minStep !== undefined) assert.ok(props.minStep > 0, `${label}: ${ch.displayName}.minStep`);
      if (props.minValue !== undefined && props.maxValue !== undefined) {
        assert.ok(props.minValue <= props.maxValue, `${label}: ${ch.displayName} min > max`);
      }
      if (props.validValues) assert.ok(props.validValues.length > 0, `${label}: empty validValues`);
    }
  };

  const prototypeBefore = Object.getOwnPropertyNames(Object.prototype).join();
  for (let i = 0; i < 400; i++) {
    const profile = viaJson(rnd() < 0.5 ? { property: gen(0) } : gen(0));
    const { ac, service, sent } = mkAccessory(profile);
    checkService(service, `profile #${i}`);
    for (let j = 0; j < 4; j++) {
      ac.updateState(viaJson(gen(0)));
      checkService(service, `state #${i}.${j}`);
    }
    for (const ch of service.characteristics) {
      if (!ch.props.perms.includes('pw')) continue;
      for (const value of [pick([0, 1, 2, 3, 18, 25.5, 30, 50, 100]), -1, 1e9, NaN, 'x', null, true, {}]) {
        await ch.handleSetRequest(value).catch(() => {});
      }
    }
    await tick();
    for (const body of sent) {
      const temp = body.temperature?.targetTemperature;
      if (body.temperature) assert.ok(Number.isFinite(temp) && temp >= 0 && temp <= 50, `sent temperature ${temp}`);
      if (body.airFlow) assert.ok(['LOW', 'LOW_MID', 'MID', 'MID_HIGH', 'HIGH', 'AUTO'].includes(body.airFlow.windStrength));
      if (body.airConJobMode) assert.ok(['COOL', 'HEAT', 'AUTO'].includes(body.airConJobMode.currentJobMode));
      if (body.operation) assert.ok(['POWER_ON', 'POWER_OFF'].includes(body.operation.airConOperationMode));
      if (body.windDirection) assert.ok(Object.values(body.windDirection).every(v => typeof v === 'boolean'));
    }
  }
  assert.equal(Object.getOwnPropertyNames(Object.prototype).join(), prototypeBefore);
  assert.equal(({}).w, undefined);
});
