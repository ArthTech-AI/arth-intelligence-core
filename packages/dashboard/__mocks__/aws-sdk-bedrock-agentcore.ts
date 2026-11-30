// Stub for the OPTIONAL `@aws-sdk/client-bedrock-agentcore` dependency in Vitest.
//
// The engine's AgentCoreExecutor loads this SDK via a dynamic import wrapped in
// `.catch(() => null)` — it is intentionally NOT a hard dependency (the package
// is absent unless a deployer installs it for the AWS/AgentCore path). Vitest's
// bundler, however, eagerly resolves the static specifier and fails the whole
// test file when the package isn't installed.
//
// Aliasing the specifier to this stub makes resolution succeed. The stub exports
// none of the SDK's classes, so `loadAgentCoreClient()` sees an incomplete module
// and returns null → AgentCore reports "not configured" (the correct behavior in
// a test/dev environment with no AWS runtime). Mirrors the `server-only` stub.
export {};
