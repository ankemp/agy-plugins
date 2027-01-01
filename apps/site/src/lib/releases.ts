export const INITIAL_VISIBLE_RELEASES = 6;

const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function formatReleaseDate(isoDate: string): string {
  const match = ISO_DATE_PATTERN.exec(isoDate);
  if (!match) {
    return isoDate;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return isoDate;
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return isoDate;
  }

  return `${MONTH_NAMES[month - 1]} ${day}, ${year}`;
}

export function formatReleasesCount(visibleCount: number, matchingCount: number): string {
  if (visibleCount < matchingCount) {
    return `Showing ${visibleCount} of ${matchingCount} releases`;
  }
  if (matchingCount === 1) {
    return '1 release';
  }
  return `${matchingCount} releases`;
}

function decodeHashId(rawHash: string): string | null {
  if (!rawHash.startsWith('#')) {
    return null;
  }
  const sliced = rawHash.slice(1);
  if (!sliced) {
    return null;
  }
  try {
    return decodeURIComponent(sliced);
  } catch {
    return sliced;
  }
}

export function initReleasesController(root: ParentNode, doc: Document): () => void {
  const filterButtons = Array.from(
    root.querySelectorAll<HTMLButtonElement>('[data-release-filter]'),
  );
  const entries = Array.from(root.querySelectorAll<HTMLElement>('[data-release-entry]'));
  const countEl = root.querySelector<HTMLElement>('[data-releases-count]');
  const toggleBtn = root.querySelector<HTMLButtonElement>('[data-releases-toggle]');

  let activeFilter = 'all';
  let expanded = false;

  const entrySet = new Set(entries);

  const applyState = (): void => {
    for (const btn of filterButtons) {
      const value = btn.getAttribute('data-release-filter') ?? '';
      btn.setAttribute('aria-pressed', String(value === activeFilter));
    }

    let matchingCount = 0;
    let visibleCount = 0;

    for (const entry of entries) {
      const pluginName = entry.getAttribute('data-release-entry') ?? '';
      const matches = activeFilter === 'all' || pluginName === activeFilter;

      if (!matches) {
        entry.hidden = true;
        continue;
      }

      const show = expanded || matchingCount < INITIAL_VISIBLE_RELEASES;
      entry.hidden = !show;
      matchingCount += 1;
      if (show) {
        visibleCount += 1;
      }
    }

    if (countEl) {
      countEl.textContent = formatReleasesCount(visibleCount, matchingCount);
    }

    if (toggleBtn) {
      const hasOverflow = matchingCount > INITIAL_VISIBLE_RELEASES;
      toggleBtn.hidden = !hasOverflow;
      toggleBtn.setAttribute('aria-expanded', String(expanded));
      toggleBtn.textContent = expanded
        ? 'Show fewer releases'
        : `Show all ${matchingCount} releases`;
    }
  };

  const revealByHash = (rawHash: string): HTMLElement | null => {
    const id = decodeHashId(rawHash);
    if (!id?.startsWith('release-')) {
      return null;
    }

    const target = doc.getElementById(id);
    if (!target || !entrySet.has(target)) {
      return null;
    }

    const entryIndex = entries.indexOf(target);
    let changed = false;

    if (activeFilter !== 'all') {
      activeFilter = 'all';
      changed = true;
    }

    if (entryIndex >= INITIAL_VISIBLE_RELEASES && !expanded) {
      expanded = true;
      changed = true;
    }

    if (changed) {
      applyState();
    }

    return changed ? target : null;
  };

  const handleRootClick = (event: Event): void => {
    const rawTarget = event.target;
    if (!(rawTarget instanceof Element)) {
      return;
    }

    const filterBtn = rawTarget.closest<HTMLButtonElement>('[data-release-filter]');
    if (filterBtn && filterButtons.includes(filterBtn)) {
      const nextFilter = filterBtn.getAttribute('data-release-filter') ?? 'all';
      if (nextFilter !== activeFilter) {
        activeFilter = nextFilter;
        expanded = false;
        applyState();
      }
      return;
    }

    const clickedToggle = rawTarget.closest<HTMLButtonElement>('[data-releases-toggle]');
    if (clickedToggle && clickedToggle === toggleBtn) {
      expanded = !expanded;
      applyState();
    }
  };

  const handleDocumentClick = (event: Event): void => {
    const rawTarget = event.target;
    if (!(rawTarget instanceof Element)) {
      return;
    }

    const anchor = rawTarget.closest<HTMLAnchorElement>('a[href^="#release-"]');
    if (!anchor) {
      return;
    }

    const href = anchor.getAttribute('href');
    if (href) {
      revealByHash(href);
    }
  };

  const win = doc.defaultView;
  const handleHashChange = (): void => {
    if (!win) {
      return;
    }
    const revealed = revealByHash(win.location.hash);
    if (revealed && typeof revealed.scrollIntoView === 'function') {
      revealed.scrollIntoView({ behavior: 'auto' });
    }
  };

  const initialHash = win?.location.hash ?? '';
  if (initialHash) {
    revealByHash(initialHash);
  }
  applyState();

  const rootEventTarget = 'addEventListener' in root ? (root as EventTarget) : null;
  if (rootEventTarget) {
    rootEventTarget.addEventListener('click', handleRootClick);
  }
  doc.addEventListener('click', handleDocumentClick);
  if (win) {
    win.addEventListener('hashchange', handleHashChange);
  }

  return () => {
    if (rootEventTarget && 'removeEventListener' in root) {
      rootEventTarget.removeEventListener('click', handleRootClick);
    }
    doc.removeEventListener('click', handleDocumentClick);
    if (win) {
      win.removeEventListener('hashchange', handleHashChange);
    }
  };
}
