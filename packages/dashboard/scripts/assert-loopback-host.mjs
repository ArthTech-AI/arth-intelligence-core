#!/usr/bin/env node
/**
 * R7 (owner decision 2026-11-29, no LAN access at launch): `pnpm dev` / `pnpm
 * start` refuse a non-loopback ARTH_DASHBOARD_HOST outside the Docker image.
 * Unset or "" means 127.0.0.1. Same rule as hostBindRefusal in
 * packages/shared/src/local-only.ts (kept dependency-free so it runs before any
 * build); packages/engine/src/__tests__/bind-posture.test.ts checks both agree.
 */
import { existsSync } from "node:fs";

const LAN = "LAN access is not supported at launch; use an SSH tunnel (ssh -L 4319:127.0.0.1:4319 host) or your own reverse proxy.";
const name = "ARTH_DASHBOARD_HOST";
const value = process.env[name];
const loopback = value === "127.0.0.1" || value === "::1" || value === "localhost";
if (value && !loopback && value.trim().replace(/^\[|\]$/g, "") === "::1") {
  console.error(`Refusing to start: ${name}=${value}: write ::1 without brackets. ${LAN}`);
  process.exit(1);
}
if (value && !loopback && process.env.ARTH_IN_CONTAINER !== "1") {
  console.error(
    `Refusing to start: ${name}=${value} is not a loopback address (127.0.0.1, ::1, localhost) ` +
      `and this is not the Docker image (ARTH_IN_CONTAINER unset). ${LAN}`,
  );
  process.exit(1);
}
if (process.env.ARTH_IN_CONTAINER === "1" && !existsSync("/.dockerenv") && !existsSync("/run/.containerenv")) {
  console.error(
    "WARNING: ARTH_IN_CONTAINER=1 but no /.dockerenv or /run/.containerenv was found. " +
      "ARTH_IN_CONTAINER is set by the Docker image only; setting it on a host disables the loopback check.",
  );
}
