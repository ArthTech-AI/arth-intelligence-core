import type { RoutingReason } from "@arth/engine";

export const REASON: Record<RoutingReason, { label: string; cls: string; hint: string }> = {
  repoint: {
    label: "re-pointed",
    cls: "text-amber-300 bg-amber-500/10 border-amber-500/20",
    hint: "Request was re-pointed to a different model by the proxy",
  },
  fallback: {
    label: "fallback",
    cls: "text-rose-300 bg-rose-500/10 border-rose-500/20",
    hint: "Primary model failed; a fallback answered",
  },
  proxy_plain: {
    label: "proxy",
    cls: "text-sky-300 bg-sky-500/10 border-sky-500/20",
    hint: "Passed through the proxy unchanged",
  },
  no_proxy_log: {
    label: "no proxy log",
    cls: "text-zinc-400 bg-zinc-800 border-zinc-700",
    hint: "No proxy log available to explain routing",
  },
  unattributed: {
    label: "unattributed",
    cls: "text-zinc-400 bg-zinc-800 border-zinc-700",
    hint: "Proxy log exists but no entry matched this turn",
  },
};

export const CHIP = "inline-flex items-center px-1.5 py-0.5 rounded-sm border text-[10px] font-medium";
