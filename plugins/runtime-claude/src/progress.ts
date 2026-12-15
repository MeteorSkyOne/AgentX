import type { AgentGoal, AgentPlan } from "@agentx/plugin-sdk";

function asRec(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function str(rec: Record<string, unknown> | undefined, key: string): string {
  const v = rec?.[key];
  return typeof v === "string" ? v : "";
}

const GOAL_SET_PREFIX = "Goal set:";
const GOAL_CLEARED_PREFIX = "Goal cleared:";
const STOP_HOOK_FEEDBACK_TAG = "Stop hook feedback:\n";
const TASK_CREATED_RE = /Task #(\S+) created successfully/;

interface TrackedPlanTask {
  id: string;
  subject: string;
  status: "pending" | "in_progress" | "completed";
}

function normalizeStepStatus(raw: string): "pending" | "in_progress" | "completed" {
  const s = raw.trim().toLowerCase().replaceAll("-", "_");
  if (s === "completed" || s === "done") return "completed";
  if (s === "in_progress" || s === "running" || s === "active") return "in_progress";
  return "pending";
}

function extractMessageParts(payload: Record<string, unknown>): Record<string, unknown>[] {
  const msg = asRec(payload.message);
  const content = Array.isArray(msg?.content) ? msg.content : [];
  const out: Record<string, unknown>[] = [];
  for (const item of content) {
    const rec = asRec(item);
    if (rec) out.push(rec);
  }
  return out;
}

function extractMessageText(payload: Record<string, unknown>): string {
  const msg = asRec(payload.message);
  if (typeof msg?.content === "string") return msg.content;
  const parts: string[] = [];
  for (const part of extractMessageParts(payload)) {
    if (str(part, "type") === "text") {
      const t = str(part, "text");
      if (t) parts.push(t);
    }
  }
  return parts.join("\n");
}

function extractToolResultText(part: Record<string, unknown>): string {
  const c = part.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.map((item) => str(asRec(item), "text")).join("");
  }
  return "";
}

export class ClaudeProgressTracker {
  private goal: AgentGoal | null = null;
  private goalStartedAtMs: number | null = null;
  private todos: AgentPlan | null = null;
  private tasks: TrackedPlanTask[] = [];
  private readonly pendingTasks = new Map<string, TrackedPlanTask>();
  private usesTasks = false;

  track(payload: Record<string, unknown>): { goal?: AgentGoal; plan?: AgentPlan } | null {
    if (str(payload, "parent_tool_use_id")) return null;
    const type = str(payload, "type");
    let goalChanged = false;
    let planChanged = false;

    if (type === "assistant") {
      goalChanged = this.trackGoalCommand(payload);
      planChanged = this.trackToolUses(payload);
    } else if (type === "user") {
      goalChanged = this.trackGoalFeedback(payload);
      planChanged = this.trackToolResults(payload);
    }

    if (!goalChanged && !planChanged) return null;
    return {
      ...(goalChanged ? { goal: this.goalSnapshot() } : {}),
      ...(planChanged ? { plan: this.planSnapshot() } : {}),
    };
  }

  finish(): AgentGoal | undefined {
    if (this.goal?.status !== "active") return undefined;
    this.goal.status = "complete";
    this.goal.lastReason = undefined;
    return this.goalSnapshot();
  }

  private trackGoalCommand(payload: Record<string, unknown>): boolean {
    const run = asRec(payload.local_command_run);
    if (str(run, "command") !== "goal") return false;
    const text = extractMessageText(payload).trim();
    if (text.startsWith(GOAL_SET_PREFIX)) {
      const objective = str(run, "args").trim() || text.slice(GOAL_SET_PREFIX.length).trim();
      this.goal = { objective, status: "active", iterations: 0 };
      this.goalStartedAtMs = Date.now();
      return true;
    }
    if (text.startsWith(GOAL_CLEARED_PREFIX)) {
      const objective = text.slice(GOAL_CLEARED_PREFIX.length).trim();
      if (!this.goal) {
        this.goal = { objective, status: "cleared" };
      } else {
        this.goal.status = "cleared";
      }
      return true;
    }
    return false;
  }

  private trackGoalFeedback(payload: Record<string, unknown>): boolean {
    if (this.goal?.status !== "active") return false;
    if (payload.isSynthetic !== true) return false;
    const text = extractMessageText(payload);
    if (!text.startsWith(STOP_HOOK_FEEDBACK_TAG)) return false;

    const body = text.slice(STOP_HOOK_FEEDBACK_TAG.length);
    let reason = body;
    const prefix = `[${this.goal.objective}]: `;
    if (body.startsWith(prefix)) {
      reason = body.slice(prefix.length);
    } else if (body.startsWith("[")) {
      const cutIdx = body.indexOf("]: ");
      if (cutIdx >= 0) reason = body.slice(cutIdx + 3);
    }
    this.goal.iterations = (this.goal.iterations ?? 0) + 1;
    this.goal.lastReason = reason.trim();
    return true;
  }

  private trackToolUses(payload: Record<string, unknown>): boolean {
    let changed = false;
    for (const part of extractMessageParts(payload)) {
      if (str(part, "type") !== "tool_use") continue;
      const input = asRec(part.input);
      const name = str(part, "name");
      if (name === "TodoWrite") {
        const rawTodos = Array.isArray(input?.todos) ? input.todos : [];
        const steps: AgentPlan["steps"] = [];
        for (const raw of rawTodos) {
          const rec = asRec(raw);
          const step = str(rec, "content").trim();
          if (step) {
            steps.push({ step, status: normalizeStepStatus(str(rec, "status")) });
          }
        }
        this.todos = { steps };
        changed = true;
      } else if (name === "TaskCreate") {
        const id = str(part, "id");
        if (id) {
          this.pendingTasks.set(id, {
            id: "",
            subject: str(input, "subject").trim(),
            status: "pending",
          });
        }
      } else if (name === "TaskUpdate") {
        if (this.updateTask(input)) changed = true;
      }
    }
    return changed;
  }

  private trackToolResults(payload: Record<string, unknown>): boolean {
    let changed = false;
    for (const part of extractMessageParts(payload)) {
      if (str(part, "type") !== "tool_result") continue;
      const callId = str(part, "tool_use_id") || str(part, "tool_call_id") || str(part, "id");
      const task = this.pendingTasks.get(callId);
      if (!task) continue;
      this.pendingTasks.delete(callId);
      if (part.is_error === true || str(part, "status") === "error" || !task.subject) {
        continue;
      }
      const match = TASK_CREATED_RE.exec(extractToolResultText(part));
      if (match?.[1]) {
        task.id = match[1];
      }
      this.tasks.push(task);
      this.usesTasks = true;
      changed = true;
    }
    return changed;
  }

  private updateTask(input: Record<string, unknown> | undefined): boolean {
    const id = str(input, "taskId").trim().replace(/^#/, "");
    if (!id) return false;
    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx < 0) return false;
    const target = this.tasks[idx];
    if (!target) return false;

    const status = str(input, "status");
    if (status === "deleted") {
      this.tasks.splice(idx, 1);
      return true;
    }
    if (status) target.status = normalizeStepStatus(status);
    const subject = str(input, "subject").trim();
    if (subject) target.subject = subject;
    return true;
  }

  private goalSnapshot(): AgentGoal | undefined {
    if (!this.goal) return undefined;
    const copy: AgentGoal = { ...this.goal };
    if (this.goalStartedAtMs !== null) {
      copy.timeUsedSeconds = Math.max(0, Math.floor((Date.now() - this.goalStartedAtMs) / 1000));
    }
    return copy;
  }

  private planSnapshot(): AgentPlan | undefined {
    if (this.usesTasks) {
      return {
        steps: this.tasks.map((t) => ({ step: t.subject, status: t.status })),
      };
    }
    if (!this.todos) return undefined;
    return { ...this.todos, steps: this.todos.steps.map((s) => ({ ...s })) };
  }
}
