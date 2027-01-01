import { useCallback, useEffect, useMemo, useRef, type MouseEvent } from 'react';
import DOMPurify from 'dompurify';
import { Marked, type Token } from 'marked';
import type { PlanArtifactFlags, PlanArtifactName, SwarmSnapshot } from '../api/types';
import { useDialogFocusTrap } from '../lib/useDialogFocusTrap';
import { useRovingTablist } from '../lib/useRovingTablist';
import controls from './controls.module.css';
import styles from './PlanDrawer.module.css';

export interface PlanDrawerProps {
  open: boolean;
  onClose: () => void;
  artifacts: PlanArtifactFlags;
  activeArtifact: PlanArtifactName;
  content: string;
  loading: boolean;
  error?: string | null;
  onRetry?: () => void;
  targetAnchor: string | null;
  swarm: SwarmSnapshot | null;
  onSelectArtifact: (name: PlanArtifactName) => void;
}

const ARTIFACT_LIST: Array<{ name: PlanArtifactName; flag: keyof PlanArtifactFlags }> = [
  { name: 'implementation_plan.md', flag: 'implementationPlan' },
  { name: 'design_spec.md', flag: 'designSpec' },
  { name: 'walkthrough.md', flag: 'walkthrough' },
];

const TASK_NUMBER_RE = /\bTask\s+(\d+)\b/i;

function slugifyHeading(text: string): string {
  const normalized = text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return normalized || 'section';
}

function extractPlainText(tokens: Token[]): string {
  let out = '';
  for (const token of tokens) {
    if ('tokens' in token && Array.isArray(token.tokens)) {
      out += extractPlainText(token.tokens);
    } else if ('text' in token && typeof token.text === 'string') {
      out += token.text;
    } else if ('raw' in token && typeof token.raw === 'string') {
      out += token.raw;
    }
  }
  return out;
}

function renderSanitizedMarkdown(markdown: string): string {
  if (!markdown) return '';

  const slugCounts = new Map<string, number>();
  const makeUniqueSlug = (plain: string): string => {
    const base = slugifyHeading(plain);
    const seen = slugCounts.get(base) ?? 0;
    slugCounts.set(base, seen + 1);
    return seen === 0 ? base : `${base}-${seen}`;
  };

  const instance = new Marked({
    gfm: true,
    breaks: false,
    renderer: {
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        const plain = extractPlainText(tokens);
        const id = makeUniqueSlug(plain);
        return `<h${depth} id="${id}">${inner}</h${depth}>\n`;
      },
    },
  });

  const rawHtml = instance.parse(markdown, { async: false });
  const hook = (node: Element) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? '';
      if (/^https?:\/\//i.test(href)) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      } else {
        node.removeAttribute('target');
        node.removeAttribute('rel');
      }
    }
  };
  DOMPurify.addHook('afterSanitizeAttributes', hook);
  try {
    return DOMPurify.sanitize(rawHtml, { ADD_ATTR: ['target', 'rel'] });
  } finally {
    DOMPurify.removeHook('afterSanitizeAttributes', hook);
  }
}

function resolvePlanAnchorHeading(
  container: HTMLElement,
  targetAnchor: string,
  swarm: SwarmSnapshot | null,
): HTMLElement | null {
  const headings = Array.from(container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'));
  if (headings.length === 0) return null;

  // 1. Exact slug match on targetAnchor
  const anchorSlug = slugifyHeading(targetAnchor);
  const exactMatch = headings.find((el) => el.id === anchorSlug);
  if (exactMatch) return exactMatch;

  // 2. Task <N> match extracted from swarm.tasks or swarm.briefs
  const taskMatch =
    TASK_NUMBER_RE.exec(swarm?.tasks?.[targetAnchor] ?? '') ??
    TASK_NUMBER_RE.exec(swarm?.briefs?.[targetAnchor]?.text ?? '');
  if (taskMatch) {
    const taskNum = taskMatch[1];
    const headingTaskRe = new RegExp(`\\bTask\\s+${taskNum}\\b`, 'i');
    const byTaskNum = headings.find(
      (el) =>
        headingTaskRe.test(el.textContent ?? '') ||
        new RegExp(`(?:^|-)task-${taskNum}(?:-|$)`).test(el.id),
    );
    if (byTaskNum) return byTaskNum;
  }

  // 3. Case-insensitive substring match against heading text
  const taskSummary = swarm?.tasks?.[targetAnchor]?.trim();
  const candidates = [taskSummary, targetAnchor]
    .filter((s): s is string => Boolean(s && s.trim()))
    .map((s) => s.toLowerCase());

  for (const needle of candidates) {
    const bySub = headings.find((el) => (el.textContent ?? '').toLowerCase().includes(needle));
    if (bySub) return bySub;
  }

  return null;
}

export function PlanDrawer({
  open,
  onClose,
  artifacts,
  activeArtifact,
  content,
  loading,
  error = null,
  onRetry,
  targetAnchor,
  swarm,
  onSelectArtifact,
}: PlanDrawerProps) {
  const drawerRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  const availableArtifacts = useMemo(
    () => ARTIFACT_LIST.filter((item) => artifacts[item.flag]),
    [artifacts],
  );
  const availableArtifactIds = useMemo(
    () => availableArtifacts.map((item) => item.name),
    [availableArtifacts],
  );

  const { getTabProps, getTabPanelProps } = useRovingTablist({
    ids: availableArtifactIds,
    activeId: activeArtifact,
    onSelect: onSelectArtifact,
  });

  const sanitizedHtml = useMemo(
    () => (open && content ? renderSanitizedMarkdown(content) : ''),
    [content, open],
  );

  useDialogFocusTrap({
    open,
    containerRef: drawerRef,
    onClose,
  });

  const handleBackdropClick = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      if (e.target === e.currentTarget) {
        onClose();
      }
    },
    [onClose],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-resolve plan anchor heading after sanitizedHtml updates the DOM
  useEffect(() => {
    if (!open || loading || !contentRef.current) return;

    const rootEl = contentRef.current;
    for (const prev of rootEl.querySelectorAll('[data-anchor-match="true"]')) {
      prev.removeAttribute('data-anchor-match');
    }

    if (!targetAnchor) return;
    const matched = resolvePlanAnchorHeading(rootEl, targetAnchor, swarm);
    if (!matched) return;

    matched.setAttribute('data-anchor-match', 'true');
    if (typeof matched.scrollIntoView === 'function') {
      const prefersReducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      matched.scrollIntoView({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'start',
      });
    }
  }, [loading, open, sanitizedHtml, swarm, targetAnchor]);

  if (!open) return null;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: backdrop click dismisses drawer; Escape key handled at window level
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape key dismisses drawer at window level
    <div className={styles.backdrop} onClick={handleBackdropClick}>
      <aside
        ref={drawerRef}
        tabIndex={-1}
        className={styles.drawer}
        role="dialog"
        aria-modal="true"
        aria-label="Plan artifacts"
      >
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <h2 className={styles.title}>Plan &amp; Spec</h2>
          </div>
          <button
            type="button"
            className={controls.closeBtn}
            onClick={onClose}
            aria-label="Close plan drawer"
          >
            ×
          </button>
        </div>

        {availableArtifacts.length > 0 ? (
          <div className={styles.tabs} role="tablist" aria-label="Plan artifacts">
            {availableArtifacts.map((item) => {
              const active = activeArtifact === item.name;
              return (
                <button
                  key={item.name}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`${styles.tab} ${active ? styles.tabActive : ''}`}
                  onClick={() => onSelectArtifact(item.name)}
                  {...getTabProps(item.name)}
                >
                  {item.name}
                </button>
              );
            })}
          </div>
        ) : null}

        <div className={styles.body} {...(availableArtifacts.length > 0 ? getTabPanelProps() : {})}>
          {loading ? (
            <div className={styles.statusMessage} role="status">
              Loading {activeArtifact}…
            </div>
          ) : error ? (
            <div className={styles.errorBox} role="alert">
              <div className={styles.errorText}>{error}</div>
              {onRetry ? (
                <button type="button" className={controls.btn} onClick={onRetry}>
                  Retry
                </button>
              ) : null}
            </div>
          ) : availableArtifacts.length === 0 ? (
            <div className={styles.statusMessage}>
              No plan artifacts found for this conversation.
            </div>
          ) : !content ? (
            <div className={styles.statusMessage}>{activeArtifact} is empty.</div>
          ) : (
            <div
              ref={contentRef}
              className={styles.markdown}
              // biome-ignore lint/security/noDangerouslySetInnerHtml: HTML is sanitized via DOMPurify
              dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
            />
          )}
        </div>
      </aside>
    </div>
  );
}
