import fs from "node:fs/promises";
import path from "node:path";
import { deserialize, serialize } from "node:v8";
import { promisify } from "node:util";
import { deflateRaw, inflateRaw } from "node:zlib";
import { StringDecoder } from "node:string_decoder";
import {
  parseUpdateStepsInput,
  type ArtifactKind,
  type PendingQuestionInfo,
  type SubagentArtifactInfo,
  type SubagentDetail,
  type SubagentList,
  type SubagentState,
  type SubagentSummary,
  type TaskSnapshot,
  type TranscriptEntry,
} from "../shared/contracts";
import {
  IMAGE_MIME,
  MAX_IMAGE_BYTES,
  classifyArtifactKind,
  decodeTextPrefix,
  readSafeRelativeFile,
  scanBrainFiles,
  spend,
  splitArtifactPath,
  withSafeRelativeFile,
  type ScanBudget,
} from "./artifacts";
import { readTranscriptHeadFromHandle } from "./transcriptHead";
import type { ContextReader } from "./context";
import { REAL_CLI_DIR } from "./paths";
import type { PaseoApi } from "./types";

/**
 * agy runs subagents as conversations of their own. Every conversation keeps a JSON-lines log at
 * `brain/<id>/.system_generated/logs/transcript.jsonl` (agy hands the same path to the parent model).
 * A parent's log holds each `invoke_subagent` call and the id of the conversation it created; a
 * child reports back with `send_message`, which lands in the parent's `messages/` folder.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CREATED_ID = /Created the following subagent:[\s\S]*?"conversationId"\s*:\s*"([0-9a-f-]{36})"/i;
const TIME_HEADER = /^(?:(?:Created|Completed) At: [^\n]*\n)+/;
const STEP_META_HEADER = /^(?:(?:(?:Created|Completed) At|Duration): [^\n]*\n)+/;
/** A child with no new step for this long is no longer running, whatever its last step says. */
const STALE_MS = 12 * 60_000;
const MAX_DEPTH = 3;
const MAX_ENTRIES = 300;
const MAX_LOG_CACHE = 120;
const MAX_LIST_CACHE = 250;
const FILE_CACHE_BYTES = 512 * 1024;
const TOTAL_CACHE_BYTES = 2 * 1024 * 1024;
const pack = promisify(deflateRaw);
const unpack = promisify(inflateRaw);
const MAX_ARTIFACT_BYTES = 256 * 1024;
/** Step states agy may still rewrite in place. */
const UNFINISHED = new Set(["RUNNING", "PENDING", "GENERATING", "WAITING", "QUEUED"]);
/** How far back an unfinished step is looked for when resuming a read. */
const RESUME_WINDOW = 64;

interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

interface Row {
  step_index: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: ToolCall[];
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
}

interface Child {
  id: string;
  role: string | null;
  type: string | null;
  task: string;
  model?: string | null;
  /** Set when the parent stopped it with `manage_subagents` (`kill`/`kill_all`) or `swarm` (`kill`) or disk state. */
  killedAt: string | null;
  /** Swarm member state from `swarm/members.json` (e.g. "waiting", "working", "stopped", "killed"). */
  swarmState?: string | null;
  /** True when `agy`'s own `.system_generated/swarm/members.json` or `.system_generated/subagents/<id>.json` lists it. */
  verifiedByDisk?: boolean;
  /** File modification time of the on-disk descriptor so workers that never write a transcript still time out cleanly. */
  descriptorMtimeMs?: number;
}

export interface SwarmAddedWorker {
  id: string;
  name: string | null;
  model: string | null;
}

export interface SwarmMemberInfo {
  id: string;
  name: string;
  role: string | null;
  model: string | null;
  killed: boolean;
  state: string | null;
  mtimeMs?: number;
}

export interface DiskSubagentDescriptor {
  id: string;
  role: string | null;
  type: string | null;
  killed: boolean;
  mtimeMs?: number;
}

interface CachedLog {
  ino: number;
  dev: number;
  size: number;
  mtimeMs: number;
  rows: Row[];
  /** Byte offset where each row's line starts. */
  starts: number[];
}

type FileStamp = Pick<CachedLog, "ino" | "dev" | "size" | "mtimeMs">;
type PackedLog = FileStamp & { payload: Buffer; compressed: boolean; estimatedBytes: number };
type LightStep = Pick<Row, "step_index" | "type" | "status"> & {
  lineStart: number;
  // An appended revision can cross a future rewind point. Keep the earlier projection to restore its slot.
  previousVersion?: LightStep;
  // Preserve argument positions so each checklist pairs with its own tool result.
  updateStepsCalls?: (TaskSnapshot["steps"] | null | undefined)[];
};
type TaskCursor = { offset: number; anchorStart: number; anchorBytes: Buffer };
type TaskLog = TaskCursor & {
  file: string; ino: number; dev: number; mtimeMs: number;
  earliestMutableOffset: number | null;
  steps: Map<number, LightStep>;
  latest: TaskSnapshot | null; cleared: boolean;
  unavailable: boolean;
};

const ANCHOR_BYTES = 128;

async function matchesAnchor(handle: fs.FileHandle, cursor: TaskCursor) {
  if (!cursor.offset) return true;
  const bytes = Buffer.alloc(cursor.anchorBytes.length);
  const { bytesRead } = await handle.read(bytes, 0, bytes.length, cursor.anchorStart);
  return bytesRead === bytes.length && bytes.equals(cursor.anchorBytes);
}

function brainDir(conversationId: string): string {
  return path.join(REAL_CLI_DIR, "brain", conversationId);
}

function logPath(conversationId: string): string {
  return path.join(brainDir(conversationId), ".system_generated", "logs", "transcript.jsonl");
}

function inboxDir(conversationId: string): string {
  return path.join(brainDir(conversationId), ".system_generated", "messages");
}

function subagentsDir(conversationId: string): string {
  return path.join(brainDir(conversationId), ".system_generated", "subagents");
}

/** Extracts spawned worker IDs/names/models from a `swarm` (`action: "add"`) tool result. */
export function parseSwarmAddOutput(content: string): SwarmAddedWorker[] {
  const cleaned = stripTimes(content);
  const results: SwarmAddedWorker[] = [];
  const seen = new Set<string>();
  const addWorker = (rawId: unknown, rawName: unknown, rawModel: unknown) => {
    if (typeof rawId !== "string") return;
    const id = rawId.trim();
    if (!UUID.test(id)) return;
    const key = id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    results.push({
      id,
      name: typeof rawName === "string" && rawName.trim() ? rawName.trim() : null,
      model: typeof rawModel === "string" && rawModel.trim() ? rawModel.trim() : null,
    });
  };
  const visitRecord = (entry: unknown, fallbackName?: string) => {
    if (!entry || typeof entry !== "object") return;
    const rec = entry as Record<string, unknown>;
    const id = rec.conversation_id ?? rec.conversationId;
    if (typeof id === "string") {
      addWorker(id, rec.name ?? fallbackName, rec.model);
    }
  };
  const visitPayload = (parsed: unknown) => {
    if (!parsed || typeof parsed !== "object") return;
    if (Array.isArray(parsed)) {
      for (const item of parsed) visitRecord(item);
      return;
    }
    const obj = parsed as Record<string, unknown>;
    visitRecord(obj);
    for (const listKey of ["added", "workers", "members", "spawned"] as const) {
      const container = obj[listKey];
      if (Array.isArray(container)) {
        for (const item of container) visitRecord(item);
      } else if (container && typeof container === "object") {
        for (const [key, value] of Object.entries(container as Record<string, unknown>)) {
          visitRecord(value, key);
        }
      }
    }
  };

  const firstObj = cleaned.indexOf("{");
  const firstArr = cleaned.indexOf("[");
  const start = firstObj >= 0 && (firstArr < 0 || firstObj < firstArr) ? firstObj : firstArr;
  if (start >= 0) {
    const closeChar = cleaned[start] === "{" ? "}" : "]";
    const end = cleaned.lastIndexOf(closeChar);
    if (end > start) {
      try {
        visitPayload(JSON.parse(cleaned.slice(start, end + 1)));
      } catch {
        // Fall through to regex extraction for truncated outputs.
      }
    }
  }
  if (results.length === 0) {
    const re = /"conversation_?[iI]d"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(cleaned)) !== null) {
      addWorker(match[1], null, null);
    }
  }
  return results;
}

/** Parses `brain/<parentId>/.system_generated/swarm/members.json`. */
export function parseSwarmMembersJson(raw: string, selfId: string): Map<string, SwarmMemberInfo> {
  const result = new Map<string, SwarmMemberInfo>();
  const selfLower = selfId.toLowerCase();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object") return result;
  const members = (parsed as { members?: unknown }).members;
  const entries: Array<[string, unknown]> = Array.isArray(members)
    ? members.map((entry) => [
        entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string"
          ? ((entry as { name: string }).name)
          : "",
        entry,
      ])
    : members && typeof members === "object"
      ? Object.entries(members as Record<string, unknown>)
      : [];
  for (const [rosterKey, value] of entries) {
    if (!value || typeof value !== "object") continue;
    const rec = value as Record<string, unknown>;
    const rawId = rec.conversation_id ?? rec.conversationId;
    if (typeof rawId !== "string" || !UUID.test(rawId.trim())) continue;
    const id = rawId.trim();
    if (id.toLowerCase() === selfLower) continue;
    const name =
      (typeof rec.name === "string" && rec.name.trim()) ||
      (rosterKey.trim() || "");
    const rawRole = typeof rec.role === "string" && rec.role.trim() ? rec.role.trim() : null;
    const model = typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : null;
    const rawState = [rec.state, rec.phase, rec.desired_state]
      .find((item): item is string => typeof item === "string" && item.trim().length > 0)
      ?.trim()
      .toLowerCase() ?? null;
    const killed =
      rec.killed === true ||
      (typeof rec.killed === "string" && rec.killed.trim().length > 0 && rec.killed !== "false") ||
      rawState === "killed";
    result.set(id.toLowerCase(), {
      id,
      name: name || rawRole || id.slice(0, 8),
      role: name || rawRole,
      model,
      killed,
      state: rawState,
    });
  }
  return result;
}

/** Parses `brain/<parentId>/.system_generated/subagents/<childId>.json`. */
export function parseSubagentDescriptorJson(raw: string, selfId: string): DiskSubagentDescriptor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const rec = parsed as Record<string, unknown>;
  const rawId = rec.conversationId ?? rec.conversation_id;
  if (typeof rawId !== "string" || !UUID.test(rawId.trim())) return null;
  const id = rawId.trim();
  if (id.toLowerCase() === selfId.toLowerCase()) return null;
  const desc = rec.subagentDescriptor && typeof rec.subagentDescriptor === "object"
    ? (rec.subagentDescriptor as Record<string, unknown>)
    : null;
  const role = typeof desc?.role === "string" && desc.role.trim() ? desc.role.trim() : null;
  const type = typeof desc?.typeName === "string" && desc.typeName.trim() ? desc.typeName.trim() : null;
  const state = typeof rec.state === "string" ? rec.state : "";
  const killed = /KILLED|STOPPED|TERMINATED/i.test(state);
  return { id, role, type, killed };
}

async function readSwarmMembers(conversationId: string, budget?: ScanBudget): Promise<Map<string, SwarmMemberInfo>> {
  if (budget && !spend(budget, "lstatsLeft", 12)) return new Map();
  try {
    const raw = await readSafeRelativeFile(
      brainDir(conversationId),
      [".system_generated", "swarm", "members.json"],
      MAX_ARTIFACT_BYTES,
      { allowDotSegments: true, rejectIfTooLarge: true },
    );
    if (raw.tooLarge) return new Map();
    const parsed = parseSwarmMembersJson(raw.buffer.toString("utf8"), conversationId);
    if (raw.mtimeMs) {
      for (const entry of parsed.values()) entry.mtimeMs = raw.mtimeMs;
    }
    return parsed;
  } catch {
    return new Map();
  }
}

async function readSwarmPlanTasks(conversationId: string, budget?: ScanBudget): Promise<Map<string, string>> {
  const tasks = new Map<string, string>();
  if (budget && !spend(budget, "lstatsLeft", 12)) return tasks;
  try {
    const raw = await readSafeRelativeFile(
      brainDir(conversationId),
      [".system_generated", "swarm", "plan.json"],
      MAX_ARTIFACT_BYTES,
      { allowDotSegments: true, rejectIfTooLarge: true },
    );
    if (raw.tooLarge) return tasks;
    const parsed = JSON.parse(raw.buffer.toString("utf8")) as { tasks?: unknown };
    if (parsed?.tasks && typeof parsed.tasks === "object" && !Array.isArray(parsed.tasks)) {
      for (const [name, desc] of Object.entries(parsed.tasks as Record<string, unknown>)) {
        if (typeof desc === "string" && desc.trim()) tasks.set(name.trim(), desc.trim());
      }
    }
  } catch {
    // Plan file is optional.
  }
  return tasks;
}

async function readSubagentDescriptors(conversationId: string, budget?: ScanBudget): Promise<Map<string, DiskSubagentDescriptor>> {
  const result = new Map<string, DiskSubagentDescriptor>();
  if (budget && !spend(budget, "dirsLeft")) return result;
  const dir = subagentsDir(conversationId);
  const entries = await fs.opendir(dir).catch(() => null);
  if (!entries) return result;
  const candidates: Array<{ name: string; mtimeMs: number }> = [];
  for await (const { name } of entries) {
    if (budget && (!spend(budget, "entriesLeft") || budget.lstatsLeft < 80)) break;
    if (!name.endsWith(".json")) continue;
    const stem = name.slice(0, -5);
    if (!UUID.test(stem)) continue;
    const stat = await fs.lstat(path.join(dir, name)).catch(() => null);
    if (!stat?.isFile() || stat.isSymbolicLink()) continue;
    candidates.push({ name, mtimeMs: stat.mtimeMs });
    if (candidates.length >= 2000) break;
  }
  // Keep newest descriptors first when a long-lived session accumulates many subagents.
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { name } of candidates.slice(0, 64)) {
    if (budget && !spend(budget, "lstatsLeft", 12)) break;
    try {
      const raw = await readSafeRelativeFile(
        brainDir(conversationId),
        [".system_generated", "subagents", name],
        MAX_ARTIFACT_BYTES,
        { allowDotSegments: true, rejectIfTooLarge: true },
      );
      if (raw.tooLarge) continue;
      const descriptor = parseSubagentDescriptorJson(raw.buffer.toString("utf8"), conversationId);
      if (descriptor) {
        if (raw.mtimeMs) descriptor.mtimeMs = raw.mtimeMs;
        result.set(descriptor.id.toLowerCase(), descriptor);
      }
    } catch {
      // Skip unreadable descriptor.
    }
  }
  return result;
}

/** Fast targeted check confirming whether `parentId`'s `.system_generated/` runtime files list `childId`. */
async function hasDiskChildRecord(parentId: string, childId: string, budget?: ScanBudget): Promise<boolean> {
  if (!UUID.test(childId) || childId.toLowerCase() === parentId.toLowerCase()) return false;
  if (budget && !spend(budget, "lstatsLeft", 12)) return false;
  try {
    const raw = await readSafeRelativeFile(
      brainDir(parentId),
      [".system_generated", "subagents", `${childId}.json`],
      MAX_ARTIFACT_BYTES,
      { allowDotSegments: true, rejectIfTooLarge: true },
    );
    if (!raw.tooLarge) {
      const descriptor = parseSubagentDescriptorJson(raw.buffer.toString("utf8"), parentId);
      if (descriptor && descriptor.id.toLowerCase() === childId.toLowerCase()) return true;
    }
  } catch {
    // Try swarm/members.json next.
  }
  const members = await readSwarmMembers(parentId, budget);
  return members.has(childId.toLowerCase());
}

/**
 * Tool arguments are JSON-encoded strings in the log (`"Role": "\"Auditor\""`). Long values are
 * cut short by agy, which leaves an unterminated JSON string; those are decoded leniently.
 */
function argValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!text || !/^["[{]|^(true|false|null|-?\d)/.test(text)) return value;
  try {
    return JSON.parse(text);
  } catch {
    if (!text.startsWith('"')) return value;
    const body = text.slice(1).replace(/\\$/, "");
    try {
      return JSON.parse(`"${body}"`);
    } catch {
      return body.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
}

function argText(call: ToolCall, key: string): string | null {
  const value = argValue(call.args?.[key]);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function stripStepHeaders(text: string): string {
  return text.replace(STEP_META_HEADER, "").trim();
}

function extractAnswerBlock(content: string | undefined): string | null {
  if (!content) return null;
  const start = content.search(/^A\d+:/m);
  if (start >= 0) return content.slice(start).trim() || null;
  const body = stripStepHeaders(content);
  if (body.toLowerCase() === "user skipped") return body;
  return null;
}

function isTerminalGenericRow(row: Pick<Row, "status" | "content">): boolean {
  const status = row.status ?? "";
  if (!status || UNFINISHED.has(status)) return false;
  if (status === "DONE") return stripStepHeaders(row.content ?? "").length > 0;
  return true;
}

function resolveAskQuestionInStep(
  calls: readonly ToolCall[],
  slot: number,
  genericRows: readonly Pick<Row, "status" | "content">[],
  crossedNextStep: boolean,
): { output: string | null; settled: boolean } {
  let output: string | null = null;
  const totalAskCalls = calls.filter((entry) => entry.name === "ask_question").length;
  const paired = genericRows[slot];
  if (paired?.status === "DONE") {
    output = extractAnswerBlock(paired.content);
  }
  if (!output && totalAskCalls === 1) {
    for (const candidate of genericRows) {
      if (candidate.status !== "DONE") continue;
      const fallbackOutput = extractAnswerBlock(candidate.content);
      if (fallbackOutput) {
        output = fallbackOutput;
        break;
      }
    }
  }
  // A faster sibling tool (e.g. `update_steps` -> "OK" in `[ask_question, update_steps]`) can
  // append its GENERIC row at index 0 before `ask_question` finishes. Never treat a non-answer
  // GENERIC row as settling `ask_question` until every tool slot in the step is terminal, the
  // sole tool call itself terminated, or a later planner/user step followed.
  const allSlotsTerminal =
    calls.length > 0 &&
    genericRows.length >= calls.length &&
    genericRows.slice(0, calls.length).every(isTerminalGenericRow);
  const soleSlotTerminated = calls.length === 1 && paired !== undefined && isTerminalGenericRow(paired);
  const settled = output !== null || crossedNextStep || allSlotsTerminal || soleSlotTerminated;
  return { output, settled };
}

/**
 * Resolves agy's logged outcome for an `ask_question` call: matches the planner step asking
 * `questions`, pairs it with its `tool_calls` slot among the step's `GENERIC` tool-result rows
 * (so sibling calls like `update_steps` in the same step never mask `ask_question`'s result),
 * and reports both any `A<n>:` answer text and whether the call is already settled in the log.
 */
export function askQuestionResolutionFromRows(
  rows: readonly Pick<Row, "type" | "status" | "created_at" | "content" | "tool_calls">[],
  questions: readonly string[],
  at: string,
): { output: string | null; settled: boolean } {
  const wanted = questions.map((question) => question.trim());
  const target = Date.parse(at);
  let best: { output: string | null; settled: boolean; distance: number } | null = null;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.type !== "PLANNER_RESPONSE") continue;
    const calls = row.tool_calls ?? [];
    const matchingSlots: number[] = [];
    for (let slot = 0; slot < calls.length; slot += 1) {
      const call = calls[slot]!;
      if (call.name !== "ask_question") continue;
      const raw = argValue(call.args?.questions);
      const asked = Array.isArray(raw)
        ? raw.map((entry) =>
            entry && typeof entry === "object" && typeof (entry as { question?: unknown }).question === "string"
              ? (entry as { question: string }).question.trim()
              : null,
          )
        : [];
      if (asked.length === wanted.length && asked.every((question, i) => question === wanted[i])) {
        matchingSlots.push(slot);
      }
    }
    if (matchingSlots.length === 0) continue;

    const genericRows: Array<Pick<Row, "status" | "content">> = [];
    let crossedNextStep = false;
    for (let next = index + 1; next < rows.length; next += 1) {
      const after = rows[next]!;
      if (after.type === "PLANNER_RESPONSE" || after.type === "USER_INPUT") {
        crossedNextStep = true;
        break;
      }
      if (after.type === "GENERIC") genericRows.push(after);
    }

    const time = Date.parse(row.created_at ?? "");
    const distance =
      Number.isFinite(target) && Number.isFinite(time) ? Math.abs(time - target) : Number.MAX_SAFE_INTEGER;

    for (const slot of matchingSlots) {
      const { output, settled } = resolveAskQuestionInStep(calls, slot, genericRows, crossedNextStep);
      if (!best || distance < best.distance || (distance === best.distance && (output !== null || !best.output))) {
        best = { output, settled, distance };
      }
    }
  }
  return best ? { output: best.output, settled: best.settled } : { output: null, settled: false };
}

/**
 * Finds agy's logged answer to an `ask_question` call: the planner step that asked exactly these
 * questions, then its corresponding tool result, from its first `A<n>:` line on. When the same
 * questions were asked more than once, the call logged closest to `at` wins.
 */
export function askQuestionAnswerFromRows(
  rows: readonly Pick<Row, "type" | "status" | "created_at" | "content" | "tool_calls">[],
  questions: readonly string[],
  at: string,
): string | null {
  return askQuestionResolutionFromRows(rows, questions, at).output;
}

/** Detects an unanswered `ask_question` sitting at the tail of a transcript, pairing parallel tool slots. */
export function tailPendingQuestionFromRows(
  rows: readonly Pick<Row, "step_index" | "type" | "status" | "content" | "tool_calls">[],
): PendingQuestionInfo | null {
  const genericAfterPlanner: Array<Pick<Row, "status" | "content">> = [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.type === "USER_INPUT") return null;
    if (row.type === "GENERIC") {
      genericAfterPlanner.push(row);
      continue;
    }
    if (row.type === "PLANNER_RESPONSE") {
      const calls = row.tool_calls ?? [];
      const askSlot = calls.findIndex((entry) => entry.name === "ask_question");
      if (askSlot < 0) return null;
      genericAfterPlanner.reverse();
      if (resolveAskQuestionInStep(calls, askSlot, genericAfterPlanner, false).settled) {
        return null;
      }
      const call = calls[askSlot]!;
      const rawQuestions = argValue(call.args?.questions);
      const questions = Array.isArray(rawQuestions) ? rawQuestions : [];
      const first =
        questions[0] && typeof questions[0] === "object"
          ? (questions[0] as { question?: unknown }).question
          : null;
      const questionText =
        typeof first === "string" && first.trim() ? oneLine(first.trim(), 120) : "Waiting for answer";
      return {
        callId: `step-${row.step_index}`,
        question: questionText,
        count: Math.max(1, questions.length),
      };
    }
  }
  return null;
}

function oneLine(text: string, max = 140): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const SUMMARY_KEYS = [
  "toolSummary",
  "CommandLine",
  "Path",
  "AbsolutePath",
  "TargetFile",
  "File",
  "DirectoryPath",
  "SearchPath",
  "Query",
  "Pattern",
  "Url",
  "Role",
  "Action",
];

const PATH_LIKE = new Set(["Path", "AbsolutePath", "TargetFile", "File", "DirectoryPath", "SearchPath"]);

export function describeCall(call: ToolCall): string {
  for (const key of SUMMARY_KEYS) {
    const value = argText(call, key);
    if (!value) continue;
    if (PATH_LIKE.has(key)) {
      const start = argText(call, "StartLine");
      const end = argText(call, "EndLine");
      const range = start && end ? ` ${start}–${end}` : "";
      return oneLine(`${path.basename(value)}${range}`);
    }
    return oneLine(value);
  }
  for (const value of Object.values(call.args ?? {})) {
    const parsed = argValue(value);
    if (typeof parsed === "string" && parsed.trim()) return oneLine(parsed);
  }
  return "";
}

function stripTimes(text: string): string {
  return text.replace(TIME_HEADER, "").trim();
}

function clip(text: string | null | undefined, max: number): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** The text of a message, without agy's `<SYSTEM_MESSAGE>` or `<USER_REQUEST>` wrapper. */
function messageBody(content: string): string {
  if (content.includes("<SYSTEM_MESSAGE>")) {
    const inner = /content=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/.exec(content)?.[1];
    if (inner !== undefined) return inner.trim();
  }
  const request = /<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|$)/.exec(content)?.[1];
  return (request ?? content).trim();
}

/** Roles and types `manage_subagents` listed, by conversation id. */
function listedRoles(content: string): Map<string, { role: string | null; type: string | null }> {
  const result = new Map<string, { role: string | null; type: string | null }>();
  const start = content.indexOf("[");
  const end = content.lastIndexOf("]");
  if (start < 0 || end <= start) return result;
  try {
    const entries: unknown = JSON.parse(content.slice(start, end + 1));
    for (const entry of Array.isArray(entries) ? entries : []) {
      const record = entry as { conversationId?: unknown; role?: unknown; type?: unknown };
      if (typeof record.conversationId !== "string") continue;
      result.set(record.conversationId, {
        role: typeof record.role === "string" ? record.role : null,
        type: typeof record.type === "string" ? record.type : null,
      });
    }
  } catch {
    // Not a list.
  }
  return result;
}

function parseTime(iso: string | null | undefined): number {
  if (!iso) return NaN;
  return Date.parse(iso);
}

/** Lists user-facing artifact files saved directly under a subagent's brain directory. */
async function listArtifacts(conversationId: string): Promise<SubagentArtifactInfo[]> {
  const { files } = await scanBrainFiles(conversationId, "subagent", null, 40);
  return files.map(({ path, name, size, updatedAt, kind }) => ({
    path, name, size, updatedAt, isMarkdown: kind === "markdown",
  }));
}

export type ConversationCostLookup = (
  conversationId: string,
) => Promise<{ cost: number | null; pricedRequests: number; unpricedRequests: number } | null>;

interface CachedInboxFile {
  mtimeMs: number;
  size: number;
  sender: string | null;
  at: string | null;
  content: string;
}

export class SubagentReader {
  private readonly logs = new Map<string, PackedLog>();
  private readonly listCache = new Map<string, { at: number; hasCost: boolean; value: SubagentList }>();
  private readonly inboxCache = new Map<string, { dirMtimeMs: number; files: Map<string, CachedInboxFile> }>();
  private readonly verifiedChildCache = new Map<string, { at: number; dev: number; ino: number; verified: boolean }>();
  private readonly pendingQuestionCache = new Map<
    string,
    { file: string; dev: number; ino: number; mtimeMs: number; size: number; value: PendingQuestionInfo | null }
  >();
  private readonly firstSeenDescriptor = new Map<string, number>();
  private disposed = false;
  private readonly agentGen = new Map<string, number>();
  private readonly inFlightCount = new Map<string, number>();
  private readonly taskLogs = new Map<string, TaskLog>();
  private readonly taskSeq = new Map<string, number>();
  private readonly appliedTaskSeq = new Map<string, number>();
  private readonly latestRoot = new Map<string, { seq: number; file: string }>();

  constructor(
    private readonly agents: ContextReader,
    private readonly costLookup?: ConversationCostLookup,
  ) {}

  private rememberList(agentId: string, entry: { at: number; hasCost: boolean; value: SubagentList }): void {
    this.listCache.delete(agentId);
    this.listCache.set(agentId, entry);
    if (this.listCache.size > MAX_LIST_CACHE) {
      const oldest = this.listCache.keys().next().value;
      if (oldest) this.listCache.delete(oldest);
    }
  }

  private async rememberLog(file: string, log: CachedLog, isCurrent?: () => boolean): Promise<void> {
    const { rows, starts, ...stamp } = log;
    let payload = serialize({ rows, starts });
    const overhead = 256 + 2 * file.length;
    const compressed = payload.length + overhead > FILE_CACHE_BYTES;
    if (compressed) payload = await pack(payload);
    if (this.disposed || isCurrent?.() === false) return;
    const estimatedBytes = overhead + payload.length;
    this.logs.delete(file);
    if (estimatedBytes > FILE_CACHE_BYTES) return;
    // Copy out of any pooled slab or partially used compression output chunk.
    const owned = Buffer.allocUnsafeSlow(payload.length);
    payload.copy(owned);
    this.logs.set(file, { ...stamp, compressed, estimatedBytes, payload: owned });
    let bytes = 0;
    for (const entry of this.logs.values()) bytes += entry.estimatedBytes;
    for (const [key, entry] of this.logs) {
      if (this.logs.size <= MAX_LOG_CACHE && bytes <= TOTAL_CACHE_BYTES) break;
      this.logs.delete(key);
      bytes -= entry.estimatedBytes;
    }
  }

  /**
   * Reads a conversation log incrementally. agy appends a line per step and rewrites a step's line
   * while it runs, so reading resumes at the earliest step that may still change.
   */
  private async rows(
    conversationId: string,
    parentId?: string,
    isCurrent?: () => boolean,
    diskVerified = false,
  ): Promise<{ rows: Row[]; mtimeMs: number } | null> {
    return withSafeRelativeFile(brainDir(conversationId), [".system_generated", "logs", "transcript.jsonl"], true,
      (handle) => this.readLog(handle, conversationId, parentId, isCurrent, diskVerified)).catch(() => null);
  }

  private async readLog(
    handle: fs.FileHandle,
    conversationId: string,
    parentId?: string,
    isCurrent?: () => boolean,
    diskVerified = false,
  ) {
    const file = logPath(conversationId);
    const stat = await handle.stat();
    if (this.disposed || isCurrent?.() === false) return null;
    if (parentId && !await verifyChildHandle(handle, parentId, diskVerified)) return null;
    const previous = this.logs.get(file);
    let cached: CachedLog | undefined;
    if (previous?.dev === stat.dev && previous.ino === stat.ino) {
      const data = deserialize(previous.compressed ? await unpack(previous.payload) : previous.payload) as Pick<CachedLog, "rows" | "starts">;
      cached = { dev: stat.dev, ino: stat.ino, size: previous.size, mtimeMs: previous.mtimeMs, ...data };
    }
    if (cached && previous && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      if (this.logs.get(file) === previous) {
        this.logs.delete(file);
        this.logs.set(file, previous);
      }
      return { rows: cached.rows, mtimeMs: stat.mtimeMs };
    }
    let keep = 0;
    if (cached?.rows.length) {
      keep = cached.rows.length - 1;
      for (let index = Math.max(0, cached.rows.length - RESUME_WINDOW); index < cached.rows.length; index += 1) {
        if (UNFINISHED.has(cached.rows[index]!.status ?? "")) {
          keep = index;
          break;
        }
      }
    }
    const offset = cached?.rows.length ? cached.starts[keep]! : 0;
    const parsed = await readRows(handle, offset, stat.size);
    // The first line read must be the step it resumes at; anything else means the file was rewritten.
    const aligned = !cached?.rows.length || parsed.rows[0]?.step_index === cached.rows[keep]!.step_index;
    const next: CachedLog = {
      dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs,
      ...(aligned ? {
        rows: [...(cached?.rows.slice(0, keep) ?? []), ...parsed.rows],
        starts: [...(cached?.starts.slice(0, keep) ?? []), ...parsed.starts],
      } : await readRows(handle, 0, stat.size)),
    };
    dedupe(next);
    if (this.disposed || isCurrent?.() === false) return null;
    await this.rememberLog(file, next, isCurrent);
    return { rows: next.rows, mtimeMs: stat.mtimeMs };
  }

  /**
   * The children a conversation created (classic `invoke_subagent` subagents and native `/swarm`
   * workers), merged from the parent's transcript and `agy`'s on-disk `.system_generated/` records.
   */
  private async children(
    conversationId: string,
    parentId?: string,
    isCurrent?: () => boolean,
    knownLog?: { rows: Row[] },
    budget?: ScanBudget,
    diskVerifiedParent = false,
  ): Promise<Child[]> {
    const log = knownLog ?? await this.rows(conversationId, parentId, isCurrent, diskVerifiedParent);
    const found: Child[] = [];
    const byId = new Map<string, Child>();
    const idByRosterName = new Map<string, string>();
    const killed = new Map<string, string>();
    const killedNames = new Map<string, string>();
    const listed = new Map<string, { role: string | null; type: string | null }>();
    const selfLower = conversationId.toLowerCase();

    if (log) {
      let queue: ToolCall[] = [];
      for (const row of log.rows) {
        if (row.type === "PLANNER_RESPONSE") {
          // A result that never arrived must not shift the next response's pairing.
          queue = [...(row.tool_calls ?? [])];
          for (const call of queue) {
            const at = row.created_at ?? "";
            if (call.name === "manage_subagents") {
              const action = argText(call, "Action");
              if (action === "kill") {
                const ids = argValue(call.args?.ConversationIds);
                for (const id of Array.isArray(ids) ? ids : []) {
                  if (typeof id === "string") killed.set(id.toLowerCase(), at);
                }
              } else if (action === "kill_all") {
                // Every subagent spawned before this `kill_all` call was terminated.
                for (const child of found) {
                  if (!killed.has(child.id.toLowerCase())) killed.set(child.id.toLowerCase(), at);
                }
              }
            } else if (call.name === "swarm") {
              const action = argText(call, "action");
              if (action === "kill") {
                const name = argText(call, "name");
                if (name) {
                  const keyName = name.toLowerCase();
                  // Bind kill to the currently active worker ID for this roster name so a later re-spawned
                  // worker sharing the same name is never falsely marked killed.
                  const existingId = idByRosterName.get(keyName);
                  if (existingId) killed.set(existingId, at);
                  else killedNames.set(keyName, at);
                }
              }
            }
          }
          continue;
        }
        if (row.type !== "GENERIC") continue;
        const call = queue.shift();
        if (!call || !row.content) continue;
        if (call.name === "manage_subagents") {
          for (const [id, entry] of listedRoles(row.content)) listed.set(id.toLowerCase(), entry);
          continue;
        }
        if (call.name === "invoke_subagent") {
          const id = CREATED_ID.exec(row.content)?.[1];
          if (!id || !UUID.test(id)) continue;
          const key = id.toLowerCase();
          if (key === selfLower || byId.has(key)) continue;
          const child: Child = {
            id,
            role: argText(call, "Role"),
            type: argText(call, "TypeName"),
            task: argText(call, "Prompt") ?? "",
            killedAt: null,
          };
          byId.set(key, child);
          found.push(child);
          continue;
        }
        if (call.name === "swarm" && argText(call, "action") === "add") {
          const added = parseSwarmAddOutput(row.content);
          const baseName = argText(call, "name");
          const brief = argText(call, "brief") ?? "";
          const reqModel = argText(call, "model");
          const rawTasks = argValue(call.args?.tasks);
          const taskList = Array.isArray(rawTasks)
            ? rawTasks.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
            : [];
          added.forEach((worker, index) => {
            const key = worker.id.toLowerCase();
            if (key === selfLower) return;
            const resolvedName = worker.name ?? (added.length > 1 && baseName ? `${baseName}-${index + 1}` : baseName);
            const slice = taskList[index]?.trim();
            const task = slice ? (brief ? `${slice} — ${brief}` : slice) : brief;
            if (resolvedName) idByRosterName.set(resolvedName.toLowerCase(), key);
            const existing = byId.get(key);
            if (existing) {
              existing.role ??= resolvedName;
              existing.type ??= "swarm";
              existing.model ??= worker.model ?? reqModel;
              if (!existing.task && task) existing.task = task;
              return;
            }
            const child: Child = {
              id: worker.id,
              role: resolvedName,
              type: "swarm",
              task,
              model: worker.model ?? reqModel,
              killedAt: null,
            };
            byId.set(key, child);
            found.push(child);
          });
        }
      }
    }

    // Merge authoritative on-disk runtime descriptors (`swarm/members.json` and `.system_generated/subagents/*.json`).
    const [swarmMembers, descriptors] = await Promise.all([
      readSwarmMembers(conversationId, budget),
      readSubagentDescriptors(conversationId, budget),
    ]);
    const planTasks = swarmMembers.size > 0 ? await readSwarmPlanTasks(conversationId, budget) : new Map<string, string>();

    for (const [key, member] of swarmMembers) {
      if (key === selfLower) continue;
      idByRosterName.set(member.name.toLowerCase(), key);
      const planTask = planTasks.get(member.name) ?? "";
      const existing = byId.get(key);
      if (existing) {
        existing.verifiedByDisk = true;
        if (member.mtimeMs) existing.descriptorMtimeMs = member.mtimeMs;
        existing.role ??= member.role;
        existing.type ??= "swarm";
        existing.model ??= member.model;
        existing.swarmState = member.state;
        if (!existing.task && planTask) existing.task = planTask;
        if (member.killed && existing.killedAt === null) existing.killedAt = "";
      } else {
        const child: Child = {
          id: member.id,
          role: member.role,
          type: "swarm",
          task: planTask,
          model: member.model,
          killedAt: member.killed ? "" : null,
          swarmState: member.state,
          verifiedByDisk: true,
          descriptorMtimeMs: member.mtimeMs,
        };
        byId.set(key, child);
        found.push(child);
      }
    }

    for (const [key, desc] of descriptors) {
      if (key === selfLower) continue;
      const existing = byId.get(key);
      if (existing) {
        existing.verifiedByDisk = true;
        if (desc.mtimeMs) existing.descriptorMtimeMs = desc.mtimeMs;
        existing.role ??= desc.role;
        existing.type ??= desc.type;
        if (desc.killed && existing.killedAt === null) existing.killedAt = "";
      } else {
        const child: Child = {
          id: desc.id,
          role: desc.role,
          type: desc.type,
          task: "",
          killedAt: desc.killed ? "" : null,
          verifiedByDisk: true,
          descriptorMtimeMs: desc.mtimeMs,
        };
        byId.set(key, child);
        found.push(child);
      }
    }

    for (const [rosterName, at] of killedNames) {
      const targetKey = idByRosterName.get(rosterName);
      if (targetKey && !killed.has(targetKey)) killed.set(targetKey, at);
    }

    for (const child of found) {
      const key = child.id.toLowerCase();
      if (killed.has(key)) child.killedAt = killed.get(key) ?? "";
      const entry = listed.get(key);
      child.role ??= entry?.role ?? null;
      child.type ??= entry?.type ?? null;
    }
    return found;
  }

  /** Messages a conversation received, by sender (incrementally cached by file mtime & size). */
  private async reports(conversationId: string, budget?: ScanBudget): Promise<Map<string, { at: string | null; content: string }>> {
    const result = new Map<string, { at: string | null; content: string }>();
    const dir = inboxDir(conversationId);
    const dirStat = await fs.stat(dir).catch(() => null);
    if (!dirStat?.isDirectory()) {
      this.inboxCache.delete(conversationId);
      return result;
    }
    const cachedInbox = this.inboxCache.get(conversationId);
    if (cachedInbox && cachedInbox.dirMtimeMs === dirStat.mtimeMs) {
      for (const file of cachedInbox.files.values()) {
        if (!file.sender) continue;
        const prev = result.get(file.sender);
        if (!prev || (file.at && (!prev.at || file.at > prev.at))) {
          result.set(file.sender, { at: file.at, content: file.content });
        }
      }
      return result;
    }
    if (budget && !spend(budget, "dirsLeft")) return result;
    const entries = await fs.opendir(dir).catch(() => null);
    if (!entries) return result;
    const nextFiles = new Map<string, CachedInboxFile>();
    let reads = 0;
    for await (const { name } of entries) {
      if (budget && (!spend(budget, "entriesLeft") || reads >= 8 || budget.lstatsLeft < 80)) break;
      if (!name.endsWith(".json") || name === "read.json") continue;
      const stat = await fs.lstat(path.join(dir, name)).catch(() => null);
      if (!stat?.isFile() || stat.isSymbolicLink()) continue;
      const prevCached = cachedInbox?.files.get(name);
      if (prevCached && prevCached.mtimeMs === stat.mtimeMs && prevCached.size === stat.size) {
        nextFiles.set(name, prevCached);
        if (prevCached.sender) {
          const prev = result.get(prevCached.sender);
          if (!prev || (prevCached.at && (!prev.at || prevCached.at > prev.at))) {
            result.set(prevCached.sender, { at: prevCached.at, content: prevCached.content });
          }
        }
        continue;
      }
      if (budget && !spend(budget, "lstatsLeft", 12)) break;
      reads++;
      try {
        const raw = await readSafeRelativeFile(brainDir(conversationId), [".system_generated", "messages", name],
          MAX_ARTIFACT_BYTES, { allowDotSegments: true, rejectIfTooLarge: true });
        if (raw.tooLarge) continue;
        const message = JSON.parse(raw.buffer.toString("utf8")) as {
          sender?: unknown;
          timestamp?: unknown;
          content?: unknown;
        };
        const sender = typeof message.sender === "string" && typeof message.content === "string" ? message.sender : null;
        const at = typeof message.timestamp === "string" ? message.timestamp : null;
        const content = typeof message.content === "string" ? message.content : "";
        nextFiles.set(name, { mtimeMs: stat.mtimeMs, size: stat.size, sender, at, content });
        if (sender) {
          const previous = result.get(sender);
          if (!previous || (at && (!previous.at || at > previous.at))) {
            result.set(sender, { at, content });
          }
        }
      } catch {
        // Not a message file.
      }
    }
    if (!budget) {
      this.inboxCache.delete(conversationId);
      this.inboxCache.set(conversationId, { dirMtimeMs: dirStat.mtimeMs, files: nextFiles });
      while (this.inboxCache.size > 100) {
        const oldest = this.inboxCache.keys().next().value;
        if (oldest) this.inboxCache.delete(oldest);
        else break;
      }
    }
    return result;
  }

  private async summarize(
    child: Child,
    parentId: string,
    depth: number,
    reported: { at: string | null; content: string } | undefined,
    parentClosed: boolean,
    log: { rows: Row[]; mtimeMs: number },
    skipCost = false,
  ): Promise<SubagentSummary> {
    const rows = log?.rows ?? [];
    let tools = 0;
    let input = 0;
    let output = 0;
    let cached = 0;
    let model: string | null = null;
    let lastCall: ToolCall | null = null;
    let lastInputTime = NaN;
    for (const row of rows) {
      tools += row.tool_calls?.length ?? 0;
      input += row.input_tokens ?? 0;
      output += row.output_tokens ?? 0;
      cached += row.cache_read_tokens ?? 0;
      if (row.model) model = row.model;
      if (row.type === "SYSTEM_MESSAGE" || row.type === "USER_INPUT") {
        const at = parseTime(row.created_at);
        if (Number.isFinite(at)) lastInputTime = at;
      }
      const calls = row.tool_calls ?? [];
      if (calls.length) lastCall = calls[calls.length - 1]!;
    }
    const last = rows[rows.length - 1];
    const dbStat = await fs
      .stat(path.join(REAL_CLI_DIR, "conversations", `${child.id}.db-wal`))
      .catch(() => fs.stat(path.join(REAL_CLI_DIR, "conversations", `${child.id}.db`)).catch(() => null));
    const touched = Math.max(log?.mtimeMs ?? 0, dbStat?.mtimeMs ?? 0);
    const finalAnswer = last?.type === "PLANNER_RESPONSE" && last.status === "DONE" && !(last.tool_calls?.length);
    // A report only covers the latest turn if it was sent after (or alongside) the latest input to the subagent.
    const reportedMs = parseTime(reported?.at);
    const reportedCurrentTurn = Boolean(
      reported && (!Number.isFinite(lastInputTime) || !Number.isFinite(reportedMs) || reportedMs >= lastInputTime - 2000),
    );
    // A tool error is routine; an error in the model's own step ends the run.
    const failed = Boolean(last && (last.type?.includes("ERROR") || (last.status === "ERROR" && last.type !== "GENERIC")));
    const waitingOnBoard =
      lastCall?.name === "swarm_wait" &&
      ((last?.type === "GENERIC" && last.status === "RUNNING") ||
        (last?.type === "PLANNER_RESPONSE" && last.status === "DONE"));
    let state: SubagentState;
    let phase: "thinking" | "tool" | null = null;
    if (child.killedAt !== null && !(finalAnswer && reportedCurrentTurn)) state = "stopped";
    else if (!last) {
      if (child.swarmState === "stopped" || child.swarmState === "killed" || parentClosed) state = "stopped";
      else if (child.swarmState === "waiting") state = "idle";
      else state = "running";
    } else if (last.status === "CANCELED" || last.status === "INTERRUPTED") state = "stopped";
    else if (failed) state = "failed";
    else if (waitingOnBoard) state = parentClosed ? "stopped" : "idle";
    else if (finalAnswer) state = reportedCurrentTurn ? "done" : parentClosed ? "stopped" : "idle";
    else {
      state = "running";
      phase = last.type === "PLANNER_RESPONSE" && last.tool_calls?.length && last.status === "DONE" ? "tool" : "thinking";
      if (last.type === "GENERIC" && last.status === "RUNNING") phase = "tool";
    }
    if (state === "running" && (parentClosed || Date.now() - touched > STALE_MS)) {
      state = "stopped";
      phase = null;
    }
    let activity: string | null = null;
    if (!(state === "running" && phase === "thinking") && lastCall) {
      const desc = describeCall(lastCall);
      activity = desc ? `${lastCall.name} · ${desc}` : lastCall.name;
    }
    const updatedAt = last?.created_at ?? (touched ? new Date(touched).toISOString() : null);
    const firstSysMsg = messageBody(rows.find((row) => row.type === "SYSTEM_MESSAGE")?.content ?? "");
    const isSwarmNudge = /^\[swarm\]\s+new board message/i.test(firstSysMsg);
    const task = oneLine(isSwarmNudge ? child.task || firstSysMsg : firstSysMsg || child.task, 600);
    // Compute authoritative per-request API cost when requested (skipped on lightweight count/artifact scans).
    const costInfo = !skipCost && this.costLookup ? await this.costLookup(child.id).catch(() => null) : null;
    return {
      id: child.id,
      parentId,
      depth,
      role: child.role,
      type: child.type,
      // Prefer the worker brief over a generic `[swarm] new board message` wake nudge.
      task,
      state,
      phase,
      activity,
      steps: rows.length,
      tools,
      model: model ?? child.model ?? null,
      inputTokens: input,
      outputTokens: output,
      cachedTokens: cached,
      startedAt: rows[0]?.created_at ?? null,
      updatedAt,
      reportedAt: reportedCurrentTurn ? (reported?.at ?? null) : null,
      ...(costInfo
        ? {
            estimatedCostUsd: costInfo.cost,
            pricedRequests: costInfo.pricedRequests,
            unpricedRequests: costInfo.unpricedRequests,
          }
        : {}),
    };
  }

  private async collect(
    conversationId: string,
    depth: number,
    parentClosed: boolean,
    out: SubagentSummary[],
    parentId: string | undefined,
    isCurrent: () => boolean,
    budget?: ScanBudget,
    knownLog?: { rows: Row[]; mtimeMs: number },
    visited: Set<string> = new Set([conversationId.toLowerCase()]),
    diskVerifiedParent = false,
    skipCost = false,
  ): Promise<void> {
    if (depth > MAX_DEPTH || !isCurrent()) return;
    if (!knownLog && budget && !spend(budget, "lstatsLeft", 12)) return;
    const children = await this.children(conversationId, parentId, isCurrent, knownLog, budget, diskVerifiedParent);
    if (!children.length) return;
    const inbox = await this.reports(conversationId, budget);
    for (const child of children) {
      if (!isCurrent()) return;
      const key = child.id.toLowerCase();
      if (visited.has(key)) continue;
      visited.add(key);
      // Keep enough budget for verifying ownership and walking the actual artifacts.
      if (budget && (budget.lstatsLeft < 80 || !spend(budget, "lstatsLeft", 14))) break;
      let own = await this.rows(child.id, conversationId, isCurrent, Boolean(child.verifiedByDisk));
      if (!own) {
        if (!child.verifiedByDisk) continue;
        // Allow freshly spawned disk-verified swarm/subagent workers whose transcript file does not exist yet,
        // while still rejecting any existing transcript that failed ownership verification.
        const exists = await fs.lstat(logPath(child.id)).then(() => true, () => false);
        if (exists) continue;
        // Use the descriptor mtime (or first-observed timestamp) instead of Date.now() so failed workers expire after STALE_MS.
        let mtimeMs = child.descriptorMtimeMs;
        if (!mtimeMs) {
          mtimeMs = this.firstSeenDescriptor.get(key);
          if (!mtimeMs) {
            mtimeMs = Date.now();
            this.firstSeenDescriptor.set(key, mtimeMs);
            if (this.firstSeenDescriptor.size > 500) {
              const oldest = this.firstSeenDescriptor.keys().next().value;
              if (oldest) this.firstSeenDescriptor.delete(oldest);
            }
          }
        }
        own = { rows: [], mtimeMs };
      }
      const summary = await this.summarize(child, conversationId, depth, inbox.get(child.id), parentClosed, own, skipCost);
      out.push(summary);
      await this.collect(
        child.id,
        depth + 1,
        parentClosed || summary.state === "stopped",
        out,
        conversationId,
        isCurrent,
        budget,
        own,
        visited,
        Boolean(child.verifiedByDisk),
        skipCost,
      );
    }
  }

  async list(paseo: PaseoApi, agentId: string,
    options?: ScanBudget | { budget?: ScanBudget; expectedConversationId?: string; skipCost?: boolean }): Promise<SubagentList> {
    if (this.disposed) return { conversationId: null, subagents: [] };
    const { budget, expectedConversationId, skipCost = false } =
      options && "dirsLeft" in options ? { budget: options } : options ?? {};
    const gen = this.begin(agentId);
    try {
      const info = await this.agents.conversationOf(paseo, agentId);
      const conversationId = info?.conversationId ?? null;
      if (this.disposed || this.agentGen.get(agentId) !== gen ||
          (expectedConversationId && expectedConversationId !== conversationId)) {
        return { conversationId, subagents: [] };
      }
      const cached = this.listCache.get(agentId);
      if (cached && cached.value.conversationId === conversationId && Date.now() - cached.at < 2500 && (skipCost || cached.hasCost)) {
        this.rememberList(agentId, cached);
        return cached.value;
      }
      if (cached && (!skipCost || Date.now() - cached.at >= 2500)) this.listCache.delete(agentId);
      const value: SubagentList = { conversationId, subagents: [] };
      if (conversationId && info) {
        await this.collect(conversationId, 1, info.closed, value.subagents, undefined,
          () => !this.disposed && this.agentGen.get(agentId) === gen, budget, undefined, new Set([conversationId.toLowerCase()]), false, skipCost);
        const latest = await this.agents.conversationOf(paseo, agentId);
        if (latest?.conversationId !== conversationId) return { conversationId: latest?.conversationId ?? null, subagents: [] };
      }
      if (this.disposed || this.agentGen.get(agentId) !== gen) return { conversationId: null, subagents: [] };
      if (!budget) {
        const currentCached = this.listCache.get(agentId);
        if (!skipCost || !currentCached?.hasCost || Date.now() - currentCached.at >= 2500) {
          this.rememberList(agentId, { at: Date.now(), hasCost: !skipCost, value });
        }
      }
      return value;
    } finally {
      this.end(agentId);
    }
  }

  private begin(agentId: string): number {
    const gen = this.agentGen.get(agentId) ?? 0;
    this.agentGen.set(agentId, gen);
    this.inFlightCount.set(agentId, (this.inFlightCount.get(agentId) ?? 0) + 1);
    return gen;
  }

  private end(agentId: string): void {
    const count = this.inFlightCount.get(agentId) ?? 0;
    if (count > 1) this.inFlightCount.set(agentId, count - 1);
    else {
      this.inFlightCount.delete(agentId);
      this.agentGen.delete(agentId);
    }
  }

  async counts(paseo: PaseoApi, agentIds: readonly string[]): Promise<Record<string, { total: number; running: number }>> {
    const result: Record<string, { total: number; running: number }> = {};
    await Promise.all(
      [...new Set(agentIds)].map(async (agentId) => {
        const list = await this.list(paseo, agentId, { skipCost: true }).catch(() => null);
        if (!list) return;
        result[agentId] = {
          total: list.subagents.length,
          running: list.subagents.filter((subagent) => subagent.state === "running").length,
        };
      }),
    );
    return result;
  }

  /**
   * Verifies that `childId` belongs to `agentId`'s subagent tree AND that every link from `childId`
   * back to the root conversation is cryptographically/explicitly confirmed by `sender=<parentId>`
   * in each child's own transcript (refusing unverified ownership).
   */
  async isVerifiedChild(paseo: PaseoApi, agentId: string, childId: string, budget?: ScanBudget,
    expectedRootId?: string, knownList?: SubagentList): Promise<boolean> {
    const rootId = (await this.agents.conversationOf(paseo, agentId))?.conversationId;
    if (!rootId || childId.toLowerCase() === rootId.toLowerCase() || (expectedRootId && expectedRootId.toLowerCase() !== rootId.toLowerCase())) return false;
    const list = knownList ?? await this.list(paseo, agentId, { budget, expectedConversationId: rootId });
    if (!list.conversationId || list.conversationId.toLowerCase() !== rootId.toLowerCase()) return false;
    const byId = new Map(list.subagents.map((sub) => [sub.id.toLowerCase(), sub]));
    let cursor = childId.toLowerCase();
    const rootLower = rootId.toLowerCase();
    const chain: SubagentSummary[] = [];
    while (cursor !== rootLower) {
      if (chain.length >= MAX_DEPTH) return false;
      const entry = byId.get(cursor);
      if (!entry) return false;
      chain.push(entry);
      cursor = entry.parentId.toLowerCase();
    }
    for (const entry of chain.reverse()) {
      const cacheKey = `${entry.parentId.toLowerCase()}:${entry.id.toLowerCase()}`;
      const stat = await fs.lstat(logPath(entry.id)).catch(() => null);
      const cached = this.verifiedChildCache.get(cacheKey);
      if (
        cached &&
        stat?.isFile() &&
        Date.now() - cached.at < 5000 &&
        cached.dev === stat.dev &&
        cached.ino === stat.ino
      ) {
        if (!cached.verified) return false;
        continue;
      }
      if (budget && !spend(budget, "lstatsLeft", 12)) return false;
      const diskVerified = await hasDiskChildRecord(entry.parentId, entry.id, budget);
      let verified = false;
      try {
        verified = await withSafeRelativeFile(
          brainDir(entry.id),
          [".system_generated", "logs", "transcript.jsonl"],
          true,
          (handle) => verifyChildHandle(handle, entry.parentId, diskVerified),
        );
      } catch (error) {
        if (diskVerified && (error as NodeJS.ErrnoException)?.code === "ENOENT") {
          verified = true;
        }
      }
      if (stat?.isFile()) {
        this.verifiedChildCache.set(cacheKey, { at: Date.now(), dev: stat.dev, ino: stat.ino, verified });
        if (this.verifiedChildCache.size > 400) {
          const oldest = this.verifiedChildCache.keys().next().value;
          if (oldest) this.verifiedChildCache.delete(oldest);
        }
      }
      if (!verified) return false;
    }
    return (await this.agents.conversationOf(paseo, agentId))?.conversationId?.toLowerCase() === rootLower;
  }

  private async latestTask(paseo: PaseoApi, agentId: string): Promise<TaskSnapshot | null | undefined> {
    if (this.disposed) return undefined;
    const seq = (this.taskSeq.get(agentId) ?? 0) + 1;
    this.taskSeq.set(agentId, seq);
    const gen = this.begin(agentId);
    const current = () => !this.disposed && this.agentGen.get(agentId) === gen;
    const atStart = this.taskLogs.get(agentId);
    const canApply = (targetFile?: string) => {
      if (seq < (this.appliedTaskSeq.get(agentId) ?? 0)) return false;
      const root = this.latestRoot.get(agentId);
      return !root || root.seq <= seq || root.file === targetFile;
    };
    try {
      const info = await this.agents.conversationOf(paseo, agentId);
      if (!current() || !info) return undefined;
      if (!info.conversationId) {
        const previous = canApply() ? this.taskLogs.get(agentId) : atStart;
        return previous ? undefined : null;
      }
      const file = logPath(info.conversationId);
      if (seq >= (this.latestRoot.get(agentId)?.seq ?? 0)) this.latestRoot.set(agentId, { seq, file });
      const previous = canApply(file) ? this.taskLogs.get(agentId) : atStart;
      const sameConversation = previous?.file === file;
      const prior = sameConversation ? previous : undefined;
      try {
        return await withSafeRelativeFile(brainDir(info.conversationId), [".system_generated", "logs", "transcript.jsonl"], true,
          async (handle) => {
            const before = await handle.stat();
            if (!current()) return undefined;
            const sameFile = prior && prior.ino === before.ino && prior.dev === before.dev;
            if (sameFile && prior.offset === before.size && prior.mtimeMs === before.mtimeMs &&
                (!canApply(file) || this.taskLogs.get(agentId) === prior)) {
              // A cache hit also confirms this session ahead of any slower requests.
              if (canApply(file)) this.appliedTaskSeq.set(agentId, seq);
              return prior.unavailable ? undefined : prior.latest;
            }
            const resume = sameFile && before.size >= prior.offset &&
              (before.size > prior.offset || prior.earliestMutableOffset !== null) && await matchesAnchor(handle, prior);
            const scanFrom = resume ? prior.earliestMutableOffset ?? prior.offset : 0;
            const steps = new Map(resume ? prior.steps : undefined);
            if (resume && scanFrom < prior.offset) {
              for (const [index, latest] of steps) {
                let step: LightStep | undefined = latest;
                while (step && step.lineStart >= scanFrom) step = step.previousVersion;
                if (!step) steps.delete(index);
                else if (step !== latest) steps.set(index, step);
              }
            }
            const cursor: TaskCursor = resume && scanFrom === prior.offset
              ? { offset: scanFrom, anchorStart: prior.anchorStart, anchorBytes: prior.anchorBytes }
              : { offset: scanFrom, anchorStart: scanFrom, anchorBytes: Buffer.alloc(0) };
            const finishTail = await scanRows(handle, scanFrom, before.size, (row, lineStart) => {
              const updateStepsCalls = row.tool_calls?.map(call =>
                call.name === "update_steps" ? parseUpdateStepsInput(call.args) : undefined);
              // Cap previousVersion depth so long-running sessions never retain unbounded step history.
              const prev = steps.get(row.step_index);
              let depth = 0;
              for (let cur = prev; cur; cur = cur.previousVersion) {
                depth += 1;
                if (depth >= 8) {
                  cur.previousVersion = undefined;
                  break;
                }
              }
              steps.set(row.step_index, { step_index: row.step_index, type: row.type, status: row.status,
                lineStart, updateStepsCalls, previousVersion: prev });
            }, cursor);
            const after = await handle.stat();
            if (before.ino !== after.ino || before.dev !== after.dev || after.size < cursor.offset) return undefined;
            if (after.size === before.size && after.mtimeMs === before.mtimeMs) finishTail?.();
            if (!await matchesAnchor(handle, cursor)) return undefined;
            // fstat follows the open inode even after the transcript path is replaced.
            const linked = await fs.lstat(file).catch(() => null);
            if (!linked || linked.ino !== after.ino || linked.dev !== after.dev || linked.size < cursor.offset ||
                !current()) return undefined;
            const { result, earliestMutableOffset } = inspectTaskSteps([...steps.values()]);
            const committed = canApply(file) ? this.taskLogs.get(agentId) : undefined;
            const baseline = committed?.file === file ? committed : prior;
            const cleared = result.kind === "cleared" || (result.kind === "none" && baseline?.cleared === true);
            const latest = result.kind === "snapshot" ? result.snapshot : cleared ? null : baseline?.latest ?? null;
            const unavailable = result.kind === "none" && latest !== null;
            if (canApply(file)) {
              this.appliedTaskSeq.set(agentId, seq);
              this.taskLogs.delete(agentId);
              this.taskLogs.set(agentId, { ...cursor, file, ino: before.ino, dev: before.dev,
                mtimeMs: before.mtimeMs, steps, earliestMutableOffset, latest, cleared, unavailable });
              if (this.taskLogs.size > 250) {
                const oldest = this.taskLogs.keys().next().value;
                if (oldest) this.taskLogs.delete(oldest);
              }
            }
            return unavailable ? undefined : latest;
          });
      } catch (error) {
        if (!current()) return undefined;
        const baseline = canApply(file) ? this.taskLogs.get(agentId) : previous;
        if (baseline?.file !== file && (baseline || (error as NodeJS.ErrnoException)?.code === "ENOENT")) {
          if (canApply(file)) {
            this.appliedTaskSeq.set(agentId, seq);
            this.taskLogs.delete(agentId);
          }
          return null;
        }
        return undefined;
      }
    } finally {
      this.end(agentId);
    }
  }

  async latestTasks(paseo: PaseoApi, agentIds: readonly string[]) {
    const tasks: Record<string, TaskSnapshot | null> = Object.create(null);
    const unavailable: string[] = [];
    await Promise.all([...new Set(agentIds)].map(async id => {
      const snapshot = await this.latestTask(paseo, id).catch(() => undefined);
      if (snapshot === undefined) unavailable.push(id);
      else tasks[id] = snapshot;
    }));
    return { tasks, unavailable };
  }

  /** The `A1: ...` answer and settled state agy logged for the `ask_question` call nearest to `at`. */
  async questionResolution(
    paseo: PaseoApi,
    agentId: string,
    questions: readonly string[],
    at: string,
  ): Promise<{ output: string | null; settled: boolean }> {
    const info = await this.agents.conversationOf(paseo, agentId).catch(() => null);
    if (!info?.conversationId) return { output: null, settled: false };
    const log = await this.rows(info.conversationId).catch(() => null);
    return log ? askQuestionResolutionFromRows(log.rows, questions, at) : { output: null, settled: false };
  }

  /** The `A1: ...` answer agy logged for the `ask_question` call asking `questions` nearest to `at`. */
  async questionAnswer(
    paseo: PaseoApi,
    agentId: string,
    questions: readonly string[],
    at: string,
  ): Promise<string | null> {
    return (await this.questionResolution(paseo, agentId, questions, at)).output;
  }

  /** Detects unanswered `ask_question` tool calls sitting at the tail of active Antigravity transcripts. */
  async pendingQuestions(
    paseo: PaseoApi,
    agentIds: readonly string[],
  ): Promise<Record<string, PendingQuestionInfo | null>> {
    const pending: Record<string, PendingQuestionInfo | null> = Object.create(null);
    await Promise.all(
      [...new Set(agentIds)].map(async (agentId) => {
        const info = await this.agents.conversationOf(paseo, agentId).catch(() => null);
        if (!info?.conversationId || info.closed) {
          this.pendingQuestionCache.delete(agentId);
          pending[agentId] = null;
          return;
        }
        const file = logPath(info.conversationId);
        const stat = await fs.stat(file).catch(() => null);
        if (!stat?.isFile()) {
          this.pendingQuestionCache.delete(agentId);
          pending[agentId] = null;
          return;
        }
        const cached = this.pendingQuestionCache.get(agentId);
        if (
          cached &&
          cached.file === file &&
          cached.dev === stat.dev &&
          cached.ino === stat.ino &&
          cached.mtimeMs === stat.mtimeMs &&
          cached.size === stat.size
        ) {
          pending[agentId] = cached.value;
          return;
        }
        const log = await this.rows(info.conversationId).catch(() => null);
        // Never cache transient transcript read failures as "no pending question"; allow the next poll to retry.
        if (!log) {
          pending[agentId] = null;
          return;
        }
        const rows = log.rows;
        if (!rows.length) {
          this.pendingQuestionCache.set(agentId, {
            file,
            dev: stat.dev,
            ino: stat.ino,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            value: null,
          });
          pending[agentId] = null;
          return;
        }
        const found = tailPendingQuestionFromRows(rows);
        this.pendingQuestionCache.set(agentId, {
          file,
          dev: stat.dev,
          ino: stat.ino,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          value: found,
        });
        while (this.pendingQuestionCache.size > 250) {
          const oldest = this.pendingQuestionCache.keys().next().value;
          if (oldest) this.pendingQuestionCache.delete(oldest);
          else break;
        }
        pending[agentId] = found;
      }),
    );
    return pending;
  }

  async detail(
    paseo: PaseoApi,
    agentId: string,
    subagentId: string,
    options?: { full?: boolean },
  ): Promise<SubagentDetail> {
    const list = await this.list(paseo, agentId);
    const summary = list.subagents.find((subagent) => subagent.id === subagentId) ?? null;
    // Only conversations this agent created can be read through it.
    if (!summary || !list.conversationId || !await this.isVerifiedChild(paseo, agentId, subagentId, undefined, list.conversationId, list)) {
      return { summary: null, entries: [], report: null, artifacts: [], truncated: false, totalEntries: 0 };
    }
    const diskVerified = await hasDiskChildRecord(summary.parentId, subagentId);
    const [log, inbox, artifacts] = await Promise.all([
      this.rows(subagentId, summary.parentId, undefined, diskVerified),
      this.reports(summary.parentId),
      listArtifacts(subagentId),
    ]);
    if ((await this.agents.conversationOf(paseo, agentId))?.conversationId !== list.conversationId) {
      return { summary: null, entries: [], report: null, artifacts: [], truncated: false, totalEntries: 0 };
    }
    const rows = log?.rows ?? [];
    const entries: TranscriptEntry[] = [];
    const open: TranscriptEntry["tools"] = [];
    let report: string | null = null;
    let swarmReport: string | null = null;
    for (const row of rows) {
      if (row.type === "SYSTEM_MESSAGE" || row.type === "USER_INPUT") {
        entries.push({
          index: row.step_index,
          kind: entries.length === 0 ? "task" : "message",
          at: row.created_at ?? null,
          text: clip(messageBody(row.content ?? ""), 4000),
          thinking: null,
          tools: [],
          model: null,
        });
        continue;
      }
      if (row.type === "PLANNER_RESPONSE") {
        const tools = (row.tool_calls ?? []).map((call) => {
          const recipient = argText(call, "Recipient");
          if (call.name === "send_message" && (!recipient || recipient === summary.parentId)) {
            report = argText(call, "Message") ?? report;
          } else if (call.name === "post_message") {
            const posted =
              argText(call, "message") ??
              argText(call, "content") ??
              argText(call, "text") ??
              argText(call, "body");
            if (posted) swarmReport = posted;
          }
          return { name: call.name, summary: describeCall(call), output: null, failed: false };
        });
        // Results of an interrupted response never arrive; they must not shift this one's.
        open.length = 0;
        open.push(...tools);
        entries.push({
          index: row.step_index,
          kind: row.status === "ERROR" ? "error" : "response",
          at: row.created_at ?? null,
          text: clip(row.content, 4000),
          thinking: clip(row.thinking, 1500),
          tools,
          model: row.model ?? null,
        });
        continue;
      }
      if (row.type === "GENERIC") {
        const tool = open.shift();
        if (tool) {
          tool.output = clip(stripTimes(row.content ?? ""), 1200);
          tool.failed = row.status === "ERROR";
        }
        continue;
      }
      if (row.type?.includes("ERROR") || row.status === "ERROR") {
        entries.push({
          index: row.step_index,
          kind: "error",
          at: row.created_at ?? null,
          text: clip(row.content, 1200),
          thinking: null,
          tools: [],
          model: null,
        });
      }
    }
    const full = inbox.get(subagentId)?.content ?? null;
    const limit = options?.full ? 5000 : MAX_ENTRIES;
    const truncated = entries.length > limit;
    const task = entries[0]?.kind === "task" ? entries[0] : null;
    return {
      summary,
      // Keep the task when only the latest steps fit.
      entries: truncated ? [...(task ? [task] : []), ...entries.slice(-(limit - 1))] : entries,
      report: full ?? report ?? swarmReport,
      artifacts,
      truncated,
      totalEntries: entries.length,
    };
  }

  /** Reads an artifact written by a subagent inside its own brain folder (never follows symlinks). */
  async artifact(
    paseo: PaseoApi,
    agentId: string,
    subagentId: string,
    relativePath: string,
  ): Promise<{
    path: string;
    content: string;
    truncated: boolean;
    isMarkdown: boolean;
    kind: ArtifactKind;
    size: number;
    dataUri: string | null;
    tooLarge: boolean;
  }> {
    if (!UUID.test(subagentId)) throw new Error("Invalid subagent id.");
    const root = (await this.agents.conversationOf(paseo, agentId))?.conversationId;
    const verified = root && await this.isVerifiedChild(paseo, agentId, subagentId, undefined, root);
    if (!verified) {
      throw new Error("That subagent does not belong to this agent.");
    }
    const { cleaned, segments } = splitArtifactPath(relativePath);
    const kind = classifyArtifactKind(cleaned);
    const limit = kind === "image" ? MAX_IMAGE_BYTES : kind === "binary" ? 0 : MAX_ARTIFACT_BYTES;
    const result = await readSafeRelativeFile(brainDir(subagentId), segments, limit, {
      rejectIfTooLarge: kind === "image",
    });
    if ((await this.agents.conversationOf(paseo, agentId))?.conversationId !== root) {
      throw new Error("That subagent does not belong to this agent.");
    }
    if (kind === "image") {
      if (result.tooLarge) {
        return {
          path: cleaned,
          content: "",
          truncated: false,
          isMarkdown: false,
          kind,
          size: result.size,
          dataUri: null,
          tooLarge: true,
        };
      }
      const mime = IMAGE_MIME[path.extname(cleaned).toLowerCase()] ?? "image/png";
      return {
        path: cleaned,
        content: "",
        truncated: false,
        isMarkdown: false,
        kind,
        size: result.size,
        dataUri: `data:${mime};base64,${result.buffer.toString("base64")}`,
        tooLarge: false,
      };
    }
    if (kind === "binary") {
      return {
        path: cleaned,
        content: "",
        truncated: false,
        isMarkdown: false,
        kind,
        size: result.size,
        dataUri: null,
        tooLarge: false,
      };
    }
    return {
      path: cleaned,
      content: decodeTextPrefix(result),
      truncated: result.truncated,
      isMarkdown: kind === "markdown",
      kind,
      size: result.size,
      dataUri: null,
      tooLarge: false,
    };
  }

  forget(agentId: string): void {
    if (this.inFlightCount.has(agentId)) this.agentGen.set(agentId, (this.agentGen.get(agentId) ?? 0) + 1);
    const file = this.taskLogs.get(agentId);
    if (file) this.logs.delete(file.file);
    this.taskLogs.delete(agentId);
    this.taskSeq.delete(agentId);
    this.appliedTaskSeq.delete(agentId);
    this.latestRoot.delete(agentId);
    const cached = this.listCache.get(agentId);
    if (cached) {
      if (cached.value.conversationId) this.logs.delete(logPath(cached.value.conversationId));
      for (const subagent of cached.value.subagents) this.logs.delete(logPath(subagent.id));
    }
    this.listCache.delete(agentId);
    this.pendingQuestionCache.delete(agentId);
  }

  dispose(): void {
    this.disposed = true;
    this.agentGen.clear();
    this.inFlightCount.clear();
    this.taskLogs.clear();
    this.inboxCache.clear();
    this.verifiedChildCache.clear();
    this.pendingQuestionCache.clear();
    this.firstSeenDescriptor.clear();
    this.taskSeq.clear();
    this.appliedTaskSeq.clear();
    this.latestRoot.clear();
    this.logs.clear();
    this.listCache.clear();
  }
}

const CHUNK_BYTES = 64 * 1024;
const LINE_BYTES = 128 * 1024;
const PREVIEW_CHARS = 4096;
const ROW_FIELDS = new Set([
  "step_index", "type", "status", "created_at", "source", "model",
  "input_tokens", "output_tokens", "cache_read_tokens", "tool_calls",
  "tool_call_id", "name", "args", "result", "content", "thinking",
]);

/** Project a large JSON object one top-level member at a time, in any field order. */
class LargeRowParser {
  private readonly fields: Record<string, unknown> = {};
  private phase: "start" | "key" | "colon" | "value" | "done" = "start";
  private key = "";
  private parts: string[] = [];
  private length = 0;
  private limit = 0;
  private nested = 0;
  private quoted = false;
  private escaped = false;
  private clipped = false;
  private valueStarted = false;

  private append(text: string) {
    const take = Math.min(text.length, this.limit - this.length);
    if (take > 0) this.parts.push(text.slice(0, take));
    this.length += take;
    if (take < text.length) this.clipped = true;
  }

  private finishValue() {
    if (this.limit) {
      let raw = this.parts.join("");
      if (this.clipped) {
        // Only content/thinking strings are clipped. Stop at a complete JSON escape.
        const prefix = /^"((?:[^"\\]|\\(?:u[\da-fA-F]{4}|["\\/bfnrt]))*)/.exec(raw);
        if (!prefix) throw Error("Invalid transcript string");
        raw = '"' + prefix[1] + '…"';
      }
      this.fields[this.key] = JSON.parse(raw);
    }
    this.parts = [];
    this.length = 0;
    this.clipped = false;
    this.valueStarted = false;
  }

  feed(text: string) {
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (this.phase === "value") {
        if (!this.valueStarted) {
          if (/\s/.test(c)) { start = i + 1; continue; }
          this.valueStarted = true;
          if (c === '"' && (this.key === "content" || this.key === "thinking")) this.limit = PREVIEW_CHARS;
        }
        if (!this.quoted && this.nested === 0 && (c === "," || c === "}")) {
          this.append(text.slice(start, i));
          this.finishValue();
          this.phase = c === "," ? "key" : "done";
        } else if (this.quoted) {
          if (this.escaped) this.escaped = false;
          else if (c === "\\") this.escaped = true;
          else if (c === '"') this.quoted = false;
        } else if (c === '"') this.quoted = true;
        else if (c === "[" || c === "{") this.nested++;
        else if (c === "]" || c === "}") this.nested--;
        continue;
      }
      if (this.phase === "key" && this.quoted) {
        if (this.key.length < 128) this.key += c;
        if (this.escaped) this.escaped = false;
        else if (c === "\\") this.escaped = true;
        else if (c === '"') {
          this.key = this.key.length < 128 ? JSON.parse(this.key) as string : "";
          this.quoted = false;
          this.phase = "colon";
        }
        continue;
      }
      if (/\s/.test(c)) continue;
      if (this.phase === "start" && c === "{") this.phase = "key";
      else if (this.phase === "key" && c === '"') { this.key = '"'; this.quoted = true; }
      else if (this.phase === "colon" && c === ":") {
        this.phase = "value";
        this.limit = ROW_FIELDS.has(this.key) ? Infinity : 0;
        start = i + 1;
      } else throw Error("Invalid transcript object");
    }
    if (this.phase === "value") this.append(text.slice(start));
  }

  finish(): Row {
    if (this.phase !== "done") throw Error("Incomplete transcript object");
    return this.fields as unknown as Row;
  }
}

async function verifyChildHandle(handle: fs.FileHandle, parentId: string, diskVerified = false) {
  const head = await readTranscriptHeadFromHandle(handle);
  const expected = parentId.toLowerCase();
  if (head.complete && head.sender === expected) return true;
  if (diskVerified && head.type !== "USER_INPUT" && (!head.sender || head.sender === expected)) return true;
  return false;
}

/** Reuse a single positional read buffer. Promote only oversized lines to the projection parser. */
async function scanRows(handle: fs.FileHandle, from: number, to: number,
  visit: (row: Row, start: number) => void, cursor?: TaskCursor) {
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  const decoder = new StringDecoder("utf8");
  let parts: string[] = [];
  let parser: LargeRowParser | undefined;
  let invalid = false;
  let start = from;
  let tail: Buffer = cursor?.anchorBytes ?? Buffer.alloc(0);
  function rememberBytes(bytes: Buffer) {
    if (!bytes.length) return;
    tail = bytes.length >= ANCHOR_BYTES
      ? Buffer.from(bytes.subarray(-ANCHOR_BYTES))
      : Buffer.concat([tail.subarray(Math.max(0, tail.length + bytes.length - ANCHOR_BYTES)), bytes]);
  }
  function checkpoint(end: number) {
    if (!cursor) return;
    cursor.offset = end;
    cursor.anchorBytes = tail;
    cursor.anchorStart = end - tail.length;
  }
  function feed(text: string, length: number) {
    if (invalid) return;
    try {
      if (!parser && length > LINE_BYTES) {
        parser = new LargeRowParser();
        for (const part of parts) parser.feed(part);
        parts = [];
      }
      if (parser) parser.feed(text);
      else parts.push(text);
    } catch {
      invalid = true;
    }
  }
  function finish(strict = false) {
    try {
      if (invalid) throw Error("Invalid transcript object");
      const text = parser ? "" : parts.join("");
      if (!parser && !text.trim()) return;
      const row = parser ? parser.finish() : JSON.parse(text) as Row;
      if (row && typeof row.step_index === "number") visit(row, start);
      return true;
    } catch (error) {
      if (strict) throw error;
    } finally {
      parser = undefined;
      parts = [];
      invalid = false;
    }
  }
  for (let offset = from; offset < to;) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(CHUNK_BYTES, to - offset), offset);
    if (!bytesRead) {
      // Keep completed lines eligible for anchor verification after a concurrent truncation.
      if (cursor) return;
      throw Error("Transcript changed during read");
    }
    const view = chunk.subarray(0, bytesRead);
    if (cursor) {
      const end = view.lastIndexOf(10) + 1;
      if (end) {
        rememberBytes(view.subarray(0, end));
        checkpoint(offset + end);
      }
      rememberBytes(view.subarray(end));
    }
    let pos = 0;
    while (pos < bytesRead) {
      const nl = view.indexOf(10, pos);
      const end = nl < 0 ? bytesRead : nl;
      feed(decoder.write(view.subarray(pos, end)), offset + end - start);
      if (nl < 0) break;
      feed(decoder.end(), offset + end - start);
      // A newline-terminated line is complete on disk: skip corrupted middle lines instead of freezing Tasks forever.
      finish(false);
      pos = nl + 1;
      start = offset + pos;
    }
    offset += bytesRead;
  }
  if (start < to) {
    feed(decoder.end(), to - start);
    if (cursor) return () => { if (finish()) checkpoint(to); };
    finish();
  }
}

function preview(value: string, maxBytes = 4096): string {
  const prefix = value.slice(0, maxBytes);
  if (prefix.length === value.length && Buffer.byteLength(prefix) <= maxBytes) return value;
  const bytes = Buffer.from(prefix).subarray(0, maxBytes - 3);
  return new TextDecoder().decode(bytes, { stream: true }) + "…";
}

function detailRow(row: Row): Row {
  const { step_index, input_tokens, output_tokens, cache_read_tokens } = row;
  return {
    step_index, input_tokens, output_tokens, cache_read_tokens,
    type: row.type && preview(row.type),
    status: row.status && preview(row.status),
    created_at: row.created_at && preview(row.created_at),
    model: row.model && preview(row.model),
    content: typeof row.content === "string" ? preview(row.content, row.type === "GENERIC" ? 2048 : 4096) : undefined,
    thinking: typeof row.thinking === "string" ? preview(row.thinking, 2048) : undefined,
    tool_calls: row.tool_calls?.map(call => ({
      name: preview(call.name),
      args: Object.fromEntries(Object.entries(call.args ?? {}).map(([key, value]) => {
        if (typeof value === "string") return [key, preview(value)];
        const json = JSON.stringify(value);
        return [key, json && Buffer.byteLength(json) > 4096 ? preview(json) : value];
      })),
    })),
  };
}

async function readRows(handle: fs.FileHandle, from: number, to: number) {
  const rows: Row[] = [];
  const starts: number[] = [];
  await scanRows(handle, from, to, (row, start) => {
    rows.push(detailRow(row));
    starts.push(start);
  });
  return { rows, starts };
}

/** Keeps the newest line of a step that agy wrote more than once. */
function dedupe(log: CachedLog): void {
  const seen = new Set<number>();
  let duplicate = false;
  for (const row of log.rows) {
    if (seen.has(row.step_index)) duplicate = true;
    seen.add(row.step_index);
  }
  if (!duplicate) return;
  // An appended status rewrite still belongs to the original planner call. Preserve the
  // first position (and its resume offset) while keeping the latest version of that step.
  const rows: Row[] = [];
  const starts: number[] = [];
  const slots = new Map<number, number>();
  for (const [index, row] of log.rows.entries()) {
    const slot = slots.get(row.step_index);
    if (slot !== undefined) rows[slot] = row;
    else {
      slots.set(row.step_index, rows.length);
      rows.push(row);
      starts.push(log.starts[index]!);
    }
  }
  log.rows = rows;
  log.starts = starts;
}

/** Pair result rows with their planner calls in order, starting with the newest response. */
type ConfirmedTask = { kind: "snapshot"; snapshot: TaskSnapshot } | { kind: "cleared" } | { kind: "none" };

const TERMINAL_TASK_RESULTS = new Set(["DONE", "ERROR", "CANCELED", "CANCELLED", "FAILED"]);

function inspectTaskSteps(rows: LightStep[]) {
  let result: ConfirmedTask = { kind: "none" };
  let earliestMutableOffset: number | null = null;
  let results: LightStep[] = [];
  let activeTurnFloor = -1;
  rows.sort((a, b) => a.step_index - b.step_index);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.type === "GENERIC" || row.type === "TOOL_RESULT") results.push(row);
    if (row.type === "USER_INPUT" || row.type === "SYSTEM_MESSAGE") {
      activeTurnFloor = Math.max(activeTurnFloor, row.step_index);
      results = [];
    }
    if (row.type !== "PLANNER_RESPONSE") continue;
    const calls = row.updateStepsCalls ?? [];
    // An older planner can gain arguments after its result is already on disk.
    // Use the same positional result segment as the confirmation loop below.
    if (TERMINAL_TASK_RESULTS.has(row.status ?? "")) {
      activeTurnFloor = Math.max(activeTurnFloor, row.step_index);
    } else {
      let start = row.step_index >= activeTurnFloor || calls.some(steps => steps !== undefined)
        ? row.lineStart : Infinity;
      for (const candidate of results) {
        if (candidate.status === "DONE") start = Math.min(start, row.lineStart);
        else if (!TERMINAL_TASK_RESULTS.has(candidate.status ?? "")) {
          start = Math.min(start, row.lineStart, candidate.lineStart);
        }
      }
      if (Number.isFinite(start)) earliestMutableOffset = Math.min(earliestMutableOffset ?? start, start);
    }
    for (let j = calls.length - 1; j >= 0; j--) {
      const steps = calls[j];
      if (steps === undefined) continue;
      const paired = results[results.length - 1 - j];
      if (!TERMINAL_TASK_RESULTS.has(paired?.status ?? "")) {
        const start = Math.min(row.lineStart, paired?.lineStart ?? row.lineStart);
        earliestMutableOffset = Math.min(earliestMutableOffset ?? start, start);
      }
      if (!steps || paired?.status !== "DONE" || result.kind !== "none") continue;
      const revision = row.step_index * 1000 + j;
      result = steps.length ? { kind: "snapshot", snapshot: { planId: "steps-" + revision, revision, steps } }
        : { kind: "cleared" };
    }
    // Earlier planners cannot supersede a confirmed checklist, including a confirmed clear.
    if (result.kind !== "none") return { result, earliestMutableOffset };
    results = [];
  }
  return { result, earliestMutableOffset };
}
