import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import chalk from "chalk";
import {
  LAN_NOT_SUPPORTED,
  isLoopbackHost,
  migrateComposePorts,
  scanComposePorts,
  type ComposePortEntry,
  type PortChange,
} from "@arth/shared";

/**
 * Installs created before the local-only change publish the stack on every
 * interface ("4319:4319"), and Watchtower keeps pulling new images under that
 * old mapping. These helpers migrate (otel-setup, cloud-setup) or warn about
 * (start/status) an installed ~/.arthai compose file.
 *
 * The line-based rewrite is never trusted on its own: every rewritten file is
 * validated by `docker compose config` (the parser that will actually run it)
 * before it replaces the original, and the final file set is checked for any
 * publication still on a non-loopback interface. Anything we cannot prove
 * safe fails closed: the original stays untouched and the caller stops.
 */

/** The compose files `arth otel-setup` / `arth cloud-setup` install (resolved at call time). */
export function installedComposeFiles(home: string = os.homedir()): string[] {
  const dir = path.join(home, ".arthai");
  return [path.join(dir, "docker-compose.yml"), path.join(dir, "docker-compose.override.yml")];
}

/** The subset of `docker compose config --format json` these checks read. */
export interface ComposeConfigJson {
  services?: Record<string, ComposeServiceJson>;
  /** Top-level named volumes (a `local` driver with driver_opts.device is a bind in disguise). */
  volumes?: Record<string, { driver_opts?: Record<string, string> } | null>;
  networks?: Record<string, { name?: string; driver?: string; external?: boolean; driver_opts?: Record<string, unknown> } | null>;
  /** Top-level secrets / configs: a `file:` source is a host path bind-mounted into the service. */
  secrets?: Record<string, { file?: string } | null>;
  configs?: Record<string, { file?: string } | null>;
}

export interface ComposeServiceJson {
  container_name?: string;
  networks?: Record<string, unknown>;
  network_mode?: string;
  environment?: Record<string, string | null>;
  ports?: { host_ip?: string; published?: string | number; target?: number; protocol?: string }[];
  volumes?: (string | { type?: string; source?: string; target?: string })[];
  volumes_from?: string[];
  secrets?: (string | { source?: string })[];
  configs?: (string | { source?: string })[];
  privileged?: boolean;
  pid?: string;
  ipc?: string;
  cap_add?: string[];
  devices?: unknown[];
}

export type ComposeConfigResult = { ok: true; json: ComposeConfigJson } | { ok: false; error: string };
/** Loads + validates a compose file set (injectable so tests need no Docker). */
export type ComposeConfigRunner = (files: string[], projectDir: string) => ComposeConfigResult;

/** `docker compose --profile '*' -f … config --format json`: validates exactly like `config -q`, and returns the resolved model of every service, profiled ones included. */
export const dockerComposeConfig: ComposeConfigRunner = (files, projectDir) => {
  try {
    const out = execFileSync(
      "docker",
      // `--profile '*'`: a service behind `profiles:` is dropped from `config`
      // otherwise, so the checks would never see it (a later `--profile x up`
      // would start it). The start command itself stays without it.
      ["compose", "--project-directory", projectDir, "--profile", "*", ...files.flatMap((f) => ["-f", f]), "config", "--format", "json"],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
    );
    return { ok: true, json: JSON.parse(out) as ComposeConfigJson };
  } catch (err) {
    const e = err as { stderr?: string | Buffer; message?: string };
    const msg = String(e.stderr ?? "").trim() || String(e.message ?? err);
    return { ok: false, error: msg.split("\n").filter(Boolean).slice(-1)[0] ?? msg };
  }
};

export interface ComposeExposure {
  service: string;
  detail: string;
  /** Container port, when the exposure is a port publication (not network_mode: host). */
  target?: number;
  protocol?: string;
}

/** Publications on a non-loopback host interface in a resolved compose model. */
export function resolvedExposure(json: ComposeConfigJson): ComposeExposure[] {
  const out: ComposeExposure[] = [];
  for (const [service, svc] of Object.entries(json.services ?? {})) {
    if (svc.network_mode === "host") out.push({ service, detail: "network_mode: host" });
    for (const p of svc.ports ?? []) {
      if (p.host_ip && isLoopbackHost(p.host_ip)) continue;
      // An entry without `published` still gets an ephemeral host port on host_ip.
      const published = p.published === undefined || p.published === "" ? "(ephemeral)" : p.published;
      const protocol = p.protocol ?? "tcp";
      const proto = protocol === "tcp" ? "" : `/${protocol}`;
      out.push({ service, detail: `${p.host_ip ?? "*"}:${published}->${p.target}${proto}`, target: p.target, protocol });
    }
  }
  return out;
}

/** Owner decision 2026-11-29: no LAN opt-in at launch. Printed whenever exposure is migrated or refused. */
export { LAN_NOT_SUPPORTED };

/**
 * The former opt-in (AUTH_ENABLED=true + a non-empty ARTH_ADMIN_TOKEN on a
 * service). It keeps NOTHING any more; it is detected only so the migration
 * can say why a deliberately exposed install was rewritten. The token is only
 * tested for presence, never printed.
 */
export function hadLanOptIn(json: ComposeConfigJson): boolean {
  return Object.values(json.services ?? {}).some((svc) => {
    const env = svc.environment ?? {};
    return env.AUTH_ENABLED === "true" && typeof env.ARTH_ADMIN_TOKEN === "string" && env.ARTH_ADMIN_TOKEN.trim() !== "";
  });
}

/** An existing network as `docker network inspect` reports it. `options: null` = could not be read. */
export interface NetworkInfo {
  driver: string;
  options: Record<string, unknown> | null;
}

/** Reads an existing network (`docker network inspect`); null when it does not exist or cannot be read. */
export type NetworkInspector = (name: string) => NetworkInfo | null;

export const dockerNetworkInspect: NetworkInspector = (name) => {
  let out: string;
  try {
    out = execFileSync("docker", ["network", "inspect", "--format", "{{json .Driver}}\t{{json .Options}}", name], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
  } catch {
    return null;
  }
  const [d, o] = out.trim().split("\t");
  let driver: unknown;
  try {
    driver = JSON.parse(d);
  } catch {
    return null;
  }
  if (typeof driver !== "string" || !driver) return null;
  let options: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(o ?? "");
    // `null` is how Docker prints "no options"; anything else that is not an object is unreadable.
    if (parsed === null) options = {};
    else if (typeof parsed === "object" && !Array.isArray(parsed)) options = parsed as Record<string, unknown>;
  } catch {
    options = null;
  }
  return { driver, options };
};

/**
 * R2 option allow-list (bridge and overlay alike): keys that never route to
 * the LAN. Not `com.docker.network.bridge.name`: on Linux it can attach to an
 * existing host bridge that is enslaved to the LAN NIC.
 */
const ALLOWED_OPTION_KEYS = new Set([
  "com.docker.network.driver.mtu",
  "com.docker.network.bridge.enable_icc",
  "com.docker.network.bridge.enable_ip_masquerade",
]);

/**
 * R2: a network's options must be allow-listed. gateway_mode_ipv4/ipv6 only
 * "nat" (routed / nat-unprotected can expose container ports to the LAN on a
 * Linux engine), host_binding_ipv4 only a loopback value, overlay may also
 * carry Swarm's vxlanid_list, any other key is refused, and options that could
 * not be read are refused.
 */
export function networkOptionsRefusal(options: Record<string, unknown> | null | undefined, driver = "bridge"): string | null {
  if (options === null) return "options unreadable";
  for (const [key, raw] of Object.entries(options ?? {})) {
    const value = String(raw);
    if (ALLOWED_OPTION_KEYS.has(key)) continue;
    // Swarm assigns VXLAN ids to every overlay: harmless, overlay only.
    // `encrypted` stays refused (not shown harmless here; fail closed).
    if (driver === "overlay" && key === "com.docker.network.driver.overlay.vxlanid_list") continue;
    if (key === "com.docker.network.bridge.gateway_mode_ipv4" || key === "com.docker.network.bridge.gateway_mode_ipv6") {
      if (value === "nat") continue;
      return `option ${key}=${value} (only nat)`;
    }
    if (key === "com.docker.network.bridge.host_binding_ipv4") {
      if (isLoopbackHost(value)) continue;
      return `option ${key}=${value} (only a loopback address)`;
    }
    return `option ${key} is not allowed`;
  }
  return null;
}

/** R2 allow-list: the only drivers an existing (inspected) network may have. */
const ALLOWED_EXISTING_DRIVERS = new Set(["bridge", "overlay"]);
/** R2 allow-list: the only drivers a not-yet-created project network may declare. */
const ALLOWED_DECLARED_DRIVERS = new Set(["bridge", "overlay", "none"]);
/** network_mode values that need no inspection (host is an R1 exposure; service:/container: inherit). */
const PLAIN_NETWORK_MODES = new Set(["", "none", "bridge", "default"]);

/**
 * R2 (allow-list, fail secure): services attached to the LAN through
 * networking rather than ports.
 * - Every network a service joins is looked up by its REAL name with
 *   `docker network inspect`. If it exists, its driver must be bridge or
 *   overlay AND its options must pass networkOptionsRefusal (unreadable
 *   options are refused). An external network is judged by that real state
 *   only (missing: refused). A project network must ALSO pass on its
 *   declaration (driver bridge/overlay/none, allow-listed driver_opts),
 *   because Compose recreates it when the declaration changes.
 * - Per-service endpoint driver_opts are refused.
 * - network_mode: "", none, bridge and default pass; service:X / container:X
 *   inherit X (container:<not in this project> is refused); host is an R1
 *   exposure; ANY other value is a network name, inspected like the above
 *   (existing bridge/overlay only).
 */
export function lanNetworkRefusals(json: ComposeConfigJson, inspect: NetworkInspector = dockerNetworkInspect): Record<string, string> {
  const out: Record<string, string> = {};
  const cache = new Map<string, NetworkInfo | null>();
  const infoOf = (name: string): NetworkInfo | null => {
    if (!cache.has(name)) cache.set(name, inspect(name));
    return cache.get(name) ?? null;
  };
  /** An existing network: allow-listed driver AND allow-listed options. */
  const existingReason = (label: string, info: NetworkInfo): string | null => {
    if (!ALLOWED_EXISTING_DRIVERS.has(info.driver)) return `${label}: existing driver ${info.driver} (only bridge/overlay)`;
    const opt = networkOptionsRefusal(info.options, info.driver);
    return opt ? `${label}: existing ${opt}` : null;
  };
  const netReason = (key: string): string | null => {
    const net = json.networks?.[key] ?? {};
    const name = net.name ?? key;
    const real = infoOf(name);
    if (net.external) {
      // External: Compose never changes it, so only its real state counts.
      return real === null ? `external network ${name}: driver unreadable (only bridge/overlay)` : existingReason(`network ${name}`, real);
    }
    // Project network: Compose RECREATES it when the declaration changes, so
    // the declaration must pass AND (if it exists) the real network must pass.
    const declared = net.driver ?? "bridge";
    if (!ALLOWED_DECLARED_DRIVERS.has(declared)) return `network ${key}: declared driver ${declared} (only bridge/overlay/none)`;
    const opt = networkOptionsRefusal(net.driver_opts ?? {}, declared);
    if (opt) return `network ${key}: declared ${opt}`;
    return real === null ? null : existingReason(`network ${name}`, real);
  };
  for (const [name, svc] of Object.entries(json.services ?? {})) {
    const nm = svc.network_mode;
    if (nm !== undefined && nm !== "") {
      if (PLAIN_NETWORK_MODES.has(nm) || nm === "host" || /^(service|container):/.test(nm)) continue; // host: R1; refs: below
      const real = infoOf(nm);
      const why = real === null ? `network_mode ${nm}: network driver unreadable (only bridge/overlay)` : existingReason(`network_mode ${nm}`, real);
      if (why) out[name] = why;
      continue;
    }
    for (const [key, endpoint] of Object.entries(svc.networks ?? {})) {
      // Per-endpoint driver_opts (services.<s>.networks.<n>.driver_opts): none allowed.
      const epOpts = (endpoint as { driver_opts?: Record<string, unknown> } | null)?.driver_opts;
      if (epOpts && Object.keys(epOpts).length > 0) {
        out[name] = `network ${key}: per-service driver_opts are not allowed (${Object.keys(epOpts).join(", ")})`;
        break;
      }
      const why = netReason(key);
      if (why) {
        out[name] = why;
        break;
      }
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const [name, svc] of Object.entries(json.services ?? {})) {
      const nm = svc.network_mode ?? "";
      if (out[name] || !/^(service|container):/.test(nm)) continue;
      const peer = resolveServiceRef(json, nm.startsWith("service:") ? nm.slice("service:".length) : nm);
      if (peer === null) out[name] = `network_mode ${nm}: a container outside this project cannot be inspected`;
      else if (out[peer]) out[name] = `network_mode ${nm} (${out[peer]})`;
      else continue;
      changed = true;
    }
  }
  return out;
}

/**
 * Host paths of container-runtime control sockets: Docker (Linux, Docker
 * Desktop, rootless `/run/user/<uid>`), Podman and containerd.
 */
function runtimeSocketPaths(home: string = os.homedir()): string[] {
  return [
    "/var/run/docker.sock",
    "/run/docker.sock",
    "/run/podman/podman.sock",
    "/run/containerd/containerd.sock",
    path.join(home, ".docker", "run", "docker.sock"),
    path.join(home, ".docker", "desktop", "docker.sock"),
    path.join(home, "Library", "Containers", "com.docker.docker", "Data", "docker.raw.sock"),
  ];
}

/** True when a host path IS a socket or a directory that contains a runtime socket (`/var/run`, `/`, `~/.docker`, `/run/user/<uid>`, …). */
export function hostPathReachesSocket(src: string, home: string = os.homedir()): boolean {
  const p = path.posix.normalize(src.replace(/^~(?=\/|$)/, home)).replace(/\/+$/, "") || "/";
  if (/\.sock(\.raw)?$/.test(p)) return true;
  // Rootless Docker: /run/user/<uid>/docker.sock for any uid.
  if (/^\/run\/user(\/\d+)?$/.test(p)) return true;
  return runtimeSocketPaths(home).some((sock) => p === "/" || sock === p || sock.startsWith(`${p}/`));
}

/** `volumes_from` / `network_mode` reference → service name (`container:X` resolved via container_name; null if external). */
function resolveServiceRef(json: ComposeConfigJson, ref: string): string | null {
  const name = ref.replace(/^container:/, "").replace(/:(ro|rw)$/, "");
  if (!ref.startsWith("container:") && json.services?.[name]) return name;
  const byContainer = Object.entries(json.services ?? {}).find(([, svc]) => svc.container_name === name);
  return byContainer ? byContainer[0] : json.services?.[name] ? name : null;
}

/** Why a service, on its own, can control the host (empty: it cannot). */
function ownHostControl(svc: ComposeServiceJson, json: ComposeConfigJson, home: string): string[] {
  const why: string[] = [];
  for (const v of svc.volumes ?? []) {
    const m = typeof v === "string" ? { type: "bind", source: v.split(":")[0], target: v.split(":")[1] } : (v ?? {});
    let src = m.source;
    if (m.type === "volume" && typeof src === "string") src = json.volumes?.[src]?.driver_opts?.device;
    if (typeof m.target === "string" && /(^|\/)[^/]*\.sock$/.test(m.target)) why.push(`mounts a socket at ${m.target}`);
    else if (typeof src === "string" && /^[/~]/.test(src) && hostPathReachesSocket(src, home)) why.push(`mounts ${src}`);
  }
  for (const kind of ["secrets", "configs"] as const) {
    for (const ref of svc[kind] ?? []) {
      const name = typeof ref === "string" ? ref : ref?.source;
      const file = name ? json[kind]?.[name]?.file : undefined;
      if (typeof file === "string" && hostPathReachesSocket(file, home)) why.push(`${kind} ${name} is ${file}`);
    }
  }
  const host = svc.environment?.DOCKER_HOST;
  if (typeof host === "string" && /^(tcp|ssh):\/\//i.test(host.trim())) why.push("DOCKER_HOST points at a remote daemon");
  // Owner decision 2026-11-29: these break the container boundary outright.
  if (svc.privileged === true) why.push("privileged: true");
  if (svc.pid === "host") why.push("pid: host");
  if (svc.ipc === "host") why.push("ipc: host");
  const caps = (svc.cap_add ?? []).map((c) => c.toUpperCase().replace(/^CAP_/, ""));
  if (caps.includes("SYS_ADMIN") || caps.includes("ALL")) why.push(`cap_add ${caps.filter((c) => c === "SYS_ADMIN" || c === "ALL").join(",")}`);
  if ((svc.devices ?? []).length > 0) why.push("devices:");
  return why;
}

/**
 * Services that can control the host (host-root-equivalent), with the reason:
 * a socket mount (or a bind of a directory above one, a `*.sock` target, a
 * `local` named volume whose driver_opts.device binds one, a secret/config
 * `file:` that is one), a remote DOCKER_HOST, privileged / pid: host /
 * ipc: host / cap_add SYS_ADMIN|ALL / devices, or `volumes_from` a service
 * that has any of these (to a fixpoint; an unresolvable `container:` ref
 * fails closed).
 */
export function hostControlServices(json: ComposeConfigJson, home: string = os.homedir()): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, svc] of Object.entries(json.services ?? {})) {
    const why = ownHostControl(svc, json, home);
    if (why.length > 0) out.set(name, why.join("; "));
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const [name, svc] of Object.entries(json.services ?? {})) {
      if (out.has(name)) continue;
      for (const ref of svc.volumes_from ?? []) {
        const donor = resolveServiceRef(json, ref);
        if (donor === null || out.has(donor)) {
          out.set(name, donor === null ? `volumes_from ${ref} (outside this project)` : `volumes_from ${donor} (${out.get(donor)})`);
          changed = true;
          break;
        }
      }
    }
  }
  return out;
}

/** Names only (kept for callers/tests). */
export function dockerSockServices(json: ComposeConfigJson, home: string = os.homedir()): string[] {
  return [...hostControlServices(json, home).keys()];
}

/**
 * Services reachable from beyond loopback: the ones with an exposure, plus any
 * that share one's network namespace (`network_mode: service:X` /
 * `container:X`, to a fixpoint; an external `container:` fails closed).
 */
function reachableServices(json: ComposeConfigJson, exposed: ComposeExposure[]): Set<string> {
  const reach = new Set(exposed.map((x) => x.service));
  for (let changed = true; changed; ) {
    changed = false;
    for (const [name, svc] of Object.entries(json.services ?? {})) {
      const nm = svc.network_mode ?? "";
      if (reach.has(name) || !/^(service|container):/.test(nm)) continue;
      const peer = resolveServiceRef(json, nm.startsWith("service:") ? nm.slice("service:".length) : nm);
      if (peer === null || reach.has(peer)) {
        reach.add(name);
        changed = true;
      }
    }
  }
  return reach;
}

export interface ComposeInspection {
  exposed: ComposeExposure[];
  /** R1: every exposure is refused (no LAN opt-in at launch); kept as its own field for messages. */
  disallowed: ComposeExposure[];
  /** R4 (defence in depth): host-control-capable services reachable beyond loopback. */
  sockExposed: string[];
  /** Reason per sockExposed service. */
  hostControl?: Record<string, string>;
  /** R2: services on LAN-attached networking, with the reason. */
  networkRefused: Record<string, string>;
}

export function inspectResolved(json: ComposeConfigJson, inspect: NetworkInspector = dockerNetworkInspect): ComposeInspection {
  const exposed = resolvedExposure(json);
  const reach = reachableServices(json, exposed);
  const control = hostControlServices(json);
  const sockExposed = [...control.keys()].filter((s) => reach.has(s));
  return {
    exposed,
    disallowed: exposed,
    sockExposed,
    hostControl: Object.fromEntries(sockExposed.map((s) => [s, control.get(s)!])),
    networkRefused: lanNetworkRefusals(json, inspect),
  };
}

/** Nothing exposed, nothing LAN-attached, nothing host-control-capable within reach. */
export function inspectionOk(ins: ComposeInspection): boolean {
  return ins.disallowed.length === 0 && ins.sockExposed.length === 0 && Object.keys(ins.networkRefused).length === 0;
}

export interface ComposeFileMigration {
  file: string;
  backup?: string;
  changes: PortChange[];
  unfixable: ComposePortEntry[];
  /** Set when the file was NOT rewritten (result invalid, Docker unavailable, edited concurrently). */
  error?: string;
  /** The install had the former AUTH_ENABLED + ARTH_ADMIN_TOKEN opt-in; it was migrated anyway (no LAN at launch). */
  lanOptInIgnored?: boolean;
}

export interface MigrateOptions {
  now?: Date;
  /** The full `-f` set, in order, that `file` belongs to (an override only validates with its base). */
  files?: string[];
  config?: ComposeConfigRunner;
  inspectNetwork?: NetworkInspector;
}

function stamp(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

/** Exclusive-create the backup (`wx`): a concurrent run can never overwrite another's backup. */
function writeBackup(file: string, original: string, mode: number, now: Date): string {
  const base = `${file}.bak-${stamp(now)}`;
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? base : `${base}-${n}`;
    try {
      fs.writeFileSync(candidate, original, { flag: "wx", mode });
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}

/** Remove `<file>.lo-tmp-<pid>-*` left by a run that was killed mid-validation (its PID is gone). */
function sweepStaleTemps(real: string): void {
  const dir = path.dirname(real);
  const prefix = `${path.basename(real)}.lo-tmp-`;
  for (const name of fs.readdirSync(dir)) {
    const m = name.startsWith(prefix) ? name.slice(prefix.length).match(/^(\d+)-[0-9a-f]+$/) : null;
    if (!m) continue;
    const pid = Number(m[1]);
    let alive = pid === process.pid;
    if (!alive) {
      try {
        process.kill(pid, 0); // signal 0: existence probe only, sends nothing
        alive = true;
      } catch (err) {
        alive = (err as NodeJS.ErrnoException).code === "EPERM";
      }
    }
    if (!alive) fs.rmSync(path.join(dir, name), { force: true });
  }
}

/**
 * Rewrite non-loopback port entries in `file` to 127.0.0.1. The result goes to
 * a temp file in the same directory, is validated with `docker compose config`
 * (together with the rest of `files`), the original is backed up to
 * `<file>.bak-<date>`, and only then is the temp file renamed over it. A file
 * that is already loopback-only is not touched (no backup, byte-identical).
 * A symlinked file is migrated at its target (the link is kept).
 */
export function migrateComposeFile(file: string, opts: MigrateOptions = {}): ComposeFileMigration {
  try {
    return migrateComposeFileUnsafe(file, opts);
  } catch (err) {
    // Filesystem errors (EACCES, EROFS, ENOSPC, …) are reported, never a stack trace.
    const e = err as NodeJS.ErrnoException;
    if (!e.code) throw err;
    return { file, changes: [], unfixable: [], error: `cannot update ${file}: ${e.code} (${e.message}); original left untouched` };
  }
}

function migrateComposeFileUnsafe(file: string, opts: MigrateOptions): ComposeFileMigration {
  const now = opts.now ?? new Date();
  const files = opts.files ?? [file];
  const config = opts.config ?? dockerComposeConfig;
  const projectDir = path.dirname(files[0]);
  let real = file;
  if (fs.lstatSync(file).isSymbolicLink()) {
    real = fs.realpathSync(file);
    const root = fs.realpathSync(path.dirname(file));
    if (!real.startsWith(`${root}${path.sep}`)) {
      return {
        file,
        changes: [],
        unfixable: [],
        error: `${file} is a symlink to ${real}, outside ${path.dirname(file)}; refusing to rewrite a file there. Bind its ports to 127.0.0.1 yourself, or replace the link with a regular file`,
      };
    }
  }
  sweepStaleTemps(real);

  const original = fs.readFileSync(real, "utf-8");
  const all = migrateComposePorts(original);
  const base: ComposeFileMigration = { file, changes: [], unfixable: all.unfixable };
  if (all.changes.length === 0) return base;

  const before = config(files, projectDir);
  if (!before.ok) return { ...base, error: `docker compose cannot load the installed file set: ${before.error}` };
  // No LAN opt-in at launch (owner decision 2026-11-29): everything is migrated.
  const result = all;
  const withResult = { ...base, ...(hadLanOptIn(before.json) ? { lanOptInIgnored: true } : {}) };

  const mode = fs.statSync(real).mode & 0o777;
  const tmp = `${real}.lo-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, result.text, { flag: "wx", mode });
  try {
    const after = config(
      files.map((f) => (f === file ? tmp : f)),
      projectDir,
    );
    if (!after.ok) return { ...withResult, error: `the migrated file is not valid compose (${after.error}); original left untouched` };

    const backup = writeBackup(real, original, mode, now);
    const current = fs.readFileSync(real, "utf-8");
    if (current === result.text) return { ...withResult, backup, changes: result.changes }; // a concurrent run already migrated it
    if (current !== original) return { ...withResult, backup, error: `${file} changed while migrating; re-run arth otel-setup` };
    fs.renameSync(tmp, real);
    return { ...withResult, backup, changes: result.changes };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export interface SecureComposeResult extends ComposeInspection {
  /** Safe to (re)start: nothing beyond loopback, no LAN-attached networking, no reachable host control. */
  ok: boolean;
  migrations: ComposeFileMigration[];
  error?: string;
}

const EMPTY: ComposeInspection = { exposed: [], disallowed: [], sockExposed: [], networkRefused: {} };

/**
 * Migrate every installed compose file, then load the final set with Docker
 * and refuse (ok=false) on any publication beyond loopback, LAN-attached networking, or
 * any docker.sock mount on a service published beyond loopback.
 */
export function secureComposeFiles(files: string[], opts: Omit<MigrateOptions, "files"> = {}): SecureComposeResult {
  const config = opts.config ?? dockerComposeConfig;
  const migrations = files.map((f) => migrateComposeFile(f, { ...opts, files, config }));
  const failed = migrations.find((m) => m.error);
  const final = config(files, path.dirname(files[0]));
  if (!final.ok) {
    return { ok: false, migrations, ...EMPTY, error: failed?.error ?? `docker compose cannot load ${files.join(", ")}: ${final.error}` };
  }
  const ins = inspectResolved(final.json, opts.inspectNetwork);
  return { ok: !failed && inspectionOk(ins), migrations, ...ins, error: failed?.error };
}

export interface StartCheck extends ComposeInspection {
  ok: boolean;
  error?: string;
}

/**
 * The gate every `docker compose up` goes through: load EXACTLY the files that
 * will be started and refuse any publication beyond loopback (R1), any
 * LAN-attached networking (R2), and any host-control-capable service reachable
 * beyond loopback. A set Docker cannot load is refused too.
 */
export function checkStartable(
  files: string[],
  config: ComposeConfigRunner = dockerComposeConfig,
  inspectNetwork: NetworkInspector = dockerNetworkInspect,
): StartCheck {
  if (files.length === 0) return { ok: false, ...EMPTY, error: "no compose file to start" };
  const r = config(files, path.dirname(files[0]));
  if (!r.ok) return { ok: false, ...EMPTY, error: r.error };
  const ins = inspectResolved(r.json, inspectNetwork);
  return { ok: inspectionOk(ins), ...ins };
}

/** The argv composeUp hands to `docker` (same project directory and `-f` list as the check). */
export function composeUpArgs(files: string[]): string[] {
  return ["compose", "--project-directory", path.dirname(files[0]), ...files.flatMap((f) => ["-f", f]), "up", "-d"];
}

const shellQuote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);

/** Display only (shell-quoted); composeUp never runs a shell string. */
export function composeUpCommand(files: string[]): string {
  return ["docker", ...composeUpArgs(files)].map(shellQuote).join(" ");
}

/** One-line reason for a refusal (for spinners and short messages). */
export function describeRefusal(c: StartCheck): string {
  if (c.error) return `docker compose cannot load the file set (${c.error})`;
  const parts = [
    ...c.disallowed.map((x) => `${x.service} publishes ${x.detail} beyond 127.0.0.1`),
    ...c.sockExposed.map((s) => `${s} can control the host (${c.hostControl?.[s] ?? "docker.sock"}) and is reachable beyond 127.0.0.1`),
    ...Object.entries(c.networkRefused ?? {}).map(([s, why]) => `${s}: ${why}`),
  ];
  return parts.join("; ");
}

export interface ComposeUpOptions {
  config?: ComposeConfigRunner;
  inspectNetwork?: NetworkInspector;
  /** Extra line printed on refusal (e.g. what --no-migrate means). */
  refuseHint?: string;
  /** Replace the default refusal printout (e.g. to fail a spinner first). */
  onRefuse?: (c: StartCheck) => void;
  stdio?: ExecFileSyncOptions["stdio"];
  timeout?: number;
  /** Injectable for tests; defaults to execFileSync (argv, never a shell). */
  run?: (bin: string, args: string[], o: ExecFileSyncOptions) => unknown;
}

/**
 * Check with checkStartable, then run `docker compose --project-directory …
 * -f … up -d` with the SAME argv the check used (execFileSync: no shell, so
 * spaces and `$(…)` in paths are just bytes). Returns false (nothing started)
 * on refusal. Exec errors propagate.
 */
export function composeUp(files: string[], opts: ComposeUpOptions = {}): boolean {
  const c = checkStartable(files, opts.config ?? dockerComposeConfig, opts.inspectNetwork ?? dockerNetworkInspect);
  if (!c.ok) {
    if (opts.onRefuse) {
      opts.onRefuse(c);
      return false;
    }
    console.log(chalk.red.bold(`✗ Refusing to start these files: ${files.join(", ")}`));
    if (c.error) console.log(chalk.red(`  docker compose cannot load the file set: ${c.error}`));
    for (const x of c.disallowed) console.log(chalk.red(`  ${x.service}: ${x.detail} (beyond 127.0.0.1)`));
    printSockExposed(c.sockExposed, c.hostControl);
    printNetworkRefused(c.networkRefused);
    if (c.disallowed.length > 0 || Object.keys(c.networkRefused).length > 0) console.log(chalk.gray(`  ${LAN_NOT_SUPPORTED}`));
    if (opts.refuseHint) console.log(chalk.yellow(`  ${opts.refuseHint}`));
    return false;
  }
  (opts.run ?? execFileSync)("docker", composeUpArgs(files), { stdio: opts.stdio ?? "inherit", timeout: opts.timeout });
  return true;
}

export function oneLineFix(file: string): string {
  return `arth otel-setup   # migrates ${file} to 127.0.0.1 (backup kept) and restarts the stack`;
}

export function printMigration(m: ComposeFileMigration): void {
  if (m.error) {
    console.log(chalk.red.bold(`✗ Could not migrate ${m.file}: ${m.error}`));
    return;
  }
  if (m.changes.length > 0) {
    if (m.lanOptInIgnored) console.log(chalk.yellow(`⚠ ${m.file}: AUTH_ENABLED + ARTH_ADMIN_TOKEN no longer keep a LAN publication. ${LAN_NOT_SUPPORTED}`));
    console.log(chalk.yellow(`⚠ ${m.file} published ports on every interface (LAN-reachable, auth off by default).`));
    console.log(chalk.yellow(`  Migrated to 127.0.0.1 — backup: ${m.backup}`));
    for (const c of m.changes) {
      console.log(chalk.red(`  - ${c.line}: ${c.before.trim()}`));
      for (const a of c.after.split("\n")) console.log(chalk.green(`  + ${c.line}: ${a.trim()}`));
    }
  }
}

function printSockExposed(services: string[], reasons: Record<string, string> = {}): void {
  for (const s of services) {
    console.log(
      chalk.red.bold(`⚠ ${s} can control the host (${reasons[s] ?? "docker.sock"}; host-root-equivalent) and is reachable beyond 127.0.0.1.`),
    );
  }
  if (services.length > 0) console.log(chalk.red("  That is never allowed behind a LAN publication."));
}

function printNetworkRefused(refused: Record<string, string> = {}): void {
  for (const [s, why] of Object.entries(refused)) console.log(chalk.red(`  ${s}: ${why}`));
}

/** Print a secureComposeFiles result. Returns r.ok. */
export function printSecureResult(r: SecureComposeResult): boolean {
  for (const m of r.migrations) printMigration(m);
  if (r.ok) return true;
  if (r.error && !r.migrations.some((m) => m.error)) console.log(chalk.red.bold(`✗ ${r.error}`));
  if (r.disallowed.length > 0) {
    console.log(chalk.red.bold("⚠ The installed stack would still publish on a non-loopback interface:"));
    for (const x of r.disallowed) console.log(chalk.red(`  ${x.service}: ${x.detail}`));
    for (const m of r.migrations) for (const e of m.unfixable) console.log(chalk.red(`  ${m.file}:${e.line}: ${e.raw}`));
    console.log(chalk.red("  Edit them to bind 127.0.0.1 (remove network_mode: host; prefix ports with 127.0.0.1: or set host_ip: 127.0.0.1)."));
  }
  printSockExposed(r.sockExposed, r.hostControl);
  printNetworkRefused(r.networkRefused);
  if (r.disallowed.length > 0 || Object.keys(r.networkRefused).length > 0) console.log(chalk.gray(`  ${LAN_NOT_SUPPORTED}`));
  console.log(chalk.red("  Not starting the stack (fail closed). Fix the file(s) above, then re-run."));
  return false;
}

/** Line-scan fallback for one file (Docker unavailable): non-loopback or unclassifiable entries. */
export function composeExposure(file: string): ComposePortEntry[] {
  if (!fs.existsSync(file)) return [];
  return scanComposePorts(fs.readFileSync(file, "utf-8"), { strict: true }).filter((e) => !e.loopback);
}

function printExposedHeader(where: string): void {
  console.log(chalk.red.bold(`\n  ⚠ LAN-EXPOSED: ${where} publishes ports on every interface (or in a form we cannot verify).`));
  console.log(chalk.red("    Auth is off by default: anyone on your network can read the dashboard, prompts and admin export."));
}

/**
 * Loud warning for `arth start` / `arth status` / `otel-setup --no-migrate`.
 * Uses Docker's resolved model when available (sees `.env` interpolation and
 * `include:`); falls back to the line scan. Returns true if exposed.
 */
export function warnIfComposeExposed(
  files: string[],
  config: ComposeConfigRunner = dockerComposeConfig,
  inspectNetwork: NetworkInspector = dockerNetworkInspect,
): boolean {
  const existing = files.filter((f) => fs.existsSync(f));
  if (existing.length === 0) return false;
  const r = config(existing, path.dirname(existing[0]));
  if (r.ok) {
    const ins = inspectResolved(r.json, inspectNetwork);
    if (inspectionOk(ins)) return false;
    if (ins.disallowed.length > 0) {
      printExposedHeader(existing.join(" + "));
      for (const x of ins.disallowed) console.log(chalk.red(`    ${x.service}: ${x.detail}`));
    }
    printSockExposed(ins.sockExposed, ins.hostControl);
    printNetworkRefused(ins.networkRefused);
    console.log(chalk.yellow(`    Fix: ${oneLineFix(existing[0])}`));
    return true;
  }
  let exposed = false;
  for (const file of existing) {
    const hits = composeExposure(file);
    if (hits.length === 0) continue;
    exposed = true;
    printExposedHeader(file);
    for (const e of hits) console.log(chalk.red(`    ${e.line}: ${e.raw}`));
    console.log(chalk.yellow(`    Fix: ${oneLineFix(file)}`));
  }
  return exposed;
}
