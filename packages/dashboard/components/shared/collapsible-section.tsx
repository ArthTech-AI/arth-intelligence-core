"use client";

import { useState, type ReactNode } from "react";

interface CollapsibleSectionProps {
  title: string;
  defaultOpen?: boolean;
  badge?: string | number;
  children: ReactNode;
}

export function CollapsibleSection({
  title,
  defaultOpen = true,
  badge,
  children,
}: CollapsibleSectionProps) {
  const [isOpen, setIsOpen] = useState(defaultOpen);

  return (
    <div className="border border-zinc-800 rounded-sm bg-zinc-900">
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        className="w-full flex items-center gap-3 px-4 py-3 bg-zinc-900 hover:bg-zinc-800/50 border-b border-zinc-800 transition-colors duration-150 cursor-pointer select-none group"
        aria-expanded={isOpen}
      >
        <span
          className="text-xs text-zinc-500 transition-transform duration-200 flex-shrink-0"
          style={{ display: "inline-block", transform: isOpen ? "rotate(90deg)" : "rotate(0deg)" }}
          aria-hidden="true"
        >
          {">"}
        </span>

        <span className="text-xs text-zinc-300 uppercase tracking-wider flex-1 text-left group-hover:text-zinc-100 transition-colors duration-150">
          {title}
        </span>

        {badge !== undefined && (
          <span className="font-mono text-[10px] text-zinc-400 border border-zinc-700 bg-zinc-800 px-2 py-0.5 rounded-sm flex-shrink-0">
            {badge}
          </span>
        )}
      </button>

      {isOpen && (
        <div className="fade-in">
          {children}
        </div>
      )}
    </div>
  );
}
