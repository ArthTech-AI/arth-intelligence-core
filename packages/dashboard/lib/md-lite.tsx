/**
 * md-lite — a tiny, dependency-free markdown → React renderer for the Knowledge UI.
 * Renders calibrate prose as polished, *designed* content (not a raw <pre> dump or
 * flat text): accented headings, `Label: value` → definition rows, marker bullet
 * lists, zebra pipe-tables, > callouts, **bold**, `inline code`, paragraphs. Plain
 * text only — no raw HTML is ever injected (everything goes through React text nodes).
 */

import React from "react";

/** Inline: **bold** and `code`, escaped via React text nodes (no HTML injection). */
function inline(text: string, keyBase: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /(\*\*([^*]+)\*\*|`([^`]+)`)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[2] !== undefined) out.push(<strong key={`${keyBase}-b${i}`} className="font-semibold text-neutral-100">{m[2]}</strong>);
    else if (m[3] !== undefined) out.push(<code key={`${keyBase}-c${i}`} className="rounded bg-neutral-800/80 px-1.5 py-0.5 font-mono text-[0.82em] text-cyan-300">{m[3]}</code>);
    last = m.index + m[0].length;
    i++;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// "Label: value" (short label, standalone) → render as a definition row, not prose.
const DEF_RE = /^\*{0,2}([A-Z][A-Za-z0-9 /+&-]{1,28})\*{0,2}:\s+(\S.*)$/;

export function MarkdownLite({ md }: { md: string }) {
  const lines = (md ?? "").split("\n");
  const blocks: React.ReactNode[] = [];
  let para: string[] = [];
  let list: string[] = [];
  let defs: [string, string][] = [];
  let table: string[] = [];
  let k = 0;

  const flushPara = () => {
    if (para.length) {
      blocks.push(<p key={`p${k++}`} className="text-[13px] leading-relaxed text-neutral-300">{inline(para.join(" "), `p${k}`)}</p>);
      para = [];
    }
  };
  const flushList = () => {
    if (list.length) {
      blocks.push(
        <ul key={`u${k++}`} className="space-y-1.5">
          {list.map((li, i) => (
            <li key={i} className="flex gap-2 text-[13px] leading-relaxed text-neutral-300">
              <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-indigo-400/70" />
              <span>{inline(li, `u${k}-${i}`)}</span>
            </li>
          ))}
        </ul>
      );
      list = [];
    }
  };
  const flushDefs = () => {
    if (defs.length) {
      blocks.push(
        <dl key={`d${k++}`} className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 rounded-lg border border-neutral-800 bg-neutral-900/40 px-4 py-3">
          {defs.map(([label, val], i) => (
            <React.Fragment key={i}>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-indigo-300/90">{label}</dt>
              <dd className="text-[13px] text-neutral-200">{inline(val, `d${k}-${i}`)}</dd>
            </React.Fragment>
          ))}
        </dl>
      );
      defs = [];
    }
  };
  const flushTable = () => {
    if (table.length >= 2) {
      const cells = table.map((r) => r.replace(/^\s*\||\|\s*$/g, "").split("|").map((c) => c.trim()));
      const header = cells[0] ?? [];
      const body = cells.slice(2);
      blocks.push(
        <div key={`t${k++}`} className="overflow-x-auto rounded-lg border border-neutral-800">
          <table className="w-full text-left text-xs">
            <thead className="bg-neutral-900/70">
              <tr>
                {header.map((h, i) => <th key={i} className="px-3 py-2 font-semibold text-neutral-200">{inline(h, `th${k}-${i}`)}</th>)}
              </tr>
            </thead>
            <tbody>
              {body.map((row, ri) => (
                <tr key={ri} className={ri % 2 ? "bg-neutral-900/30" : ""}>
                  {row.map((c, ci) => <td key={ci} className="px-3 py-1.5 align-top text-neutral-400">{inline(c, `td${k}-${ri}-${ci}`)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    table = [];
  };
  const flushAll = () => { flushPara(); flushList(); flushDefs(); };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (/^\s*\|.*\|\s*$/.test(line)) { flushAll(); table.push(line); continue; }
    if (table.length) flushTable();
    if (!line.trim()) { flushAll(); continue; }

    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      flushAll();
      const lvl = h[1]!.length;
      blocks.push(
        <div key={`h${k++}`} className={lvl <= 2
          ? "flex items-center gap-2 pt-1 text-[15px] font-bold text-neutral-50"
          : "text-[13px] font-semibold text-neutral-200 pt-0.5"}>
          {lvl <= 2 && <span className="h-3.5 w-1 rounded-full bg-indigo-400" />}
          {inline(h[2] ?? "", `h${k}`)}
        </div>
      );
      continue;
    }

    // > callout
    const bq = line.match(/^\s*>\s?(.*)$/);
    if (bq) {
      flushAll();
      blocks.push(
        <div key={`q${k++}`} className="rounded-r-md border-l-2 border-amber-500/60 bg-amber-500/[0.06] px-3 py-2 text-[13px] text-amber-100/90">
          {inline(bq[1] ?? "", `q${k}`)}
        </div>
      );
      continue;
    }

    const li = line.match(/^\s*[-*]\s+(.*)$/);
    if (li) { flushPara(); flushDefs(); list.push(li[1] ?? ""); continue; }
    if (list.length) flushList();

    // Label: value → definition row (skip numbered items)
    const def = line.match(DEF_RE);
    if (def && !/^\d/.test(line)) { flushPara(); defs.push([def[1]!.trim(), def[2]!.trim()]); continue; }
    if (defs.length) flushDefs();

    para.push(line.trim());
  }
  flushAll(); if (table.length) flushTable();

  return <div className="space-y-3">{blocks}</div>;
}
