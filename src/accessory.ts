import type {
  PlatformAccessory,
  Service,
  CharacteristicValue,
} from 'homebridge';
import { LgThinQAcPlatform } from './platform';
import { DeviceInfo, controlErrorDetail } from './api';
import { isFiniteNumber } from './sanitize';
import {
  AC_MODE,
  AC_OPERATION,
  TEMPERATURE_MIN_C,
  TEMPERATURE_MAX_C,
  WIND_STRENGTH_TO_PCT,
  buildWindStrengthPctTable,
  pctToWindStrength,
  windStrengthMinStep,
} from './settings';

export interface AcState {
  isOn: boolean;
  mode: string;
  /** Last HEAT/COOL/AUTO selection. Distinct from `mode`, which the device may
   * also report as FAN or AIR_DRY when set from its remote or the LG app —
   * neither of which HomeKit's HeaterCooler can represent. */
  lastConventionalMode: string;
  currentTempC: number;
  targetTempC: number;
  windStrength: string;
  swingUpDown: boolean;
}

/** Writable bounds of a `type: "range"` profile field. */
export interface TempRange {
  min: number;
  max: number;
  step: number;
}

/**
 * Which optional features the device actually supports, derived from its
 * profile. We only expose (and send control commands for) supported features,
 * so unsupported ones (e.g. swing on a model without it) can't fail and drag
 * the whole accessory into "No Response" in HomeKit. When no profile is
 * available we fall back to exposing everything, matching prior behaviour.
 */
export interface Capabilities {
  hasProfile: boolean;
  /**
   * The windDirection field HomeKit's single SwingMode toggle drives, or
   * undefined when the device has no controllable swing. Devices can expose
   * `rotateUpDown` and `rotateLeftRight` independently; HomeKit has only one
   * switch, so we bind it to the vertical axis (what SwingMode conventionally
   * means) and leave the other axis to the LG app rather than overwriting a
   * setting the user never touched here.
   */
  swingField?: 'rotateUpDown' | 'rotateLeftRight';
  windStrength: boolean;
  windStrengthValues?: string[];
  modes?: Set<string>;
  heatTempRange?: TempRange;
  coolTempRange?: TempRange;
  autoTempRange?: TempRange;
}

export class AirConditionerAccessory {
  private readonly service: Service;
  private readonly caps: Capabilities;
  private readonly windStrengthPct: Record<string, number>;
  private readonly stateListeners: Array<(state: Readonly<AcState>) => void> = [];
  /** Chains sendControl() calls so only one is ever in flight — see sendControl(). */
  private controlQueue: Promise<void> = Promise.resolve();
  private state: AcState = {
    isOn: false,
    mode: AC_MODE.COOL,
    lastConventionalMode: AC_MODE.COOL,
    currentTempC: 22,
    targetTempC: 22,
    windStrength: 'AUTO',
    swingUpDown: false,
  };

  constructor(
    private readonly platform: LgThinQAcPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly device: DeviceInfo,
    profile?: Record<string, unknown>,
  ) {
    const { Service, Characteristic } = platform;
    const caps = parseCapabilities(profile);
    this.caps = caps;
    this.windStrengthPct = caps.windStrengthValues
      ? buildWindStrengthPctTable(caps.windStrengthValues)
      : WIND_STRENGTH_TO_PCT;

    this.platform.log.info(
      `[${device.alias}] Capabilities: swing=${caps.swingField ?? 'none'}, `
      + `windStrength=${caps.windStrength ? Object.keys(this.windStrengthPct).join('/') : 'no'}, `
      + `modes=${caps.modes ? [...caps.modes].join('/') : 'unknown'}`
      + (caps.hasProfile ? '' : ' (no profile — exposing all features)'),
    );

    this.accessory.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'LG')
      .setCharacteristic(Characteristic.Model, device.modelName || 'AC')
      .setCharacteristic(Characteristic.SerialNumber, device.deviceId);

    this.service = this.accessory.getService(Service.HeaterCooler)
      ?? this.accessory.addService(Service.HeaterCooler);

    this.service.setCharacteristic(Characteristic.Name, device.alias || 'Air Conditioner');

    this.service.getCharacteristic(Characteristic.Active)
      .onGet(() =>
        this.state.isOn ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE,
      )
      .onSet(async (value: CharacteristicValue) => {
        const active = this.requireOneOf(value, [Characteristic.Active.INACTIVE, Characteristic.Active.ACTIVE]);
        await this.setPower(active === Characteristic.Active.ACTIVE);
      });

    this.service.getCharacteristic(Characteristic.CurrentHeaterCoolerState)
      .onGet(() => this.currentHcState());

    const targetModeChar = this.service.getCharacteristic(Characteristic.TargetHeaterCoolerState);
    const validModes = this.homekitTargetModes(caps.modes);
    if (validModes && validModes.length > 0) {
      targetModeChar.setProps({ validValues: validModes });
    }
    targetModeChar
      .onGet(() => this.targetModeCharValue(this.state.lastConventionalMode))
      .onSet(async (value: CharacteristicValue) => {
        const target = this.requireOneOf(
          value,
          targetModeChar.props.validValues ?? [
            Characteristic.TargetHeaterCoolerState.AUTO,
            Characteristic.TargetHeaterCoolerState.HEAT,
            Characteristic.TargetHeaterCoolerState.COOL,
          ],
        );
        let mode: string;
        switch (target) {
          case Characteristic.TargetHeaterCoolerState.HEAT: mode = AC_MODE.HEAT; break;
          case Characteristic.TargetHeaterCoolerState.AUTO: mode = AC_MODE.AUTO; break;
          default: mode = AC_MODE.COOL;
        }
        await this.setMode(mode);
      });

    this.service.getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.state.currentTempC);

    for (const char of [
      Characteristic.CoolingThresholdTemperature,
      Characteristic.HeatingThresholdTemperature,
    ]) {
      const thresholdChar = this.service.getCharacteristic(char);
      thresholdChar
        .onGet(() => this.state.targetTempC)
        .onSet(async (value: CharacteristicValue) => {
          const temp = this.requireInRange(value, thresholdChar.props.minValue, thresholdChar.props.maxValue);
          await this.setTargetTemperature(temp);
        });
    }

    // Temperature bounds depend on the selected mode (a live profile reports Heat
    // 16-30°C, Cool/Auto 18-30°C, 0.5° steps). Seed them for the starting mode;
    // onSet and updateState() re-apply them whenever the mode changes.
    this.applyTempRangeProps(this.state.mode);

    // 0.1.8-beta.1 briefly added StatusFault here, which HAP does not list as a
    // characteristic of HeaterCooler. It persists in the accessory cache, so it has
    // to be taken off accessories restored from cache — no longer adding it leaves
    // existing installations unchanged.
    this.removeCharacteristicIfPresent(Characteristic.StatusFault);

    // RotationSpeed and SwingMode are optional characteristics: only expose them
    // when the device supports them, and strip them from cached accessories that
    // no longer (or never did) support them so stale controls stop erroring.
    // A profile can mark windStrength writable yet list no value we know how to
    // send; then there is no usable speed to offer.
    if (caps.windStrength && Object.keys(this.windStrengthPct).length > 0) {
      // minStep snaps the slider to the device's named speeds (e.g. 25 for a
      // LOW/MID/HIGH/AUTO device) instead of a 1-100 range we'd only round anyway.
      this.service.getCharacteristic(Characteristic.RotationSpeed)
        .setProps({ minValue: 0, maxValue: 100, minStep: windStrengthMinStep(this.windStrengthPct) })
        .onGet(() => this.windStrengthPctOf(this.state.windStrength))
        .onSet(async (value: CharacteristicValue) => {
          const strength = pctToWindStrength(this.requireInRange(value, 0, 100), this.windStrengthPct);
          await this.setWindStrength(strength);
        });
    } else {
      this.removeCharacteristicIfPresent(Characteristic.RotationSpeed);
    }

    const swingField = caps.swingField;
    if (swingField) {
      this.service.getCharacteristic(Characteristic.SwingMode)
        .onGet(() =>
          this.state.swingUpDown
            ? Characteristic.SwingMode.SWING_ENABLED
            : Characteristic.SwingMode.SWING_DISABLED,
        )
        .onSet(async (value: CharacteristicValue) => {
          const swing = this.requireOneOf(
            value, [Characteristic.SwingMode.SWING_DISABLED, Characteristic.SwingMode.SWING_ENABLED],
          );
          this.state.swingUpDown = swing === Characteristic.SwingMode.SWING_ENABLED;
          await this.sendControl('SwingMode', {
            windDirection: { [swingField]: this.state.swingUpDown },
          });
        });
    } else {
      this.removeCharacteristicIfPresent(Characteristic.SwingMode);
    }

    this.refreshState();
  }

  getState(): Readonly<AcState> {
    return { ...this.state };
  }

  getCapabilities(): Readonly<Capabilities> {
    return this.caps;
  }

  getWindStrengthPctTable(): Readonly<Record<string, number>> {
    return this.windStrengthPct;
  }

  getTempRangeForMode(mode: string): { minValue: number; maxValue: number; minStep: number } {
    return this.tempRangeForMode(mode);
  }

  onStateChange(listener: (state: Readonly<AcState>) => void) {
    this.stateListeners.push(listener);
  }

  private notifyStateListeners() {
    const snapshot = this.getState();
    for (const listener of this.stateListeners) {
      listener(snapshot);
    }
  }

  async setPower(isOn: boolean): Promise<void> {
    const { Characteristic } = this.platform;
    this.state.isOn = isOn;
    await this.sendControl('Power', {
      operation: { airConOperationMode: this.state.isOn ? AC_OPERATION.ON : AC_OPERATION.OFF },
    });
    this.service.updateCharacteristic(
      Characteristic.Active,
      this.state.isOn ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE,
    );
    this.service.updateCharacteristic(
      Characteristic.CurrentHeaterCoolerState, this.currentHcState(),
    );
    this.notifyStateListeners();
  }

  async setMode(mode: string): Promise<void> {
    const { Characteristic } = this.platform;
    this.state.mode = mode;
    const isConventional = mode === AC_MODE.HEAT || mode === AC_MODE.COOL || mode === AC_MODE.AUTO;
    if (isConventional) {
      this.state.lastConventionalMode = mode;
    }
    await this.sendControl('Mode', {
      airConJobMode: { currentJobMode: this.state.mode },
    });
    if (isConventional) {
      this.service.updateCharacteristic(
        Characteristic.TargetHeaterCoolerState, this.targetModeCharValue(mode),
      );
      this.applyTempRangeProps(mode);
    }
    this.service.updateCharacteristic(
      Characteristic.CurrentHeaterCoolerState, this.currentHcState(),
    );
    this.notifyStateListeners();
  }

  async setTargetTemperature(tempC: number): Promise<void> {
    const { Characteristic } = this.platform;
    this.state.targetTempC = tempC;
    await this.sendControl('Temperature', {
      temperature: { targetTemperature: tempC },
    });
    this.service.updateCharacteristic(Characteristic.CoolingThresholdTemperature, tempC);
    this.service.updateCharacteristic(Characteristic.HeatingThresholdTemperature, tempC);
    this.notifyStateListeners();
  }

  async setWindStrength(strength: string): Promise<void> {
    const { Characteristic } = this.platform;
    this.state.windStrength = strength;
    await this.sendControl('WindStrength', {
      airFlow: { windStrength: strength },
    });
    if (this.service.testCharacteristic(Characteristic.RotationSpeed)) {
      this.service.updateCharacteristic(
        Characteristic.RotationSpeed, this.windStrengthPctOf(strength),
      );
    }
    this.notifyStateListeners();
  }

  /**
   * Sends a control command and logs LG's actual error detail on failure.
   *
   * Calls are serialized per device via `controlQueue`. A HomeKit Scene sets
   * several characteristics at once (power, both temperature thresholds, swing,
   * fan speed), and hap-nodejs fires all those onSet handlers simultaneously.
   * Overlapping requests to LG's API get rejected with a generic "Fail device
   * control" even though each one is individually valid. A single tap only ever
   * changes one characteristic, which is why this never showed up interactively.
   */
  private sendControl(label: string, body: Record<string, unknown>): Promise<void> {
    const run = async () => {
      try {
        await this.platform.thinqApi.controlDevice(this.device.deviceId, body);
      } catch (err) {
        this.platform.log.error(
          `[${this.device.alias}] ${label} control failed: ${controlErrorDetail(err)}`,
        );
        throw err; // let HomeKit surface "No Response" for this characteristic
      }
    };
    const result = this.controlQueue.then(run, run);
    // The queue tail must never reject, or nothing after a failure would ever run.
    this.controlQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  /**
   * HAP validates values sent by HomeKit controllers, but not values set from
   * inside Homebridge (other plugins, automations, setValue()). These guards
   * apply the same rules before anything is forwarded to LG.
   */
  private invalidValue(): Error {
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    return new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
  }

  private requireOneOf(value: CharacteristicValue, allowed: number[]): number {
    const n = typeof value === 'boolean' ? Number(value) : value;
    if (typeof n !== 'number' || !allowed.includes(n)) {
      throw this.invalidValue();
    }
    return n;
  }

  private requireInRange(value: CharacteristicValue, min = -Infinity, max = Infinity): number {
    if (!isFiniteNumber(value) || value < min || value > max) {
      throw this.invalidValue();
    }
    return value;
  }

  /** HomeKit percentage for a wind strength; unknown values (only own keys count) map to 100. */
  private windStrengthPctOf(strength: string): number {
    return Object.hasOwn(this.windStrengthPct, strength) ? this.windStrengthPct[strength] : 100;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private removeCharacteristicIfPresent(char: any) {
    if (this.service.testCharacteristic(char)) {
      this.service.removeCharacteristic(this.service.getCharacteristic(char));
    }
  }

  /** Maps the device's writable job modes to the HomeKit TargetHeaterCoolerState values. */
  private homekitTargetModes(modes?: Set<string>): number[] | undefined {
    if (!modes) return undefined;
    const { Characteristic } = this.platform;
    const values = new Set<number>();
    for (const m of modes) {
      if (m === AC_MODE.HEAT) values.add(Characteristic.TargetHeaterCoolerState.HEAT);
      else if (m === AC_MODE.AUTO) values.add(Characteristic.TargetHeaterCoolerState.AUTO);
      else if (m === AC_MODE.COOL) values.add(Characteristic.TargetHeaterCoolerState.COOL);
    }
    // If none of the modes map to a HomeKit state, don't restrict (avoid empty validValues).
    // Sorted because the set's iteration order follows the device's profile, and
    // validValues is conventionally ascending.
    return values.size > 0 ? [...values].sort((a, b) => a - b) : undefined;
  }

  /** Maps a HEAT/AUTO/COOL mode to its HomeKit TargetHeaterCoolerState value. */
  private targetModeCharValue(mode: string): number {
    const { Characteristic } = this.platform;
    switch (mode) {
      case AC_MODE.HEAT: return Characteristic.TargetHeaterCoolerState.HEAT;
      case AC_MODE.AUTO: return Characteristic.TargetHeaterCoolerState.AUTO;
      default:           return Characteristic.TargetHeaterCoolerState.COOL;
    }
  }

  /** The device's writable temperature bounds for `mode`, falling back to the
   * generic constants when the profile carries no range for it. */
  private tempRangeForMode(mode: string): { minValue: number; maxValue: number; minStep: number } {
    const range = mode === AC_MODE.HEAT ? this.caps.heatTempRange
      : mode === AC_MODE.AUTO ? this.caps.autoTempRange
        : this.caps.coolTempRange;
    return range
      ? { minValue: range.min, maxValue: range.max, minStep: range.step }
      : { minValue: TEMPERATURE_MIN_C, maxValue: TEMPERATURE_MAX_C, minStep: 1 };
  }

  /**
   * Applies the device's own temperature bounds to both threshold characteristics.
   *
   * HAP caps HeatingThresholdTemperature at 25 °C, below the 30 °C LG units accept,
   * so the upper bound deliberately exceeds it. Clamping to 25 was tried and gives
   * up a usable part of the heating range for no observable benefit: the Home app
   * renders and controls these accessories correctly either way.
   */
  private applyTempRangeProps(mode: string) {
    const { Characteristic } = this.platform;
    const props = this.tempRangeForMode(mode);
    // Push the current value first so hap-nodejs' own value/props reconciliation
    // inside setProps() never has to clamp a stale default against new bounds.
    this.service.updateCharacteristic(Characteristic.CoolingThresholdTemperature, this.state.targetTempC);
    this.service.updateCharacteristic(Characteristic.HeatingThresholdTemperature, this.state.targetTempC);
    this.service.getCharacteristic(Characteristic.CoolingThresholdTemperature).setProps(props);
    this.service.getCharacteristic(Characteristic.HeatingThresholdTemperature).setProps(props);
  }

  private currentHcState(): number {
    const { Characteristic } = this.platform;
    if (!this.state.isOn) return Characteristic.CurrentHeaterCoolerState.INACTIVE;
    if (this.state.mode === AC_MODE.HEAT) return Characteristic.CurrentHeaterCoolerState.HEATING;
    if (this.state.mode === AC_MODE.COOL) return Characteristic.CurrentHeaterCoolerState.COOLING;
    return Characteristic.CurrentHeaterCoolerState.IDLE;
  }

  private async refreshState() {
    try {
      const state = await this.platform.thinqApi.getDeviceStatus(this.device.deviceId);
      // Logged once at startup (not on every MQTT push) so the fields a device
      // actually reports are visible without having to query the API by hand.
      this.platform.log.debug(
        `[${this.device.alias}] Initial state: ${JSON.stringify(state)}`,
      );
      this.updateState(state);
    } catch (err) {
      this.platform.log.error(
        `[${this.device.deviceId}] Initial state fetch failed: ${controlErrorDetail(err)}`,
      );
    }
  }

  updateState(data: Record<string, unknown>) {
    const { Characteristic } = this.platform;

    // Everything here comes from LG's cloud: values of the wrong type are ignored
    // instead of being pushed into HomeKit.
    const jobMode      = asString(nested(data, 'airConJobMode', 'currentJobMode'));
    const operation    = asString(nested(data, 'operation', 'airConOperationMode'));
    const currentTemp  = asNumber(nested(data, 'temperature', 'currentTemperature'));
    const targetTemp   = asNumber(nested(data, 'temperature', 'targetTemperature'));
    const windStrength = asString(nested(data, 'airFlow', 'windStrength'));
    const swingRaw     = this.caps.swingField
      ? nested(data, 'windDirection', this.caps.swingField)
      : undefined;
    const swingUpDown  = typeof swingRaw === 'boolean' ? swingRaw : undefined;

    if (operation !== undefined) {
      this.state.isOn = operation === AC_OPERATION.ON;
      this.service.updateCharacteristic(
        Characteristic.Active,
        this.state.isOn ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE,
      );
    }
    if (jobMode !== undefined) {
      this.state.mode = jobMode;
      // FAN and AIR_DRY have no HeaterCooler equivalent, so only a conventional
      // mode updates what HomeKit shows as the target state.
      if (jobMode === AC_MODE.HEAT || jobMode === AC_MODE.COOL || jobMode === AC_MODE.AUTO) {
        if (this.state.lastConventionalMode !== jobMode) {
          this.state.lastConventionalMode = jobMode;
          this.service.updateCharacteristic(
            Characteristic.TargetHeaterCoolerState, this.targetModeCharValue(jobMode),
          );
        }
        this.applyTempRangeProps(jobMode);
      }
      this.service.updateCharacteristic(
        Characteristic.CurrentHeaterCoolerState, this.currentHcState(),
      );
    }
    if (currentTemp !== undefined) {
      this.state.currentTempC = currentTemp;
      this.service.updateCharacteristic(Characteristic.CurrentTemperature, currentTemp);
    }
    if (targetTemp !== undefined) {
      this.state.targetTempC = targetTemp;
      this.service.updateCharacteristic(Characteristic.CoolingThresholdTemperature, targetTemp);
      this.service.updateCharacteristic(Characteristic.HeatingThresholdTemperature, targetTemp);
    }
    if (windStrength !== undefined && this.service.testCharacteristic(Characteristic.RotationSpeed)) {
      this.state.windStrength = windStrength;
      this.service.updateCharacteristic(
        Characteristic.RotationSpeed, this.windStrengthPctOf(windStrength),
      );
    }
    if (swingUpDown !== undefined && this.service.testCharacteristic(Characteristic.SwingMode)) {
      this.state.swingUpDown = swingUpDown === true;
      this.service.updateCharacteristic(
        Characteristic.SwingMode,
        this.state.swingUpDown
          ? Characteristic.SwingMode.SWING_ENABLED
          : Characteristic.SwingMode.SWING_DISABLED,
      );
    }
    this.notifyStateListeners();
  }
}

function nested(obj: Record<string, unknown>, ...keys: string[]): unknown {
  let cur: unknown = obj;
  for (const k of keys) {
    if (cur == null || typeof cur !== 'object' || !Object.hasOwn(cur, k)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return isFiniteNumber(value) ? value : undefined;
}

/** Flattens a device profile's `property` (object, or array for multi-unit devices). */
function properties(profile?: Record<string, unknown>): Record<string, unknown> {
  const p = profile?.['property'];
  // Copied key by key into a prototype-less object, so keys like "__proto__" in
  // the profile stay plain data instead of changing what lookups resolve to.
  const out: Record<string, unknown> = Object.create(null);
  const parts = Array.isArray(p) ? p : [p];
  for (const part of parts) {
    if (part && typeof part === 'object' && !Array.isArray(part)) {
      for (const [key, value] of Object.entries(part as Record<string, unknown>)) {
        out[key] = value;
      }
    }
  }
  return out;
}

/** Returns whether `property.<resource>.<field>` is writable, plus its writable enum values. */
function writable(
  props: Record<string, unknown>, resource: string, field: string,
): { isWritable: boolean; wValues?: string[] } {
  const f = nested(props, resource, field);
  if (!f || typeof f !== 'object') return { isWritable: false };
  const mode = nested(f as Record<string, unknown>, 'mode');
  const isWritable = Array.isArray(mode) && mode.includes('w');
  const wValuesRaw = nested(f as Record<string, unknown>, 'value', 'w');
  const wValues = Array.isArray(wValuesRaw)
    ? wValuesRaw.filter((v): v is string => typeof v === 'string')
    : undefined;
  return { isWritable, wValues };
}

/** Returns the writable {min,max,step} bounds of a `type: "range"` profile field, if any. */
function writableRange(
  props: Record<string, unknown>, resource: string, field: string,
): TempRange | undefined {
  const w = nested(props, resource, field, 'value', 'w');
  if (!w || typeof w !== 'object') return undefined;
  const { min, max, step } = w as Record<string, unknown>;
  // HomeKit props need sane numbers: an inverted, non-finite or zero-step range
  // is discarded in favour of the generic default bounds.
  if (!isFiniteNumber(min) || !isFiniteNumber(max) || min > max) {
    return undefined;
  }
  const safeStep = isFiniteNumber(step) && step > 0 && step <= max - min ? step : 0.5;
  return { min, max, step: safeStep };
}

function parseCapabilities(profile?: Record<string, unknown>): Capabilities {
  const props = properties(profile);
  // No usable profile → expose everything, preserving the previous behaviour.
  if (Object.keys(props).length === 0) {
    return { hasProfile: false, swingField: 'rotateUpDown', windStrength: true };
  }
  // Prefer the vertical axis; a device that only swings horizontally still gets
  // a working SwingMode toggle bound to that axis instead of none at all.
  const swingField = writable(props, 'windDirection', 'rotateUpDown').isWritable ? 'rotateUpDown'
    : writable(props, 'windDirection', 'rotateLeftRight').isWritable ? 'rotateLeftRight'
      : undefined;
  const windStrength = writable(props, 'airFlow', 'windStrength');
  const jobModes = writable(props, 'airConJobMode', 'currentJobMode').wValues;
  return {
    hasProfile: true,
    swingField,
    windStrength: windStrength.isWritable,
    windStrengthValues: windStrength.wValues,
    modes: jobModes ? new Set(jobModes) : undefined,
    heatTempRange: writableRange(props, 'temperature', 'heatTargetTemperature'),
    coolTempRange: writableRange(props, 'temperature', 'coolTargetTemperature'),
    autoTempRange: writableRange(props, 'temperature', 'autoTargetTemperature'),
  };
}
