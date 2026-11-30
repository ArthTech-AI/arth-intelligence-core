import Link from "next/link";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";

export type ProjectTab = "today" | "trends" | "toolkit-health" | "wiki" | "orchestrate" | "calibrate";

interface TabBarProps {
  id: string;
  active: ProjectTab;
}

interface TabSpec {
  key: ProjectTab;
  label: string;
  href?: (id: string) => string;
  comingSoon?: boolean;
}

const TABS: TabSpec[] = [
  { key: "today", label: "Today", href: (id) => `/project/${encodeURIComponent(id)}` },
  { key: "trends", label: "Trends", comingSoon: true },
  { key: "toolkit-health", label: "Toolkit Health", comingSoon: true },
  { key: "wiki", label: "Wiki", href: (id) => `/project/${encodeURIComponent(id)}/wiki` },
  { key: "orchestrate", label: "Orchestrate", href: (id) => `/project/${encodeURIComponent(id)}/orchestrate` },
  { key: "calibrate", label: "Calibrate", href: (id) => `/project/${encodeURIComponent(id)}/calibrate` },
];

export function TabBar({ id, active }: TabBarProps) {
  const orchestrateOn = orchestrateUiEnabled();
  // Hide Orchestrate + Calibrate tabs when the orchestrate flag is off so
  // a project page in default mode renders only the legacy tabs.
  const visibleTabs = TABS.filter(
    (t) => orchestrateOn || (t.key !== "orchestrate" && t.key !== "calibrate"),
  );
  return (
    <div className="flex gap-1 mt-4 border-b border-zinc-800">
      {visibleTabs.map((tab) => {
        const isActive = tab.key === active;
        const baseClasses = "px-4 py-2 text-sm border-b-2 -mb-px transition-colors";

        if (tab.comingSoon) {
          return (
            <span
              key={tab.key}
              className={`${baseClasses} text-zinc-700 border-transparent cursor-not-allowed`}
              title="Coming soon"
            >
              {tab.label}
            </span>
          );
        }

        return (
          <Link
            key={tab.key}
            href={tab.href!(id)}
            className={
              isActive
                ? `${baseClasses} text-indigo-400 border-indigo-500 font-medium`
                : `${baseClasses} text-zinc-500 border-transparent hover:text-zinc-300`
            }
          >
            {tab.label}
          </Link>
        );
      })}
    </div>
  );
}
