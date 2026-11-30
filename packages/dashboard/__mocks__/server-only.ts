// Stub for Next.js `server-only` sentinel in Vitest environments.
// The real package throws at runtime when imported outside RSC/Server Actions.
// In tests we want it to be a no-op so files that carry `import "server-only"`
// can be exercised without a full Next.js runtime.
export {};
