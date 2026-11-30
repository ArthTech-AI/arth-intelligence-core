/**
 * Scanner registry — map-based store for LiveScanner instances.
 * Scanners self-register at module load via registerScanner().
 */
import type { LiveScanner } from "./types.js";

const scanners = new Map<string, LiveScanner>();

export function registerScanner(scanner: LiveScanner): void {
  scanners.set(scanner.tool, scanner);
}

export function getScanner(tool: string): LiveScanner | undefined {
  return scanners.get(tool);
}

export function getAllScanners(): LiveScanner[] {
  return [...scanners.values()];
}
