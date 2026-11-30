import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { findCodexJsonlFiles } from './codex-live-scanner.js';
import { parseCodexRecords, summarizeCodex } from './codex-events.js';
export type CodexSession = NonNullable<ReturnType<typeof summarizeCodex>>;
export type CodexToolCall = CodexSession['toolCalls'][number];
/** Parse actual Codex rollouts. Unknown prices stay null. */
export async function parseCodexSessions(codexDir = process.env.CODEX_HOME ?? join(homedir(), '.codex')): Promise<CodexSession[]> {
  const sessions: CodexSession[] = [];
  for (const path of await findCodexJsonlFiles(join(codexDir, 'sessions'), -Infinity)) {
    try {
      const session = summarizeCodex(parseCodexRecords(await readFile(path, 'utf8')));
      if (session) sessions.push(session);
    } catch { /* File may disappear during discovery. */ }
  }
  return sessions;
}
