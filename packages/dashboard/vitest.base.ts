import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { resolve } from "path";
import { existsSync } from "fs";

// Shared by vitest.config.ts (core) and vitest.team.config.ts (team: needs the overlay
// from `node scripts/apply-ee-overlay.mjs`; the ee tests run from their overlay copies).
const eeAliasesFor = (team: boolean): Record<string, string> => team
  ? {
      "@/.ee": resolve(__dirname, ".ee"),
      "@arth/ee-slots": resolve(__dirname, ".ee/slots.tsx"),
      "@arth/ee-cloud": resolve(__dirname, "../../ee/packages/cloud/dist"),
    }
  : { "@arth/ee-slots": resolve(__dirname, "lib/ee-slots/core.tsx") };
const eeIncludeFor = (team: boolean): string[] => team
  ? [
      ".ee/components/__tests__/**/*.test.{ts,tsx}",
      ".ee/lib/__tests__/**/*.test.{ts,tsx}",
      "app/\\(ee\\)/api/__tests__/**/*.test.{ts,tsx}",
    ]
  : [];

export function makeConfig(team: boolean) {
  if (team && !existsSync(resolve(__dirname, ".ee/slots.tsx"))) {
    throw new Error("team tests requested but ee overlay missing: run node scripts/apply-ee-overlay.mjs");
  }
  return defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: "jsdom",
    include: [
      "lib/narrative/__tests__/**/*.test.{ts,tsx}",
      "lib/__tests__/**/*.test.{ts,tsx}",
      "components/**/__tests__/**/*.test.{ts,tsx}",
      "app/api/__tests__/**/*.test.{ts,tsx}",
      "app/__tests__/**/*.test.{ts,tsx}",
      ...eeIncludeFor(team),
    ],
    setupFiles: [],
    alias: {
      "@/lib": resolve(__dirname, "lib"),
      "@/components": resolve(__dirname, "components"),
      "@arth/shared": resolve(__dirname, "../shared/dist"),
      "@arth/engine": resolve(__dirname, "../engine/dist"),
      ...eeAliasesFor(team),
      // server-only is a Next.js sentinel; stub it in test environments
      "server-only": resolve(__dirname, "__mocks__/server-only.ts"),
      // Optional AWS SDK loaded via dynamic import in the engine's AgentCore
      // executor — absent unless a deployer installs it. Stub so Vitest can
      // resolve the specifier (the real code tolerates its absence at runtime).
      "@aws-sdk/client-bedrock-agentcore": resolve(__dirname, "__mocks__/aws-sdk-bedrock-agentcore.ts"),
    },
  },
  resolve: {
    alias: {
      "@/lib": resolve(__dirname, "lib"),
      "@/components": resolve(__dirname, "components"),
      "@arth/shared": resolve(__dirname, "../shared/dist"),
      "@arth/engine": resolve(__dirname, "../engine/dist"),
      ...eeAliasesFor(team),
      // server-only is a Next.js sentinel; stub it in test environments
      "server-only": resolve(__dirname, "__mocks__/server-only.ts"),
      // Optional AWS SDK loaded via dynamic import in the engine's AgentCore
      // executor — absent unless a deployer installs it. Stub so Vitest can
      // resolve the specifier (the real code tolerates its absence at runtime).
      "@aws-sdk/client-bedrock-agentcore": resolve(__dirname, "__mocks__/aws-sdk-bedrock-agentcore.ts"),
    },
  },
});
}
