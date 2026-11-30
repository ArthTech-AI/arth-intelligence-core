import { engineAuthHeaders } from "./engine-auth";

const ENGINE_URL = process.env.NEXT_PUBLIC_ENGINE_URL ?? "http://localhost:4319";

async function engineGet<T>(path: string): Promise<T> {
  const response = await fetch(`${ENGINE_URL}${path}`, { headers: engineAuthHeaders(), cache: "no-store" });
  if (!response.ok) throw new Error(`Engine request failed: ${response.status}`);
  return response.json() as Promise<T>;
}

export interface EvaluationReport {
  attempts: number;
  evidence: { attempts: number; verifiedAttempts: number; curatedLabels: number; outcomeLabels: number; mixedLabels: number; linkedOutcomes: number; outcomeBackedAttempts: number; recommendationEligible: boolean; warning: string | null };
  outcomes: { attached: number; by_status: Record<string, number> };
  arms: Array<{ comparisonArm: string; attempts: number; verifiedAttempts: number; passes: number; passRate: number | null; totalCostUsd: number; costPerVerifiedPassUsd: number | null; medianWallClockMs: number | null }>;
}

export async function listEvaluationProjects(): Promise<Array<{ id: string; name: string }>> {
  return (await engineGet<{ projects: Array<{ id: string; name: string }> }>("/api/evaluations/projects")).projects;
}

export async function listEvaluationRuns(projectId: string): Promise<string[]> {
  return (await engineGet<{ runs: string[] }>(`/api/evaluations/runs?project_id=${encodeURIComponent(projectId)}`)).runs;
}

export async function getEvaluationReport(
  projectId: string,
  evaluationId: string,
  comparisonEvaluationId?: string,
): Promise<EvaluationReport> {
  const comparison = comparisonEvaluationId
    ? `&comparison_evaluation_id=${encodeURIComponent(comparisonEvaluationId)}`
    : "";
  return engineGet<EvaluationReport>(
    `/api/evaluations/report?project_id=${encodeURIComponent(projectId)}&evaluation_id=${encodeURIComponent(evaluationId)}${comparison}`,
  );
}
