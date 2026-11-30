/**
 * Bridge to @arth/engine.
 * Re-exports the engine intelligence API consumed by the MCP server,
 * sourced from the package's public entrypoint (not engine internals).
 */

export {
  createDb,
  closeDb,
  recordTaskOutcome,
  getTaskTypeScores,
  getRecommendations,
  shouldVerify,
  recordAgentOutcome,
  getAgentScores,
  getBestAgentForTask,
  getSkillScores,
  memoryCitationsFor,
} from "@arth/engine";
export type {
  TaskOutcome,
  TaskType,
  AgentOutcome,
} from "@arth/engine";
