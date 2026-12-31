interface ReleaseItem {
  text: string;
  children: string[];
}

interface ReleaseSection {
  heading: string;
  kind: 'highlights' | 'changes' | 'fixes' | 'upgradeNotes' | 'other';
  items: ReleaseItem[];
  paragraphs: string[];
}

interface SiteRelease {
  id: string;
  pluginName: string;
  pluginDisplayName: string;
  version: string;
  date: string;
  tag: string;
  releaseUrl: string;
  summary: string;
  highlights: ReleaseItem[];
  details: ReleaseSection[];
  hasUpgradeNotes: boolean;
}

interface AgyReleases {
  releasesUrl: string;
  totalCount: number;
  includedCount: number;
  entries: SiteRelease[];
}

declare module 'virtual:agy-releases' {
  const releases: AgyReleases;
  export type { AgyReleases, ReleaseItem, ReleaseSection, SiteRelease };
  export default releases;
}
