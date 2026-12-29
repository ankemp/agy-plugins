import { useCallback, useRef, type KeyboardEvent } from 'react';

export interface UseRovingTablistOptions<T extends string> {
  ids: readonly T[];
  activeId: T;
  onSelect: (id: T) => void;
}

export interface RovingTabProps {
  ref: (el: HTMLButtonElement | null) => void;
  tabIndex: 0 | -1;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
}

export interface UseRovingTablistResult<T extends string> {
  getTabProps: (id: T) => RovingTabProps;
}

/**
 * Manages roving `tabIndex` (0 for active tab, -1 for inactive tabs) and
 * horizontal keyboard navigation (`ArrowLeft`, `ArrowRight`, `Home`, `End`)
 * for WAI-ARIA `role="tablist"` widgets.
 */
export function useRovingTablist<T extends string>({
  ids,
  activeId,
  onSelect,
}: UseRovingTablistOptions<T>): UseRovingTablistResult<T> {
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
    [effectiveActiveId, handleKeyDown],
  );

  return { getTabProps };
}
