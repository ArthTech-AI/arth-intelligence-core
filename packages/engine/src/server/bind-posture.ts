/**
 * Engine bind posture.
 *
 * R7 (owner decision 2026-11-29, no LAN access at launch): outside the Docker
 * image a non-loopback ENGINE_HOST refuses to start (engineBindRefusal, checked
 * by startServer before anything binds). Inside the image the 0.0.0.0 bind is
 * expected (Docker's port forward needs it; the image is only published on
 * 127.0.0.1), so the Dockerfile sets ARTH_IN_CONTAINER=1 explicitly and the
 * engine prints a one-line notice instead.
 */

import fs from "node:fs";
import { LAN_NOT_SUPPORTED, containerClaimWarning, hostBindRefusal, isLoopbackHost } from "@arth/shared";

/** Loud warning when ARTH_IN_CONTAINER=1 is set outside a recognisable container (warn only). */
export function engineContainerClaimWarning(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = fs.existsSync): string | null {
  const w = containerClaimWarning(env, exists);
  return w ? `[arth-engine] ${w}` : null;
}

/** Message when ENGINE_HOST must not be bound (exit non-zero), else null. */
export function engineBindRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  const m = hostBindRefusal("ENGINE_HOST", env);
  return m ? `[arth-engine] ${m}` : null;
}

export function exposureWarning(address: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (isLoopbackHost(address)) return null;
  // In-container: the 0.0.0.0 bind is expected, but never silent — the same
  // variable set on a bare host would otherwise hide a real LAN exposure.
  if (env.ARTH_IN_CONTAINER === "1") {
    return (
      `[arth-engine] notice: listening on ${address} inside a container (ARTH_IN_CONTAINER=1); ` +
      "host exposure is set by the port mapping, which must be 127.0.0.1:4319:4319."
    );
  }
  return `[arth-engine] WARNING: listening on ${address}, which is NOT loopback. ${LAN_NOT_SUPPORTED}`;
}
