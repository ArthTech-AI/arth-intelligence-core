import type { AgentDefinition, SkillDefinition, HookDefinition } from "../manifest.js";
import type { TranslatorResult } from "./types.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ToolTranslators {
  agents: (
    agents: AgentDefinition[],
    projectDir: string,
    ...args: string[]
  ) => TranslatorResult | TranslatorResult[];
  skills: (
    skills: SkillDefinition[],
    projectDir: string,
    ...args: string[]
  ) => TranslatorResult | TranslatorResult[] | null;
  hooks: (
    hooks: HookDefinition[],
    projectDir: string,
    ...args: string[]
  ) => TranslatorResult | TranslatorResult[] | null;
}

// ─── Registry ─────────────────────────────────────────────────────────────────

const registry = new Map<string, ToolTranslators>();

export function registerTool(name: string, translators: ToolTranslators): void {
  registry.set(name, translators);
}

export function getTranslators(toolName: string): ToolTranslators | undefined {
  return registry.get(toolName);
}

export function listRegisteredTools(): string[] {
  return [...registry.keys()];
}

// ─── Auto-register built-in translators ───────────────────────────────────────

import { translateAgentsToCursor } from "./agents/cursor.js";
import { translateSkillsToCursor } from "./skills/cursor.js";
import { translateHooksToCursor } from "./hooks/cursor.js";

import { translateAgentsToCodex } from "./agents/codex.js";
import { translateSkillsToCodex } from "./skills/codex.js";
import { translateHooksToCodex } from "./hooks/codex.js";

import { translateAgentsToKiro } from "./agents/kiro.js";
import { translateSkillsToKiro } from "./skills/kiro.js";
import { translateHooksToKiro } from "./hooks/kiro.js";

import { translateAgentsToGemini } from "./agents/gemini.js";
import { translateSkillsToGemini } from "./skills/gemini.js";
import { translateHooksToGemini } from "./hooks/gemini.js";

registerTool("cursor", {
  agents: translateAgentsToCursor,
  skills: translateSkillsToCursor,
  hooks: translateHooksToCursor,
});

registerTool("codex", {
  agents: translateAgentsToCodex,
  skills: (skills, projectDir, agentsFile) => translateSkillsToCodex(skills, projectDir, agentsFile),
  hooks: translateHooksToCodex,
});

registerTool("kiro", {
  agents: translateAgentsToKiro,
  skills: translateSkillsToKiro,
  hooks: translateHooksToKiro,
});

registerTool("gemini", {
  agents: translateAgentsToGemini,
  skills: translateSkillsToGemini,
  hooks: translateHooksToGemini,
});
