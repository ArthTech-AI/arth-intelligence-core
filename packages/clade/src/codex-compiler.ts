/** Delegate Arth semantics to the toolkit's canonical compiler, never reimplement them. */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import type { ParsedManifest } from './manifest.js';
import type { TranslatorResult } from './translators/types.js';
import { safeProjectPath } from './codex-managed.js';
export function hasCodexCompiler(toolkit: string): boolean {
  return existsSync(join(toolkit, 'codex-support.json')) && existsSync(join(toolkit, 'scripts/compile-harness.sh'));
}
export function compileCodexToolkit(toolkit: string, project: string, manifest: ParsedManifest, includePreview: boolean): TranslatorResult[] {
  const temp = mkdtempSync(join(tmpdir(), 'clade-codex-compile-'));
  try {
    const run = spawnSync('bash', [join(toolkit, 'scripts/compile-harness.sh'), '--harness', 'codex', '--out', temp], { encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
    if (run.error || run.status !== 0) throw new Error(`Codex compiler failed: ${run.error?.message ?? run.stderr}`);
    const build = join(temp, 'codex');
    const report = JSON.parse(readFileSync(join(build, 'codex-parity.json'), 'utf8')) as { schema_version: number; harness: string; features: Array<{ source: string; type: string; name?: string; status: string; description?: string; category?: string; verification?: string }> };
    if (report.schema_version !== 1 || report.harness !== 'codex-cli' || !Array.isArray(report.features)) throw new Error('Invalid canonical Codex compiler report');
    const selected = new Set([...manifest.skills, ...manifest.agents].map((item) => relative(toolkit, item.sourcePath)));
    const results: TranslatorResult[] = [];
    const copy = (rel: string, required = true) => {
      const path = safeProjectPath(build, rel);
      if (!existsSync(path)) { if (required) throw new Error(`Missing canonical output: ${rel}`); return; }
      const info = lstatSync(path);
      if (info.isDirectory()) { for (const child of readdirSync(path).sort()) copy(`${rel}/${child}`); return; }
      if (!info.isFile()) throw new Error(`Non-file canonical output: ${rel}`);
      safeProjectPath(project, rel);
      results.push({ filePath: rel, content: '', bytes: readFileSync(path), mode: info.mode & 0o777, isNew: !existsSync(join(project, rel)) });
    };
    for (const feature of report.features) {
      if (!selected.has(feature.source)) continue;
      if (feature.type === 'agent' && feature.status === 'native-agent') {
        if (!feature.name || !/^[a-z0-9-]+$/.test(feature.name)) throw new Error('Invalid canonical agent name');
        copy(`.codex/agents/${feature.name}.toml`);
        results[results.length - 1].catalog = { name: feature.name, status: feature.status, description: feature.description ?? '', category: feature.category ?? 'agents', verification: feature.verification ?? 'Not recorded' };
      } else if (feature.status === 'adapted' || (includePreview && ['compatibility-adapted', 'adapted-preview'].includes(feature.status))) {
        if (!feature.name || !/^[a-z0-9-]+$/.test(feature.name)) throw new Error('Invalid canonical skill name');
        copy(`.agents/skills/${feature.name}`);
        const entry = results.find((result) => result.filePath === `.agents/skills/${feature.name}/SKILL.md`);
        if (!entry) throw new Error(`Missing canonical skill entrypoint: ${feature.name}`);
        entry.catalog = { name: feature.name, status: feature.status, description: feature.description ?? '', category: feature.category ?? 'other', verification: feature.verification ?? 'Not recorded' };
      } else if (['compatibility-adapted', 'adapted-preview'].includes(feature.status)) {
        console.warn(`  ! ${feature.name} (compatibility preview omitted; use --include-preview explicitly)`);
      }
    }
    if (results.length) {
      const dependencies = new Set(['_lib']);
      for (const feature of report.features) {
        if (feature.type === 'skill-dir' && feature.status === 'support-only') {
          const name = basename(feature.source);
          if (!/^(?:[a-z0-9-]+|_lib)$/.test(name)) throw new Error('Invalid canonical support resource');
          dependencies.add(name);
        }
      }
      for (const name of dependencies) copy(`.agents/skills/${name}`, false);
    }
    return results;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
