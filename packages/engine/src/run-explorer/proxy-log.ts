/**
 * proxy-log.ts — arth-proxy request-log parser and deterministic turn join (plan B5).
 *
 * The proxy writes one line per request:
 *   <ts> <METHOD> <path> model=<m> upstream=<u> status=<s> duration_ms=<d> bytes_in=<n> bytes_out=<n>
 *        [request_id=<id|->] [session_id=<id|->] [flag ...]
 * with ts "%Y-%m-%dT%H:%M:%S%z" (second resolution, request END time). K1
 * (claude-agents#690) added request_id and session_id; older proxies have
 * neither. Fields are parsed BY KEY NAME, never by position; for request_id and
 * session_id the LAST occurrence on a line wins. "-" means absent.
 *
 * Parsing is anchored on the CANONICAL TAIL (red-team A5): the last `upstream= status= duration_ms=
 * bytes_in= bytes_out=` run fixes the field boundaries from the right, everything left of
 * `upstream=` is the (possibly unsanitised, old-proxy) model text, and request_id / session_id
 * / flags are read only from the tokens AFTER the last `bytes_out=`. A forged `request_id=` inside
 * a client-controlled model string can therefore never become an id. Lines are accepted only
 * when newline-terminated (a half-written last line is ignored until it completes, A15).
 *
 * Join (EC-15: never a silent guess):
 *  - Tier 1: the transcript turn's `requestId` equals exactly one log line's request_id.
 *  - Tier 2: only for log lines WITHOUT request_id (old proxies): a strict, mutually
 *    unique time-window match, filtered by session_id when the line has one.
 *  - Anything else is unattributed.
 * The window constants are fixed once from the T0 capture 3 data and are never tuned.
 */
import { promises as fs, existsSync } from "node:fs";
import type { RoutingReason } from "./types.js";

// ─── Constants fixed once from all T0 samples (never tuned) ───────────────────
//
// The log timestamp E is the request END time truncated to the second, and the
// transcript's last-block timestamp (tsLast) is written within a second of the
// end. Measured as tsLast - E over every real proxy+transcript pair we have:
//   T0 capture 3, pre-K1 proxy      n=3   543 .. 926 ms
//   T0 capture 3 re-run, K1 proxy   n=3   264 .. 757 ms
//   T0 capture 5, eval cell         n=28   47 .. 995 ms
//   pooled                          n=34   min 47 ms, max 995 ms
// i.e. always in [0, 1000), exactly what second-truncation predicts (the offset
// cannot be negative, and cannot reach a full second). The window is therefore
// [0, 2000) ms: lower bound 0 (truncation cannot make tsLast precede E), upper
// bound = the 1 s truncation ceiling the data saturates (max 995) plus 1 s of
// write-latency margin. The anchor is the request END, so a ~105 s cold first
// turn (duration_ms=105179 in the K1 re-run) matches like any other. With these
// bounds every one of the 34 samples (and the 28 capture-5 turns, mutually) has
// exactly one candidate. Do not tune; a change needs new captures and a new derivation.
export const WINDOW_BEFORE_MS = 0;
export const WINDOW_AFTER_MS = 2000;

export interface ProxyLine {
  /** 1-based line number in the log. */
  lineNo: number;
  /** Request end time, epoch ms (second resolution). */
  endMs: number;
  method: string;
  path: string;
  model: string | null;
  upstream: string | null;
  status: number | null;
  durationMs: number | null;
  requestId: string | null;
  sessionId: string | null;
  /** Every token that is not one of the standard keys, in order (guard=, outage=, fallback_from=, ...). */
  flags: string[];
}

export interface ProxyStartLine {
  endMs: number;
  /** `subagents_only=` from the proxy start line; null when absent. */
  subagentsOnly: boolean | null;
}

export interface ParsedProxyLog {
  /** Request lines sorted by end time (stable), so the join can binary-search them. */
  lines: ProxyLine[];
  /** True when only the last MAX_PROXY_LOG_BYTES of a larger log were read. */
  truncated: boolean;
  starts: ProxyStartLine[];
  /** Lines that matched neither a request nor a start line (stop lines, junk). */
  ignored: number;
}

/** Larger logs are read from their last 64 MiB only; the result says so (`truncated`). */
export const MAX_PROXY_LOG_BYTES = 64 * 1024 * 1024;

const TS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})([+-])(\d{2})(\d{2})$/;

/** "2026-11-29T00:27:34-0800" -> epoch ms; null when malformed. */
export function parseProxyTimestamp(s: string): number | null {
  const m = TS.exec(s);
  if (!m) return null;
  const ms = Date.parse(`${m[1]}${m[2]}${m[3]}:${m[4]}`);
  return Number.isNaN(ms) ? null : ms;
}

const KV = /^([A-Za-z0-9_.-]+)=(.*)$/;

function num(v: string | undefined): number | null {
  if (v === undefined || !/^\d+$/.test(v)) return null;
  return Number(v);
}

function idOrNull(v: string | undefined): string | null {
  return v === undefined || v === "" || v === "-" ? null : v;
}

function lastIndexBefore(tokens: readonly string[], prefix: string, before: number): number {
  for (let i = before - 1; i >= 0; i--) if (tokens[i]!.startsWith(prefix)) return i;
  return -1;
}

export function parseProxyLog(text: string, opts: { truncated?: boolean } = {}): ParsedProxyLog {
  const lines: ProxyLine[] = [];
  const starts: ProxyStartLine[] = [];
  let ignored = 0;
  // Only newline-terminated lines count: a partially written last line is dropped until it is complete.
  const complete = text.endsWith("\n") ? text : text.slice(0, text.lastIndexOf("\n") + 1);
  const raw = complete.split("\n");
  raw.pop(); // the empty string after the final newline
  for (let i = 0; i < raw.length; i++) {
    const body = raw[i]!.endsWith("\r") ? raw[i]!.slice(0, -1) : raw[i]!;
    if (body.trim() === "") continue;
    const tokens = body.split(" ").filter((t) => t !== "");
    const endMs = tokens[0] !== undefined ? parseProxyTimestamp(tokens[0]) : null;
    if (endMs === null || tokens.length < 2) {
      ignored++;
      continue;
    }
    if (tokens[1] === "start") {
      const so = tokens.slice(2).find((t) => t.startsWith("subagents_only="));
      starts.push({ endMs, subagentsOnly: so === "subagents_only=True" ? true : so === "subagents_only=False" ? false : null });
      continue;
    }
    const path = tokens[2];
    if (!/^[A-Z]+$/.test(tokens[1]!) || path === undefined || !path.startsWith("/")) {
      ignored++;
      continue;
    }
    // Canonical tail: anchor from the right so nothing inside an unsanitised model value can forge a field.
    const rest = tokens.slice(3);
    const bo = lastIndexBefore(rest, "bytes_out=", rest.length);
    const bi = bo < 0 ? -1 : lastIndexBefore(rest, "bytes_in=", bo);
    const du = bi < 0 ? -1 : lastIndexBefore(rest, "duration_ms=", bi);
    const st = du < 0 ? -1 : lastIndexBefore(rest, "status=", du);
    const up = st < 0 ? -1 : lastIndexBefore(rest, "upstream=", st);
    if (up < 1 || !rest[0]!.startsWith("model=")) {
      ignored++;
      continue;
    }
    const modelText = rest.slice(0, up).join(" ").slice("model=".length);
    const field = (idx: number): string => rest[idx]!.slice(rest[idx]!.indexOf("=") + 1);
    let requestId: string | undefined;
    let sessionId: string | undefined;
    const flags: string[] = [];
    for (const t of rest.slice(bo + 1)) {
      const kv = KV.exec(t);
      if (kv && kv[1] === "request_id") requestId = kv[2]!; // last occurrence wins
      else if (kv && kv[1] === "session_id") sessionId = kv[2]!; // last occurrence wins
      else flags.push(t);
    }
    lines.push({
      lineNo: i + 1,
      endMs,
      method: tokens[1]!,
      path,
      model: modelText === "" || modelText === "-" ? null : modelText,
      upstream: field(up) === "-" || field(up) === "" ? null : field(up),
      status: num(field(st)),
      durationMs: num(field(du)),
      requestId: idOrNull(requestId),
      sessionId: idOrNull(sessionId),
      flags,
    });
  }
  lines.sort((a, b) => a.endMs - b.endMs); // stable: ties keep file order
  return { lines, truncated: opts.truncated === true, starts, ignored };
}

// ─── Reading with an mtime cache; Docker => no proxy log ──────────────────────

const cache = new Map<string, { mtimeMs: number; size: number; parsed: ParsedProxyLog }>();

/**
 * Parse a proxy log, re-reading only when its mtime or size changed. Logs larger than
 * MAX_PROXY_LOG_BYTES are read from their last MAX_PROXY_LOG_BYTES only (the partial first line
 * is dropped) and the result is marked `truncated`. null when unreadable.
 */
export async function loadProxyLog(path: string): Promise<ParsedProxyLog | null> {
  try {
    const st = await fs.stat(path);
    if (!st.isFile()) return null;
    const hit = cache.get(path);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.parsed;
    let parsed: ParsedProxyLog;
    if (st.size > MAX_PROXY_LOG_BYTES) {
      const fh = await fs.open(path, "r");
      try {
        const buf = Buffer.alloc(MAX_PROXY_LOG_BYTES);
        const { bytesRead } = await fh.read(buf, 0, MAX_PROXY_LOG_BYTES, st.size - MAX_PROXY_LOG_BYTES);
        const text = buf.subarray(0, bytesRead).toString("utf8");
        parsed = parseProxyLog(text.slice(text.indexOf("\n") + 1), { truncated: true });
      } finally {
        await fh.close();
      }
    } else {
      parsed = parseProxyLog(await fs.readFile(path, "utf8"));
    }
    cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, parsed });
    return parsed;
  } catch {
    return null;
  }
}

export function clearProxyLogCache(): void {
  cache.clear();
}

/**
 * The configured proxy log path: the ARTH_PROXY_LOG environment variable, or
 * undefined when unset/empty. Shared by the CLI and the dashboard server code so
 * both resolve it identically. (Readability and Docker are checked by buildRunTimeline.)
 */
export function resolveProxyLogPath(env: Record<string, string | undefined> = process.env): string | undefined {
  const v = env["ARTH_PROXY_LOG"];
  return v !== undefined && v !== "" ? v : undefined;
}

/**
 * The proxy log lives on the host; inside Docker it is not visible, so no join is attempted.
 * Detection is `/.dockerenv` only (ARTH_IN_DOCKER is an optional override nothing sets). Containers
 * without /.dockerenv are not detected, and a readable mounted log there is still joined.
 */
export function isRunningInDocker(): boolean {
  return existsSync("/.dockerenv") || process.env["ARTH_IN_DOCKER"] === "1";
}

// ─── Routing facts derived from one line ──────────────────────────────────────

export interface LineRouting {
  reason: Extract<RoutingReason, "repoint" | "fallback" | "proxy_plain">;
  /** What the client asked for, when the line shows it (repoint: provider/model; fallback: the primary provider name). */
  requested: string | null;
  /** The model the proxy says answered; null when the line does not say. */
  answered: string | null;
  flags: string[];
}

export function routingOfLine(l: ProxyLine): LineRouting {
  const guard = l.flags.find((f) => f.startsWith("guard=main_loop_repoint:"));
  const fb = l.flags.find((f) => f.startsWith("fallback_from="));
  const bare = (m: string | null): string | null => (m === null ? null : m.includes("/") ? m.slice(m.indexOf("/") + 1) : m);
  if (guard !== undefined) {
    const pin = guard.slice("guard=main_loop_repoint:".length);
    return { reason: "repoint", requested: l.model, answered: pin === "" ? null : pin, flags: l.flags };
  }
  if (fb !== undefined) {
    return { reason: "fallback", requested: fb.slice("fallback_from=".length) || null, answered: bare(l.model), flags: l.flags };
  }
  return { reason: "proxy_plain", requested: null, answered: bare(l.model), flags: l.flags };
}

// ─── Join ─────────────────────────────────────────────────────────────────────

/** K1 log sanitizer (arth_proxy.log_model): anything outside this alphabet becomes "_". */
const LOG_MODEL_UNSAFE = /[^A-Za-z0-9._:/@+-]/g;

/**
 * Comparable form of a model id: the K1 sanitizer applied (so a transcript id containing
 * "[" matches its logged "_" form), the last path segment only (provider and multi-segment
 * prefixes stripped), and a trailing -YYYYMMDD date suffix removed (alias pin vs dated id).
 */
export function normalizeModelId(m: string): string {
  const sanitized = m.replace(LOG_MODEL_UNSAFE, "_");
  return sanitized.slice(sanitized.lastIndexOf("/") + 1).replace(/-\d{8}$/, "");
}

export interface JoinTurn {
  messageId: string;
  requestId: string | null;
  /** The transcript model that answered the turn. */
  model: string;
  /** Epoch ms of the turn's last transcript line. */
  tsLastMs: number;
}

export interface JoinMatch {
  line: ProxyLine;
  match: "exact" | "window";
  /** A window match against a log line that carries no session id (lower confidence). */
  noSessionId: boolean;
}

/** Only successful /v1/messages requests can have produced a transcript turn. */
function isTurnLine(l: ProxyLine): boolean {
  return l.method === "POST" && l.path === "/v1/messages" && l.status === 200;
}

/** Index of the first element with endMs > t (the array is sorted by endMs). */
function firstAfter(lines: readonly ProxyLine[], t: number): number {
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lines[mid]!.endMs > t) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Deterministic join. Returns a map messageId -> match; turns absent from the
 * map are unattributed. `lines` must be sorted by endMs (parseProxyLog does).
 *
 * Tier 2 (red-team A2/A3) only matches when the line's answering model equals the turn's
 * (normalised), the line's session id is absent or equal to this session, and the pairing is
 * mutually unique. Candidates are found by binary search, so cost is O(turns x log lines).
 */
export function joinTurns(
  turns: readonly JoinTurn[],
  lines: readonly ProxyLine[],
  sessionId: string,
): Map<string, JoinMatch> {
  const out = new Map<string, JoinMatch>();
  const usable = lines.filter(isTurnLine);

  // Tier 1: exact request-id match, only when exactly one (session-compatible) log line carries the id.
  const byRequestId = new Map<string, ProxyLine[]>();
  const foreignIds = new Set<string>();
  for (const l of usable) {
    if (l.requestId === null) continue;
    // A line that names a DIFFERENT session never joins this one, even on a request-id match. The id is
    // remembered: a turn whose request id the log attributes to another session is conflicting evidence
    // and must not be rescued by the time window either.
    if (l.sessionId !== null && l.sessionId !== sessionId) {
      foreignIds.add(l.requestId);
      continue;
    }
    const arr = byRequestId.get(l.requestId);
    if (arr) arr.push(l);
    else byRequestId.set(l.requestId, [l]);
  }
  const consumed = new Set<ProxyLine>();
  const tier1 = new Set<string>();
  for (const t of turns) {
    if (t.requestId === null) continue;
    const hit = byRequestId.get(t.requestId);
    if (hit === undefined) {
      if (foreignIds.has(t.requestId)) tier1.add(t.messageId);
      continue;
    }
    tier1.add(t.messageId); // a request id that matches lines but ambiguously is NOT retried via the window
    if (hit.length === 1) {
      out.set(t.messageId, { line: hit[0]!, match: "exact", noSessionId: false });
      consumed.add(hit[0]!);
    }
  }

  // Tier 2: lines without request_id, session-scoped, model-checked, strict mutual uniqueness.
  const cands = usable.filter(
    (l) => l.requestId === null && !consumed.has(l) && (l.sessionId === null || l.sessionId === sessionId),
  );
  const answered = new Map<ProxyLine, string | null>();
  const answeredOf = (l: ProxyLine): string | null => {
    let a = answered.get(l);
    if (a === undefined) {
      const raw = routingOfLine(l).answered;
      a = raw === null ? null : normalizeModelId(raw);
      answered.set(l, a);
    }
    return a;
  };
  const turnToLines = new Map<string, ProxyLine[]>();
  const lineToTurns = new Map<ProxyLine, string[]>();
  for (const t of turns) {
    if (out.has(t.messageId) || tier1.has(t.messageId) || Number.isNaN(t.tsLastMs)) continue;
    const want = normalizeModelId(t.model);
    // d = tsLast - endMs in [WINDOW_BEFORE_MS, WINDOW_AFTER_MS)  <=>  endMs in (tsLast - AFTER, tsLast - BEFORE]
    for (let i = firstAfter(cands, t.tsLastMs - WINDOW_AFTER_MS); i < cands.length && cands[i]!.endMs <= t.tsLastMs - WINDOW_BEFORE_MS; i++) {
      const l = cands[i]!;
      if (answeredOf(l) !== want) continue; // a model that contradicts the turn is no match, never a mislabel
      (turnToLines.get(t.messageId) ?? turnToLines.set(t.messageId, []).get(t.messageId)!).push(l);
      (lineToTurns.get(l) ?? lineToTurns.set(l, []).get(l)!).push(t.messageId);
    }
  }
  for (const [messageId, ls] of turnToLines) {
    if (ls.length !== 1) continue; // tie => unattributed
    const l = ls[0]!;
    if (lineToTurns.get(l)!.length !== 1) continue; // line claimed by several turns => unattributed
    out.set(messageId, { line: l, match: "window", noSessionId: l.sessionId === null });
  }
  return out;
}
