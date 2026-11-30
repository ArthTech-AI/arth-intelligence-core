/** Authorization header for server-side calls to the intelligence engine.
 * Returns the Bearer header only when ENGINE_AUTH_TOKEN is set (server-only —
 * never NEXT_PUBLIC). No-op until the engine enforces auth (AUTH_ENABLED=true),
 * at which point the dashboard's writer token authenticates its reads + marker writes. */
export function engineAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const token = process.env.ENGINE_AUTH_TOKEN;
  return token ? { Authorization: `Bearer ${token}`, ...(extra ?? {}) } : { ...(extra ?? {}) };
}
