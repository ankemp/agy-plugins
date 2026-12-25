import { describe, expect, it } from 'vitest';
import {
  formatByteSize,
  getImageFormatLabel,
  isPreviewableImagePath,
  isPreviewableRasterFile,
  isRasterImagePath,
  isSvgPath,
  isToggleableSvgFile,
} from './imageFiles';

describe('imageFiles path helpers', () => {
  it.each([
    'assets/logo.png',
    'assets/LOGO.PNG',
    'img/photo.jpg',
    'img/photo.JPG',
    'img/photo.jpeg',
    'img/photo.JpEg',
    'img/hero.webp',
    'img/anim.gif',
    'img/next.avif',
    'img/icon.bmp',
    'public/favicon.ico',
  ])('recognizes raster image path %s', (path) => {
    expect(isRasterImagePath(path)).toBe(true);
    expect(isSvgPath(path)).toBe(false);
    expect(isPreviewableImagePath(path)).toBe(true);
  });

  it.each(['assets/icon.svg', 'assets/ICON.SVG', 'dir\\sub\\mark.Svg'])(
    'recognizes svg path %s',
    (path) => {
      expect(isSvgPath(path)).toBe(true);
      expect(isRasterImagePath(path)).toBe(false);
      expect(isPreviewableImagePath(path)).toBe(true);
    },
  );

  it.each([
    'src/app.ts',
    'assets/font.woff2',
    'assets/logo.png.bak',
    'assets/icon.svgz',
    'README.md',
    '.png',
    'dir/.png',
    '.svg',
    'dir/.svg',
  ])('rejects non-image path %s', (path) => {
    expect(isRasterImagePath(path)).toBe(false);
    expect(isSvgPath(path)).toBe(false);
    expect(isPreviewableImagePath(path)).toBe(false);
  });
});

describe('imageFiles classification rules', () => {
  it('treats all raster images as previewable raster regardless of isBinary (including LFS pointers)', () => {
    expect(isPreviewableRasterFile({ path: 'assets/logo.png', isBinary: true })).toBe(true);
    expect(isPreviewableRasterFile({ path: 'assets/lfs-photo.png', isBinary: false })).toBe(true);
    expect(isToggleableSvgFile({ path: 'assets/logo.png', isBinary: true })).toBe(false);
    expect(isToggleableSvgFile({ path: 'assets/lfs-photo.png', isBinary: false })).toBe(false);
  });

  it('treats binary-flagged SVGs as previewable raster and non-binary SVGs as toggleable', () => {
    expect(isPreviewableRasterFile({ path: 'assets/binary.svg', isBinary: true })).toBe(true);
    expect(isToggleableSvgFile({ path: 'assets/binary.svg', isBinary: true })).toBe(false);

    expect(isPreviewableRasterFile({ path: 'assets/vector.svg', isBinary: false })).toBe(false);
    expect(isToggleableSvgFile({ path: 'assets/vector.svg', isBinary: false })).toBe(true);
  });
});

describe('getImageFormatLabel', () => {
  it.each([
    ['a.png', 'PNG'],
    ['a.PNG', 'PNG'],
    ['a.jpg', 'JPEG'],
    ['a.jpeg', 'JPEG'],
    ['a.webp', 'WEBP'],
    ['a.gif', 'GIF'],
    ['a.avif', 'AVIF'],
    ['a.bmp', 'BMP'],
    ['a.ico', 'ICO'],
    ['a.svg', 'SVG'],
  ])('maps %s to %s', (path, expected) => {
    expect(getImageFormatLabel(path)).toBe(expected);
  });
});

describe('formatByteSize', () => {
  it('formats bytes, kilobytes, and megabytes', () => {
    expect(formatByteSize(0)).toBe('0 B');
    expect(formatByteSize(842)).toBe('842 B');
    expect(formatByteSize(14541)).toBe('14.2 KB');
    expect(formatByteSize(2516582)).toBe('2.4 MB');
  });
});
