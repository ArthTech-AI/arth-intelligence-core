"use client";

import Link from "next/link";
import { StatusLight } from "@/components/shared/status-light";

export interface ProjectData {
  id: string;
  name: string;
  status: "active" | "idle" | "completed" | "error" | "offline";
  sessionsToday: number;
  lastActive: string | null;
  cost: number | null;
  velocity: number;
}

interface ProjectCardProps {
  project: ProjectData;
}

function getVelocityBarColor(velocity: number): string {
  if (velocity > 80) return "bg-emerald-500";
  if (velocity > 50) return "bg-amber-500";
  return "bg-red-500";
}

function formatRelativeTime(isoDate: string | null): string {
  if (!isoDate) return "No activity";
  const diffMs = Date.now() - new Date(isoDate).getTime();
  const mins = Math.round(diffMs / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

export function ProjectCard({ project }: ProjectCardProps) {
  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm p-4 h-full transition-colors hover:border-zinc-700 group">
      {/* Header — links to project detail */}
      <Link href={`/project/${encodeURIComponent(project.id)}`} className="block">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-medium text-zinc-100 truncate mr-2 group-hover:text-indigo-300 transition-colors">
            {project.name}
          </h3>
          <StatusLight status={project.status} size="md" />
        </div>
      </Link>

      {/* Stats row */}
      <div className="flex items-center gap-4 mb-4 text-xs">
        <div className="flex items-center gap-1.5">
          <span className="text-zinc-500">Sessions</span>
          <span className="text-emerald-400 font-medium">{project.sessionsToday} today</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-zinc-500">Last</span>
          <span className="text-zinc-400 font-medium">
            {project.status === "active" ? "Active now" : formatRelativeTime(project.lastActive)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-zinc-500">Cost</span>
          <span className="text-amber-400 font-medium">
            {project.cost === null ? "Unknown" : `$${project.cost.toFixed(2)}`}
          </span>
        </div>
      </div>

      {/* Velocity bar */}
      <div className="space-y-1 mb-4">
        <div className="flex justify-between text-[10px]">
          <span className="text-zinc-500" title="Composite quality score across sessions">Velocity</span>
          <span className="text-zinc-500">{project.velocity}</span>
        </div>
        <div className="health-bar">
          <div
            className={`health-bar-fill ${getVelocityBarColor(project.velocity)}`}
            style={{ width: `${project.velocity}%` }}
          />
        </div>
      </div>

      {/* Sessions link */}
      <Link
        href={`/projects/${project.id}/sessions`}
        className="flex items-center gap-1.5 text-[11px] text-indigo-500/70 hover:text-indigo-400 transition-colors duration-100 focus:outline-none focus:ring-1 focus:ring-indigo-500/30 rounded-sm"
        aria-label={`View OTEL sessions for ${project.name}`}
      >
        <span>OTEL sessions</span>
        <span className="text-[10px]">→</span>
      </Link>
    </div>
  );
}
