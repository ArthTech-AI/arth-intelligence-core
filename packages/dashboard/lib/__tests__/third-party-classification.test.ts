import { describe, it, expect } from "vitest";
import { isThirdPartySkill, isToolkitSkill } from "@arth/shared";

// Third-party detection is the single source of truth for the "third-party"
// NodeKind across DAG / Story / Trace / cost-by-skill. It mirrors the engine's
// Tier-3.4 rule (classify-owner.ts) so the dashboard classifies 3rd-party the
// SAME way the cost pipeline does — never diverging between views.
describe("isThirdPartySkill — registry-derived, engine-consistent", () => {
  it("flags an explicit foreign plugin namespace (no cost facts needed)", () => {
    // 'somefoo' is not a registered toolkit/UC name → namespaced foreign plugin.
    expect(isThirdPartySkill("gstack:somefoo")).toBe(true);
    expect(isThirdPartySkill("cursor:edit")).toBe(true);
  });

  it("does NOT flag ArthAI toolkit skills from ANY sub-package namespace", () => {
    // prime / sentinel / forge etc. all resolve to TK by bare name → toolkit, not 3P.
    expect(isThirdPartySkill("prime:onboard")).toBe(false);
    expect(isThirdPartySkill("sentinel:deploy")).toBe(false);
    expect(isToolkitSkill("prime:onboard")).toBe(true);
  });

  it("does NOT flag Claude derivation prefixes", () => {
    expect(isThirdPartySkill("toolkit:qa")).toBe(false);
    expect(isThirdPartySkill("claude-builtin:bash")).toBe(false);
  });

  it("does NOT flag bare names, naked, or empty (insufficient evidence)", () => {
    // A bare unknown could be an unregistered toolkit skill or a typo — not 3P.
    expect(isThirdPartySkill("somefoo")).toBe(false);
    expect(isThirdPartySkill("freeform")).toBe(false);
    expect(isThirdPartySkill("")).toBe(false);
    expect(isThirdPartySkill(null)).toBe(false);
    expect(isThirdPartySkill(undefined)).toBe(false);
  });

  it("matches the engine's bare-name collision behaviour (no divergence)", () => {
    // 'deploy' IS a registered toolkit skill; a foreign plugin reusing that bare
    // name resolves to TK by name — same as the engine's Tier-2. The owner_bucket
    // ='3P' override in toAgentNode catches this case when cost facts exist.
    expect(isThirdPartySkill("gstack:deploy")).toBe(false);
  });
});
