import type {MediaSyncApi} from '@shared/api';

/** Null when the page is opened outside the desktop app. */
export function getApi(): MediaSyncApi | null {
  return window.mediaSync ?? null;
}

/** Electron wraps errors as "Error invoking remote method 'x': Error: message". */
export function errorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '');
}
