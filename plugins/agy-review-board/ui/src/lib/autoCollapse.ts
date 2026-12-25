import type { DiffFileSummary } from '../api/types';
import { isPreviewableImagePath } from './imageFiles';

export const LAZY_FILE_THRESHOLD = 40;
export const LAZY_LINE_THRESHOLD = 4000;
export const MAX_EAGER_FILES = 15;
export const LARGE_FILE_LINE_THRESHOLD = 800;

export type AutoCollapseReason =
  | 'deleted'
  | 'lockfile'
  | 'generated'
  | 'binary'
  | 'large';

export interface AutoCollapseResult {
  collapsed: boolean;
  reason?: AutoCollapseReason;
}

const LOCKFILE_EXACT = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'Cargo.lock',
  'poetry.lock',
  'Gemfile.lock',
  'go.sum',
]);

const GENERATED_PATTERNS: RegExp[] = [
  /\.min\.js$/,
  /\.min\.css$/,
  /\.map$/,
  /\.snap$/,
  /(^|\/)dist\//,
  /\.generated\.[^/]+$/,
  /\.pb\.go$/,
  /\.g\.dart$/,
];

export function shouldAutoCollapse(file: DiffFileSummary): AutoCollapseResult {
  if (file.status === 'D') {
    return { collapsed: true, reason: 'deleted' };
  }

  const isPreviewableImage = isPreviewableImagePath(file.path);

  if (file.isBinary && !isPreviewableImage) {
    return { collapsed: true, reason: 'binary' };
  }

  const normalizedPath = file.path.replaceAll('\\', '/');
  const lastSlash = normalizedPath.lastIndexOf('/');
  const basename = lastSlash >= 0 ? normalizedPath.slice(lastSlash + 1) : normalizedPath;

  if (LOCKFILE_EXACT.has(basename) || basename.startsWith('bun.lock')) {
    return { collapsed: true, reason: 'lockfile' };
  }

  for (const pattern of GENERATED_PATTERNS) {
    if (pattern.test(normalizedPath)) {
      return { collapsed: true, reason: 'generated' };
    }
  }

  if (!isPreviewableImage && file.additions + file.deletions > LARGE_FILE_LINE_THRESHOLD) {
    return { collapsed: true, reason: 'large' };
  }

  return { collapsed: false };
}

export function formatAutoCollapseLabel(reason: AutoCollapseReason): string {
  switch (reason) {
    case 'large':
      return 'Large diff';
    case 'deleted':
      return 'Deleted';
    case 'lockfile':
      return 'Lockfile';
    case 'generated':
      return 'Generated';
    case 'binary':
      return 'Binary';
  }
}

export function shouldUseLazyLoading(files: DiffFileSummary[]): boolean {
  if (files.length > LAZY_FILE_THRESHOLD) {
    return true;
  }

  let totalChangedLines = 0;
  for (const file of files) {
    totalChangedLines += file.additions + file.deletions;
    if (totalChangedLines > LAZY_LINE_THRESHOLD) {
      return true;
    }
  }

  return false;
}
