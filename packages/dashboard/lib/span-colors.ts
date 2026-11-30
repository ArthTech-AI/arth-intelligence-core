/**
 * Span category classification and color mapping.
 * Tailwind v4: only literal class strings — use lookup maps.
 */

export type SpanCategory =
  | "session"
  | "user"
  | "agent"
  | "task"
  | "tool"
  | "tool-err"
  | "permission"
  | "default";

export function getSpanCategory(name: string, attributes?: Record<string, unknown> | null): SpanCategory {
  if (name.startsWith("session")) return "session";
  if (name.startsWith("user")) return "user";
  if (name.startsWith("agent")) return "agent";
  if (name.startsWith("task")) return "task";
  if (name.startsWith("permission")) return "permission";
  if (name.startsWith("tool")) {
    // Check for failure
    const isFailure =
      attributes?.["tool.success"] === false ||
      attributes?.["error"] != null ||
      name.includes("fail") ||
      name.includes("error");
    return isFailure ? "tool-err" : "tool";
  }
  return "default";
}

// CSS class for the gradient bar
export const SPAN_BAR_CLASS: Record<SpanCategory, string> = {
  session: "span-bar-session",
  user: "span-bar-user",
  agent: "span-bar-agent",
  task: "span-bar-task",
  tool: "span-bar-tool",
  "tool-err": "span-bar-tool-err",
  permission: "span-bar-perm",
  default: "span-bar-default",
};

// Label shown in swimlane header
export const CATEGORY_LABEL: Record<SpanCategory, string> = {
  session: "Session",
  user: "User",
  agent: "Agent",
  task: "Task",
  tool: "Tool",
  "tool-err": "Tool",
  permission: "Permission",
  default: "Other",
};

// Swimlane order for visual grouping
export const CATEGORY_ORDER: SpanCategory[] = [
  "session",
  "user",
  "agent",
  "task",
  "tool",
  "tool-err",
  "permission",
  "default",
];

// Accent color for minimap rects (inline style — dynamic values OK in minimap)
export const SPAN_MINIMAP_COLOR: Record<SpanCategory, string> = {
  session: "#38bdf8",
  user: "#e879f9",
  agent: "#a78bfa",
  task: "#fbbf24",
  tool: "#34d399",
  "tool-err": "#fb7185",
  permission: "#fb923c",
  default: "#71717a",
};

// Text accent color class for swimlane label
export const CATEGORY_TEXT_CLASS: Record<SpanCategory, string> = {
  session: "text-sky-400",
  user: "text-fuchsia-400",
  agent: "text-violet-400",
  task: "text-amber-400",
  tool: "text-emerald-400",
  "tool-err": "text-rose-400",
  permission: "text-orange-400",
  default: "text-zinc-500",
};
