import { canonicalSkillName } from "@arth/shared";

export type Phase = "discover" | "plan" | "build" | "test" | "review" | "other";

// Infer the workflow phase from a skill/agent name.
//
// Canonicalises ANY namespace first (prime:, forge:, sentinel:, classifier:, … →
// bare) so EVERY ArthAI sub-package classifies — not just `prime:`. Then matches
// by family substrings rather than an exhaustive per-skill list, so new toolkit
// skills land sensibly instead of silently dropping to "other". Genuine 3rd-party
// names that match no family stay "other" — honest, no guessing.
//
// NOTE: the durable fix is phase metadata declared in the owner registry
// (toolkit-side); until that lands, these families keep coverage broad without
// per-skill drift. Order matters: review → test → plan → build (more specific
// markers first, e.g. "ci-fix" must hit test before build's "fix").
export function inferPhase(name: string): Phase {
  const n = (canonicalSkillName(name) ?? name).toLowerCase();

  // Review — "review"/"critique"/"verifier"/"completion-" are unambiguous.
  if (
    n.includes("review") || n.includes("critique") || n.includes("verifier") ||
    n.startsWith("completion-") || n === "share"
  ) return "review";

  // Test
  if (
    n.startsWith("qa") || n.includes("test") || n === "precheck" || n === "ci-fix" ||
    n === "tech-debt" || n === "perf" || n === "performance" || n === "monitor" ||
    n === "incident" || n === "sre" || n === "revert-check" || n.includes("troubleshoot")
  ) return "test";

  // Discover — learning about / getting set up on the project (NOT framing the
  // work). Calibrate + discovery + onboarding belong here, ahead of Plan.
  if (
    n.includes("calibrate") || n.includes("discovery") || n.includes("discover") ||
    n === "onboard" || n === "welcome" || n === "wizard"
  ) return "discover";

  // Plan — agents/skills that frame the work (architecture, strategy, product/PM,
  // design, research).
  if (
    n === "planning" ||
    n.includes("architect") || n.includes("strategist") ||
    n.includes("consultant") || n.includes("analyst") || n.includes("manager") ||
    n.includes("design") || n.includes("meeting") ||
    n.includes("gtm") || n.includes("orchestrator") || n.includes("research") ||
    n.includes("plan") || n.includes("roi") || n.includes("opportunity") ||
    n === "claude-code" || n === "claude-agents"
  ) return "plan";

  // Build
  if (
    n === "implement" || n === "fix" || n === "restart" || n === "setup" ||
    n === "consulting" || n === "pr" || n === "ship" || n.includes("deploy") ||
    n.includes("backend") || n === "frontend" || n === "ops" || n === "scaffold" ||
    n === "sync" || n === "loop" || n === "autopilot" || n === "goal" || n.includes("build")
  ) return "build";

  return "other";
}
