import { themes as themeLoaders } from './highlights-themes-loader';

interface MinimalZedTheme {
  name?: string;
  appearance?: string;
  style?: Record<string, unknown>;
}

interface ResolvedTheme {
  name: string;
  type: 'light' | 'dark';
  colors: Record<string, string>;
  zed: MinimalZedTheme;
  fg: string;
  bg: string;
}

const disabled = (): never => {
  throw new Error('Main-thread @pierre/highlights backend is disabled; use the ES worker pool');
};

function normalizeZedTheme(name: string, raw: unknown): ResolvedTheme {
  const family = raw as { themes?: MinimalZedTheme[] } | MinimalZedTheme;
  const base =
    family && typeof family === 'object' && 'themes' in family && Array.isArray(family.themes)
      ? (family.themes[0] ?? {})
      : ((family as MinimalZedTheme) ?? {});
  const style = (base.style ?? {}) as Record<string, unknown>;
  const colors: Record<string, string> = {};
  for (const [key, value] of Object.entries(style)) {
    if (typeof value === 'string') {
      colors[key] = value;
    }
  }
  const type: 'light' | 'dark' = base.appearance === 'light' ? 'light' : 'dark';
  return {
    name,
    type,
    colors,
    zed: { ...base, name },
    fg:
      colors['editor.foreground'] ??
      colors.text ??
      colors.foreground ??
      (type === 'light' ? '#333333' : '#bbbbbb'),
    bg:
      colors['editor.background'] ??
      colors.background ??
      (type === 'light' ? '#ffffff' : '#1e1e1e'),
  };
}

export function codeToTokens(code: string) {
  const lines = code.split('\n');
  return {
    tokens: lines.map((line) => (line.length > 0 ? [{ content: line, offset: 0 }] : [])),
  };
}

export const isSupportedLanguage = (): boolean => false;
export const registerLanguages = (): void => {};

export class LiveTokenizer {
  constructor() {
    disabled();
  }
}

/**
 * Lightweight main-thread stub for `@pierre/diffs`'s `HighlightsHighlighter`.
 *
 * `WorkerPoolManager` still initializes the shared highlighter on the main
 * thread for theme resolution and plain-text placeholder rendering before the
 * ES worker responds. This stub satisfies that contract without bundling
 * `@pierre/highlights` (or its embedded WASM) into the main bundle.
 */
export class HighlightsHighlighter {
  readonly name = 'highlights' as const;
  isDisposed = false;
  private readonly resolvedThemes = new Map<string, ResolvedTheme>();

  readonly themeResolver = {
    hasResolvedThemes: (names: string[]): boolean =>
      names.every((name) => this.resolvedThemes.has(name)),
    getResolvedTheme: (name: string): ResolvedTheme | undefined => this.resolvedThemes.get(name),
    resolveThemes: async (names: string[]): Promise<ResolvedTheme[]> => {
      const results: ResolvedTheme[] = [];
      for (const name of names) {
        let existing = this.resolvedThemes.get(name);
        if (!existing) {
          const loader = themeLoaders[name as keyof typeof themeLoaders];
          if (loader) {
            const mod = await loader();
            const raw = 'default' in mod ? mod.default : mod;
            existing = normalizeZedTheme(name, raw);
          } else {
            existing = normalizeZedTheme(name, {
              appearance: name.includes('light') ? 'light' : 'dark',
              style: {},
            });
          }
          this.resolvedThemes.set(name, existing);
        }
        results.push(existing);
      }
      return results;
    },
  };

  getTheme(name: string): ResolvedTheme {
    const existing = this.resolvedThemes.get(name);
    if (existing) return existing;
    const fallback = normalizeZedTheme(name, {
      appearance: name.includes('light') ? 'light' : 'dark',
      style: {},
    });
    this.resolvedThemes.set(name, fallback);
    return fallback;
  }

  codeToTokens(code: string) {
    return codeToTokens(code);
  }

  async loadLanguages(_languages: string[]): Promise<void> {}

  hasLoadedLanguages(_languages: string[]): boolean {
    return !this.isDisposed;
  }

  attachLanguages(_languages: unknown[]): void {}

  createEditorTokenizer(): never {
    return disabled();
  }

  createStreamTokenizer(): never {
    return disabled();
  }

  dispose(): void {
    this.isDisposed = true;
    this.resolvedThemes.clear();
  }
}

export default {};
