"use server";

import { getDb } from "./db";
import {
  listProjects,
} from "@arth/engine";

// ─── Task Submission (stub — task queue removed) ─────────────────────────────

export interface SubmitTaskInput {
  projectId: string;
  description: string;
  tool?: string;
}

export interface SubmitTaskResult {
  workflowId: string;
  taskIds: string[];
}

export async function submitTask(_input: SubmitTaskInput): Promise<SubmitTaskResult> {
  // Task queue tables removed — this is a no-op stub
  return { workflowId: "", taskIds: [] };
}

// ─── Task Status Polling (stub — task queue removed) ─────────────────────────

export interface TaskStatus {
  id: string;
  tool: string;
  taskType: string;
  description: string;
  status: string;
  result: Record<string, unknown> | null;
  createdAt: string;
  claimedAt: string | null;
  completedAt: string | null;
}

export interface WorkflowProgress {
  workflowId: string;
  name: string;
  phase: string;
  status: string;
  totalCost: number;
  tasks: TaskStatus[];
}

export async function getWorkflowProgress(
  _workflowId: string,
): Promise<WorkflowProgress | null> {
  // Task queue tables removed
  return null;
}

// ─── Project List for Selector ───────────────────────────────────────────────

export async function getProjectsForSelector(): Promise<
  Array<{ id: string; name: string }>
> {
  const db = getDb();
  const projects = await listProjects(db);
  return projects.map((p) => ({ id: p.id, name: p.name }));
}
