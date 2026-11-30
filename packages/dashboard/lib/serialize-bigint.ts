/**
 * BigInt serialization — JSON.stringify cannot handle BigInt values natively.
 */

/** Recursively converts BigInt to Number for NextResponse.json payloads. */
export function serializeBigIntToNumber<T>(value: T): T {
  if (typeof value === "bigint") return Number(value) as unknown as T;
  if (Array.isArray(value)) return value.map(serializeBigIntToNumber) as unknown as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as object)) out[k] = serializeBigIntToNumber(v);
    return out as unknown as T;
  }
  return value;
}

/** JSON.stringify replacer that converts BigInt to string. */
export function bigintToStringReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}
