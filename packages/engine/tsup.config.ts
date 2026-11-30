import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/server.ts", "src/server-main.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
  // The Claude Agent SDK is optional and never bundled (agent-sdk.ts loads it at run time).
  external: ["better-sqlite3", "@anthropic-ai/claude-agent-sdk"],
});
