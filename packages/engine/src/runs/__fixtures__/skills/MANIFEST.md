# Skills Fixture Manifest

## Source

Bundle: `prime@arthai` version `1.0.127`
Install path: `~/.claude/plugins/cache/arthai/prime/1.0.127/`

## Capture Method

**Method A (preferred — actual capture):** `ANTHROPIC_API_KEY=<key> npx tsx packages/engine/src/runs/__spikes__/hook-shapes.spike.ts`
**Method B (CLI — not available non-interactively):** `claude -p "/planning feature-name --fast -- brief text"` with `--output-format json`

Per AD-3: the parser does NOT parse skill stdout. These fixtures are for:
1. Ground-truth diagnostic reference
2. Understanding what `PostToolUse` tool_response values look like
3. Validating the hook bridge (Task 11) processes the right events

## Fixture Files

### Skill frontmatter fixtures (prime@arthai@1.0.127)

| File | Skill | Mode | Method | Status |
|------|-------|------|--------|--------|
| `planning-fast.frontmatter.json` | /planning | --fast | frontmatter extraction | captured |
| `planning-lite.frontmatter.json` | /planning | --lite | frontmatter extraction | captured |
| `planning-full.frontmatter.json` | /planning | full | frontmatter extraction | captured |
| `planning-design.frontmatter.json` | /planning | --design | frontmatter extraction | captured |
| `implement.frontmatter.json` | /implement | default | frontmatter extraction | captured |
| `implement-no-redteam.frontmatter.json` | /implement | --no-redteam | frontmatter extraction | captured |
| `qa-commit.frontmatter.json` | /qa | commit | frontmatter extraction | captured |
| `qa-full.frontmatter.json` | /qa | full | frontmatter extraction | captured |
| `qa-staging.frontmatter.json` | /qa | staging | frontmatter extraction | captured |
| `review-pr.frontmatter.json` | /review-pr | default | frontmatter extraction | captured |
| `ship.frontmatter.json` | /ship | default | frontmatter extraction | captured |
| `sdk-message-stream-schema.json` | n/a | schema | type analysis | captured |

### Live SDK session fixtures (captured with ANTHROPIC_API_KEY)

| File | Kind | Source | Status |
|------|------|--------|--------|
| `raw-mode-hooks.json` | hook-payloads | hook-shapes spike (live run 2026-05-10) | captured |
| `raw-mode-messages.json` | sdk-messages | hook-shapes spike (live run 2026-05-10) | captured |
| `autopilot-ship-audit.json` | ship-gate-audit | autopilot-ship-map spike (live run 2026-05-10) | captured |

### System event fixtures (kind='system' — triage-router / session hooks)

| File | Hook Event | Method | Status |
|------|------------|--------|--------|
| `system-triage-router.payload.json` | UserPromptSubmit | type-schema + live observation | captured |
| `system-session-start.payload.json` | SessionStart | type-schema + live observation | captured |
| `system-user-prompt-submit.payload.json` | UserPromptSubmit | type-schema + live observation | captured |

## Notes

- `*.frontmatter.json` fixtures capture the YAML frontmatter from each skill command file,
  which defines name, description, flags, and verifier-hints. This is the source for the
  flag registry (Task 7 / Phase 2).
- `raw-mode-*.json` will be populated when ANTHROPIC_API_KEY is available.
- Per the plan, fixtures must be keyed by bundle-version pair. Prefix: `prime@1.0.127`.
- Unknown bundle output → graceful passthrough as `kind='narrator'` (no throw).
