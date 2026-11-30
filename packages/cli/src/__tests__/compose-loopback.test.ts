/**
 * compose-loopback.test.ts — migrating an installed ~/.arthai compose (PR #268
 * review BLOCKER 1, re-review of 8cdffeb). Uses a scratch directory; never
 * touches the real HOME.
 *
 * Unit tests inject a fake `docker compose config`; the "real docker compose"
 * block runs the actual parser and skips when Docker Compose is not installed.
 * Run: pnpm --filter @arth/cli exec vitest run src/__tests__/compose-loopback.test.ts
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { scanComposePorts } from "@arth/shared";
import {
  inspectResolved,
  checkStartable,
  composeUp,
  composeUpArgs,
  composeUpCommand,
  describeRefusal,
  hostControlServices,
  hostPathReachesSocket,
  dockerSockServices,
  LAN_NOT_SUPPORTED,
  dockerComposeConfig,
  dockerNetworkInspect,
  networkOptionsRefusal,
  lanNetworkRefusals,
  composeExposure,
  installedComposeFiles,
  migrateComposeFile,
  printSecureResult,
  secureComposeFiles,
  warnIfComposeExposed,
  type ComposeConfigJson,
  type ComposeConfigRunner,
} from "../commands/compose-loopback.js";
import { COMPOSE_YAML } from "../commands/otel-setup.js";

/** The exact template pre-#268 `arth otel-setup` wrote. */
const PRE_268 = COMPOSE_YAML.replace(
  'ports: ["127.0.0.1:4319:4319", "127.0.0.1:3100:3000"]',
  'ports: ["4319:4319", "3100:3000"]',
);

/**
 * Fake `docker compose config`: valid unless `invalid(text)`; exposure is what
 * the strict scanner finds, on the service and container port it reports.
 * `env` is the resolved environment of `app` (and of every service, unless `envFor` names it).
 */
function fakeConfig(
  opts: {
    invalid?: (text: string) => boolean;
    env?: Record<string, string>;
    envFor?: Record<string, Record<string, string>>;
    /** `app` mounts /var/run/docker.sock (as the cloud override does). */
    sock?: boolean;
    onCall?: (files: string[]) => void;
  } = {},
) {
  const calls: string[][] = [];
  const run: ComposeConfigRunner = (files) => {
    calls.push(files);
    opts.onCall?.(files);
    const texts = files.map((f) => fs.readFileSync(f, "utf-8"));
    if (texts.some((t) => opts.invalid?.(t))) return { ok: false, error: "services.app.ports: invalid" };
    const services: NonNullable<ComposeConfigJson["services"]> = {};
    const svc = (name: string) =>
      (services[name] ??= { environment: opts.envFor?.[name] ?? (opts.envFor ? {} : (opts.env ?? {})), ports: [] });
    svc("app");
    for (const t of texts) {
      for (const e of scanComposePorts(t, { strict: true })) {
        if (e.loopback) continue;
        if (e.kind === "network-host") svc(e.service ?? "app").network_mode = "host";
        else svc(e.service ?? "x-anchor").ports!.push({ published: "1", target: Number(e.containerPort ?? 0) });
      }
    }
    if (opts.sock) svc("app").volumes = [{ type: "bind", source: "/var/run/docker.sock" }];
    return { ok: true, json: { services } };
  };
  return { run, calls };
}

let home: string;
let file: string;
const now = new Date(2026, 10, 29, 6, 3, 9);
const listDir = () => fs.readdirSync(path.dirname(file)).sort();

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "arth-compose-test-"));
  fs.mkdirSync(path.join(home, ".arthai"));
  [file] = installedComposeFiles(home);
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("migrateComposeFile", () => {
  it("fixture sanity: the pre-#268 template differs from today's only in ports", () => {
    expect(PRE_268).not.toBe(COMPOSE_YAML);
    expect(PRE_268).toContain('ports: ["4319:4319", "3100:3000"]');
  });

  it("migrates an old-shape install to exactly today's template, with a backup of the original", () => {
    fs.writeFileSync(file, PRE_268);
    const { run } = fakeConfig();
    const m = migrateComposeFile(file, { now, config: run });

    expect(m.error).toBeUndefined();
    expect(m.backup).toBe(`${file}.bak-20261129-060309`);
    expect(fs.readFileSync(m.backup!, "utf-8")).toBe(PRE_268);
    expect(fs.readFileSync(file, "utf-8")).toBe(COMPOSE_YAML); // nothing else changed
    expect(m.changes).toHaveLength(1);
    expect(m.changes[0].before.trim()).toBe('ports: ["4319:4319", "3100:3000"]');
    expect(m.changes[0].after.trim()).toBe('ports: ["127.0.0.1:4319:4319", "127.0.0.1:3100:3000"]');
    expect(composeExposure(file)).toEqual([]);
    expect(listDir().filter((f) => f.includes(".lo-tmp-"))).toEqual([]);
  });

  it("leaves a correct compose byte-identical, writes no backup and does not call docker", () => {
    fs.writeFileSync(file, COMPOSE_YAML);
    const statBefore = fs.statSync(file).mtimeMs;
    const { run, calls } = fakeConfig();
    const m = migrateComposeFile(file, { config: run });
    expect(m.changes).toEqual([]);
    expect(m.backup).toBeUndefined();
    expect(calls).toEqual([]);
    expect(fs.readFileSync(file, "utf-8")).toBe(COMPOSE_YAML);
    expect(fs.statSync(file).mtimeMs).toBe(statBefore);
    expect(listDir().filter((f) => f.includes(".bak-"))).toEqual([]);
  });

  it("validates the rewritten file and leaves the original untouched when docker rejects it (fail closed)", () => {
    fs.writeFileSync(file, PRE_268);
    const { run, calls } = fakeConfig({ invalid: (t) => t.includes("127.0.0.1:4319") });
    const m = migrateComposeFile(file, { now, config: run });
    expect(m.error).toMatch(/not valid compose/);
    expect(m.changes).toEqual([]);
    expect(fs.readFileSync(file, "utf-8")).toBe(PRE_268);
    expect(listDir()).toEqual(["docker-compose.yml"]); // no backup, no temp file
    expect(calls[1][0]).toMatch(/\.lo-tmp-/); // the temp file is what got validated
  });

  it("validates an override together with its base file (an override alone is not a project)", () => {
    const [base, override] = installedComposeFiles(home);
    fs.writeFileSync(base, COMPOSE_YAML);
    fs.writeFileSync(override, 'services:\n  app:\n    ports:\n      - "8080:8080"\n');
    const { run, calls } = fakeConfig();
    const r = secureComposeFiles([base, override], { now, config: run });
    expect(r.ok).toBe(true);
    expect(fs.readFileSync(override, "utf-8")).toContain('"127.0.0.1:8080:8080"');
    expect(calls.every((c) => c.length === 2 && c[0] === base)).toBe(true);
  });

  it("never overwrites an existing backup, even when an existence check would miss it (exclusive create)", () => {
    fs.writeFileSync(file, PRE_268);
    const stamped = `${file}.bak-20261129-060309`;
    fs.writeFileSync(stamped, "earlier backup A");
    fs.writeFileSync(`${stamped}-1`, "earlier backup B");
    // Simulate the race: another process creates the backup after our check.
    vi.spyOn(fs, "existsSync").mockReturnValue(false);
    const m = migrateComposeFile(file, { now, config: fakeConfig().run });
    expect(m.backup).toBe(`${stamped}-2`);
    expect(fs.readFileSync(stamped, "utf-8")).toBe("earlier backup A");
    expect(fs.readFileSync(`${stamped}-1`, "utf-8")).toBe("earlier backup B");
    expect(fs.readFileSync(m.backup!, "utf-8")).toBe(PRE_268);
  });

  it("keeps the file mode and refuses to clobber an edit made while it was validating", () => {
    fs.writeFileSync(file, PRE_268, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    const ok = migrateComposeFile(file, { now, config: fakeConfig().run });
    expect(ok.error).toBeUndefined();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    fs.writeFileSync(file, PRE_268);
    const edited = PRE_268.replace("arthai_data:", "arthai_data_user_edit:");
    const { run } = fakeConfig({ onCall: (files) => files[0].includes(".lo-tmp-") && fs.writeFileSync(file, edited) });
    const m = migrateComposeFile(file, { now, config: run });
    expect(m.error).toMatch(/changed while migrating/);
    expect(fs.readFileSync(file, "utf-8")).toBe(edited);
    expect(listDir().filter((f) => f.includes(".lo-tmp-"))).toEqual([]);
  });

  const TOKEN = "s3cret-admin-token-value";
  it.each([
    ["AUTH_ENABLED only", { AUTH_ENABLED: "true" }],
    ["ARTH_ADMIN_TOKEN only", { ARTH_ADMIN_TOKEN: TOKEN }],
    ["AUTH_ENABLED + empty ARTH_ADMIN_TOKEN", { AUTH_ENABLED: "true", ARTH_ADMIN_TOKEN: "" }],
    ["AUTH_ENABLED + blank ARTH_ADMIN_TOKEN", { AUTH_ENABLED: "true", ARTH_ADMIN_TOKEN: "  " }],
    ["AUTH_ENABLED=false + token", { AUTH_ENABLED: "false", ARTH_ADMIN_TOKEN: TOKEN }],
    ["AUTH_ENABLED + ARTH_ADMIN_TOKEN (the former opt-in)", { AUTH_ENABLED: "true", ARTH_ADMIN_TOKEN: TOKEN }],
  ])("keeps nothing beyond loopback with %s: migrated to 127.0.0.1", (_name, env) => {
    fs.writeFileSync(file, PRE_268);
    const m = migrateComposeFile(file, { now, config: fakeConfig({ env }).run });
    expect(m.changes).toHaveLength(1);
    expect(fs.readFileSync(file, "utf-8")).toBe(COMPOSE_YAML);
  });

  it("R3 (owner decision): the former opt-in install is fully migrated, says LAN is not supported, never prints the token", () => {
    const env = { AUTH_ENABLED: "true", ARTH_ADMIN_TOKEN: TOKEN };
    fs.writeFileSync(file, PRE_268);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const r = secureComposeFiles([file], { now, config: fakeConfig({ env }).run });
    expect(r).toMatchObject({ ok: true, exposed: [], sockExposed: [] });
    expect(r.migrations[0].lanOptInIgnored).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).toBe(COMPOSE_YAML);
    printSecureResult(r);
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain(LAN_NOT_SUPPORTED);
    expect(LAN_NOT_SUPPORTED).toBe("LAN access is not supported at launch; use an SSH tunnel (ssh -L 4319:127.0.0.1:4319 host) or your own reverse proxy.");
    expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });
});

describe("secureComposeFiles (otel-setup / cloud-setup gate)", () => {
  it("fails closed when a publication remains that cannot be rewritten", () => {
    fs.writeFileSync(file, "services:\n  app:\n    image: x\n    network_mode: host\n");
    const r = secureComposeFiles([file], { config: fakeConfig().run });
    expect(r.ok).toBe(false);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(printSecureResult(r)).toBe(false);
    expect(log.mock.calls.flat().join("\n")).toContain("Not starting the stack");
  });

  it("no service or port is kept beyond loopback, whatever its environment", () => {
    const env = { AUTH_ENABLED: "true", ARTH_ADMIN_TOKEN: "tok" };
    const src = 'services:\n  app:\n    image: x\n    ports:\n      - "4319:4319"\n      - "9229:9229"\n  engine:\n    image: x\n    ports:\n      - "4319:4319"\n';
    fs.writeFileSync(file, src);
    const r = secureComposeFiles([file], { now, config: fakeConfig({ envFor: { app: env, engine: env } }).run });
    expect(r.ok).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).toBe(
      'services:\n  app:\n    image: x\n    ports:\n      - "127.0.0.1:4319:4319"\n      - "127.0.0.1:9229:9229"\n  engine:\n    image: x\n    ports:\n      - "127.0.0.1:4319:4319"\n',
    );
  });

  it("R4: docker.sock on a service published beyond loopback is reported (defence in depth)", () => {
    const [base, override] = installedComposeFiles(home);
    fs.writeFileSync(base, PRE_268);
    fs.writeFileSync(override, "services:\n  app:\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n");
    const r = checkStartable([base, override], fakeConfig({ sock: true }).run);
    expect(r).toMatchObject({ ok: false, sockExposed: ["app"] });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(composeUp([base, override], { config: fakeConfig({ sock: true }).run, run: () => expect.fail("must not start") })).toBe(false);
    expect(log.mock.calls.flat().join("\n")).toContain("docker.sock");
  });

  it("checkStartable (the gate before every up -d) refuses disallowed exposure and docker.sock behind LAN, allows loopback + docker.sock", () => {
    const [base, override] = installedComposeFiles(home);
    fs.writeFileSync(base, PRE_268);
    fs.writeFileSync(override, "services:\n  app:\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n");
    expect(checkStartable([base, override], fakeConfig({ sock: true }).run)).toMatchObject({ ok: false, sockExposed: ["app"] });
    expect(checkStartable([base], fakeConfig().run)).toMatchObject({ ok: false, sockExposed: [] }); // 3100/4319 disallowed
    fs.writeFileSync(base, COMPOSE_YAML);
    expect(checkStartable([base, override], fakeConfig({ sock: true }).run)).toMatchObject({ ok: true, sockExposed: [] });
    expect(composeUpCommand([base, override])).toBe(`docker compose --project-directory ${path.dirname(base)} -f ${base} -f ${override} up -d`);
    expect(composeUpCommand(["/a b/c.yml", "/x/$(id).yml"])).toBe(`docker compose --project-directory '/a b' -f '/a b/c.yml' -f '/x/$(id).yml' up -d`);
  });

  it("udp publications are migrated like tcp", () => {
    fs.writeFileSync(file, 'services:\n  app:\n    ports:\n      - "4319:4319/udp"\n');
    migrateComposeFile(file, { now, config: fakeConfig({ env: { AUTH_ENABLED: "true", ARTH_ADMIN_TOKEN: "t" } }).run });
    expect(fs.readFileSync(file, "utf-8")).toContain('"127.0.0.1:4319:4319/udp"');
  });

  it("R2: LAN-attached networks are refused (macvlan / ipvlan / host driver; external not bridge/overlay or unreadable; inherited via network_mode)", () => {
    const svcs = {
      a: { networks: { mv: null } },
      b: { networks: { iv: null } },
      c: { networks: { hn: null } },
      d: { networks: { unread: null } },
      e: { networks: { weave: null } },
      f: { network_mode: "service:a" },
      g: { network_mode: "container:not-in-project" },
      h: { network_mode: "container:arthai-a" },
      ok1: { networks: { default: null } },
      ok2: { networks: { extbr: null, extov: null } },
      ok3: { network_mode: "service:ok1" },
    };
    (svcs.a as Record<string, unknown>).container_name = "arthai-a";
    const j = {
      services: svcs,
      networks: {
        default: { name: "p_default" },
        mv: { driver: "macvlan" },
        iv: { driver: "ipvlan" },
        hn: { driver: "host" },
        unread: { external: true, name: "lo268-missing" },
        weave: { external: true, name: "weavenet" },
        extbr: { external: true, name: "lo268-extbr" },
        extov: { external: true, name: "swarm-ov" },
      },
    };
    const drivers: Record<string, string> = { weavenet: "weave", "lo268-extbr": "bridge", "swarm-ov": "overlay" };
    const asked: string[] = [];
    const r = lanNetworkRefusals(j as never, (n) => (asked.push(n), drivers[n] ? { driver: drivers[n], options: {} } : null));
    expect(Object.keys(r).sort()).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
    expect(r.d).toContain("driver unreadable");
    expect(r.e).toContain("driver weave");
    expect(asked.filter((n) => n === "lo268-extbr")).toHaveLength(1); // inspected once (cached)
  });

  it("R2 allow-list (round 8): network_mode names are inspected; real names win over declarations; declared drivers are allow-listed", () => {
    const drivers: Record<string, string> = { mylan: "macvlan", mybr: "bridge", realmv: "macvlan", p_ok: "bridge" };
    const j = {
      services: {
        nmLan: { network_mode: "mylan" }, // network_mode: <macvlan name>
        nmBr: { network_mode: "mybr" }, // network_mode: <bridge name>
        nmGhost: { network_mode: "ghost" }, // not readable
        nmPlain: { network_mode: "none" },
        nmDefault: { network_mode: "default" },
        nmBridge: { network_mode: "bridge" },
        nameMatched: { networks: { looksfine: null } }, // non-external, name: realmv (an existing macvlan)
        weave: { networks: { w: null } }, // declared driver weave, not created yet
        declaredNone: { networks: { n: null } },
        ok: { networks: { okk: null } },
      },
      networks: {
        looksfine: { name: "realmv", driver: "bridge" },
        w: { name: "p_w", driver: "weave" },
        n: { name: "p_n", driver: "none" },
        okk: { name: "p_ok" },
      },
    };
    const r = lanNetworkRefusals(j as never, (n) => (drivers[n] ? { driver: drivers[n], options: {} } : null));
    expect(Object.keys(r).sort()).toEqual(["nameMatched", "nmGhost", "nmLan", "weave"]);
    expect(r.nmLan).toContain("existing driver macvlan");
    expect(r.nameMatched).toContain("network realmv: existing driver macvlan");
    expect(r.weave).toContain("driver weave");
  });

  it("R2 options allow-list: LAN-routing bridge/overlay options are refused, harmless ones pass", () => {
    const G4 = "com.docker.network.bridge.gateway_mode_ipv4";
    const G6 = "com.docker.network.bridge.gateway_mode_ipv6";
    const HB = "com.docker.network.bridge.host_binding_ipv4";
    expect(networkOptionsRefusal({ [G4]: "nat-unprotected" })).toContain("only nat");
    expect(networkOptionsRefusal({ [G6]: "routed" })).toContain("only nat");
    expect(networkOptionsRefusal({ [G4]: "routed" })).toContain("only nat");
    expect(networkOptionsRefusal({ [G4]: "nat", [G6]: "nat" })).toBeNull();
    expect(networkOptionsRefusal({ [HB]: "0.0.0.0" })).toContain("only a loopback address");
    expect(networkOptionsRefusal({ [HB]: "192.0.2.1" })).toContain("only a loopback address");
    expect(networkOptionsRefusal({ [HB]: "127.0.0.1" })).toBeNull();
    expect(networkOptionsRefusal({ "com.example.unknown": "x" })).toContain("not allowed");
    expect(networkOptionsRefusal({ "com.docker.network.driver.mtu": "1400" })).toBeNull();
    expect(
      networkOptionsRefusal({
        "com.docker.network.bridge.enable_icc": "true",
        "com.docker.network.bridge.enable_ip_masquerade": "true",
      }),
    ).toBeNull();
    // bridge.name can attach to an existing host bridge enslaved to the LAN NIC.
    expect(networkOptionsRefusal({ "com.docker.network.bridge.name": "br0" })).toContain("com.docker.network.bridge.name is not allowed");
    // Swarm's vxlanid_list: overlay only; `encrypted` stays refused.
    const VX = "com.docker.network.driver.overlay.vxlanid_list";
    expect(networkOptionsRefusal({ [VX]: "4097" }, "overlay")).toBeNull();
    expect(networkOptionsRefusal({ [VX]: "4097" }, "bridge")).toContain("not allowed");
    expect(networkOptionsRefusal({ encrypted: "" }, "overlay")).toContain("encrypted is not allowed");
    expect(networkOptionsRefusal({})).toBeNull();
    expect(networkOptionsRefusal(null)).toBe("options unreadable");
  });

  it("R2 options: existing networks (stub) and declared driver_opts are both checked, bridge and overlay alike", () => {
    const j = {
      services: {
        existingRouted: { networks: { a: null } },
        existingUnreadable: { networks: { b: null } },
        existingOverlayBad: { networks: { c: null } },
        existingFine: { networks: { d: null } },
        declaredRouted: { networks: { e: null } },
        declaredMtu: { networks: { f: null } },
        nmBad: { network_mode: "lo268-routed" },
      },
      networks: {
        a: { name: "x_a" },
        b: { name: "x_b" },
        c: { name: "x_c" },
        d: { name: "x_d" },
        e: { name: "x_e", driver: "bridge", driver_opts: { "com.docker.network.bridge.gateway_mode_ipv6": "routed" } },
        f: { name: "x_f", driver: "overlay", driver_opts: { "com.docker.network.driver.mtu": "1400" } },
      },
    };
    const existing: Record<string, { driver: string; options: Record<string, unknown> | null }> = {
      x_a: { driver: "bridge", options: { "com.docker.network.bridge.gateway_mode_ipv4": "nat-unprotected" } },
      x_b: { driver: "bridge", options: null },
      x_c: { driver: "overlay", options: { "com.example.unknown": "1" } },
      x_d: { driver: "bridge", options: { "com.docker.network.driver.mtu": "1500" } },
      "lo268-routed": { driver: "bridge", options: { "com.docker.network.bridge.gateway_mode_ipv4": "routed" } },
    };
    const r = lanNetworkRefusals(j as never, (n) => existing[n] ?? null);
    expect(Object.keys(r).sort()).toEqual(["declaredRouted", "existingOverlayBad", "existingRouted", "existingUnreadable", "nmBad"]);
    expect(r.existingUnreadable).toContain("options unreadable");
  });

  it("R2 round 2: a project network must pass on BOTH its declaration and its real state (Compose recreates it on change)", () => {
    const mtu = { "com.docker.network.driver.mtu": "1400" };
    const bad = { "com.docker.network.bridge.gateway_mode_ipv4": "nat-unprotected" };
    const check = (declared: Record<string, unknown>, real: { driver: string; options: Record<string, unknown> | null } | null) =>
      lanNetworkRefusals(
        { services: { app: { networks: { n: null } } }, networks: { n: { name: "p_n", ...declared } } } as never,
        (name) => (name === "p_n" ? real : null),
      ).app;
    // real ok + declaration bad
    expect(check({ driver: "bridge", driver_opts: bad }, { driver: "bridge", options: mtu })).toContain("declared option com.docker.network.bridge.gateway_mode_ipv4");
    // real bad + declaration ok
    expect(check({ driver: "bridge", driver_opts: mtu }, { driver: "bridge", options: bad })).toContain("existing option com.docker.network.bridge.gateway_mode_ipv4");
    // both ok
    expect(check({ driver: "bridge", driver_opts: mtu }, { driver: "bridge", options: mtu })).toBeUndefined();
    // declared driver change bridge -> macvlan on an existing bridge (stub; no LAN driver is created)
    expect(check({ driver: "macvlan" }, { driver: "bridge", options: {} })).toContain("declared driver macvlan");
    // external: only the real state counts
    expect(
      lanNetworkRefusals(
        { services: { app: { networks: { e: null } } }, networks: { e: { name: "ext", external: true, driver_opts: bad } } } as never,
        () => ({ driver: "bridge", options: {} }),
      ),
    ).toEqual({});
  });

  it("R2 round 2: per-service endpoint driver_opts are refused; the default bridge as an external network is refused", () => {
    const r = lanNetworkRefusals(
      { services: { app: { networks: { n: { driver_opts: { "com.example.x": "1" } } } }, ok: { networks: { n: {} } } }, networks: { n: { name: "p_n" } } } as never,
      () => null,
    );
    expect(r.app).toContain("per-service driver_opts are not allowed");
    expect(r.ok).toBeUndefined();
    const dflt = {
      driver: "bridge",
      options: {
        "com.docker.network.bridge.default_bridge": "true",
        "com.docker.network.bridge.host_binding_ipv4": "0.0.0.0",
        "com.docker.network.bridge.name": "docker0",
      },
    };
    const ext = lanNetworkRefusals({ services: { app: { networks: { b: null } } }, networks: { b: { name: "bridge", external: true } } } as never, () => dflt);
    expect(ext.app).toContain("network bridge: existing option");
  });

  it("detects every way a service can drive the host Docker daemon", () => {
    const svc = (v: unknown, env: Record<string, string> = {}) => ({ services: { app: { volumes: v as never, environment: env } } });
    const yes = [
      svc([{ type: "bind", source: "/var/run", target: "/var/run" }]),
      svc([{ type: "bind", source: "/", target: "/host" }]),
      svc([{ type: "bind", source: "/run", target: "/r" }]),
      svc([{ type: "bind", source: path.join(os.homedir(), ".docker"), target: "/d" }]),
      svc([{ type: "bind", source: "/tmp/other.sock", target: "/x" }]),
      svc([{ type: "bind", source: "/srv/x", target: "/var/run/docker.sock" }]),
      { ...svc([{ type: "volume", source: "sockvol", target: "/s" }]), volumes: { sockvol: { driver_opts: { type: "none", o: "bind", device: "/var/run/docker.sock" } } } },
      svc([], { DOCKER_HOST: "tcp://host.docker.internal:2375" }),
      svc([], { DOCKER_HOST: "ssh://me@host" }),
    ];
    for (const j of yes) expect(dockerSockServices(j as never), JSON.stringify(j)).toEqual(["app"]);
    const no = [
      svc([{ type: "bind", source: "/srv/data", target: "/data" }]),
      svc([{ type: "volume", source: "pg", target: "/var/lib/postgresql/data" }]),
      svc([], { DOCKER_HOST: "unix:///var/run/docker.sock" }),
    ];
    for (const j of no) expect(dockerSockServices(j as never), JSON.stringify(j)).toEqual([]);
  });

  it("round 5: host control via privileged / pid / ipc / cap_add / devices / secrets / configs / volumes_from (fixpoint)", () => {
    const j = {
      services: {
        a: { privileged: true },
        b: { pid: "host" },
        c: { ipc: "host" },
        d: { cap_add: ["cap_sys_admin"] },
        e: { cap_add: ["ALL"] },
        f: { devices: [{ source: "/dev/fuse" }] },
        g: { secrets: [{ source: "s" }] },
        h: { configs: ["k"] },
        donor: { container_name: "arthai-watchtower", volumes: ["/var/run/docker.sock:/var/run/docker.sock"] },
        v1: { volumes_from: ["donor:ro"] },
        v2: { volumes_from: ["container:arthai-watchtower:rw"] },
        v3: { volumes_from: ["v1"] }, // chain: v3 -> v1 -> donor
        v4: { volumes_from: ["container:not-in-this-project"] }, // external: fail closed
        safe: { cap_add: ["NET_ADMIN"], pid: "service:x", volumes: ["/srv/data:/data"], volumes_from: ["plain"] },
        plain: {},
      },
      secrets: { s: { file: "/var/run/docker.sock" } },
      configs: { k: { file: "/run/containerd" } },
    };
    const control = hostControlServices(j as never);
    expect([...control.keys()].sort()).toEqual(["a", "b", "c", "d", "donor", "e", "f", "g", "h", "v1", "v2", "v3", "v4"]);
    expect(control.get("v3")).toContain("volumes_from v1");
  });

  it("round 5: rootless / Podman / containerd / Docker Desktop raw sockets and their parent dirs", () => {
    const home = os.homedir();
    for (const p of [
      "/run/user/1000/docker.sock",
      "/run/user/1000",
      "/run/user",
      "/run/podman",
      "/run/podman/podman.sock",
      "/run/containerd",
      `${home}/Library/Containers/com.docker.docker/Data`,
      `${home}/Library/Containers/com.docker.docker/Data/docker.raw.sock`,
      `${home}/Library`,
    ]) expect(hostPathReachesSocket(p), p).toBe(true);
    for (const p of ["/run/user-data", "/srv", `${home}/projects`]) expect(hostPathReachesSocket(p), p).toBe(false);
  });

  it("round 5: a sidecar sharing an exposed service's network (service:X / container:X) is treated as reachable", () => {
    const optin = { AUTH_ENABLED: "true", ARTH_ADMIN_TOKEN: "t" };
    const j = (appPorts: object[]) => ({
      services: {
        app: { container_name: "arthai-intelligence", environment: optin, ports: appPorts },
        side: { network_mode: "service:app", volumes: ["/var/run/docker.sock:/var/run/docker.sock"] },
        side2: { network_mode: "container:arthai-intelligence", privileged: true },
      },
    });
    const ins = inspectResolved(j([{ target: 4319, published: "4319", protocol: "tcp" }]) as never);
    expect(ins.disallowed.map((x) => x.service)).toEqual(["app"]);
    expect(ins.sockExposed.sort()).toEqual(["side", "side2"]);
    expect(inspectResolved(j([{ host_ip: "127.0.0.1", target: 4319, published: "4319" }]) as never).sockExposed).toEqual([]);
  });

  it("describeRefusal says why in one line (used by arth setup's spinner)", () => {
    const why = describeRefusal({ ok: false, exposed: [], disallowed: [{ service: "db", detail: "*:5433->5432", target: 5432 }], sockExposed: [], networkRefused: {} });
    expect(why).toBe("db publishes *:5433->5432 beyond 127.0.0.1");
    expect(describeRefusal({ ok: false, exposed: [], disallowed: [], sockExposed: [], networkRefused: { app: "network lan: driver macvlan attaches to the host LAN" } })).toBe(
      "app: network lan: driver macvlan attaches to the host LAN",
    );
    expect(describeRefusal({ ok: false, exposed: [], disallowed: [], sockExposed: [], networkRefused: {}, error: "no such file" })).toContain("no such file");
  });

  it("refuses to rewrite through a symlink that points outside ~/.arthai", () => {
    const realDir = fs.mkdtempSync(path.join(home, "outside-"));
    const target = path.join(realDir, "compose.yml");
    fs.writeFileSync(target, PRE_268);
    fs.symlinkSync(target, file);
    const m = migrateComposeFile(file, { now, config: fakeConfig().run });
    expect(m.error).toMatch(/symlink to .* outside/);
    expect(fs.readFileSync(target, "utf-8")).toBe(PRE_268);
    expect(fs.readdirSync(realDir)).toEqual(["compose.yml"]);
  });

  it("reports a write error (EACCES) cleanly instead of throwing", () => {
    fs.writeFileSync(file, PRE_268);
    const dir = path.dirname(file);
    fs.chmodSync(dir, 0o555);
    try {
      const r = secureComposeFiles([file], { now, config: fakeConfig().run });
      expect(r.ok).toBe(false);
      expect(r.migrations[0].error).toMatch(/EACCES/);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
    expect(fs.readFileSync(file, "utf-8")).toBe(PRE_268);
  });

  it("migrates a symlinked compose at its target (inside ~/.arthai) and keeps the link", () => {
    const realDir = fs.mkdtempSync(path.join(path.dirname(file), "real-"));
    const target = path.join(realDir, "compose.yml");
    fs.writeFileSync(target, PRE_268);
    fs.symlinkSync(target, file);
    const m = migrateComposeFile(file, { now, config: fakeConfig().run });
    expect(m.error).toBeUndefined();
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf-8")).toBe(COMPOSE_YAML);
    expect(fs.readFileSync(`${target}.bak-20261129-060309`, "utf-8")).toBe(PRE_268);
  });

  it("sweeps a temp file left by a killed run (dead PID), never a live run's", () => {
    fs.writeFileSync(file, PRE_268);
    const stale = `${file}.lo-tmp-2147483646-deadbeef`;
    const live = `${file}.lo-tmp-${process.ppid}-cafe0001`;
    fs.writeFileSync(stale, "inline secrets");
    fs.writeFileSync(live, "another run in progress");
    migrateComposeFile(file, { now, config: fakeConfig().run });
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(live)).toBe(true);
  });

  it("fails closed when docker compose itself is unavailable", () => {
    fs.writeFileSync(file, COMPOSE_YAML);
    const r = secureComposeFiles([file], { config: () => ({ ok: false, error: "docker: command not found" }) });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("command not found");
  });
});

describe("warnIfComposeExposed (arth start / arth status / --no-migrate)", () => {
  it("warns loudly for an exposed install and stays quiet for a fixed or missing one", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    fs.writeFileSync(file, PRE_268);
    expect(warnIfComposeExposed(installedComposeFiles(home))).toBe(true);
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain("LAN-EXPOSED");
    expect(out).toContain("arth otel-setup");

    log.mockClear();
    fs.writeFileSync(file, COMPOSE_YAML);
    expect(warnIfComposeExposed(installedComposeFiles(home))).toBe(false);
    fs.rmSync(file);
    expect(warnIfComposeExposed(installedComposeFiles(home))).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it("warns (fails closed) on compose JSON stored in the .yml, with or without Docker", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    fs.writeFileSync(file, '{"services":{"app":{"image":"x","ports":["4319:4319"]}}}\n');
    expect(warnIfComposeExposed([file], fakeConfig().run)).toBe(true);
    expect(warnIfComposeExposed([file], () => ({ ok: false, error: "no docker" }))).toBe(true); // line-scan fallback
  });
});

const hasCompose = (() => {
  try {
    execFileSync("docker", ["compose", "version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

// In CI a missing `docker compose` is a failure, not a silent skip.
it.runIf(!!process.env.CI)("docker compose is available in CI (the real-docker block below must run)", () => {
  expect(hasCompose).toBe(true);
});

describe.skipIf(!hasCompose && !process.env.CI)("real docker compose config (validation is the parser that will run the file)", () => {
  it("migrates the pre-#268 install and Docker confirms nothing is published beyond 127.0.0.1", () => {
    fs.writeFileSync(file, PRE_268);
    const r = secureComposeFiles([file], { now });
    expect(r.error).toBeUndefined();
    expect(r).toMatchObject({ ok: true, exposed: [] });
    expect(fs.readFileSync(file, "utf-8")).toBe(COMPOSE_YAML);
  });

  it("refuses a rewrite Docker rejects: `${A}:3000` with A=0.0.0.0:3000 stays byte-identical", () => {
    const src = 'services:\n  app:\n    image: alpine\n    ports:\n      - "${A}:3000"\n';
    fs.writeFileSync(file, src);
    fs.writeFileSync(path.join(path.dirname(file), ".env"), "A=0.0.0.0:3000\n");
    const r = secureComposeFiles([file], { now });
    expect(r.ok).toBe(false);
    expect(r.migrations[0].error).toMatch(/not valid compose/);
    expect(fs.readFileSync(file, "utf-8")).toBe(src);
    expect(listDir()).toEqual([".env", "docker-compose.yml"]);
    expect(r.exposed.map((x) => x.detail)).toEqual(["0.0.0.0:3000->3000"]);
  });

  it("validates the override with its base (the override alone has no image)", () => {
    const [base, override] = installedComposeFiles(home);
    fs.writeFileSync(base, COMPOSE_YAML);
    fs.writeFileSync(override, 'services:\n  app:\n    ports:\n      - "8080:8080"\n');
    const r = secureComposeFiles([base, override], { now });
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(fs.readFileSync(override, "utf-8")).toContain('"127.0.0.1:8080:8080"');
  });

  it("R3: AUTH_ENABLED, ARTH_ADMIN_TOKEN or both keep nothing: every case migrates, and network_mode: host is refused", () => {
    const withEnv = (extra: string) => PRE_268.replace('      ENGINE_PORT: "4319"', `      ENGINE_PORT: "4319"\n${extra}`);
    const authOnly = withEnv('      AUTH_ENABLED: "true"');
    fs.writeFileSync(file, authOnly);
    expect(secureComposeFiles([file], { now })).toMatchObject({ ok: true });
    expect(fs.readFileSync(file, "utf-8")).not.toBe(authOnly); // migrated

    // Token resolved by Docker from ~/.arthai/.env, as a real install would.
    fs.writeFileSync(path.join(path.dirname(file), ".env"), "ADMIN_TOKEN_FROM_ENV=tok-from-dotenv\n");
    const both = withEnv('      AUTH_ENABLED: "true"\n      ARTH_ADMIN_TOKEN: ${ADMIN_TOKEN_FROM_ENV:-}');
    fs.writeFileSync(file, both);
    const r = secureComposeFiles([file], { now });
    expect(r).toMatchObject({ ok: true, exposed: [] });
    expect(r.migrations[0].lanOptInIgnored).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).toBe(both.replace('"4319:4319", "3100:3000"', '"127.0.0.1:4319:4319", "127.0.0.1:3100:3000"'));
    expect(JSON.stringify(r)).not.toContain("tok-from-dotenv");

    const emptyToken = withEnv('      AUTH_ENABLED: "true"\n      ARTH_ADMIN_TOKEN: ${UNSET_ADMIN_TOKEN:-}');
    fs.writeFileSync(file, emptyToken);
    expect(secureComposeFiles([file], { now })).toMatchObject({ ok: true });
    expect(fs.readFileSync(file, "utf-8")).not.toBe(emptyToken); // migrated

    fs.writeFileSync(file, "services:\n  app:\n    image: alpine\n    network_mode: host\n");
    expect(secureComposeFiles([file], { now }).ok).toBe(false);
  });

  const OPT_IN_ENV = 'x-optin: &optin\n  AUTH_ENABLED: "true"\n  ARTH_ADMIN_TOKEN: tok\n';

  it("the former opt-in env shared through a YAML anchor keeps nothing: app, dashboard and Postgres all migrated", () => {
    const src =
      OPT_IN_ENV +
      'services:\n  app:\n    image: alpine\n    environment: *optin\n    ports: ["4319:4319", "3100:3000"]\n' +
      '  db:\n    image: postgres:15-alpine\n    environment: *optin\n    ports:\n      - "5432:5432"\n';
    fs.writeFileSync(file, src);
    const r = secureComposeFiles([file], { now });
    expect(r.error).toBeUndefined();
    expect(r).toMatchObject({ ok: true, exposed: [] });
    const out = fs.readFileSync(file, "utf-8");
    expect(out).toContain('ports: ["127.0.0.1:4319:4319", "127.0.0.1:3100:3000"]');
    expect(out).toContain('- "127.0.0.1:5432:5432"');
  });

  it("the former opt-in on a non-app service keeps nothing either", () => {
    const src = OPT_IN_ENV + 'services:\n  engine:\n    image: alpine\n    environment: *optin\n    ports:\n      - "4319:4319"\n';
    fs.writeFileSync(file, src);
    const r = secureComposeFiles([file], { now });
    expect(r).toMatchObject({ ok: true, exposed: [] });
    expect(fs.readFileSync(file, "utf-8")).toContain('- "127.0.0.1:4319:4319"');
  });

  it("R4: base + override mounting docker.sock on a LAN-published app is refused as written, and fine once migrated", () => {
    const [base, override] = installedComposeFiles(home);
    const src = OPT_IN_ENV + 'services:\n  app:\n    image: alpine\n    environment: *optin\n    ports: ["4319:4319"]\n';
    fs.writeFileSync(base, src);
    fs.writeFileSync(override, "services:\n  app:\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n");
    expect(checkStartable([base, override])).toMatchObject({ ok: false, sockExposed: ["app"] });
    expect(fs.readFileSync(base, "utf-8")).toBe(src);
    // Loopback-only + docker.sock (what cloud-setup ships) is fine.
    fs.writeFileSync(base, COMPOSE_YAML);
    expect(secureComposeFiles([base, override], { now })).toMatchObject({ ok: true, sockExposed: [] });
  });

  it("arth start/status warnings use Docker's model: .env-resolved host IPs and include: files", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = path.dirname(file);
    fs.writeFileSync(path.join(dir, ".env"), "BIND=0.0.0.0\nHIP=0.0.0.0\n");
    const cases = [
      'services:\n  app:\n    image: alpine\n    ports:\n      - "${BIND:-127.0.0.1}:4319:4319"\n',
      'services:\n  app:\n    image: alpine\n    ports:\n      - target: 4319\n        published: "4319"\n        host_ip: "${HIP:-127.0.0.1}"\n',
      'include:\n  - extra.yml\nservices:\n  app:\n    image: alpine\n',
    ];
    fs.writeFileSync(path.join(dir, "extra.yml"), 'services:\n  side:\n    image: alpine\n    ports:\n      - "9999:80"\n');
    for (const src of cases) {
      fs.writeFileSync(file, src);
      expect(composeExposure(file), src).toEqual([]); // the line scan alone is silent here
      log.mockClear();
      expect(warnIfComposeExposed([file]), src).toBe(true);
      expect(log.mock.calls.flat().join("\n")).toContain("LAN-EXPOSED");
    }
  });

  it("H1/R3: an AUTH + token env in the override keeps nothing; the started set is refused either way", () => {
    const [base, override] = installedComposeFiles(home);
    fs.writeFileSync(base, 'services:\n  app:\n    image: alpine\n    ports: ["4319:4319"]\n');
    fs.writeFileSync(override, 'services:\n  app:\n    environment:\n      AUTH_ENABLED: "true"\n      ARTH_ADMIN_TOKEN: tok\n');
    expect(checkStartable([base, override])).toMatchObject({ ok: false });
    expect(checkStartable([base])).toMatchObject({ ok: false });
  });

  it("M1: docker.sock reached through /var/run, a driver_opts named volume, a *.sock target or DOCKER_HOST=tcp is refused on an exposed service", () => {
    const optin = '    environment:\n      AUTH_ENABLED: "true"\n      ARTH_ADMIN_TOKEN: tok\n';
    const cases = [
      ["/var/run:/var/run", '    volumes:\n      - /var/run:/var/run\n', ""],
      ["named volume", '    volumes:\n      - sockvol:/s\n', 'volumes:\n  sockvol:\n    driver: local\n    driver_opts:\n      type: none\n      o: bind\n      device: /var/run/docker.sock\n'],
      ["*.sock target", '    volumes:\n      - /srv/whatever:/var/run/docker.sock\n', ""],
      ["DOCKER_HOST tcp", '', ""],
    ] as const;
    for (const [name, vols, top] of cases) {
      const env = name === "DOCKER_HOST tcp" ? optin + "      DOCKER_HOST: tcp://host.docker.internal:2375\n" : optin;
      fs.writeFileSync(file, `services:\n  app:\n    image: alpine\n${env}    ports: ["4319:4319"]\n${vols}${top}`);
      expect(checkStartable([file]), name).toMatchObject({ ok: false, sockExposed: ["app"] });
    }
    // The same mounts on a loopback-only stack are fine (cloud-setup's own override).
    fs.writeFileSync(file, 'services:\n  app:\n    image: alpine\n    ports: ["127.0.0.1:4319:4319"]\n    volumes:\n      - /var/run:/var/run\n');
    expect(checkStartable([file])).toMatchObject({ ok: true, sockExposed: [] });
  });

  it("4319/udp and 4319/tcp are both migrated, AUTH + token or not", () => {
    fs.writeFileSync(file, 'services:\n  app:\n    image: alpine\n    environment:\n      AUTH_ENABLED: "true"\n      ARTH_ADMIN_TOKEN: tok\n    ports:\n      - "4319:4319/udp"\n      - "4319:4319"\n');
    const r = secureComposeFiles([file], { now });
    expect(r).toMatchObject({ ok: true, exposed: [] });
    expect(fs.readFileSync(file, "utf-8")).toContain('"127.0.0.1:4319:4319/udp"');
  });

  it("checks services behind `profiles:` too (config drops them without --profile '*')", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dbg =
      'services:\n  app:\n    image: alpine\n    ports: ["127.0.0.1:4319:4319"]\n' +
      '  dbg:\n    image: alpine\n    profiles: [debug]\n    ports: ["9999:9999"]\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n';
    fs.writeFileSync(file, dbg);
    const c = checkStartable([file]);
    expect(c).toMatchObject({ ok: false, sockExposed: ["dbg"] });
    expect(c.disallowed.map((x) => `${x.service}:${x.detail}`)).toEqual(["dbg:*:9999->9999"]);
    expect(warnIfComposeExposed([file])).toBe(true);
    expect(log.mock.calls.flat().join("\n")).toContain("dbg: *:9999->9999");

    // A profiled `app` with the former opt-in env is migrated too.
    const profiledApp =
      'services:\n  app:\n    image: alpine\n    profiles: [engine]\n    environment:\n      AUTH_ENABLED: "true"\n      ARTH_ADMIN_TOKEN: tok\n' +
      '    ports: ["4319:4319", "3100:3000"]\n';
    fs.writeFileSync(file, profiledApp);
    const r = secureComposeFiles([file], { now });
    expect(r).toMatchObject({ ok: true, exposed: [] });
    expect(fs.readFileSync(file, "utf-8")).toContain('ports: ["127.0.0.1:4319:4319", "127.0.0.1:3100:3000"]');
  });

  const OPTED = '    environment:\n      AUTH_ENABLED: "true"\n      ARTH_ADMIN_TOKEN: tok\n    ports: ["4319:4319"]\n';

  it("HIGH-1/R4: volumes_from the SHIPPED template's watchtower (docker.sock donor) is reported on a LAN-published app", () => {
    const [base, override] = installedComposeFiles(home);
    const shipped = COMPOSE_YAML.replace('"127.0.0.1:4319:4319"', '"4319:4319"').replace(
      '      ENGINE_PORT: "4319"',
      '      ENGINE_PORT: "4319"\n      AUTH_ENABLED: "true"\n      ARTH_ADMIN_TOKEN: tok',
    );
    fs.writeFileSync(base, shipped);
    expect(checkStartable([base])).toMatchObject({ ok: false, sockExposed: [] }); // R1 refuses 4319 on its own
    for (const ref of ["watchtower", "watchtower:ro", "container:arthai-watchtower"]) {
      fs.writeFileSync(override, `services:\n  app:\n    volumes_from:\n      - "${ref}"\n`);
      const c = checkStartable([base, override]);
      expect(c, ref).toMatchObject({ ok: false, sockExposed: ["app"] });
      expect(c.hostControl?.app, ref).toContain("volumes_from");
    }
  });

  it("MEDIUM-3: a secret or config whose file is the Docker socket is refused on an exposed service", () => {
    for (const kind of ["secrets", "configs"]) {
      fs.writeFileSync(file, `services:\n  app:\n    image: alpine\n${OPTED}    ${kind}: [x]\n${kind}:\n  x:\n    file: /var/run/docker.sock\n`);
      expect(checkStartable([file]), kind).toMatchObject({ ok: false, sockExposed: ["app"] });
    }
  });

  it("MEDIUM-4: binds of rootless / Podman / containerd / Docker Desktop socket dirs are refused on an exposed service", () => {
    for (const src of ["/run/user/1000", "/run/podman", "/run/containerd", "~/Library/Containers/com.docker.docker/Data"]) {
      fs.writeFileSync(file, `services:\n  app:\n    image: alpine\n${OPTED}    volumes:\n      - ${src}:/h\n`);
      expect(checkStartable([file]), src).toMatchObject({ ok: false, sockExposed: ["app"] });
    }
  });

  it("MEDIUM-5 (owner decision): privileged / pid: host / ipc: host / cap_add SYS_ADMIN|ALL / devices are refused on an exposed service, fine on loopback", () => {
    const cases = ["    privileged: true\n", "    pid: host\n", "    ipc: host\n", "    cap_add: [SYS_ADMIN]\n", "    cap_add: [ALL]\n", "    devices:\n      - /dev/null:/dev/fakedev\n"];
    for (const extra of cases) {
      fs.writeFileSync(file, `services:\n  app:\n    image: alpine\n${OPTED}${extra}`);
      expect(checkStartable([file]), extra).toMatchObject({ ok: false, sockExposed: ["app"] });
      fs.writeFileSync(file, `services:\n  app:\n    image: alpine\n    ports: ["127.0.0.1:4319:4319"]\n${extra}`);
      expect(checkStartable([file]), `loopback ${extra}`).toMatchObject({ ok: true });
    }
  });

  it("LOW-6: a docker.sock sidecar on `network_mode: service:app` is refused when app is published beyond loopback", () => {
    const side = '  side:\n    image: alpine\n    network_mode: "service:app"\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n';
    fs.writeFileSync(file, `services:\n  app:\n    image: alpine\n${OPTED}${side}`);
    expect(checkStartable([file])).toMatchObject({ ok: false, sockExposed: ["side"] });
    fs.writeFileSync(file, `services:\n  app:\n    image: alpine\n    ports: ["127.0.0.1:4319:4319"]\n${side}`);
    expect(checkStartable([file])).toMatchObject({ ok: true });
  });

  it("MEDIUM-2: paths with a space or `$(…)` reach `up` as the exact argv the check used; nothing is executed", () => {
    // A shell would run `id>lo268-PWNED` in the cwd and split the path at the space.
    const marker = path.join(process.cwd(), "lo268-PWNED");
    const odd = path.join(path.dirname(file), "has space $(id>lo268-PWNED)");
    fs.mkdirSync(odd);
    const f = path.join(odd, "docker-compose.yml");
    fs.writeFileSync(f, 'name: lo268-argv\nservices:\n  argvprobe:\n    image: alpine\n');
    const seen: string[][] = [];
    expect(composeUp([f], { run: (bin, args) => seen.push([bin, ...args]) })).toBe(true);
    expect(seen).toEqual([["docker", ...composeUpArgs([f])]]);
    expect(seen[0]).toContain(f);
    expect(seen[0][seen[0].indexOf("--project-directory") + 1]).toBe(odd);
    expect(fs.existsSync(marker)).toBe(false);
    // Docker resolves those same argv (minus `up -d`) to the probe file.
    const argv = seen[0].slice(1, -2);
    const out = execFileSync("docker", [...argv, "config", "--services"], { encoding: "utf-8" });
    expect(out.trim()).toBe("argvprobe");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("R2: networks with driver macvlan / ipvlan / host and network_mode: host are refused", () => {
    for (const driver of ["macvlan", "ipvlan", "host"]) {
      fs.writeFileSync(file, `services:\n  app:\n    image: alpine\n    networks: [lan]\nnetworks:\n  lan:\n    driver: ${driver}\n`);
      const c = checkStartable([file]);
      expect(c, driver).toMatchObject({ ok: false, exposed: [] });
      expect(c.networkRefused.app, driver).toContain(`driver ${driver}`);
    }
    fs.writeFileSync(file, "services:\n  app:\n    image: alpine\n    network_mode: host\n");
    expect(checkStartable([file])).toMatchObject({ ok: false });
    // A project bridge network is fine.
    fs.writeFileSync(file, "services:\n  app:\n    image: alpine\n    networks: [lan]\nnetworks:\n  lan:\n    driver: bridge\n");
    expect(checkStartable([file])).toMatchObject({ ok: true });
  });

  it("R2: an external network is inspected with docker: unreadable is refused, bridge is fine", () => {
    fs.writeFileSync(file, "services:\n  app:\n    image: alpine\n    networks: [ext]\nnetworks:\n  ext:\n    external: true\n    name: lo268-missing-net\n");
    const c = checkStartable([file]);
    expect(c).toMatchObject({ ok: false });
    expect(c.networkRefused.app).toContain("driver unreadable");
    execFileSync("docker", ["network", "create", "--driver", "bridge", "lo268-extbr"], { stdio: "ignore" });
    try {
      fs.writeFileSync(file, "services:\n  app:\n    image: alpine\n    networks: [ext]\nnetworks:\n  ext:\n    external: true\n    name: lo268-extbr\n");
      expect(checkStartable([file])).toMatchObject({ ok: true, networkRefused: {} });
    } finally {
      execFileSync("docker", ["network", "rm", "lo268-extbr"], { stdio: "ignore" });
    }
  });

  it("R2 round 8 (real docker config): network_mode <bridge name> ok; <macvlan name>, name-matched macvlan (stubbed) and driver weave refused; the shipped template ok", () => {
    const realOrStub = (stub: Record<string, string>) => (n: string) => (stub[n] ? { driver: stub[n], options: {} } : dockerNetworkInspect(n));
    execFileSync("docker", ["network", "create", "--driver", "bridge", "lo268-br"], { stdio: "ignore" });
    try {
      fs.writeFileSync(file, "services:\n  app:\n    image: alpine\n    network_mode: lo268-br\n");
      expect(checkStartable([file])).toMatchObject({ ok: true, networkRefused: {} });
      // macvlan needs a parent interface: stub the inspector for that name only.
      fs.writeFileSync(file, "services:\n  app:\n    image: alpine\n    network_mode: lo268-mv\n");
      const lan = checkStartable([file], dockerComposeConfig, realOrStub({ "lo268-mv": "macvlan" }));
      expect(lan.ok).toBe(false);
      expect(lan.networkRefused.app).toContain("network_mode lo268-mv: existing driver macvlan");
      fs.writeFileSync(file, "services:\n  app:\n    image: alpine\n    networks: [n]\nnetworks:\n  n:\n    name: lo268-mv\n    driver: bridge\n");
      const named = checkStartable([file], dockerComposeConfig, realOrStub({ "lo268-mv": "macvlan" }));
      expect(named.networkRefused.app).toContain("network lo268-mv: existing driver macvlan");
    } finally {
      execFileSync("docker", ["network", "rm", "lo268-br"], { stdio: "ignore" });
    }
    fs.writeFileSync(file, "services:\n  app:\n    image: alpine\n    networks: [w]\nnetworks:\n  w:\n    driver: weave\n");
    const weave = checkStartable([file]);
    expect(weave.ok).toBe(false);
    expect(weave.networkRefused.app).toContain("driver weave");
    fs.writeFileSync(file, COMPOSE_YAML);
    expect(checkStartable([file])).toMatchObject({ ok: true, networkRefused: {} });
  });

  it("R2 options (real docker config): nat-unprotected / routed / unknown key refused, mtu only ok; shipped template and repo compose files ok", () => {
    const net = (opts: string) =>
      `services:\n  app:\n    image: alpine\n    ports: ["127.0.0.1:4319:4319"]\n    networks: [n]\nnetworks:\n  n:\n    driver: bridge\n    enable_ipv6: true\n    driver_opts:\n${opts}`;
    const cases: [string, string, boolean][] = [
      ["nat-unprotected", "      com.docker.network.bridge.gateway_mode_ipv4: nat-unprotected\n", false],
      ["routed v6", "      com.docker.network.bridge.gateway_mode_ipv6: routed\n", false],
      ["unknown key", "      com.example.lan: \"1\"\n", false],
      ["mtu only", "      com.docker.network.driver.mtu: \"1400\"\n", true],
    ];
    for (const [name, opts, ok] of cases) {
      fs.writeFileSync(file, net(opts));
      const c = checkStartable([file]);
      expect(c.ok, name).toBe(ok);
      if (!ok) expect(c.networkRefused.app, name).toMatch(/option /);
    }
    fs.writeFileSync(file, COMPOSE_YAML);
    expect(checkStartable([file])).toMatchObject({ ok: true, networkRefused: {} });
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
    // docker-compose.production.yml joins the external `arth_shared` (the user creates it with
    // `docker network create arth_shared`, a plain bridge): stub it, never create or touch it here.
    const inspect = (n: string) => (n === "arth_shared" ? { driver: "bridge", options: {} } : dockerNetworkInspect(n));
    for (const f of ["docker-compose.yml", "docker-compose.production.yml"]) {
      const c = checkStartable([path.join(repo, f)], dockerComposeConfig, inspect);
      expect(c.networkRefused, f).toEqual({});
      expect(c.ok, `${f}: ${c.error ?? ""}`).toBe(true);
    }
  });

  it("R2 options: an existing network whose real options are not allow-listed is refused via the real inspector", () => {
    // A harmless, unknown option key (no container is attached, nothing is published). gateway_mode
    // values like nat-unprotected need Docker >= 28, so they are covered by the stubbed cases above.
    execFileSync("docker", ["network", "create", "--driver", "bridge", "-o", "com.example.lan=1", "lo268-optx"], { stdio: "ignore" });
    try {
      expect(dockerNetworkInspect("lo268-optx")).toEqual({ driver: "bridge", options: { "com.example.lan": "1" } });
      fs.writeFileSync(file, "services:\n  app:\n    image: alpine\n    network_mode: lo268-optx\n");
      const c = checkStartable([file]);
      expect(c.ok).toBe(false);
      expect(c.networkRefused.app).toContain("option com.example.lan is not allowed");
      // Declared under its real name with clean driver_opts: the REAL options still refuse it.
      fs.writeFileSync(file, "services:\n  app:\n    image: alpine\n    networks: [n]\nnetworks:\n  n:\n    name: lo268-optx\n    driver: bridge\n");
      expect(checkStartable([file]).networkRefused.app).toContain("option com.example.lan is not allowed");
    } finally {
      execFileSync("docker", ["network", "rm", "lo268-optx"], { stdio: "ignore" });
    }
  });

  it("R2 round 2 (real docker): an existing mtu-only network re-declared with a bad option is refused, even though the real network is fine", () => {
    execFileSync("docker", ["network", "create", "--driver", "bridge", "-o", "com.docker.network.driver.mtu=1400", "lo268-recreate"], { stdio: "ignore" });
    try {
      const decl = (opts: string) => `services:\n  app:\n    image: alpine\n    networks: [n]\nnetworks:\n  n:\n    name: lo268-recreate\n    driver: bridge\n    driver_opts:\n${opts}`;
      fs.writeFileSync(file, decl('      com.docker.network.driver.mtu: "1400"\n'));
      expect(checkStartable([file])).toMatchObject({ ok: true, networkRefused: {} });
      fs.writeFileSync(file, decl("      com.docker.network.bridge.gateway_mode_ipv4: nat-unprotected\n"));
      const c = checkStartable([file]);
      expect(c.ok).toBe(false);
      expect(c.networkRefused.app).toContain("declared option com.docker.network.bridge.gateway_mode_ipv4=nat-unprotected");
      fs.writeFileSync(file, decl("      com.docker.network.bridge.name: br-lo268\n"));
      expect(checkStartable([file]).networkRefused.app).toContain("com.docker.network.bridge.name is not allowed");
      fs.writeFileSync(file, 'services:\n  app:\n    image: alpine\n    networks:\n      n:\n        driver_opts:\n          com.example.x: "1"\nnetworks:\n  n:\n    name: lo268-recreate\n');
      expect(checkStartable([file]).networkRefused.app).toContain("per-service driver_opts are not allowed");
    } finally {
      execFileSync("docker", ["network", "rm", "lo268-recreate"], { stdio: "ignore" });
    }
  });
});
