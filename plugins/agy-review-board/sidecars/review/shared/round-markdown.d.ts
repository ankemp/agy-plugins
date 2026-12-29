export interface RoundMarkdownRound {
  roundId: string;
  index: number;
  createdAt?: string;
  mode: string;
  preReviewSha: string | null;
}

export interface RoundMarkdownComment {
  id?: string;
  filePath?: string;
  side?: string;
  lineNumber?: number;
  endLineNumber?: number;
  quote?: string;
  body?: string;
}

export interface RenderRoundMarkdownParams {
  round: RoundMarkdownRound;
  repoRoot: string;
  branch: string;
  comments?: readonly RoundMarkdownComment[];
  generalNote?: string;
}

export interface BuildRoundMarkdownPreviewOptions {
  comments: readonly RoundMarkdownComment[];
  generalNote: string;
}

export function compareStrings(a: string, b: string): number;

export function buildCodeFence(text: string): string;

export function renderRoundMarkdown(params: RenderRoundMarkdownParams): string;

export function buildRoundMarkdownPreview(opts: BuildRoundMarkdownPreviewOptions): string;
