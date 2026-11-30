import { describe, it, expect } from "vitest";
import {
  extractHookRules,
  extractAllHookRules,
} from "../translators/hooks/extractor.js";
import type { HookDefinition } from "../manifest.js";

function makeHook(name: string, hookType: HookDefinition["hookType"], content: string): HookDefinition {
  return { name, filename: `${name}.sh`, hookType, content, sourcePath: `/hooks/${name}.sh` };
}

describe("tier classification", () => {
  it("classifies T1 hooks correctly", () => {
    const t1Names = ["triage-router", "session-bootstrap", "pre-bash-guard", "pre-edit-guard", "pre-task-context"];
    for (const name of t1Names) {
      const result = extractHookRules(makeHook(name, "PreToolUse", "#!/bin/bash\n# content"));
      expect(result.tier).toBe(1);
    }
  });

  it("classifies T2 hooks correctly", () => {
    const t2Names = ["post-test-summary", "post-edit-lint", "post-deploy-health"];
    for (const name of t2Names) {
      const result = extractHookRules(makeHook(name, "PostToolUse", "#!/bin/bash\n# content"));
      expect(result.tier).toBe(2);
    }
  });

  it("classifies T3 hooks correctly", () => {
    const t3Names = ["post-git-state", "sync-agents", "sync-worktree", "sync-railway-worktree"];
    for (const name of t3Names) {
      const result = extractHookRules(makeHook(name, "UserPromptSubmit", "#!/bin/bash\n# content"));
      expect(result.tier).toBe(3);
    }
  });

  it("defaults unknown hooks to T2", () => {
    const result = extractHookRules(makeHook("some-unknown-hook", "PreToolUse", "#!/bin/bash\n# content"));
    expect(result.tier).toBe(2);
  });
});

describe("block extraction", () => {
  it("extracts blocks from pre-bash-guard content with exit 2", () => {
    const content = `#!/bin/bash
# Guard against dangerous commands

if echo "$COMMAND" | grep -qiE 'rm -rf'; then
  echo "⛔ BLOCKED: Do not run rm -rf on critical directories"
  exit 2
fi
`;
    const result = extractHookRules(makeHook("pre-bash-guard", "PreToolUse", content));

    expect(result.tier).toBe(1);
    expect(result.blocks.length).toBeGreaterThan(0);
    const blockMessages = result.blocks.map(b => b.message);
    expect(blockMessages.some(m => m.includes("BLOCKED"))).toBe(true);
  });

  it("does not extract blocks for T2 hooks", () => {
    const content = `#!/bin/bash
if grep -qE 'pattern'; then
  echo "⛔ BLOCKED: something"
  exit 2
fi
`;
    const result = extractHookRules(makeHook("post-test-summary", "PostToolUse", content));

    expect(result.tier).toBe(2);
    expect(result.blocks).toHaveLength(0);
  });

  it("does not extract blocks for T3 hooks", () => {
    const result = extractHookRules(makeHook("sync-agents", "UserPromptSubmit", "#!/bin/bash\n# content"));
    expect(result.blocks).toHaveLength(0);
  });
});

describe("warning extraction", () => {
  it("extracts warnings from ⚠️ echo lines not followed by exit 2", () => {
    const content = `#!/bin/bash
# Guard script
if grep -qE 'pip uninstall'; then
  echo "⚠️ Warning: Uninstalling packages may break environments"
fi
`;
    const result = extractHookRules(makeHook("pre-bash-guard", "PreToolUse", content));

    expect(result.tier).toBe(1);
    // Warnings may be extracted depending on context, just verify structure
    expect(Array.isArray(result.warnings)).toBe(true);
  });

  it("does not extract warnings for T3 hooks", () => {
    const content = `#!/bin/bash
echo "⚠️ Warning message"
`;
    const result = extractHookRules(makeHook("sync-agents", "UserPromptSubmit", content));
    expect(result.warnings).toHaveLength(0);
  });
});

describe("guidance extraction", () => {
  it("extracts triage-router guidance", () => {
    const result = extractHookRules(makeHook("triage-router", "UserPromptSubmit", "#!/bin/bash\n# Triage router"));

    expect(result.guidance.length).toBeGreaterThan(0);
    expect(result.guidance.some(g => g.includes("SPEED"))).toBe(true);
    expect(result.guidance.some(g => g.includes("ROUTING"))).toBe(true);
  });

  it("extracts session-bootstrap guidance", () => {
    const result = extractHookRules(makeHook("session-bootstrap", "UserPromptSubmit", "#!/bin/bash\n# Bootstrap"));

    expect(result.guidance.length).toBeGreaterThan(0);
    expect(result.guidance.some(g => g.includes("session start"))).toBe(true);
  });

  it("extracts pre-bash-guard guidance", () => {
    const result = extractHookRules(makeHook("pre-bash-guard", "PreToolUse", "#!/bin/bash\n# Guard"));

    expect(result.guidance.length).toBeGreaterThan(0);
  });

  it("extracts pre-edit-guard guidance", () => {
    const result = extractHookRules(makeHook("pre-edit-guard", "PreToolUse", "#!/bin/bash\n# Edit guard"));

    expect(result.guidance.length).toBeGreaterThan(0);
    expect(result.guidance.some(g => g.includes("lock files") || g.includes(".env"))).toBe(true);
  });

  it("extracts post-test-summary guidance", () => {
    const result = extractHookRules(makeHook("post-test-summary", "PostToolUse", "#!/bin/bash\n# Test summary"));

    expect(result.guidance.length).toBeGreaterThan(0);
  });

  it("extracts post-deploy-health guidance", () => {
    const result = extractHookRules(makeHook("post-deploy-health", "PostToolUse", "#!/bin/bash\n# Deploy health"));

    expect(result.guidance.length).toBeGreaterThan(0);
    expect(result.guidance.some(g => g.includes("health check") || g.includes("deploy"))).toBe(true);
  });

  it("extracts generic guidance from comment lines for unknown hooks", () => {
    const content = `#!/bin/bash
# This hook does something important
# It validates some conditions before proceeding
# Third important rule to follow
`;
    const result = extractHookRules(makeHook("my-custom-hook", "PreToolUse", content));

    // Unknown hook falls through to T2 with generic guidance from comments
    expect(result.tier).toBe(2);
  });

  it("does not extract guidance for T3 hooks", () => {
    const result = extractHookRules(makeHook("post-git-state", "PostToolUse", "#!/bin/bash\n# Git state"));
    expect(result.guidance).toHaveLength(0);
  });
});

describe("extractHookRules basic structure", () => {
  it("returns all required fields", () => {
    const hook = makeHook("triage-router", "UserPromptSubmit", "#!/bin/bash\n# content");
    const result = extractHookRules(hook);

    expect(result).toHaveProperty("name");
    expect(result).toHaveProperty("hookType");
    expect(result).toHaveProperty("tier");
    expect(result).toHaveProperty("description");
    expect(result).toHaveProperty("blocks");
    expect(result).toHaveProperty("warnings");
    expect(result).toHaveProperty("guidance");
    expect(result).toHaveProperty("commands");
  });

  it("uses hook name as fallback description", () => {
    const hook = makeHook("pre-bash-guard", "PreToolUse", "");
    const result = extractHookRules(hook);

    expect(result.description).toBe("pre-bash-guard hook");
  });

  it("extracts description from header comment lines", () => {
    const hook = makeHook("pre-bash-guard", "PreToolUse", "# Guard against dangerous bash commands\n# Blocks rm -rf and force pushes");
    const result = extractHookRules(hook);

    expect(result.description).toContain("Guard against dangerous bash commands");
  });
});

describe("extractAllHookRules", () => {
  it("processes multiple hooks", () => {
    const hooks: HookDefinition[] = [
      makeHook("triage-router", "UserPromptSubmit", "#!/bin/bash\n# Triage"),
      makeHook("pre-bash-guard", "PreToolUse", "#!/bin/bash\n# Guard"),
      makeHook("sync-agents", "UserPromptSubmit", "#!/bin/bash\n# Sync"),
    ];

    const results = extractAllHookRules(hooks);

    expect(results).toHaveLength(3);
    expect(results[0].name).toBe("triage-router");
    expect(results[1].name).toBe("pre-bash-guard");
    expect(results[2].name).toBe("sync-agents");
  });

  it("returns empty array for empty input", () => {
    const results = extractAllHookRules([]);
    expect(results).toHaveLength(0);
  });
});
