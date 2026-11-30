import { Command } from "commander";
import { registerStartCommand } from "./commands/start.js";
import { registerStopCommand } from "./commands/stop.js";
import { registerRestartCommand } from "./commands/restart.js";
import { registerAddCommand } from "./commands/add.js";
import { registerRemoveCommand } from "./commands/remove.js";
import { registerStatusCommand } from "./commands/status.js";
import { registerConfigCommand } from "./commands/config.js";
import { registerRecordCommand } from "./commands/record.js";
import { registerRunCommand } from "./commands/run.js";
import { registerCleanupCommand } from "./commands/cleanup.js";
import { registerSetupCommand } from "./commands/setup.js";
import { registerOtelSetupCommand } from "./commands/otel-setup.js";
import { registerSummaryCommand } from "./commands/summary.js";
import { registerSegmentsCommand } from "./commands/segments.js";
import { registerTagCommand } from "./commands/tag.js";
import { registerLogsExportCommand } from "./commands/logs-export.js";
import { registerCostReportCommand } from "./commands/cost-report.js";
import { registerTimelineCommand } from "./commands/timeline.js";

/**
 * The open CLI's command set. The team CLI bundle (ee/packages/cloud/src/cli)
 * builds on this and adds the team-only commands; this file never references them.
 */
export function createProgram(): Command {
  const program = new Command();

  program
    .name("arth")
    .description("Self-hosted AI development intelligence — know which AI tool works best, task by task, at what cost")
    .version("0.1.0");

  registerStartCommand(program);
  registerStopCommand(program);
  registerRestartCommand(program);
  registerAddCommand(program);
  registerRemoveCommand(program);
  registerStatusCommand(program);
  registerConfigCommand(program);
  registerRecordCommand(program);
  registerRunCommand(program);
  registerCleanupCommand(program);
  registerSetupCommand(program);
  registerOtelSetupCommand(program);
  registerSummaryCommand(program);
  registerSegmentsCommand(program);
  registerTagCommand(program);
  registerLogsExportCommand(program);
  registerCostReportCommand(program);
  registerTimelineCommand(program);

  return program;
}
