/**
 * Single source of truth for tool display configuration.
 */

export interface ToolColorConfig {
  label: string;
  dot: string;
  text: string;
  border: string;
  borderSolid: string;
  bg: string;
  badge: string;
  bar: string;
}

const TOOL_CONFIGS: Record<string, ToolColorConfig> = {
  "claude-code": {
    label: "CC",
    dot: "bg-indigo-500",
    text: "text-indigo-400",
    border: "border-indigo-500/50",
    borderSolid: "border-l-indigo-500",
    bg: "bg-indigo-500/10",
    badge: "border-indigo-500/50 text-indigo-400 bg-indigo-500/10",
    bar: "bg-indigo-500",
  },
  "codex-cli": {
    label: "CX",
    dot: "bg-emerald-500",
    text: "text-emerald-400",
    border: "border-emerald-500/50",
    borderSolid: "border-l-emerald-500",
    bg: "bg-emerald-500/10",
    badge: "border-emerald-500/50 text-emerald-400 bg-emerald-500/10",
    bar: "bg-emerald-500",
  },
  cursor: {
    label: "CR",
    dot: "bg-violet-500",
    text: "text-violet-400",
    border: "border-violet-500/50",
    borderSolid: "border-l-violet-500",
    bg: "bg-violet-500/10",
    badge: "border-violet-500/50 text-violet-400 bg-violet-500/10",
    bar: "bg-violet-500",
  },
  kiro: {
    label: "KR",
    dot: "bg-orange-500",
    text: "text-orange-400",
    border: "border-orange-500/50",
    borderSolid: "border-l-orange-500",
    bg: "bg-orange-500/10",
    badge: "border-orange-500/50 text-orange-400 bg-orange-500/10",
    bar: "bg-orange-500",
  },
  "gemini-cli": {
    label: "GM",
    dot: "bg-amber-500",
    text: "text-amber-400",
    border: "border-amber-500/50",
    borderSolid: "border-l-amber-500",
    bg: "bg-amber-500/10",
    badge: "border-amber-500/50 text-amber-400 bg-amber-500/10",
    bar: "bg-amber-500",
  },
};

const DEFAULT_CONFIG: ToolColorConfig = {
  label: "??",
  dot: "bg-zinc-600",
  text: "text-zinc-500",
  border: "border-zinc-700",
  borderSolid: "border-l-zinc-700",
  bg: "bg-zinc-800",
  badge: "border-zinc-700 text-zinc-500 bg-zinc-800",
  bar: "bg-zinc-600",
};

/** Get the full color config for a tool. Case-insensitive. */
export function getToolConfig(tool: string): ToolColorConfig {
  return TOOL_CONFIGS[tool.toLowerCase()] ?? DEFAULT_CONFIG;
}

/** All known tool keys */
export const TOOL_KEYS = Object.keys(TOOL_CONFIGS);
