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

export class CursorAdapter implements ToolAdapter {
  readonly name = "cursor" as const;

  async detect(): Promise<ToolInfo> {
    try {
      const { stdout } = await execAsync("which cursor");
      const path = stdout.trim();

      let version: string | undefined;
      try {
        const { stdout: versionOut } = await execAsync("cursor --version");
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
    // TODO: Implement Cursor session detection via IDE process scanning
    return [];
  }

  async *attach(_session: Session): AsyncIterable<AgentEvent> {
    // TODO: Implement Cursor IDE output streaming
    yield {
      id: nanoid(),
      sessionId: _session.id,
      type: "agent_spawned",
      data: { message: "Cursor adapter not yet implemented" },
      timestamp: new Date(),
    };
  }

  estimateCost(event: AgentEvent): Cost {
    const inputTokens = (event.data.inputTokens as number) ?? 0;
    const outputTokens = (event.data.outputTokens as number) ?? 0;

    return {
      model: "cursor-composer",
      inputTokens,
      outputTokens,
      estimatedUSD: (inputTokens * 3.0 + outputTokens * 15.0) / 1_000_000,
    };
  }

  capabilities(): ToolCapability[] {
    return ["implementation", "multi-file-edit", "ide-integrated"];
  }
}
