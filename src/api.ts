import axios, { AxiosInstance } from 'axios';
import { v4 as uuidv4 } from 'uuid';
import { cleanText } from './sanitize';

const API_KEY = 'v6GFvkweNo7DK7yD3ylIZ9w52aKBU0eJ7wLXkSR3';

// A hung request must not stall polling forever, and no legitimate ThinQ response
// comes anywhere near 1 MiB.
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 1024 * 1024;
// Longest LG response body we copy into a log line.
const MAX_LOGGED_BODY_CHARS = 1_000;

// Country-to-region mapping as defined by LG's official SDK
// (thinq-connect/pythinqconnect, thinqconnect/country.py). Every other country uses EIC.
const AIC_COUNTRIES = [
  'AG', 'AR', 'AW', 'BB', 'BO', 'BR', 'BS', 'BZ', 'CA', 'CL', 'CO', 'CR', 'CU',
  'DM', 'DO', 'EC', 'GD', 'GT', 'GY', 'HN', 'HT', 'JM', 'KN', 'LC', 'MX', 'NI',
  'PA', 'PE', 'PR', 'PY', 'SR', 'SV', 'TT', 'US', 'UY', 'VC', 'VE',
];
const KIC_COUNTRIES = [
  'AU', 'BD', 'CN', 'HK', 'ID', 'IN', 'JP', 'KH', 'KR', 'LA', 'LK', 'MM', 'MY',
  'NP', 'NZ', 'PH', 'SG', 'TH', 'TW', 'VN',
];

function regionUrl(countryCode: string): string {
  if (AIC_COUNTRIES.includes(countryCode)) {
    return 'https://api-aic.lgthinq.com';
  }
  if (KIC_COUNTRIES.includes(countryCode)) {
    return 'https://api-kic.lgthinq.com';
  }
  return 'https://api-eic.lgthinq.com';
}

function msgId(): string {
  const bytes = Buffer.from(uuidv4().replace(/-/g, ''), 'hex');
  return bytes.toString('base64url').slice(0, 22);
}

/** Returns the HTTP status code of an Axios error, or undefined for network/timeout errors. */
export function httpStatus(err: unknown): number | undefined {
  return axios.isAxiosError(err) ? err.response?.status : undefined;
}

/**
 * Builds a human-readable one-line description of a failed control request,
 * including the HTTP status and LG's response body (which carries the real
 * reason, e.g. `{"error":{"code":"...","message":"..."}}`). Axios' own message
 * only says "Request failed with status code 400" and hides that detail.
 */
export function controlErrorDetail(err: unknown): string {
  const status = httpStatus(err);
  const data = axios.isAxiosError(err) ? err.response?.data : undefined;
  const body = data !== undefined
    ? ` body=${truncate(JSON.stringify(data) ?? String(data), MAX_LOGGED_BODY_CHARS)}`
    : '';
  return `${status ?? 'network error'}: ${cleanText((err as Error)?.message, 300)}${body}`;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…(truncated)` : text;
}

/**
 * A failure is transient when it usually clears on its own: rate limiting (416/429),
 * server-side errors (5xx), or a network/timeout error with no response at all.
 */
export function isTransient(err: unknown): boolean {
  const status = httpStatus(err);
  return status === undefined || status === 416 || status === 429 || status >= 500;
}

/** Retries fn on transient failures with short exponential backoff; rethrows anything else. */
async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseDelayMs = 500): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransient(err) || attempt >= attempts - 1) {
        throw err;
      }
      const delay = baseDelayMs * 2 ** attempt + Math.floor(Math.random() * 250);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export interface DeviceInfo {
  deviceId: string;
  deviceType: string;
  modelName: string;
  alias: string;
  reportable: boolean;
}

export class ThinQApi {
  private readonly http: AxiosInstance;

  constructor(accessToken: string, countryCode: string, clientId: string) {
    this.http = axios.create({
      baseURL: regionUrl(countryCode),
      timeout: REQUEST_TIMEOUT_MS,
      // The ThinQ API never redirects; refusing to follow keeps the bearer token
      // from ever being sent anywhere but the LG host chosen above.
      maxRedirects: 0,
      maxContentLength: MAX_BODY_BYTES,
      maxBodyLength: MAX_BODY_BYTES,
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'x-country': countryCode,
        'x-client-id': clientId,
        'x-api-key': API_KEY,
      },
    });
  }

  private h() {
    return { 'x-message-id': msgId() };
  }

  async getDevices(): Promise<DeviceInfo[]> {
    const res = await this.http.get('/devices', { headers: this.h() });
    const items: unknown = res.data?.response;
    if (!Array.isArray(items)) {
      return [];
    }
    const devices: DeviceInfo[] = [];
    for (const d of items) {
      if (!d || typeof d !== 'object') {
        continue;
      }
      const rec = d as Record<string, unknown>;
      const deviceId = rec['deviceId'];
      // The id becomes part of request paths and the accessory UUID, so anything
      // that isn't a plain, non-empty string is dropped rather than repaired.
      if (typeof deviceId !== 'string' || deviceId === '' || cleanText(deviceId, 256) !== deviceId) {
        continue;
      }
      const rawInfo = rec['deviceInfo'];
      const info = (rawInfo && typeof rawInfo === 'object' ? rawInfo : {}) as Record<string, unknown>;
      devices.push({
        deviceId,
        deviceType: cleanText(info['deviceType']),
        modelName: cleanText(info['modelName']),
        alias: cleanText(info['alias']),
        reportable: typeof info['reportable'] === 'boolean' ? info['reportable'] : true,
      });
    }
    return devices;
  }

  async getDeviceStatus(deviceId: string): Promise<Record<string, unknown>> {
    const res = await this.http.get(`/devices/${encodeURIComponent(deviceId)}/state`, { headers: this.h() });
    return asRecord(res.data?.response);
  }

  /**
   * Fetches the device profile, which describes every property the device
   * exposes and whether it is readable ('r') and/or writable ('w'). We use it
   * to only expose HomeKit characteristics the device actually supports, so we
   * never send control commands (e.g. swing) that LG rejects with an error.
   */
  async getDeviceProfile(deviceId: string): Promise<Record<string, unknown>> {
    const res = await this.http.get(`/devices/${encodeURIComponent(deviceId)}/profile`, { headers: this.h() });
    return asRecord(res.data?.response);
  }

  async controlDevice(deviceId: string, body: Record<string, unknown>): Promise<void> {
    // Control is user-initiated and low-volume, so retry transient failures (e.g. LG
    // rate-limiting with 416/429) instead of surfacing them to HomeKit as "No Response".
    await withRetry(() => this.http.post(`/devices/${encodeURIComponent(deviceId)}/control`, body, { headers: this.h() }));
  }
}

/** Returns `value` if it is a plain JSON object, otherwise an empty object. */
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
