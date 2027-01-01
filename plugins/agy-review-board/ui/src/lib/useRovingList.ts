import { useCallback, useRef, type KeyboardEvent } from 'react';

export interface UseRovingListOptions<T extends string> {
  keys: readonly T[];
  wrap?: boolean;
}

export interface RovingListItemProps<E extends HTMLElement = HTMLButtonElement> {
  ref: (el: E | null) => void;
  onKeyDown: (e: KeyboardEvent<E>) => void;
}

export interface UseRovingListResult<T extends string, E extends HTMLElement = HTMLButtonElement> {
  getItemProps: (key: T) => RovingListItemProps<E>;
  focusItem: (key: T) => void;
}

/**
 * Manages element ref maps and vertical keyboard navigation
 * (`ArrowDown`, `ArrowUp`, `Home`, `End`) for button lists.
 */
export function useRovingList<T extends string, E extends HTMLElement = HTMLButtonElement>({
  keys,
  wrap = false,
}: UseRovingListOptions<T>): UseRovingListResult<T, E> {
  const itemRefs = useRef<Map<T, E | null>>(new Map());

  const focusItem = useCallback((key: T) => {
    itemRefs.current.get(key)?.focus();
  }, []);

  const handleKeyDown = useCallback(
    (key: T, e: KeyboardEvent<E>) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (keys.length === 0) return;
      const idx = keys.indexOf(key);
      if (idx === -1) return;

      let nextIdx = -1;
      if (e.key === 'ArrowDown') {
        nextIdx = wrap ? (idx + 1) % keys.length : Math.min(idx + 1, keys.length - 1);
      } else if (e.key === 'ArrowUp') {
        nextIdx = wrap ? (idx - 1 + keys.length) % keys.length : Math.max(idx - 1, 0);
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = keys.length - 1;
      } else {
        return;
      }

      e.preventDefault();
      const nextKey = keys[nextIdx];
      itemRefs.current.get(nextKey)?.focus();
    },
    [keys, wrap],
  );

  const getItemProps = useCallback(
    (key: T): RovingListItemProps<E> => ({
      ref: (el: E | null) => {
        if (el) {
          itemRefs.current.set(key, el);
        } else {
          itemRefs.current.delete(key);
        }
      },
      onKeyDown: (e: KeyboardEvent<E>) => handleKeyDown(key, e),
    }),
    [handleKeyDown],
  );

  return { getItemProps, focusItem };
}
