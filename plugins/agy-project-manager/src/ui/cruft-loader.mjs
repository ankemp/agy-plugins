/**
 * Compute cruft category and total counts, preferring `cruft.counts` metadata
 * and falling back to array lengths for backward compatibility.
 *
 * @param {object | null | undefined} cruft
 * @returns {{ unreferencedWorktrees: number, backupFiles: number, emptyDirs: number, total: number }}
 */
export function getCruftCounts(cruft) {
  const unreferencedWorktrees =
    cruft?.counts?.unreferencedWorktrees ?? cruft?.unreferencedWorktrees?.length ?? 0;
  const backupFiles = cruft?.counts?.backupFiles ?? cruft?.backupFiles?.length ?? 0;
  const emptyDirs = cruft?.counts?.emptyDirs ?? cruft?.emptyDirs?.length ?? 0;
  const total = cruft?.counts?.total ?? unreferencedWorktrees + backupFiles + emptyDirs;
  return {
    unreferencedWorktrees,
    backupFiles,
    emptyDirs,
    total,
  };
}

/**
 * Coordinate on-demand loading of cruft details via `app_get_cruft_details`
 * with caching, stale-response protection across state refreshes, and inline error state.
 *
 * @param {{
 *   callTool: (req: { name: string, arguments: Record<string, unknown> }) => Promise<any>,
 *   getData: () => { cruft?: object, summary?: object } | null,
 *   onCruftLoaded: (cruft: object) => void,
 *   onStateChange: () => void,
 * }} options
 */
export function createCruftLoaderController({ callTool, getData, onCruftLoaded, onStateChange }) {
  let loading = false;
  let error = null;
  let generation = 0;
  let requestSeq = 0;

  return {
    isLoading() {
      return loading;
    },

    getError() {
      return error;
    },

    invalidate() {
      generation += 1;
      requestSeq += 1;
      loading = false;
      error = null;
    },

    async load({ force = false } = {}) {
      const data = getData();
      if (!data) {
        return false;
      }

      const counts = getCruftCounts(data.cruft);
      if (!force && (data.cruft?.detailsLoaded || counts.total === 0 || loading)) {
        return false;
      }

      const capturedGen = generation;
      const capturedSeq = ++requestSeq;
      loading = true;
      error = null;
      onStateChange();

      try {
        const res = await callTool({ name: 'app_get_cruft_details', arguments: {} });
        if (capturedGen !== generation || capturedSeq !== requestSeq) {
          return false;
        }
        if (res?.isError) {
          throw new Error(res?.content?.[0]?.text || 'Failed to load cruft details');
        }
        if (!res?.structuredContent || typeof res.structuredContent !== 'object') {
          throw new Error('Invalid empty cruft details response from server');
        }

        const sc = res.structuredContent;
        const nextCounts = getCruftCounts(sc);
        const nextCruft = {
          unreferencedWorktrees: Array.isArray(sc.unreferencedWorktrees)
            ? sc.unreferencedWorktrees
            : [],
          backupFiles: Array.isArray(sc.backupFiles) ? sc.backupFiles : [],
          emptyDirs: Array.isArray(sc.emptyDirs) ? sc.emptyDirs : [],
          counts: nextCounts,
          detailsLoaded: true,
        };
        onCruftLoaded(nextCruft);
        return true;
      } catch (err) {
        if (capturedGen !== generation || capturedSeq !== requestSeq) {
          return false;
        }
        error = err?.message || 'Failed to load cruft details';
        return false;
      } finally {
        if (capturedGen === generation && capturedSeq === requestSeq) {
          loading = false;
          onStateChange();
        }
      }
    },
  };
}
