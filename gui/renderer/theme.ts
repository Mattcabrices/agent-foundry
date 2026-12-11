/** Light / dark theme, chosen in Settings → Appearance (Dark, Light, or Match system). */
export type ThemeChoice = 'system' | 'dark' | 'light';

const KEY = 'foundry.theme';
const media = window.matchMedia('(prefers-color-scheme: light)');

export function themeChoice(): ThemeChoice {
  const v = localStorage.getItem(KEY);
  // Dark until you choose otherwise, so the app's look does not change under you.
  return v === 'system' || v === 'light' ? v : 'dark';
}

export function applyTheme(): void {
  const c = themeChoice();
  const light = c === 'light' || (c === 'system' && media.matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
}

export function setThemeChoice(c: ThemeChoice): void {
  localStorage.setItem(KEY, c);
  applyTheme();
}

media.addEventListener('change', applyTheme);
