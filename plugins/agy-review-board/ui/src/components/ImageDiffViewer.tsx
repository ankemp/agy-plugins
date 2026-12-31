import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type {
  DiffFileSummary,
  DiffViewStyle,
  FileImageDiffState,
  ImageSideState,
} from '../api/types';
import { formatByteSize, getImageFormatLabel } from '../lib/imageFiles';
import styles from './ImageDiffViewer.module.css';

export interface ImageDiffViewerProps {
  filePath: string;
  fileStatus?: DiffFileSummary['status'];
  viewStyle: DiffViewStyle;
  imageDiff: FileImageDiffState | undefined;
  isLoading: boolean;
  onRetry: () => void;
}

interface SideMediaState {
  url: string;
  width: number;
  height: number;
  decodeError: boolean;
}

type SideKey = 'old' | 'new';

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function getActiveMedia(
  state: SideMediaState | null,
  sideState: ImageSideState,
): SideMediaState | null {
  if (sideState.status !== 'ok' || !state || state.url !== sideState.objectUrl) {
    return null;
  }
  return state;
}

function formatDimensions(media: SideMediaState | null): string | null {
  if (!media || media.decodeError || media.width <= 0 || media.height <= 0) {
    return null;
  }
  return `${media.width} × ${media.height}`;
}

function formatByteDelta(
  oldBytes: number,
  newBytes: number,
): { label: string; kind: 'increased' | 'decreased' | 'neutral' } {
  const diff = newBytes - oldBytes;
  if (diff === 0) {
    return { label: '0 B (0%)', kind: 'neutral' };
  }
  const sign = diff > 0 ? '+' : '-';
  const absFormatted = formatByteSize(Math.abs(diff));
  if (oldBytes <= 0) {
    return {
      label: `${sign}${absFormatted}`,
      kind: diff > 0 ? 'increased' : 'decreased',
    };
  }
  const pct = (diff / oldBytes) * 100;
  const pctStr = Math.abs(pct) >= 10 || Number.isInteger(pct) ? pct.toFixed(0) : pct.toFixed(1);
  return {
    label: `${sign}${absFormatted} (${diff > 0 ? '+' : ''}${pctStr}%)`,
    kind: diff > 0 ? 'increased' : 'decreased',
  };
}

function getNoticeCopy(
  side: ImageSideState,
  decodeError: boolean,
): { title: string; detail: string; showRetry: boolean } {
  if (decodeError) {
    return {
      title: 'Unable to decode image',
      detail: 'The browser could not decode this image blob for preview.',
      showRetry: true,
    };
  }
  switch (side.status) {
    case 'expired':
      return {
        title: 'Snapshot image expired',
        detail: side.message || 'This historical snapshot image is no longer available.',
        showRetry: false,
      };
    case 'too_large':
      return {
        title: 'Image too large to preview',
        detail: `${side.message} (${formatByteSize(side.byteLength)} / limit ${formatByteSize(side.maxBytes)})`,
        showRetry: false,
      };
    case 'lfs_pointer':
      return {
        title: 'Git LFS pointer',
        detail: side.message,
        showRetry: false,
      };
    case 'unsupported':
      return {
        title: 'Unsupported image format',
        detail: side.message,
        showRetry: false,
      };
    case 'error':
      return {
        title: 'Failed to load image',
        detail: side.message,
        showRetry: true,
      };
    default:
      return {
        title: 'No image available',
        detail: 'No image data is available for this revision.',
        showRetry: false,
      };
  }
}

export function ImageDiffViewer({
  filePath,
  fileStatus,
  viewStyle,
  imageDiff,
  isLoading,
  onRetry,
}: ImageDiffViewerProps) {
  const [splitPercent, setSplitPercent] = useState(50);
  const [oldMediaState, setOldMediaState] = useState<SideMediaState | null>(null);
  const [newMediaState, setNewMediaState] = useState<SideMediaState | null>(null);
  const draggingRef = useRef(false);

  if (isLoading) {
    return (
      <div className={styles.root}>
        <div className={styles.loading} data-testid="image-diff-loading">
          Loading image preview…
        </div>
      </div>
    );
  }

  if (!imageDiff) {
    return (
      <div className={styles.root}>
        <div className={styles.notice} role="status">
          <p className={styles.noticeTitle}>Image preview not loaded yet.</p>
          <button type="button" className={styles.retryBtn} onClick={onRetry}>
            Load image
          </button>
        </div>
      </div>
    );
  }

  const formatLabel = getImageFormatLabel(filePath);
  const oldSide = imageDiff.old;
  const newSide = imageDiff.new;
  const oldMedia = getActiveMedia(oldMediaState, oldSide);
  const newMedia = getActiveMedia(newMediaState, newSide);

  const oldDecodeError = Boolean(oldMedia?.decodeError);
  const newDecodeError = Boolean(newMedia?.decodeError);

  const oldDims = formatDimensions(oldMedia);
  const newDims = formatDimensions(newMedia);
  const dimsDiffer = Boolean(oldDims && newDims && oldDims !== newDims);

  const handleLoad =
    (side: SideKey, url: string) => (e: React.SyntheticEvent<HTMLImageElement>) => {
      const el = e.currentTarget;
      const next: SideMediaState = {
        url,
        width: el.naturalWidth,
        height: el.naturalHeight,
        decodeError: false,
      };
      if (side === 'old') {
        setOldMediaState(next);
      } else {
        setNewMediaState(next);
      }
    };

  const handleError = (side: SideKey, url: string) => () => {
    const next: SideMediaState = {
      url,
      width: 0,
      height: 0,
      decodeError: true,
    };
    if (side === 'old') {
      setOldMediaState(next);
    } else {
      setNewMediaState(next);
    }
  };

  const updatePercentFromClientX = (stage: HTMLDivElement, clientX: number) => {
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPercent(clampPercent(pct));
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    draggingRef.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    updatePercentFromClientX(e.currentTarget, e.clientX);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
      draggingRef.current = false;
      return;
    }
    updatePercentFromClientX(e.currentTarget, e.clientX);
  };

  const handlePointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const renderNoticeBlock = (side: ImageSideState, decodeError: boolean) => {
    const copy = getNoticeCopy(side, decodeError);
    return (
      <div className={styles.notice} role="status">
        <p className={styles.noticeTitle}>{copy.title}</p>
        <p className={styles.noticeDetail}>{copy.detail}</p>
        {copy.showRetry ? (
          <button type="button" className={styles.retryBtn} onClick={onRetry}>
            Retry
          </button>
        ) : null}
      </div>
    );
  };

  const renderSidePane = (
    sideKey: SideKey,
    sideState: ImageSideState,
    badgeLabel: string,
    badgeTone: 'added' | 'deleted',
    media: SideMediaState | null,
    decodeError: boolean,
  ) => {
    const dims = formatDimensions(media);
    const paneClass =
      badgeTone === 'deleted'
        ? `${styles.pane} ${styles.paneBefore}`
        : `${styles.pane} ${styles.paneAfter}`;
    const headerClass =
      badgeTone === 'deleted'
        ? `${styles.paneHeader} ${styles.paneHeaderBefore}`
        : `${styles.paneHeader} ${styles.paneHeaderAfter}`;
    const badgeClass =
      badgeTone === 'deleted'
        ? `${styles.badge} ${styles.badgeDeleted}`
        : `${styles.badge} ${styles.badgeAdded}`;

    return (
      <div className={paneClass} data-testid={`image-diff-pane-${sideKey}`}>
        <div className={headerClass}>
          <span className={badgeClass}>{badgeLabel}</span>
          <div className={styles.paneMeta}>
            <span>{formatLabel}</span>
            {sideState.status === 'ok' ? <span>{formatByteSize(sideState.byteLength)}</span> : null}
            {dims ? <span>{dims}</span> : null}
          </div>
        </div>
        {sideState.status === 'ok' && !decodeError ? (
          <div className={`${styles.singleFrame} ${styles.checkerboard}`}>
            <img
              src={sideState.objectUrl}
              alt={`${badgeLabel} preview of ${filePath}`}
              className={styles.previewImage}
              onLoad={handleLoad(sideKey, sideState.objectUrl)}
              onError={handleError(sideKey, sideState.objectUrl)}
            />
          </div>
        ) : (
          renderNoticeBlock(sideState, decodeError)
        )}
      </div>
    );
  };

  // Both sides missing
  if (oldSide.status === 'missing' && newSide.status === 'missing') {
    return <div className={styles.root}>{renderNoticeBlock(oldSide, false)}</div>;
  }

  // Single-side Added (old missing, new present)
  if (oldSide.status === 'missing' && fileStatus !== 'M') {
    return (
      <div className={styles.root}>
        {renderSidePane('new', newSide, 'Added', 'added', newMedia, newDecodeError)}
      </div>
    );
  }

  // Single-side Deleted (old present, new missing)
  if (newSide.status === 'missing' && fileStatus !== 'M') {
    return (
      <div className={styles.root}>
        {renderSidePane('old', oldSide, 'Deleted', 'deleted', oldMedia, oldDecodeError)}
      </div>
    );
  }

  // Dual-side: check if both sides are ok and decodable
  const bothOk = oldSide.status === 'ok' && newSide.status === 'ok';
  const bothRenderable = bothOk && !oldDecodeError && !newDecodeError;

  // Dual-side guard/fallback or mixed one-side-ok + one-side-failed
  if (!bothRenderable) {
    const identicalNonOk =
      oldSide.status !== 'ok' &&
      newSide.status !== 'ok' &&
      oldSide.status !== 'missing' &&
      newSide.status !== 'missing' &&
      oldSide.status === newSide.status &&
      oldSide.message === newSide.message &&
      oldSide.status !== 'too_large';

    if (identicalNonOk) {
      return <div className={styles.root}>{renderNoticeBlock(newSide, false)}</div>;
    }

    return (
      <div className={styles.root}>
        <div className={styles.splitGrid}>
          {renderSidePane('old', oldSide, 'Before', 'deleted', oldMedia, oldDecodeError)}
          {renderSidePane('new', newSide, 'After', 'added', newMedia, newDecodeError)}
        </div>
      </div>
    );
  }

  const delta = formatByteDelta(oldSide.byteLength, newSide.byteLength);
  const deltaClass =
    delta.kind === 'increased'
      ? styles.deltaIncreased
      : delta.kind === 'decreased'
        ? styles.deltaDecreased
        : styles.deltaNeutral;

  const summaryStrip = (
    <div className={styles.metaStrip}>
      <div className={styles.metaGroup}>
        <span className={`${styles.badge} ${styles.badgeNeutral}`}>{formatLabel}</span>
        {dimsDiffer && oldDims && newDims ? (
          <span className={`${styles.badge} ${styles.badgeChanged}`}>
            {oldDims} → {newDims}
          </span>
        ) : oldDims ? (
          <span className={styles.metaMono}>{oldDims}</span>
        ) : newDims ? (
          <span className={styles.metaMono}>{newDims}</span>
        ) : null}
      </div>
      <div className={styles.metaGroup}>
        <span className={styles.metaMono}>
          {formatByteSize(oldSide.byteLength)} → {formatByteSize(newSide.byteLength)}
        </span>
        <span className={deltaClass}>{delta.label}</span>
      </div>
    </div>
  );

  // Split View
  if (viewStyle === 'split') {
    return (
      <div className={styles.root}>
        {summaryStrip}
        <div className={styles.splitGrid} data-testid="image-diff-split">
          {renderSidePane('old', oldSide, 'Before', 'deleted', oldMedia, oldDecodeError)}
          {renderSidePane('new', newSide, 'After', 'added', newMedia, newDecodeError)}
        </div>
      </div>
    );
  }

  // Unified Reveal Slider View
  const maxWidth = Math.max(oldMedia?.width ?? 0, newMedia?.width ?? 0);
  const maxHeight = Math.max(oldMedia?.height ?? 0, newMedia?.height ?? 0);
  const aspectRatio = maxWidth > 0 && maxHeight > 0 ? `${maxWidth} / ${maxHeight}` : '16 / 9';

  return (
    <div className={styles.root}>
      {summaryStrip}
      <div className={styles.sliderWrapper}>
        <div
          className={`${styles.stage} ${styles.checkerboard}`}
          style={{ aspectRatio }}
          data-testid="image-diff-stage"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          onLostPointerCapture={() => {
            draggingRef.current = false;
          }}
        >
          <span
            className={`${styles.badge} ${styles.badgeDeleted} ${styles.floatingBadge} ${styles.floatingBadgeLeft}`}
          >
            Before
          </span>
          <span
            className={`${styles.badge} ${styles.badgeAdded} ${styles.floatingBadge} ${styles.floatingBadgeRight}`}
          >
            After
          </span>

          {/* After (new): clipped to the right of the divider */}
          <img
            src={newSide.objectUrl}
            alt={`After preview of ${filePath}`}
            className={styles.stageImage}
            style={{ clipPath: `inset(0 0 0 ${splitPercent}%)` }}
            draggable={false}
            onLoad={handleLoad('new', newSide.objectUrl)}
            onError={handleError('new', newSide.objectUrl)}
          />

          {/* Before (old): clipped to the left of the divider */}
          <img
            src={oldSide.objectUrl}
            alt={`Before preview of ${filePath}`}
            className={styles.stageImage}
            style={{ clipPath: `inset(0 ${100 - splitPercent}% 0 0)` }}
            draggable={false}
            onLoad={handleLoad('old', oldSide.objectUrl)}
            onError={handleError('old', oldSide.objectUrl)}
          />

          <div
            className={styles.handleLine}
            style={{ left: `${splitPercent}%` }}
            data-testid="image-diff-handle"
          >
            <span className={styles.handleKnob} aria-hidden="true">
              ↔
            </span>
          </div>
        </div>

        <div className={styles.sliderControls}>
          <span>Before</span>
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={splitPercent}
            aria-label="Reveal before and after image"
            data-testid="image-diff-slider"
            className={styles.sliderInput}
            onChange={(e) => setSplitPercent(clampPercent(Number(e.target.value)))}
          />
          <span>After</span>
          <span className={styles.sliderValue}>{splitPercent}%</span>
        </div>
      </div>
    </div>
  );
}
