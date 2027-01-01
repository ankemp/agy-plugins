import { useCallback, useId, useRef, type KeyboardEvent } from 'react';

export interface UseRovingTablistOptions<T extends string> {
  ids: readonly T[];
  activeId: T;
  onSelect: (id: T) => void;
  idPrefix?: string;
  panelId?: string;
}

export interface RovingTabProps {
  id: string;
  'aria-controls': string;
  ref: (el: HTMLButtonElement | null) => void;
  tabIndex: 0 | -1;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
}

export interface RovingTabPanelProps {
  id: string;
  role: 'tabpanel';
  'aria-labelledby'?: string;
}

export interface UseRovingTablistResult<T extends string> {
  getTabProps: (id: T) => RovingTabProps;
  getTabPanelProps: (id?: T) => RovingTabPanelProps;
}

export function getRovingTabId(prefix: string, id: string): string {
  return `${prefix}-tab-${id}`;
}

export function getRovingPanelId(prefix: string): string {
  return `${prefix}-panel`;
}

/**
 * Manages roving `tabIndex` (0 for active tab, -1 for inactive tabs),
 * horizontal keyboard navigation (`ArrowLeft`, `ArrowRight`, `Home`, `End`),
 * and tab-to-tabpanel ARIA relationships (`id`, `aria-controls`, `aria-labelledby`)
 * for WAI-ARIA `role="tablist"` widgets.
 */
export function useRovingTablist<T extends string>({
  ids,
  activeId,
  onSelect,
  idPrefix,
  panelId,
}: UseRovingTablistOptions<T>): UseRovingTablistResult<T> {
  const generatedId = useId();
  const resolvedPrefix = idPrefix ?? generatedId;
  const resolvedPanelId = panelId ?? getRovingPanelId(resolvedPrefix);
  const tabRefs = useRef<Map<T, HTMLButtonElement | null>>(new Map());
  const effectiveActiveId = ids.includes(activeId) ? activeId : ids[0];

  const handleKeyDown = useCallback(
    (id: T, e: KeyboardEvent<HTMLButtonElement>) => {
      if (ids.length === 0) return;
      const idx = ids.indexOf(id);
      if (idx === -1) return;

      let nextIdx = -1;
      if (e.key === 'ArrowRight') {
        nextIdx = (idx + 1) % ids.length;
      } else if (e.key === 'ArrowLeft') {
        nextIdx = (idx - 1 + ids.length) % ids.length;
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = ids.length - 1;
      } else {
        return;
      }

      e.preventDefault();
      const nextId = ids[nextIdx];
      tabRefs.current.get(nextId)?.focus();
      onSelect(nextId);
    },
    [ids, onSelect],
  );

  const getTabProps = useCallback(
    (id: T): RovingTabProps => ({
      id: getRovingTabId(resolvedPrefix, id),
      'aria-controls': resolvedPanelId,
      ref: (el: HTMLButtonElement | null) => {
        if (el) {
          tabRefs.current.set(id, el);
        } else {
          tabRefs.current.delete(id);
        }
      },
      tabIndex: id === effectiveActiveId ? 0 : -1,
      onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => handleKeyDown(id, e),
    }),
    [effectiveActiveId, handleKeyDown, resolvedPanelId, resolvedPrefix],
  );

  const getTabPanelProps = useCallback(
    (id?: T): RovingTabPanelProps => {
      const targetTabId = id ?? effectiveActiveId;
      return {
        id: resolvedPanelId,
        role: 'tabpanel',
        'aria-labelledby': targetTabId ? getRovingTabId(resolvedPrefix, targetTabId) : undefined,
      };
    },
    [effectiveActiveId, resolvedPanelId, resolvedPrefix],
  );

  return { getTabProps, getTabPanelProps };
}
