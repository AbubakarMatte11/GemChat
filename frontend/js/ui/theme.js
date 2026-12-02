/**
 * Theme preference: 'system' (default) | 'light' | 'dark', persisted in localStorage.
 * The inline script in <head> applies the same logic before first paint to avoid a flash.
 */

import { STORAGE_KEYS } from '../config.js';

const VALID = new Set(['system', 'light', 'dark']);
const THEME_COLORS = { light: '#f4f5fa', dark: '#0e0f1a' };
const media = window.matchMedia?.('(prefers-color-scheme: dark)');

export function getThemePreference() {
  try {
    const value = localStorage.getItem(STORAGE_KEYS.theme);
    return VALID.has(value) ? value : 'system';
  } catch {
    return 'system';
  }
}

function resolve(preference) {
  if (preference === 'light' || preference === 'dark') return preference;
  return media?.matches ? 'dark' : 'light';
}

export function applyTheme(preference = getThemePreference()) {
  const theme = resolve(preference);
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.themePreference = preference;
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    meta.setAttribute('content', THEME_COLORS[theme]);
  }
  return theme;
}

export function setThemePreference(preference) {
  const value = VALID.has(preference) ? preference : 'system';
  try {
    if (value === 'system') localStorage.removeItem(STORAGE_KEYS.theme);
    else localStorage.setItem(STORAGE_KEYS.theme, value);
  } catch {
    /* storage unavailable (private mode) — still apply for this session */
  }
  applyTheme(value);
}

/** Follow OS changes while on 'system', and changes made in other tabs. */
export function watchTheme() {
  applyTheme();
  media?.addEventListener?.('change', () => {
    if (getThemePreference() === 'system') applyTheme('system');
  });
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEYS.theme) applyTheme();
  });
}
