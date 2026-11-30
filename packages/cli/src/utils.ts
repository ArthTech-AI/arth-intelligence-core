import { execSync } from "node:child_process";

/**
 * Detect the git remote origin URL for a given directory.
 * Returns null if not a git repo or no remote configured.
 */
export function detectGitRemote(projectPath: string): string | null {
  try {
    const remote = execSync("git remote get-url origin", {
      cwd: projectPath,
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    return remote || null;
  } catch {
    return null;
  }
}
