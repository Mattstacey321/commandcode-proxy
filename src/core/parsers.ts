import { isRecord, optionalString } from "../utils.ts";
import type { CommandCodeToolCall, MappedStopReason, ParsedContentBlock } from "./types.ts";

export function decodeXmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function parseParameterValue(value: string): unknown {
  const decoded = decodeXmlEntities(value.trim());
  if (!decoded) return "";
  if (/^(?:true|false|null|-?\d+(?:\.\d+)?|[\[{])/.test(decoded)) {
    try {
      return JSON.parse(decoded);
    } catch {
      return decoded;
    }
  }
  return decoded;
}

export function parseDsmlToolCalls(dsml: string, baseIndex: number): CommandCodeToolCall[] {
  const toolCalls: CommandCodeToolCall[] = [];
  const invokePattern = /<｜｜DSML｜｜invoke\s+[^>]*name=["']([^"']+)["'][^>]*>([\s\S]*?)<\/｜｜DSML｜｜invoke>/gi;
  let invokeMatch: RegExpExecArray | null;
  while ((invokeMatch = invokePattern.exec(dsml)) !== null) {
    const name = decodeXmlEntities(invokeMatch[1].trim());
    if (!name) continue;
    const args: Record<string, unknown> = {};
    const parameterPattern = /<｜｜DSML｜｜parameter\s+[^>]*name=["']([^"']+)["'][^>]*?(?:string=["']([^"']+)["'])?[^>]*>([\s\S]*?)<\/｜｜DSML｜｜parameter>/gi;
    let parameterMatch: RegExpExecArray | null;
    while ((parameterMatch = parameterPattern.exec(invokeMatch[2])) !== null) {
      const key = decodeXmlEntities(parameterMatch[1].trim());
      if (!key) continue;
      const rawValue = parameterMatch[3];
      args[key] = parameterMatch[2] === "true" ? decodeXmlEntities(rawValue.trim()) : parseParameterValue(rawValue);
    }
    toolCalls.push({
      type: "toolCall",
      id: `command-code-tool-${baseIndex + toolCalls.length}`,
      name,
      arguments: args,
    });
  }
  return toolCalls;
}

export function parseXmlToolCalls(xml: string, baseIndex: number): CommandCodeToolCall[] {
  const toolCalls: CommandCodeToolCall[] = [];
  const toolCallPattern = /<tool_call\s+[^>]*name=["']([^"']+)["'][^>]*>([\s\S]*?)<\/tool_call>/gi;
  let toolCallMatch: RegExpExecArray | null;
  while ((toolCallMatch = toolCallPattern.exec(xml)) !== null) {
    const name = decodeXmlEntities(toolCallMatch[1].trim());
    if (!name) continue;
    const body = toolCallMatch[2];
    const args: Record<string, unknown> = {};
    const parameterPattern = /<parameter\s+[^>]*name=["']([^"']+)["'][^>]*>([\s\S]*?)<\/parameter>/gi;
    let parameterMatch: RegExpExecArray | null;
    while ((parameterMatch = parameterPattern.exec(body)) !== null) {
      const key = decodeXmlEntities(parameterMatch[1].trim());
      if (!key) continue;
      args[key] = parseParameterValue(parameterMatch[2]);
    }
    toolCalls.push({
      type: "toolCall",
      id: `command-code-tool-${baseIndex + toolCalls.length}`,
      name,
      arguments: args,
    });
  }
  return toolCalls;
}

export function parseTextMarkup(text: string, baseIndex: number): ParsedContentBlock[] {
  const blocks: ParsedContentBlock[] = [];
  const pattern = /<thinking>([\s\S]*?)<\/thinking>|<tool_calls>([\s\S]*?)<\/tool_calls>|<｜｜DSML｜｜tool_calls>([\s\S]*?)<\/｜｜DSML｜｜tool_calls>/gi;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const visible = text.slice(cursor, match.index);
    if (visible.trim().length > 0) blocks.push({ type: "text", text: visible.trim() });
    if (match[1] !== undefined) {
      const thinking = decodeXmlEntities(match[1].trim());
      if (thinking.length > 0) blocks.push({ type: "thinking", thinking });
    } else if (match[2] !== undefined) {
      blocks.push(...parseXmlToolCalls(match[2], baseIndex + blocks.length).map((toolCall) => ({ type: "toolCall" as const, toolCall })));
    } else if (match[3] !== undefined) {
      blocks.push(...parseDsmlToolCalls(match[3], baseIndex + blocks.length).map((toolCall) => ({ type: "toolCall" as const, toolCall })));
    }
    cursor = pattern.lastIndex;
  }
  const rest = text.slice(cursor);
  if (rest.trim().length > 0) blocks.push({ type: "text", text: rest.trim() });
  return blocks;
}

export function parseToolCall(part: Record<string, unknown>, index: number): CommandCodeToolCall | null {
  const type = typeof part.type === "string" ? part.type : "";
  if (type !== "tool_use" && type !== "toolUse" && type !== "toolCall" && type !== "tool-call") return null;
  const name = optionalString(part.name) ?? optionalString(part.toolName) ?? "tool";
  const id = optionalString(part.id) ?? optionalString(part.toolCallId) ?? `command-code-tool-${index}`;
  const rawArguments = part.input ?? part.arguments ?? {};
  return {
    type: "toolCall",
    id,
    name,
    arguments: isRecord(rawArguments) ? rawArguments : { value: rawArguments },
  };
}

export function parseContentBlocks(content: unknown): ParsedContentBlock[] {
  if (typeof content === "string") return content ? parseTextMarkup(content, 0) : [];
  if (!Array.isArray(content)) return [];
  const blocks: ParsedContentBlock[] = [];
  content.forEach((part, index) => {
    if (typeof part === "string") {
      if (part) blocks.push(...parseTextMarkup(part, index));
      return;
    }
    if (!isRecord(part)) return;
    const toolCall = parseToolCall(part, index);
    if (toolCall) {
      blocks.push({ type: "toolCall", toolCall });
      return;
    }
    if (part.type === "thinking" || part.type === "reasoning") {
      const thinking = typeof part.thinking === "string" ? part.thinking : typeof part.text === "string" ? part.text : "";
      if (thinking.length > 0) blocks.push({ type: "thinking", thinking });
      return;
    }
    if (typeof part.text === "string" && part.text.length > 0) {
      blocks.push(...parseTextMarkup(part.text, index));
    }
  });
  return blocks;
}

export function mapStopReason(rawStopReason: unknown, hasToolCalls: boolean): MappedStopReason {
  const reason = typeof rawStopReason === "string" ? rawStopReason : "stop";
  switch (reason) {
    case "end_turn":
    case "stop":
    case "stop_sequence":
      return { stopReason: hasToolCalls ? "toolUse" : "stop" };
    case "max_tokens":
    case "length":
      return { stopReason: "length" };
    case "tool_use":
    case "tool-calls":
    case "tool_calls":
      return { stopReason: "toolUse" };
    case "content_filter":
      return { stopReason: "error", errorMessage: "CommandCode stop_reason: content_filter" };
    default:
      return { stopReason: hasToolCalls ? "toolUse" : "stop" };
  }
}

export function parseSseLine(line: string): unknown | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  const jsonText = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
  if (!jsonText || jsonText === "[DONE]") return undefined;
  try {
    return JSON.parse(jsonText);
  } catch {
    return undefined;
  }
}

export function eventText(event: Record<string, unknown>): string {
  return typeof event.text === "string" ? event.text : typeof event.delta === "string" ? event.delta : "";
}

export function eventId(event: Record<string, unknown>): string {
  return typeof event.id === "string" ? event.id : "default";
}
