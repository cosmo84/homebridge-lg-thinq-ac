import type { API, MatterAccessory } from 'homebridge';
import type { LgThinQAcPlatform } from './platform';
import type { AcState, AirConditionerAccessory, Capabilities } from './accessory';
import type { DeviceInfo } from './api';
import {
  AC_MODE,
  AC_WIND_STRENGTH,
  PLATFORM_NAME,
  PLUGIN_NAME,
  pctToWindStrength,
} from './settings';

// Matter Thermostat cluster (0x0201) SystemMode enum values.
const SYSTEM_MODE = {
  OFF: 0,
  AUTO: 1,
  COOL: 3,
  HEAT: 4,
  FAN_ONLY: 7,
  DRY: 8,
} as const;

// Matter Thermostat cluster ControlSequenceOfOperation enum values.
const CONTROL_SEQUENCE = {
  COOLING_ONLY: 0,
  HEATING_ONLY: 2,
  COOLING_AND_HEATING: 4,
} as const;

// Matter FanControl cluster (0x0202) FanMode and FanModeSequence enum values.
const FAN_MODE = {
  OFF: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  AUTO: 5,
} as const;

const FAN_MODE_SEQUENCE = {
  OFF_LOW_MED_HIGH: 0,
  OFF_LOW_HIGH: 1,
  OFF_LOW_MED_HIGH_AUTO: 2,
  OFF_LOW_HIGH_AUTO: 3,
} as const;

/**
 * Minimum deadband between heat and cool setpoints when AutoMode is enabled (0.1 °C units).
 * LG ThinQ exposes a single target temperature rather than separate heat/cool bands; 0 is
 * valid in Matter (0..127), keeps both setpoints equal to the real LG target, and avoids
 * matter.js lowering maxHeatSetpointLimit below maxCoolSetpointLimit at startup.
 */
const AUTO_DEADBAND_DECI_C = 0;

type MatterAPI = NonNullable<API['matter']>;

/** Returns whether this Homebridge runtime has Matter enabled for the plugin's bridge. */
export function isMatterEnabled(api: API): boolean {
  return typeof api.isMatterEnabled === 'function'
    && api.isMatterEnabled()
    && api.matter !== undefined;
}

function toMatterTemp(tempC: number): number {
  return Math.round(tempC * 100);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function fromMatterTemp(
  centiC: number,
  range: { minValue: number; maxValue: number; minStep: number },
): number {
  const rawC = centiC / 100;
  const step = range.minStep > 0 ? range.minStep : 0.5;
  const snapped = Math.round(rawC / step) * step;
  // Avoid floating-point noise like 22.500000000000004.
  const rounded = Math.round(snapped * 100) / 100;
  return clamp(rounded, range.minValue, range.maxValue);
}

/**
 * Exposes an LG ThinQ air conditioner as a Matter Room Air Conditioner
 * alongside (or instead of) the HAP HeaterCooler accessory.
 *
 * Unlike HomeKit's HeaterCooler, Matter's RoomAirConditioner Thermostat cluster
 * natively supports Dry (dehumidify) and FanOnly modes in addition to Cool,
 * Heat and Auto, while sharing the same serialized ThinQ control queue with
 * AirConditionerAccessory.
 */
export class MatterAirConditionerAccessory {
  private readonly matter: MatterAPI;
  private readonly uuid: string;
  private readonly caps: Readonly<Capabilities>;
  private readonly windStrengthPct: Readonly<Record<string, number>>;
  private readonly supportsCool: boolean;
  private readonly supportsHeat: boolean;
  private readonly supportsAuto: boolean;
  private readonly supportsFan: boolean;
  private readonly supportsFanAuto: boolean;
  private readonly fanModeSequence: number;
  private readonly syncingAttributes = new Map<string, unknown>();
  private registered = false;

  constructor(
    private readonly platform: LgThinQAcPlatform,
    private readonly ac: AirConditionerAccessory,
    private readonly device: DeviceInfo,
  ) {
    const matter = platform.api.matter;
    if (!matter) {
      throw new Error('Homebridge Matter API is not available');
    }
    this.matter = matter;
    this.uuid = matter.uuid.generate(`lg-thinq-ac-matter:${device.deviceId}`);
    this.caps = ac.getCapabilities();
    this.windStrengthPct = ac.getWindStrengthPctTable();

    const modes = this.caps.modes;
    const rawCool = !modes || modes.has(AC_MODE.COOL);
    const rawHeat = !modes || modes.has(AC_MODE.HEAT);
    // Matter requires at least Cooling or Heating on Thermostat; fall back to Cooling.
    this.supportsCool = rawCool || !rawHeat;
    this.supportsHeat = rawHeat;
    this.supportsAuto = this.supportsCool && this.supportsHeat && (!modes || modes.has(AC_MODE.AUTO));

    const windKeys = Object.keys(this.windStrengthPct);
    this.supportsFan = this.caps.windStrength && windKeys.length > 0;
    this.supportsFanAuto = this.supportsFan && Object.hasOwn(this.windStrengthPct, AC_WIND_STRENGTH.AUTO);

    const hasMid = Object.hasOwn(this.windStrengthPct, AC_WIND_STRENGTH.MID)
      || Object.hasOwn(this.windStrengthPct, AC_WIND_STRENGTH.LOW_MID)
      || Object.hasOwn(this.windStrengthPct, AC_WIND_STRENGTH.MID_HIGH);
    if (this.supportsFanAuto) {
      this.fanModeSequence = hasMid
        ? FAN_MODE_SEQUENCE.OFF_LOW_MED_HIGH_AUTO
        : FAN_MODE_SEQUENCE.OFF_LOW_HIGH_AUTO;
    } else {
      this.fanModeSequence = hasMid
        ? FAN_MODE_SEQUENCE.OFF_LOW_MED_HIGH
        : FAN_MODE_SEQUENCE.OFF_LOW_HIGH;
    }
  }

  async register(): Promise<void> {
    const state = this.ac.getState();
    const deviceType = this.buildDeviceType();
    const clusters = this.buildInitialClusters(state);
    const handlers = this.buildHandlers();

    const accessory: MatterAccessory = {
      UUID: this.uuid,
      displayName: this.device.alias || 'Air Conditioner',
      deviceType,
      // Matter BasicInformation limits serialNumber and productName/model to 32 bytes.
      serialNumber: this.device.deviceId.slice(0, 32),
      manufacturer: 'LG',
      model: (this.device.modelName || 'AC').slice(0, 32),
      context: { deviceId: this.device.deviceId },
      clusters,
      handlers,
    };

    await this.matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.registered = true;
    this.ac.onStateChange((nextState) => {
      void this.syncState(nextState);
    });
  }

  private buildDeviceType() {
    const base = this.matter.deviceTypes.RoomAirConditioner;
    const reqs = this.matter.deviceRequirements?.RoomAirConditioner;
    if (!reqs) {
      return base;
    }

    const thermostatFeatures: Array<'Heating' | 'Cooling' | 'AutoMode'> = [];
    if (this.supportsHeat) thermostatFeatures.push('Heating');
    if (this.supportsCool) thermostatFeatures.push('Cooling');
    if (this.supportsAuto) thermostatFeatures.push('AutoMode');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let composed: any = base.with(
      reqs.ThermostatServer.with(...thermostatFeatures),
    );

    if (this.supportsFan && reqs.FanControlServer) {
      const fanServer = this.supportsFanAuto
        ? reqs.FanControlServer.with('Auto')
        : reqs.FanControlServer;
      composed = composed.with(fanServer);
    }

    return composed;
  }

  private buildInitialClusters(state: Readonly<AcState>): Record<string, Record<string, unknown>> {
    const coolRange = this.ac.getTempRangeForMode(AC_MODE.COOL);
    const heatRange = this.ac.getTempRangeForMode(AC_MODE.HEAT);
    const { coolSetpoint, heatSetpoint } = this.computeSetpoints(state, coolRange, heatRange);

    const thermostat: Record<string, unknown> = {
      localTemperature: toMatterTemp(state.currentTempC),
      systemMode: this.stateToSystemMode(state),
      controlSequenceOfOperation: this.controlSequenceOfOperation(),
    };

    if (this.supportsCool) {
      const minCool = toMatterTemp(coolRange.minValue);
      const maxCool = toMatterTemp(coolRange.maxValue);
      thermostat['occupiedCoolingSetpoint'] = coolSetpoint;
      thermostat['absMinCoolSetpointLimit'] = minCool;
      thermostat['absMaxCoolSetpointLimit'] = maxCool;
      thermostat['minCoolSetpointLimit'] = minCool;
      thermostat['maxCoolSetpointLimit'] = maxCool;
    }

    if (this.supportsHeat) {
      const minHeat = toMatterTemp(heatRange.minValue);
      const maxHeat = toMatterTemp(heatRange.maxValue);
      thermostat['occupiedHeatingSetpoint'] = heatSetpoint;
      thermostat['absMinHeatSetpointLimit'] = minHeat;
      thermostat['absMaxHeatSetpointLimit'] = maxHeat;
      thermostat['minHeatSetpointLimit'] = minHeat;
      thermostat['maxHeatSetpointLimit'] = maxHeat;
    }

    if (this.supportsAuto) {
      thermostat['minSetpointDeadBand'] = AUTO_DEADBAND_DECI_C;
    }

    const clusters: Record<string, Record<string, unknown>> = {
      onOff: { onOff: state.isOn },
      thermostat,
    };

    if (this.supportsFan) {
      const pct = state.isOn ? this.windStrengthPctOf(state.windStrength) : 0;
      clusters['fanControl'] = {
        fanMode: this.stateToFanMode(state),
        fanModeSequence: this.fanModeSequence,
        percentSetting: pct,
        percentCurrent: pct,
      };
    }

    return clusters;
  }

  private buildHandlers(): MatterAccessory['handlers'] {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handlers: Record<string, any> = {
      onOff: {
        on: async () => {
          await this.ac.setPower(true);
        },
        off: async () => {
          await this.ac.setPower(false);
        },
        toggle: async () => {
          await this.ac.setPower(!this.ac.getState().isOn);
        },
      },
      thermostat: {
        systemModeChange: async ({ systemMode }: { systemMode: number }) => {
          await this.handleSystemModeChange(systemMode);
        },
        occupiedCoolingSetpointChange: async ({ occupiedCoolingSetpoint }: { occupiedCoolingSetpoint: number }) => {
          await this.handleCoolingSetpointChange(occupiedCoolingSetpoint);
        },
        occupiedHeatingSetpointChange: async ({ occupiedHeatingSetpoint }: { occupiedHeatingSetpoint: number }) => {
          await this.handleHeatingSetpointChange(occupiedHeatingSetpoint);
        },
        setpointRaiseLower: async ({ amount }: { mode: number; amount: number }) => {
          const state = this.ac.getState();
          const range = this.ac.getTempRangeForMode(state.mode);
          const nextC = clamp(
            Math.round((state.targetTempC + amount / 10) / range.minStep) * range.minStep,
            range.minValue,
            range.maxValue,
          );
          await this.ac.setTargetTemperature(Math.round(nextC * 100) / 100);
        },
      },
    };

    if (this.supportsFan) {
      handlers['fanControl'] = {
        fanModeChange: async ({ fanMode }: { fanMode: number }) => {
          await this.handleFanModeChange(fanMode);
        },
        percentSettingChange: async ({ percentSetting }: { percentSetting: number | null }) => {
          await this.handlePercentSettingChange(percentSetting);
        },
      };
    }

    return handlers;
  }

  private isSyncEcho(cluster: string, attr: string, value: unknown): boolean {
    const key = `${cluster}.${attr}`;
    return this.syncingAttributes.has(key) && this.syncingAttributes.get(key) === value;
  }

  private async updateClusterState(
    cluster: string,
    attributes: Record<string, unknown>,
  ): Promise<void> {
    const entries = Object.entries(attributes);
    for (const [key, value] of entries) {
      this.syncingAttributes.set(`${cluster}.${key}`, value);
    }
    try {
      await this.matter.updateAccessoryState(this.uuid, cluster, attributes);
    } finally {
      for (const [key, value] of entries) {
        const fullKey = `${cluster}.${key}`;
        if (this.syncingAttributes.get(fullKey) === value) {
          this.syncingAttributes.delete(fullKey);
        }
      }
    }
  }

  private async handleSystemModeChange(systemMode: number): Promise<void> {
    if (this.isSyncEcho('thermostat', 'systemMode', systemMode)) {
      return;
    }
    const state = this.ac.getState();
    if (systemMode === this.stateToSystemMode(state)) {
      return;
    }

    if (systemMode === SYSTEM_MODE.OFF) {
      await this.ac.setPower(false);
      return;
    }

    const lgMode = this.matterSystemModeToLg(systemMode);
    if (!lgMode || !this.isModeSupported(lgMode)) {
      throw new Error(`Unsupported Matter systemMode: ${systemMode}`);
    }

    if (!state.isOn) {
      await this.ac.setPower(true);
    }
    if (this.ac.getState().mode !== lgMode) {
      await this.ac.setMode(lgMode);
    }
  }

  private async handleCoolingSetpointChange(occupiedCoolingSetpoint: number): Promise<void> {
    if (this.isSyncEcho('thermostat', 'occupiedCoolingSetpoint', occupiedCoolingSetpoint)) {
      return;
    }
    const state = this.ac.getState();
    // Do not forward changes to the inactive mode's setpoint to LG.
    if (this.supportsHeat && state.isOn && state.mode === AC_MODE.HEAT) {
      return;
    }
    const coolRange = this.ac.getTempRangeForMode(AC_MODE.COOL);
    const heatRange = this.ac.getTempRangeForMode(AC_MODE.HEAT);
    const { coolSetpoint } = this.computeSetpoints(state, coolRange, heatRange);
    const tempC = fromMatterTemp(occupiedCoolingSetpoint, coolRange);
    if (occupiedCoolingSetpoint === coolSetpoint || tempC === state.targetTempC) {
      return;
    }
    await this.ac.setTargetTemperature(tempC);
  }

  private async handleHeatingSetpointChange(occupiedHeatingSetpoint: number): Promise<void> {
    if (this.isSyncEcho('thermostat', 'occupiedHeatingSetpoint', occupiedHeatingSetpoint)) {
      return;
    }
    const state = this.ac.getState();
    // Do not forward changes to the inactive mode's setpoint to LG.
    if (this.supportsCool && state.isOn && state.mode === AC_MODE.COOL) {
      return;
    }
    const coolRange = this.ac.getTempRangeForMode(AC_MODE.COOL);
    const heatRange = this.ac.getTempRangeForMode(AC_MODE.HEAT);
    const { heatSetpoint } = this.computeSetpoints(state, coolRange, heatRange);
    const tempC = fromMatterTemp(occupiedHeatingSetpoint, heatRange);
    if (occupiedHeatingSetpoint === heatSetpoint || tempC === state.targetTempC) {
      return;
    }
    await this.ac.setTargetTemperature(tempC);
  }

  private async handleFanModeChange(fanMode: number): Promise<void> {
    if (this.isSyncEcho('fanControl', 'fanMode', fanMode) || fanMode === FAN_MODE.OFF) {
      return;
    }
    const state = this.ac.getState();
    // Ignore values that already match the unit's mapped fan mode (this also prevents
    // intermediate LG speeds like LOW_MID / MID_HIGH from being overwritten with LOW / MID).
    if (fanMode === this.stateToFanMode(state)) {
      return;
    }
    const strength = this.matterFanModeToLg(fanMode);
    if (!strength || strength === state.windStrength) {
      return;
    }
    await this.ac.setWindStrength(strength);
  }

  private async handlePercentSettingChange(percentSetting: number | null): Promise<void> {
    if (
      this.isSyncEcho('fanControl', 'percentSetting', percentSetting)
      || percentSetting == null
      || percentSetting <= 0
    ) {
      return;
    }
    const state = this.ac.getState();
    const expectedPct = state.isOn ? this.windStrengthPctOf(state.windStrength) : 0;
    if (percentSetting === expectedPct) {
      return;
    }
    const strength = pctToWindStrength(clamp(percentSetting, 0, 100), this.windStrengthPct);
    if (strength === state.windStrength) {
      return;
    }
    await this.ac.setWindStrength(strength);
  }

  async syncState(state: Readonly<AcState>): Promise<void> {
    if (!this.registered) {
      return;
    }

    try {
      await this.updateClusterState('onOff', { onOff: state.isOn });

      const coolRange = this.ac.getTempRangeForMode(AC_MODE.COOL);
      const heatRange = this.ac.getTempRangeForMode(AC_MODE.HEAT);
      const { coolSetpoint, heatSetpoint } = this.computeSetpoints(state, coolRange, heatRange);

      const thermostatUpdate: Record<string, unknown> = {
        localTemperature: toMatterTemp(state.currentTempC),
        systemMode: this.stateToSystemMode(state),
      };
      if (this.supportsCool) {
        thermostatUpdate['occupiedCoolingSetpoint'] = coolSetpoint;
      }
      if (this.supportsHeat) {
        thermostatUpdate['occupiedHeatingSetpoint'] = heatSetpoint;
      }
      await this.updateClusterState('thermostat', thermostatUpdate);

      if (this.supportsFan) {
        const pct = state.isOn ? this.windStrengthPctOf(state.windStrength) : 0;
        await this.updateClusterState('fanControl', {
          fanMode: this.stateToFanMode(state),
          percentSetting: pct,
          percentCurrent: pct,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.platform.log.warn(`[${this.device.alias}] Matter state sync failed: ${msg}`);
    }
  }

  private controlSequenceOfOperation(): number {
    if (this.supportsCool && this.supportsHeat) return CONTROL_SEQUENCE.COOLING_AND_HEATING;
    if (this.supportsHeat) return CONTROL_SEQUENCE.HEATING_ONLY;
    return CONTROL_SEQUENCE.COOLING_ONLY;
  }

  private computeSetpoints(
    state: Readonly<AcState>,
    coolRange: { minValue: number; maxValue: number },
    heatRange: { minValue: number; maxValue: number },
  ): { coolSetpoint: number; heatSetpoint: number } {
    const minCool = toMatterTemp(coolRange.minValue);
    const maxCool = toMatterTemp(coolRange.maxValue);
    const minHeat = toMatterTemp(heatRange.minValue);
    const maxHeat = toMatterTemp(heatRange.maxValue);

    let coolSetpoint = clamp(toMatterTemp(state.targetTempC), minCool, maxCool);
    let heatSetpoint = clamp(toMatterTemp(state.targetTempC), minHeat, maxHeat);

    if (this.supportsAuto) {
      const deadBand = AUTO_DEADBAND_DECI_C * 10; // 0.01 °C units
      if (heatSetpoint > coolSetpoint - deadBand) {
        // Keep the active mode's setpoint equal to the real LG target and adjust only the inactive one.
        if (state.mode === AC_MODE.HEAT) {
          if (heatSetpoint + deadBand <= maxCool) {
            coolSetpoint = heatSetpoint + deadBand;
          } else {
            coolSetpoint = maxCool;
            heatSetpoint = Math.max(minHeat, coolSetpoint - deadBand);
          }
        } else if (coolSetpoint - deadBand >= minHeat) {
          heatSetpoint = coolSetpoint - deadBand;
        } else {
          heatSetpoint = minHeat;
          coolSetpoint = Math.min(maxCool, heatSetpoint + deadBand);
        }
      }
    }

    return { coolSetpoint, heatSetpoint };
  }

  private isModeSupported(lgMode: string): boolean {
    return !this.caps.modes || this.caps.modes.has(lgMode);
  }

  private stateToSystemMode(state: Readonly<AcState>): number {
    if (!state.isOn) {
      return SYSTEM_MODE.OFF;
    }
    switch (state.mode) {
      case AC_MODE.COOL: return SYSTEM_MODE.COOL;
      case AC_MODE.HEAT: return this.supportsHeat ? SYSTEM_MODE.HEAT : SYSTEM_MODE.COOL;
      case AC_MODE.AUTO: return this.supportsAuto ? SYSTEM_MODE.AUTO : SYSTEM_MODE.COOL;
      case AC_MODE.FAN:  return SYSTEM_MODE.FAN_ONLY;
      case AC_MODE.DRY:  return SYSTEM_MODE.DRY;
      default:           return this.supportsCool ? SYSTEM_MODE.COOL : SYSTEM_MODE.HEAT;
    }
  }

  private matterSystemModeToLg(systemMode: number): string | undefined {
    switch (systemMode) {
      case SYSTEM_MODE.COOL:     return AC_MODE.COOL;
      case SYSTEM_MODE.HEAT:     return AC_MODE.HEAT;
      case SYSTEM_MODE.AUTO:     return AC_MODE.AUTO;
      case SYSTEM_MODE.FAN_ONLY: return AC_MODE.FAN;
      case SYSTEM_MODE.DRY:      return AC_MODE.DRY;
      default:                   return undefined;
    }
  }

  private stateToFanMode(state: Readonly<AcState>): number {
    if (!state.isOn) {
      return FAN_MODE.OFF;
    }
    switch (state.windStrength) {
      case AC_WIND_STRENGTH.LOW:
      case AC_WIND_STRENGTH.LOW_MID:
        return FAN_MODE.LOW;
      case AC_WIND_STRENGTH.MID:
      case AC_WIND_STRENGTH.MID_HIGH:
        return FAN_MODE.MEDIUM;
      case AC_WIND_STRENGTH.HIGH:
        return FAN_MODE.HIGH;
      case AC_WIND_STRENGTH.AUTO:
        return this.supportsFanAuto ? FAN_MODE.AUTO : FAN_MODE.HIGH;
      default:
        return this.supportsFanAuto ? FAN_MODE.AUTO : FAN_MODE.MEDIUM;
    }
  }

  private matterFanModeToLg(fanMode: number): string | undefined {
    const pick = (...candidates: string[]) =>
      candidates.find(c => Object.hasOwn(this.windStrengthPct, c));

    switch (fanMode) {
      case FAN_MODE.LOW:
        return pick(AC_WIND_STRENGTH.LOW, AC_WIND_STRENGTH.LOW_MID);
      case FAN_MODE.MEDIUM:
        return pick(AC_WIND_STRENGTH.MID, AC_WIND_STRENGTH.LOW_MID, AC_WIND_STRENGTH.MID_HIGH, AC_WIND_STRENGTH.LOW);
      case FAN_MODE.HIGH:
        return pick(AC_WIND_STRENGTH.HIGH, AC_WIND_STRENGTH.MID_HIGH);
      case FAN_MODE.AUTO:
        return pick(AC_WIND_STRENGTH.AUTO, AC_WIND_STRENGTH.MID, AC_WIND_STRENGTH.HIGH);
      default:
        return undefined;
    }
  }

  private windStrengthPctOf(strength: string): number {
    return Object.hasOwn(this.windStrengthPct, strength) ? this.windStrengthPct[strength] : 100;
  }
}
