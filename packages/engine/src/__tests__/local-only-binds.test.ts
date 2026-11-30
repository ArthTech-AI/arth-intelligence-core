/**
 * Local-only bind guard (scripts/check-local-only-binds.ts).
 *
 * Nothing we ship may expose a user's machine to the LAN: auth is off by
 * default and the admin export is open while ARTH_ADMIN_TOKEN is unset, so any
 * 0.0.0.0 publish hands the LAN the dashboard, prompts and admin export.
 *
 *   1. Repo gate: every tracked compose file, CLI compose template, doc,
 *      Dockerfile/entrypoint and server invocation is loopback-scoped.
 *   2. Detector fixtures: each rule fires on the bad shape and passes the fixed one,
 *      so the gate cannot go green by silently matching nothing.
 *
 * Does NOT require a database.
 */

import { describe, it, expect } from "vitest";

import {
  scanRepo,
  scanFile,
  formatHits,
  isLoopbackMapping,
  hasLoopbackDefault,
  listTrackedFiles,
  isScannable,
} from "../../../../scripts/check-local-only-binds.js";

describe("local-only bind guard — repo gate", () => {
  it("finds no LAN-exposing host port mapping or server bind in tracked files", () => {
    const hits = scanRepo();
    expect(hits, `LAN-exposing binds:\n${formatHits(hits)}`).toEqual([]);
  });

  it("actually scans the files that publish ports or bind servers", () => {
    const scanned = listTrackedFiles().filter(isScannable);
    for (const f of [
      "docker-compose.yml",
      "docker-compose.production.yml",
      "Dockerfile",
      "docker-entrypoint.sh",
      "README.md",
      "packages/cli/src/commands/otel-setup.ts",
      "ee/packages/cloud/src/cli/cloud-setup.ts",
      "packages/cli/src/commands/start.ts",
      "packages/dashboard/package.json",
      "packages/engine/src/server.ts",
    ]) {
      expect(scanned, f).toContain(f);
    }
  });
});

describe("local-only bind guard — port mappings", () => {
  it.each([
    ["127.0.0.1:4319:4319", true],
    ['"127.0.0.1:3000:3000"', true],
    ["[::1]:4319:4319", true],
    ["4319:4319", false],
    ['"5433:5432"', false],
    ["0.0.0.0:3000:3000", false],
    ["4319", false],
    ["192.168.1.5:3000:3000", false],
  ])("isLoopbackMapping(%s) === %s", (value, ok) => {
    expect(isLoopbackMapping(value)).toBe(ok);
  });

  it("flags block-list compose ports without 127.0.0.1", () => {
    const bad = `services:\n  app:\n    ports:\n      - "4319:4319"\n      - "127.0.0.1:3000:3000"\n    environment:\n      A: "1"\n`;
    const hits = scanFile("docker-compose.production.yml", bad);
    expect(hits.map((h) => h.line)).toEqual([4]);
  });

  it("flags inline compose ports, including compose YAML inside a CLI template string", () => {
    const ts = 'const COMPOSE_YAML = `services:\n  app:\n    ports: ["4319:4319", "3100:3000"]\n`;\n';
    // One hit per offending line (both entries sit on line 3).
    expect(scanFile("packages/cli/src/commands/otel-setup.ts", ts).map((h) => h.line)).toEqual([3]);
    const fixed = 'const COMPOSE_YAML = `services:\n  app:\n    ports: ["127.0.0.1:4319:4319", "127.0.0.1:3100:3000"]\n`;\n';
    expect(scanFile("packages/cli/src/commands/otel-setup.ts", fixed)).toEqual([]);
  });

  it("ignores commented-out mappings (the deliberate-exposure example)", () => {
    expect(scanFile("docker-compose.yml", `    #   - "4319:4319"\n`)).toEqual([]);
  });

  it("flags long-syntax ports without host_ip: 127.0.0.1", () => {
    const bad = `    ports:\n      - target: 3000\n        published: 3000\n`;
    const good = `    ports:\n      - target: 3000\n        published: 3000\n        host_ip: 127.0.0.1\n`;
    expect(scanFile("docker-compose.yml", bad)).toHaveLength(1);
    expect(scanFile("docker-compose.yml", good)).toEqual([]);
  });

  it("flags docker run -p without 127.0.0.1 in docs, and ignores unrelated -p flags", () => {
    expect(scanFile("README.md", "docker run -d -p 3000:3000 arthai/intelligence:latest\n")).toHaveLength(1);
    expect(scanFile("README.md", "docker run -d -p 127.0.0.1:3000:3000 arthai/intelligence:latest\n")).toEqual([]);
    expect(scanFile("scripts/x.sh", "mkdir -p /tmp/arth\n")).toEqual([]);
  });

  it("allowlists GitHub workflow service containers (ephemeral runners)", () => {
    expect(scanFile(".github/workflows/e2e.yml", `    ports:\n      - "5432:5432"\n`)).toEqual([]);
  });
});

describe("local-only bind guard — server binds", () => {
  it("flags serve() without hostname, passes an explicit loopback default", () => {
    expect(scanFile("packages/engine/src/server.ts", "serve({ fetch: app.fetch, port: PORT }, cb);\n")).toHaveLength(1);
    const fixed =
      'const HOST = process.env.ENGINE_HOST || "127.0.0.1";\nserve({ fetch: app.fetch, port: PORT, hostname: HOST }, cb);\n';
    expect(scanFile("packages/engine/src/server.ts", fixed)).toEqual([]);
  });

  it("flags serve() whose hostname defaults to a wildcard", () => {
    const bad = 'const HOST = process.env.ENGINE_HOST ?? "0.0.0.0";\nserve({ fetch: app.fetch, port: PORT, hostname: HOST });\n';
    expect(scanFile("packages/engine/src/x.ts", bad).length).toBeGreaterThan(0);
  });

  it("flags .listen(port) and .listen(port, cb); passes .listen(port, '127.0.0.1')", () => {
    expect(scanFile("packages/x/src/a.ts", "server.listen(PORT);\n")).toHaveLength(1);
    expect(scanFile("packages/x/src/a.ts", "server.listen(PORT, () => ready());\n")).toHaveLength(1);
    expect(scanFile("packages/x/src/a.ts", 'server.listen(PORT, "127.0.0.1", () => ready());\n')).toEqual([]);
  });

  it("flags next dev/start without -H 127.0.0.1 (spawn args, npx, package.json scripts)", () => {
    expect(scanFile("packages/cli/src/commands/start.ts", 'spawn("npx", ["next", "dev", "-p", String(p)]);\n')).toHaveLength(1);
    expect(
      scanFile("packages/cli/src/commands/start.ts", 'spawn("npx", ["next", "dev", "-H", "127.0.0.1", "-p", String(p)]);\n'),
    ).toEqual([]);
    expect(scanFile("packages/dashboard/package.json", '    "dev": "next dev --port 3000",\n')).toHaveLength(1);
    expect(scanFile("packages/dashboard/package.json", '    "dev": "next dev -H 127.0.0.1 --port 3000",\n')).toEqual([]);
    expect(scanFile("packages/dashboard/playwright.local.config.ts", "command: `npx next dev --port ${PORT}`,\n")).toHaveLength(1);
  });

  it("does not treat pkill/pgrep 'next dev' process matching as an invocation", () => {
    expect(scanFile("packages/cli/src/commands/stop.ts", `execSync('pgrep -f "next dev" 2>/dev/null || true');\n`)).toEqual([]);
  });

  it("flags explicit wildcard binds outside the in-container allowlist", () => {
    expect(scanFile("docker-compose.yml", "      ENGINE_HOST: 0.0.0.0\n")).toHaveLength(1);
    expect(scanFile("Dockerfile", "ENV ENGINE_HOST=0.0.0.0\n")).toEqual([]);
    expect(scanFile("docker-entrypoint.sh", "npx next start -H 0.0.0.0 --port 3000 &\n")).toEqual([]);
    expect(scanFile("scripts/other.sh", "npx next start -H 0.0.0.0 --port 3000 &\n").length).toBeGreaterThan(0);
  });

  it("hasLoopbackDefault resolves literals, || fallbacks and identifiers", () => {
    expect(hasLoopbackDefault('"127.0.0.1"', "")).toBe(true);
    expect(hasLoopbackDefault('process.env.H || "localhost"', "")).toBe(true);
    expect(hasLoopbackDefault("HOST", 'const HOST = process.env.H || "127.0.0.1";')).toBe(true);
    expect(hasLoopbackDefault("HOST", "const HOST = process.env.H;")).toBe(false);
    expect(hasLoopbackDefault("process.env.H", "")).toBe(false);
  });
});

// ─── Review round 1 (PR #268): bypasses that must now be caught ──────────────

describe("local-only bind guard — env-derived hosts must use || (BLOCKER 2)", () => {
  it("rejects process.env.X ?? '127.0.0.1' (ENGINE_HOST='' would bind ::)", () => {
    expect(hasLoopbackDefault('process.env.ENGINE_HOST ?? "127.0.0.1"', "")).toBe(false);
    expect(hasLoopbackDefault("HOST", 'const HOST = process.env.ENGINE_HOST ?? "127.0.0.1";')).toBe(false);
    const bad = 'const HOST = process.env.ENGINE_HOST ?? "127.0.0.1";\nserve({ fetch: app.fetch, port: PORT, hostname: HOST });\n';
    expect(scanFile("packages/engine/src/server.ts", bad)).toHaveLength(1);
  });

  it("accepts shell ${VAR:-127.0.0.1} defaults and rejects ${VAR:-0.0.0.0} / bare ${VAR}", () => {
    expect(scanFile("packages/dashboard/package.json", '    "dev": "next dev -H ${ARTH_DASHBOARD_HOST:-127.0.0.1} --port 3000",\n')).toEqual([]);
    expect(scanFile("packages/dashboard/package.json", '    "dev": "next dev -H ${ARTH_DASHBOARD_HOST:-0.0.0.0} --port 3000",\n').length).toBeGreaterThan(0);
    expect(scanFile("packages/dashboard/package.json", '    "dev": "next dev -H ${ARTH_DASHBOARD_HOST} --port 3000",\n')).toHaveLength(1);
  });
});

describe("local-only bind guard — compose long syntax and host_ip", () => {
  it("bounds the host_ip lookahead to the current list item", () => {
    const bad = [
      "    ports:",
      "      - target: 3000",
      "        published: 3000",
      "      - target: 4319",
      "        published: 4319",
      "        host_ip: 127.0.0.1",
    ].join("\n");
    const hits = scanFile("docker-compose.yml", bad);
    expect(hits.map((h) => h.line)).toEqual([2]);
  });

  it("anchors host_ip to exactly 127.0.0.1 (127.0.0.100 does not pass)", () => {
    const bad = "    ports:\n      - target: 3000\n        published: 3000\n        host_ip: 127.0.0.100\n";
    expect(scanFile("docker-compose.yml", bad)).toHaveLength(1);
    expect(isLoopbackMapping("127.0.0.100:3000:3000")).toBe(false);
  });
});

describe("local-only bind guard — next dev|start in any command form", () => {
  const f = "packages/x/src/run.ts";
  it.each([
    ["pnpm next", "execSync('pnpm next start --port 3000');\n"],
    ["pnpm exec next", "execSync('pnpm exec next dev -p 3000');\n"],
    ["chained command", "execSync('next build && next start -p 3000');\n"],
    ["spawn('next', ['start'])", "spawn('next', ['start', '-p', '3000']);\n"],
    ["execSync with -H on a different command", "execSync('next dev -H 127.0.0.1 & next start -p 3001 && echo -H 127.0.0.1');\n"],
    ["localhost.evil.com", "execSync('next start -H localhost.evil.com');\n"],
    ["127.0.0.100", "execSync('next start -H 127.0.0.100');\n"],
  ])("flags %s", (_name, src) => {
    expect(scanFile(f, src).length).toBeGreaterThan(0);
  });

  it.each([
    ["pnpm exec next -H", "execSync('pnpm exec next dev -H 127.0.0.1 -p 3000');\n"],
    ["--hostname=", "execSync('next start --hostname=127.0.0.1');\n"],
    ["spawn args with -H", "spawn('next', ['start', '-H', '127.0.0.1']);\n"],
    ["identifier with || default", 'const h = process.env.ARTH_DASHBOARD_HOST || "127.0.0.1";\nspawn("npx", ["next", "dev", "-H", h, "-p", "3000"]);\n'],
  ])("passes %s", (_name, src) => {
    expect(scanFile(f, src)).toEqual([]);
  });

  it("flags an identifier host whose default is ?? (empty string keeps a wildcard bind)", () => {
    const src = 'const h = process.env.ARTH_DASHBOARD_HOST ?? "127.0.0.1";\nspawn("npx", ["next", "dev", "-H", h]);\n';
    expect(scanFile(f, src)).toHaveLength(1);
  });

  it("checks fenced Markdown commands but not bare process-name mentions", () => {
    expect(scanFile("docs/x.md", "```sh\npnpm exec next start -p 3000\n```\n")).toHaveLength(1);
    expect(scanFile("docs/x.md", "Is `next dev` running?\n")).toEqual([]);
    expect(scanFile("docs/x.md", "Run `next dev --port 3000` first.\n")).toHaveLength(1);
  });
});

describe("local-only bind guard — compose and docker forms", () => {
  it("flags multi-line flow sequences entry by entry", () => {
    const bad = '    ports: [\n      "127.0.0.1:4319:4319",\n      "3000:3000"\n    ]\n';
    expect(scanFile("docker-compose.yml", bad).map((h) => h.line)).toEqual([3]);
    const good = '    ports: [\n      "127.0.0.1:4319:4319",\n      "127.0.0.1:3000:3000"\n    ]\n';
    expect(scanFile("docker-compose.yml", good)).toEqual([]);
  });

  it("resolves YAML anchors used as ports", () => {
    const bad = 'x-ports: &ports\n  - "3000:3000"\nservices:\n  app:\n    ports: *ports\n';
    expect(scanFile("docker-compose.yml", bad).map((h) => h.line)).toEqual([2]);
    const good = 'x-ports: &ports\n  - "127.0.0.1:3000:3000"\nservices:\n  app:\n    ports: *ports\n';
    expect(scanFile("docker-compose.yml", good)).toEqual([]);
  });

  it("flags network_mode: host", () => {
    expect(scanFile("docker-compose.yml", "  app:\n    network_mode: host\n")).toHaveLength(1);
    expect(scanFile("docker-compose.yml", '  app:\n    network_mode: "service:db"\n')).toEqual([]);
  });

  it.each([
    ["--network host", "docker run --network host arthai/intelligence\n"],
    ["--network=host", "docker run --network=host arthai/intelligence\n"],
    ["-P", "docker run -P arthai/intelligence\n"],
    ["--publish-all", "docker run --publish-all arthai/intelligence\n"],
    ["-p3000:3000", "docker run -p3000:3000 arthai/intelligence\n"],
    ['-p "$P":3000', 'docker run -p "$P":3000 arthai/intelligence\n'],
    ["--publish=3000:3000", "docker run --publish=3000:3000 arthai/intelligence\n"],
    ["continuation line", "docker run -d \\\n  -p 3000:3000 \\\n  arthai/intelligence\n"],
  ])("flags docker run %s", (_name, src) => {
    expect(scanFile("README.md", "```sh\n" + src + "```\n").length).toBeGreaterThan(0);
  });

  it.each([
    ["-p 127.0.0.1:", "docker run -p 127.0.0.1:3000:3000 arthai/intelligence\n"],
    ["-p127.0.0.1:", "docker run -p127.0.0.1:3000:3000 arthai/intelligence\n"],
    ['-p "127.0.0.1:$P":3000', 'docker run -p "127.0.0.1:$P":3000 arthai/intelligence\n'],
    ["unrelated -p after the command ends", "docker run -d arthai/intelligence\nmkdir -p /tmp/x\n"],
  ])("passes docker run %s", (_name, src) => {
    expect(scanFile("README.md", "```sh\n" + src + "```\n")).toEqual([]);
  });

  it("flags args-array docker invocations", () => {
    const f = "packages/x/src/launch.ts";
    expect(scanFile(f, 'spawn("docker", ["run", "-p", "3000:3000", img]);\n')).toHaveLength(1);
    expect(scanFile(f, 'spawn("docker", ["run", "--network", "host", img]);\n')).toHaveLength(1);
    expect(scanFile(f, 'spawn("docker", ["run", "-P", img]);\n')).toHaveLength(1);
    expect(scanFile(f, 'spawn("docker", ["run", "-p", "127.0.0.1:3000:3000", img]);\n')).toEqual([]);
  });
});

describe("local-only bind guard — .env*, compose JSON, Dockerfile ENV forms", () => {
  it("scans .env files and compose JSON", () => {
    expect(isScannable(".env.example")).toBe(true);
    expect(isScannable("deploy/.env.production")).toBe(true);
    expect(isScannable("compose.override.json")).toBe(true);
    expect(scanFile(".env.example", "ENGINE_HOST=0.0.0.0\n")).toHaveLength(1);
    expect(scanFile(".env.example", "ARTH_DASHBOARD_HOST=192.168.1.5\n")).toHaveLength(1);
    expect(scanFile(".env.example", "ENGINE_HOST=127.0.0.1\n# ENGINE_HOST=0.0.0.0\nENGINE_HOST=\n")).toEqual([]);
    const json = JSON.stringify({ services: { app: { ports: ["3000:3000", "127.0.0.1:4319:4319"] }, db: { network_mode: "host" } } }, null, 2);
    expect(scanFile("compose.json", json)).toHaveLength(2);
  });

  it("allows the Dockerfile in-container ENGINE_HOST in both ENV forms, nowhere else", () => {
    expect(scanFile("Dockerfile", "ENV ENGINE_HOST=0.0.0.0\n")).toEqual([]);
    expect(scanFile("Dockerfile", "ENV ENGINE_HOST 0.0.0.0\n")).toEqual([]);
    expect(scanFile("cloud-sandbox/Dockerfile", "ENV ENGINE_HOST 0.0.0.0\n")).toHaveLength(1);
    expect(scanFile("Dockerfile", "ENV ARTH_DASHBOARD_HOST 0.0.0.0\n")).toHaveLength(1);
  });

  it("drops the workflow exemption when a job runs on a self-hosted runner", () => {
    const hosted = 'jobs:\n  t:\n    runs-on: ubuntu-latest\n    services:\n      db:\n        ports: ["5432:5432"]\n';
    const selfHosted = 'jobs:\n  t:\n    runs-on: [self-hosted, linux]\n    services:\n      db:\n        ports: ["5432:5432"]\n';
    expect(scanFile(".github/workflows/x.yml", hosted)).toEqual([]);
    expect(scanFile(".github/workflows/x.yml", selfHosted)).toHaveLength(1);
  });
});

describe("local-only bind guard — PR #268 re-review bypasses (each passed the guard on 8cdffeb)", () => {
  const caught = (file: string, content: string) => scanFile(file, content).length > 0;

  it("scans Procfile and Makefile binds", () => {
    expect(isScannable("Procfile")).toBe(true);
    expect(isScannable("Makefile")).toBe(true);
    expect(caught("Procfile", "web: next start -p 3000\n")).toBe(true);
    expect(caught("Makefile", "run:\n\tdocker run -p 3000:3000 img\n")).toBe(true);
    expect(caught("Makefile", "run:\n\tdocker run -p 127.0.0.1:3000:3000 img\n")).toBe(false);
  });

  it("flags podman / nerdctl / compose run -p / service create --publish", () => {
    expect(caught("scripts/x.sh", "podman run -p 3000:3000 img\n")).toBe(true);
    expect(caught("scripts/x.sh", "nerdctl run -p 3000:3000 img\n")).toBe(true);
    expect(caught("scripts/x.sh", "docker compose run -p 3000:3000 app\n")).toBe(true);
    expect(caught("scripts/x.sh", "docker-compose run -p 3000:3000 app\n")).toBe(true);
    expect(caught("scripts/x.sh", "podman run -p 127.0.0.1:3000:3000 img\n")).toBe(false);
    // Swarm ingress publishes on every interface: there is no loopback form.
    expect(caught("scripts/x.sh", "docker service create --publish 127.0.0.1:3000:3000 img\n")).toBe(true);
    // `docker compose -p NAME` is the project name, not a publish.
    expect(caught("scripts/x.sh", "docker compose -p lo268 up -d\n")).toBe(false);
  });

  it("flags `npx -y next@14 start` and `node server.js` without a loopback host", () => {
    expect(caught("packages/x/package.json", '    "s": "npx -y next@14 start",\n')).toBe(true);
    expect(caught("packages/x/package.json", '    "s": "npx -y next@14 start -H 127.0.0.1",\n')).toBe(false);
    expect(caught("packages/x/package.json", '    "start": "node server.js",\n')).toBe(true);
    expect(caught("scripts/x.sh", "node .next/standalone/server.js\n")).toBe(true);
    expect(caught("scripts/x.sh", "HOSTNAME=127.0.0.1 node .next/standalone/server.js\n")).toBe(false);
  });

  it("flags new WebSocketServer({ port }) without a loopback host", () => {
    expect(caught("packages/mcp/src/x.ts", "new WebSocketServer({ port: 8080 });\n")).toBe(true);
    expect(caught("packages/mcp/src/x.ts", "new WebSocketServer({ port: 8080, host: '127.0.0.1' });\n")).toBe(false);
    expect(caught("packages/mcp/src/x.ts", "new WebSocketServer({ server });\n")).toBe(false);
    expect(caught("packages/mcp/src/x.ts", "new WebSocketServer({ noServer: true });\n")).toBe(false);
  });

  it("fails closed on compose YAML it cannot classify (JSON-in-.yml, flow maps, tags)", () => {
    expect(caught("docker-compose.yml", '{"services":{"app":{"image":"x","ports":["3000:3000"]}}}\n')).toBe(true);
    expect(caught("docker-compose.yml", '{"services":{"app":{"image":"x","ports":["127.0.0.1:3000:3000"]}}}\n')).toBe(false);
    expect(caught("docker-compose.yml", 'services:\n  app: {"image": "x", "ports": ["3000:3000"]}\n')).toBe(true);
    expect(caught("docker-compose.yml", 'services:\n  app:\n    ports: !!seq\n      - "3000:3000"\n')).toBe(true);
    expect(caught("docker-compose.yml", "services:\n  app:\n    ports:\n      -\n        target: 3000\n")).toBe(true);
  });
});
