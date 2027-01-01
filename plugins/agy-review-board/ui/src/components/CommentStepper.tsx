import { formatCommentJumpAnnouncement } from '../lib/commentJumpA11y';
import type { NavigableComment, NavScope } from '../lib/commentNav';
import styles from './CommentStepper.module.css';
import controls from './controls.module.css';

export interface CommentStepperProps {
  scopedCount: number;
  totalCount: number;
  attentionCount: number;
  currentIndex: number;
  activeComment?: NavigableComment | null;
  navScope: NavScope;
  onChangeNavScope: (scope: NavScope) => void;
  onPrev: () => void;
  onNext: () => void;
}

export function CommentStepper({
  scopedCount,
  totalCount,
  attentionCount,
  currentIndex,
  activeComment = null,
  navScope,
  onChangeNavScope,
  onPrev,
  onNext,
}: CommentStepperProps) {
  const disabled = scopedCount === 0;
  const counterLabel =
    scopedCount === 0
      ? '0 / 0'
      : currentIndex < 0
        ? `\u2014 / ${scopedCount}`
        : `${currentIndex + 1} / ${scopedCount}`;
  const liveAnnouncement = formatCommentJumpAnnouncement({
    item: activeComment,
    currentIndex,
    scopedCount,
  });

  return (
    // biome-ignore lint/a11y/useSemanticElements: compact horizontal navigation control group styled with flexbox
    <div className={styles.stepper} role="group" aria-label="Comment navigation">
      {/* biome-ignore lint/a11y/useSemanticElements: segmented scope toggle group */}
      <div className={controls.segmented} role="group" aria-label="Navigation scope">
        <button
          type="button"
          className={`${controls.segmentBtn} ${controls.segmentBtnSm} ${styles.scopeBtn} ${
            navScope === 'attention' ? controls.segmentBtnActive : ''
          }`}
          aria-pressed={navScope === 'attention'}
          onClick={() => onChangeNavScope('attention')}
        >
          <span>Needs attention</span>
          <span className={styles.scopeCount}>({attentionCount})</span>
        </button>
        <button
          type="button"
          className={`${controls.segmentBtn} ${controls.segmentBtnSm} ${styles.scopeBtn} ${
            navScope === 'all' ? controls.segmentBtnActive : ''
          }`}
          aria-pressed={navScope === 'all'}
          onClick={() => onChangeNavScope('all')}
        >
          <span>All</span>
          <span className={styles.scopeCount}>({totalCount})</span>
        </button>
      </div>

      <div className={styles.navControls}>
        <button
          type="button"
          className={styles.stepBtn}
          aria-label="Previous comment (N)"
          title="Previous comment (N)"
          disabled={disabled}
          onClick={onPrev}
        >
          &#x25C0;
        </button>
        <span className={styles.counter} aria-hidden={liveAnnouncement ? 'true' : undefined}>
          {counterLabel}
        </span>
        <span className={styles.srOnly} aria-live="polite" aria-atomic="true">
          {liveAnnouncement}
        </span>
        <button
          type="button"
          className={styles.stepBtn}
          aria-label="Next comment (n)"
          title="Next comment (n)"
          disabled={disabled}
          onClick={onNext}
        >
          &#x25B6;
        </button>
      </div>
    </div>
  );
}
