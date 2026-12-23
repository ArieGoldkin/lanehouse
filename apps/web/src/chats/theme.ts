/**
 * The Chats theme menu's two choices, each stored per browser and guarded and validated like the layout:
 * anything unreadable, unknown or refused reads the default, and a refused write keeps the choice for this
 * visit only. Theme: System (follow the OS), Light or Dark. Palette: one of six.
 */
export type ThemeChoice = 'system' | 'light' | 'dark'
export const CHATS_THEME_KEY = 'lanehouse.chats.theme:v1'
/** The Theme group, in the menu's order. */
export const THEMES: readonly ThemeChoice[] = ['system', 'light', 'dark']
const THEME_WORD: Record<ThemeChoice, string> = { system: 'System', light: 'Light', dark: 'Dark' }

export type PaletteChoice = 'graphite' | 'teal' | 'iris' | 'rose' | 'olive' | 'orchid'
export const CHATS_PALETTE_KEY = 'lanehouse.chats.palette:v1'
/** The Palette group, in the menu's order. */
export const PALETTES: readonly PaletteChoice[] = ['graphite', 'teal', 'iris', 'rose', 'olive', 'orchid']
/** The default palette when the browser has no saved choice. */
export const DEFAULT_PALETTE: PaletteChoice = 'graphite'
const PALETTE_WORD: Record<PaletteChoice, string> = { graphite: 'Graphite', teal: 'Teal', iris: 'Iris', rose: 'Rose', olive: 'Olive', orchid: 'Orchid' }

function readChoice<T extends string>(key: string, allowed: readonly T[], fallback: T, storage?: Pick<Storage, 'getItem'>): T {
  try {
    const raw = (storage ?? window.localStorage).getItem(key)
    if (raw === null) return fallback
    const value: unknown = JSON.parse(raw)
    return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : fallback
  } catch { return fallback }
}
function writeChoice(key: string, value: string, storage?: Pick<Storage, 'setItem'>): void {
  try { (storage ?? window.localStorage).setItem(key, JSON.stringify(value)) }
  catch { /* Private browsing or a full store keeps this visit's choice only. */ }
}

export const readThemeChoice = (storage?: Pick<Storage, 'getItem'>): ThemeChoice => readChoice(CHATS_THEME_KEY, THEMES, 'system', storage)
export const writeThemeChoice = (choice: ThemeChoice, storage?: Pick<Storage, 'setItem'>) => writeChoice(CHATS_THEME_KEY, choice, storage)
export const readPaletteChoice = (storage?: Pick<Storage, 'getItem'>): PaletteChoice => readChoice(CHATS_PALETTE_KEY, PALETTES, DEFAULT_PALETTE, storage)
export const writePaletteChoice = (choice: PaletteChoice, storage?: Pick<Storage, 'setItem'>) => writeChoice(CHATS_PALETTE_KEY, choice, storage)

/** The choice as the menu and the button show it. */
export const themeWord = (choice: ThemeChoice) => THEME_WORD[choice]
export const paletteWord = (choice: PaletteChoice) => PALETTE_WORD[choice]

/** The button's accessible name: both current choices (the menu it opens says the rest). */
export function pickerButtonName(theme: ThemeChoice, palette: PaletteChoice): string {
  return `Theme and palette: ${THEME_WORD[theme]}, ${PALETTE_WORD[palette]}`
}
