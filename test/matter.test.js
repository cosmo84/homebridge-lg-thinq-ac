'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { mkAccessory, mkPlatform, startServer, jsonRoutes, hap, TOKEN, tick } = require('./helpers');
const { MatterAirConditionerAccessory, isMatterEnabled } = require(
  path.join(__dirname, '..', 'dist', 'matter'),
);

const HANDLER_FOR_ATTR = {
  thermostat: {
    systemMode: ['systemModeChange', (v, old) => ({ systemMode: v, oldSystemMode: old })],
    occupiedCoolingSetpoint: [
      'occupiedCoolingSetpointChange',
      (v, old) => ({ occupiedCoolingSetpoint: v, oldOccupiedCoolingSetpoint: old }),
    ],
    occupiedHeatingSetpoint: [
      'occupiedHeatingSetpointChange',
      (v, old) => ({ occupiedHeatingSetpoint: v, oldOccupiedHeatingSetpoint: old }),
    ],
  },
  fanControl: {
    fanMode: ['fanModeChange', (v, old) => ({ fanMode: v, oldFanMode: old })],
    percentSetting: [
      'percentSettingChange',
      (v, old) => ({ percentSetting: v, oldPercentSetting: old }),
    ],
  },
};

/**
 * Mock Homebridge Matter API whose updateAccessoryState() invokes registered
 * attribute-change handlers for changed attributes, matching Homebridge's
 * ThermostatBehavior and FanControlBehavior.
 */
function mkMockMatterApi({ asyncDispatch = false } = {}) {
  const registered = [];
  const byUuid = new Map();
  const stateByUuid = new Map();
  const stateUpdates = [];
  const makeType = (label, composed = []) => ({
    label,
    composed,
    with(...args) {
      return makeType(label, [...composed, ...args]);
    },
  });
  const makeServer = (name) => ({
    name,
    features: [],
    with(...features) {
      return { name, features };
    },
  });
  return {
    registered,
    stateUpdates,
    api: {
      isMatterEnabled: () => true,
      matter: {
        uuid: hap.uuid,
        deviceTypes: {
          RoomAirConditioner: makeType('RoomAirConditioner'),
        },
        deviceRequirements: {
          RoomAirConditioner: {
            ThermostatServer: makeServer('ThermostatServer'),
            FanControlServer: makeServer('FanControlServer'),
          },
        },
        registerPlatformAccessories: async (_plugin, _platform, accessories) => {
          for (const acc of accessories) {
            registered.push(acc);
            byUuid.set(acc.UUID, acc);
            const clone = {};
            for (const [cluster, attrs] of Object.entries(acc.clusters || {})) {
              clone[cluster] = { ...attrs };
            }
            stateByUuid.set(acc.UUID, clone);
          }
        },
        updateAccessoryState: async (uuid, cluster, attributes) => {
          stateUpdates.push({ uuid, cluster, attributes });
          const acc = byUuid.get(uuid);
          const clusters = stateByUuid.get(uuid);
          if (!acc || !clusters) return;
          const prev = clusters[cluster] || (clusters[cluster] = {});
          const changed = [];
          for (const [attr, value] of Object.entries(attributes)) {
            if (prev[attr] !== value) {
              const oldValue = prev[attr];
              prev[attr] = value;
              changed.push([attr, value, oldValue]);
            }
          }
          const clusterHandlers = acc.handlers?.[cluster];
          const attrMap = HANDLER_FOR_ATTR[cluster];
          if (!clusterHandlers || !attrMap) return;
          for (const [attr, value, oldValue] of changed) {
            const spec = attrMap[attr];
            if (!spec) continue;
            const [handlerName, makePayload] = spec;
            const fn = clusterHandlers[handlerName];
            if (typeof fn !== 'function') continue;
            if (asyncDispatch) {
              queueMicrotask(() => {
                void fn(makePayload(value, oldValue));
              });
            } else {
              await fn(makePayload(value, oldValue));
            }
          }
        },
      },
    },
  };
}

const COOLING_ONLY_PROFILE = {
  property: {
    airConJobMode: {
      currentJobMode: { mode: ['r', 'w'], value: { w: ['COOL', 'AIR_DRY', 'FAN'] } },
    },
    airFlow: {
      windStrength: { mode: ['r', 'w'], value: { w: ['LOW', 'MID', 'HIGH', 'AUTO'] } },
    },
    temperature: {
      coolTargetTemperature: { mode: ['r', 'w'], value: { w: { min: 18, max: 30, step: 1 } } },
    },
  },
};

const FULL_HVAC_PROFILE = {
  property: {
    airConJobMode: {
      currentJobMode: { mode: ['r', 'w'], value: { w: ['COOL', 'HEAT', 'AUTO', 'AIR_DRY', 'FAN'] } },
    },
    airFlow: {
      windStrength: { mode: ['r', 'w'], value: { w: ['LOW', 'MID', 'HIGH'] } },
    },
    temperature: {
      coolTargetTemperature: { mode: ['r', 'w'], value: { w: { min: 18, max: 30, step: 0.5 } } },
      heatTargetTemperature: { mode: ['r', 'w'], value: { w: { min: 16, max: 30, step: 0.5 } } },
    },
  },
};

const FIVE_SPEED_PROFILE = {
  property: {
    airConJobMode: {
      currentJobMode: { mode: ['r', 'w'], value: { w: ['COOL', 'HEAT', 'AUTO'] } },
    },
    airFlow: {
      windStrength: { mode: ['r', 'w'], value: { w: ['LOW', 'LOW_MID', 'MID', 'MID_HIGH', 'HIGH', 'AUTO'] } },
    },
    temperature: {
      coolTargetTemperature: { mode: ['r', 'w'], value: { w: { min: 18, max: 30, step: 1 } } },
      heatTargetTemperature: { mode: ['r', 'w'], value: { w: { min: 16, max: 30, step: 1 } } },
    },
  },
};

test('isMatterEnabled returns false when Matter API is absent', () => {
  assert.equal(isMatterEnabled({}), false);
  assert.equal(isMatterEnabled({ isMatterEnabled: () => false, matter: {} }), false);
  assert.equal(isMatterEnabled({ isMatterEnabled: () => true, matter: {} }), true);
});

test('cooling-only LG AC registers Matter RoomAirConditioner with Dry and FanOnly support', async () => {
  const { ac, sent } = mkAccessory(COOLING_ONLY_PROFILE);
  const mock = mkMockMatterApi();
  const device = {
    deviceId: '7dabb8d1c85f5e85c729c272424534241108fe54733ccce12188b64ba2cd86e9',
    alias: '거실 에어컨',
    modelName: 'FQ18VAK',
  };

  const matterAc = new MatterAirConditionerAccessory(
    { api: mock.api, log: { warn: () => {}, info: () => {}, error: () => {} } },
    ac,
    device,
  );
  await matterAc.register();

  assert.equal(mock.registered.length, 1);
  const reg = mock.registered[0];
  assert.equal(reg.displayName, '거실 에어컨');
  assert.equal(reg.manufacturer, 'LG');
  assert.equal(reg.serialNumber.length, 32);
  assert.equal(reg.clusters.thermostat.controlSequenceOfOperation, 0); // CoolingOnly
  assert.equal(reg.clusters.thermostat.minCoolSetpointLimit, 1800);
  assert.equal(reg.clusters.thermostat.maxCoolSetpointLimit, 3000);
  assert.equal(reg.clusters.thermostat.occupiedHeatingSetpoint, undefined);
  assert.equal(reg.clusters.fanControl.fanModeSequence, 2); // OffLowMedHighAuto

  // Switching to Dry (8) while off turns power ON then sets AIR_DRY.
  await reg.handlers.thermostat.systemModeChange({ systemMode: 8 });
  await tick(10);
  assert.deepEqual(sent.slice(-2), [
    { operation: { airConOperationMode: 'POWER_ON' } },
    { airConJobMode: { currentJobMode: 'AIR_DRY' } },
  ]);

  // Switching to FanOnly (7) while already on only sends FAN mode.
  await reg.handlers.thermostat.systemModeChange({ systemMode: 7 });
  await tick(10);
  assert.deepEqual(sent.at(-1), { airConJobMode: { currentJobMode: 'FAN' } });

  // Unsupported Heat (4) on cooling-only unit is rejected without calling LG API.
  const countBefore = sent.length;
  await assert.rejects(() => reg.handlers.thermostat.systemModeChange({ systemMode: 4 }));
  assert.equal(sent.length, countBefore);

  // Cooling setpoint snaps to 1°C step and converts from centi-degrees.
  await reg.handlers.thermostat.occupiedCoolingSetpointChange({ occupiedCoolingSetpoint: 2440 });
  await tick(10);
  assert.deepEqual(sent.at(-1), { temperature: { targetTemperature: 24 } });

  // Fan mode maps Low (1) -> LOW without triggering duplicate echo commands.
  const beforeFan = sent.length;
  await reg.handlers.fanControl.fanModeChange({ fanMode: 1 });
  await tick(10);
  assert.equal(sent.length, beforeFan + 1);
  assert.deepEqual(sent.at(-1), { airFlow: { windStrength: 'LOW' } });

  // Off (0) turns power OFF.
  const beforeOff = sent.length;
  await reg.handlers.thermostat.systemModeChange({ systemMode: 0 });
  await tick(10);
  assert.equal(sent.length, beforeOff + 1);
  assert.deepEqual(sent.at(-1), { operation: { airConOperationMode: 'POWER_OFF' } });
});

test('poll updates sync to Matter clusters without echoing commands back to LG', async () => {
  for (const asyncDispatch of [false, true]) {
    const { ac, sent } = mkAccessory(COOLING_ONLY_PROFILE);
    const mock = mkMockMatterApi({ asyncDispatch });
    const device = { deviceId: `dev-kr-${asyncDispatch}`, alias: '안방 에어컨', modelName: 'SQ07' };

    const matterAc = new MatterAirConditionerAccessory(
      { api: mock.api, log: { warn: () => {}, info: () => {}, error: () => {} } },
      ac,
      device,
    );
    await matterAc.register();
    mock.stateUpdates.length = 0;

    ac.updateState({
      operation: { airConOperationMode: 'POWER_ON' },
      airConJobMode: { currentJobMode: 'AIR_DRY' },
      temperature: { currentTemperature: 26.5, targetTemperature: 24 },
      airFlow: { windStrength: 'MID' },
    });

    await tick(20);

    // Handlers were invoked by updateAccessoryState, yet nothing was sent back to LG.
    assert.deepEqual(sent, []);

    const onOff = mock.stateUpdates.find(u => u.cluster === 'onOff');
    const thermostat = mock.stateUpdates.find(u => u.cluster === 'thermostat');
    const fan = mock.stateUpdates.find(u => u.cluster === 'fanControl');

    assert.deepEqual(onOff?.attributes, { onOff: true });
    assert.equal(thermostat?.attributes.systemMode, 8); // Dry
    assert.equal(thermostat?.attributes.localTemperature, 2650);
    assert.equal(thermostat?.attributes.occupiedCoolingSetpoint, 2400);
    assert.equal(fan?.attributes.fanMode, 2); // Medium
  }
});

test('Heat + Auto unit keeps exact heating setpoint, ignores inactive setpoint, and sends no echo', async () => {
  const { ac, sent } = mkAccessory(FULL_HVAC_PROFILE);
  const mock = mkMockMatterApi();
  const device = { deviceId: 'dev-eu-1', alias: 'Living Room', modelName: 'S3-M12' };

  const matterAc = new MatterAirConditionerAccessory(
    { api: mock.api, log: { warn: () => {}, info: () => {}, error: () => {} } },
    ac,
    device,
  );
  await matterAc.register();

  const reg = mock.registered[0];
  assert.equal(reg.clusters.thermostat.controlSequenceOfOperation, 4); // CoolingAndHeating
  assert.equal(reg.clusters.thermostat.minSetpointDeadBand, 0);
  assert.equal(reg.clusters.thermostat.maxHeatSetpointLimit, 3000);
  assert.equal(reg.clusters.thermostat.maxCoolSetpointLimit, 3000);
  assert.equal(reg.clusters.fanControl.fanModeSequence, 0); // OffLowMedHigh (no Auto)

  mock.stateUpdates.length = 0;

  // Poll reports heating to 22 °C: Matter heating setpoint must be 2200 (not 2100) and send nothing to LG.
  ac.updateState({
    operation: { airConOperationMode: 'POWER_ON' },
    airConJobMode: { currentJobMode: 'HEAT' },
    temperature: { currentTemperature: 19.5, targetTemperature: 22 },
    airFlow: { windStrength: 'MID' },
  });
  await tick(20);

  assert.deepEqual(sent, []);
  const thermostat = mock.stateUpdates.find(u => u.cluster === 'thermostat');
  assert.equal(thermostat?.attributes.systemMode, 4); // Heat
  assert.equal(thermostat?.attributes.occupiedHeatingSetpoint, 2200);
  assert.equal(thermostat?.attributes.occupiedCoolingSetpoint, 2200);

  // Changing the inactive (cooling) setpoint while in Heat mode must not forward to LG.
  await reg.handlers.thermostat.occupiedCoolingSetpointChange({ occupiedCoolingSetpoint: 2500 });
  await tick(10);
  assert.deepEqual(sent, []);

  // Changing the active (heating) setpoint forwards once to LG without echoing back.
  await reg.handlers.thermostat.occupiedHeatingSetpointChange({ occupiedHeatingSetpoint: 2350 });
  await tick(20);
  assert.deepEqual(sent, [{ temperature: { targetTemperature: 23.5 } }]);

  // Switch to Cool mode via poll: changing the inactive (heating) setpoint must not forward to LG.
  sent.length = 0;
  ac.updateState({
    operation: { airConOperationMode: 'POWER_ON' },
    airConJobMode: { currentJobMode: 'COOL' },
    temperature: { currentTemperature: 26, targetTemperature: 24 },
  });
  await tick(20);
  assert.deepEqual(sent, []);

  await reg.handlers.thermostat.occupiedHeatingSetpointChange({ occupiedHeatingSetpoint: 1900 });
  await tick(10);
  assert.deepEqual(sent, []);
});

test('intermediate fan speeds (LOW_MID / MID_HIGH) are not overwritten on sync', async () => {
  const { ac, sent } = mkAccessory(FIVE_SPEED_PROFILE);
  const mock = mkMockMatterApi();
  const device = { deviceId: 'dev-5speed', alias: 'Bedroom', modelName: 'AC-5' };

  const matterAc = new MatterAirConditionerAccessory(
    { api: mock.api, log: { warn: () => {}, info: () => {}, error: () => {} } },
    ac,
    device,
  );
  await matterAc.register();
  mock.stateUpdates.length = 0;

  // Poll reports LOW_MID; Matter maps this to fanMode=LOW (1), which must NOT send LOW back to LG.
  ac.updateState({
    operation: { airConOperationMode: 'POWER_ON' },
    airConJobMode: { currentJobMode: 'COOL' },
    temperature: { currentTemperature: 25, targetTemperature: 23 },
    airFlow: { windStrength: 'LOW_MID' },
  });
  await tick(20);

  assert.deepEqual(sent, []);
  assert.equal(ac.getState().windStrength, 'LOW_MID');
  const fan = mock.stateUpdates.find(u => u.cluster === 'fanControl');
  assert.equal(fan?.attributes.fanMode, 1); // LOW

  // Same for MID_HIGH -> fanMode=MEDIUM (2), must NOT overwrite with MID.
  mock.stateUpdates.length = 0;
  ac.updateState({ airFlow: { windStrength: 'MID_HIGH' } });
  await tick(20);

  assert.deepEqual(sent, []);
  assert.equal(ac.getState().windStrength, 'MID_HIGH');
  const fan2 = mock.stateUpdates.find(u => u.cluster === 'fanControl');
  assert.equal(fan2?.attributes.fanMode, 2); // MEDIUM

  // An explicit user change to HIGH (3) still forwards HIGH to LG.
  const reg = mock.registered[0];
  await reg.handlers.fanControl.fanModeChange({ fanMode: 3 });
  await tick(10);
  assert.deepEqual(sent, [{ airFlow: { windStrength: 'HIGH' } }]);
});

test('Matter support is opt-in via enableMatter config (off by default)', async (t) => {
  const srv = await startServer(t, jsonRoutes({
    '/devices': {
      response: [{
        deviceId: 'dev-optin-1',
        deviceInfo: { alias: 'Living Room', modelName: 'S3', deviceType: 'DEVICE_AIR_CONDITIONER' },
      }],
    },
    '/devices/dev-optin-1/profile': { response: COOLING_ONLY_PROFILE },
    '/devices/dev-optin-1/state': { response: {} },
  }));

  // Default config (enableMatter omitted): no Matter accessory registered even when api.isMatterEnabled() is true.
  {
    const mock = mkMockMatterApi();
    const { platform, homebridge } = mkPlatform(srv.url, { accessToken: TOKEN, countryCode: 'DE' });
    homebridge.isMatterEnabled = mock.api.isMatterEnabled;
    homebridge.matter = mock.api.matter;
    await platform.initialize();
    homebridge.handlers.shutdown?.();
    assert.equal(mock.registered.length, 0);
  }

  // Opted in (enableMatter: true): Matter accessory is registered.
  {
    const mock = mkMockMatterApi();
    const { platform, homebridge } = mkPlatform(srv.url, {
      accessToken: TOKEN,
      countryCode: 'DE',
      enableMatter: true,
    });
    homebridge.isMatterEnabled = mock.api.isMatterEnabled;
    homebridge.matter = mock.api.matter;
    await platform.initialize();
    homebridge.handlers.shutdown?.();
    assert.equal(mock.registered.length, 1);
  }
});

// enableMatter alone does nothing: Homebridge has a separate Matter switch for
// each bridge, and turning on only the main bridge leaves a child bridge without it.
test('enableMatter without Matter on the plugin\'s bridge logs one warning', async (t) => {
  const device = id => ({
    deviceId: id, deviceInfo: { alias: id, modelName: 'S3', deviceType: 'DEVICE_AIR_CONDITIONER' },
  });
  const srv = await startServer(t, jsonRoutes({ '/devices': { response: [device('dev-a'), device('dev-b')] } }));

  const matterWarnings = async (config, matterApi) => {
    const { platform, homebridge, log } = mkPlatform(srv.url, { accessToken: TOKEN, countryCode: 'DE', ...config });
    Object.assign(homebridge, matterApi);
    await platform.initialize();
    homebridge.handlers.shutdown?.();
    return log.lines.filter(line => line.startsWith('W ') && line.includes('Matter'));
  };
  const { api: active } = mkMockMatterApi();
  const inactive = { isMatterEnabled: () => false };

  const warnings = await matterWarnings({ enableMatter: true }, inactive);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /bridge settings/i);

  // Homebridge v1.x has no Matter API at all; there is no switch to point to.
  const onV1 = await matterWarnings({ enableMatter: true }, {});
  assert.equal(onV1.length, 1);
  assert.match(onV1[0], /requires Homebridge v2/);

  assert.deepEqual(await matterWarnings({ enableMatter: true }, active), []);
  assert.deepEqual(await matterWarnings({}, inactive), []);
});
