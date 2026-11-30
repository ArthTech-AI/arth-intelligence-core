/**
 * Generic LiveScanner interface for the scanner registry.
 * Each tool (Claude Code, Codex, Gemini, etc.) implements this to provide
 * live session scanning for the dashboard.
 */
import type { SessionSnapshot } from "../parsers/claude-code-parser.js";

export interface ScanOptions {
  /** Only include files modified after this epoch-ms cutoff (default: 24h ago) */
  cutoffMs: number;
  /** Sessions with file mtime within this window are "active" (default: 120s) */
  activeThresholdMs: number;
  /** Max JSONL files to scan per tool (default: 30) */
  maxFiles: number;
  /** Session IDs to skip without parsing (e.g. already-ingested). Checked by filename. */
  skipSessionIds?: Set<string>;
}

export const DEFAULT_SCAN_OPTIONS: ScanOptions = {
  cutoffMs: Date.now() - 24 * 60 * 60 * 1000,
  activeThresholdMs: 60_000,
  maxFiles: 30,
};

export interface LiveScanner {
  /** Tool identifier (e.g. "claude-code", "codex-cli") */
  readonly tool: string;

  /**
   * Fast check (~<5ms) whether this tool has any data for the project.
   * Should use stat() only — no file reads.
   */
  hasData(projectPath: string): Promise<boolean>;

  /**
   * Full scan: read recent session files and return snapshots.
   * Called only if hasData() returned true.
   */
  scan(projectPath: string, options: ScanOptions): Promise<SessionSnapshot[]>;
}
