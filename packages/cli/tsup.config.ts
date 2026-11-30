import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  clean: true,
  sourcemap: true,
  // Bundle ALL dependencies into a single self-contained file so the published
  // `arth.mjs` runs with just Node — no node_modules — when distributed via the
  // private marketplace/plugins repos. (commander/chalk/@inquirer/prompts all bundle.)
  noExternal: [/.*/],
  // No code-splitting — emit ONE file (dist/index.js), so the published arth.mjs is
  // genuinely standalone (a split chunk wouldn't resolve when the file is copied alone).
  splitting: false,
  // Shim `require` for the dynamic require()s inside bundled deps (esbuild's ESM
  // output otherwise throws "Dynamic require not supported").
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'module';\nimport { fileURLToPath as __f } from 'url';\nimport { dirname as __d } from 'path';\nconst require = __cr(import.meta.url);\nconst __filename = __f(import.meta.url);\nconst __dirname = __d(__filename);",
  },
});
