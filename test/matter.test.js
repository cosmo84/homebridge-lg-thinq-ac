'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { mkAccessory, hap } = require('./helpers');
const { MatterAirConditionerAccessory, isMatterEnabled } = require(
  path.join(__dirname, '..', 'dist', 'matter'),
);

function mkMockMatterApi() {
  const registered = [];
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
          registered.push(...accessories);
        },
        updateAccessoryState: async (uuid, cluster, attributes) => {
          stateUpdates.push({ uuid, cluster, attributes });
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
  assert.deepEqual(sent.slice(-2), [
    { operation: { airConOperationMode: 'POWER_ON' } },
    { airConJobMode: { currentJobMode: 'AIR_DRY' } },
  ]);

  // Switching to FanOnly (7) while already on only sends FAN mode.
  await reg.handlers.thermostat.systemModeChange({ systemMode: 7 });
  assert.deepEqual(sent.at(-1), { airConJobMode: { currentJobMode: 'FAN' } });

  // Unsupported Heat (4) on cooling-only unit is rejected without calling LG API.
  const countBefore = sent.length;
  await assert.rejects(() => reg.handlers.thermostat.systemModeChange({ systemMode: 4 }));
  assert.equal(sent.length, countBefore);

  // Cooling setpoint snaps to 1°C step and converts from centi-degrees.
  await reg.handlers.thermostat.occupiedCoolingSetpointChange({ occupiedCoolingSetpoint: 2440 });
  assert.deepEqual(sent.at(-1), { temperature: { targetTemperature: 24 } });

  // Fan mode maps Auto (5) -> AUTO and Low (1) -> LOW.
  await reg.handlers.fanControl.fanModeChange({ fanMode: 1 });
  assert.deepEqual(sent.at(-1), { airFlow: { windStrength: 'LOW' } });

  // Off (0) turns power OFF.
  await reg.handlers.thermostat.systemModeChange({ systemMode: 0 });
  assert.deepEqual(sent.at(-1), { operation: { airConOperationMode: 'POWER_OFF' } });
});

test('poll updates on AirConditionerAccessory sync to Matter clusters', async () => {
  const { ac } = mkAccessory(COOLING_ONLY_PROFILE);
  const mock = mkMockMatterApi();
  const device = { deviceId: 'dev-kr-2', alias: '안방 에어컨', modelName: 'SQ07' };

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

  // Let queued microtasks settle.
  await new Promise(resolve => setTimeout(resolve, 10));

  const onOff = mock.stateUpdates.find(u => u.cluster === 'onOff');
  const thermostat = mock.stateUpdates.find(u => u.cluster === 'thermostat');
  const fan = mock.stateUpdates.find(u => u.cluster === 'fanControl');

  assert.deepEqual(onOff?.attributes, { onOff: true });
  assert.equal(thermostat?.attributes.systemMode, 8); // Dry
  assert.equal(thermostat?.attributes.localTemperature, 2650);
  assert.equal(thermostat?.attributes.occupiedCoolingSetpoint, 2400);
  assert.equal(fan?.attributes.fanMode, 2); // Medium
});

test('full heat/cool/auto profile configures CoolingAndHeating with AutoMode and deadband', async () => {
  const { ac } = mkAccessory(FULL_HVAC_PROFILE);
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
  assert.equal(reg.clusters.thermostat.minSetpointDeadBand, 10);
  assert.ok(
    reg.clusters.thermostat.occupiedHeatingSetpoint
      <= reg.clusters.thermostat.occupiedCoolingSetpoint - 100,
  );
  assert.equal(reg.clusters.fanControl.fanModeSequence, 0); // OffLowMedHigh (no Auto)
});
