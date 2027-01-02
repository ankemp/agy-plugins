export interface ParsedPatchLines {
  additions: Map<number, string>;
  deletions: Map<number, string>;
}

export interface LineMapAnchor {
  before: string[];
  after: string[];
}

export interface ExtractQuoteAndAnchorOptions {
  requireCompleteRange?: boolean;
}

export interface ExtractedLineMapQuoteAndAnchor {
  quote: string;
  anchor: LineMapAnchor;
  complete: boolean;
}

export function parsePatchLines(patch: string | null | undefined): ParsedPatchLines;

export function extractQuoteAndAnchorFromLineMap(
  lineMap: Map<number, string>,
  startLine: number,
  endLine: number,
  options?: ExtractQuoteAndAnchorOptions,
): ExtractedLineMapQuoteAndAnchor;
