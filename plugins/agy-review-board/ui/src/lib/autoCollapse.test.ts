import { describe, expect, it } from 'vitest';
import type { DiffFileSummary } from '../api/types';
import {
  LARGE_FILE_LINE_THRESHOLD,
  LAZY_FILE_THRESHOLD,
  LAZY_LINE_THRESHOLD,
  MAX_EAGER_FILES,
  formatAutoCollapseLabel,
  shouldAutoCollapse,
  shouldUseLazyLoading,
} from './autoCollapse';

function makeFile(overrides: Partial<DiffFileSummary> = {}): DiffFileSummary {
  return {
    path: 'src/index.ts',
    status: 'M',
    additions: 10,
    deletions: 5,
    isBinary: false,
    contentHash: 'hash',
    hasUncommitted: false,
    ...overrides,
  };
}

describe('autoCollapse constants', () => {
  it('exports expected thresholds', () => {
    expect(LARGE_FILE_LINE_THRESHOLD).toBe(800);
    expect(LAZY_FILE_THRESHOLD).toBe(40);
    expect(LAZY_LINE_THRESHOLD).toBe(4000);
    expect(MAX_EAGER_FILES).toBe(15);
  });
});

describe('shouldAutoCollapse', () => {
  it('collapses deleted files', () => {
    expect(shouldAutoCollapse(makeFile({ path: 'src/old.ts', status: 'D' }))).toEqual({
      collapsed: true,
      reason: 'deleted',
    });
  });

  it('collapses non-image binary files', () => {
    expect(shouldAutoCollapse(makeFile({ path: 'assets/font.woff2', isBinary: true }))).toEqual({
      collapsed: true,
      reason: 'binary',
    });
  });

  it.each([
    ['assets/logo.png', 'M'],
    ['assets/banner.webp', 'A'],
    ['assets/photo.jpg', 'U'],
  ] as const)('does not auto-collapse previewable raster image %s (%s)', (path, status) => {
    expect(shouldAutoCollapse(makeFile({ path, status, isBinary: true }))).toEqual({
      collapsed: false,
    });
  });

  it('collapses deleted raster and svg images with reason deleted', () => {
    expect(
      shouldAutoCollapse(makeFile({ path: 'assets/old.png', status: 'D', isBinary: true })),
    ).toEqual({
      collapsed: true,
      reason: 'deleted',
    });
    expect(
      shouldAutoCollapse(makeFile({ path: 'assets/old.svg', status: 'D', isBinary: false })),
    ).toEqual({
      collapsed: true,
      reason: 'deleted',
    });
  });

  it('still collapses generated images under dist/', () => {
    expect(
      shouldAutoCollapse(makeFile({ path: 'dist/logo.png', status: 'M', isBinary: true })),
    ).toEqual({
      collapsed: true,
      reason: 'generated',
    });
  });

  it('exempts large non-binary raster images and SVGs from large auto-collapse', () => {
    expect(
      shouldAutoCollapse(
        makeFile({
          path: 'assets/big.png',
          status: 'M',
          isBinary: false,
          additions: 900,
          deletions: 50,
        }),
      ),
    ).toEqual({ collapsed: false });
    expect(
      shouldAutoCollapse(
        makeFile({
          path: 'assets/diagram.svg',
          status: 'M',
          isBinary: false,
          additions: 1000,
          deletions: 200,
        }),
      ),
    ).toEqual({ collapsed: false });
  });

  it.each([
    'package-lock.json',
    'ui/package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lock',
    'bun.lockb',
    'Cargo.lock',
    'poetry.lock',
    'Gemfile.lock',
    'go.sum',
    'backend/go.sum',
  ])('collapses lockfile %s', (path) => {
    expect(shouldAutoCollapse(makeFile({ path }))).toEqual({
      collapsed: true,
      reason: 'lockfile',
    });
  });

  it.each([
    'public/bundle.min.js',
    'styles/app.min.css',
    'dist/index.js',
    'ui/dist/assets/chunk.js',
    'src/app.js.map',
    'src/__snapshots__/App.test.tsx.snap',
    'src/schema.generated.ts',
    'api/service.pb.go',
    'lib/models/user.g.dart',
  ])('collapses generated file %s', (path) => {
    expect(shouldAutoCollapse(makeFile({ path }))).toEqual({
      collapsed: true,
      reason: 'generated',
    });
  });

  it('collapses large files strictly above LARGE_FILE_LINE_THRESHOLD (800 vs 801)', () => {
    expect(
      shouldAutoCollapse(makeFile({ path: 'src/medium.ts', additions: 500, deletions: 300 })),
    ).toEqual({
      collapsed: false,
    });

    expect(
      shouldAutoCollapse(makeFile({ path: 'src/large.ts', additions: 500, deletions: 301 })),
    ).toEqual({
      collapsed: true,
      reason: 'large',
    });
  });

  it('does not collapse normal source files', () => {
    expect(shouldAutoCollapse(makeFile({ path: 'src/components/App.tsx' }))).toEqual({
      collapsed: false,
    });
    expect(shouldAutoCollapse(makeFile({ path: 'src/distribute.ts' }))).toEqual({
      collapsed: false,
    });
  });
});

describe('shouldUseLazyLoading', () => {
  it('uses strict > threshold for file count (40 vs 41)', () => {
    const forty = Array.from({ length: 40 }, (_, i) =>
      makeFile({ path: `src/f${i}.ts`, additions: 1, deletions: 0 }),
    );
    const fortyOne = Array.from({ length: 41 }, (_, i) =>
      makeFile({ path: `src/f${i}.ts`, additions: 1, deletions: 0 }),
    );

    expect(shouldUseLazyLoading(forty)).toBe(false);
    expect(shouldUseLazyLoading(fortyOne)).toBe(true);
  });

  it('uses strict > threshold for total changed lines (4000 vs 4001)', () => {
    expect(
      shouldUseLazyLoading([
        makeFile({ path: 'a.ts', additions: 2500, deletions: 500 }),
        makeFile({ path: 'b.ts', additions: 600, deletions: 400 }),
      ]),
    ).toBe(false);

    expect(
      shouldUseLazyLoading([
        makeFile({ path: 'a.ts', additions: 2500, deletions: 500 }),
        makeFile({ path: 'b.ts', additions: 600, deletions: 401 }),
      ]),
    ).toBe(true);
  });
});

describe('formatAutoCollapseLabel', () => {
  it('formats all AutoCollapseReason values for display', () => {
    expect(formatAutoCollapseLabel('large')).toBe('Large diff');
    expect(formatAutoCollapseLabel('deleted')).toBe('Deleted');
    expect(formatAutoCollapseLabel('lockfile')).toBe('Lockfile');
    expect(formatAutoCollapseLabel('generated')).toBe('Generated');
    expect(formatAutoCollapseLabel('binary')).toBe('Binary');
  });
});
