import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/types.ts", "src/config.ts", "src/constants.ts", "src/cc-builtins.ts", "src/owner-registry.ts", "src/local-only.ts", "src/host-guard.ts", "src/model-rates.ts", "src/edition.ts", "src/findings.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
});
