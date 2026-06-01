export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

export function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function optionalBoolean(value: unknown, fallback: boolean | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : fallback;
}

export function numberOr(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

export function stringRecordOr(value: unknown, fallback?: Record<string, string>): Record<string, string> | undefined {
  if (!isRecord(value)) return fallback ? { ...fallback } : undefined;
  const parsed = Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  return Object.keys(parsed).length > 0 ? parsed : fallback ? { ...fallback } : undefined;
}

export function recordOr(value: unknown, fallback?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isRecord(value)) return { ...value };
  return fallback ? { ...fallback } : undefined;
}

export function capabilitiesOr(value: unknown, fallback?: Record<string, boolean>): Record<string, boolean> | undefined {
  if (!isRecord(value)) return fallback ? { ...fallback } : undefined;
  const parsed = Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"),
  );
  return Object.keys(parsed).length > 0 ? parsed : fallback ? { ...fallback } : undefined;
}

export type OutputModality = "text" | "image" | "audio" | "video";
export type CapabilityFlags = Record<string, boolean>;
export type ThinkingLevelKey = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type ThinkingLevelMap = Partial<Record<ThinkingLevelKey, string | null>>;

const THINKING_LEVEL_KEYS: ThinkingLevelKey[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

export function inputOr(value: unknown, fallback: Array<"text" | "image">): Array<"text" | "image"> {
  if (!Array.isArray(value)) return [...fallback];
  const parsed = value.filter((entry): entry is "text" | "image" => entry === "text" || entry === "image");
  return parsed.length > 0 ? parsed : [...fallback];
}

export function outputOr(value: unknown, fallback?: OutputModality[]): OutputModality[] | undefined {
  if (!Array.isArray(value)) return fallback ? [...fallback] : undefined;
  const parsed = value.filter(
    (entry): entry is OutputModality => entry === "text" || entry === "image" || entry === "audio" || entry === "video",
  );
  return parsed.length > 0 ? parsed : fallback ? [...fallback] : undefined;
}

export function costOr(value: unknown, fallback: { input: number; output: number; cacheRead: number; cacheWrite: number }): { input: number; output: number; cacheRead: number; cacheWrite: number } {
  if (!isRecord(value)) return { ...fallback };
  return {
    input: typeof value.input === "number" ? value.input : fallback.input,
    output: typeof value.output === "number" ? value.output : fallback.output,
    cacheRead: typeof value.cacheRead === "number" ? value.cacheRead : fallback.cacheRead,
    cacheWrite: typeof value.cacheWrite === "number" ? value.cacheWrite : fallback.cacheWrite,
  };
}

export function thinkingLevelMapOr(value: unknown, fallback?: ThinkingLevelMap): ThinkingLevelMap | undefined {
  if (!isRecord(value)) return fallback ? { ...fallback } : undefined;
  const parsed: ThinkingLevelMap = {};
  for (const key of THINKING_LEVEL_KEYS) {
    if (typeof value[key] === "string" || value[key] === null) {
      parsed[key] = value[key];
    }
  }
  return Object.keys(parsed).length > 0 ? parsed : fallback ? { ...fallback } : undefined;
}
