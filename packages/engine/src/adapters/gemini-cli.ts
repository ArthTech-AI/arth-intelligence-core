import { exec } from "node:child_process";
import { promisify } from "node:util";
import type {
  ToolAdapter,
  ToolInfo,
  Session,
  AgentEvent,
  Cost,
  ToolCapability,
} from "@arth/shared";
import { nanoid } from "nanoid";

const execAsync = promisify(exec);

export class GeminiCliAdapter implements ToolAdapter {
  readonly name = "gemini-cli" as const;

  async detect(): Promise<ToolInfo> {
    try {
      const { stdout } = await execAsync("which gemini");
      const path = stdout.trim();

      let version: string | undefined;
      try {
        const { stdout: versionOut } = await execAsync("gemini --version");
        version = versionOut.trim();
      } catch {
        // Version detection is optional
      }

      return {
        name: this.name,
        installed: true,
        version,
        path,
      };
    } catch {
      return {
        name: this.name,
        installed: false,
      };
    }
  }

  async findSessions(_projectPath: string): Promise<Session[]> {
    // TODO: Implement Gemini CLI session detection
    return [];
  }

  async *attach(_session: Session): AsyncIterable<AgentEvent> {
    // TODO: Implement Gemini CLI output streaming
    yield {
      id: nanoid(),
      sessionId: _session.id,
      type: "agent_spawned",
      data: { message: "Gemini CLI adapter not yet implemented" },
      timestamp: new Date(),
    };
  }

  estimateCost(event: AgentEvent): Cost {
    const inputTokens = (event.data.inputTokens as number) ?? 0;
    const outputTokens = (event.data.outputTokens as number) ?? 0;

    return {
      model: "gemini-pro",
      inputTokens,
      outputTokens,
      estimatedUSD: (inputTokens * 1.25 + outputTokens * 5.0) / 1_000_000,
    };
  }

  capabilities(): ToolCapability[] {
    return ["large-context", "web-grounding", "implementation"];
  }
}
