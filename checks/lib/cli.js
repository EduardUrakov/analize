/**
 * Shared CLI argument parsing and run context.
 * Every check script uses the same interface so that findings can be
 * merged into a single run directory.
 */

import { mkdir } from 'node:fs/promises';
import { resolve, isAbsolute } from 'node:path';

export const DEVICES = ['real-ios', 'webkit-emu', 'real-android', 'chromium-emu'];

/**
 * Parse `--key value` and `--flag` arguments.
 * @param {string[]} argv process.argv slice
 * @param {Record<string, {type: 'string'|'boolean', default?: any, required?: boolean}>} spec
 */
export function parseArgs(argv, spec) {
  const out = {};
  for (const [key, cfg] of Object.entries(spec)) out[key] = cfg.default;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;

    const key = token.slice(2);
    if (!(key in spec)) {
      throw new Error(`Unknown argument: --${key}`);
    }

    const cfg = spec[key];
    if (cfg.type === 'boolean') {
      out[key] = true;
      continue;
    }

    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Argument --${key} requires a value`);
    }
    out[key] = value;
    i += 1;
  }

  for (const [key, cfg] of Object.entries(spec)) {
    if (cfg.required && out[key] === undefined) {
      throw new Error(`Missing required argument: --${key}`);
    }
  }

  return out;
}

export const COMMON_ARGS = {
  targets: { type: 'string', required: true },
  out: { type: 'string', required: true },
  device: { type: 'string', default: 'chromium-emu' },
  run: { type: 'string', default: 'ad-hoc' },
  width: { type: 'string', default: '390' },
  height: { type: 'string', default: '844' },
};

/**
 * Validate the device label against the allowed set.
 * @param {string} device
 */
export function assertDevice(device) {
  if (!DEVICES.includes(device)) {
    throw new Error(
      `Invalid --device "${device}". Allowed: ${DEVICES.join(', ')}`
    );
  }
  return device;
}

/**
 * Resolve an output path relative to the project root (parent of checks/).
 * @param {string} outArg
 * @param {string} relativeSubPath
 */
export function resolveOut(outArg, relativeSubPath) {
  const base = isAbsolute(outArg) ? outArg : resolve(process.cwd(), outArg);
  return resolve(base, relativeSubPath);
}

/**
 * Ensure a directory exists.
 * @param {string} dirPath
 */
export async function ensureDir(dirPath) {
  await mkdir(dirPath, { recursive: true });
}

/**
 * Viewport presets used when a real device is not available.
 * Widths match the reference devices from evidence-protocol.md.
 */
export const VIEWPORT_PRESETS = {
  'webkit-emu': { width: 390, height: 844, label: 'iPhone 14/15 (WebKit)' },
  'chromium-emu': { width: 412, height: 915, label: 'Android (Chromium)' },
};