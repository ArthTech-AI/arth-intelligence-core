/**
 * transcript-files.ts — locate a session's Claude Code transcripts on disk.
 * Read-only. Layout: <projectsDir>/<project-slug>/<sessionId>.jsonl plus
 * <projectsDir>/<project-slug>/<sessionId>/subagents/*.jsonl.
 */
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface TranscriptFile {
  path: string;
  text: string;
  mtimeMs: number;
  isSubagent: boolean;
}

/** The CLI's default: the user's own transcripts (the CLI runs on the host). */
export function defaultProjectsDir(): string {
  return path.join(os.homedir(), ".claude", "projects");
}

/** Mount point of the host's ~/.claude/projects inside the Docker image. */
export const CONTAINER_PROJECTS_DIR = "/host-claude-projects";

/**
 * The directory the engine's session-watcher reads (CLAUDE_PROJECTS_DIR, else the
 * container mount). The dashboard runs in the same process environment and must
 * read transcripts from the SAME place, or every session reports "transcript no
 * longer on disk" (os.homedir() is /root in the container, #296).
 */
export function watcherProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.CLAUDE_PROJECTS_DIR;
  return v !== undefined && v.trim() !== "" ? v : CONTAINER_PROJECTS_DIR;
}

/**
 * Where the dashboard reads transcripts for the Turns timeline: the watcher's
 * directory, except on a host run (`pnpm dev`) with CLAUDE_PROJECTS_DIR unset and
 * no container mount, where it is the user's own ~/.claude/projects. The engine's
 * watcher keeps watcherProjectsDir() unchanged, so a host dev run does not start
 * ingesting the developer's real transcripts.
 */
export function timelineProjectsDir(
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
): string {
  const explicit = env.CLAUDE_PROJECTS_DIR;
  if (explicit !== undefined && explicit.trim() !== "") return explicit;
  return exists(CONTAINER_PROJECTS_DIR) ? CONTAINER_PROJECTS_DIR : defaultProjectsDir();
}

export const SESSION_ID = /^[A-Za-z0-9_-]+$/;

/** A transcript exists but could not be read (EACCES, EISDIR, too large, ...). Never reported as "no turns". */
export class TranscriptReadError extends Error {
  readonly file: string;
  readonly code: string;
  constructor(file: string, cause: unknown) {
    const code =
      typeof cause === "object" && cause !== null && "code" in cause && typeof (cause as { code: unknown }).code === "string"
        ? (cause as { code: string }).code
        : "UNKNOWN";
    super(`cannot read transcript ${file}: ${code}${cause instanceof Error ? ` (${cause.message})` : ""}`);
    this.name = "TranscriptReadError";
    this.file = file;
    this.code = code;
  }
}

function errCode(e: unknown): string | null {
  return typeof e === "object" && e !== null && "code" in e && typeof (e as { code: unknown }).code === "string"
    ? (e as { code: string }).code
    : null;
}

/** null only when the file does not exist (ENOENT/ENOTDIR); every other failure throws TranscriptReadError. */
async function readIfExists(file: string): Promise<{ text: string; mtimeMs: number } | null> {
  try {
    const [text, st] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
    return { text, mtimeMs: st.mtimeMs };
  } catch (e) {
    const c = errCode(e);
    if (c === "ENOENT" || c === "ENOTDIR") return null;
    throw new TranscriptReadError(file, e);
  }
}

export interface TranscriptDescriptor {
  path: string;
  mtimeMs: number;
  size: number;
  isSubagent: boolean;
}

async function statIfExists(file: string): Promise<{ mtimeMs: number; size: number } | null> {
  try {
    const st = await fs.stat(file);
    // A directory (or anything else) where a transcript should be is an error, never "no transcript".
    if (!st.isFile()) throw Object.assign(new Error("not a regular file"), { code: "EISDIR" });
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch (e) {
    const c = errCode(e);
    if (c === "ENOENT" || c === "ENOTDIR") return null;
    throw new TranscriptReadError(file, e);
  }
}

/**
 * Main transcript first, then subagent transcripts sorted by name. Stats only:
 * no file content is read, so a refresh that finds nothing changed stays cheap.
 */
export async function listSessionTranscripts(
  sessionId: string,
  projectsDir: string = defaultProjectsDir(),
): Promise<TranscriptDescriptor[]> {
  if (!SESSION_ID.test(sessionId)) return [];
  let projects: string[];
  try {
    projects = (await fs.readdir(projectsDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch (e) {
    const c = errCode(e);
    if (c === "ENOENT" || c === "ENOTDIR") return [];
    throw new TranscriptReadError(projectsDir, e);
  }
  const out: TranscriptDescriptor[] = [];
  for (const p of projects) {
    const main = path.join(projectsDir, p, `${sessionId}.jsonl`);
    const m = await statIfExists(main);
    if (m) out.push({ path: main, ...m, isSubagent: false });
    const subDir = path.join(projectsDir, p, sessionId, "subagents");
    let names: string[] = [];
    try {
      names = (await fs.readdir(subDir)).filter((n) => n.endsWith(".jsonl")).sort();
    } catch (e) {
      const c = errCode(e);
      if (c !== "ENOENT" && c !== "ENOTDIR") throw new TranscriptReadError(subDir, e);
    }
    for (const n of names) {
      const f = path.join(subDir, n);
      const s = await statIfExists(f);
      if (s) out.push({ path: f, ...s, isSubagent: true });
    }
  }
  return out.sort((a, b) => Number(a.isSubagent) - Number(b.isSubagent));
}

/** Descriptors plus file text (reads every file; prefer listSessionTranscripts + the extract cache). */
export async function findSessionTranscripts(
  sessionId: string,
  projectsDir: string = defaultProjectsDir(),
): Promise<TranscriptFile[]> {
  const out: TranscriptFile[] = [];
  for (const d of await listSessionTranscripts(sessionId, projectsDir)) {
    const r = await readIfExists(d.path);
    if (r) out.push({ path: d.path, text: r.text, mtimeMs: r.mtimeMs, isSubagent: d.isSubagent });
  }
  return out;
}

/** Session id of the most recently modified top-level transcript, or null. */
export async function findLatestSessionId(
  projectsDir: string = defaultProjectsDir(),
): Promise<string | null> {
  let best: { id: string; mtimeMs: number } | null = null;
  let projects: string[];
  try {
    projects = (await fs.readdir(projectsDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return null;
  }
  for (const p of projects) {
    let names: string[];
    try {
      names = (await fs.readdir(path.join(projectsDir, p))).filter((n) => n.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const n of names) {
      try {
        const st = await fs.stat(path.join(projectsDir, p, n));
        const id = n.slice(0, -".jsonl".length);
        if (!SESSION_ID.test(id)) continue; // dotted / odd names cannot be looked up again
        if (best === null || st.mtimeMs > best.mtimeMs) best = { id, mtimeMs: st.mtimeMs };
      } catch {
        continue;
      }
    }
  }
  return best ? best.id : null;
}
