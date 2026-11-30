/**
 * runs-api.test.ts — integration-style tests for orchestrate-tab REST endpoints.
 *
 * Tests route handlers directly by calling the exported POST/GET functions.
 * Uses vi.mock to stub out engine deps (repo, runner, control queue).
 *
 * Gated: only runs when DATABASE_URL is NOT set (pure unit style).
 * For DB-touching tests with a live DB, set ARTH_INTEGRATION_TESTS=1.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ─── Mocks (declared before any imports that use them) ────────────────────────

const mockRepo = {
  createRun: vi.fn(),
  getRun: vi.fn(),
  listRunsByProject: vi.fn(),
  updateRunStatus: vi.fn(),
  listPhasesByRun: vi.fn(),
  listOpenQuestions: vi.fn(),
  listNarrationFromSeq: vi.fn(),
  answerQuestion: vi.fn(),
  getQuestion: vi.fn(),
  setShipGateConfirmed: vi.fn(),
  appendNarration: vi.fn(),
  updatePhaseStatus: vi.fn(),
  compareAndSetRunStatus: vi.fn(),
  recordSecurityEvent: vi.fn().mockResolvedValue(undefined),
  cancelOpenQuestionsForRun: vi.fn().mockResolvedValue(undefined),
};

const mockRunner = {
  startRun: vi.fn(),
  cancelRun: vi.fn(),
  answerQuestion: vi.fn(),
  resolveGate: vi.fn(),
  getRunState: vi.fn(),
  getFlagRegistry: vi.fn().mockReturnValue({
    validate: vi.fn().mockReturnValue({ ok: true }),
  }),
};

const mockControl = {
  pause: vi.fn(),
  resume: vi.fn(),
  inject: vi.fn(),
  skip: vi.fn(),
};

// The optional Claude Agent SDK: ready unless a test says otherwise.
const mockSdkReady = vi.fn(async () => true);

const mockBus = {
  publish: vi.fn(),
  currentSeq: vi.fn().mockReturnValue(0),
};

vi.mock("@/lib/runs-runtime", () => ({
  getRunsRepo: () => mockRepo,
  getRunRunner: () => mockRunner,
  getRunControlQueue: () => mockControl,
  getRunEventBus: () => mockBus,
  ConcurrentRunError: class ConcurrentRunError extends Error {
    constructor(msg: string) { super(msg); this.name = "ConcurrentRunError"; }
  },
  MissingApiKeyError: class MissingApiKeyError extends Error {
    constructor() { super("missing key"); this.name = "MissingApiKeyError"; }
  },
  ClaudeAgentSdkMissingError: class ClaudeAgentSdkMissingError extends Error {
    constructor() { super("This local run needs the Claude Agent SDK. Install: docker exec arthai-intelligence arth-install-agent-sdk"); this.name = "ClaudeAgentSdkMissingError"; }
  },
  localRunSdkReady: () => mockSdkReady(),
  CLAUDE_AGENT_SDK_INSTALL_COMMAND: "docker exec arthai-intelligence arth-install-agent-sdk",
  InjectTooLongError: class InjectTooLongError extends Error {
    constructor(len: number) { super(`too long: ${len}`); this.name = "InjectTooLongError"; }
  },
  InjectRateLimitError: class InjectRateLimitError extends Error {
    constructor(total: number) { super(`rate limit: ${total}`); this.name = "InjectRateLimitError"; }
  },
  SkipDependencyError: class SkipDependencyError extends Error {
    constructor(phase: string, deps: string[]) { super(`deps: ${deps.join(",")}`); this.name = "SkipDependencyError"; }
  },
  ShipGateNotConfirmed: class ShipGateNotConfirmed extends Error {
    constructor() { super("not confirmed"); this.name = "ShipGateNotConfirmed"; }
  },
}));

vi.mock("@/lib/queries", () => ({
  getProjectById: vi.fn().mockResolvedValue({
    id: "proj_1",
    name: "Test Project",
    path: "/tmp/test-project",
  }),
}));

// Plan-paths: default to a safe resolved path; individual tests override for traversal tests.
vi.mock("@/lib/plan-paths", () => ({
  assertSafePlanPath: vi.fn((projectPath: string, featureName: string) => {
    // Replicate validation: reject obviously bad names
    if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(featureName)) {
      throw new Error("invalid_feature_name");
    }
    const path = `${projectPath}/.claude/plans/${featureName}.md`;
    return path;
  }),
  // findPlanPath: async read-side helper that searches project-local + ~/.claude/plans
  // Default: resolves to the project-local path (same as assertSafePlanPath) so happy-path
  // tests that mock fs.readFile continue to work without changes.
  findPlanPath: vi.fn(async (projectPath: string, featureName: string) => {
    if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(featureName)) {
      throw new Error("invalid_feature_name");
    }
    return `${projectPath}/.claude/plans/${featureName}.md`;
  }),
}));

// node:fs mocking is handled per-test via vi.spyOn in the amend-plan/context test suites.

vi.mock("@arth/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arth/engine")>();
  const { ConcurrentRunError } = await import("@/lib/runs-runtime");
  return {
    ...actual,
    getInstalledBundles: vi.fn().mockResolvedValue([]),
    ConcurrentRunError,
    getPhaseDependencies: (phaseName: string): string[] => {
      const deps: Record<string, string[]> = {
        ship: ["review-pr (PR URL required)"],
        review_pr: ["implement (commits required)"],
        qa: ["implement (code required)"],
        implement: ["planning (plan required)"],
        planning: [],
      };
      return deps[phaseName] ?? [];
    },
  };
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeRequest(
  method: string,
  url: string,
  body?: unknown,
  headers?: Record<string, string>
): Request {
  const init: RequestInit = {
    method,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  return new Request(url, init);
}

function makeNextRequest(
  method: string,
  url: string,
  body?: unknown,
  headers?: Record<string, string>
): import("next/server").NextRequest {
  const req = makeRequest(method, url, body, headers);
  return req as import("next/server").NextRequest;
}

const activeRun = {
  id: "run_abc",
  projectId: "proj_1",
  goal: "Add user auth",
  status: "running",
  shipGateLockedAt: null,
  shipGateConfirmed: false,
  currentPhaseId: "rph_1",
  options: {},
  createdAt: new Date(),
  updatedAt: new Date(),
};

const terminalRun = { ...activeRun, status: "completed" };

// ─── 3.B-1 POST /api/projects/[projectId]/runs ────────────────────────────────

describe("POST /api/projects/[projectId]/runs (3.B-1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.createRun.mockResolvedValue({ id: "run_new", status: "queued", projectId: "proj_1" });
    mockRunner.startRun.mockResolvedValue({ runId: "run_new" });
  });

  it("returns 400 when Idempotency-Key header is missing", async () => {
    const { POST } = await import("../projects/[projectId]/runs/route");
    const req = makeNextRequest("POST", "http://localhost/api/projects/proj_1/runs", {
      goal: "Add auth",
    });
    const res = await POST(req, { params: Promise.resolve({ projectId: "proj_1" }) });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toContain("Idempotency-Key");
  });

  it("returns 400 when goal is missing", async () => {
    const { POST } = await import("../projects/[projectId]/runs/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/projects/proj_1/runs",
      {},
      { "Idempotency-Key": "key-1" }
    );
    const res = await POST(req, { params: Promise.resolve({ projectId: "proj_1" }) });
    expect(res.status).toBe(400);
  });

  it("returns 201 with runId on success", async () => {
    const { POST } = await import("../projects/[projectId]/runs/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/projects/proj_1/runs",
      { goal: "Add user auth" },
      { "Idempotency-Key": "idem-001" }
    );
    const res = await POST(req, { params: Promise.resolve({ projectId: "proj_1" }) });
    expect(res.status).toBe(201);
    const body = await res.json() as { runId: string; status: string };
    expect(body.status).toBe("queued");
  });

  it("returns 424 with the ONE install command when the Claude Agent SDK is missing, and creates no run row", async () => {
    mockSdkReady.mockResolvedValueOnce(false);
    const { POST } = await import("../projects/[projectId]/runs/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/projects/proj_1/runs",
      { goal: "Add user auth" },
      { "Idempotency-Key": "idem-sdk" }
    );
    const res = await POST(req, { params: Promise.resolve({ projectId: "proj_1" }) });
    expect(res.status).toBe(424);
    const body = await res.json() as { error: string; code: string; install: string };
    expect(body.code).toBe("claude_agent_sdk_missing");
    expect(body.install).toBe("docker exec arthai-intelligence arth-install-agent-sdk");
    expect(body.error).toContain("needs the Claude Agent SDK");
    expect(mockRepo.createRun).not.toHaveBeenCalled();
    expect(mockRunner.startRun).not.toHaveBeenCalled();
  });

  it("maps a ClaudeAgentSdkMissingError from startRun (race) to 424 too", async () => {
    const { ClaudeAgentSdkMissingError } = await import("@/lib/runs-runtime");
    mockRunner.startRun.mockRejectedValueOnce(new ClaudeAgentSdkMissingError());
    const { POST } = await import("../projects/[projectId]/runs/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/projects/proj_1/runs",
      { goal: "Add user auth" },
      { "Idempotency-Key": "idem-sdk-race" }
    );
    const res = await POST(req, { params: Promise.resolve({ projectId: "proj_1" }) });
    expect(res.status).toBe(424);
    expect((await res.json() as { code: string }).code).toBe("claude_agent_sdk_missing");
  });

  it("returns 409 on ConcurrentRunError", async () => {
    const { ConcurrentRunError } = await import("@/lib/runs-runtime");
    mockRepo.createRun.mockRejectedValue(new ConcurrentRunError("proj_1"));
    const { POST } = await import("../projects/[projectId]/runs/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/projects/proj_1/runs",
      { goal: "Add user auth" },
      { "Idempotency-Key": "idem-002" }
    );
    const res = await POST(req, { params: Promise.resolve({ projectId: "proj_1" }) });
    expect(res.status).toBe(409);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("concurrent_run");
  });

  it("returns 201 idempotent response for existing key", async () => {
    mockRepo.createRun.mockResolvedValue({ existing: activeRun });
    const { POST } = await import("../projects/[projectId]/runs/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/projects/proj_1/runs",
      { goal: "Add user auth" },
      { "Idempotency-Key": "idem-existing" }
    );
    const res = await POST(req, { params: Promise.resolve({ projectId: "proj_1" }) });
    expect(res.status).toBe(201);
    const body = await res.json() as { idempotent: boolean };
    expect(body.idempotent).toBe(true);
  });
});

// ─── 3.B-2 GET /api/projects/[projectId]/runs ────────────────────────────────

describe("GET /api/projects/[projectId]/runs (3.B-2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.listRunsByProject.mockResolvedValue([activeRun]);
  });

  it("returns 200 with runs list", async () => {
    const { GET } = await import("../projects/[projectId]/runs/route");
    // NextRequest requires a valid URL with searchParams support — use the full URL
    const { NextRequest } = await import("next/server");
    const req = new NextRequest("http://localhost/api/projects/proj_1/runs?status=active");
    const res = await GET(req, { params: Promise.resolve({ projectId: "proj_1" }) });
    expect(res.status).toBe(200);
    const body = await res.json() as { runs: unknown[] };
    expect(body.runs).toHaveLength(1);
  });

  it("returns 404 when project not found", async () => {
    const { getProjectById } = await import("@/lib/queries");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(getProjectById).mockResolvedValueOnce(null as any);
    const { GET } = await import("../projects/[projectId]/runs/route");
    const { NextRequest } = await import("next/server");
    const req = new NextRequest("http://localhost/api/projects/unknown/runs");
    const res = await GET(req, { params: Promise.resolve({ projectId: "unknown" }) });
    expect(res.status).toBe(404);
  });
});

// ─── 3.B-3 GET /api/runs/[runId] ─────────────────────────────────────────────

describe("GET /api/runs/[runId] (3.B-3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.listPhasesByRun.mockResolvedValue([]);
    mockRepo.listOpenQuestions.mockResolvedValue([]);
    mockRepo.listNarrationFromSeq.mockResolvedValue([]);
  });

  it("returns 200 with run detail", async () => {
    const { GET } = await import("../runs/[runId]/route");
    const req = makeNextRequest("GET", "http://localhost/api/runs/run_abc");
    const res = await GET(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(200);
    const body = await res.json() as { run: { id: string } };
    expect(body.run.id).toBe("run_abc");
  });

  it("returns 404 when run not found", async () => {
    mockRepo.getRun.mockResolvedValue(null);
    const { GET } = await import("../runs/[runId]/route");
    const req = makeNextRequest("GET", "http://localhost/api/runs/missing");
    const res = await GET(req, { params: Promise.resolve({ runId: "missing" }) });
    expect(res.status).toBe(404);
  });
});

// ─── 3.B-4 POST /api/runs/[runId]/cancel ─────────────────────────────────────

describe("POST /api/runs/[runId]/cancel (3.B-4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.compareAndSetRunStatus.mockResolvedValue(true); // CAS succeeds by default
    mockRepo.updateRunStatus.mockResolvedValue(undefined);
  });

  it("returns 200 and cancels active run", async () => {
    const { POST } = await import("../runs/[runId]/cancel/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/cancel");
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(200);
    expect(mockRunner.cancelRun).toHaveBeenCalledWith("run_abc");
  });

  it("returns 409 on terminal run (CAS fails)", async () => {
    mockRepo.compareAndSetRunStatus.mockResolvedValue(false); // CAS fails — run already terminal
    const { POST } = await import("../runs/[runId]/cancel/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/cancel");
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(409);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("run_terminal");
  });

  it("returns 423 when ship gate is locked (EC-H)", async () => {
    mockRepo.getRun.mockResolvedValue({ ...activeRun, shipGateLockedAt: new Date() });
    const { POST } = await import("../runs/[runId]/cancel/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/cancel");
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(423);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("ship_gate_locked");
  });

  it("HIGH #4: does NOT call cancelRun when CAS fails (concurrent completion race)", async () => {
    // Simulate: runner completed the run concurrently — CAS returns false.
    mockRepo.compareAndSetRunStatus.mockResolvedValue(false);
    const { POST } = await import("../runs/[runId]/cancel/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/cancel");
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(409);
    // runner.cancelRun must NOT be called — run already in terminal state
    expect(mockRunner.cancelRun).not.toHaveBeenCalled();
  });
});

// ─── 3.B-5 POST /api/runs/[runId]/pause ──────────────────────────────────────

describe("POST /api/runs/[runId]/pause (3.B-5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.compareAndSetRunStatus.mockResolvedValue(true);
    mockRepo.updateRunStatus.mockResolvedValue(undefined);
  });

  it("returns 200 and pauses running run", async () => {
    const { POST } = await import("../runs/[runId]/pause/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/pause");
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(200);
    expect(mockControl.pause).toHaveBeenCalledWith("run_abc");
  });

  it("returns 409 when CAS fails (run not in pausable state)", async () => {
    mockRepo.compareAndSetRunStatus.mockResolvedValue(false);
    const { POST } = await import("../runs/[runId]/pause/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/pause");
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(409);
  });
});

// ─── 3.B-6 POST /api/runs/[runId]/resume ─────────────────────────────────────

describe("POST /api/runs/[runId]/resume (3.B-6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue({ ...activeRun, status: "paused" });
    mockRepo.compareAndSetRunStatus.mockResolvedValue(true);
    mockRepo.updateRunStatus.mockResolvedValue(undefined);
  });

  it("returns 200 and resumes paused run", async () => {
    const { POST } = await import("../runs/[runId]/resume/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/resume");
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(200);
    expect(mockControl.resume).toHaveBeenCalledWith("run_abc");
  });

  it("returns 409 when CAS fails (run not paused)", async () => {
    mockRepo.compareAndSetRunStatus.mockResolvedValue(false);
    const { POST } = await import("../runs/[runId]/resume/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/resume");
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(409);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("not_paused");
  });
});

// ─── 3.B-7 POST /api/runs/[runId]/inject ─────────────────────────────────────

describe("POST /api/runs/[runId]/inject (3.B-7)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockControl.inject.mockReturnValue({ accepted: true, queueDepth: 1 });
  });

  it("returns 202 on valid inject", async () => {
    const { POST } = await import("../runs/[runId]/inject/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/inject", {
      instruction: "Focus on the auth middleware",
    });
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(202);
    const body = await res.json() as { accepted: boolean };
    expect(body.accepted).toBe(true);
  });

  it("returns 413 on too-long instruction from control queue", async () => {
    const { InjectTooLongError } = await import("@/lib/runs-runtime");
    mockControl.inject.mockImplementation(() => {
      throw new InjectTooLongError(2001);
    });
    const { POST } = await import("../runs/[runId]/inject/route");
    // Send a 2000-char instruction (passes zod) but control throws InjectTooLongError
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/inject", {
      instruction: "x".repeat(2000),
    });
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(413);
  });

  it("returns 429 on rate limit", async () => {
    const { InjectRateLimitError } = await import("@/lib/runs-runtime");
    mockControl.inject.mockImplementation(() => {
      throw new InjectRateLimitError(21);
    });
    const { POST } = await import("../runs/[runId]/inject/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/inject", {
      instruction: "Please focus",
    });
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(429);
  });
});

// ─── 3.B-8 POST /api/runs/[runId]/skip-phase ─────────────────────────────────

describe("POST /api/runs/[runId]/skip-phase (3.B-8)", () => {
  const pendingPhase = {
    id: "rph_qa",
    runId: "run_abc",
    phase: "qa",
    phaseIdx: 2,
    status: "pending",
    gateType: null,
    gateState: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.listPhasesByRun.mockResolvedValue([pendingPhase]);
    mockRepo.updatePhaseStatus.mockResolvedValue(undefined);
  });

  it("returns 200 after skipping pending phase with acknowledged deps", async () => {
    const { POST } = await import("../runs/[runId]/skip-phase/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/skip-phase", {
      phaseId: "rph_qa",
      ack_dependencies: ["implement (code required)"],
    });
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(200);
    expect(mockControl.skip).toHaveBeenCalledWith("run_abc", "rph_qa", ["implement (code required)"]);
  });

  it("returns 409 with requires field when deps unacknowledged (EC-12)", async () => {
    const { POST } = await import("../runs/[runId]/skip-phase/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/skip-phase", {
      phaseId: "rph_qa",
      // No ack_dependencies
    });
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(409);
    const body = await res.json() as { code: string; requires: string[] };
    expect(body.code).toBe("dependency_required");
    expect(body.requires).toContain("implement (code required)");
  });
});

// ─── 3.B-9 POST /api/runs/[runId]/replan ─────────────────────────────────────

describe("POST /api/runs/[runId]/replan (3.B-9)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.createRun.mockResolvedValue({ id: "run_new2", status: "queued", projectId: "proj_1" });
    mockRepo.updateRunStatus.mockResolvedValue(undefined);
    mockRunner.startRun.mockResolvedValue({ runId: "run_new2" });
  });

  it("returns 201 with newRunId and replannedFrom", async () => {
    const { POST } = await import("../runs/[runId]/replan/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/replan", {
      direction: "Focus on the payment flow instead",
    });
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(201);
    const body = await res.json() as { replannedFrom: string };
    expect(body.replannedFrom).toBe("run_abc");
  });

  it("returns 424 when the Claude Agent SDK is missing, BEFORE cancelling the current run", async () => {
    mockSdkReady.mockResolvedValueOnce(false);
    const { POST } = await import("../runs/[runId]/replan/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/replan", {
      direction: "Focus on the payment flow instead",
    });
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(424);
    const body = await res.json() as { code: string; install: string };
    expect(body.code).toBe("claude_agent_sdk_missing");
    expect(body.install).toBe("docker exec arthai-intelligence arth-install-agent-sdk");
    expect(mockRunner.cancelRun).not.toHaveBeenCalled();
    expect(mockRepo.updateRunStatus).not.toHaveBeenCalled();
    expect(mockRepo.createRun).not.toHaveBeenCalled();
  });

  it("returns 409 when run is already terminal", async () => {
    mockRepo.getRun.mockResolvedValue(terminalRun);
    const { POST } = await import("../runs/[runId]/replan/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/replan", {
      direction: "New direction",
    });
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(409);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("already_terminal");
  });
});

// ─── 3.B-10 POST /api/runs/[runId]/questions/[questionId]/answer ─────────────

describe("POST /api/runs/[runId]/questions/[questionId]/answer (3.B-10)", () => {
  const questionForRunAbc = { id: "q1", runId: "run_abc", status: "open" };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.getQuestion.mockResolvedValue(questionForRunAbc);
    mockRepo.answerQuestion.mockResolvedValue({ status: "answered" });
    mockRunner.answerQuestion.mockResolvedValue({ status: "answered" });
  });

  it("returns 200 with status=answered", async () => {
    const { POST } = await import("../runs/[runId]/questions/[questionId]/answer/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/questions/q1/answer",
      { answer: "Yes, proceed" }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", questionId: "q1" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string };
    expect(body.status).toBe("answered");
  });

  it("returns 200 with already_answered on duplicate (EC-F)", async () => {
    // Single write path: the route delegates to runner.answerQuestion (which
    // persists via the repo AND resolves in-process waiters). The old
    // repo-first flow made the runner's inner call see already_answered and
    // skip its resolvers, freezing answered runs (fixed with e2e Scenario 7).
    mockRunner.answerQuestion.mockResolvedValue({ status: "already_answered" });
    const { POST } = await import("../runs/[runId]/questions/[questionId]/answer/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/questions/q1/answer",
      { answer: "Already answered" }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", questionId: "q1" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string };
    expect(body.status).toBe("already_answered");
    // EC-F now lives inside runner.answerQuestion → repo.answerQuestion; the
    // route must call the runner exactly once and not double-write the repo.
    expect(mockRunner.answerQuestion).toHaveBeenCalledTimes(1);
    expect(mockRepo.answerQuestion).not.toHaveBeenCalled();
  });

  it("HIGH #2: returns 404 when question belongs to a different run (cross-run IDOR)", async () => {
    // question q_run_b belongs to run_B, not run_abc
    mockRepo.getQuestion.mockResolvedValue({ id: "q_run_b", runId: "run_B", status: "open" });
    const { POST } = await import("../runs/[runId]/questions/[questionId]/answer/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/questions/q_run_b/answer",
      { answer: "Trying to corrupt run_B" }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", questionId: "q_run_b" }),
    });
    expect(res.status).toBe(404);
    // answerQuestion must NOT be called — would corrupt run_B's state
    expect(mockRepo.answerQuestion).not.toHaveBeenCalled();
  });

  it("HIGH #2: returns 404 when question does not exist", async () => {
    mockRepo.getQuestion.mockResolvedValue(null);
    const { POST } = await import("../runs/[runId]/questions/[questionId]/answer/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/questions/nonexistent/answer",
      { answer: "Test" }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", questionId: "nonexistent" }),
    });
    expect(res.status).toBe(404);
    expect(mockRepo.answerQuestion).not.toHaveBeenCalled();
  });
});

// ─── 3.B-11 POST approve-plan ─────────────────────────────────────────────────

describe("POST /api/runs/[runId]/phases/[phaseId]/approve-plan (3.B-11)", () => {
  const awaitingGatePhase = {
    id: "rph_planning",
    runId: "run_abc",
    phase: "planning",
    phaseIdx: 0,
    status: "awaiting_gate",
    gateType: "plan_approval",
    gateState: "requested",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.listPhasesByRun.mockResolvedValue([awaitingGatePhase]);
    mockRunner.resolveGate.mockResolvedValue({ resolved: true });
  });

  it("returns 200 with gate=plan_approved", async () => {
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/approve-plan/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/phases/rph_planning/approve-plan",
      { approved: true }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_planning" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { gate: string };
    expect(body.gate).toBe("plan_approved");
  });

  it("returns 200 with gate=plan_rejected on approved=false", async () => {
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/approve-plan/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/phases/rph_planning/approve-plan",
      { approved: false }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_planning" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { gate: string };
    expect(body.gate).toBe("plan_rejected");
  });

  it("returns 409 when phase is not awaiting gate", async () => {
    mockRepo.listPhasesByRun.mockResolvedValue([{
      ...awaitingGatePhase,
      status: "running",
    }]);
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/approve-plan/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/phases/rph_planning/approve-plan",
      { approved: true }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_planning" }),
    });
    expect(res.status).toBe(409);
  });
});

// ─── 3.B-12 POST confirm-ship ─────────────────────────────────────────────────

describe("POST /api/runs/[runId]/phases/[phaseId]/confirm-ship (3.B-12)", () => {
  const awaitingShipPhase = {
    id: "rph_ship",
    runId: "run_abc",
    phase: "ship",
    phaseIdx: 4,
    status: "awaiting_gate",
    gateType: "ship_confirmation",
    gateState: "requested",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.listPhasesByRun.mockResolvedValue([awaitingShipPhase]);
    mockRepo.setShipGateConfirmed.mockResolvedValue(undefined);
    mockRunner.resolveGate.mockResolvedValue({ resolved: true });
  });

  it("confirmed=true: sets ship_gate_confirmed THEN resolves gate", async () => {
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/confirm-ship/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/phases/rph_ship/confirm-ship",
      { confirmed: true }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_ship" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { gate: string };
    expect(body.gate).toBe("ship_confirmed");

    // Verify order: setShipGateConfirmed BEFORE resolveGate
    const setCallOrder = mockRepo.setShipGateConfirmed.mock.invocationCallOrder[0];
    const resolveCallOrder = mockRunner.resolveGate.mock.invocationCallOrder[0];
    expect(setCallOrder).toBeLessThan(resolveCallOrder!);
  });

  it("confirmed=false: does NOT set ship_gate_confirmed", async () => {
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/confirm-ship/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/phases/rph_ship/confirm-ship",
      { confirmed: false }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_ship" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { gate: string };
    expect(body.gate).toBe("ship_aborted");
    expect(mockRepo.setShipGateConfirmed).not.toHaveBeenCalled();
  });
});

// ─── 3.B-16 POST extra-check ──────────────────────────────────────────────────

describe("POST /api/runs/[runId]/extra-check (3.B-16, HIGH #5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.appendNarration.mockResolvedValue({ id: "nar_1", seq: BigInt(1) });
  });

  it("HIGH #5: returns 501 Not Implemented with stub:true for valid kind", async () => {
    const { POST } = await import("../runs/[runId]/extra-check/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/extra-check",
      { kind: "design-critique" }
    );
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(501);
    const body = await res.json() as { taskId: string; kind: string; stub: boolean; code: string };
    expect(body.kind).toBe("design-critique");
    expect(body.stub).toBe(true);
    expect(body.code).toBe("not_implemented_v1");
    expect(body.taskId).toBeTruthy();
  });

  it("HIGH #5: does NOT emit appendNarration (no zombie started event)", async () => {
    const { POST } = await import("../runs/[runId]/extra-check/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/extra-check",
      { kind: "redteam-now" }
    );
    await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(mockRepo.appendNarration).not.toHaveBeenCalled();
    expect(mockBus.publish).not.toHaveBeenCalled();
  });

  it("returns 400 for invalid kind", async () => {
    const { POST } = await import("../runs/[runId]/extra-check/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/extra-check",
      { kind: "invalid-kind" }
    );
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(400);
  });

  it("returns 404 when run not found", async () => {
    mockRepo.getRun.mockResolvedValue(null);
    const { POST } = await import("../runs/[runId]/extra-check/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/missing/extra-check",
      { kind: "explore-light" }
    );
    const res = await POST(req, { params: Promise.resolve({ runId: "missing" }) });
    expect(res.status).toBe(404);
  });
});

// ─── HIGH #6 GET /api/runs/[runId] — shipSummary omitted ─────────────────────

describe("GET /api/runs/[runId] — shipSummary omitted (HIGH #6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.listPhasesByRun.mockResolvedValue([]);
    mockRepo.listOpenQuestions.mockResolvedValue([]);
    mockRepo.listNarrationFromSeq.mockResolvedValue([]);
  });

  it("shipSummary is undefined (not present) when run is not in ship phase", async () => {
    const { GET } = await import("../runs/[runId]/route");
    const req = makeNextRequest("GET", "http://localhost/api/runs/run_abc");
    const res = await GET(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    // Must NOT be present at all — not even as null/undefined JSON value
    expect(Object.prototype.hasOwnProperty.call(body, "shipSummary")).toBe(false);
  });

  it("shipSummary is undefined even when current phase is ship (not yet implemented)", async () => {
    const shipPhase = {
      id: "rph_ship",
      runId: "run_abc",
      phase: "ship",
      phaseIdx: 4,
      status: "running",
    };
    mockRepo.getRun.mockResolvedValue({ ...activeRun, currentPhaseId: "rph_ship" });
    mockRepo.listPhasesByRun.mockResolvedValue([shipPhase]);
    const { GET } = await import("../runs/[runId]/route");
    const req = makeNextRequest("GET", "http://localhost/api/runs/run_abc");
    const res = await GET(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(body, "shipSummary")).toBe(false);
  });
});

// ─── HIGH #3 amend-plan path traversal + payload cap ─────────────────────────

describe("POST /api/runs/[runId]/amend-plan — path traversal + payload (HIGH #3)", () => {
  let readFileSpy: import("vitest").MockInstance;
  let writeFileSpy: import("vitest").MockInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.updateRunStatus.mockResolvedValue(undefined);
    const nodefs = await import("node:fs");
    readFileSpy = vi.spyOn(nodefs.promises, "readFile").mockResolvedValue("# Plan content\n\nThis is the plan." as unknown as Awaited<ReturnType<typeof nodefs.promises.readFile>>);
    writeFileSpy = vi.spyOn(nodefs.promises, "writeFile").mockResolvedValue(undefined);
  });

  afterEach(() => {
    readFileSpy?.mockRestore();
    writeFileSpy?.mockRestore();
  });

  it("happy path: 200 on valid markdown_full", async () => {
    const { POST } = await import("../runs/[runId]/amend-plan/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/amend-plan",
      { markdown_full: "# Plan\n\nNew content here." }
    );
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(200);
    const body = await res.json() as { scope_hash_before: string; scope_hash_after: string };
    expect(body.scope_hash_before).toBeTruthy();
    expect(body.scope_hash_after).toBeTruthy();
  });

  it("returns 400 on oversized payload (>1MB markdown_full)", async () => {
    const { POST } = await import("../runs/[runId]/amend-plan/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/amend-plan",
      { markdown_full: "x".repeat(1_100_000) }
    );
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    // Zod max(1_000_000) returns 422 (invalid request body) — non-2xx
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it("returns 404 when run not found", async () => {
    mockRepo.getRun.mockResolvedValue(null);
    const { POST } = await import("../runs/[runId]/amend-plan/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/missing/amend-plan",
      { markdown_full: "# Plan" }
    );
    const res = await POST(req, { params: Promise.resolve({ runId: "missing" }) });
    expect(res.status).toBe(404);
  });

  it("returns 422 when plan file not found", async () => {
    const enoentErr = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    readFileSpy.mockRejectedValueOnce(enoentErr);
    const { POST } = await import("../runs/[runId]/amend-plan/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/amend-plan",
      { markdown_full: "# Plan" }
    );
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(422);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("plan_not_found");
    // HIGH #3: path must NOT be leaked in the error response
    expect(JSON.stringify(body)).not.toContain("/tmp/");
  });

  it("HIGH #3: returns 422 when feature_name contains path traversal (../)", async () => {
    mockRepo.getRun.mockResolvedValue({
      ...activeRun,
      options: { feature_name: "../../../etc/passwd" },
    });
    const { POST } = await import("../runs/[runId]/amend-plan/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/amend-plan",
      { markdown_full: "# Evil" }
    );
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(422);
    const body = await res.json() as { code: string };
    expect(["invalid_feature_name", "path_traversal_blocked"]).toContain(body.code);
  });
});

// ─── HIGH #3 context path traversal ──────────────────────────────────────────

describe("GET /api/runs/[runId]/context — path traversal (HIGH #3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.listPhasesByRun.mockResolvedValue([]);
    mockRepo.listNarrationFromSeq.mockResolvedValue([]);
  });

  it("happy path: 200 with plan_md", async () => {
    const { GET } = await import("../runs/[runId]/context/route");
    const req = makeNextRequest("GET", "http://localhost/api/runs/run_abc/context");
    const res = await GET(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(200);
    const body = await res.json() as { plan_md: string; run: unknown };
    expect(body.run).toBeTruthy();
  });

  it("HIGH #3: returns 422 when feature_name is a traversal path", async () => {
    mockRepo.getRun.mockResolvedValue({
      ...activeRun,
      options: { feature_name: "../../secret" },
    });
    const { GET } = await import("../runs/[runId]/context/route");
    const req = makeNextRequest("GET", "http://localhost/api/runs/run_abc/context");
    const res = await GET(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(422);
    const body = await res.json() as { code: string };
    expect(["invalid_feature_name", "path_traversal_blocked"]).toContain(body.code);
  });
});

// ─── ask-arth tests (MED #11 + HIGH #3) ──────────────────────────────────────

// Stub the Anthropic SDK for ask-arth tests
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      create: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "This is the meta-agent response." }],
      }),
    };
  },
}));

// Stub the DB for ask-arth tests
const mockDbInsert = vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
const mockDbSelect = vi.fn().mockReturnValue({
  from: vi.fn().mockReturnValue({
    where: vi.fn().mockReturnValue({
      limit: vi.fn().mockResolvedValue([{ id: "aat_thread1", runId: "run_abc" }]),
      orderBy: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([]),
      }),
    }),
  }),
});
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    insert: mockDbInsert,
    select: mockDbSelect,
  }),
}));

describe("POST /api/runs/[runId]/ask-arth (MED #11 + HIGH #3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.listPhasesByRun.mockResolvedValue([]);
    mockRepo.listNarrationFromSeq.mockResolvedValue([]);
    // Reset DB mock to default (thread found for this run)
    mockDbInsert.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: "aat_thread1", runId: "run_abc" }]),
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    });
    process.env.ANTHROPIC_API_KEY = "sk-test-key";
  });

  afterEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
  });

  it("returns 503 when ANTHROPIC_API_KEY is not set", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const { POST } = await import("../runs/[runId]/ask-arth/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/ask-arth",
      { question: "What is the plan?" }
    );
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(503);
  });

  it("MED #11: returns 400 when run is terminal", async () => {
    mockRepo.getRun.mockResolvedValue(terminalRun);
    const { POST } = await import("../runs/[runId]/ask-arth/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/ask-arth",
      { question: "Can we still amend?" }
    );
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(400);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("run_terminal");
  });

  it("returns 404 when threadId belongs to a different run (cross-run thread IDOR)", async () => {
    // Thread belongs to run_OTHER, not run_abc
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: "aat_other", runId: "run_OTHER" }]),
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    });
    const { POST } = await import("../runs/[runId]/ask-arth/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/ask-arth",
      { question: "Hijack thread", threadId: "aat_other" }
    );
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(404);
  });
});

// ─── CRITICAL #1 — POST /api/runs/[runId]/phases/[phaseId]/redteam-action ────

describe("POST /api/runs/[runId]/phases/[phaseId]/redteam-action (CRITICAL #1)", () => {
  const redteamGatePhase = {
    id: "rph_redteam",
    runId: "run_abc",
    phase: "review-pr",
    phaseIdx: 3,
    status: "awaiting_gate",
    gateType: "redteam_verdict",
    gateState: "requested",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.listPhasesByRun.mockResolvedValue([redteamGatePhase]);
    mockRepo.updatePhaseStatus.mockResolvedValue(undefined);
    mockRepo.compareAndSetRunStatus.mockResolvedValue(true);
    mockBus.publish.mockReturnValue(undefined);
    mockBus.currentSeq.mockReturnValue(5);
  });

  it("returns 400 for invalid action", async () => {
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/redteam-action/route");
    const { NextRequest } = await import("next/server");
    const req = new NextRequest(
      "http://localhost/api/runs/run_abc/phases/rph_redteam/redteam-action?action=invalid_action",
      { method: "POST", body: JSON.stringify({}), headers: { "Content-Type": "application/json" } }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_redteam" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("invalid_action");
  });

  it("returns 400 when action query param is missing", async () => {
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/redteam-action/route");
    const { NextRequest } = await import("next/server");
    const req = new NextRequest(
      "http://localhost/api/runs/run_abc/phases/rph_redteam/redteam-action",
      { method: "POST", body: JSON.stringify({}), headers: { "Content-Type": "application/json" } }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_redteam" }),
    });
    expect(res.status).toBe(400);
  });

  it("returns 404 when run not found", async () => {
    mockRepo.getRun.mockResolvedValue(null);
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/redteam-action/route");
    const { NextRequest } = await import("next/server");
    const req = new NextRequest(
      "http://localhost/api/runs/missing/phases/rph_redteam/redteam-action?action=fix_all",
      { method: "POST", body: JSON.stringify({}), headers: { "Content-Type": "application/json" } }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "missing", phaseId: "rph_redteam" }),
    });
    expect(res.status).toBe(404);
    const body = await res.json() as { error: string };
    expect(body.error).toContain("Run not found");
  });

  it("returns 409 when phase gate is not in awaiting_gate state", async () => {
    mockRepo.listPhasesByRun.mockResolvedValue([{
      ...redteamGatePhase,
      status: "completed",
    }]);
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/redteam-action/route");
    const { NextRequest } = await import("next/server");
    const req = new NextRequest(
      "http://localhost/api/runs/run_abc/phases/rph_redteam/redteam-action?action=fix_all",
      { method: "POST", body: JSON.stringify({}), headers: { "Content-Type": "application/json" } }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_redteam" }),
    });
    expect(res.status).toBe(409);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("gate_not_requested");
  });

  it("returns 422 when override with CRITICAL: prefixed finding IDs", async () => {
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/redteam-action/route");
    const { NextRequest } = await import("next/server");
    const req = new NextRequest(
      "http://localhost/api/runs/run_abc/phases/rph_redteam/redteam-action?action=override",
      {
        method: "POST",
        body: JSON.stringify({ findings_acknowledged: ["CRITICAL:f1", "HIGH:f2"] }),
        headers: { "Content-Type": "application/json" },
      }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_redteam" }),
    });
    expect(res.status).toBe(422);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("cannot_override_critical");
  });

  it("fix_all: returns 200 with action=fix_all", async () => {
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/redteam-action/route");
    const { NextRequest } = await import("next/server");
    const req = new NextRequest(
      "http://localhost/api/runs/run_abc/phases/rph_redteam/redteam-action?action=fix_all",
      { method: "POST", body: JSON.stringify({}), headers: { "Content-Type": "application/json" } }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_redteam" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { phase_id: string; action: string; status: string };
    expect(body.action).toBe("fix_all");
    expect(body.status).toBe("ok");
  });

  it("abort: returns 200, calls cancelRun + compareAndSetRunStatus", async () => {
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/redteam-action/route");
    const { NextRequest } = await import("next/server");
    const req = new NextRequest(
      "http://localhost/api/runs/run_abc/phases/rph_redteam/redteam-action?action=abort",
      { method: "POST", body: JSON.stringify({}), headers: { "Content-Type": "application/json" } }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_redteam" }),
    });
    expect(res.status).toBe(200);
    expect(mockRunner.cancelRun).toHaveBeenCalledWith("run_abc");
    expect(mockRepo.compareAndSetRunStatus).toHaveBeenCalledWith(
      "run_abc",
      expect.arrayContaining(["running", "awaiting_gate"]),
      "cancelled"
    );
    const body = await res.json() as { action: string; status: string };
    expect(body.action).toBe("abort");
  });
});

// ─── #81 — Whitespace-only goal rejected ──────────────────────────────────────

describe("#81 — whitespace-only goal validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.createRun.mockResolvedValue({ id: "run_new", status: "queued", projectId: "proj_1" });
    mockRunner.startRun.mockResolvedValue({ runId: "run_new" });
  });

  it("returns 400 when goal is whitespace-only", async () => {
    const { POST } = await import("../projects/[projectId]/runs/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/projects/proj_1/runs",
      { goal: "     " },
      { "Idempotency-Key": "idem-whitespace" }
    );
    const res = await POST(req, { params: Promise.resolve({ projectId: "proj_1" }) });
    expect(res.status).toBe(400);
    const body = await res.json() as { details: { fieldErrors: Record<string, string[]> } };
    expect(body.details.fieldErrors["goal"]).toBeDefined();
    expect(body.details.fieldErrors["goal"]![0]).toContain("whitespace");
  });

  it("returns 201 when goal has leading/trailing whitespace but non-whitespace content", async () => {
    const { POST } = await import("../projects/[projectId]/runs/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/projects/proj_1/runs",
      { goal: "  Add auth  " },
      { "Idempotency-Key": "idem-padded" }
    );
    const res = await POST(req, { params: Promise.resolve({ projectId: "proj_1" }) });
    expect(res.status).toBe(201);
  });
});

// ─── #86 — Cancel writes run_security_events ─────────────────────────────────

describe("#86 — cancel writes run_security_events audit row", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.compareAndSetRunStatus.mockResolvedValue(true);
    mockRepo.recordSecurityEvent.mockResolvedValue({ id: "se_1" });
  });

  it("calls recordSecurityEvent with run_cancelled after successful CAS", async () => {
    const { POST } = await import("../runs/[runId]/cancel/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/cancel");
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(200);
    // Give the void-fire-and-forget a tick to run
    await new Promise((r) => setTimeout(r, 0));
    expect(mockRepo.recordSecurityEvent).toHaveBeenCalledWith(
      "run_abc",
      "run_cancelled",
      expect.objectContaining({ prior_status: "running" })
    );
  });

  it("does NOT call recordSecurityEvent when CAS fails (already terminal)", async () => {
    mockRepo.compareAndSetRunStatus.mockResolvedValue(false);
    const { POST } = await import("../runs/[runId]/cancel/route");
    const req = makeNextRequest("POST", "http://localhost/api/runs/run_abc/cancel");
    const res = await POST(req, { params: Promise.resolve({ runId: "run_abc" }) });
    expect(res.status).toBe(409);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockRepo.recordSecurityEvent).not.toHaveBeenCalled();
  });
});

// ─── #87 — approve-plan validates flags ──────────────────────────────────────

describe("#87 — approve-plan flag validation", () => {
  const awaitingGatePhase = {
    id: "rph_planning",
    runId: "run_abc",
    phase: "planning",
    phaseIdx: 0,
    status: "awaiting_gate",
    gateType: "plan_approval",
    gateState: "requested",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.getRun.mockResolvedValue(activeRun);
    mockRepo.listPhasesByRun.mockResolvedValue([awaitingGatePhase]);
    mockRunner.resolveGate.mockResolvedValue({ resolved: true });
    // getFlagRegistry: return a registry that rejects --bogus
    mockRunner.getFlagRegistry = vi.fn().mockReturnValue({
      validate: (skill: string, flags: string[]) => {
        const unknown = flags.filter((f) => !["--frontend-only", "--backend-only", "--lite"].includes(f));
        if (unknown.length > 0) return { ok: false, unknown, conflicting: [] };
        return { ok: true };
      },
    });
  });

  it("returns 200 with valid flags", async () => {
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/approve-plan/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/phases/rph_planning/approve-plan",
      { approved: true, flags: { implement: ["--frontend-only"] } }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_planning" }),
    });
    expect(res.status).toBe(200);
    expect(mockRunner.resolveGate).toHaveBeenCalledWith(
      "run_abc", "rph_planning", true, { implement: ["--frontend-only"] }
    );
  });

  it("returns 422 with code=unknown_flags for bogus flags", async () => {
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/approve-plan/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/phases/rph_planning/approve-plan",
      { approved: true, flags: { implement: ["--bogus"] } }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_planning" }),
    });
    expect(res.status).toBe(422);
    const body = await res.json() as { code: string; flags: string[] };
    expect(body.code).toBe("unknown_flags");
    expect(body.flags).toContain("--bogus");
  });

  it("returns 200 with no flags field (backward compat)", async () => {
    const { POST } = await import("../runs/[runId]/phases/[phaseId]/approve-plan/route");
    const req = makeNextRequest(
      "POST",
      "http://localhost/api/runs/run_abc/phases/rph_planning/approve-plan",
      { approved: true }
    );
    const res = await POST(req, {
      params: Promise.resolve({ runId: "run_abc", phaseId: "rph_planning" }),
    });
    expect(res.status).toBe(200);
  });
});
