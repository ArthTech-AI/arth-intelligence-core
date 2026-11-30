/**
 * ARTH_ALLOWED_HOSTS reaches the container (DNS-rebinding guard, #274 round 2).
 * The team CLI's cloud setup (and its host-run Hub opt-in) is tested in
 * ee/packages/cloud/src/__tests__/cli-compose-allowed-hosts.test.ts.
 *
 * The compose checks run the real `docker compose config` (no containers are
 * started); they skip only outside CI when Docker Compose is missing.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const home = mkdtempSync(`${tmpdir()}/arth-allowed-hosts-test-`);
  // Real-docker cases still find the compose plugin under the original HOME (read-only).
  process.env.DOCKER_CONFIG ??= `${process.env.HOME}/.docker`;
  process.env.HOME = home;
  return { home };
});

import { COMPOSE_YAML } from "../commands/otel-setup.js";
import { ENV_FILE, appendAllowedHost } from "../commands/explain-setup.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const PRODUCTION = path.join(REPO_ROOT, "docker-compose.production.yml");

afterAll(() => fs.rmSync(h.home, { recursive: true, force: true }));

const hasCompose = (() => {
  try {
    execFileSync("docker", ["compose", "version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** `docker compose config` → the app service's resolved environment. */
function appEnv(files: string[], env: Record<string, string>, projectDir: string): Record<string, string> {
  const args = ["compose", "--project-directory", projectDir, ...files.flatMap((f) => ["-f", f]), "config", "--format", "json"];
  const out = execFileSync("docker", args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  const doc = JSON.parse(out) as { services: { app: { environment?: Record<string, string> } } };
  return doc.services.app.environment ?? {};
}

describe.skipIf(!hasCompose && !process.env.CI)("ARTH_ALLOWED_HOSTS reaches the app container (real docker compose config)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "arth-allowed-hosts-compose-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("docker-compose.production.yml passes it through from the shell", () => {
    expect(appEnv([PRODUCTION], { ARTH_ALLOWED_HOSTS: "arth.corp.example" }, dir).ARTH_ALLOWED_HOSTS).toBe("arth.corp.example");
  });

  it("the CLI's base compose (COMPOSE_YAML) reads it from ~/.arthai/.env", () => {
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), COMPOSE_YAML);
    fs.writeFileSync(path.join(dir, ".env"), "ARTH_ALLOWED_HOSTS=host.docker.internal,arth.corp.example\n");
    const env = appEnv([path.join(dir, "docker-compose.yml")], {}, dir);
    expect(env.ARTH_ALLOWED_HOSTS).toBe("host.docker.internal,arth.corp.example");
  });

  it("unset stays empty (loopback only)", () => {
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), COMPOSE_YAML);
    const env = appEnv([path.join(dir, "docker-compose.yml")], { ARTH_ALLOWED_HOSTS: "" }, dir);
    expect(env.ARTH_ALLOWED_HOSTS).toBe("");
  });
});

describe("appendAllowedHost (~/.arthai/.env)", () => {
  beforeEach(() => fs.rmSync(ENV_FILE, { force: true }));
  const envText = () => fs.readFileSync(ENV_FILE, "utf-8");

  it("writes ARTH_ALLOWED_HOSTS=<host> when the file has none", () => {
    expect(appendAllowedHost("host.docker.internal")).toBe(true);
    expect(envText()).toBe("ARTH_ALLOWED_HOSTS=host.docker.internal\n");
  });

  it("appends to existing entries without clobbering other keys or reordering", () => {
    fs.mkdirSync(path.dirname(ENV_FILE), { recursive: true });
    fs.writeFileSync(ENV_FILE, "ANTHROPIC_API_KEY=sk-x\nARTH_ALLOWED_HOSTS=arth.corp.example, proxy.corp.example\n");
    expect(appendAllowedHost("host.docker.internal")).toBe(true);
    const text = envText();
    expect(text).toContain("ANTHROPIC_API_KEY=sk-x\n");
    expect(text).toContain("ARTH_ALLOWED_HOSTS=arth.corp.example,proxy.corp.example,host.docker.internal\n");
    expect(text.match(/ARTH_ALLOWED_HOSTS=/g)).toHaveLength(1);
  });

  it("never duplicates (case-insensitive), so a re-run is a no-op", () => {
    fs.mkdirSync(path.dirname(ENV_FILE), { recursive: true });
    fs.writeFileSync(ENV_FILE, "ARTH_ALLOWED_HOSTS=Arth.Corp.Example\n");
    expect(appendAllowedHost("arth.corp.example")).toBe(false);
    expect(envText()).toBe("ARTH_ALLOWED_HOSTS=Arth.Corp.Example\n");
  });
});
