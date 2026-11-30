import type { NextConfig } from "next";
import { PHASE_PRODUCTION_SERVER } from "next/constants.js";
import { existsSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Edition is selected at BUILD time only (ee-seams §1.5). `ARTH_BUILD_EDITION=team`
 * requires the ee overlay (`node scripts/apply-ee-overlay.mjs`, run from the repo
 * root) and aliases `@arth/ee-slots` + `@arth/ee-cloud` to it. Anything else is the
 * core build: core slot stubs, and no reference to ee code at all.
 */
const isTeam = process.env.ARTH_BUILD_EDITION === "team";

const EE_SLOTS_TEAM = path.resolve(__dirname, ".ee/slots.tsx");
const EE_SLOTS_CORE = path.resolve(__dirname, "lib/ee-slots/core.tsx");
const EE_CLOUD_DIST = path.resolve(__dirname, "../../ee/packages/cloud/dist");

/**
 * Build/dev only: `next start` serves the already-built edition and needs no overlay.
 * Exported (with explicit inputs) so the guard is unit-tested.
 */
export function assertOverlayMatchesEdition(
  team: boolean = isTeam,
  dashDir: string = __dirname,
  eeCloudDist: string = EE_CLOUD_DIST,
): void {
  const slots = path.resolve(dashDir, ".ee/slots.tsx");
  const routes = path.resolve(dashDir, "app/(ee)");
  if (team) {
    const missing = [slots, routes, eeCloudDist].filter((p) => !existsSync(p));
    if (missing.length > 0) {
      throw new Error(
        `team build requested but ee overlay missing: ${missing.join(", ")}. ` +
          "From the repo root run `node scripts/apply-ee-overlay.mjs` and `pnpm --filter @arth/ee-cloud build`.",
      );
    }
  } else if (existsSync(routes) || existsSync(path.resolve(dashDir, ".ee"))) {
    // A stale overlay would silently ship team routes in a core build.
    throw new Error(
      "core build but an ee overlay is present (app/(ee) or .ee). " +
        "Run `node scripts/apply-ee-overlay.mjs --clean` from the repo root, or set ARTH_BUILD_EDITION=team.",
    );
  }
}

const nextConfig: NextConfig = {
  // The ee package is bundled (not external) in the team build, so the dashboard
  // needs no `@arth/ee-cloud` dependency and core never mentions it.
  serverExternalPackages: ["@arth/engine", "@arth/shared", "postgres", "drizzle-orm", "drizzle-orm/pg-core"],
  typescript: { tsconfigPath: isTeam ? "tsconfig.team.json" : "tsconfig.json" },
  webpack: (config, { isServer }) => {
    // Team build only: the AgentCore executor (bundled from @arth/ee-cloud) loads this
    // OPTIONAL, not-installed SDK with a guarded dynamic import. Keep it a runtime
    // require, as when ee-cloud was external, so installing it later still works and
    // webpack does not bake in a "module not found" stub.
    if (isServer && isTeam) {
      config.externals = [...[config.externals ?? []].flat(), { "@aws-sdk/client-bedrock-agentcore": "commonjs @aws-sdk/client-bedrock-agentcore" }];
    }
    config.resolve.alias = {
      ...config.resolve.alias,
      "@arth/shared": path.resolve(__dirname, "../shared/dist"),
      "@arth/engine": path.resolve(__dirname, "../engine/dist"),
      "@arth/ee-slots": isTeam ? EE_SLOTS_TEAM : EE_SLOTS_CORE,
      ...(isTeam ? { "@arth/ee-cloud": EE_CLOUD_DIST } : {}),
    };
    return config;
  },
};

export default (phase: string): NextConfig => {
  if (phase !== PHASE_PRODUCTION_SERVER) assertOverlayMatchesEdition();
  return nextConfig;
};
