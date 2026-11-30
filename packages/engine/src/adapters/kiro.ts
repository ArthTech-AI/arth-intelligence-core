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

export class KiroAdapter implements ToolAdapter {
  readonly name = "kiro" as const;

  async detect(): Promise<ToolInfo> {
    try {
      const { stdout } = await execAsync("which kiro");
      const path = stdout.trim();

      let version: string | undefined;
      try {
        const { stdout: versionOut } = await execAsync("kiro --version");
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
    // TODO: Implement Kiro session detection via AWS process scanning
    return [];
  }

  async *attach(_session: Session): AsyncIterable<AgentEvent> {
    // TODO: Implement Kiro output streaming
    yield {
      id: nanoid(),
      sessionId: _session.id,
      type: "agent_spawned",
      data: { message: "Kiro adapter not yet implemented" },
      timestamp: new Date(),
    };
  }

  estimateCost(event: AgentEvent): Cost {
    const inputTokens = (event.data.inputTokens as number) ?? 0;
    const outputTokens = (event.data.outputTokens as number) ?? 0;

    // Kiro uses Claude Sonnet under the hood (estimated pricing)
    return {
      model: "sonnet",
      inputTokens,
      outputTokens,
      estimatedUSD: (inputTokens * 3.0 + outputTokens * 15.0) / 1_000_000,
    };
  }

  capabilities(): ToolCapability[] {
    return ["spec-driven", "implementation"];
  }
}
