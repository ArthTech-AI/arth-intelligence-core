import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, symlinkSync, chmodSync, statSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { translateSkillsToCodex } from '../translators/skills/codex.js';
import { syncCodexFiles, unsyncCodexFiles } from '../codex-managed.js';
import { compileCodexToolkit } from '../codex-compiler.js';
import { parseSkillFile } from '../manifest.js';
import { runSync } from '../commands/sync.js';
import { registerUnsyncCommand } from '../commands/unsync.js';
import { Command } from 'commander';
const fixtureHome = vi.hoisted(() => ({ path: '' }));
vi.mock('node:fs', async (original) => { const actual = await original<typeof import('node:fs')>(); return { ...actual, renameSync: vi.fn(actual.renameSync) }; });
vi.mock('os', async (original) => ({ ...await original<typeof import('os')>(), homedir: () => fixtureHome.path }));
let root: string, project: string, source: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'clade-codex-'));
  fixtureHome.path = join(root, 'isolated-home');
  project = join(root, 'project'); source = join(root, 'toolkit', 'skills', 'review');
  mkdirSync(project); mkdirSync(join(source, 'scripts'), { recursive: true });
  writeFileSync(join(source, 'SKILL.md'), '---\nname: review\ndescription: "Review: changes"\n---\nReview the source.\n');
  writeFileSync(join(source, 'scripts', 'check.sh'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(source, 'scripts', 'check.sh'), 0o755);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const outputs = () => translateSkillsToCodex([parseSkillFile(source)], project, "AGENTS.md", true);
const installed = () => join(project, '.agents/skills/review/SKILL.md');
describe('native Codex skills', () => {
  it('emits native metadata, explicit invocation policy and executable resources', () => {
    const result = outputs();
    expect(result.map((r) => r.filePath)).toEqual(['.agents/skills/review/SKILL.md', '.agents/skills/review/references/claude-source.md', '.agents/skills/review/agents/openai.yaml', '.agents/skills/review/scripts/check.sh']);
    expect(result[0].content).toContain('name: "review"');
    expect(result[2].content).toContain('allow_implicit_invocation: false');
    expect(syncCodexFiles(project, result, false).created).toHaveLength(4);
    expect(statSync(join(project, result[3].filePath)).mode & 0o777).toBe(0o755);
    expect(readFileSync(installed(), 'utf8')).toContain('Compatibility preview');
    expect(readFileSync(join(project, '.agents/skills/review/references/claude-source.md'), 'utf8')).toContain('Review the source.');
    expect(existsSync(join(project, 'AGENTS.md'))).toBe(false);
    const state = JSON.parse(readFileSync(join(project, '.clade/codex-skills.json'), 'utf8'));
    expect(state).toMatchObject({ schema_version: 1, provider: 'clade', include_preview: true, skills: [{ name: 'review', status: 'compatibility-adapted' }] });
    expect(existsSync(join(project, '.agents/arth-codex-install.json'))).toBe(false);
  });
  it('requires explicit preview for a generic toolkit and preserves all local resources', () => {
    expect(translateSkillsToCodex([parseSkillFile(source)], project)).toEqual([]);
    writeFileSync(join(source, 'custom-guide.md'), 'Full procedural resource');
    syncCodexFiles(project, outputs(), false);
    expect(readFileSync(join(project, '.agents/skills/review/custom-guide.md'), 'utf8')).toBe('Full procedural resource');
  });
  it('consumes canonical status, roles and complete compiler output without translating bodies', () => {
    const toolkit = join(root, 'toolkit');
    const fixture = join(toolkit, 'fixture');
    const put = (path: string, body: string | Buffer) => { mkdirSync(join(fixture, path, '..'), { recursive: true }); writeFileSync(join(fixture, path), body); };
    put('.agents/skills/review/SKILL.md', 'Canonical native body');
    put('.agents/skills/review/other/asset.bin', Buffer.from([0, 255, 2]));
    put('.agents/skills/preview/SKILL.md', 'Canonical preview bridge');
    put('.agents/skills/adapted-preview/SKILL.md', 'Adapted but preview-only procedure');
    put('.agents/skills/_lib/extensions/foo.md', 'Extension resource');
    put('.agents/skills/knowledge-graph/kg-ingest.sh', 'Graph support resource');
    put('.codex/agents/arth-reviewer.toml', 'developer_instructions = "review"');
    put('codex-parity.json', JSON.stringify({ schema_version: 1, harness: 'codex-cli', features: [
      { type: 'skill-dir', source: 'skills/review', name: 'review', status: 'adapted' },
      { type: 'skill-dir', source: 'skills/preview', name: 'preview', status: 'compatibility-adapted' },
      { type: 'skill-dir', source: 'skills/adapted-preview', name: 'adapted-preview', status: 'adapted-preview' },
      { type: 'agent', source: 'agents/reviewer.md', name: 'arth-reviewer', status: 'native-agent' },
      { type: 'skill-dir', source: 'skills/knowledge-graph', status: 'support-only' }
    ] }));
    mkdirSync(join(toolkit, 'scripts'));
    writeFileSync(join(toolkit, 'scripts/compile-harness.sh'), '#!/bin/sh\ncp -R "$(dirname "$0")/../fixture" "$4/codex"\n');
    const manifest = { skills: [parseSkillFile(source), { ...parseSkillFile(source), name: 'preview', sourcePath: join(toolkit, 'skills/preview') }, { ...parseSkillFile(source), name: 'adapted-preview', sourcePath: join(toolkit, 'skills/adapted-preview') }], agents: [{ name: 'reviewer', sourcePath: join(toolkit, 'agents/reviewer.md'), description: '', tools: [], model: '', body: '' }], hooks: [] };
    const compiled = compileCodexToolkit(toolkit, project, manifest, false);
    expect(compiled.map((result) => result.filePath)).not.toContain('.agents/skills/preview/SKILL.md');
    expect(compiled.map((result) => result.filePath)).not.toContain('.agents/skills/adapted-preview/SKILL.md');
    syncCodexFiles(project, compiled, false);
    expect(readFileSync(installed(), 'utf8')).toBe('Canonical native body');
    const state = JSON.parse(readFileSync(join(project, '.clade/codex-skills.json'), 'utf8'));
    expect(state.skills).toMatchObject([{ name: 'review', status: 'adapted' }]);
    expect(state.agents).toMatchObject([{ name: 'arth-reviewer', status: 'native-agent' }]);
    expect(readFileSync(join(project, '.agents/skills/review/other/asset.bin'))).toEqual(Buffer.from([0, 255, 2]));
    expect(readFileSync(join(project, '.agents/skills/_lib/extensions/foo.md'), 'utf8')).toBe('Extension resource');
    expect(existsSync(join(project, '.codex/agents/arth-reviewer.toml'))).toBe(true);
    expect(compileCodexToolkit(toolkit, project, manifest, true).map((result) => result.filePath)).toEqual(expect.arrayContaining(['.agents/skills/preview/SKILL.md', '.agents/skills/adapted-preview/SKILL.md']));
    writeFileSync(installed(), 'Local skill edits');
    const removed = unsyncCodexFiles(project, false);
    expect(removed.preserved).toContain('.agents/skills/review/other/asset.bin');
    expect(removed.preserved).toContain('.agents/skills/_lib/extensions/foo.md');
    expect(removed.preserved).toContain('.codex/agents/arth-reviewer.toml');
    expect(removed.preserved).toContain('.agents/skills/knowledge-graph/kg-ingest.sh');
  });
  it('preserves an authored skill and avoids installing conflicting resource files', () => {
    mkdirSync(join(project, '.agents/skills/review'), { recursive: true });
    writeFileSync(installed(), 'My own workflow');
    expect(syncCodexFiles(project, outputs(), false).created).toEqual([]);
    expect(readFileSync(installed(), 'utf8')).toBe('My own workflow');
    expect(existsSync(join(project, '.clade/codex-skills.json'))).toBe(false);
    expect(existsSync(join(project, '.agents/skills/review/scripts/check.sh'))).toBe(false);
  });
  it('preserves a toolkit-owned role and the complete conflicting install bundle', () => {
    const role = '.codex/agents/arth-reviewer.toml';
    mkdirSync(join(project, '.codex/agents'), { recursive: true });
    writeFileSync(join(project, role), 'Existing toolkit role');
    const results = [...outputs(), { filePath: role, content: 'New role', isNew: false }];
    expect(syncCodexFiles(project, results, false).created).toHaveLength(0);
    expect(existsSync(installed())).toBe(false);
    expect(readFileSync(join(project, role), 'utf8')).toBe('Existing toolkit role');
  });
  it('updates owned content, preserves edited files and only removes unchanged owned files', () => {
    syncCodexFiles(project, outputs(), false);
    writeFileSync(join(source, 'scripts/check.sh'), '#!/bin/sh\nexit 1\n');
    expect(syncCodexFiles(project, outputs(), false).updated).toEqual(['.agents/skills/review/scripts/check.sh']);
    writeFileSync(installed(), readFileSync(installed(), 'utf8') + '\nUser edit');
    const report = unsyncCodexFiles(project, false);
    expect(report.preserved).toHaveLength(4);
    expect(report.removed).toHaveLength(0);
    expect(existsSync(join(project, '.agents/skills/review/scripts/check.sh'))).toBe(true);
    expect(readFileSync(installed(), 'utf8')).toContain('User edit');
  });
  it('retains shared dependencies when the edited artifact is a native role', () => {
    const role = '.codex/agents/arth-reviewer.toml';
    const dependency = '.agents/skills/_lib/context.py';
    const support = '.agents/skills/knowledge-graph/kg-query.sh';
    syncCodexFiles(project, [...outputs(),
      { filePath: role, content: 'Native role', isNew: true },
      { filePath: dependency, content: 'Context helper', isNew: true },
      { filePath: support, content: 'Graph helper', isNew: true }], false);
    writeFileSync(join(project, role), 'Locally edited role');
    const report = unsyncCodexFiles(project, false);
    expect(report.preserved).toEqual(expect.arrayContaining([role, dependency, support]));
    expect(readFileSync(join(project, dependency), 'utf8')).toBe('Context helper');
  });
  it('removes stale owned resources while preserving unrelated authored files', () => {
    syncCodexFiles(project, outputs(), false);
    writeFileSync(join(project, '.agents/skills/review/notes-local.txt'), 'User material');
    rmSync(join(source, 'scripts/check.sh'));
    const report = syncCodexFiles(project, outputs(), false);
    expect(report.removed).toEqual(['.agents/skills/review/scripts/check.sh']);
    expect(existsSync(join(project, '.agents/skills/review/scripts/check.sh'))).toBe(false);
    expect(readFileSync(join(project, '.agents/skills/review/notes-local.txt'), 'utf8')).toBe('User material');
    expect(JSON.parse(readFileSync(join(project, '.clade/codex-skills.json'), 'utf8')).files).not.toHaveProperty('.agents/skills/review/scripts/check.sh');
  });
  it('rolls back content, modes, stale removals and ownership if manifest publication fails', async () => {
    syncCodexFiles(project, outputs(), false);
    const statePath = join(project, '.clade/codex-skills.json');
    const oldState = readFileSync(statePath);
    const oldEntry = readFileSync(installed());
    const oldScript = readFileSync(join(project, '.agents/skills/review/scripts/check.sh'));
    writeFileSync(join(source, 'SKILL.md'), '---\nname: review\ndescription: Updated\n---\nChanged procedure\n');
    rmSync(join(source, 'scripts/check.sh'));
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    let failOnce = true;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (String(to) === statePath && failOnce) { failOnce = false; throw new Error('Injected manifest publication failure'); }
      return actual.renameSync(from, to);
    });
    try { expect(() => syncCodexFiles(project, outputs(), false)).toThrow('Injected manifest'); }
    finally { vi.mocked(renameSync).mockImplementation(actual.renameSync); }
    expect(readFileSync(statePath)).toEqual(oldState);
    expect(readFileSync(installed())).toEqual(oldEntry);
    expect(readFileSync(join(project, '.agents/skills/review/scripts/check.sh'))).toEqual(oldScript);
    expect(statSync(join(project, '.agents/skills/review/scripts/check.sh')).mode & 0o777).toBe(0o755);
  });
  it('refuses concurrent mutation while another Clade writer owns the lock', () => {
    mkdirSync(join(project, '.clade'));
    writeFileSync(join(project, '.clade/codex-install.lock'), '12345');
    expect(() => syncCodexFiles(project, outputs(), false)).toThrow('install lock');
    expect(() => unsyncCodexFiles(project, false)).toThrow('install lock');
    expect(existsSync(installed())).toBe(false);
    expect(readFileSync(join(project, '.clade/codex-install.lock'), 'utf8')).toBe('12345');
  });
  it('dry runs do not create files or ownership state and repeated sync is idempotent', () => {
    syncCodexFiles(project, outputs(), true);
    expect(existsSync(join(project, '.clade'))).toBe(false);
    expect(existsSync(installed())).toBe(false);
    syncCodexFiles(project, outputs(), false);
    expect(syncCodexFiles(project, outputs(), false)).toMatchObject({ created: [], updated: [] });
    expect(unsyncCodexFiles(project, true).removed).toHaveLength(4);
    expect(existsSync(installed())).toBe(true);
    unsyncCodexFiles(project, false);
    expect(existsSync(installed())).toBe(false);
    expect(existsSync(join(project, '.clade/codex-skills.json'))).toBe(false);
  });
  it('sync and unsync commands install native skills while preserving authored AGENTS content', async () => {
    writeFileSync(join(root, 'toolkit/portable.manifest'), 'skill-dir skills/review\n');
    writeFileSync(join(project, '.clade.json'), JSON.stringify({ version: 1, toolkitPath: join(root, 'toolkit'), tools: ['codex'], targets: { codex: { agentsFile: 'AGENTS.md' } }, agents: [], skills: ['review'], hooks: [] }));
    writeFileSync(join(project, 'AGENTS.md'), '# My project rules\n');
    await runSync(project, { dryRun: false, mcp: false, tool: 'codex', includePreview: true });
    expect(existsSync(installed())).toBe(true);
    expect(readFileSync(join(project, 'AGENTS.md'), 'utf8')).toContain('# My project rules');
    expect(readFileSync(join(project, 'AGENTS.md'), 'utf8')).not.toContain('Review the source.');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(project);
    try {
      const command = new Command(); registerUnsyncCommand(command);
      await command.parseAsync(['node', 'clade', 'unsync']);
    } finally { cwd.mockRestore(); }
    expect(existsSync(installed())).toBe(false);
    expect(readFileSync(join(project, 'AGENTS.md'), 'utf8')).toBe('# My project rules\n');
  });
  it('rejects symlinked target and source directories and path traversal', () => {
    symlinkSync(root, join(project, '.agents'));
    expect(() => outputs()).toThrow('Symlink');
    rmSync(join(project, '.agents'));
    symlinkSync(root, join(source, 'assets'));
    expect(() => outputs()).toThrow('symlink');
    rmSync(join(source, 'assets'));
    expect(() => translateSkillsToCodex([{ ...parseSkillFile(source), name: '../escape' }], project, 'AGENTS.md', true)).toThrow('Invalid Codex skill name');

  });
});
