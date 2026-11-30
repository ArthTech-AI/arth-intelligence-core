/**
 * check-local-only-binds.ts
 *
 * Guard: nothing we ship may expose a user's machine to the LAN. Auth is off by
 * default (AUTH_ENABLED unset) and the admin export is open while
 * ARTH_ADMIN_TOKEN is unset, so a 0.0.0.0 publish hands the LAN the dashboard,
 * ingested prompts and the admin export.
 *
 * Scans every git-tracked file that can publish a port or bind a server:
 *   1. Host port publications — compose `ports:` (block, single/multi-line flow,
 *      long syntax, anchors), `network_mode: host`, compose JSON, the compose
 *      YAML embedded in CLI template strings, and `docker run` flags in docs,
 *      scripts and args arrays (`-p`, `-pX`, `--publish`, `-P`, `--publish-all`,
 *      `--network host`). Each publication must be `127.0.0.1:<host>:<container>`.
 *   2. Host-side server binds — `serve({...})` needs `hostname` with an explicit
 *      loopback default (`||`, never `??`, for env reads: "" must stay loopback),
 *      `.listen(` needs a loopback host, and every `next dev|start` command needs
 *      `-H`/`--hostname` with a loopback value in the same command.
 *   3. Explicit non-loopback host settings (0.0.0.0, `::`, LAN IPs) outside the
 *      in-container allowlist, including `.env*` files and Dockerfile `ENV`.
 *
 * Compose parsing is line-based (packages/shared/src/local-only.ts): no YAML
 * parser is a direct dependency of this repo, and none is added for the guard.
 *
 * Usage: pnpm binds:check   (exit 1 + hit list on any violation)
 * Unit-tested by packages/engine/src/__tests__/local-only-binds.test.ts.
 */

import { readFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";

// Relative import: the repo root has no node_modules/@arth/* link, and this
// script runs outside any package. Same helpers the CLI migration uses.
import {
  isLoopbackHost,
  isLoopbackMapping,
  scanComposePorts,
} from "../packages/shared/src/local-only.js";

export { isLoopbackMapping };

const __filename = fileURLToPath(import.meta.url);
export const REPO_ROOT = join(dirname(__filename), "..");

export interface Hit {
  file: string;
  line: number;
  rule: "port-mapping" | "server-bind" | "wildcard-bind";
  text: string;
}

/**
 * Files exempt from the guard, each with the reason. Keep this list short and
 * justified — every entry is a place the LAN could otherwise be exposed.
 */
export const ALLOWLIST: ReadonlyArray<{ match: (file: string, content: string) => boolean; reason: string }> = [
  {
    // The exemption holds ONLY while every job runs on GitHub-hosted runners. A
    // `runs-on: self-hosted` (or a self-hosted label array) runs on a real
    // machine, so that workflow is scanned like any other file.
    match: (f, content) => f.startsWith(".github/workflows/") && !/runs-on:.*self-hosted/.test(content),
    reason: "CI service containers run on ephemeral GitHub-hosted runners, never on a user's machine.",
  },
  {
    match: (f) => f === "scripts/check-local-only-binds.ts" || f.endsWith("__tests__/local-only-binds.test.ts"),
    reason: "The guard itself and its fixtures contain the forbidden patterns on purpose.",
  },
];

/**
 * Wildcard binds that are allowed because they are IN-CONTAINER only: the
 * container must listen on 0.0.0.0 for Docker's port forward and the arth_shared
 * network to reach it. Host exposure is decided by the compose port mapping,
 * which rule 1 forces to 127.0.0.1.
 */
export const WILDCARD_ALLOWLIST: ReadonlyArray<{ file: string; pattern: RegExp; reason: string }> = [
  {
    file: "Dockerfile",
    pattern: /^ENV ENGINE_HOST(=|\s+)0\.0\.0\.0$/,
    reason: "In-container engine bind; host mapping is 127.0.0.1-scoped.",
  },
  {
    file: "docker-entrypoint.sh",
    pattern: /^npx next start -H 0\.0\.0\.0 --port 3000 &$/,
    reason: "In-container dashboard bind (image entrypoint only); host mapping is 127.0.0.1-scoped.",
  },
];

/** Files that can publish a port or start a server. */
export function isScannable(file: string): boolean {
  const name = basename(file);
  if (/(^|\/)(node_modules|dist|\.next|\.turbo|coverage)\//.test(file)) return false;
  if (/^(docker-)?compose[\w.-]*\.(ya?ml|json)$/.test(name)) return true;
  if (/^Dockerfile/.test(name) || name === "docker-entrypoint.sh") return true;
  if (name === "package.json") return true;
  if (/^\.env(\..+)?$/.test(name)) return true;
  if (/\.(md|sh|ya?ml|mk)$/.test(name)) return true;
  // Process files that start servers or containers.
  if (/^Procfile(\.\w+)?$/.test(name) || /^(GNU)?[Mm]akefile$/.test(name)) return true;
  // Source that may start servers or embed compose templates. Test files are
  // excluded: they bind ephemeral ports inside the test process.
  if (/\.(ts|tsx|js|mjs|cjs)$/.test(name) && !/(\.test|\.spec)\.(ts|tsx|js)$/.test(name) && !file.includes("__tests__/")) {
    return true;
  }
  return false;
}

const isCodeFile = (f: string) => /\.(ts|tsx|js|mjs|cjs)$/.test(f);
const isCommentLine = (t: string) => /^(\/\/|\*|\/\*|#)/.test(t);

/** Rule 1a: compose YAML (files and template strings) via the shared scanner. */
export function scanPortMappings(file: string, content: string): Hit[] {
  const lines = content.split("\n");
  // Real YAML fails closed on anything the line scanner cannot classify; source
  // and Markdown only embed compose snippets, where `ports:` is often a TS field.
  return scanComposePorts(content, { strict: /\.ya?ml$/.test(file) })
    .filter((e) => !e.loopback)
    .map((e) => ({ file, line: e.line, rule: "port-mapping" as const, text: (lines[e.line - 1] ?? e.raw).trim() }));
}

/** Rule 1b: compose JSON (`docker compose -f compose.json`). */
export function scanComposeJson(file: string, content: string): Hit[] {
  let doc: { services?: Record<string, { ports?: unknown[]; network_mode?: string }> };
  try {
    doc = JSON.parse(content) as typeof doc;
  } catch {
    return [{ file, line: 1, rule: "port-mapping", text: "unparseable compose JSON" }];
  }
  const hits: Hit[] = [];
  const lines = content.split("\n");
  const lineOf = (needle: string) => Math.max(1, lines.findIndex((l) => l.includes(needle)) + 1);
  for (const [name, svc] of Object.entries(doc.services ?? {})) {
    if (svc.network_mode === "host") hits.push({ file, line: lineOf('"network_mode"'), rule: "port-mapping", text: `${name}: network_mode host` });
    for (const p of svc.ports ?? []) {
      const ok =
        typeof p === "string"
          ? isLoopbackMapping(p)
          : typeof p === "number"
            ? false
            : isLoopbackHost(String((p as { host_ip?: unknown }).host_ip ?? ""));
      if (!ok) hits.push({ file, line: lineOf(typeof p === "string" ? p : '"ports"'), rule: "port-mapping", text: `${name}: ${JSON.stringify(p)}` });
    }
  }
  return hits;
}

/** Read one shell word starting at `i` (handles quotes and `$VAR`/`${..}` concatenation). */
function shellWord(s: string, i: number): string {
  let out = "";
  while (i < s.length && !/[\s;&|)]/.test(s[i])) {
    const c = s[i];
    if (c === '"' || c === "'") {
      const end = s.indexOf(c, i + 1);
      if (end < 0) return out + s.slice(i + 1);
      out += s.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (c === "\\" && i + 1 < s.length) {
      if (s[i + 1] === "\n" || i + 1 === s.length - 1) break;
      out += s[i + 1];
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Container CLIs that take docker-style `-p` publish flags. */
const CONTAINER_CLI = String.raw`(?:docker|podman|nerdctl)`;
/** `run|create` (also `container run`, `compose run`, `docker-compose run`). */
const RUN_CMD = new RegExp(String.raw`\b${CONTAINER_CLI}(?:\s+compose|-compose)?\s+(?:container\s+)?(?:run|create)\b`);
/** Swarm services publish through the ingress mesh on every interface: no loopback form exists. */
const SERVICE_CMD = new RegExp(String.raw`\b${CONTAINER_CLI}\s+service\s+(?:create|update)\b`);

/** Rule 1c: `docker|podman|nerdctl run|create|compose run|service create` publications in docs, scripts and args arrays. */
export function scanDockerRunPublish(file: string, content: string): Hit[] {
  const hits: Hit[] = [];
  const lines = content.split("\n");
  let inDocker = false;
  let inService = false;
  lines.forEach((raw, i) => {
    const prevContinues = i > 0 && /\\\s*$/.test(lines[i - 1]);
    if (RUN_CMD.test(raw) || SERVICE_CMD.test(raw)) {
      inDocker = true;
      inService = SERVICE_CMD.test(raw);
    } else if (!prevContinues) inDocker = inService = false;
    const flag = (text = raw.trim()) => hits.push({ file, line: i + 1, rule: "port-mapping", text });

    if (inDocker && !isCommentLine(raw.trim())) {
      // -p VALUE | -pVALUE | -p=VALUE | --publish VALUE | --publish=VALUE
      for (const m of raw.matchAll(/(?:^|\s)(-p|--publish)(?=[\s="'\d$\[])(=|\s+)?/g)) {
        const value = shellWord(raw, (m.index ?? 0) + m[0].length);
        if (inService || !isLoopbackMapping(value)) flag();
      }
      if (/(?:^|\s)(-P|--publish-all)(?=\s|$|\\)/.test(raw)) flag();
      if (/(?:^|\s)--(network|net)(=|\s+)["']?host["']?(?=\s|$|\\)/.test(raw)) flag();
    }

    // Args arrays in code: spawn("docker", ["run", "-p", "3000:3000", ...]). Only
    // docker-shaped arrays: `-p` is also a port flag for next/vite/etc.
    if (isCodeFile(file) && !isCommentLine(raw.trim()) && /docker|podman|nerdctl|["'`](run|create)["'`]/.test(raw)) {
      for (const m of raw.matchAll(/["'`](-p|--publish)["'`]\s*,\s*["'`]([^"'`]+)["'`]/g)) {
        if (!isLoopbackMapping(m[2])) flag();
      }
      for (const m of raw.matchAll(/["'`](?:-p|--publish)=?([^"'`\s]+)["'`]/g)) {
        if (/\d/.test(m[1]) && !isLoopbackMapping(m[1].replace(/^=/, ""))) flag();
      }
      if (/["'`](-P|--publish-all)["'`]/.test(raw)) flag();
      if (/["'`]--(network|net)["'`]\s*,\s*["'`]host["'`]|["'`]--(network|net)=host["'`]/.test(raw)) flag();
    }
  });
  return hits;
}

/**
 * A host expression is loopback if it is a loopback literal, a shell
 * `${VAR:-127.0.0.1}` default, an `||` fallback to a loopback literal, or an
 * identifier declared as one of those. `process.env.X ?? "127.0.0.1"` is
 * REJECTED: `??` keeps ENGINE_HOST="" and @hono/node-server then binds `::`.
 */
export function hasLoopbackDefault(expr: string, content: string, depth = 0): boolean {
  const e = expr.trim();
  const lit = (s: string) => {
    const m = s.trim().match(/^["'`]([^"'`]*)["'`]$/);
    return m ? isLoopbackHost(m[1]) : false;
  };
  if (lit(e) || isLoopbackHost(e)) return true;
  const shellDefault = e.match(/^["']?\$\{\w+:-([^}]*)\}["']?$/);
  if (shellDefault) return isLoopbackHost(shellDefault[1]);
  if (/\?\?/.test(e)) return false;
  const fallback = e.match(/\|\|\s*(["'`][^"'`]+["'`])\s*$/);
  if (fallback) return lit(fallback[1]);
  if (/^[A-Za-z_$][\w$]*$/.test(e) && depth < 3) {
    const decl = content.match(new RegExp(`(?:const|let|var)\\s+${e}\\s*(?::[^=]+)?=\\s*([^;\\n]+)`));
    if (decl && decl[1].trim() !== e) return hasLoopbackDefault(decl[1].trim(), content, depth + 1);
  }
  return false;
}

/** The value following `-H` / `--hostname` in a command segment, or null. */
function hostFlagValue(segment: string): string | null {
  // CLI form: -H 127.0.0.1 | -H=127.0.0.1 | --hostname "x"
  const cli = segment.match(/(?:^|[\s"'`])(?:-H|--hostname)(?:=|\s+)(?!["'`]\s*,)(["'`]?)(\$\{[^}]*\}|[^\s"'`,\]]+)\1/);
  if (cli) return cli[2];
  // Args-array form: "-H", "127.0.0.1"  |  "-H", dashboardHost
  const arr = segment.match(/["'`](?:-H|--hostname)["'`]\s*,\s*(["'`][^"'`]*["'`]|[A-Za-z_$][\w$.]*)/);
  return arr ? arr[1] : null;
}

/** Rule 2: host-side server binds. */
export function scanServerBinds(file: string, content: string): Hit[] {
  const hits: Hit[] = [];
  const lines = content.split("\n");
  const isCode = isCodeFile(file);
  const isMd = /\.md$/.test(file);
  let inFence = false;

  lines.forEach((raw, i) => {
    const trimmed = raw.trim();
    if (isMd && /^```/.test(trimmed)) {
      inFence = !inFence;
      return;
    }
    if (isCommentLine(trimmed) && !(isMd && inFence)) return;
    // Process matching / log text mention `next dev` without running it.
    if (/\b(pgrep|pkill|killall)\b|console\.\w+\(|chalk\./.test(raw)) return;

    // In Markdown only commands count: fenced blocks, and inline code spans that
    // are more than the bare process name (`next dev` alone names the process).
    const haystacks = isMd
      ? inFence
        ? [raw]
        : [...raw.matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter((c) => !/^next\s+(dev|start)$/.test(c.trim()))
      : [raw];

    for (const text of haystacks) {
      const starts = [
        // `next dev`, `npx next start`, `npx -y next@14 start`
        ...text.matchAll(/\bnext(?:@[\w.^~-]+)?\s+(dev|start)\b/g),
        ...text.matchAll(/["'`]next(?:@[\w.^~-]+)?["'`]\s*,\s*\[?\s*["'`](dev|start)["'`]/g),
      ];
      for (const m of starts) {
        // The command segment: up to a shell separator or the end of an args array.
        const rest = text.slice(m.index ?? 0);
        const seg = rest.split(/&&|\|\||;|\s\|\s|\]/)[0];
        const value = hostFlagValue(seg);
        const ok = value !== null && (isLoopbackHost(value) || hasLoopbackDefault(value, content));
        if (!ok && !isWildcardAllowlisted(file, trimmed)) {
          hits.push({ file, line: i + 1, rule: "server-bind", text: trimmed });
        }
      }

      // `node server.js` / `node .next/standalone/server.js`: Next's standalone
      // server binds HOSTNAME, which defaults to every interface. Needs a
      // loopback HOSTNAME in the same command.
      for (const m of text.matchAll(/\bnode\s+(?:[\w./-]*\/)?server\.js\b/g)) {
        const before = text.slice(0, m.index ?? 0).split(/&&|\|\||;|\s\|\s/).pop() ?? "";
        const host = before.match(/\bHOSTNAME=["']?([^\s"']+)/);
        if (!(host && (isLoopbackHost(host[1]) || hasLoopbackDefault(host[1], content))) && !isWildcardAllowlisted(file, trimmed)) {
          hits.push({ file, line: i + 1, rule: "server-bind", text: trimmed });
        }
      }
    }

    if (!isCode) return;

    // ws: new WebSocketServer({ port }) binds every interface unless `host` is
    // loopback. `server:` / `noServer: true` attach to a server checked separately.
    if (/\bnew\s+(?:WebSocket\.)?(?:WebSocketServer|Server)\(\s*\{/.test(raw) && /WebSocket/.test(raw)) {
      const call = lines.slice(i, i + 6).join(" ");
      const objText = call.slice(call.indexOf("{"), call.indexOf("}", call.indexOf("{")) + 1);
      const host = objText.match(/\bhost\s*:\s*([^,}]+)/);
      const attached = /\bserver\s*[:,}]|\bnoServer\s*:\s*true/.test(objText);
      if (!attached && (!host || !hasLoopbackDefault(host[1].trim(), content))) {
        hits.push({ file, line: i + 1, rule: "server-bind", text: trimmed });
      }
    }

    // @hono/node-server serve({ ... }) — needs hostname with a loopback default
    if (/\bserve\(\s*\{/.test(raw)) {
      const call = lines.slice(i, i + 4).join(" ");
      const start = call.indexOf("serve(");
      const objText = call.slice(start, call.indexOf("}", start) + 1);
      const host = objText.match(/hostname\s*:\s*([^,}]+)/);
      if (!host || !hasLoopbackDefault(host[1].trim(), content)) {
        hits.push({ file, line: i + 1, rule: "server-bind", text: trimmed });
      }
    }

    // http/net server.listen(port[, host][, cb]) — needs an explicit loopback host
    const listen = raw.match(/\.listen\(\s*([^,)]+)(?:,\s*([^,)]+))?/);
    if (listen && !/\.listen\(\s*\)/.test(raw)) {
      const hostArg = listen[2]?.trim();
      const objHost = /\.listen\(\s*\{[^}]*host\s*:\s*([^,}]+)/.exec(raw)?.[1]?.trim();
      const candidate = objHost ?? hostArg;
      if (!candidate || /^(\(|function|async|\w+\s*=>)/.test(candidate) || !hasLoopbackDefault(candidate, content)) {
        hits.push({ file, line: i + 1, rule: "server-bind", text: trimmed });
      }
    }
  });
  return hits;
}

function isWildcardAllowlisted(file: string, trimmedLine: string): boolean {
  return WILDCARD_ALLOWLIST.some((a) => a.file === file && a.pattern.test(trimmedLine));
}

/** Rule 3: explicit non-loopback host settings outside the allowlist. */
export function scanWildcardBinds(file: string, content: string): Hit[] {
  const hits: Hit[] = [];
  content.split("\n").forEach((raw, i) => {
    const trimmed = raw.trim();
    if (isCommentLine(trimmed)) return;
    const flag = () => {
      if (!isWildcardAllowlisted(file, trimmed)) hits.push({ file, line: i + 1, rule: "wildcard-bind", text: trimmed });
    };
    // Our opt-in variables: any explicit non-loopback value, as `NAME=v`, YAML
    // `NAME: v` or Dockerfile `ENV NAME v`. `${NAME:-default}` is judged by its default.
    const assign =
      trimmed.match(/^ENV\s+(ENGINE_HOST|ARTH_DASHBOARD_HOST)(?:=|\s+)["']?([^\s"']*)/) ??
      raw.match(/(?<![\w${.])(ENGINE_HOST|ARTH_DASHBOARD_HOST)\s*[=:](?!-)\s*["']?([^\s"'#,;)]*)/);
    if (assign) {
      const v = assign[2];
      const shellDefault = v.match(/^\$\{\w+:-([^}]*)\}$/);
      const value = shellDefault ? shellDefault[1] : v;
      const interpolated = !shellDefault && /^\$/.test(value);
      if (value && !interpolated && !isLoopbackHost(value)) {
        flag();
        return;
      }
    }
    const generic =
      /\b(HOSTNAME|HOST)\s*[=:]\s*["']?(0\.0\.0\.0|::)["']?/.test(raw) ||
      /\b(hostname|host)\s*:\s*["'](0\.0\.0\.0|::)["']/.test(raw) ||
      /(-H|--hostname|--host)(?:[\s=]+|["']\s*,\s*)["']?(0\.0\.0\.0|::)(?![\w.])/.test(raw) ||
      /(-H|--hostname)[\s=]+["']?\$\{\w+:-(0\.0\.0\.0|::)\}/.test(raw);
    if (generic) flag();
  });
  return hits;
}

export function scanFile(file: string, content: string): Hit[] {
  if (ALLOWLIST.some((a) => a.match(file, content))) return [];
  const isYamlish = /\.ya?ml$/.test(file) || isCodeFile(file) || /\.md$/.test(file);
  const isComposeJson = /(^|\/)(docker-)?compose[\w.-]*\.json$/.test(file);
  const hits = [
    ...(isYamlish ? scanPortMappings(file, content) : []),
    ...(isComposeJson ? scanComposeJson(file, content) : []),
    ...scanDockerRunPublish(file, content),
    ...scanServerBinds(file, content),
    ...scanWildcardBinds(file, content),
  ];
  const seen = new Set<string>();
  return hits.filter((h) => {
    const k = `${h.line}:${h.rule}:${h.text}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function listTrackedFiles(root: string = REPO_ROOT): string[] {
  return execSync("git ls-files", { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\n")
    .filter(Boolean);
}

export function scanRepo(root: string = REPO_ROOT): Hit[] {
  const hits: Hit[] = [];
  for (const file of listTrackedFiles(root).filter(isScannable)) {
    let content: string;
    try {
      content = readFileSync(join(root, file), "utf8");
    } catch {
      continue; // deleted in the working tree
    }
    hits.push(...scanFile(file, content));
  }
  return hits;
}

export function formatHits(hits: Hit[]): string {
  return hits.map((h) => `  ${h.file}:${h.line} [${h.rule}] ${h.text}`).join("\n");
}

const _isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (_isMain) {
  const hits = scanRepo();
  if (hits.length === 0) {
    console.log("Local-only bind check PASSED: every host port mapping and server bind is loopback-scoped.");
    process.exit(0);
  }
  console.error(`Local-only bind check FAILED: ${hits.length} LAN-exposing bind(s):\n${formatHits(hits)}`);
  console.error(
    "\nPrefix host port mappings with 127.0.0.1: and give host-side servers an explicit loopback default " +
      "(see scripts/check-local-only-binds.ts for the allowlist)."
  );
  process.exit(1);
}
