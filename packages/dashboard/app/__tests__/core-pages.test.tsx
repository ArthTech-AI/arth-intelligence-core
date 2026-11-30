/**
 * Core-edition page behaviour (ee-seams Phase 2b A2.10). `@arth/ee-slots` is forced to
 * the core stubs so the same assertions hold in both edition test runs.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@arth/ee-slots", async () => await import("@/lib/ee-slots/core"));
vi.mock("server-only", () => ({}));

class NotFound extends Error {}
class Redirected extends Error {}
const redirect = vi.fn((to: string) => {
  throw new Redirected(to);
});
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new NotFound("NEXT_NOT_FOUND");
  },
  redirect: (to: string) => redirect(to),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/orchestrate-flag", () => ({ orchestrateUiEnabled: () => true }));

const getCloudFindings = vi.fn();
const getFeasibilityByRun = vi.fn().mockResolvedValue(new Map());
vi.mock("@/lib/queries-findings", () => ({
  getCloudFindings: (...a: unknown[]) => getCloudFindings(...a),
  getFeasibilityByRun: (...a: unknown[]) => getFeasibilityByRun(...a),
}));

const getRunDetail = vi.fn();
const getObservabilitySessionForRun = vi.fn().mockResolvedValue(null);
const getActiveRunCountAcrossProjects = vi.fn().mockResolvedValue(0);
vi.mock("@/lib/queries-runs", () => ({
  getRunDetail: (...a: unknown[]) => getRunDetail(...a),
  getObservabilitySessionForRun: (...a: unknown[]) => getObservabilitySessionForRun(...a),
  getActiveRunCountAcrossProjects: () => getActiveRunCountAcrossProjects(),
}));

const getRun = vi.fn();
vi.mock("@/lib/runs-runtime", () => ({ getRunsRepo: () => ({ getRun: (...a: unknown[]) => getRun(...a) }) }));

vi.mock("@/lib/queries", () => ({ getProjectsForPicker: vi.fn().mockResolvedValue([]) }));
const getProjectKnowledge = vi.fn();
vi.mock("@/lib/queries-knowledge", () => ({
  getProjectKnowledge: (...a: unknown[]) => getProjectKnowledge(...a),
}));

vi.mock("@/components/findings/findings-view", () => ({
  CloudFindingsView: () => <div data-testid="core-findings-view" />,
}));
vi.mock("@/components/runs/run-detail", () => ({
  RunDetail: () => <div data-testid="run-detail" />,
}));
vi.mock("@/components/runs/run-starter", () => ({
  RunStarter: () => <div data-testid="run-starter" />,
}));
vi.mock("@/components/knowledge/live-run-indicator", () => ({ LiveRunIndicator: () => null }));
vi.mock("@/components/experiments/launch-tagged-session-modal", () => ({ AdminExportButton: () => null }));

import FindingsPage from "../runs/[runId]/findings/page";
import RunPage from "../runs/[runId]/page";
import NewRunPage from "../runs/new/page";
import KnowledgePage from "../knowledge/[projectId]/page";
import RootLayout from "../layout";

const BANNED = /\b(upgrade|unlock|pro|premium|pricing|contact|buy|free trial|coming soon)\b/i;

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  getObservabilitySessionForRun.mockResolvedValue(null);
});

function cloudRun(extra: Record<string, unknown> = {}) {
  return {
    id: "r1",
    projectId: "p1",
    goal: "calibrate acme-app",
    status: "running",
    currentPhaseId: null,
    shipGateConfirmed: false,
    shipGateLockedAt: null,
    costUsd: 0,
    startedAt: null,
    endedAt: null,
    options: { kind: "cloud-calibrate" },
    ...extra,
  };
}

describe("core /runs/[runId]/findings", () => {
  const params = Promise.resolve({ runId: "r1" });

  it("doc present: renders the core FindingsView", async () => {
    getCloudFindings.mockResolvedValue({ kind: "cloud-calibrate" });
    render(await FindingsPage({ params }));
    expect(screen.getByTestId("core-findings-view")).toBeTruthy();
    expect(screen.queryByText(/Team feature/)).toBeNull();
  });

  it("no doc + cloud-kind run: team-feature empty state, no button or extra link", async () => {
    getCloudFindings.mockResolvedValue(null);
    getRun.mockResolvedValue(cloudRun());
    const { container } = render(await FindingsPage({ params }));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Team feature: cloud findings");
    const section = container.querySelector("section")!;
    expect(section.textContent).toContain("This cloud run has no stored findings document in this installation.");
    expect(section.querySelector("a, button")).toBeNull();
    expect(BANNED.test(section.textContent ?? "")).toBe(false);
  });

  it("no doc + local run: 404", async () => {
    getCloudFindings.mockResolvedValue(null);
    getRun.mockResolvedValue(cloudRun({ options: {} }));
    await expect(FindingsPage({ params })).rejects.toThrow(NotFound);
  });

  it("no doc + unknown run: 404", async () => {
    getCloudFindings.mockResolvedValue(null);
    getRun.mockResolvedValue(null);
    await expect(FindingsPage({ params })).rejects.toThrow(NotFound);
  });
});

describe("core /runs/[runId]", () => {
  const params = Promise.resolve({ runId: "r1" });
  const detail = (run: ReturnType<typeof cloudRun>) => ({
    run,
    phases: [],
    openQuestions: [],
    shipSummary: undefined,
    redTeamFindings: [],
    planMarkdown: undefined,
    flagRegistry: [],
    presentPhases: [],
    recentNarration: [],
  });

  it("cloud-kind run: team-feature empty state, no cancel control, no run detail", async () => {
    getRunDetail.mockResolvedValue(detail(cloudRun()));
    const { container } = render(await RunPage({ params }));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Team feature: cloud run control room");
    const section = container.querySelector("section")!;
    expect(section.textContent).toContain(
      "This run was started in the team edition. Its recorded data is shown on this page. Live control and recap are available in the team edition.",
    );
    expect(section.querySelector("a, button")).toBeNull();
    expect(BANNED.test(section.textContent ?? "")).toBe(false);
    expect(screen.queryByTestId("cancel-run-trigger")).toBeNull();
    expect(screen.queryByText(/cancel/i)).toBeNull();
    expect(screen.queryByTestId("run-detail")).toBeNull();
  });

  it("local run: the normal RunDetail", async () => {
    getRunDetail.mockResolvedValue(detail(cloudRun({ options: {} })));
    render(await RunPage({ params }));
    expect(screen.getByTestId("run-detail")).toBeTruthy();
    expect(screen.queryByText(/Team feature/)).toBeNull();
  });
});

describe("core /runs/new", () => {
  it("does not redirect to /cloud/new; shows the local RunStarter", async () => {
    render(await NewRunPage());
    expect(redirect).not.toHaveBeenCalled();
    expect(screen.getByTestId("run-starter")).toBeTruthy();
  });
});

describe("core /knowledge/[projectId]", () => {
  const knowledge = (over: Record<string, unknown> = {}) => ({
    name: "acme-app",
    currentCalibrate: null,
    rescans: [],
    plansByFeature: [],
    ...over,
  });
  const props = (tab?: string) => ({
    params: Promise.resolve({ projectId: "p1" }),
    searchParams: Promise.resolve({ tab }),
  });

  it("no stored data and no ?tab: no tab nav, no new-run link, empty-state copy", async () => {
    getProjectKnowledge.mockResolvedValue(knowledge());
    const { container } = render(await KnowledgePage(props()));
    expect(container.querySelector("nav")).toBeNull();
    expect(container.querySelector('a[href^="/cloud/new"]')).toBeNull();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Team feature: calibrate knowledge");
    expect(BANNED.test(container.querySelector("section")!.textContent ?? "")).toBe(false);
  });

  it("direct URL ?tab=planning with no plans: that tab shows, with the empty state", async () => {
    getProjectKnowledge.mockResolvedValue(knowledge());
    const { container } = render(await KnowledgePage(props("planning")));
    const nav = container.querySelector("nav")!;
    expect(nav.textContent).toContain("Planning");
    expect(nav.textContent).not.toContain("Calibrate");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Team feature: planning knowledge");
  });

  it("stored calibrate data: the Calibrate tab shows without ?tab", async () => {
    getProjectKnowledge.mockResolvedValue(
      knowledge({ currentCalibrate: { findings: { kind: "cloud-calibrate" }, run: { runId: "r1" } } }),
    );
    const { container } = render(await KnowledgePage(props()));
    expect(container.querySelector("nav")!.textContent).toContain("Calibrate");
    expect(screen.getByTestId("core-findings-view")).toBeTruthy();
  });
});

describe("core sidebar edition footer", () => {
  it("shows plain text 'core edition' with no link", async () => {
    const html = renderToStaticMarkup(await RootLayout({ children: null }));
    const m = html.match(/<p[^>]*data-testid="sidebar-edition"[^>]*>([^<]*)<\/p>/);
    expect(m?.[1]).toBe("core edition");
    expect(html).toContain("text-zinc-400");
    expect(html.match(/<a[^>]*>[^<]*core edition/)).toBeNull();
  });
});
