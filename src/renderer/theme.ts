import {useSyncExternalStore} from 'react';

const THEME_KEY = 'contact-sync.mode';
const root = document.documentElement;

function savedMode(): string | null {
  try {
    return window.localStorage.getItem(THEME_KEY);
  } catch {
    return null;
  }
}

/** Call before the first render, so a dark start never flashes light. */
export function applySavedTheme(): void {
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.mode = savedMode() ?? (systemDark ? 'dark' : 'light');
}

function isDark(): boolean {
  return root.dataset.mode === 'dark';
}

export function toggleTheme(): void {
  root.dataset.mode = isDark() ? 'light' : 'dark';
  try {
    window.localStorage.setItem(THEME_KEY, root.dataset.mode);
  } catch {
    // The mode still applies until the app closes.
  }
}

export function useIsDark(): boolean {
  return useSyncExternalStore((onChange) => {
    const observer = new MutationObserver(onChange);
    observer.observe(root, {attributes: true, attributeFilter: ['data-mode']});
    return () => observer.disconnect();
  }, isDark);
}
