import type {
  Budget,
  GateAction,
  GateName,
  ProjectMode,
  ToolName,
  WorkflowPhase,
} from "./types.js";

// ─── .arth.json — Per-project config ─────────────────────────────────────────
// This file lives in the project root. It tells Arth how to manage this project.
// It does NOT modify claude-agents or .claude/ — it's Arth's own config.

export interface FailureHandlingConfig {
  lowRisk: "auto-retry" | "fallback" | "pause";   // default: auto-retry
  highRisk: "pause" | "abort";                      // default: pause
  maxRetries: number;                                // default: 1
  riskThreshold: number;                             // 1-10, default: 7
}

export interface ArthProjectConfig {
  /** Schema version for forward compatibility */
  version: 1;

  /** Which AI tools are enabled for this project */
  tools: ToolName[];

  /** Which toolkit skills to install (names from portable.manifest) */
  skills: string[];

  /** Which toolkit agents to install */
  agents: string[];

  /** Which toolkit hooks to install */
  hooks: string[];

  /** Operating mode */
  mode: ProjectMode;

  /** Budget limits */
  budget?: Budget;

  /** Quality gate configuration */
  gates?: Partial<Record<GateName, GateAction>>;

  /** Tool routing — which tool handles which phase */
  routing?: Partial<Record<WorkflowPhase, ToolName>>;

  /** Approval settings */
  approvals?: ApprovalConfig;

  /** Failure handling strategy */
  failureHandling?: FailureHandlingConfig;

  /** Path to claude-agents toolkit (default: auto-detect) */
  toolkitPath?: string;
}

export interface ApprovalConfig {
  /** Risk score threshold (1-10) above which human approval is required */
  riskThreshold: number;

  /** Channels to send approval requests to */
  channels: ("slack" | "discord" | "dashboard" | "cli")[];

  /** Timeout in minutes before escalation */
  timeoutMinutes: number;

  /** Paths that always require approval (glob patterns) */
  alwaysApprove?: string[];
}

// ─── ~/.arth/config.json — Global config ─────────────────────────────────────

export interface ArthGlobalConfig {
  version: 1;

  /** Path to claude-agents toolkit */
  toolkitPath: string;

  /** Registered projects */
  projects: RegisteredProject[];

  /** Global default mode */
  defaultMode: ProjectMode;

  /** API server port */
  apiPort: number;

  /** Dashboard port */
  dashboardPort: number;
}

export interface RegisteredProject {
  id: string;
  name: string;
  path: string;
  gitRemote?: string;
  addedAt: string;
}

// ─── Defaults ────────────────────────────────────────────────────────────────

export const DEFAULT_PROJECT_CONFIG: ArthProjectConfig = {
  version: 1,
  tools: ["claude-code"],
  skills: [],
  agents: [],
  hooks: [],
  mode: "guided",
  gates: {
    lint: "enforce",
    test: "enforce",
    security: "warn",
    architecture: "warn",
    "learning-check": "warn",
  },
  failureHandling: {
    lowRisk: "auto-retry",
    highRisk: "pause",
    maxRetries: 1,
    riskThreshold: 7,
  },
};

export const DEFAULT_GLOBAL_CONFIG: ArthGlobalConfig = {
  version: 1,
  toolkitPath: "",
  projects: [],
  defaultMode: "guided",
  apiPort: 3100,
  dashboardPort: 3000,
};
