export interface CodexCatalogEntry {
  name: string;
  status: string;
  description: string;
  category: string;
  verification: string;
}
export interface TranslatorResult {
  catalog?: CodexCatalogEntry;
  bytes?: Uint8Array; // canonical compiler output retained after temporary build cleanup
  sourcePath?: string; // resource copied byte-for-byte by native skill installer
  mode?: number;
  filePath: string; // relative output path
  content: string; // file content
  isNew: boolean; // true if file doesn't exist yet
}
