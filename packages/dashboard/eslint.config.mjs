import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            // Block engine run-lifecycle internals (runner, adapter, hook-bridge, control, repo, narrator, flag-registry)
            {
              group: ["@arth/engine/dist/runs/*", "@arth/engine/src/runs/*"],
              message:
                "Dashboard must not import engine internals — call via HTTP/SSE only. Use shared types from @arth/shared.",
            },
            // Block engine SSE API internals (run-sse-bus, run-sse-handler)
            {
              group: [
                "@arth/engine/dist/api/run-sse-*",
                "@arth/engine/src/api/run-sse-*",
              ],
              message:
                "Dashboard must not import engine SSE bus/handler internals — subscribe via SSE stream only. Use shared types from @arth/shared.",
            },
            // Block ALL other engine internals.
            // TODO(migrate-to-shared): existing direct @arth/engine imports (TraceRow, SpanRow,
            // SessionRow, RunRow, etc.) must be migrated to @arth/shared once shared type exports
            // are finalised in Phase 3. Until then, a per-import eslint-disable with this TODO
            // comment is required — free-pass disables without the TODO are not allowed.
            {
              group: [
                "@arth/engine/dist/state/*",
                "@arth/engine/src/state/*",
                "@arth/engine/dist/api/*",
                "@arth/engine/src/api/*",
                "@arth/engine/dist/orchestrator/*",
                "@arth/engine/src/orchestrator/*",
              ],
              message:
                "Dashboard must not import engine internals directly. Use @arth/shared for cross-boundary types. TODO(migrate-to-shared): move this type to @arth/shared.",
            },
          ],
        },
      ],
    },
  },
  {
    ignores: [".next/**", "node_modules/**"],
  },
);
