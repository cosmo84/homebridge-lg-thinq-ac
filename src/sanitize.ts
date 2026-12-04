// Control characters, line/paragraph separators and bidi overrides. None of them
// belong in a device name, and in a log line or a HomeKit name they only do harm.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * Normalizes free text that comes from LG's cloud (device alias, model name, …)
 * before it reaches logs or HomeKit: drops unsafe characters and caps the length.
 * Non-strings become ''.
 */
export function cleanText(value: unknown, maxLength = 64): string {
  if (typeof value !== 'string') {
    return '';
  }
  return value.replace(UNSAFE_CHARS, '').trim().slice(0, maxLength);
}

/** True for a finite number (rejects NaN, ±Infinity and non-numbers). */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
