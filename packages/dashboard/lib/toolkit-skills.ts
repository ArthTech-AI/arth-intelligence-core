// Hardcoded set of known toolkit skill names.
// Source: ~/.claude-agents/skills/ directory listing (v1).
// TODO: source from manifest file instead of hardcoding.
export const TOOLKIT_SKILLS = new Set([
  "pr", "qa", "planning", "implement", "fix", "restart", "onboard",
  "calibrate", "sre", "ci-fix", "precheck", "share", "welcome", "wizard",
  "scan", "issue", "sync", "consulting", "autopilot", "fast", "goal",
  "deploy", "ship", "explore", "review-pr", "tech-debt", "perf",
  "client-discovery", "solution-architect", "engagement-tracker",
  "deliverable-builder", "market-research", "opportunity-map",
  "pitch-generator", "roi-calculator", "ai-consultant", "incident",
  "monitor", "schedule", "loop", "qa-incident", "qa-learn", "custom-domain",
  "setup", "kb-architecture-diagram", "wiki-knowledge-base", "docs",
  "otel-setup", "schedule-routine", "magazine-generator", "revert-check",
  "deploy-ios", "templates",
]);
