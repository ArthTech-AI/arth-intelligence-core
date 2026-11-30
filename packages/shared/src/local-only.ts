/**
 * Local-only bind helpers — shared by the CLI (migrating an installed
 * ~/.arthai/docker-compose.yml, warning in `arth start` / `arth status`), the
 * engine (boot-time exposure warning) and the repo guard
 * (scripts/check-local-only-binds.ts).
 *
 * Why: auth is off by default (AUTH_ENABLED unset) and the admin export is open
 * while ARTH_ADMIN_TOKEN is unset, so any non-loopback bind hands the LAN the
 * dashboard, ingested prompts and the admin export.
 *
 * Compose parsing is line-based on purpose: no YAML parser is a direct
 * dependency of this repo, and a line-based scan lets the migration rewrite
 * ONLY the offending port tokens, leaving every other byte of the file intact.
 */

/** Exact loopback host check. `127.0.0.100`, `localhost.evil.com` and `0.0.0.0` are NOT loopback. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().replace(/^["']|["']$/g, "").replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

/** Owner decision 2026-11-29: no LAN access at launch. */
export const LAN_NOT_SUPPORTED =
  "LAN access is not supported at launch; use an SSH tunnel (ssh -L 4319:127.0.0.1:4319 host) or your own reverse proxy.";

/** The exact values a host-run bind variable may hold (besides unset / ""). */
export const BIND_LOOPBACK: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * ARTH_IN_CONTAINER=1 relaxes the loopback check, and only the Docker image
 * should set it. Returns a loud warning when it is set but neither /.dockerenv
 * nor /run/.containerenv exists (warn only: Kubernetes has neither file).
 */
export function containerClaimWarning(env: Record<string, string | undefined>, fileExists: (p: string) => boolean): string | null {
  if (env.ARTH_IN_CONTAINER !== "1") return null;
  if (fileExists("/.dockerenv") || fileExists("/run/.containerenv")) return null;
  return (
    "WARNING: ARTH_IN_CONTAINER=1 but no /.dockerenv or /run/.containerenv was found. " +
    "ARTH_IN_CONTAINER is set by the Docker image only; setting it on a host disables the loopback check."
  );
}

/** Host-run bind variables (engine and dashboard). */
export const HOST_BIND_VARS = ["ENGINE_HOST", "ARTH_DASHBOARD_HOST"] as const;

/**
 * R7 (owner decision 2026-11-29): outside the Docker image, a non-loopback
 * bind variable refuses to start. Unset or "" means 127.0.0.1. Inside the image
 * (ARTH_IN_CONTAINER=1) 0.0.0.0 is the in-container bind; the image is only
 * ever published on 127.0.0.1 (compose gate). Returns the message, or null.
 */
export function hostBindRefusal(name: string, env: Record<string, string | undefined>): string | null {
  const value = env[name];
  if (!value) return null;
  // Exactly the forms both servers bind as given (no brackets: `-H [::1]` / hostname "[::1]" do not bind ::1).
  if (BIND_LOOPBACK.has(value)) return null;
  if (value.trim().replace(/^\[|\]$/g, "") === "::1") {
    return `Refusing to start: ${name}=${value}: write ::1 without brackets. ${LAN_NOT_SUPPORTED}`;
  }
  if (env.ARTH_IN_CONTAINER === "1") return null;
  return (
    `Refusing to start: ${name}=${value} is not a loopback address (127.0.0.1, ::1, localhost) ` +
    `and this is not the Docker image (ARTH_IN_CONTAINER unset). ${LAN_NOT_SUPPORTED}`
  );
}

export interface ShortPortMapping {
  /** Host IP, brackets stripped; undefined = every interface. */
  ip?: string;
  /** Host port (may be empty for an ephemeral port, a range or `${VAR}`). */
  hostPort?: string;
  containerPort: string;
  /** `/tcp` or `/udp`, including the slash. */
  proto: string;
}

/** Split on `:` outside `${...}` and `[...]`. */
function splitColons(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if ((c === "$" && s[i + 1] === "{") || c === "[") depth++;
    if ((c === "}" || c === "]") && depth > 0) depth--;
    if (c === ":" && depth === 0) {
      out.push(cur);
      cur = "";
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out;
}

/** Parse compose short syntax `[IP:][HOST:]CONTAINER[/PROTO]`. Returns null when it cannot be parsed. */
export function parseShortPortMapping(raw: string): ShortPortMapping | null {
  let v = raw.trim().replace(/^["']|["']$/g, "");
  if (!v) return null;
  let proto = "";
  const p = v.match(/\/(tcp|udp|sctp)$/);
  if (p) {
    proto = p[0];
    v = v.slice(0, -proto.length);
  }
  const parts = splitColons(v);
  const portish = /^(\d+(-\d+)?|\$\{[^}]+\}|\$\w+)$/;
  if (parts.length === 1) {
    // A lone `${VAR}` may expand to `IP:HOST:CONTAINER`: it cannot be classified or rewritten.
    return /^\d+(-\d+)?$/.test(parts[0]) ? { containerPort: parts[0], proto } : null;
  }
  if (parts.length === 2) {
    if (!portish.test(parts[1]) || !(portish.test(parts[0]))) return null;
    return { hostPort: parts[0], containerPort: parts[1], proto };
  }
  if (parts.length === 3) {
    if (!portish.test(parts[2]) || (parts[1] !== "" && !portish.test(parts[1]))) return null;
    return { ip: parts[0].replace(/^\[|\]$/g, ""), hostPort: parts[1], containerPort: parts[2], proto };
  }
  return null;
}

/**
 * A host IP that is loopback as written, or a `${VAR:-<loopback>}` default.
 * Only `:-` counts: `${VAR-127.0.0.1}` keeps an empty VAR, which binds every interface.
 */
export function isLoopbackHostOrDefault(host: string): boolean {
  const h = host.trim().replace(/^["']|["']$/g, "");
  const d = h.match(/^\$\{\w+:-([^}]*)\}$/);
  return isLoopbackHost(d ? d[1] : h);
}

/** True only for `127.0.0.1:` / `[::1]:` / `localhost:` (or `${X:-127.0.0.1}:`) scoped short mappings. */
export function isLoopbackMapping(raw: string): boolean {
  const m = parseShortPortMapping(raw);
  return !!m && m.ip !== undefined && isLoopbackHostOrDefault(m.ip);
}

export interface ComposePortEntry {
  /** 1-based line of the entry (for long syntax: the `- target:` line). */
  line: number;
  /** `unknown`: a construct the line scanner cannot classify (strict mode) — treated as exposed. */
  kind: "short" | "long" | "network-host" | "unknown";
  /** Exact source token for short entries (quotes included), else the trimmed line. */
  raw: string;
  loopback: boolean;
  /** Long syntax only: 1-based line of `host_ip:` if present inside the item. */
  hostIpLine?: number;
  /** Long syntax only: indentation of the item's keys. */
  keyIndent?: number;
  /** The `services:` entry the publication sits under (undefined for anchors in `x-*` blocks). */
  service?: string;
  /** Container port (`target`), when it is a literal. */
  containerPort?: string;
  /** `tcp` (the default), `udp` or `sctp`, when it can be read. */
  protocol?: string;
}

/** Per line: the name of the top-level `services:` entry it belongs to. */
function servicePerLine(lines: string[]): (string | undefined)[] {
  const out: (string | undefined)[] = [];
  let inServices = false;
  let svcIndent = -1;
  let current: string | undefined;
  for (const raw of lines) {
    const line = stripComment(raw);
    if (line.trim()) {
      const ind = indentOf(line);
      if (ind === 0) {
        inServices = /^["']?services["']?\s*:\s*$/.test(line.trimEnd());
        svcIndent = -1;
        current = undefined;
      } else if (inServices) {
        if (svcIndent === -1) svcIndent = ind;
        const key = ind === svcIndent ? line.trim().match(/^["']?([\w.-]+)["']?\s*:/) : null;
        if (key) current = key[1];
      }
    }
    out.push(inServices ? current : undefined);
  }
  return out;
}

function stripComment(line: string): string {
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) q = null;
    } else if (c === '"' || c === "'") {
      q = c;
    } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

const indentOf = (l: string) => l.search(/\S/);

/** Split a flow sequence body on top-level commas, keeping each token's line. */
function flowTokens(lines: string[], startLine: number, startCol: number): { tokens: { text: string; line: number }[]; endLine: number } {
  const tokens: { text: string; line: number }[] = [];
  let cur = "";
  let curLine = startLine;
  let depth = 0;
  let q: string | null = null;
  for (let li = startLine; li < lines.length; li++) {
    const line = stripComment(lines[li]);
    for (let ci = li === startLine ? startCol : 0; ci < line.length; ci++) {
      const c = line[ci];
      if (q) {
        cur += c;
        if (c === q) q = null;
        continue;
      }
      if (c === '"' || c === "'") {
        if (!cur.trim()) curLine = li;
        q = c;
        cur += c;
        continue;
      }
      if (c === "[" || c === "{") {
        depth++;
        if (depth === 1 && c === "[") continue;
      }
      if (c === "]" || c === "}") {
        depth--;
        if (depth === 0) {
          if (cur.trim()) tokens.push({ text: cur.trim(), line: curLine });
          return { tokens, endLine: li };
        }
      }
      if (c === "," && depth === 1) {
        if (cur.trim()) tokens.push({ text: cur.trim(), line: curLine });
        cur = "";
        continue;
      }
      if (!cur.trim() && !/\s/.test(c)) curLine = li;
      cur += c;
    }
    cur += " ";
  }
  if (cur.trim()) tokens.push({ text: cur.trim(), line: curLine });
  return { tokens, endLine: lines.length - 1 };
}

function longEntryLoopback(text: string): boolean {
  const m = text.match(/["']?host_ip["']?\s*:\s*([^,}\s]+)/);
  return !!m && isLoopbackHostOrDefault(m[1]);
}

export interface ScanOptions {
  /**
   * Fail closed: report every construct the line scanner cannot classify (JSON
   * or flow-map documents that are not valid JSON, `ports` keys mid-line, `?`
   * complex keys, block scalars and unrecognised values under `ports:`,
   * interpolated `network_mode`) as an exposed `unknown` entry. Use for real
   * compose files; off for source files, where `ports:` is often a TS field.
   */
  strict?: boolean;
}

const LONG_KEY = /^["']?(target|published|host_ip|protocol|mode|name|app_protocol)["']?\s*:/;
const HOST_IP_LINE = /^["']?host_ip["']?\s*:\s*(\S+)\s*$/;
/** A key or list item whose value is a block scalar (`|`, `>-`, `|+2`, ...). */
const BLOCK_SCALAR = /(:|^\s*-)\s+(![^\s]*\s+)?[|>][-+0-9]*\s*$/;
const TAG = /^![^\s]*\s*/;

/** Compose JSON (also valid YAML, so a `.yml` may hold it): classify via JSON.parse. */
function scanComposeJsonDoc(text: string, lines: string[]): ComposePortEntry[] | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  const entries: ComposePortEntry[] = [];
  const lineOf = (needle: string) => Math.max(1, lines.findIndex((l) => l.includes(needle)) + 1);
  const services = (doc as { services?: unknown })?.services;
  if (!services || typeof services !== "object") return entries;
  for (const [name, svc] of Object.entries(services as Record<string, { ports?: unknown; network_mode?: unknown }>)) {
    if (!svc || typeof svc !== "object") continue;
    if (svc.network_mode !== undefined && (typeof svc.network_mode !== "string" || svc.network_mode === "host" || svc.network_mode.includes("$"))) {
      entries.push({ line: lineOf('"network_mode"'), kind: "network-host", raw: `${name}: network_mode ${JSON.stringify(svc.network_mode)}`, loopback: false });
    }
    if (svc.ports === undefined) continue;
    if (!Array.isArray(svc.ports)) {
      entries.push({ line: lineOf('"ports"'), kind: "unknown", raw: `${name}: ports ${JSON.stringify(svc.ports)}`, loopback: false });
      continue;
    }
    for (const p of svc.ports) {
      if (typeof p === "string") {
        const raw = JSON.stringify(p);
        const sm = parseShortPortMapping(p);
        entries.push({ line: lineOf(raw), kind: "short", raw, loopback: isLoopbackMapping(p), service: name, containerPort: sm?.containerPort, protocol: sm ? sm.proto.slice(1) || "tcp" : undefined });
      } else if (p && typeof p === "object") {
        const hostIp = (p as { host_ip?: unknown }).host_ip;
        entries.push({
          line: lineOf('"ports"'),
          kind: "long",
          raw: JSON.stringify(p),
          loopback: typeof hostIp === "string" && isLoopbackHostOrDefault(hostIp),
          service: name,
          containerPort: (p as { target?: unknown }).target === undefined ? undefined : String((p as { target?: unknown }).target),
          protocol: String((p as { protocol?: unknown }).protocol ?? "tcp"),
        });
      } else {
        entries.push({ line: lineOf('"ports"'), kind: "unknown", raw: `${name}: ${JSON.stringify(p)}`, loopback: false });
      }
    }
  }
  return entries;
}

/**
 * Every port publication in a compose document (or compose YAML embedded in a
 * template string): block lists, single- and multi-line flow sequences, long
 * syntax (bounded to its own list item, quoted keys, `-` alone on its line),
 * tags (`!override`), `ports: *alias` / `- *alias` anchors, compose JSON, and
 * `network_mode: host` (which publishes every container port on the host).
 * Block-scalar content (`command: |`) is text, never a publication.
 */
export function scanComposePorts(text: string, opts: ScanOptions = {}): ComposePortEntry[] {
  const strict = opts.strict === true;
  const lines = text.split("\n");
  const entries: ComposePortEntry[] = [];
  const seen = new Set<string>();
  const services = servicePerLine(lines);
  const push = (e: ComposePortEntry) => {
    e.service ??= services[e.line - 1];
    if (e.containerPort === undefined && e.kind === "short") {
      const sm = parseShortPortMapping(e.raw);
      e.containerPort = sm?.containerPort;
      if (sm) e.protocol ??= sm.proto ? sm.proto.slice(1) : "tcp";
    }
    if (e.kind === "long" && e.raw.startsWith("{")) e.protocol ??= e.raw.match(/["']?protocol["']?\s*:\s*["']?(\w+)/)?.[1] ?? "tcp";
    if (e.containerPort === undefined && e.kind === "long") e.containerPort = e.raw.match(/["']?target["']?\s*:\s*["']?(\d+)/)?.[1];
    const k = `${e.line}:${e.raw}`;
    if (!seen.has(k)) {
      seen.add(k);
      entries.push(e);
    }
  };
  const unknown = (i: number) => push({ line: i + 1, kind: "unknown", raw: lines[i].trim(), loopback: false });

  if (strict && /^\s*[{[]/.test(text)) {
    const json = scanComposeJsonDoc(text, lines);
    if (json) return json.sort((a, b) => a.line - b.line);
  }

  const findAnchor = (name: string): number =>
    lines.findIndex((l) => new RegExp(`&${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`).test(stripComment(l)));

  const shortEntry = (token: string, line: number) => {
    const raw = token.replace(/^&[\w.-]+\s+/, "").replace(TAG, "").replace(/^&[\w.-]+\s+/, "");
    if (/^\*[\w.-]+$/.test(raw)) {
      const a = findAnchor(raw.slice(1));
      const scalar = a >= 0 ? stripComment(lines[a]).match(new RegExp(`&${raw.slice(1)}\\s+(\\S.*?)\\s*$`)) : null;
      if (scalar) shortEntry(scalar[1], a);
      else push({ line: line + 1, kind: "short", raw, loopback: false });
      return;
    }
    if (raw.startsWith("{")) {
      push({ line: line + 1, kind: "long", raw, loopback: longEntryLoopback(raw) });
      return;
    }
    if (/^[|>][-+0-9]*$/.test(raw)) {
      push({ line: line + 1, kind: "unknown", raw, loopback: false });
      return;
    }
    push({ line: line + 1, kind: "short", raw, loopback: isLoopbackMapping(raw) });
  };

  const scanFlow = (li: number, col: number) => {
    for (const t of flowTokens(lines, li, col).tokens) shortEntry(t.text, t.line);
  };

  /** Long-syntax item whose first key is on line `keyIdx`; it spans until a line at <= `dashIndent`. */
  const longItem = (keyIdx: number, dashIndent: number) => {
    const keyLine = stripComment(lines[keyIdx]);
    const value = keyLine.replace(/^\s*-\s*/, "").trim();
    const keyCol = keyLine.indexOf(value);
    let hostIpLine: number | undefined;
    let loopback = false;
    const itemLines = [{ text: value, idx: keyIdx }];
    for (let k = keyIdx + 1; k < lines.length; k++) {
      const l = stripComment(lines[k]);
      if (!l.trim()) continue;
      if (indentOf(l) <= dashIndent) break;
      itemLines.push({ text: l.trim(), idx: k });
    }
    let containerPort: string | undefined;
    let protocol = "tcp";
    for (const it of itemLines) {
      const pr = it.text.match(/^["']?protocol["']?\s*:\s*["']?(\w+)["']?\s*$/);
      if (pr) protocol = pr[1];
      const t = it.text.match(/^["']?target["']?\s*:\s*["']?(\d+)["']?\s*$/);
      if (t) containerPort = t[1];
      const m = it.text.match(HOST_IP_LINE);
      if (m) {
        hostIpLine = it.idx + 1;
        loopback = isLoopbackHostOrDefault(m[1]);
      }
    }
    push({ line: keyIdx + 1, kind: "long", raw: lines[keyIdx].trim(), loopback, hostIpLine, keyIndent: keyCol, containerPort, protocol });
  };

  /** Block list whose parent key sits at `keyIndent`, starting after line `li`. */
  const scanBlock = (li: number, keyIndent: number) => {
    let itemIndent = -1;
    for (let j = li + 1; j < lines.length; j++) {
      const line = stripComment(lines[j]);
      if (!line.trim()) continue;
      const ind = indentOf(line);
      const isItem = /^\s*-(\s|$)/.test(line);
      if (ind < keyIndent || (ind === keyIndent && !isItem)) return;
      if (!isItem) continue;
      if (itemIndent === -1) itemIndent = ind;
      if (ind !== itemIndent) continue;
      const value = line.replace(/^\s*-\s*/, "").trim().replace(TAG, "");
      if (LONG_KEY.test(value)) {
        longItem(j, ind);
      } else if (value.startsWith("[")) {
        scanFlow(j, line.indexOf("["));
      } else if (value) {
        shortEntry(value, j);
      } else {
        // `-` alone: the item's value starts on the next deeper line.
        let k = j + 1;
        while (k < lines.length && !stripComment(lines[k]).trim()) k++;
        if (k >= lines.length || indentOf(stripComment(lines[k])) <= ind) continue; // null item
        const next = stripComment(lines[k]).trim();
        if (LONG_KEY.test(next)) longItem(k, ind);
        else if (next.startsWith("[")) scanFlow(k, stripComment(lines[k]).indexOf("["));
        else if (/^["']?[\w$[{]/.test(next) && !/^\S+\s*:\s/.test(next)) shortEntry(next, k);
        else unknown(k);
      }
    }
  };

  let blockScalarIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]);
    if (!line.trim()) continue;
    if (blockScalarIndent >= 0) {
      if (indentOf(line) > blockScalarIndent) continue;
      blockScalarIndent = -1;
    }
    const m = line.match(/^(\s*)(?:-\s+)?["']?ports["']?\s*:\s*(.*)$/);
    if (BLOCK_SCALAR.test(line)) {
      blockScalarIndent = indentOf(line);
      if (m && strict) unknown(i); // `ports: |` is not a list
      continue;
    }
    const nm = line.match(/^\s*(?:-\s+)?["']?network_mode["']?\s*:\s*(.*?)\s*$/);
    if (nm) {
      const v = nm[1].replace(/^["']|["']$/g, "");
      if (v === "host") push({ line: i + 1, kind: "network-host", raw: lines[i].trim(), loopback: false });
      else if (strict && /\$/.test(v)) unknown(i);
      continue;
    }
    if (strict && /^\s*\?(\s|$)/.test(line)) {
      unknown(i); // complex mapping key: cannot tell what it names
      continue;
    }
    if (!m) {
      // `ports` as a key anywhere else on the line (flow maps, JSON-ish YAML).
      // Quoted text (`command: ["sh", "-c", "echo ports: 1"]`) is a value, not a key.
      const unquoted = line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (q) => (/^["']ports["']$/.test(q) ? q : '""'));
      if (strict && /(^|[\s{,])["']?ports["']?\s*:/.test(unquoted)) unknown(i);
      continue;
    }
    const keyIndent = m[1].length;
    const rest = m[2]
      .replace(/^&[\w.-]+\s*/, "")
      .replace(TAG, "")
      .replace(/^&[\w.-]+\s*/, "")
      .trim();
    if (rest.startsWith("[")) {
      scanFlow(i, line.indexOf("[", line.indexOf("ports")));
    } else if (/^\*[\w.-]+$/.test(rest)) {
      const a = findAnchor(rest.slice(1));
      if (a < 0) {
        push({ line: i + 1, kind: "short", raw: rest, loopback: false });
        continue;
      }
      const al = stripComment(lines[a]);
      const flowAt = al.indexOf("[", al.indexOf("&"));
      if (flowAt >= 0) scanFlow(a, flowAt);
      else scanBlock(a, indentOf(al));
    } else if (rest === "") {
      scanBlock(i, keyIndent);
    } else if (/^["']?\$\{?\w/.test(rest)) {
      // `ports: ${PORTS}` — interpolated, cannot be proven loopback.
      push({ line: i + 1, kind: "short", raw: rest, loopback: false });
    } else if (strict) {
      unknown(i);
    }
    // Non-strict: anything else (`ports: number[]` in TS, `ports: {}` objects) is not compose.
  }
  return entries.sort((a, b) => a.line - b.line);
}

export interface PortChange {
  line: number;
  before: string;
  after: string;
}

export interface ComposeMigrationResult {
  text: string;
  changes: PortChange[];
  /** Entries that cannot be rewritten safely (network_mode: host, unparseable or unclassifiable values). */
  unfixable: ComposePortEntry[];
}

function loopbackToken(raw: string): string | null {
  const m = parseShortPortMapping(raw);
  if (!m) return null;
  const q = raw.startsWith("'") ? "'" : '"';
  return `${q}127.0.0.1:${m.hostPort ?? ""}:${m.containerPort}${m.proto}${q}`;
}

/**
 * Rewrite every non-loopback port publication to 127.0.0.1, touching ONLY those
 * tokens (long syntax gets `host_ip: 127.0.0.1` set or inserted). Everything
 * else stays byte-identical; an already-loopback document is returned unchanged.
 */
export function migrateComposePorts(text: string): ComposeMigrationResult {
  const lines = text.split("\n");
  const changes: PortChange[] = [];
  const unfixable: ComposePortEntry[] = [];
  const inserts: { after: number; text: string }[] = [];
  const cursor = new Map<number, number>();

  for (const e of scanComposePorts(text, { strict: true })) {
    if (e.loopback) continue;
    const idx = e.line - 1;
    if (e.kind === "network-host" || e.kind === "unknown") {
      unfixable.push(e);
      continue;
    }
    if (e.kind === "long") {
      if (e.raw.startsWith("{")) {
        unfixable.push(e);
        continue;
      }
      if (e.hostIpLine) {
        const hi = e.hostIpLine - 1;
        const before = lines[hi];
        lines[hi] = before.replace(/(["']?host_ip["']?\s*:\s*)[^\s#]+/, "$1127.0.0.1");
        changes.push({ line: e.hostIpLine, before, after: lines[hi] });
      } else {
        // Keep the file's line endings: a CRLF file gets a CRLF line.
        const eol = lines[idx].endsWith("\r") ? "\r" : "";
        const ins = `${" ".repeat(e.keyIndent ?? 0)}host_ip: 127.0.0.1${eol}`;
        inserts.push({ after: idx, text: ins });
        changes.push({ line: e.line, before: lines[idx], after: `${lines[idx]}\n${ins}` });
      }
      continue;
    }
    const token = loopbackToken(e.raw);
    const from = cursor.get(idx) ?? 0;
    const at = lines[idx].indexOf(e.raw, from);
    if (!token || at < 0) {
      unfixable.push(e);
      continue;
    }
    const before = lines[idx];
    lines[idx] = before.slice(0, at) + token + before.slice(at + e.raw.length);
    cursor.set(idx, at + token.length);
    const existing = changes.find((c) => c.line === e.line && !c.after.includes("\n"));
    if (existing) existing.after = lines[idx];
    else changes.push({ line: e.line, before, after: lines[idx] });
  }
  for (const ins of inserts.sort((a, b) => b.after - a.after)) lines.splice(ins.after + 1, 0, ins.text);
  return { text: changes.length ? lines.join("\n") : text, changes, unfixable };
}
