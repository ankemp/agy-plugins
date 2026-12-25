interface CatalogPlugin {
  name: string;
  displayName: string;
  version: string;
  description: string;
  zipUrl: string;
  sha256: string;
  archiveName: string;
  installCommand: string;
  logoDataUri: string;
  author: string;
  suggestedPrompts: string[];
}

interface AgyCatalog {
  marketplaceName: string;
  owner: string;
  repositoryUrl: string;
  releasesUrl: string;
  marketplaceRawUrl: string;
  plugins: CatalogPlugin[];
}

declare module 'virtual:agy-catalog' {
  const catalog: AgyCatalog;
  export type { AgyCatalog, CatalogPlugin };
  export default catalog;
}
