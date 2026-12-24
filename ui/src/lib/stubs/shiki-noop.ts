const disabled = (): never => {
  throw new Error('shiki highlighter is disabled');
};

export const bundledLanguages: Record<string, never> = {};
export const themes = {
  getTheme: (): undefined => undefined,
};
export const pierreThemes: Record<string, never> = {};
export const shikiThemes: Record<string, never> = {};
export const EncodedTokenMetadata: Record<string, never> = {};
export const INITIAL = 0;

export const createHighlighterCore = disabled;
export const createCssVariablesTheme = disabled;
export const normalizeTheme = disabled;
export const createOnigurumaEngine = disabled;
export const createJavaScriptRegexEngine = disabled;
export const createTheme = disabled;

export default {};
