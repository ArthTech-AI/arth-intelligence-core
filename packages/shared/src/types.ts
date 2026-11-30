// ─── Core Identity ────────────────────────────────────────────────────────────

export type ProjectId = string;
export type SessionId = string;
export type AgentId = string;
export type WorkflowId = string;
export type GateId = string;
export type PatternId = string;
export type ApprovalId = string;

// ─── AI Tool Types ───────────────────────────────────────────────────────────

export type ToolName =
  | "claude-code"
  | "codex-cli"
  | "gemini-cli"
  | "cursor"
  | "kiro";

export interface ToolInfo {
  name: ToolName;
  installed: boolean;
  version?: string;
  path?: string;
}

// ─── Project ─────────────────────────────────────────────────────────────────

export type ProjectMode = "guided" | "autopilot";

export interface Project {
  id: ProjectId;
  name: string;
  path: string;
  mode: ProjectMode;
  tools: ToolName[];
  skills: string[];
  budget?: Budget;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProjectStatus {
  project: Project;
  activeSessions: number;
  activeAgents: number;
  currentPhase?: WorkflowPhase;
  totalCostToday: number;
  healthScore: number; // 0-100
}

// ─── Budget ──────────────────────────────────────────────────────────────────

export interface Budget {
  perWorkflow?: number;
  perDay?: number;
  perMonth?: number;
  currency: "USD";
}

// ─── Sessions ────────────────────────────────────────────────────────────────

export type SessionStatus = "active" | "idle" | "completed" | "errored";

export interface Session {
  id: SessionId;
  projectId: ProjectId;
  tool: ToolName;
  status: SessionStatus;
  pid?: number;
  startedAt: Date;
  endedAt?: Date;
  totalCost: number | null;
}

// ─── Agents ──────────────────────────────────────────────────────────────────

export type AgentStatus =
  | "spawning"
  | "running"
  | "idle"
  | "completed"
  | "errored";

export type ModelTier = "opus" | "sonnet" | "haiku" | "codex-1" | "gemini-pro" | "gemini-flash" | "cursor-composer" | "custom";

export interface Agent {
  id: AgentId;
  sessionId: SessionId;
  name: string;
  model: ModelTier;
  role: string;
  status: AgentStatus;
  cost: number;
  startedAt: Date;
  endedAt?: Date;
}

// ─── Events ──────────────────────────────────────────────────────────────────

export type EventType =
  | "agent_spawned"
  | "agent_completed"
  | "agent_errored"
  | "task_updated"
  | "file_changed"
  | "tool_used"
  | "phase_changed"
  | "cost_incurred"
  | "gate_started"
  | "gate_passed"
  | "gate_failed"
  | "approval_requested"
  | "approval_resolved"
  | "learning_recorded";

export interface AgentEvent {
  id: string;
  sessionId: SessionId;
  agentId?: AgentId;
  type: EventType;
  data: Record<string, unknown>;
  timestamp: Date;
}

// ─── Workflows ───────────────────────────────────────────────────────────────

export type WorkflowPhase =
  | "assess"
  | "classify"
  | "plan"
  | "implement"
  | "test"
  | "review"
  | "ship"
  | "learn";

export type WorkflowStatus =
  | "pending"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export interface Workflow {
  id: WorkflowId;
  projectId: ProjectId;
  name: string;
  phase: WorkflowPhase;
  status: WorkflowStatus;
  toolRouting: Partial<Record<WorkflowPhase, ToolName>>;
  startedAt: Date;
  endedAt?: Date;
  totalCost: number;
}

// ─── Quality Gates ───────────────────────────────────────────────────────────

export type GateName = "lint" | "test" | "security" | "architecture" | "learning-check";
export type GateAction = "enforce" | "warn" | "skip";

export interface GateResult {
  id: GateId;
  workflowId: WorkflowId;
  gate: GateName;
  passed: boolean;
  action: GateAction;
  details: string;
  timestamp: Date;
}

// ─── Learning System ─────────────────────────────────────────────────────────

export type PatternType =
  | "tool_preference"
  | "risk_pattern"
  | "quality_outcome"
  | "cost_insight"
  | "decision_outcome";

export interface LearningPattern {
  id: PatternId;
  projectId?: ProjectId; // null = cross-project
  type: PatternType;
  trigger: string; // what situation triggers this pattern
  outcome: string; // what happened
  confidence: number; // 0-1, decays over time
  count: number; // how many times observed
  lastSeen: Date;
  createdAt: Date;
}

// ─── Approvals ───────────────────────────────────────────────────────────────

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";
export type ApprovalChannel = "slack" | "discord" | "dashboard" | "cli";

export interface ApprovalRequest {
  id: ApprovalId;
  workflowId: WorkflowId;
  projectId: ProjectId;
  title: string;
  description: string;
  riskScore: number; // 1-10
  context: Record<string, unknown>;
  channel: ApprovalChannel;
  status: ApprovalStatus;
  resolvedBy?: string;
  resolvedAt?: Date;
  createdAt: Date;
  expiresAt?: Date;
}

// ─── Cost ────────────────────────────────────────────────────────────────────

export interface Cost {
  model: ModelTier;
  inputTokens: number;
  outputTokens: number;
  estimatedUSD: number | null;
}

// ─── Tool Adapter Interface ──────────────────────────────────────────────────
// This is THE lego block contract. Each tool adapter implements this.
// The orchestrator only talks to adapters through this interface.

export interface ToolAdapter {
  readonly name: ToolName;

  /** Check if this tool is installed on the system */
  detect(): Promise<ToolInfo>;

  /** Find active sessions for a project */
  findSessions(projectPath: string): Promise<Session[]>;

  /** Attach to a session and stream structured events */
  attach(session: Session): AsyncIterable<AgentEvent>;

  /** Estimate cost for a given event */
  estimateCost(event: AgentEvent): Cost;

  /** Capabilities this tool supports */
  capabilities(): ToolCapability[];
}

export type ToolCapability =
  | "planning"
  | "implementation"
  | "testing"
  | "code-review"
  | "pr-creation"
  | "multi-agent"
  | "sandbox-execution"
  | "large-context"
  | "web-grounding"
  | "multi-file-edit"
  | "spec-driven"
  | "ide-integrated";

// ─── Toolkit Discovery ───────────────────────────────────────────────────────
// How Arth discovers claude-agents WITHOUT modifying it

export interface ToolkitManifest {
  agents: ToolkitItem[];
  skills: ToolkitItem[];
  hooks: ToolkitItem[];
}

export interface ToolkitItem {
  type: "agent" | "skill" | "skill-dir" | "hook" | "railway-skill-dir";
  path: string;
  name: string;
}

// ─── Skill Bundles ───────────────────────────────────────────────────────────

export interface SkillBundle {
  name: string;
  description: string;
  skills: string[];
  agents: string[];
  hooks: string[];
}
