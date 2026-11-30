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
import { priceRequest } from "@arth/shared";
import { nanoid } from "nanoid";

const execAsync = promisify(exec);

export class ClaudeCodeAdapter implements ToolAdapter {
  readonly name = "claude-code" as const;

  async detect(): Promise<ToolInfo> {
    try {
      const { stdout } = await execAsync("which claude");
      const path = stdout.trim();

      let version: string | undefined;
      try {
        const { stdout: versionOut } = await execAsync("claude --version");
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

  async findSessions(projectPath: string): Promise<Session[]> {
    const sessions: Session[] = [];

    try {
      // Look for tmux sessions that might be running Claude Code
      const { stdout } = await execAsync(
        "tmux list-sessions -F '#{session_name}:#{session_created}' 2>/dev/null"
      );
      const lines = stdout.trim().split("\n").filter(Boolean);

      for (const line of lines) {
        const [sessionName, createdTimestamp] = line.split(":");
        if (!sessionName) continue;

        // Check if this tmux session has panes running claude in the project path
        try {
          const { stdout: paneOutput } = await execAsync(
            `tmux list-panes -t "${sessionName}" -F '#{pane_current_command}:#{pane_current_path}' 2>/dev/null`
          );
          const panes = paneOutput.trim().split("\n").filter(Boolean);

          for (const pane of panes) {
            const [command, panePath] = pane.split(":");
            if (
              command &&
              panePath &&
              (command.includes("claude") || command.includes("node")) &&
              panePath.startsWith(projectPath)
            ) {
              sessions.push({
                id: `tmux-${sessionName}-${nanoid(8)}`,
                projectId: "", // Caller will fill this in
                tool: this.name,
                status: "active",
                startedAt: createdTimestamp
                  ? new Date(parseInt(createdTimestamp) * 1000)
                  : new Date(),
                totalCost: 0,
              });
              break; // One session per tmux session
            }
          }
        } catch {
          // Pane listing failed, skip this session
        }
      }
    } catch {
      // tmux not available or no sessions — that's fine
    }

    return sessions;
  }

  async *attach(session: Session): AsyncIterable<AgentEvent> {
    // TODO: Implement real output parsing from tmux pane capture
    // For now, yield a single status event indicating attachment
    yield {
      id: nanoid(),
      sessionId: session.id,
      type: "agent_spawned",
      data: {
        message: `Attached to Claude Code session ${session.id}`,
        tool: this.name,
      },
      timestamp: new Date(),
    };
  }

  estimateCost(event: AgentEvent): Cost {
    const rawModel = typeof event.data.model === "string" ? event.data.model : null;
    const inputTokens = (event.data.inputTokens as number) ?? 0;
    const outputTokens = (event.data.outputTokens as number) ?? 0;
    // Exact model id only: a tier word ("sonnet") or a missing model is unpriced (null), never a Sonnet guess.
    const price = priceRequest(rawModel, { input: inputTokens, output: outputTokens, cacheCreation: 0, cacheRead: 0 });

    return {
      model: (rawModel ?? "custom") as Cost["model"],
      inputTokens,
      outputTokens,
      estimatedUSD: price.usd,
    };
  }

  capabilities(): ToolCapability[] {
    return [
      "planning",
      "implementation",
      "testing",
      "code-review",
      "pr-creation",
      "multi-agent",
    ];
  }
}
