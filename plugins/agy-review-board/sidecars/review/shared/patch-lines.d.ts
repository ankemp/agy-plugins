export interface ParsedPatchLines {
  additions: Map<number, string>;
  deletions: Map<number, string>;
}

export function parsePatchLines(patch: string | null | undefined): ParsedPatchLines;
