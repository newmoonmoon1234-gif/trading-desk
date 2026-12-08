// Persistent task lifecycle for the autonomous multi-agent desk
// (brief 2026-12-01, Phase 2).
//
// A task is the unit of delegated work: the Manager (or the operator
// through POST /api/manager/tasks) assigns one to a worker, the
// worker acknowledges it, reports progress, and finishes with a
// report — or fails / is blocked / is cancelled with a reason. Tasks
// live in the OperationsRoom state, so they survive across requests
// and are the source of truth the dashboard renders.
//
// Lifecycle: queued -> accepted -> in_progress -> completed | failed
// | blocked | cancelled. A blocked task can be re-queued or resumed
// (blocked -> queued | in_progress). An interrupted in_progress task
// is re-queued by recovery (in_progress -> queued, attempts counted).
// Terminal states (completed, failed, cancelled) never move again, so
// a completed task can never be re-run by accident — recovery
// re-queues only stale in_progress tasks, and only by creating a new
// attempt on the same record.
//
// Tasks never authorize anything: they are analysis, validation, and
// discussion only. No task type scans on demand, changes settings,
// or executes a transaction.

export const TASK_TYPES = [
  "monitor.analyze_arbitrage",
  "monitor.analyze_morpho",
  "monitor.analyze_liquidations",
  "monitor.compare_strategies",
  "monitor.refresh",
  "executor.validate_candidates",
  "workers.discuss"
];

export const TASK_ASSIGNEES = ["monitor", "executor", "workers"];

export const TASK_STATUSES = [
  "queued",
  "accepted",
  "in_progress",
  "blocked",
  "completed",
  "failed",
  "cancelled"
];

export const TASK_TERMINAL_STATUSES = ["completed", "failed", "cancelled"];

export const TASK_PRIORITIES = ["low", "normal", "high"];

// The wallet normalizer lives in wallet-accounts.js (one canonical
// address check); tasks re-export it so task records and room
// messages scope follow-ups to exactly the wallet that asked.
import { normalizeWalletAddress } from "./wallet-accounts.js";
export const normalizeWallet = normalizeWalletAddress;

// The room keeps at most this many tasks; older terminal tasks drop
// off the end first (see OperationsRoom.createTask).
export const TASK_MAX = 100;

// Recovery (Phase 4): an in_progress task with no update for this
// long is presumed interrupted (deploy, crash, timeout) and is
// re-queued. A task that has been attempted this many times and is
// still interrupted is failed, not retried forever.
export const TASK_STALE_MS = 5 * 60 * 1000;
export const TASK_MAX_ATTEMPTS = 3;

const ALLOWED_TRANSITIONS = {
  queued: ["accepted", "in_progress", "blocked", "cancelled"],
  accepted: ["in_progress", "blocked", "cancelled"],
  // in_progress -> queued is the recovery path only (an interrupted
  // task is re-queued, never silently re-run in place).
  in_progress: ["completed", "failed", "blocked", "cancelled", "queued"],
  blocked: ["queued", "in_progress", "cancelled"],
  completed: [],
  failed: [],
  cancelled: []
};

export function isTerminalStatus(status) {
  return TASK_TERMINAL_STATUSES.includes(status);
}

/** True when an in_progress task has had no update for TASK_STALE_MS. */
export function isTaskStale(task, nowMs = Date.now()) {
  if (task?.status !== "in_progress") return false;
  const updated = Date.parse(task.updatedAt || task.createdAt || "");
  return Number.isFinite(updated) && nowMs - updated > TASK_STALE_MS;
}

/** Assignee implied by the task type (workers.discuss goes to both). */
export function assigneeForTaskType(type) {
  if (String(type || "").startsWith("monitor.")) return "monitor";
  if (String(type || "").startsWith("executor.")) return "executor";
  if (String(type || "") === "workers.discuss") return "workers";
  return null;
}

export function createTaskRecord(input) {
  const type = String(input?.type || "");
  if (!TASK_TYPES.includes(type)) throw new Error(`Unknown task type "${type}"`);
  const assignedTo = String(input?.assignedTo || assigneeForTaskType(type) || "");
  if (!TASK_ASSIGNEES.includes(assignedTo)) throw new Error(`Unknown task assignee "${assignedTo}"`);
  const priority = TASK_PRIORITIES.includes(input?.priority) ? input.priority : "normal";
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    type,
    assignedTo,
    assignedBy: String(input?.assignedBy || "manager").slice(0, 50),
    // The wallet that asked for the work (chat or operator create),
    // so the Manager can report back to exactly that wallet when
    // the task finishes. Null when the task was created without a
    // requesting wallet (system/scheduled work).
    requestedBy: normalizeWallet(input?.requestedBy),
    objective: String(input?.objective || type).slice(0, 500),
    strategy: input?.strategy == null ? null : String(input.strategy).slice(0, 50),
    priority,
    status: "queued",
    progress: [],
    findings: null,
    report: null,
    failureReason: null,
    attempts: 0,
    // G2 — a task that is one step of a plan carries the plan and
    // step ids, so the scheduler can advance the plan when the step
    // finishes. Null for standalone tasks.
    planId: input?.planId ? String(input.planId).slice(0, 80) : null,
    planStepId: input?.planStepId ? String(input.planStepId).slice(0, 80) : null,
    createdAt: now,
    updatedAt: now
  };
}

// --- Plans (G2) --------------------------------------------------------
// A plan is a parent record for multi-step work: ordered steps, each
// a task type + objective + dependsOn, chained so a step only starts
// when its dependencies completed. The Manager creates a plan when
// the operator asks for multi-step work ("work on arbitrage" ->
// analyze, then validate, then compare) instead of firing one
// isolated analysis. Steps are the same task lifecycle as standalone
// tasks; the plan itself only derives status from its steps and
// reports the outcome once, via the follow-up path.
//
// Plan steps are analysis / validation / refresh only — a
// workers.discuss step would never run in the scheduled processor
// (discussions run in the background of the chat that created them),
// so it is rejected here. Plans never authorize anything: like
// tasks, they are analysis, validation, and discussion only.

export const PLAN_STATUSES = [
  "queued",
  "in_progress",
  "completed",
  "failed",
  "blocked",
  "cancelled"
];

export const PLAN_MAX = 50;

// Task types a plan step may use (everything the scheduled
// processor can run — no workers.discuss).
export const PLAN_STEP_TYPES = TASK_TYPES.filter((t) => t !== "workers.discuss");

export function createPlanRecord(input) {
  const steps = Array.isArray(input?.steps) ? input.steps : [];
  if (steps.length === 0) throw new Error("A plan needs at least one step");
  if (steps.length > 10) throw new Error("A plan has at most 10 steps");
  const ids = new Set();
  for (const step of steps) {
    if (!step?.id || typeof step.id !== "string") throw new Error("Every plan step needs an id");
    if (ids.has(step.id)) throw new Error(`Duplicate plan step id "${step.id}"`);
    ids.add(step.id);
    if (!PLAN_STEP_TYPES.includes(step.type)) throw new Error(`Task type "${step.type}" cannot be a plan step`);
    for (const dep of Array.isArray(step.dependsOn) ? step.dependsOn : []) {
      if (!ids.has(dep) && !steps.some((s) => s?.id === dep)) throw new Error(`Plan step "${step.id}" depends on unknown step "${dep}"`);
    }
  }
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    title: String(input?.title || input?.objective || "Plan").slice(0, 200),
    objective: String(input?.objective || input?.title || "Plan").slice(0, 500),
    requestedBy: normalizeWallet(input?.requestedBy),
    status: "queued",
    steps: steps.map((step) => ({
      id: step.id,
      type: step.type,
      objective: String(step.objective || step.type).slice(0, 500),
      dependsOn: [...(Array.isArray(step.dependsOn) ? step.dependsOn : [])],
      taskId: null,
      status: "queued",
      blockedReason: null
    })),
    // Set when the plan's outcome follow-up was posted, so the
    // Manager reports a finished plan exactly once.
    reportedAt: null,
    createdAt: now,
    updatedAt: now
  };
}

/** Derive a plan's status from its steps' statuses. */
export function planStatusForSteps(steps) {
  const list = Array.isArray(steps) ? steps : [];
  if (list.length === 0) return "queued";
  const running = list.some((s) => s.status === "queued" || s.status === "in_progress");
  if (list.every((s) => s.status === "completed")) return "completed";
  if (!running && list.some((s) => s.status === "failed")) return "failed";
  if (!running && list.some((s) => s.status === "cancelled")) return "cancelled";
  if (!running && list.some((s) => s.status === "blocked")) return "blocked";
  if (list.some((s) => s.status === "in_progress" || s.status === "completed")) return "in_progress";
  return "queued";
}

/** Steps with no task yet whose dependencies all completed. A step
 * that already started, failed, or was blocked is never ready. */
export function readyPlanSteps(plan) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const byId = new Map(steps.map((s) => [s.id, s]));
  return steps.filter((s) => !s.taskId && s.status === "queued" && (s.dependsOn || []).every((dep) => byId.get(dep)?.status === "completed"));
}

/** Steps with no task yet whose dependency failed, was blocked, or was cancelled. */
export function blockedPlanSteps(plan) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const byId = new Map(steps.map((s) => [s.id, s]));
  return steps.filter((s) => !s.taskId && s.status === "queued" && (s.dependsOn || []).some((dep) => ["failed", "blocked", "cancelled"].includes(byId.get(dep)?.status)));
}

// --- Decomposition (G2) ------------------------------------------------
// Deterministic: the Manager turns a multi-step request into a plan
// from the same keyword sets the single-task triggers use, so the
// decomposition is testable and never invents a step. A request
// becomes a plan when it names at least one strategy AND asks for
// work on it, a comparison, or names two or more strategies —
// "work on arbitrage" -> analyze, validate, compare; "check
// arbitrage opportunities" stays a single task (no plan). Steps run
// in order: one analyze step per named strategy (in parallel), then
// Executor validation when arbitrage or liquidations are involved,
// then a strategy comparison as the final step.

const PLAN_STRATEGIES = [
  { key: "arbitrage", type: "monitor.analyze_arbitrage", strategy: "dex_arbitrage", label: "Analyze arbitrage opportunities", re: /\b(arbitrage|arb opportunit)/i },
  { key: "morpho", type: "monitor.analyze_morpho", strategy: "morpho_lending", label: "Analyze Morpho lending markets", re: /\b(morpho|lending)/i },
  { key: "liquidations", type: "monitor.analyze_liquidations", strategy: "aave_liquidation", label: "Analyze liquidation candidates", re: /\b(liquidat|borrower|health factor)/i }
];

const PLAN_WORK_RE = /\b(work on|look into|dig into|focus on|investigate|figure out)\b/i;
const PLAN_COMPARE_RE = /\b(compare|best|priorit\w*|which)\b[^.!?]{0,80}\bstrateg/i;
const PLAN_VALIDATE_RE = /\bvalidat\w*\b[^.!?]{0,80}\b(candidate|proposal|opportunit)/i;

/**
 * Turn a user request into a plan template ({ title, steps }) or
 * null when the request is single-step work. Steps carry
 * { type, objective, strategy, dependsOn } with step ids
 * "step-1", "step-2", ... in order.
 */
export function decomposeRequestToPlan(text) {
  const input = String(text || "");
  const mentioned = PLAN_STRATEGIES.filter((s) => s.re.test(input));
  if (mentioned.length === 0) return null;
  const wantsWork = PLAN_WORK_RE.test(input);
  const wantsCompare = PLAN_COMPARE_RE.test(input);
  const wantsValidate = PLAN_VALIDATE_RE.test(input);
  if (!wantsWork && !wantsCompare && mentioned.length < 2) return null;
  const steps = [];
  const analyzeIds = [];
  const analyzeIdByKey = new Map();
  for (const s of mentioned) {
    const id = `step-${steps.length + 1}`;
    analyzeIds.push(id);
    analyzeIdByKey.set(s.key, id);
    steps.push({ id, type: s.type, objective: s.label, strategy: s.strategy, dependsOn: [] });
  }
  const needsValidation = wantsValidate || mentioned.some((s) => s.key === "arbitrage" || s.key === "liquidations");
  let validateId = null;
  if (needsValidation) {
    validateId = `step-${steps.length + 1}`;
    const deps = ["arbitrage", "liquidations"]
      .filter((key) => analyzeIdByKey.has(key))
      .map((key) => analyzeIdByKey.get(key));
    steps.push({
      id: validateId,
      type: "executor.validate_candidates",
      objective: "Validate the candidates the analysis found",
      strategy: null,
      dependsOn: deps.length ? deps : analyzeIds
    });
  }
  // The plan ends with a comparison whenever there is more than
  // one step, the operator asked to compare, or the operator asked
  // the Manager to work on a strategy: the Manager weighs what the
  // steps found and reports the best next step.
  if (steps.length >= 2 || wantsCompare || wantsWork) {
    steps.push({
      id: `step-${steps.length + 1}`,
      type: "monitor.compare_strategies",
      objective: "Compare the strategies and report the best next step",
      strategy: null,
      dependsOn: steps.map((s) => s.id)
    });
  }
  if (steps.length < 2) return null;
  const title = `Work on ${mentioned.map((s) => s.key).join(" + ")}`;
  return { title, steps };
}

/**
 * Apply a status / progress / findings update to a task record.
 * Status moves are checked against ALLOWED_TRANSITIONS; anything
 * else throws and the record is left untouched. Entering
 * in_progress counts an attempt (idempotency: a recovery re-queue
 * bumps attempts, so a task is never silently retried forever).
 */
export function applyTaskUpdate(task, patch) {
  const next = { ...task };
  if (patch?.status != null) {
    const status = String(patch.status);
    if (!TASK_STATUSES.includes(status)) throw new Error(`Unknown task status "${status}"`);
    if (!ALLOWED_TRANSITIONS[task.status].includes(status)) {
      throw new Error(`Task ${task.id} cannot move from ${task.status} to ${status}`);
    }
    next.status = status;
    if (status === "in_progress") next.attempts = (Number(task.attempts) || 0) + 1;
  }
  if (typeof patch?.progress === "string" && patch.progress.trim()) {
    next.progress = [
      ...(Array.isArray(task.progress) ? task.progress : []),
      { at: new Date().toISOString(), text: patch.progress.trim().slice(0, 500) }
    ].slice(-20);
  }
  if (patch?.findings !== undefined) next.findings = patch.findings;
  if (patch?.report != null) next.report = String(patch.report).slice(0, 2000);
  if (patch?.failureReason != null) next.failureReason = String(patch.failureReason).slice(0, 500);
  next.updatedAt = new Date().toISOString();
  return next;
}
