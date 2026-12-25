import fs from 'node:fs';
import path from 'node:path';
import {app} from 'electron';
import {defaultSettings} from '../shared/sync-state.js';
import type {AppSettings} from '../shared/types.js';
import {writeFileAtomic} from './atomic-file.js';

/** Settings are read for every message, so keep the parsed copy in memory. */
let cached: AppSettings | null = null;

/** Test helper: forget the in-memory copy, as a restart would. */
export function resetSettingsCacheForTests(): void {
  cached = null;
}

function settingsPath(): string {
  return path.join(app.getPath('userData'), 'settings.json');
}

function readSettings(file: string): AppSettings | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as AppSettings | null;
    if (!raw || typeof raw !== 'object') {
      return null;
    }
    return {...defaultSettings(), ...raw, contacts: raw.contacts ?? {}};
  } catch {
    return null;
  }
}

export function loadSettings(): AppSettings {
  if (cached) {
    return cached;
  }
  const file = settingsPath();
  let settings = readSettings(file);
  if (!settings) {
    if (fs.existsSync(file)) {
      // Keep the damaged file for recovery instead of overwriting it.
      console.error('settings.json is damaged; using the backup copy');
      fs.renameSync(file, path.join(path.dirname(file), 'settings.damaged.json'));
    }
    settings = readSettings(`${file}.bak`) ?? defaultSettings();
  }
  cached = settings;
  return settings;
}

export function saveSettings(settings: AppSettings): void {
  writeFileAtomic(settingsPath(), JSON.stringify(settings, null, 2), {backup: true});
  cached = settings;
}

/** Removes a dead WhatsApp login so the next start shows a fresh QR code. */
export function clearAuth(): void {
  fs.rmSync(authDir(), {recursive: true, force: true});
}

export function authDir(): string {
  return path.join(app.getPath('userData'), 'whatsapp-auth');
}
