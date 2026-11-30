"use client";

import { useRef, type ChangeEvent } from "react";

interface FilterChip {
  label: string;
  value: string;
}

interface SearchFilterProps {
  placeholder?: string;
  filters: FilterChip[];
  activeFilters: string[];
  onSearch: (query: string) => void;
  onFilterToggle: (value: string) => void;
}

export function SearchFilter({
  placeholder = "Search...",
  filters,
  activeFilters,
  onSearch,
  onFilterToggle,
}: SearchFilterProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  function handleChange(e: ChangeEvent<HTMLInputElement>) {
    onSearch(e.target.value);
  }

  return (
    <div className="flex flex-col gap-3" data-testid="search-filter">
      {/* Search input */}
      <div className="relative flex items-center bg-zinc-900 border border-zinc-800 rounded-sm focus-within:border-zinc-600 transition-all duration-150">
        <input
          ref={inputRef}
          type="text"
          placeholder={placeholder}
          onChange={handleChange}
          className="flex-1 bg-transparent py-2 px-3 font-mono text-xs text-zinc-200 placeholder:text-zinc-600 outline-none border-none"
          aria-label="Search"
          data-testid="search-input"
          spellCheck={false}
          autoComplete="off"
        />
      </div>

      {/* Filter chips */}
      {filters.length > 0 && (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filters">
          {filters.map((chip) => {
            const isActive = activeFilters.includes(chip.value);
            return (
              <button
                key={chip.value}
                type="button"
                onClick={() => onFilterToggle(chip.value)}
                aria-pressed={isActive}
                data-testid={`filter-chip-${chip.value}`}
                className={`text-xs uppercase tracking-wider px-3 py-1.5 rounded-sm border transition-all duration-150 cursor-pointer select-none ${
                  isActive
                    ? "border-indigo-500 text-indigo-400 bg-indigo-500/10"
                    : "border-zinc-800 text-zinc-500 bg-zinc-900 hover:border-zinc-700 hover:text-zinc-300"
                }`}
              >
                {chip.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
