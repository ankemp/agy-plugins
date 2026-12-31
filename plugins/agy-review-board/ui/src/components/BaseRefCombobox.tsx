import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import {
  EMPTY_TREE_SHA,
  type AutoBaseInfo,
  type BaseRefInfo,
  type BaseRefSource,
} from '../api/types';
import { getErrorMessage } from '../lib/format';
import styles from './BaseRefCombobox.module.css';

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejects ASCII control characters in git refs
const UNSAFE_REF_RE = /[\s\x00-\x1f\x7f]/;

const SOURCE_TOOLTIPS: Record<BaseRefSource, string> = {
  'fork-point': 'Auto-detected branch creation / fork-point commit',
  recorded: 'Swarm recorded baseline commit',
  'merge-base': 'Merge-base with default branch',
  override: 'Manual base ref override',
  'empty-tree': 'Comparing from empty tree (no common base)',
  round: 'Comparing against review round snapshot',
};

export interface BaseRefComboboxProps {
  baseRefInfo: BaseRefInfo;
  currentBranch?: string;
  onChangeBaseRef: (baseRef: string | null) => void | Promise<void>;
}

interface ComboboxOption {
  id: string;
  value: string | null;
  kind: 'auto' | 'local' | 'remote' | 'branch' | 'custom';
  label: string;
  sublabel?: string;
  tag?: string;
  selected: boolean;
}

function shortSha(sha: string | null | undefined): string | null {
  if (!sha) return null;
  return sha.slice(0, 7);
}

function isShaOnlyRef(baseRef: string, baseSha: string | null): boolean {
  if (!baseRef) return false;
  if (baseRef === EMPTY_TREE_SHA) return true;
  if (!HEX_SHA_RE.test(baseRef)) return false;
  if (!baseSha) return baseRef.length >= 12;
  return (
    baseRef.toLowerCase() === baseSha.toLowerCase() ||
    baseSha.toLowerCase().startsWith(baseRef.toLowerCase())
  );
}

interface FormattedTarget {
  primary: string;
  shaSuffix: string | null;
  plainText: string;
}

function formatTarget(baseRef: string, baseSha: string | null): FormattedTarget {
  if (baseRef === EMPTY_TREE_SHA || baseSha === EMPTY_TREE_SHA) {
    return { primary: 'empty tree', shaSuffix: null, plainText: 'empty tree' };
  }
  const short = shortSha(baseSha);
  if (isShaOnlyRef(baseRef, baseSha)) {
    const displaySha = short ?? baseRef.slice(0, 7);
    return { primary: displaySha, shaSuffix: null, plainText: displaySha };
  }
  if (baseRef && short) {
    return {
      primary: baseRef,
      shaSuffix: `@ ${short}`,
      plainText: `${baseRef} @ ${short}`,
    };
  }
  const fallback = baseRef || short || 'merge-base';
  return { primary: fallback, shaSuffix: null, plainText: fallback };
}

function matchesTokens(haystack: string, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const lower = haystack.toLowerCase();
  return tokens.every((token) => lower.includes(token));
}

function isValidCustomRef(raw: string): boolean {
  if (!raw) return false;
  if (raw.startsWith('-') || raw.startsWith('^')) return false;
  if (UNSAFE_REF_RE.test(raw)) return false;
  return true;
}

export function BaseRefCombobox({
  baseRefInfo,
  currentBranch,
  onChangeBaseRef,
}: BaseRefComboboxProps) {
  const [open, setOpen] = useState(false);
  const [alignEnd, setAlignEnd] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);

  const openRef = useRef(open);
  openRef.current = open;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();

  const isAutoActive = baseRefInfo.source !== 'override' && baseRefInfo.source !== 'round';

  const effectiveAutoBase: AutoBaseInfo | null = useMemo(() => {
    if (baseRefInfo.autoBase) return baseRefInfo.autoBase;
    if (isAutoActive) {
      return {
        baseRef: baseRefInfo.baseRef,
        baseSha: baseRefInfo.baseSha,
        source: baseRefInfo.source as AutoBaseInfo['source'],
      };
    }
    return null;
  }, [baseRefInfo, isAutoActive]);

  const autoTarget = useMemo(
    () =>
      effectiveAutoBase ? formatTarget(effectiveAutoBase.baseRef, effectiveAutoBase.baseSha) : null,
    [effectiveAutoBase],
  );

  const activeTarget = useMemo(
    () => formatTarget(baseRefInfo.baseRef, baseRefInfo.baseSha),
    [baseRefInfo.baseRef, baseRefInfo.baseSha],
  );

  const triggerTooltip = useMemo(() => {
    const parts: string[] = [];
    const shaOnly = isShaOnlyRef(baseRefInfo.baseRef, baseRefInfo.baseSha);
    const baseLabel = shaOnly
      ? (baseRefInfo.baseSha ?? baseRefInfo.baseRef)
      : `${baseRefInfo.baseRef || 'merge-base'}${
          baseRefInfo.baseSha && baseRefInfo.baseSha !== EMPTY_TREE_SHA
            ? ` (${baseRefInfo.baseSha})`
            : ''
        }`;
    if (isAutoActive) {
      parts.push(`Auto base: ${baseLabel}`);
    } else {
      parts.push(`Base: ${baseLabel}`);
      if (effectiveAutoBase && autoTarget) {
        parts.push(`Auto: ${autoTarget.plainText} (${effectiveAutoBase.source})`);
      }
    }
    parts.push(`Source: ${baseRefInfo.source}`);
    return parts.join(' · ');
  }, [autoTarget, baseRefInfo, effectiveAutoBase, isAutoActive]);

  const { hasGroupedRefs, localRefs, remoteRefs, flatRefs } = useMemo(() => {
    const hasGrouped =
      Array.isArray(baseRefInfo.localRefs) || Array.isArray(baseRefInfo.remoteRefs);
    if (hasGrouped) {
      const locals = baseRefInfo.localRefs ?? [];
      const remotes = baseRefInfo.remoteRefs ?? [];
      return {
        hasGroupedRefs: true,
        localRefs: locals,
        remoteRefs: remotes,
        flatRefs: [...locals, ...remotes],
      };
    }
    const available = baseRefInfo.availableRefs ?? [];
    return {
      hasGroupedRefs: false,
      localRefs: [] as string[],
      remoteRefs: [] as string[],
      flatRefs: available,
    };
  }, [baseRefInfo.availableRefs, baseRefInfo.localRefs, baseRefInfo.remoteRefs]);

  const trimmedQuery = query.trim();
  const queryTokens = useMemo(
    () => trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean),
    [trimmedQuery],
  );

  const { options, groups } = useMemo(() => {
    const all: ComboboxOption[] = [];
    const grouped: Array<{ key: string; title: string | null; items: ComboboxOption[] }> = [];

    const autoSearchText = effectiveAutoBase
      ? `auto ${effectiveAutoBase.baseRef} ${effectiveAutoBase.baseSha ?? ''} ${effectiveAutoBase.source}`
      : 'auto automatic fork-point merge-base';
    if (matchesTokens(autoSearchText, queryTokens)) {
      const autoOpt: ComboboxOption = {
        id: `${listboxId}-opt-auto`,
        value: null,
        kind: 'auto',
        label: 'Auto',
        sublabel:
          effectiveAutoBase && autoTarget
            ? autoTarget.plainText
            : 'Automatic fork-point / merge-base',
        tag: effectiveAutoBase?.source,
        selected: isAutoActive,
      };
      all.push(autoOpt);
      grouped.push({ key: 'auto', title: null, items: [autoOpt] });
    }

    const addBranchGroup = (
      key: string,
      title: string,
      refs: string[],
      kind: 'local' | 'remote' | 'branch',
    ) => {
      const matched: ComboboxOption[] = [];
      for (const ref of refs) {
        if (!matchesTokens(ref, queryTokens)) continue;
        const opt: ComboboxOption = {
          id: `${listboxId}-opt-${kind}-${ref}`,
          value: ref,
          kind,
          label: ref,
          tag: kind !== 'remote' && currentBranch && ref === currentBranch ? 'current' : undefined,
          selected: baseRefInfo.source === 'override' && baseRefInfo.baseRef === ref,
        };
        matched.push(opt);
        all.push(opt);
      }
      if (matched.length > 0) {
        grouped.push({ key, title, items: matched });
      }
    };

    if (hasGroupedRefs) {
      addBranchGroup('local', 'Local branches', localRefs, 'local');
      addBranchGroup('remote', 'Remote branches', remoteRefs, 'remote');
    } else {
      addBranchGroup('branches', 'Branches', flatRefs, 'branch');
    }

    const customItems: ComboboxOption[] = [];
    const activeCustomOverride =
      baseRefInfo.source === 'override' &&
      baseRefInfo.baseRef &&
      !flatRefs.includes(baseRefInfo.baseRef)
        ? baseRefInfo.baseRef
        : null;
    if (
      activeCustomOverride &&
      trimmedQuery !== activeCustomOverride &&
      matchesTokens(`${activeCustomOverride} ${baseRefInfo.baseSha ?? ''}`, queryTokens)
    ) {
      const overrideShort = shortSha(baseRefInfo.baseSha);
      const sub =
        overrideShort && overrideShort !== activeCustomOverride ? overrideShort : undefined;
      customItems.push({
        id: `${listboxId}-opt-active-custom`,
        value: activeCustomOverride,
        kind: 'custom',
        label: activeCustomOverride,
        sublabel: sub,
        selected: true,
      });
    }

    const exactKnown = flatRefs.includes(trimmedQuery);
    if (
      trimmedQuery.length > 0 &&
      trimmedQuery.toLowerCase() !== 'auto' &&
      !exactKnown &&
      isValidCustomRef(trimmedQuery)
    ) {
      customItems.push({
        id: `${listboxId}-opt-custom`,
        value: trimmedQuery,
        kind: 'custom',
        label: `Use ref "${trimmedQuery}"`,
        sublabel: 'Commit SHA, tag, or git rev (e.g. HEAD~1)',
        selected: baseRefInfo.source === 'override' && baseRefInfo.baseRef === trimmedQuery,
      });
    }
    if (customItems.length > 0) {
      all.push(...customItems);
      grouped.push({ key: 'custom', title: 'Custom ref / SHA', items: customItems });
    }

    return { options: all, groups: grouped };
  }, [
    autoTarget,
    baseRefInfo.baseRef,
    baseRefInfo.baseSha,
    baseRefInfo.source,
    currentBranch,
    effectiveAutoBase,
    flatRefs,
    hasGroupedRefs,
    isAutoActive,
    listboxId,
    localRefs,
    queryTokens,
    remoteRefs,
    trimmedQuery,
  ]);

  // Clamp popover horizontally inside viewport when opened
  useLayoutEffect(() => {
    if (!open || !triggerRef.current) {
      setAlignEnd(false);
      return;
    }
    const rect = triggerRef.current.getBoundingClientRect();
    setAlignEnd(rect.left + 320 > window.innerWidth - 16);
  }, [open]);

  // Keep activeIndex in bounds when filtered list changes
  useEffect(() => {
    setActiveIndex((prev) => {
      if (options.length === 0) return 0;
      if (prev >= options.length) return 0;
      return prev;
    });
  }, [options.length]);

  // Focus input on open; reset search state when closed
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset active index and focus only when dropdown opens/closes, not on every options update
  useEffect(() => {
    if (open) {
      setInlineError(null);
      const selectedIdx = options.findIndex((o) => o.selected);
      setActiveIndex(selectedIdx >= 0 ? selectedIdx : 0);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    } else {
      setQuery('');
      setInlineError(null);
    }
  }, [open]);

  // Close on click outside or Escape (capture phase handles focus lost to document.body)
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      const active = document.activeElement;
      const shouldRestoreFocus =
        active === document.body || Boolean(rootRef.current?.contains(active));
      setOpen(false);
      if (shouldRestoreFocus) {
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  // Scroll active option into view
  useEffect(() => {
    if (!open) return;
    const el = optionRefs.current[activeIndex];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, open]);

  const handleSelectOption = useCallback(
    async (opt: ComboboxOption) => {
      if (submitting) return;
      setSubmitting(true);
      setInlineError(null);
      try {
        await onChangeBaseRef(opt.value);
        if (openRef.current) {
          const hadFocus = Boolean(rootRef.current?.contains(document.activeElement));
          setOpen(false);
          if (hadFocus) triggerRef.current?.focus();
        }
      } catch (err) {
        if (openRef.current) {
          setInlineError(getErrorMessage(err, 'Failed to update base ref.'));
          inputRef.current?.focus();
        }
      } finally {
        setSubmitting(false);
      }
    },
    [onChangeBaseRef, submitting],
  );

  const handleTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setOpen(true);
    }
  };

  const handleInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (options.length > 0) {
        setActiveIndex((prev) => (prev + 1) % options.length);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (options.length > 0) {
        setActiveIndex((prev) => (prev - 1 + options.length) % options.length);
      }
      return;
    }
    if (e.key === 'Home') {
      if (options.length > 0) {
        e.preventDefault();
        setActiveIndex(0);
      }
      return;
    }
    if (e.key === 'End') {
      if (options.length > 0) {
        e.preventDefault();
        setActiveIndex(options.length - 1);
      }
      return;
    }
    if (e.key === 'Tab') {
      setOpen(false);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const target = options[activeIndex];
      if (target) {
        void handleSelectOption(target);
      }
    }
  };

  const activeOption = options[activeIndex] ?? null;
  let runningOptionIndex = 0;

  return (
    <div ref={rootRef} className={styles.root} data-combobox-open={open ? 'true' : undefined}>
      <span className={styles.vsLabel}>vs</span>
      <button
        ref={triggerRef}
        type="button"
        className={`${styles.trigger} ${open ? styles.triggerOpen : ''}`}
        aria-label="Base ref"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        title={triggerTooltip}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className={styles.triggerText}>
          <span className={styles.triggerPrimary}>
            {isAutoActive ? `Auto · ${activeTarget.primary}` : activeTarget.primary}
          </span>
          {activeTarget.shaSuffix ? (
            <span className={styles.triggerSha}>{activeTarget.shaSuffix}</span>
          ) : null}
        </span>
        <svg
          className={`${styles.chevron} ${open ? styles.chevronOpen : ''}`}
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M3 4.5L6 7.5L9 4.5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      <span
        className={styles.sourceTag}
        title={SOURCE_TOOLTIPS[baseRefInfo.source] ?? `Base ref source: ${baseRefInfo.source}`}
      >
        {baseRefInfo.source}
      </span>

      {open ? (
        <div className={`${styles.popover} ${alignEnd ? styles.popoverAlignEnd : ''}`}>
          <div className={styles.searchWrap}>
            <svg className={styles.searchIcon} viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.5" />
              <path
                d="M10.7 10.7L14 14"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-label="Search base ref or enter commit SHA"
              aria-autocomplete="list"
              aria-expanded={open}
              aria-controls={listboxId}
              aria-activedescendant={activeOption?.id}
              className={styles.searchInput}
              placeholder="Filter branches or enter SHA / rev…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIndex(0);
                setInlineError(null);
              }}
              onKeyDown={handleInputKeyDown}
            />
            {query ? (
              <button
                type="button"
                tabIndex={-1}
                className={styles.clearBtn}
                aria-label="Clear search"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setQuery('');
                  setActiveIndex(0);
                  setInlineError(null);
                  inputRef.current?.focus();
                }}
              >
                ×
              </button>
            ) : null}
          </div>

          {inlineError ? (
            <div className={styles.errorBanner} role="alert">
              {inlineError}
            </div>
          ) : null}

          <div
            id={listboxId}
            role="listbox"
            aria-label="Base ref options"
            className={styles.listbox}
          >
            {groups.length === 0 ? (
              <div className={styles.emptyState}>
                {trimmedQuery && !isValidCustomRef(trimmedQuery)
                  ? 'Invalid ref format (no spaces, leading -, or leading ^)'
                  : 'No matching refs'}
              </div>
            ) : (
              groups.map((group) => (
                <div key={group.key} className={styles.group}>
                  {group.title ? <div className={styles.groupHeader}>{group.title}</div> : null}
                  {group.items.map((opt) => {
                    const idx = runningOptionIndex++;
                    const isActive = idx === activeIndex;
                    return (
                      <button
                        key={opt.id}
                        id={opt.id}
                        ref={(el) => {
                          optionRefs.current[idx] = el;
                        }}
                        type="button"
                        tabIndex={-1}
                        role="option"
                        aria-selected={opt.selected}
                        disabled={submitting}
                        className={[
                          styles.option,
                          isActive ? styles.optionActive : '',
                          opt.selected ? styles.optionSelected : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => void handleSelectOption(opt)}
                      >
                        <span className={styles.optionMain}>
                          <span className={styles.optionLabelRow}>
                            <span
                              className={`${styles.optionLabel} ${
                                opt.kind === 'local' ||
                                opt.kind === 'remote' ||
                                opt.kind === 'branch'
                                  ? styles.optionLabelMono
                                  : ''
                              }`}
                            >
                              {opt.label}
                            </span>
                          </span>
                          {opt.sublabel ? (
                            <span
                              className={`${styles.optionSub} ${
                                opt.kind === 'auto' ? styles.optionSubMono : ''
                              }`}
                            >
                              {opt.sublabel}
                            </span>
                          ) : null}
                        </span>
                        <span className={styles.optionMeta}>
                          {opt.tag ? <span className={styles.miniTag}>{opt.tag}</span> : null}
                          {opt.selected ? (
                            <svg
                              className={styles.check}
                              viewBox="0 0 12 12"
                              fill="none"
                              aria-hidden="true"
                            >
                              <path
                                d="M2.5 6.3L4.9 8.7L9.5 3.5"
                                stroke="currentColor"
                                strokeWidth="1.6"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            </svg>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>

          <div className={styles.footerHint}>
            <span>Type any branch, commit SHA, or rev</span>
            <span>
              <kbd className={styles.kbd}>↑</kbd> <kbd className={styles.kbd}>↓</kbd>{' '}
              <kbd className={styles.kbd}>↵</kbd>
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
