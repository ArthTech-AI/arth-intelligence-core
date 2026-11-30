/** Codex rollout evidence. Cumulative counters are snapshots, never increments.
 * Prices cannot be inferred from a CLI model name or subscription seat.
 */
export interface CodexRecord { type: string; timestamp?: string; payload: Record<string, unknown> }
export function parseCodexRecords(content: string): CodexRecord[] {
  return content.split('\n').flatMap((line) => {
    try {
      const value = JSON.parse(line);
      return value && typeof value.type === 'string' && value.payload && typeof value.payload === 'object'
        ? [value as CodexRecord] : [];
    } catch { return []; }
  });
}
export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}
export function tokens(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}
export function summarizeCodex(records: CodexRecord[]) {
  const meta = records.find((r) => r.type === 'session_meta');
  if (!meta || typeof meta.payload.id !== 'string' || typeof meta.payload.cwd !== 'string') return null;
  let model = typeof meta.payload.model === 'string' ? meta.payload.model : 'unknown';
  let status: 'idle' | 'active' | 'completed' | 'failed' | 'interrupted' = 'idle';
  let inputTokens = 0, outputTokens = 0, reasoningTokens = 0, cachedInputTokens = 0;
  const toolCalls: Array<{ name: string; arguments: string }> = [];
  for (const record of records) {
    const p = record.payload;
    if (record.type === 'turn_context' && typeof p.model === 'string') model = p.model;
    if (record.type === 'response_item' && ['function_call', 'custom_tool_call'].includes(String(p.type)) && typeof p.name === 'string') {
      toolCalls.push({ name: p.name, arguments: String(p.arguments ?? p.input ?? '') });
    }
    if (record.type !== 'event_msg') continue;
    if (p.type === 'task_started') status = 'active';
    if (p.type === 'task_complete') status = object(p.info).status === 'failed' ? 'failed' : 'completed';
    if (p.type === 'turn_aborted' || p.type === 'task_interrupted') status = 'interrupted';
    if (p.type === 'task_failed' || p.type === 'turn_failed') status = 'failed';
    if (p.type === 'token_count') {
      const usage = object(object(p.info).total_token_usage);
      if (Object.keys(usage).length) {
        inputTokens = tokens(usage.input_tokens);
        outputTokens = tokens(usage.output_tokens);
        reasoningTokens = tokens(usage.reasoning_output_tokens ?? usage.reasoning_tokens);
        cachedInputTokens = tokens(usage.cached_input_tokens);
      }
    }
  }
  const candidate = meta.payload.start_time ?? meta.timestamp;
  const startTime = typeof candidate === 'string' && Number.isFinite(Date.parse(candidate)) ? candidate : '';
  return { sessionId: meta.payload.id, cwd: meta.payload.cwd, model,
    modelProvider: String(meta.payload.model_provider ?? 'unknown'), startTime,
    inputTokens, outputTokens, reasoningTokens, cachedInputTokens,
    costUsd: null, toolCalls, completed: status === 'completed', status };
}
