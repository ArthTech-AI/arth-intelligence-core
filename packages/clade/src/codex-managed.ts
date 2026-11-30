/** Ownership-based native skill installation. User edits are never overwritten. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { TranslatorResult, CodexCatalogEntry } from './translators/types.js';
const STATE = '.clade/codex-skills.json';
type Owned = Record<string, { sha256: string; mode: number }>;
interface State { version: 1; schema_version: 1; provider: 'clade'; files: Owned; skills: CodexCatalogEntry[]; agents: CodexCatalogEntry[]; include_preview: boolean }
export function safeProjectPath(project: string, path: string): string {
  const rel = relative(resolve(project), resolve(project, path));
  if (!rel || isAbsolute(path) || rel === '..' || rel.startsWith('../')) throw new Error(`Unsafe generated path: ${path}`);
  let cursor = resolve(project);
  for (const part of rel.split('/')) {
    cursor = join(cursor, part);
    try { if (lstatSync(cursor).isSymbolicLink()) throw new Error(`Symlink in generated path: ${path}`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return cursor;
}
function fingerprint(path: string) {
  const info = lstatSync(path);
  if (!info.isFile()) throw new Error(`Expected regular managed file: ${path}`);
  return { sha256: createHash('sha256').update(readFileSync(path)).digest('hex'), mode: info.mode & 0o777 };
}
function load(project: string): State {
  const path = safeProjectPath(project, STATE);
  if (!existsSync(path)) return { version: 1, schema_version: 1, provider: 'clade', files: {}, skills: [], agents: [], include_preview: false };
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as State;
  if (parsed.version !== 1 || !parsed.files || typeof parsed.files !== 'object') throw new Error('Invalid Codex ownership manifest');
  for (const [file, value] of Object.entries(parsed.files)) {
    if ((!file.startsWith('.agents/skills/') && !/^\.codex\/agents\/[a-z0-9-]+\.toml$/.test(file)) || !value || !/^[a-f0-9]{64}$/.test(value.sha256) || !Number.isInteger(value.mode)) throw new Error('Invalid Codex ownership entry');
    safeProjectPath(project, file);
  }
  return { version: 1, schema_version: 1, provider: 'clade', files: parsed.files, skills: parsed.skills ?? [], agents: parsed.agents ?? [], include_preview: parsed.include_preview ?? false };
}
function same(a: { sha256: string; mode: number } | undefined, b: { sha256: string; mode: number }): boolean {
  return a?.sha256 === b.sha256 && a.mode === b.mode;
}
function atomicWrite(path: string, content: Uint8Array, mode: number) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.clade-${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode });
    chmodSync(temporary, mode);
    renameSync(temporary, path);
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
}
function withInstallLock<T>(project: string, dryRun: boolean, action: () => T): T {
  if (dryRun) return action();
  const lock = safeProjectPath(project, '.clade/codex-install.lock');
  mkdirSync(dirname(lock), { recursive: true });
  try { writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Another Clade update holds the install lock; inspect its PID before recovery');
    throw error;
  }
  try { return action(); } finally { unlinkSync(lock); }
}
export function syncCodexFiles(project: string, results: TranslatorResult[], dryRun: boolean) {
  return withInstallLock(project, dryRun, () => syncCodexFilesUnlocked(project, results, dryRun));
}
function syncCodexFilesUnlocked(project: string, results: TranslatorResult[], dryRun: boolean) {
  const paths = new Set<string>();
  for (const result of results) {
    if (paths.has(result.filePath)) throw new Error(`Duplicate native output across toolkits: ${result.filePath}`);
    if (!result.filePath.startsWith('.agents/skills/') && !/^\.codex\/agents\/[a-z0-9-]+\.toml$/.test(result.filePath)) throw new Error('Expected native skill target');
    paths.add(result.filePath);
  }
  const state = load(project);
  const owned = state.files;
  const report = { created: [] as string[], updated: [] as string[], skipped: [] as string[], removed: [] as string[] };
  const desired = new Map(results.map((result) => {
    const bytes = result.bytes ? Buffer.from(result.bytes) : result.sourcePath ? readFileSync(result.sourcePath) : Buffer.from(result.content);
    return [result.filePath, { result, bytes, fingerprint: { sha256: createHash('sha256').update(bytes).digest('hex'), mode: result.mode ?? 0o644 } }];
  }));
  const before = new Map<string, { bytes: Buffer; mode: number } | null>();
  const group = (path: string) => path.startsWith('.codex/agents/') ? path : path.split('/').slice(0, 3).join('/');
  let conflict = false;
  // Validate the complete union before writing or deleting anything, including
  // old resources no longer emitted by the canonical compiler.
  for (const file of new Set([...Object.keys(owned), ...paths])) {
    const path = safeProjectPath(project, file);
    const exists = existsSync(path);
    const current = exists ? fingerprint(path) : null;
    if (current && !same(owned[file], current)) conflict = true;
    const bundle = group(file);
    if (paths.has(file) && bundle.startsWith('.agents/skills/') && existsSync(safeProjectPath(project, bundle)) && !Object.keys(owned).some((entry) => entry.startsWith(bundle + '/'))) conflict = true;
    before.set(file, current ? { bytes: readFileSync(path), mode: current.mode } : null);
  }
  if (conflict) { report.skipped.push(...paths); return report; }
  for (const [file, next] of desired) {
    const previous = before.get(file);
    if (previous && same(owned[file], next.fingerprint)) report.skipped.push(file);
    else (previous ? report.updated : report.created).push(file);
  }
  report.removed.push(...Object.keys(owned).filter((file) => !paths.has(file)));
  if (dryRun) return report;
  const touched: string[] = [];
  try {
    for (const file of [...report.created, ...report.updated]) {
      const next = desired.get(file)!;
      touched.push(file);
      atomicWrite(safeProjectPath(project, file), next.bytes, next.fingerprint.mode);
    }
    for (const file of report.removed) {
      touched.push(file);
      const path = safeProjectPath(project, file);
      if (existsSync(path)) unlinkSync(path);
    }
    state.files = Object.fromEntries([...desired].map(([file, value]) => [file, value.fingerprint]));
    state.skills = results.filter((result) => result.catalog && result.filePath.endsWith('/SKILL.md')).map((result) => result.catalog!);
    state.agents = results.filter((result) => result.catalog && result.filePath.startsWith('.codex/agents/')).map((result) => result.catalog!);
    state.include_preview = state.skills.some((entry) => ['compatibility-adapted', 'adapted-preview'].includes(entry.status));
    if (Object.keys(state.files).length) atomicWrite(safeProjectPath(project, STATE), Buffer.from(JSON.stringify(state, null, 2) + '\n'), 0o600);
    else if (existsSync(safeProjectPath(project, STATE))) unlinkSync(safeProjectPath(project, STATE));
  } catch (error) {
    // Ownership metadata is published last; restore every touched resource if
    // any content write, chmod, rename, deletion or manifest write fails.
    for (const file of touched.reverse()) {
      const path = safeProjectPath(project, file);
      const previous = before.get(file);
      if (previous) atomicWrite(path, previous.bytes, previous.mode);
      else if (existsSync(path)) unlinkSync(path);
    }
    throw error;
  }
  return report;
}
export function unsyncCodexFiles(project: string, dryRun: boolean) {
  return withInstallLock(project, dryRun, () => unsyncCodexFilesUnlocked(project, dryRun));
}
function unsyncCodexFilesUnlocked(project: string, dryRun: boolean) {
  const state = load(project);
  const owned = state.files;
  const report = { removed: [] as string[], preserved: [] as string[] };
  const group = (path: string) => path.startsWith('.codex/agents/') ? path : path.split('/').slice(0, 3).join('/');
  const blocked = new Set<string>();
  for (const [file, previous] of Object.entries(owned)) {
    const path = safeProjectPath(project, file);
    if (existsSync(path) && !same(previous, fingerprint(path))) blocked.add(group(file));
  }
  // Preserved workflows may depend on shared libraries; keep those dependencies too.
  if (blocked.size) {
    blocked.add('.agents/skills/_lib');
    for (const file of Object.keys(owned)) {
      if (file.startsWith('.codex/agents/')) blocked.add(file);
      else if (!owned[`${group(file)}/SKILL.md`]) blocked.add(group(file));
    }
  }
  for (const [file, previous] of Object.entries(owned)) {
    const path = safeProjectPath(project, file);
    if (!existsSync(path)) { delete owned[file]; continue; }
    if (blocked.has(group(file))) { report.preserved.push(file); continue; }
    report.removed.push(file);
    if (!dryRun) { unlinkSync(path); delete owned[file]; }
  }
  if (!dryRun && existsSync(safeProjectPath(project, STATE))) {
    state.skills = state.skills.filter((entry) => Boolean(owned[`.agents/skills/${entry.name}/SKILL.md`]));
    state.agents = state.agents.filter((entry) => Boolean(owned[`.codex/agents/${entry.name}.toml`]));
    state.include_preview = state.skills.some((entry) => ['compatibility-adapted', 'adapted-preview'].includes(entry.status));
    if (Object.keys(owned).length) writeFileSync(safeProjectPath(project, STATE), JSON.stringify(state, null, 2) + '\n');
    else unlinkSync(safeProjectPath(project, STATE));
  }
  return report;
}
