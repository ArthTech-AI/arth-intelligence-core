export default function TraceDetailLoading() {
  return (
    <div className="p-6 space-y-6 animate-enter">
      {/* Breadcrumb skeleton */}
      <div className="flex items-center gap-2">
        <div className="skeleton h-3 w-12 rounded-sm" />
        <div className="skeleton h-3 w-2 rounded-sm" />
        <div className="skeleton h-3 w-20 rounded-sm" />
      </div>

      {/* Header skeleton */}
      <div className="skeleton h-7 w-48 rounded-sm" />

      {/* Stat tiles skeleton */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[...Array(4)].map((_, i) => (
          <div key={i} className="bg-zinc-900 border border-zinc-800 rounded-sm p-4 space-y-2">
            <div className="skeleton h-2.5 w-16 rounded-sm" />
            <div className="skeleton h-6 w-20 rounded-sm" />
            <div className="skeleton h-2 w-24 rounded-sm" />
          </div>
        ))}
      </div>

      {/* Minimap skeleton */}
      <div className="skeleton h-10 w-full rounded-sm" />

      {/* Swimlane skeletons */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden space-y-0">
        {[...Array(5)].map((_, i) => (
          <div key={i} className="border-b border-zinc-800 last:border-0">
            {/* Swimlane header */}
            <div className="flex items-center gap-3 px-3 py-1.5">
              <div className="skeleton h-2.5 w-14 rounded-sm" />
              <div className="skeleton h-2 w-6 rounded-sm" />
            </div>
            {/* Rows */}
            {[...Array(3 - (i % 2))].map((_, j) => (
              <div key={j} className="flex items-center gap-2 px-3 py-1">
                <div className="skeleton h-2.5 flex-1 max-w-[200px] rounded-sm" />
                <div className="skeleton h-2 w-12 rounded-sm" />
                <div className="skeleton h-3 w-36 rounded-sm" />
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
