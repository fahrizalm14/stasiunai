/**
 * Code appearance preferences: code palette, font size, line height and ligatures.
 * Kept apart from the app theme (`stasiunai:theme`) so the two can be changed independently.
 */

export type CodeThemeChoice = 'system' | 'one-dark' | 'one-light';

export interface CodeAppearance {
  theme: CodeThemeChoice;
  fontSize: number;
  lineHeight: number;
  ligatures: boolean;
}

export const CODE_APPEARANCE_STORAGE_KEY = 'stasiunai:code-appearance';
export const CODE_THEME_CHOICES: readonly CodeThemeChoice[] = ['system', 'one-dark', 'one-light'];
export const CODE_FONT_SIZES: readonly number[] = [9, 10, 11, 12, 13, 14, 15, 16];
export const CODE_LINE_HEIGHTS: readonly number[] = [1.4, 1.5, 1.6, 1.7];

export const DEFAULT_CODE_APPEARANCE: Readonly<CodeAppearance> = Object.freeze({
  theme: 'system',
  fontSize: 13,
  lineHeight: 1.5,
  ligatures: true,
});

const FIRA_CODE_FACES = [
  { weight: '400', href: './assets/@fontsource/fira-code/files/fira-code-latin-400-normal.woff2' },
  { weight: '500', href: './assets/@fontsource/fira-code/files/fira-code-latin-500-normal.woff2' },
] as const;

/** Return a complete preference object. Any missing or invalid field falls back to its default. */
export function normalizeCodeAppearance(value: unknown): CodeAppearance {
  const raw: Partial<Record<keyof CodeAppearance, unknown>> =
    value && typeof value === 'object' ? value as Partial<Record<keyof CodeAppearance, unknown>> : {};
  return {
    theme: CODE_THEME_CHOICES.find(choice => choice === raw.theme) ?? DEFAULT_CODE_APPEARANCE.theme,
    fontSize: CODE_FONT_SIZES.find(size => size === raw.fontSize) ?? DEFAULT_CODE_APPEARANCE.fontSize,
    lineHeight: CODE_LINE_HEIGHTS.find(height => height === raw.lineHeight) ?? DEFAULT_CODE_APPEARANCE.lineHeight,
    ligatures: typeof raw.ligatures === 'boolean' ? raw.ligatures : DEFAULT_CODE_APPEARANCE.ligatures,
  };
}

/** Read saved preferences. Corrupt JSON, missing storage or invalid fields yield the defaults. */
export function readCodeAppearance(storage: Pick<Storage, 'getItem'> | null = safeStorage()): CodeAppearance {
  try {
    const saved = storage?.getItem(CODE_APPEARANCE_STORAGE_KEY);
    if (!saved) return normalizeCodeAppearance(null);
    return normalizeCodeAppearance(JSON.parse(saved));
  } catch {
    return normalizeCodeAppearance(null);
  }
}

/** Save normalized preferences and return what was stored. */
export function writeCodeAppearance(
  prefs: Partial<CodeAppearance>,
  storage: Pick<Storage, 'setItem'> | null = safeStorage(),
): CodeAppearance {
  const next = normalizeCodeAppearance({ ...DEFAULT_CODE_APPEARANCE, ...prefs });
  try {
    storage?.setItem(CODE_APPEARANCE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors in restricted frames; the preference still applies for this session.
  }
  return next;
}

/**
 * Apply preferences to the root element. Font size, line height and ligatures become CSS variables.
 * An explicit palette is exposed as `data-code-theme`; `system` removes the attribute so the app theme decides.
 */
export function applyCodeAppearance(root: HTMLElement, prefs: CodeAppearance): void {
  // Guarded like the other inline-style writers, so minimal DOM stand-ins in tests keep working.
  if (typeof root.style?.setProperty === 'function') {
    root.style.setProperty('--code-font-size', `${prefs.fontSize}px`);
    root.style.setProperty('--code-line-height', String(prefs.lineHeight));
    root.style.setProperty('--code-ligatures', prefs.ligatures ? 'normal' : 'none');
  }
  if (prefs.theme === 'system') root.removeAttribute('data-code-theme');
  else root.setAttribute('data-code-theme', prefs.theme);
}

let firaCodeLoading: Promise<void> | null = null;

/**
 * Register the bundled Fira Code faces. Runs once; resolves even if a face fails, so the
 * monospace fallback in the font stack takes over.
 */
export function loadCodeFonts(doc: Document = document): Promise<void> {
  if (firaCodeLoading) return firaCodeLoading;
  if (typeof FontFace === 'undefined' || !doc.fonts) {
    firaCodeLoading = Promise.resolve();
    return firaCodeLoading;
  }
  firaCodeLoading = Promise.all(FIRA_CODE_FACES.map(async face => {
    const font = new FontFace('Fira Code', `url(${face.href}) format("woff2")`, {
      weight: face.weight,
      style: 'normal',
      display: 'swap',
    });
    doc.fonts.add(font);
    await font.load();
  })).then(() => undefined, () => undefined);
  return firaCodeLoading;
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
