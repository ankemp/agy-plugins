import type { DiffFileSummary } from '../api/types';

const RASTER_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.bmp',
  '.ico',
]);

const FORMAT_LABELS: Record<string, string> = {
  '.png': 'PNG',
  '.jpg': 'JPEG',
  '.jpeg': 'JPEG',
  '.webp': 'WEBP',
  '.gif': 'GIF',
  '.avif': 'AVIF',
  '.bmp': 'BMP',
  '.ico': 'ICO',
  '.svg': 'SVG',
};

function getLowercaseExtension(filePath: string): string {
  const normalized = filePath.replaceAll('\\', '/');
  const lastSlash = normalized.lastIndexOf('/');
  const basename = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const lastDot = basename.lastIndexOf('.');
  if (lastDot <= 0) return '';
  return basename.slice(lastDot).toLowerCase();
}

export function isRasterImagePath(filePath: string): boolean {
  return RASTER_EXTENSIONS.has(getLowercaseExtension(filePath));
}

export function isSvgPath(filePath: string): boolean {
  return getLowercaseExtension(filePath) === '.svg';
}

export function isPreviewableImagePath(filePath: string): boolean {
  return isRasterImagePath(filePath) || isSvgPath(filePath);
}

export function isPreviewableRasterFile(
  file: Pick<DiffFileSummary, 'path' | 'isBinary'>,
): boolean {
  return isRasterImagePath(file.path) || (isSvgPath(file.path) && file.isBinary);
}

export function isToggleableSvgFile(
  file: Pick<DiffFileSummary, 'path' | 'isBinary'>,
): boolean {
  return isSvgPath(file.path) && !file.isBinary;
}

export function getImageFormatLabel(filePath: string): string {
  const ext = getLowercaseExtension(filePath);
  if (ext in FORMAT_LABELS) {
    return FORMAT_LABELS[ext];
  }
  return ext.length > 1 ? ext.slice(1).toUpperCase() : 'IMAGE';
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    const safe = Number.isFinite(bytes) ? Math.max(0, Math.round(bytes)) : 0;
    return `${safe} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
