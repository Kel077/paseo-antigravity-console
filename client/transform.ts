import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  ASK_QUESTION_TIMELINE_KIND,
  COMPACT_TOOL_TIMELINE_KIND,
  SUBAGENT_LIST_TIMELINE_KIND,
  SUBAGENT_TIMELINE_KIND,
  UPDATE_STEPS_TIMELINE_KIND,
  isUpdateStepsSuccessOutput,
  parseUpdateStepsInput,
  updateStepsReceipt,
  type AskQuestionCard,
  type CompactToolCard,
  type SubagentCard,
  type SubagentCheck,
  type UpdateStepsCard,
} from "../shared/contracts";
import {
  extractToolOutput,
  firstNonEmptyLine,
  formatQuestionEcho,
  normalizeEchoText,
  parseAskQuestions,
} from "./questionModel";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** agy logs live under `<home>/.gemini/antigravity-cli/brain/<conversation>/`. */
const AGY_LOG = /[/\\]brain[/\\][0-9a-f-]{36}[/\\]/i;
const MAX_ECHO_CACHE = 200;
const MAX_SEEN_STEPS_CACHE = 512;

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function extractChildId(output: unknown): string {
  const text = extractToolOutput(output);
  if (text) return UUID_ANYWHERE.exec(text)?.[0] ?? "";
  if (output && typeof output === "object") {
    const id = (output as { conversationId?: unknown }).conversationId;
    if (typeof id === "string" && UUID.test(id)) return id;
  }
  return "";
}

/** The JSON list `manage_subagents` prints after "You have N active subagent(s):". */
function listedStates(output: unknown): SubagentCheck["states"] {
  const text = extractToolOutput(output);
  if (!text) return [];
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const record = entry as { conversationId?: unknown; role?: unknown; state?: unknown };
      if (typeof record.conversationId !== "string") return [];
      return [
        {
          id: record.conversationId,
          role: typeof record.role === "string" ? record.role : null,
          state: typeof record.state === "string" ? normalizeState(record.state) : "idle",
        },
      ];
    });
  } catch {
    return [];
  }
}

function normalizeState(state: string): string {
  const value = state.toLowerCase();
  if (value === "running" || value === "active" || value === "working") return "running";
  // agy reports a subagent that ended its turn as `idle`: in a check, that is a finished one.
  if (value === "completed" || value === "done" || value === "finished" || value === "idle") return "done";
  if (value === "waiting") return "idle";
  if (value === "killed" || value === "canceled" || value === "cancelled" || value === "stopped") return "stopped";
  if (value === "failed" || value === "error") return "failed";
  return value;
}

/** Extracts `{ id, name }` entries from a `swarm` (`action: "add"`) tool output. */
function parseSwarmAdded(output: unknown): Array<{ id: string; name: string | null }> {
  const found: Array<{ id: string; name: string | null }> = [];
  const seen = new Set<string>();
  const add = (rawId: unknown, rawName: unknown) => {
    if (typeof rawId !== "string") return;
    const id = rawId.trim();
    if (!UUID.test(id)) return;
    const key = id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ id, name: typeof rawName === "string" && rawName.trim() ? rawName.trim() : null });
  };
  const visitRecord = (entry: unknown, fallbackName?: string) => {
    if (!entry || typeof entry !== "object") return;
    const rec = entry as Record<string, unknown>;
    add(rec.conversation_id ?? rec.conversationId, rec.name ?? fallbackName);
  };
  const visit = (parsed: unknown) => {
    if (!parsed || typeof parsed !== "object") return;
    if (Array.isArray(parsed)) {
      for (const item of parsed) visitRecord(item);
      return;
    }
    const obj = parsed as Record<string, unknown>;
    visitRecord(obj);
    for (const key of ["added", "workers", "members", "spawned"] as const) {
      const container = obj[key];
      if (Array.isArray(container)) {
        for (const item of container) visitRecord(item);
      } else if (container && typeof container === "object") {
        for (const [k, v] of Object.entries(container as Record<string, unknown>)) visitRecord(v, k);
      }
    }
  };

  if (output && typeof output === "object") {
    visit(output);
  }
  const text = extractToolOutput(output);
  if (text && found.length === 0) {
    const firstObj = text.indexOf("{");
    const firstArr = text.indexOf("[");
    const start = firstObj >= 0 && (firstArr < 0 || firstObj < firstArr) ? firstObj : firstArr;
    if (start >= 0) {
      const end = text.lastIndexOf(text[start] === "{" ? "}" : "]");
      if (end > start) {
        try {
          visit(JSON.parse(text.slice(start, end + 1)));
        } catch {
          // Fall back to regex below.
        }
      }
    }
    if (found.length === 0) {
      const re = /"conversation_?[iI]d"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi;
      let match: RegExpExecArray | null;
      while ((match = re.exec(text)) !== null) add(match[1], null);
    }
  }
  return found;
}

/** Extracts member states from a `swarm` (`action: "status"`) tool output. */
function parseSwarmStatus(output: unknown): SubagentCheck["states"] {
  const states: SubagentCheck["states"] = [];
  const visitEntry = (entry: unknown, fallbackName?: string) => {
    if (!entry || typeof entry !== "object") return;
    const rec = entry as Record<string, unknown>;
    const name = (typeof rec.name === "string" && rec.name.trim()) || (fallbackName?.trim() || "");
    const rawId = rec.conversation_id ?? rec.conversationId;
    const id = typeof rawId === "string" && rawId.trim() ? rawId.trim() : name || `#${states.length + 1}`;
    const rawState = [rec.state, rec.phase, rec.status]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0);
    if (!name && !rawState) return;
    const state = rec.killed === true ? "stopped" : rawState ? normalizeState(rawState) : "idle";
    states.push({ id, role: name || null, state });
  };
  const visit = (parsed: unknown) => {
    if (!parsed || typeof parsed !== "object") return;
    if (Array.isArray(parsed)) {
      for (const item of parsed) visitEntry(item);
      return;
    }
    const obj = parsed as Record<string, unknown>;
    const container = obj.members ?? obj.workers;
    if (Array.isArray(container)) {
      for (const item of container) visitEntry(item);
    } else if (container && typeof container === "object") {
      for (const [k, v] of Object.entries(container as Record<string, unknown>)) visitEntry(v, k);
    }
  };

  if (output && typeof output === "object") visit(output);
  const text = extractToolOutput(output);
  if (text && states.length === 0) {
    const firstObj = text.indexOf("{");
    const firstArr = text.indexOf("[");
    const start = firstObj >= 0 && (firstArr < 0 || firstObj < firstArr) ? firstObj : firstArr;
    if (start >= 0) {
      const end = text.lastIndexOf(text[start] === "{" ? "}" : "]");
      if (end > start) {
        try {
          visit(JSON.parse(text.slice(start, end + 1)));
        } catch {
          // Ignore non-JSON status text.
        }
      }
    }
  }
  return states;
}

/** Ids and roles a `kill` or `kill_all` call names. */
function killedStates(input: unknown, output: unknown): SubagentCheck["states"] {
  const record = (input && typeof input === "object" ? input : {}) as { ConversationIds?: unknown };
  const ids = Array.isArray(record.ConversationIds)
    ? record.ConversationIds.filter((id): id is string => typeof id === "string")
    : [];
  const text = extractToolOutput(output);
  const roles = text ? (/Killed roles:\s*([^\n]+)/.exec(text)?.[1] ?? "").split(/,\s*/).filter(Boolean) : [];
  const reportedCount = text ? Number(/killed\s+(\d+)\s+subagent/i.exec(text)?.[1] ?? 0) : 0;
  const count = Math.max(ids.length, roles.length, Number.isFinite(reportedCount) ? reportedCount : 0);
  return Array.from({ length: count }, (_, index) => ({
    id: ids[index] ?? `#${index + 1}`,
    role: roles[index] ?? null,
    state: "stopped",
  }));
}

function oneLine(text: string, max: number): string {
  return cut(text.replace(/\s+/g, " ").trim(), max);
}

/**
 * Strictly recognizes Antigravity's PascalCase `schedule`, `run_workflow`, and `send_message` inputs.
 * Returns `null` for non-matching parameter shapes so other providers' tools remain unaltered.
 */
function buildCompactTool(
  name: string,
  input: unknown,
  output: unknown,
  status: CompactToolCard["status"],
): CompactToolCard | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const rawOutput = extractToolOutput(output);
  const clippedOutput = rawOutput ? cut(rawOutput.trim(), 1200) : null;

  if (name === "schedule") {
    const prompt = typeof record.Prompt === "string" ? record.Prompt.trim() : "";
    const cron = typeof record.CronExpression === "string" ? record.CronExpression.trim() : "";
    const seconds =
      typeof record.DurationSeconds === "number" && Number.isFinite(record.DurationSeconds) && record.DurationSeconds >= 0
        ? record.DurationSeconds
        : null;
    // Antigravity's `schedule` always supplies PascalCase Prompt plus CronExpression or DurationSeconds.
    if (!prompt || (!cron && seconds === null)) return null;
    return {
      tool: "schedule",
      variant: cron ? "cron" : "timer",
      expr: cron || `${seconds}s`,
      target: null,
      label: null,
      subtitle: oneLine(prompt, 100),
      detail: cut(prompt, 1200),
      output: clippedOutput,
      status,
    };
  }

  if (name === "run_workflow") {
    const scriptPath = typeof record.ScriptPath === "string" ? record.ScriptPath.trim() : "";
    const script = typeof record.Script === "string" ? record.Script.trim() : "";
    // Antigravity's `run_workflow` requires either PascalCase Script or ScriptPath.
    if (!scriptPath && !script) return null;
    const desc = typeof record.Description === "string" ? record.Description.trim() : "";
    const scriptName = scriptPath ? scriptPath.split(/[/\\]/).pop() ?? scriptPath : "";
    return {
      tool: "run_workflow",
      variant: "default",
      expr: scriptName || null,
      target: null,
      label: desc ? oneLine(desc, 80) : null,
      subtitle: desc && scriptName ? scriptName : null,
      detail: scriptPath || (script ? cut(script, 1600) : null) || (desc ? cut(desc, 1000) : null),
      output: clippedOutput,
      status,
    };
  }

  if (name === "send_message") {
    const recipient = typeof record.Recipient === "string" ? record.Recipient.trim() : "";
    const message = typeof record.Message === "string" ? record.Message.trim() : "";
    // Antigravity's `send_message` strictly requires PascalCase Recipient and Message.
    if (!recipient || !message) return null;
    const shortTarget = UUID.test(recipient) ? recipient.slice(0, 8) : cut(recipient, 32);
    return {
      tool: "send_message",
      variant: "default",
      expr: null,
      target: shortTarget,
      label: null,
      subtitle: oneLine(message, 100),
      detail: cut(message, 1600),
      output: clippedOutput,
      status,
    };
  }

  return null;
}

/**
 * Antigravity's own timeline rows:
 * - `invoke_subagent` becomes a live card of the child it started;
 * - `manage_subagents` becomes a one-line summary;
 * - `ask_question` becomes an interactive question card (and hides agy's duplicate plain-text list);
 * - each update_steps call becomes a compact, expandable progress snapshot;
 * - `schedule`, `run_workflow`, and `send_message` condense into localized expandable rows.
 */
export function registerSubagentTransforms(
  client: PluginClientContext,
  options?: { onStepsToolSeen?: () => void },
) {
  const knownQuestionEchoes = new Set<string>();
  const echoFirstLines = new Set<string>();
  const seenCompletedStepReceipts = new Set<string>();
  let maxEchoLength = 0;

  function markStepsCompletedOnce(callId: string, steps: NonNullable<ReturnType<typeof parseUpdateStepsInput>>): boolean {
    const receipt = updateStepsReceipt(callId, steps);
    if (seenCompletedStepReceipts.has(receipt)) return false;
    seenCompletedStepReceipts.add(receipt);
    if (seenCompletedStepReceipts.size > MAX_SEEN_STEPS_CACHE) {
      const oldest = seenCompletedStepReceipts.keys().next().value;
      if (oldest) seenCompletedStepReceipts.delete(oldest);
    }
    return true;
  }

  function rebuildEchoIndex() {
    echoFirstLines.clear();
    maxEchoLength = 0;
    for (const echo of knownQuestionEchoes) {
      if (echo.length > maxEchoLength) maxEchoLength = echo.length;
      const newline = echo.indexOf("\n");
      echoFirstLines.add(newline < 0 ? echo : echo.slice(0, newline));
    }
  }

  function rememberEcho(signature: string) {
    if (!signature) return;
    knownQuestionEchoes.delete(signature);
    knownQuestionEchoes.add(signature);
    if (knownQuestionEchoes.size > MAX_ECHO_CACHE) {
      const oldest = knownQuestionEchoes.keys().next().value;
      if (oldest) knownQuestionEchoes.delete(oldest);
      rebuildEchoIndex();
      return;
    }
    if (signature.length > maxEchoLength) maxEchoLength = signature.length;
    const newline = signature.indexOf("\n");
    echoFirstLines.add(newline < 0 ? signature : signature.slice(0, newline));
  }

  const removeToolTransform = client.addTimelineTransformer({
    id: "antigravity-subagents",
    query: { itemType: "tool_call" },
    transform({ item }) {
      const status = item.status;
      if (item.name === "invoke_subagent" && item.detail.type === "sub_agent") {
        const detail = item.detail;
        const childId = detail.childSessionId && UUID.test(detail.childSessionId) ? detail.childSessionId : "";
        // Only agy's subagents: other providers have their own subagent views.
        if (childId && detail.log && !AGY_LOG.test(detail.log)) return undefined;
        const data: SubagentCard = {
          id: childId,
          type: detail.subAgentType ?? null,
          task: cut((detail.description ?? "").trim(), 600),
          status,
        };
        return { items: [{ type: "plugin", kind: SUBAGENT_TIMELINE_KIND, version: 1, data }] };
      }
      // Paseo 0.17+ runs Antigravity over generic ACP where `invoke_subagent` arrives as `unknown` with `{ Prompt, Role, TypeName }`.
      if (item.name === "invoke_subagent" && item.detail.type === "unknown") {
        const input = item.detail.input as { Prompt?: unknown; Role?: unknown; TypeName?: unknown } | null;
        if (!input || typeof input !== "object") return undefined;
        const prompt = typeof input.Prompt === "string" ? input.Prompt.trim() : "";
        const role = typeof input.Role === "string" && input.Role.trim() ? input.Role.trim() : null;
        const typeName = typeof input.TypeName === "string" && input.TypeName.trim() ? input.TypeName.trim() : null;
        if (!prompt && !role && !typeName) return undefined;
        const data: SubagentCard = {
          id: extractChildId(item.detail.output),
          role,
          type: typeName,
          task: cut(prompt, 600),
          status,
        };
        return { items: [{ type: "plugin", kind: SUBAGENT_TIMELINE_KIND, version: 1, data }] };
      }
      if (item.name === "manage_subagents" && item.detail.type === "unknown") {
        const input = item.detail.input as { Action?: unknown } | null;
        const action = typeof input?.Action === "string" ? input.Action : "";
        if (!action) return undefined;
        const states =
          action === "kill" || action === "kill_all"
            ? killedStates(item.detail.input, item.detail.output)
            : listedStates(item.detail.output);
        const data: SubagentCheck = { action, states, status };
        return { items: [{ type: "plugin", kind: SUBAGENT_LIST_TIMELINE_KIND, version: 1, data }] };
      }
      if (item.name === "swarm" && item.detail.type === "unknown") {
        const input = item.detail.input as {
          action?: unknown;
          name?: unknown;
          brief?: unknown;
          n?: unknown;
          tasks?: unknown;
          model?: unknown;
          title?: unknown;
        } | null;
        const action = typeof input?.action === "string" ? input.action.trim().toLowerCase() : "";
        if (!action) return undefined;
        if (action === "add") {
          const baseName = typeof input?.name === "string" && input.name.trim() ? input.name.trim() : null;
          const brief = typeof input?.brief === "string" ? input.brief.trim() : "";
          const taskSlices = Array.isArray(input?.tasks)
            ? input.tasks.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
            : [];
          const added = parseSwarmAdded(item.detail.output);
          const count =
            added.length > 0
              ? added.length
              : taskSlices.length > 0
                ? taskSlices.length
                : typeof input?.n === "number" && Number.isFinite(input.n) && input.n > 1
                  ? Math.min(Math.floor(input.n), 12)
                  : 1;
          if (!baseName && !brief && added.length === 0) return undefined;
          const items = Array.from({ length: count }, (_, index) => {
            const worker = added[index];
            const role = worker?.name ?? (count > 1 && baseName ? `${baseName}-${index + 1}` : baseName);
            const slice = taskSlices[index]?.trim();
            const task = cut(slice ? (brief ? `${slice} — ${brief}` : slice) : brief, 600);
            const data: SubagentCard = {
              id: worker?.id ?? "",
              role,
              type: "swarm",
              task,
              status,
            };
            return { type: "plugin" as const, kind: SUBAGENT_TIMELINE_KIND, version: 1, data };
          });
          return { items };
        }
        if (action === "status") {
          const data: SubagentCheck = { action: "swarm_status", states: parseSwarmStatus(item.detail.output), status };
          return { items: [{ type: "plugin", kind: SUBAGENT_LIST_TIMELINE_KIND, version: 1, data }] };
        }
        if (action === "kill") {
          const name = typeof input?.name === "string" && input.name.trim() ? input.name.trim() : null;
          const data: SubagentCheck = {
            action: "swarm_kill",
            states: name ? [{ id: `#${name}`, role: name, state: "stopped" }] : [],
            status,
          };
          return { items: [{ type: "plugin", kind: SUBAGENT_LIST_TIMELINE_KIND, version: 1, data }] };
        }
        if (action === "model") {
          const name = typeof input?.name === "string" && input.name.trim() ? input.name.trim() : null;
          const model = typeof input?.model === "string" && input.model.trim() ? input.model.trim() : null;
          const summary = [name, model].filter(Boolean).join(" → ");
          const data: SubagentCheck = {
            action: "swarm_model",
            states: summary ? [{ id: "#model", role: summary, state: "done" }] : [],
            status,
          };
          return { items: [{ type: "plugin", kind: SUBAGENT_LIST_TIMELINE_KIND, version: 1, data }] };
        }
        if (action === "title") {
          const title = typeof input?.title === "string" && input.title.trim() ? input.title.trim() : null;
          const data: SubagentCheck = {
            action: "swarm_title",
            states: title ? [{ id: "#title", role: title, state: "done" }] : [],
            status,
          };
          return { items: [{ type: "plugin", kind: SUBAGENT_LIST_TIMELINE_KIND, version: 1, data }] };
        }
        return undefined;
      }
      if (item.name === "ask_question" && item.detail.type === "unknown") {
        const questions = parseAskQuestions(item.detail.input);
        if (!questions) return undefined;
        if (questions.some((entry) => entry.options.length > 0)) {
          rememberEcho(formatQuestionEcho(questions));
        }
        const data: AskQuestionCard = {
          callId: item.callId,
          questions,
          output: extractToolOutput(item.detail.output),
          status,
        };
        return { items: [{ type: "plugin", kind: ASK_QUESTION_TIMELINE_KIND, version: 1, data }] };
      }
      if (item.name === "update_steps" && item.detail.type === "unknown") {
        if (!item.callId?.trim()) return undefined;
        const steps = parseUpdateStepsInput(item.detail.input);
        if (!steps) return undefined;
        const result = item.detail.output;
        if (status === "failed" || status === "canceled") {
          if (result != null && result !== "") return undefined;
        } else if (!isUpdateStepsSuccessOutput(result)) return undefined;
        if (status === "completed" && markStepsCompletedOnce(item.callId, steps)) {
          options?.onStepsToolSeen?.();
        }
        const data: UpdateStepsCard = { callId: item.callId, steps, status, error: null };
        return { items: [{ type: "plugin", kind: UPDATE_STEPS_TIMELINE_KIND, version: 2, data }] };
      }
      if (
        (item.name === "schedule" || item.name === "run_workflow" || item.name === "send_message") &&
        item.detail.type === "unknown"
      ) {
        const data = buildCompactTool(item.name, item.detail.input, item.detail.output, status);
        if (!data) return undefined;
        return { items: [{ type: "plugin", kind: COMPACT_TOOL_TIMELINE_KIND, version: 1, data }] };
      }
      return undefined;
    },
  });

  const removeEchoTransform = client.addTimelineTransformer({
    id: "antigravity-ask-question-echo",
    query: { itemType: "assistant_message" },
    transform({ item, phase }) {
      if (knownQuestionEchoes.size === 0) return undefined;
      if (item.text.length > maxEchoLength + 512) return undefined;
      const { line: firstLine, hasMore } = firstNonEmptyLine(item.text);
      if (!firstLine) return undefined;
      let firstLineMatches = echoFirstLines.has(firstLine);
      if (!firstLineMatches && phase === "streaming" && !hasMore && firstLine.length >= 12) {
        for (const candidate of echoFirstLines) {
          if (candidate.startsWith(firstLine)) {
            firstLineMatches = true;
            break;
          }
        }
      }
      if (!firstLineMatches) return undefined;
      const normalized = normalizeEchoText(item.text);
      if (!normalized) return undefined;
      if (knownQuestionEchoes.has(normalized)) {
        return { items: [] };
      }
      if (phase === "streaming" && normalized.length >= 12) {
        for (const echo of knownQuestionEchoes) {
          if (echo.startsWith(normalized)) return { items: [] };
        }
      }
      return undefined;
    },
  });

  return () => {
    removeToolTransform();
    removeEchoTransform();
    knownQuestionEchoes.clear();
    echoFirstLines.clear();
    seenCompletedStepReceipts.clear();
    maxEchoLength = 0;
  };
}
