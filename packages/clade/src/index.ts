import { Command } from "commander";
import { registerInitCommand } from "./commands/init.js";
import { registerSyncCommand } from "./commands/sync.js";
import { registerAddCommand } from "./commands/add.js";
import { registerRemoveCommand } from "./commands/remove.js";
import { registerUnsyncCommand } from "./commands/unsync.js";
import { registerStatusCommand } from "./commands/status.js";
import { registerToolkitCommand } from "./commands/toolkit.js";

const program = new Command();

program
  .name("clade")
  .description(
    "Universal AI toolkit CLI — sync claude-agents to Cursor, Codex, Kiro, Gemini",
  )
  .version("0.1.0");

registerInitCommand(program);
registerSyncCommand(program);
registerAddCommand(program);
registerRemoveCommand(program);
registerUnsyncCommand(program);
registerStatusCommand(program);
registerToolkitCommand(program);

program.parse();
