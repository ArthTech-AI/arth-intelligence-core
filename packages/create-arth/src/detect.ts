import { execSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Tool detection
// ---------------------------------------------------------------------------

export interface ToolInfo {
  name: string;
  installed: boolean;
  version?: string;
}

const TOOLS: { name: string; command: string }[] = [
  { name: "Claude Code", command: "claude" },
  { name: "Codex CLI", command: "codex" },
  { name: "Gemini CLI", command: "gemini" },
  { name: "Cursor", command: "cursor" },
  { name: "Kiro", command: "kiro" },
];

function whichCommand(bin: string): { found: boolean; version?: string } {
  try {
    execSync(`which ${bin}`, { stdio: "pipe" });
    // Try to grab a version string
    try {
      const ver = execSync(`${bin} --version`, { stdio: "pipe" })
        .toString()
        .trim()
        .split("\n")[0];
      return { found: true, version: ver };
    } catch {
      return { found: true };
    }
  } catch {
    return { found: false };
  }
}

export function detectTools(): ToolInfo[] {
  return TOOLS.map(({ name, command }) => {
    const { found, version } = whichCommand(command);
    return { name, installed: found, version };
  });
}

// ---------------------------------------------------------------------------
// Stack detection
// ---------------------------------------------------------------------------

export interface StackInfo {
  languages: string[];
  frameworks: string[];
  hasTests: boolean;
  hasCi: boolean;
  hasDocker: boolean;
}

function fileExists(dir: string, filename: string): boolean {
  return existsSync(join(dir, filename));
}

function readJson(filepath: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(filepath, "utf-8"));
  } catch {
    return null;
  }
}

export function detectStack(projectPath: string): StackInfo {
  const languages: Set<string> = new Set();
  const frameworks: Set<string> = new Set();
  let hasTests = false;
  let hasCi = false;
  let hasDocker = false;

  // --- Node / JavaScript / TypeScript ---
  if (fileExists(projectPath, "package.json")) {
    languages.add("JavaScript");
    const pkg = readJson(join(projectPath, "package.json"));
    if (pkg) {
      const allDeps = {
        ...(pkg.dependencies as Record<string, string> | undefined),
        ...(pkg.devDependencies as Record<string, string> | undefined),
      };

      if (allDeps.typescript || fileExists(projectPath, "tsconfig.json")) {
        languages.add("TypeScript");
      }
      if (allDeps.next) frameworks.add("Next.js");
      if (allDeps.react) frameworks.add("React");
      if (allDeps.vue) frameworks.add("Vue");
      if (allDeps.svelte || allDeps["@sveltejs/kit"]) frameworks.add("Svelte");
      if (allDeps.express) frameworks.add("Express");
      if (allDeps.fastify) frameworks.add("Fastify");
      if (allDeps.nest || allDeps["@nestjs/core"]) frameworks.add("NestJS");

      // Test detection
      if (
        allDeps.jest ||
        allDeps.vitest ||
        allDeps.mocha ||
        allDeps["@playwright/test"] ||
        allDeps.cypress
      ) {
        hasTests = true;
      }
    }
  }

  // --- Python ---
  if (
    fileExists(projectPath, "requirements.txt") ||
    fileExists(projectPath, "pyproject.toml") ||
    fileExists(projectPath, "setup.py")
  ) {
    languages.add("Python");

    if (fileExists(projectPath, "pyproject.toml")) {
      try {
        const content = readFileSync(
          join(projectPath, "pyproject.toml"),
          "utf-8",
        );
        if (content.includes("fastapi")) frameworks.add("FastAPI");
        if (content.includes("django")) frameworks.add("Django");
        if (content.includes("flask")) frameworks.add("Flask");
        if (content.includes("pytest")) hasTests = true;
      } catch {
        // Ignore read errors
      }
    }

    if (fileExists(projectPath, "requirements.txt")) {
      try {
        const content = readFileSync(
          join(projectPath, "requirements.txt"),
          "utf-8",
        );
        if (content.includes("fastapi")) frameworks.add("FastAPI");
        if (content.includes("django")) frameworks.add("Django");
        if (content.includes("flask")) frameworks.add("Flask");
        if (content.includes("pytest")) hasTests = true;
      } catch {
        // Ignore read errors
      }
    }
  }

  // --- Rust ---
  if (fileExists(projectPath, "Cargo.toml")) {
    languages.add("Rust");
    try {
      const content = readFileSync(
        join(projectPath, "Cargo.toml"),
        "utf-8",
      );
      if (content.includes("actix")) frameworks.add("Actix");
      if (content.includes("axum")) frameworks.add("Axum");
      if (content.includes("rocket")) frameworks.add("Rocket");
    } catch {
      // Ignore read errors
    }
  }

  // --- Go ---
  if (fileExists(projectPath, "go.mod")) {
    languages.add("Go");
    try {
      const content = readFileSync(join(projectPath, "go.mod"), "utf-8");
      if (content.includes("gin-gonic")) frameworks.add("Gin");
      if (content.includes("gofiber")) frameworks.add("Fiber");
      if (content.includes("echo")) frameworks.add("Echo");
    } catch {
      // Ignore read errors
    }
  }

  // --- Java / Kotlin ---
  if (
    fileExists(projectPath, "pom.xml") ||
    fileExists(projectPath, "build.gradle") ||
    fileExists(projectPath, "build.gradle.kts")
  ) {
    languages.add("Java");
    if (fileExists(projectPath, "build.gradle.kts")) {
      languages.add("Kotlin");
    }
    frameworks.add("Spring"); // Most common for Java projects with gradle/maven
  }

  // --- CI detection ---
  if (
    fileExists(projectPath, ".github/workflows") ||
    fileExists(projectPath, ".gitlab-ci.yml") ||
    fileExists(projectPath, ".circleci") ||
    fileExists(projectPath, "Jenkinsfile") ||
    fileExists(projectPath, ".travis.yml")
  ) {
    hasCi = true;
  }

  // --- Docker detection ---
  if (
    fileExists(projectPath, "Dockerfile") ||
    fileExists(projectPath, "docker-compose.yml") ||
    fileExists(projectPath, "docker-compose.yaml") ||
    fileExists(projectPath, "compose.yml") ||
    fileExists(projectPath, "compose.yaml")
  ) {
    hasDocker = true;
  }

  // --- Test directory fallback ---
  if (
    !hasTests &&
    (fileExists(projectPath, "tests") ||
      fileExists(projectPath, "test") ||
      fileExists(projectPath, "__tests__") ||
      fileExists(projectPath, "spec"))
  ) {
    hasTests = true;
  }

  return {
    languages: [...languages],
    frameworks: [...frameworks],
    hasTests,
    hasCi,
    hasDocker,
  };
}
