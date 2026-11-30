"use client";

import { useCallback, useRef, useState } from "react";

interface WikiFrameProps {
  src: string;
  title: string;
}

export function WikiFrame({ src, title }: WikiFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const handleRefresh = useCallback(() => {
    setReloadKey((k) => k + 1);
  }, []);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <p className="text-xs text-zinc-500">
          Browsable index of plans, goals, reports, and knowledge base entries — sourced from{" "}
          <code className="font-mono text-zinc-400">.claude/html-wiki/index.html</code>
        </p>
        <button
          type="button"
          onClick={handleRefresh}
          className="text-xs px-3 py-1.5 rounded-sm border border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:border-zinc-700 transition-colors"
        >
          Refresh
        </button>
      </div>

      <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden">
        <iframe
          ref={iframeRef}
          key={reloadKey}
          src={src}
          title={title}
          sandbox="allow-same-origin allow-scripts allow-popups allow-forms"
          className="w-full h-[calc(100vh-220px)] min-h-[480px] bg-zinc-950"
        />
      </div>
    </div>
  );
}
