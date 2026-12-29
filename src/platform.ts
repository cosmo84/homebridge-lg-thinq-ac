import type {
  API,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  Service,
  Characteristic,
} from 'homebridge';
import { v4 as uuidv4 } from 'uuid';
import { PLUGIN_NAME, PLATFORM_NAME } from './settings';
import { AirConditionerAccessory } from './accessory';
import { MatterAirConditionerAccessory, isMatterEnabled } from './matter';
import { ThinQApi, DeviceInfo, httpStatus, isTransient } from './api';
import { cleanText } from './sanitize';

const AC_DEVICE_TYPE = 'DEVICE_AIR_CONDITIONER';
const POLL_INTERVAL_MS = 60_000;
// Upper bound for exponential backoff after repeated transient poll failures.
const MAX_BACKOFF_MS = 15 * 60_000;
const DEFAULT_COUNTRY = 'DE';
// HAP refuses to bridge more than 149 accessories; no real account comes close.
const MAX_DEVICES = 100;

/** A loggable one-line message for anything that was thrown. */
function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return cleanText(raw, 300) || 'unknown error';
}

interface BackoffState {
  failures: number;
  nextPollAt: number;
}

export class LgThinQAcPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  public readonly thinqApi: ThinQApi;

  private readonly cachedAccessories = new Map<string, PlatformAccessory>();
  private readonly deviceAccessories = new Map<string, AirConditionerAccessory>();
  private readonly backoff = new Map<string, BackoffState>();
  private pollTimer?: ReturnType<typeof setInterval>;
  private polling = false;
  private readonly configValid: boolean;
  private readonly matterEnabled: boolean;

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.matterEnabled = config['enableMatter'] === true;

    const rawToken = config['accessToken'];
    const accessToken = typeof rawToken === 'string' ? rawToken.trim() : '';
    // A token is sent verbatim as an HTTP header, so it must be a single printable token.
    this.configValid = /^[\x21-\x7e]+$/.test(accessToken);
    if (!this.configValid) {
      this.log.error(
        'No valid "accessToken" configured. Create a Personal Access Token at '
        + 'https://connect-pat.lgthinq.com and add it to the plugin config. The plugin stays idle.',
      );
    }

    const rawCountry = config['countryCode'];
    let countryCode = typeof rawCountry === 'string' ? rawCountry.trim().toUpperCase() : '';
    if (!/^[A-Z]{2}$/.test(countryCode)) {
      if (countryCode !== '') {
        this.log.warn(`Invalid countryCode in config, falling back to ${DEFAULT_COUNTRY}.`);
      }
      countryCode = DEFAULT_COUNTRY;
    }

    this.thinqApi = new ThinQApi(accessToken, countryCode, uuidv4());

    this.api.on('didFinishLaunching', () => {
      if (this.configValid) {
        this.initialize().catch(err => this.log.error('Initialization failed:', errorMessage(err)));
      }
    });
    this.api.on('shutdown', () => {
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
      }
    });
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.cachedAccessories.set(accessory.UUID, accessory);
  }

  private async initialize() {
    this.warnIfMatterUnavailable();
    await this.discoverDevices();
    if (this.deviceAccessories.size > 0) {
      this.pollTimer = setInterval(() => {
        this.pollAllDevices().catch(err => this.log.error('Polling failed:', errorMessage(err)));
      }, POLL_INTERVAL_MS);
    }
  }

  /** Without this, `enableMatter` silently does nothing when the plugin's bridge has no Matter. */
  private warnIfMatterUnavailable() {
    if (!this.matterEnabled || isMatterEnabled(this.api)) {
      return;
    }
    this.log.warn(
      typeof this.api.isMatterEnabled === 'function'
        ? '"Enable Matter Support" is on, but Matter is off for the bridge this plugin runs on. '
          + 'In the Homebridge UI, open this plugin\'s bridge settings, enable Matter there and restart '
          + 'Homebridge. If the plugin runs on the main bridge, enable Matter in the Homebridge settings.'
        : '"Enable Matter Support" is on, but Matter requires Homebridge v2.',
    );
  }

  private async discoverDevices() {
    let devices: DeviceInfo[];
    try {
      const all = await this.thinqApi.getDevices();
      const seen = new Set<string>();
      devices = all.filter(d => d.deviceType === AC_DEVICE_TYPE && !seen.has(d.deviceId) && seen.add(d.deviceId));
    } catch (err) {
      this.log.error('Failed to fetch device list:', errorMessage(err));
      return;
    }

    this.log.info(`Found ${devices.length} LG AC device(s)`);
    if (devices.length > MAX_DEVICES) {
      this.log.warn(`Only the first ${MAX_DEVICES} devices are set up.`);
      devices = devices.slice(0, MAX_DEVICES);
    }

    for (const device of devices) {
      // One device failing to set up must not take the others (or Homebridge) down.
      try {
        await this.setUpDevice(device);
      } catch (err) {
        this.log.error(`[${device.alias || device.deviceId}] Setup failed:`, errorMessage(err));
      }
    }
  }

  private async setUpDevice(device: DeviceInfo) {
    const uuid = this.api.hap.uuid.generate(device.deviceId);
    const existingAccessory = this.cachedAccessories.get(uuid);
    const accessory = existingAccessory
      ?? new this.api.platformAccessory(device.alias || device.deviceId, uuid);

    // 0.1.8-beta.1 set this to AIR_CONDITIONER. The category is persisted in the
    // accessory cache, so restoring the previous behaviour means writing it back
    // rather than merely no longer assigning it.
    accessory.category = this.api.hap.Categories.OTHER;
    accessory.context['device'] = device;

    // Fetch the profile so the accessory only exposes supported features.
    // On failure we pass no profile and the accessory exposes everything.
    let profile: Record<string, unknown> | undefined;
    try {
      profile = await this.thinqApi.getDeviceProfile(device.deviceId);
      // The profile is the ground truth for which features a model supports, and
      // it differs between model variants we can't test against. Dumping it at
      // debug level turns "feature X is missing" reports into a one-round answer.
      this.log.debug(
        `[${device.alias}] Profile (${device.deviceType}/${device.modelName}): `
        + JSON.stringify(profile),
      );
    } catch (err) {
      this.log.warn(
        `[${device.alias}] Profile fetch failed, exposing all features:`, errorMessage(err),
      );
    }

    const acAccessory = new AirConditionerAccessory(this, accessory, device, profile);
    this.deviceAccessories.set(device.deviceId, acAccessory);

    if (existingAccessory) {
      this.api.updatePlatformAccessories([existingAccessory]);
    } else {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cachedAccessories.set(uuid, accessory);
    }

    if (this.matterEnabled && isMatterEnabled(this.api)) {
      try {
        const matterAc = new MatterAirConditionerAccessory(this, acAccessory, device);
        await matterAc.register();
        this.log.info(`[${device.alias}] Registered Matter RoomAirConditioner accessory`);
      } catch (err) {
        this.log.error(`[${device.alias}] Matter setup failed:`, errorMessage(err));
      }
    }

    this.log.info(`[${device.alias}] Registered`);
  }

  private async pollAllDevices() {
    // A slow round must not overlap the next one and pile up requests.
    if (this.polling) {
      return;
    }
    this.polling = true;
    try {
      await this.pollRound();
    } finally {
      this.polling = false;
    }
  }

  private async pollRound() {
    const now = Date.now();
    for (const [deviceId, accessory] of this.deviceAccessories) {
      const state = this.backoff.get(deviceId);
      if (state && now < state.nextPollAt) {
        continue; // still backing off after earlier transient failures
      }
      try {
        const status = await this.thinqApi.getDeviceStatus(deviceId);
        accessory.updateState(status);
        if (state) {
          this.backoff.delete(deviceId);
          this.log.info(`[${deviceId}] Recovered, resuming normal polling`);
        }
      } catch (err) {
        this.handlePollError(deviceId, err);
      }
    }
  }

  private handlePollError(deviceId: string, err: unknown) {
    const status = httpStatus(err);
    const message = errorMessage(err);

    // Transient failures (rate limiting, 5xx, network errors) back off instead of
    // hammering the API; anything else is a hard error we surface immediately.
    if (!isTransient(err)) {
      this.backoff.delete(deviceId);
      this.log.error(`[${deviceId}] Poll failed:`, message);
      return;
    }

    const failures = (this.backoff.get(deviceId)?.failures ?? 0) + 1;
    const delay = Math.min(POLL_INTERVAL_MS * 2 ** failures, MAX_BACKOFF_MS);
    const jittered = delay + Math.floor(Math.random() * 1_000);
    this.backoff.set(deviceId, { failures, nextPollAt: Date.now() + jittered });

    this.log.warn(
      `[${deviceId}] Poll failed (${status ?? 'network error'}), backing off ~${Math.round(jittered / 1_000)}s `
      + `(attempt ${failures}):`,
      message,
    );
  }
}
