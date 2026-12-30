/**
 * Flow runner.
 *
 * The single entry point `dispatchInboundToFlows` is called by the
 * WhatsApp webhook on every inbound message *for an account that has
 * opted into the Flows beta*. It decides whether the message belongs
 * to an active conversation flow (advance it) or matches the entry
 * trigger of an active flow (start a new run) — and reports back to
 * the webhook so the webhook knows whether to also fire automations.
 *
 * Architecture in a sentence: the runner walks the customer through
 * a DB-stored node graph, suspending only at nodes that need
 * customer input. Each tap or text reply wakes it back up.
 *
 * What lives here vs elsewhere:
 *   - Pure decision logic (which button matched, where to advance to,
 *     when to fallback) — here.
 *   - DB shape (table reads/writes) — here.
 *   - Meta API calls — `meta-send.ts` (engineSendInteractive*).
 *   - Policy resolution (reprompt vs handoff vs end) — `fallback.ts`.
 *   - Type definitions — `types.ts`.
 *
 * Concurrency model:
 *   - Idempotency on `meta_message_id`: the runner refuses to advance
 *     an active run twice for the same Meta message — protects against
 *     Meta's retries.
 *   - Optimistic UPDATE with `current_node_key` precondition: two
 *     simultaneous taps for the same run collide at the DB layer; the
 *     second is a no-op.
 *   - Partial unique index `idx_one_active_run_per_contact`: two
 *     simultaneous starts for the same contact collide; the second
 *     INSERT raises 23505 and the runner catches & exits.
 */

import { supabaseAdmin } from "./admin-client";
import {
  engineSendInteractiveButtons,
  engineSendInteractiveList,
  engineSendMedia,
  engineSendText,
} from "./meta-send";
import { decideFallback, resolveFallbackPolicy } from "./fallback";
import {
  isWithinBusinessHours,
  fillBusinessHoursPlaceholders,
  nextOpeningPhrase,
} from "./business-hours";
import { isRecentLineTransfer } from "@/lib/line-transfer-inbound";
import { hasRecentHumanReply, hasRecentOutgoingMessage } from "@/lib/conversations/human-activity";
import { matchMenuTextChoice, withNumberedOptions } from "./menu-text";
import { addContactTagAndDispatch } from "@/lib/contacts/tag-events";
import { removeContactTag } from "@/lib/contacts/tag-write";
import { loadAiConfig } from "@/lib/ai/config";
import { classifyFirstInboundContext } from "@/lib/ai/classify-first-inbound";
import { buildConversationContext } from "@/lib/ai/context";
import { transcribeInboundAudio, type InboundAudioRef } from "@/lib/ai/inbound-audio";
import { extractWithReply, type ExtractResult } from "@/lib/ai/generate";
import { AiError } from "@/lib/ai/types";
import type { ExtractionField } from "@/lib/ai/schema";
import { logAiUsage } from "@/lib/ai/usage";
import { loadCustomerMemory } from "@/lib/ai/learning/memory";
import { loadLearnedRules } from "@/lib/ai/learning/rules";
import { handoffClosingText, runAutoReplyForPendingBurst, saveHeldPhone } from "@/lib/ai/auto-reply";
import { writeHandoffBrief } from "@/lib/ai/handoff-brief";
import {
  askPhoneBeforeHandoff,
  contactNeedsPhone,
  loadContactPhoneState,
  noPhoneGiveUpTextFor,
  parseAwaitingPhone,
  phoneStateOf,
  socialClosingTextFor,
  socialPhoneNote,
  type HeldHandoffOptions,
} from "@/lib/ai/awaiting-phone";
import { atenderReclamoVigente } from "@/lib/ai/reclamo";
import {
  lastBusinessMessageIs,
  runDebounced,
  summarizePendingBurst,
  type BurstScope,
} from "@/lib/ai/debounce";
import { isAiKeyPaused, isAiOutOfServiceError } from "@/lib/ai/availability";
import { notifyAdminsAiUnavailable } from "@/lib/ai/availability-notify";
import { NOTA_TRASPASO } from "@/lib/modo-prueba/estado";
import { esConversacionPrueba, registrarNotaPrueba } from "@/lib/modo-prueba/servidor";
import { attentionFields } from "@/lib/conversations/attention";
import { canAssignAgentToConversation } from "@/lib/conversations/assignee-guard";
import { asesorReal } from "@/lib/conversations/perfil-sin-numero";
import { conservarNotasDerivacion, esNumeroExtranjero, programarDerivacionAuto } from "@/lib/derivacion-auto";
import { isAcknowledgement } from "@/lib/line-transfer-outbound";
import {
  ahoraFinde,
  iniciarFindeSiToca,
  responderFindeSiToca,
  type AvisoPeru,
  type FindeDeps,
} from "@/lib/finde-llamada/bot";
import { clasificadorOpenAi, verificadorPeruOpenAi } from "@/lib/derivacion-clasificar";
import {
  type CollectAiNodeConfig,
  type CollectInputNodeConfig,
  type ConditionNodeConfig,
  type DispatchInboundInput,
  type DispatchInboundResult,
  type FlowNodeRow,
  type FlowRow,
  type FlowRunRow,
  type ParsedInbound,
  type SendButtonsNodeConfig,
  type SendListNodeConfig,
  type SendMediaNodeConfig,
  type SendMessageNodeConfig,
  type SetTagNodeConfig,
  type StartNodeConfig,
  type KeywordTriggerConfig,
  type TextRoute,
} from "./types";

// ============================================================
// Pure helpers — extracted so engine.test.ts can exercise them
// without a Supabase / Meta mock.
// ============================================================

/**
 * Given a node + the customer's reply_id, return the next_node_key
 * to advance to, or `null` if no option matches.
 */
export function matchReplyId(
  node: { node_type: string; config: Record<string, unknown> },
  reply_id: string,
): string | null {
  if (node.node_type === "send_buttons") {
    const cfg = node.config as unknown as SendButtonsNodeConfig;
    const hit = cfg.buttons?.find((b) => b.reply_id === reply_id);
    return hit?.next_node_key ?? null;
  }
  if (node.node_type === "send_list") {
    const cfg = node.config as unknown as SendListNodeConfig;
    for (const section of cfg.sections ?? []) {
      const hit = section.rows?.find((r) => r.reply_id === reply_id);
      if (hit) return hit.next_node_key;
    }
    return null;
  }
  return null;
}

/** Escape regex metacharacters in a literal string before embedding it
 *  in a RegExp — needles come from user-configured keywords, not from
 *  a fixed literal set, so this can't assume they're regex-safe. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Strips combining diacritics after NFD decomposition — "cotización"
 *  and "cotizacion" (customers routinely drop accents on a phone
 *  keyboard) compare equal. Applied on both sides of every keyword
 *  match below regardless of match_type, never for `case_sensitive`
 *  configs (an exact/case-sensitive match should stay exact). */
function foldDiacritics(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/**
 * Case-insensitive contains/exact/word match against a list of
 * keywords. Used by the trigger evaluator. Stable enough that the v3
 * builder UI can preview matches by passing canned strings.
 *
 * `match_type: "word"` sits between "exact" (the whole message, and
 * nothing else, must equal the keyword) and "contains" (the keyword
 * anywhere, even mid-word — "menudo" would match "menu"): it matches
 * the keyword as a whole word, bounded by non-letter/digit characters
 * or the start/end of the message. Added for `reentry_keywords`
 * ("menú") — real customer phrasing like "quiero el menú" or
 * "muéstrame el menú" needs to match, which "exact" misses entirely
 * and "contains" would over-match on (e.g. inside an unrelated longer
 * word).
 */
/** See the `returning_message` branch of `findEntryFlow` below — a
 *  message containing any of these skips restarting the flow instead
 *  of re-showing the full menu to someone who just said they're done. */
const RETURNING_MESSAGE_SKIP_KEYWORDS = [
  "ya no necesito",
  "no necesito nada",
  "no necesito mas",
  "nada mas gracias",
  "listo gracias",
  "ya no gracias",
  "no hace falta",
  "esta bien gracias",
  "eso es todo",
  "eso seria todo",
  "no era nada",
];

/** A free-text message containing any of these (whole-word match,
 *  accent/case-insensitive) is an explicit request for a person — see
 *  handOffOnHumanRequest. Checked before any flow logic, so typing
 *  "humano" never restarts the welcome menu (or the "solo atendemos
 *  Perú" notice) on a customer who is just asking for an advisor. */
const HUMAN_REQUEST_KEYWORDS = [
  "humano",
  "asesor",
  "asesora",
  "agente",
  "operador",
  "operadora",
  "una persona",
  "persona real",
  "hablar con alguien",
];

export function matchesKeywordTrigger(
  text: string,
  cfg: KeywordTriggerConfig,
): boolean {
  if (!text || !cfg.keywords?.length) return false;
  const matchType = cfg.match_type ?? "contains";
  const haystack = cfg.case_sensitive
    ? text
    : foldDiacritics(text.toLowerCase());
  for (const raw of cfg.keywords) {
    if (!raw) continue;
    const needle = cfg.case_sensitive
      ? raw
      : foldDiacritics(raw.toLowerCase());
    if (matchType === "exact") {
      if (haystack === needle) return true;
    } else if (matchType === "word") {
      const re = new RegExp(
        `(?:^|[^\\p{L}\\p{N}])${escapeRegExp(needle)}(?:[^\\p{L}\\p{N}]|$)`,
        "u",
      );
      if (re.test(haystack)) return true;
    } else if (haystack.includes(needle)) {
      return true;
    }
  }
  return false;
}

/**
 * First `text_routes` entry (see TextRoute, types.ts) whose keywords
 * match, or null when there are no routes or none match. Checked in
 * array order so an account can list a more specific route (e.g. an
 * exact "precio catálogo" phrase) before a broader fallback one.
 */
function matchTextRoute(
  routes: TextRoute[] | undefined,
  text: string,
): TextRoute | null {
  if (!routes?.length) return null;
  for (const route of routes) {
    if (!route.node_key || !route.keywords?.length) continue;
    if (
      matchesKeywordTrigger(text, {
        keywords: route.keywords,
        match_type: route.match_type ?? "contains",
      })
    ) {
      return route;
    }
  }
  return null;
}

/** Nodes that advance to a next_node_key without waiting for input. */
export function isAutoAdvancing(node_type: string): boolean {
  return (
    node_type === "start" ||
    node_type === "send_message" ||
    node_type === "send_media" ||
    node_type === "condition" ||
    node_type === "set_tag"
  );
}

/** Nodes that send a prompt and suspend awaiting a customer reply. */
export function isSuspending(node_type: string): boolean {
  return (
    node_type === "send_buttons" ||
    node_type === "send_list" ||
    node_type === "collect_input" ||
    node_type === "collect_ai"
  );
}

/**
 * Enforces `CollectInputNodeConfig.validation` — see that field's own
 * doc comment (types.ts) for the full contract. Pure so it's trivially
 * unit-testable without a DB.
 *
 * `"phone"`: a WhatsApp contact whose display shows only a username
 * (WhatsApp's own username feature, not this codebase's) never exposes
 * a real phone number in the webhook payload — this is what lets a
 * node ask for a callback number and actually validate the answer,
 * instead of accepting whatever text comes back. Peru mobile numbers:
 * exactly 9 digits once spaces are stripped ("987654321" or
 * "987 654 321") — no country code, no dashes.
 *
 * `"regex"` with a malformed pattern fails OPEN (accepts the value)
 * rather than blocking every reply on this node over one bad
 * author-configured regex — same "don't let a config mistake take
 * down the flow" convention as e.g. `evaluateConditionPredicate`.
 */
export function isValidCollectInputValue(
  validation: CollectInputNodeConfig["validation"],
  value: string,
  regex?: string,
): boolean {
  switch (validation) {
    case "phone":
      return /^\d{9}$/.test(value.replace(/\s+/g, ""));
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
    case "regex":
      if (!regex) return true;
      try {
        return new RegExp(regex).test(value);
      } catch {
        return true;
      }
    case "any":
    default:
      return true;
  }
}

/** Defaults for CollectInputNodeConfig.validation_error_text, keyed by
 *  `validation` type, when a node doesn't configure its own wording.
 *  See isValidCollectInputValue's doc comment for the exact rules
 *  each one is re-asking for. */
const DEFAULT_PHONE_VALIDATION_ERROR_TEXT =
  "Ese número no parece válido. ¿Podrías escribirlo nuevamente? Debe tener 9 dígitos, por ejemplo: 987654321.";
const DEFAULT_EMAIL_VALIDATION_ERROR_TEXT =
  "Ese correo no parece válido. ¿Podrías escribirlo nuevamente?";
const DEFAULT_REGEX_VALIDATION_ERROR_TEXT =
  "Ese dato no tiene el formato que necesitamos. ¿Podrías escribirlo nuevamente?";

/** Resolve the reprompt text for a collect_input node whose last reply
 *  failed `validation` — the node's own `validation_error_text` when
 *  configured, else the built-in default for its `validation` type. */
function collectInputValidationErrorText(
  cfg: CollectInputNodeConfig,
): string {
  if (cfg.validation_error_text?.trim()) return cfg.validation_error_text.trim();
  switch (cfg.validation) {
    case "phone":
      return DEFAULT_PHONE_VALIDATION_ERROR_TEXT;
    case "email":
      return DEFAULT_EMAIL_VALIDATION_ERROR_TEXT;
    case "regex":
      return DEFAULT_REGEX_VALIDATION_ERROR_TEXT;
    default:
      // "any"/unset never fails validation — this is never reached in
      // practice, but falls back to the normal prompt rather than an
      // empty string if it somehow is.
      return cfg.prompt_text;
  }
}

/**
 * Map a WhatsApp template quick-reply button's display text to the
 * fixed action it should take — hardcoded to b1_no_respuesta's two
 * known buttons, not a general per-template config (see the design
 * discussion that landed this: one template, two buttons, narrow
 * scope on purpose). `null` for any other button text — the webhook
 * caller leaves those untouched rather than guessing.
 */
export function resolveTemplateButtonAction(
  buttonText: string,
): { action: "start_quote" } | { action: "close" } | null {
  const normalized = buttonText.trim().toLowerCase();
  if (normalized === "sí, quiero info" || normalized === "si, quiero info") {
    return { action: "start_quote" };
  }
  if (normalized === "ya no me interesa") {
    return { action: "close" };
  }
  return null;
}

/** Nodes that end the run. */
export function isTerminal(node_type: string): boolean {
  return node_type === "handoff" || node_type === "end";
}

/**
 * Gate on every entry-trigger match (keyword, first_inbound_message,
 * returning_message alike): a flow must never start over a
 * conversation a human has actually CLAIMED (`assigned_agent_id` set).
 *
 * `status === 'pending'` alone does NOT block eligibility — a prior
 * handoff (flow-side or the AI assistant's own) that nobody has picked
 * up yet must not leave the customer stranded with neither a bot nor a
 * human answering. Only a real assignment silences the bot; mirrors
 * the same relaxation on the AI auto-reply side (see the
 * `ai_autoreply_disabled` handling in dispatchInboundToAiReply,
 * lib/ai/auto-reply.ts) so both systems agree on when a conversation
 * is genuinely "owned" by a human. `status` is still meaningful to
 * agents in the inbox UI (a manual triage label) — this just stops
 * treating it as an automation gate.
 *
 * `null` input (conversation lookup failed/missing) defaults to
 * eligible. This mirrors the rest of this file's convention for DB
 * read failures on guard checks (e.g. `loadActiveRunForContact`,
 * `findEntryFlow` itself) — fail toward the flow still running rather
 * than silently going mute for every trigger type on a transient
 * error. The conversation row is expected to already exist by the
 * time the webhook reaches flow dispatch, so a `null` here signals an
 * infra hiccup, not a real "no conversation" state.
 */
export function isConversationBotEligible(
  conversation: { assigned_agent_id: string | null } | null,
): boolean {
  if (!conversation) return true;
  return conversation.assigned_agent_id === null;
}

/**
 * Evaluate a `condition` node's predicate against the current run
 * state. Exported pure for unit testing — the engine wraps it with a
 * DB lookup for `tag` / `contact_field` subjects.
 */
export function evaluateConditionPredicate(args: {
  operator: ConditionNodeConfig["operator"];
  /**
   * Resolved value of the subject. `undefined` means the subject is
   * absent (no var with that key / no such tag / contact field is
   * null). Pure function: caller does the DB lookup.
   */
  subjectValue: string | undefined;
  /** The configured comparison value, when applicable. */
  configValue: string | undefined;
}): boolean {
  switch (args.operator) {
    case "present":
      return args.subjectValue !== undefined && args.subjectValue !== "";
    case "absent":
      return args.subjectValue === undefined || args.subjectValue === "";
    case "equals":
      if (args.subjectValue === undefined) return false;
      return args.subjectValue === (args.configValue ?? "");
    case "contains":
      if (args.subjectValue === undefined) return false;
      return args.subjectValue.includes(args.configValue ?? "");
    case "starts_with":
      if (args.subjectValue === undefined) return false;
      return args.subjectValue.startsWith(args.configValue ?? "");
  }
}

/** Why a `collect_ai` node exited toward a handoff instead of `next_node_key`. */
export type CollectAiHandoffReason =
  | "provider_error"
  | "model_handoff"
  | "max_turns_exhausted"
  | "empty_reply"
  /** The model kept asking the very same question (see
   *  COLLECT_AI_LAST_QUESTION_VAR) — the customer isn't answering it. */
  | "repeated_question"
  /** The customer is not a potential buyer (job seeker, supplier, spam,
   *  other topic): courtesy line + handoff, so the derivation
   *  (lib/derivacion-auto.ts) classifies it and routes it to ATC. */
  | "not_lead";

export type CollectAiOutcome =
  | { kind: "handoff"; reason: CollectAiHandoffReason; message?: string }
  | { kind: "complete"; message: string }
  | { kind: "continue"; message: string };

/** True iff every `required` field already has a non-blank string value in `vars`. */
export function collectAiRequiredFieldsPresent(
  fields: ExtractionField[],
  vars: Record<string, unknown>,
): boolean {
  return fields
    .filter((f) => f.required)
    .every((f) => typeof vars[f.key] === "string" && (vars[f.key] as string).trim().length > 0);
}

/**
 * Pure decision for one `collect_ai` turn — no I/O. The caller has
 * already (a) run `extractWithReply` (or gotten `null` on a provider
 * failure) and (b) merged any extracted fields into `vars` and bumped
 * `turnCount`. This just decides what happens next:
 *
 *   - `result === null` (network/timeout/invalid-key/malformed
 *     extraction) → handoff. Never leave the customer waiting on a
 *     failed call.
 *   - The model set `handoff: true` → handoff, forwarding its
 *     `reply_text` as a courtesy message when it gave one.
 *   - `done: true` AND every required field is actually present in
 *     `vars` → complete. (The `vars` check is authoritative, not the
 *     model's self-report alone — a model that says `done` without
 *     having filled every required field doesn't get to end the
 *     loop.)
 *   - `turnCount >= maxTurns` without completing → handoff
 *     (exhausted); this is checked AFTER the just-spent turn, so the
 *     node gets exactly `maxTurns` model calls, not `maxTurns + 1`.
 *   - An empty `reply_text` when not done → handoff. Mirrors
 *     `dispatchInboundToAiReply`'s `if (handoff || !text)` rule: an
 *     unusable reply is treated as an implicit handoff rather than
 *     leaving the customer with silence or an invented canned line.
 *   - Otherwise → continue, asking `reply_text` and staying suspended
 *     on this node.
 */
export function decideCollectAiOutcome(args: {
  result: ExtractResult | null;
  fields: ExtractionField[];
  /** `run.vars` AFTER the caller has already merged this turn's extraction. */
  vars: Record<string, unknown>;
  /** `run.ai_turn_count` AFTER the caller has already incremented it for this call. */
  turnCount: number;
  maxTurns: number;
}): CollectAiOutcome {
  const { result, fields, vars, turnCount, maxTurns } = args;

  if (!result) {
    return { kind: "handoff", reason: "provider_error" };
  }
  if (result.handoff) {
    return {
      kind: "handoff",
      reason: "model_handoff",
      message: result.replyText.trim() || undefined,
    };
  }
  if (result.notLead) {
    return {
      kind: "handoff",
      reason: "not_lead",
      message: result.replyText.trim() || undefined,
    };
  }
  if (result.done && collectAiRequiredFieldsPresent(fields, vars)) {
    return { kind: "complete", message: result.replyText.trim() };
  }
  if (turnCount >= maxTurns) {
    // Out of questions but the required data is in: finish normally
    // (no closing from the model — its text here is one more question).
    if (collectAiRequiredFieldsPresent(fields, vars)) return { kind: "complete", message: "" };
    return { kind: "handoff", reason: "max_turns_exhausted" };
  }
  if (!result.replyText.trim()) {
    return { kind: "handoff", reason: "empty_reply" };
  }
  return { kind: "continue", message: result.replyText.trim() };
}

// ============================================================
// DB I/O — wrapped in tiny helpers so the dispatch flow stays
// readable. Errors surface as thrown — the entry point catches.
// ============================================================

type AdminClient = ReturnType<typeof supabaseAdmin>;

async function loadActiveRunForContact(
  db: AdminClient,
  accountId: string,
  contactId: string,
): Promise<FlowRunRow | null> {
  // The partial unique index `idx_one_active_run_per_contact` was
  // rebuilt in migration 017 over `(account_id, contact_id)` — so
  // "two active runs for one contact in one account" is impossible
  // by design. But a future migration glitch or manual SQL could
  // create one, and .maybeSingle() throws on >1 row — which would
  // kill dispatch for that contact's webhook entirely. .limit(1) is
  // forgiving: pick the newest, let the cron sweep clean up the
  // stale one.
  const { data, error } = await db
    .from("flow_runs")
    .select("*")
    .eq("account_id", accountId)
    .eq("contact_id", contactId)
    .eq("status", "active")
    .order("started_at", { ascending: false })
    .limit(1);
  if (error) {
    console.error("[flows] loadActiveRunForContact error:", error.message);
    return null;
  }
  const rows = (data as FlowRunRow[] | null) ?? [];
  return rows[0] ?? null;
}

async function loadFlow(
  db: AdminClient,
  flowId: string,
): Promise<FlowRow | null> {
  const { data, error } = await db
    .from("flows")
    .select("*")
    .eq("id", flowId)
    .maybeSingle();
  if (error) {
    console.error("[flows] loadFlow error:", error.message);
    return null;
  }
  return (data as FlowRow | null) ?? null;
}

/**
 * Load every node of a flow in one round trip and key them by
 * `node_key`. The advance loop is then in-memory — a 5-node
 * auto-advancing chain costs one SELECT, not five.
 *
 * Returns an empty map on error so the caller can still dispatch
 * cleanly (every subsequent .get() returns undefined → the run
 * fails with node_not_found, same as the old per-node lookup).
 */
async function loadAllNodes(
  db: AdminClient,
  flowId: string,
): Promise<Map<string, FlowNodeRow>> {
  const { data, error } = await db
    .from("flow_nodes")
    .select("*")
    .eq("flow_id", flowId);
  if (error) {
    console.error("[flows] loadAllNodes error:", error.message);
    return new Map();
  }
  const map = new Map<string, FlowNodeRow>();
  for (const row of (data ?? []) as FlowNodeRow[]) {
    map.set(row.node_key, row);
  }
  return map;
}

async function logEvent(
  db: AdminClient,
  flowRunId: string,
  event_type:
    | "started"
    | "node_entered"
    | "message_sent"
    | "reply_received"
    | "fallback_fired"
    | "handoff"
    | "timeout"
    | "error"
    | "completed",
  node_key: string | null,
  payload: Record<string, unknown> = {},
): Promise<void> {
  const { error } = await db.from("flow_run_events").insert({
    flow_run_id: flowRunId,
    event_type,
    node_key,
    payload,
  });
  if (error) {
    // Logging failure is non-fatal — surface but don't throw.
    console.error("[flows] logEvent error:", error.message);
  }
}

/**
 * Cheap PRE-check — has a `reply_received` event with this Meta
 * message_id already been recorded for any of the contact's flow
 * runs? Cheap in the sense that it avoids loading nodes / touching the
 * run at all for the common case (a Meta retry arriving well after the
 * original was already fully processed). NOT the authoritative guard
 * against a genuine race — two deliveries close enough in time can
 * both read "not found" here before either has written; see
 * `claimReplyReceived` (called unconditionally right after this, from
 * `handleReplyForActiveRun`) for the actual atomic claim that closes
 * that window.
 *
 * Implementation note: scoped to runs belonging to this user/contact
 * so the lookup is cheap (the index on flow_run_events(flow_run_id,
 * event_type) plus the small set of runs per contact).
 */
async function isDuplicateInbound(
  db: AdminClient,
  accountId: string,
  contactId: string,
  metaMessageId: string,
): Promise<boolean> {
  // Fetch ALL run ids for this contact in this account (active +
  // historical). Bounded by how many flows the customer has been
  // through — small.
  const { data: runs } = await db
    .from("flow_runs")
    .select("id")
    .eq("account_id", accountId)
    .eq("contact_id", contactId);
  if (!runs?.length) return false;
  const runIds = runs.map((r) => (r as { id: string }).id);

  const { count } = await db
    .from("flow_run_events")
    .select("id", { count: "exact", head: true })
    .in("flow_run_id", runIds)
    .eq("event_type", "reply_received")
    .filter("payload->>meta_message_id", "eq", metaMessageId);
  return (count ?? 0) > 0;
}

/**
 * The AUTHORITATIVE duplicate-inbound guard — an atomic claim, not a
 * read. Attempts to INSERT this run's `reply_received` event for this
 * Meta message id; the partial unique index
 * `idx_flow_run_events_reply_dedup` (migration 060) rejects a second
 * concurrent attempt with 23505 (unique_violation). Called
 * unconditionally as the very first thing `handleReplyForActiveRun`
 * does — before any matching, var-capture, advancing, or sending — so
 * a losing concurrent delivery never reaches a customer-facing send at
 * all, unlike the old check-then-act `isDuplicateInbound` alone (kept
 * above as a cheap pre-check, not a replacement for this).
 *
 * Returns `true` when this call genuinely claimed the slot (proceed
 * normally); `false` when a concurrent delivery already claimed it
 * (the caller should stop, treating this as `duplicate_inbound_ignored`).
 * A non-uniqueness error is logged and treated as claimed (fail open —
 * an infra hiccup here must not silently eat a genuine reply).
 */
async function claimReplyReceived(
  db: AdminClient,
  runId: string,
  currentNodeKey: string | null,
  message: ParsedInbound,
): Promise<boolean> {
  const { error } = await db.from("flow_run_events").insert({
    flow_run_id: runId,
    event_type: "reply_received",
    node_key: currentNodeKey,
    payload: {
      meta_message_id: message.meta_message_id,
      reply_kind: message.kind,
      reply_id: message.kind === "interactive_reply" ? message.reply_id : null,
      text_length: message.kind === "text" ? message.text.length : null,
    },
  });
  if (!error) return true;
  const msg = error.message ?? "";
  if (msg.includes("23505") || msg.includes("duplicate key")) {
    return false;
  }
  console.error("[flows] claimReplyReceived insert error:", error.message);
  return true;
}

/**
 * Conversation fields the entry-trigger gate needs. One indexed
 * by-PK lookup — only hit on the "no active run" path, which is
 * already the less-common branch of dispatch.
 */
async function loadConversationGateInfo(
  db: AdminClient,
  conversationId: string,
): Promise<ConversationGateInfo | null> {
  const { data, error } = await db
    .from("conversations")
    .select("assigned_agent_id, ai_handoff_summary, status, ai_autoreply_disabled")
    .eq("id", conversationId)
    .maybeSingle();
  if (error) {
    console.error("[flows] loadConversationGateInfo error:", error.message);
    return null;
  }
  const gate = (data as ConversationGateInfo | null) ?? null;
  // The "@" profile (no-phone chats, lib/conversations/perfil-sin-numero)
  // never writes: the flows treat its chats as unassigned, so the welcome
  // and the phone ask keep running.
  if (gate?.assigned_agent_id) {
    return { ...gate, assigned_agent_id: await asesorReal(db, gate.assigned_agent_id) };
  }
  return gate;
}

type ConversationGateInfo = {
  assigned_agent_id: string | null;
  ai_handoff_summary?: string | null;
  status?: string | null;
  ai_autoreply_disabled?: boolean | null;
};

/**
 * Already handed to an advisor and still waiting for one (pending, AI
 * off, nobody assigned yet — an assigned chat never gets this far). A
 * tap on an OLD menu here must not restart a flow: insertAndAdvanceRun
 * would reset the chat to open/AI-on and undo the handoff the customer
 * was just told about. Exported for tests only.
 */
export function isAwaitingAdvisor(conversation: ConversationGateInfo | null): boolean {
  return Boolean(
    conversation &&
      conversation.assigned_agent_id === null &&
      conversation.status === "pending" &&
      conversation.ai_autoreply_disabled === true,
  );
}

/**
 * Per-contact memory across separate flow_runs — see migration 061's
 * own doc comment for the full rationale. Defaults to empty on any
 * miss (no row yet for this contact) or DB error — fail toward "we
 * don't know anything yet", never toward crashing the dispatch.
 */
async function loadFlowContactState(
  db: AdminClient,
  accountId: string,
  contactId: string,
): Promise<{ known_vars: Record<string, unknown>; selected_options: Record<string, string[]> }> {
  const empty = { known_vars: {}, selected_options: {} };
  const { data, error } = await db
    .from("flow_contact_state")
    .select("known_vars, selected_options")
    .eq("account_id", accountId)
    .eq("contact_id", contactId)
    .maybeSingle();
  if (error || !data) return empty;
  const row = data as { known_vars: unknown; selected_options: unknown };
  return {
    known_vars: (row.known_vars as Record<string, unknown> | null) ?? {},
    selected_options: (row.selected_options as Record<string, string[]> | null) ?? {},
  };
}

/** Best-effort — a failure to persist this contact's captured field
 *  must never block the customer-facing turn that just captured it. */
async function mergeFlowKnownVars(
  db: AdminClient,
  accountId: string,
  contactId: string | null,
  vars: Record<string, unknown>,
): Promise<void> {
  if (!contactId || Object.keys(vars).length === 0) return;
  const { error } = await db.rpc("merge_flow_known_vars", {
    p_account_id: accountId,
    p_contact_id: contactId,
    p_vars: vars,
  });
  if (error) {
    console.error("[flows] merge_flow_known_vars rpc error:", error.message);
  }
}

/** Best-effort — same reasoning as mergeFlowKnownVars above. */
async function recordFlowOptionSelected(
  db: AdminClient,
  accountId: string,
  contactId: string | null,
  nodeKey: string,
  replyId: string,
): Promise<void> {
  if (!contactId) return;
  const { error } = await db.rpc("record_flow_option_selected", {
    p_account_id: accountId,
    p_contact_id: contactId,
    p_node_key: nodeKey,
    p_reply_id: replyId,
  });
  if (error) {
    console.error("[flows] record_flow_option_selected rpc error:", error.message);
  }
}

/**
 * Re-entry keywords ("menú"/"menu") are independent of trigger_type —
 * matched against EVERY active flow's `trigger_config.reentry_keywords`
 * (plain JSONB, no schema change), regardless of that flow's primary
 * trigger_type. Exported as its own function (not just inlined in
 * `findEntryFlow`) because it's also the one thing `dispatchInboundToFlows`
 * checks when the conversation is 'pending' with nobody actually
 * assigned yet — see the design note there for why "menú" specifically
 * is allowed to break through that gate when nothing else is.
 *
 * `match_type: "word"` (not "exact"): real customer phrasing like
 * "quiero el menú" or "muéstrame el menú" needs to match — "exact"
 * only matched a message that was the word and nothing else.
 */
export async function findReentryFlow(
  db: AdminClient,
  accountId: string,
  message: ParsedInbound,
): Promise<FlowRow | null> {
  if (message.kind !== "text") return null;

  const { data: flows, error } = await db
    .from("flows")
    .select("*")
    .eq("account_id", accountId)
    .eq("status", "active")
    .order("created_at", { ascending: true });
  if (error || !flows) return null;

  for (const flow of flows as FlowRow[]) {
    const reentryKeywords = (
      flow.trigger_config as { reentry_keywords?: string[] } | null
    )?.reentry_keywords;
    if (
      reentryKeywords?.length &&
      matchesKeywordTrigger(message.text, {
        keywords: reentryKeywords,
        match_type: "word",
      })
    ) {
      return flow;
    }
  }
  return null;
}

export async function findEntryFlow(
  db: AdminClient,
  accountId: string,
  conversationId: string,
  message: ParsedInbound,
  isFirstInbound: boolean,
): Promise<FlowRow | null> {
  return (
    await findEntryFlowWithContext(db, accountId, conversationId, message, isFirstInbound)
  ).flow;
}

/** `findEntryFlow` plus whether the welcome flow it picked should be
 *  followed by a general-assistant answer: the customer's opening
 *  message already carried a concrete question (product, quote,
 *  location, hours, shipping, payment), so the bot sends the configured
 *  welcome (its menu stays active) and THEN answers that question —
 *  see dispatchInboundToFlows / the webhook's `answer_with_ai`. */
export async function findEntryFlowWithContext(
  db: AdminClient,
  accountId: string,
  conversationId: string,
  message: ParsedInbound,
  isFirstInbound: boolean,
): Promise<{ flow: FlowRow | null; answerWithAi: boolean; notLead?: true }> {
  const none = { flow: null, answerWithAi: false };
  // No welcome because the opening message is not from a potential
  // customer: the caller (fin de semana) needs to know why there is no flow.
  const notLeadNone = { flow: null, answerWithAi: false, notLead: true as const };
  // Only text messages can match an entry trigger. Interactive replies
  // are responses to existing prompts; they never start a new flow.
  if (message.kind !== "text") return none;

  // Checked first, before the normal per-trigger_type matching below —
  // see findReentryFlow's own doc comment. Only reached when there's no
  // active flow_run for this contact (dispatchInboundToFlows never
  // calls findEntryFlow otherwise) — a run already in progress (e.g.
  // mid collect_ai) is deliberately left alone; see the design note
  // this implements (Opción A).
  const reentryFlow = await findReentryFlow(db, accountId, message);
  if (reentryFlow) return { flow: reentryFlow, answerWithAi: false };

  // Pull all active flows for this account. Active set is bounded
  // (the builder discourages double-trigger overlap; partial index
  // makes the lookup index-supported).
  const { data: flows, error } = await db
    .from("flows")
    .select("*")
    .eq("account_id", accountId)
    .eq("status", "active")
    .order("created_at", { ascending: true });
  if (error || !flows) return none;

  const typed = flows as FlowRow[];

  // Memoized so a message never gets classified twice, even in the
  // unusual case where more than one active flow uses trigger_type
  // "first_inbound_message" — the loop below reuses this one result.
  let firstInboundContext: Awaited<
    ReturnType<typeof classifyFirstInboundContext>
  > | null = null;
  // A photo opening the chat (vision on) always carries something to
  // answer — the welcome still goes out, then the assistant looks at it.
  // Without this, an uncaptioned photo classified as a bare greeting and
  // only the welcome was sent: the image was never looked at.
  if (await isVisionPhoto(db, accountId, message)) {
    firstInboundContext = { hasContext: true, reason: "photo with vision on" };
  }
  // A first_inbound_message welcome whose message carried a question:
  // kept aside (not returned yet) so a `keyword`-trigger flow later in
  // this same loop still wins when it matches independently.
  let welcomeWithQuestion: FlowRow | null = null;

  for (const flow of typed) {
    if (flow.trigger_type === "keyword") {
      if (matchesKeywordTrigger(
        message.text,
        flow.trigger_config as KeywordTriggerConfig,
      )) {
        return { flow, answerWithAi: false };
      }
    } else if (flow.trigger_type === "first_inbound_message" && isFirstInbound) {
      if (welcomeWithQuestion) continue;
      // Bienvenida primero, luego la respuesta: a first-ever message
      // that already states a real request ("¿Dónde están ubicados?",
      // "Necesito cotizar una cocina") still gets the configured
      // welcome menu, and then the general assistant answers it.
      // classifyFirstInboundContext NEVER throws and fails open to
      // `hasContext: false` (welcome only) on any error, timeout, or
      // missing AI config — its regex backstop still catches
      // location/hours questions without the model.
      if (!firstInboundContext) {
        firstInboundContext = await classifyFirstInboundContext(
          db,
          accountId,
          conversationId,
          message.text,
        );
      }
      // Not a potential customer (job seeker, supplier, alliance): no
      // welcome menu — the assistant replies with its polite line.
      if (firstInboundContext.notLead) return notLeadNone;
      if (firstInboundContext.hasContext) {
        welcomeWithQuestion = flow;
        continue;
      }
      return { flow, answerWithAi: false };
    } else if (flow.trigger_type === "returning_message") {
      if (welcomeWithQuestion) continue;
      // Superset of first_inbound_message: matches on ANY text
      // message, not just the contact's first ever. Lets a flow
      // restart (e.g. re-show its menu) after a prior run for this
      // contact reached a terminal status. Same "welcome, then answer
      // the question" rule as first_inbound_message above.
      //
      // EXCEPT a closing/farewell remark (RETURNING_MESSAGE_SKIP_KEYWORDS)
      // — without this, a customer whose prior run already ended
      // (handoff or otherwise) gets blasted with the full welcome menu
      // again for something like "ya no necesito nada, gracias", since
      // this branch used to return the flow unconditionally on ANY
      // text. Skipping lets it fall through to dispatchInboundToAiReply
      // instead, which replies briefly instead of re-showing a whole
      // menu to someone who just said they're done. Keyword-only and
      // checked BEFORE classifyFirstInboundContext so a farewell never
      // costs a model call.
      if (
        matchesKeywordTrigger(message.text, {
          keywords: RETURNING_MESSAGE_SKIP_KEYWORDS,
          match_type: "contains",
        })
      ) {
        continue;
      }
      // Mid-conversation (we wrote within the last few hours): no menu
      // again — falls through to the AI assistant. An explicit "menú" is
      // handled earlier by findReentryFlow.
      if (await hasRecentOutgoingMessage(db, conversationId)) {
        continue;
      }
      if (!firstInboundContext) {
        firstInboundContext = await classifyFirstInboundContext(
          db,
          accountId,
          conversationId,
          message.text,
        );
      }
      if (firstInboundContext.notLead) return notLeadNone;
      return { flow, answerWithAi: firstInboundContext.hasContext };
    }
    // 'manual' triggers do not auto-start from inbound messages.
  }
  if (welcomeWithQuestion) return { flow: welcomeWithQuestion, answerWithAi: true };
  return none;
}

/** True when `message` is a real photo and the account has vision on,
 *  i.e. the general assistant can actually look at it. Never throws. */
async function isVisionPhoto(
  db: AdminClient,
  accountId: string,
  message: ParsedInbound,
): Promise<boolean> {
  if (message.kind !== "text" || !message.isImageMessage) return false;
  try {
    return Boolean((await loadAiConfig(db, accountId))?.visionEnabled);
  } catch {
    return false;
  }
}

// ============================================================
// Node executors — each handles ONE node type. send_buttons and
// send_list also persist `last_prompt_message_id` so the inbox
// thread can quote the prompt the customer is replying to.
// ============================================================

/** True whenever this send is NOT the very first message of a brand
 *  new conversation with this flow — either a cross-run reentry, or a
 *  reprompt-resend within the current run. Drives reentry_text
 *  selection (see SendButtonsNodeConfig/SendListNodeConfig's own doc
 *  comments) so a "Bienvenido..." framing never repeats. */
function isNotTheFirstShow(run: FlowRunRow): boolean {
  return run.vars.is_reentry === true || run.reprompt_count > 0;
}

async function sendButtonsAndSuspend(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<{ outcome: "advanced" | "redirect"; node_key: string }> {
  const cfg = node.config as unknown as SendButtonsNodeConfig;
  const bodyText =
    isNotTheFirstShow(run) && cfg.reentry_text?.trim() ? cfg.reentry_text : cfg.text;

  // Filter out any button this contact already picked on THIS node in
  // a prior turn (flow_contact_state, migration 061) — the customer
  // never sees an option twice. Falls back to showing everything
  // unfiltered if that would leave zero buttons and no redirect target
  // is configured — never silently sends nothing.
  const contactState = await loadFlowContactState(db, run.account_id, run.contact_id!);
  const alreadySelected = new Set(contactState.selected_options[node.node_key] ?? []);
  const visibleButtons = cfg.buttons.filter((b) => !alreadySelected.has(b.reply_id));
  if (visibleButtons.length === 0) {
    if (cfg.all_selected_node_key) {
      return { outcome: "redirect", node_key: cfg.all_selected_node_key };
    }
    // A single-button node is a confirmation ("Sí, estoy en Perú") —
    // once the contact confirmed it, re-asking on every return is just
    // noise. Follow that button as if tapped again.
    if (cfg.buttons.length === 1 && cfg.buttons[0].next_node_key) {
      return { outcome: "redirect", node_key: cfg.buttons[0].next_node_key };
    }
    visibleButtons.push(...cfg.buttons);
  }

  const { whatsapp_message_id } = await engineSendInteractiveButtons({
    accountId: run.account_id,
    userId: run.user_id,
    conversationId: run.conversation_id!,
    contactId: run.contact_id!,
    bodyText,
    headerText: cfg.header_text,
    footerText: cfg.footer_text,
    // meta_event rides on the stored payload only (meta-api sends id/title):
    // the webhook reads it back when the customer taps (lib/meta-capi).
    buttons: visibleButtons.map((b) => ({
      id: b.reply_id,
      title: b.title,
      ...(b.meta_event ? { meta_event: b.meta_event } : {}),
    })),
  });
  await logEvent(db, run.id, "message_sent", node.node_key, {
    node_type: "send_buttons",
    whatsapp_message_id,
  });
  // Look up our internal message id so we can stash it on the run.
  // Cheap — indexed on `messages.message_id`.
  const { data: msg } = await db
    .from("messages")
    .select("id")
    .eq("message_id", whatsapp_message_id)
    .maybeSingle();
  await db
    .from("flow_runs")
    .update({
      last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
    })
    .eq("id", run.id);
  return { outcome: "advanced", node_key: node.node_key };
}

async function sendListAndSuspend(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<{ outcome: "advanced" | "redirect"; node_key: string }> {
  const cfg = node.config as unknown as SendListNodeConfig;
  const bodyText =
    isNotTheFirstShow(run) && cfg.reentry_text?.trim() ? cfg.reentry_text : cfg.text;

  // Same filtering as sendButtonsAndSuspend — see its own comment.
  // Sections that end up with zero rows are dropped entirely (Meta
  // rejects an empty section); "all selected" means every row across
  // every section is gone, not just one section.
  const contactState = await loadFlowContactState(db, run.account_id, run.contact_id!);
  const alreadySelected = new Set(contactState.selected_options[node.node_key] ?? []);
  let visibleSections = cfg.sections
    .map((s) => ({ ...s, rows: s.rows.filter((r) => !alreadySelected.has(r.reply_id)) }))
    .filter((s) => s.rows.length > 0);
  if (visibleSections.length === 0) {
    if (cfg.all_selected_node_key) {
      return { outcome: "redirect", node_key: cfg.all_selected_node_key };
    }
    visibleSections = cfg.sections;
  }

  const { whatsapp_message_id } = await engineSendInteractiveList({
    accountId: run.account_id,
    userId: run.user_id,
    conversationId: run.conversation_id!,
    contactId: run.contact_id!,
    bodyText: withNumberedOptions(
      bodyText,
      visibleSections.flatMap((sec) => sec.rows),
    ),
    buttonLabel: cfg.button_label,
    headerText: cfg.header_text,
    footerText: cfg.footer_text,
    sections: visibleSections.map((s) => ({
      title: s.title,
      rows: s.rows.map((r) => ({
        id: r.reply_id,
        title: r.title,
        description: r.description,
        ...(r.meta_event ? { meta_event: r.meta_event } : {}),
      })),
    })),
  });
  await logEvent(db, run.id, "message_sent", node.node_key, {
    node_type: "send_list",
    whatsapp_message_id,
  });
  const { data: msg } = await db
    .from("messages")
    .select("id")
    .eq("message_id", whatsapp_message_id)
    .maybeSingle();
  await db
    .from("flow_runs")
    .update({
      last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
    })
    .eq("id", run.id);
  return { outcome: "advanced", node_key: node.node_key };
}

// ============================================================
// collect_ai node — a multi-turn LLM sub-loop that fills `fields`
// from free-text conversation, asking only about what's still
// missing, then advances. See CollectAiNodeConfig's doc comment
// (types.ts) and `decideCollectAiOutcome` above for the full contract.
// ============================================================

/** Default for CollectAiNodeConfig.non_text_reply_text when a node
 *  doesn't configure one. */
const DEFAULT_NON_TEXT_REPLY_TEXT =
  "Recibí tu archivo. ¿Me cuentas en un mensaje qué necesitas?";

/** Default for CollectAiNodeConfig.nudge_text / UnmatchedTextHandling.nudge_text
 *  when a node is nudge-eligible but doesn't configure its own wording.
 *  Sent by the /api/flows/cron sweep, not by the engine itself. */
export const DEFAULT_NUDGE_TEXT =
  "Tu proyecto sigue en marcha 🙌 Cuando puedas, seguimos por aquí.";

/** Same default for a `send_buttons` / `send_list` node (a menu): the
 *  customer only saw the options, there's no "proyecto" in progress yet. */
export const DEFAULT_MENU_NUDGE_TEXT =
  "¿Te ayudamos con algo? 🙂 Elige una opción del menú o escríbenos tu consulta.";

/**
 * Default silence window (minutes) applied to a `send_buttons` /
 * `send_list` node that doesn't set `nudge_after_minutes` explicitly —
 * see the cron route's `maybeSendInactivityNudge`. Unlike `collect_ai`
 * (still strictly opt-in: unset means no nudge at all), a customer
 * parked on a menu gets this nudge automatically so nobody has to
 * remember to configure it per node. A node can still override the
 * timing, or set `nudge_after_minutes: 0` to opt out entirely.
 */
export const DEFAULT_NUDGE_AFTER_MINUTES = 60;

/** Default for HandoffNodeConfig.customer_message when a `handoff` node
 *  doesn't configure one, and for the generic fallback_policy "handoff"
 *  exit (no node config to read there at all) — see `executeHandoff`
 *  and the `action.type === "handoff"` branch in `handleReplyForActiveRun`.
 *  Both used to be completely silent to the customer. */
const DEFAULT_HANDOFF_CUSTOMER_MESSAGE =
  "Gracias, un asesor va a continuar tu consulta en breve.";

/** Handoff text for a contact we still have no phone number for: the
 *  advisor's first move is to call, so the number is asked for before
 *  promising anything. The webhook already sends the WhatsApp "share
 *  number" button (sendBsuidContactInfoRequest) and picks up a typed
 *  number, so this only needs to say what to do. */
const NO_PHONE_HANDOFF_MESSAGE =
  "Para que un asesor pueda llamarte, necesitamos tu número de teléfono. Compártelo con el botón de WhatsApp o escríbelo aquí, y un asesor continuará tu consulta.";

/** Same ask, put in front of a text the flow author wrote (or the
 *  after-hours default) so that text still reaches the customer. */
const NO_PHONE_HANDOFF_PREFIX =
  "Para que un asesor pueda llamarte, necesitamos tu número de teléfono. Compártelo con el botón de WhatsApp o escríbelo aquí.";

/** After-hours text for a collect_ai handoff that gathered nothing — the
 *  configured "ya tengo tu información" line would be false here. */
const NO_DATA_AFTER_HOURS_HANDOFF_MESSAGE =
  "Gracias por escribirnos. En este momento estamos fuera de nuestro horario de atención, pero ya tenemos tu solicitud: un asesor te escribirá {proxima_apertura}. Si quieres adelantar tu atención, cuéntanos por aquí qué necesitas.";

/**
 * Customer-visible text for a handoff, adjusted when the contact has no
 * phone yet. Contacts that already have a number — and any lookup that
 * fails or finds nothing — get `text` unchanged, so the handoff itself
 * is never blocked or altered by this check.
 */
/** The no-number give-up line for this contact's channel (Instagram /
 *  Messenger never promise an advisor). */
async function giveUpTextForContact(
  db: AdminClient,
  contactId: string | null | undefined,
): Promise<string> {
  return noPhoneGiveUpTextFor(contactId ? await loadContactPhoneState(db, contactId) : null);
}

/** Instagram / Messenger closing line instead of `text` (which may promise
 *  an advisor); WhatsApp keeps `text`. */
async function socialClosingOr(
  db: AdminClient,
  contactId: string | null | undefined,
  text: string | undefined,
): Promise<string | undefined> {
  if (!contactId || !text) return text;
  const state = await loadContactPhoneState(db, contactId);
  return state?.social ? socialClosingTextFor(state) : text;
}

async function handoffTextForContact(
  db: AdminClient,
  contactId: string | null | undefined,
  text: string,
): Promise<string> {
  if (!contactId) return text;
  try {
    const { data } = await db
      .from("contacts")
      .select("*")
      .eq("id", contactId)
      .maybeSingle();
    if (!data) return text;
    // Instagram / Messenger: the Community Manager serves these chats
    // first — never "un asesor te escribe", whatever the flow says. The
    // number was asked before (holdFlowHandoffForPhone) when missing.
    if (data.channel && data.channel !== "whatsapp") {
      return socialClosingTextFor(phoneStateOf(data));
    }
    if ((data.phone ?? "").trim() !== "") return text;
  } catch {
    return text;
  }
  return text === DEFAULT_HANDOFF_CUSTOMER_MESSAGE
    ? NO_PHONE_HANDOFF_MESSAGE
    : `${NO_PHONE_HANDOFF_PREFIX}\n\n${text}`;
}

/** Default for HandoffNodeConfig.customer_message_after_hours, and for
 *  the generic fallback_policy "handoff" exit outside business hours —
 *  same idea as DEFAULT_HANDOFF_CUSTOMER_MESSAGE, but for when nobody
 *  is actually working right now. */
const DEFAULT_HANDOFF_CUSTOMER_MESSAGE_AFTER_HOURS =
  "Gracias por escribirnos. En este momento estamos fuera de nuestro horario de atención — un asesor se pondrá en contacto contigo apenas estemos disponibles nuevamente.";

/** Sent when a customer taps a button/list row from a STALE message —
 *  no active run exists for them anymore (it already completed or
 *  handed off), but flow_contact_state shows this exact reply_id was
 *  already resolved in some earlier run. Typically happens when the
 *  customer scrolls up in WhatsApp and re-taps an old option. Ends the
 *  dead end honestly instead of either silently doing nothing or
 *  letting the general assistant re-process it as a brand new request
 *  it has no context for. */
const ALREADY_HANDLED_OPTION_TEXT =
  "Ya te habíamos compartido esa información anteriormente. Un asesor se pondrá en contacto contigo en breve para continuar. 🙂";

/** Sent for the same STALE-tap situation as ALREADY_HANDLED_OPTION_TEXT
 *  (an interactive tap with no active run to route it to — see that
 *  constant's doc comment) but when flow_contact_state does NOT
 *  confirm this exact option was ever recorded as selected — e.g. an
 *  option from before flow_contact_state existed, or one the record
 *  write itself failed for. Deliberately still not silent: from the
 *  customer's side a WhatsApp button never shows as "expired", so an
 *  old message always looks tappable — an honest "someone will follow
 *  up in this chat" beats guessing wrong and staying quiet. It must
 *  never claim we already have the customer's data: nothing was
 *  necessarily asked yet. */
const STALE_INTERACTIVE_TEXT =
  "Recibimos tu mensaje. Un asesor va a seguir la conversación por este mismo chat en breve. 🙂";

/** Same STALE-tap situation as STALE_INTERACTIVE_TEXT, but for a
 *  contact whose phone is still missing (BSUID-only — see
 *  sendBsuidContactInfoRequest in the webhook) — "ya tenemos tus
 *  datos" would be false in that case, and could read as us having a
 *  number to call/text outside WhatsApp when we don't. */
const STALE_INTERACTIVE_TEXT_NO_PHONE =
  "Recibimos tu mensaje. Todavía no nos compartiste tu número de contacto, pero un asesor va a seguir la conversación por este mismo chat en breve. 🙂";

/**
 * The text of an info-only menu option (ubicación, horarios, catálogo…):
 * a list row / button whose target is a plain `send_message` that then
 * ends the flow. Used when a customer re-taps such an option from an old
 * menu — they get the same answer the live menu gives instead of a
 * generic "ya tenemos tus datos" and a handoff. Returns null when the
 * option isn't info-only (quotes, projects, advisor — those need a
 * human or a live flow), the text needs run variables, or anything
 * can't be read: the caller then falls back to the stale-tap notice.
 */
/** Where a tapped option (by reply_id) leads, in the active flow that owns it. */
async function findStaleOptionTarget(
  db: AdminClient,
  accountId: string,
  replyId: string,
): Promise<{ flowId: string; menuNodeKey: string; nextKey: string } | null> {
  try {
    const { data: flows } = await db
      .from("flows")
      .select("id")
      .eq("account_id", accountId)
      .eq("status", "active");
    for (const flow of (flows ?? []) as { id: string }[]) {
      const nodes = await loadAllNodes(db, flow.id);
      for (const node of nodes.values()) {
        const nextKey = matchReplyId(node, replyId);
        if (nextKey && nodes.has(nextKey)) {
          return { flowId: flow.id, menuNodeKey: node.node_key, nextKey };
        }
      }
    }
  } catch (err) {
    console.error("[flows] stale option lookup failed:", err);
  }
  return null;
}

/** Outside business hours, "en breve" would promise a reply nobody can
 *  give: say when the advisor actually writes. */
function withOpeningTime(text: string): string {
  if (isWithinBusinessHours()) return text;
  const when = nextOpeningPhrase();
  return text
    .replace(/ en un momento un asesor/i, ` un asesor`)
    .replace(/ en breve/i, ` ${when}`)
    .replace(/(se va a comunicar contigo)\./i, `$1 ${when}.`);
}

type InfoOnlyAnswer =
  | { kind: "text"; text: string }
  | { kind: "media"; media: SendMediaNodeConfig };

async function findInfoOnlyOptionAnswer(
  db: AdminClient,
  accountId: string,
  replyId: string,
): Promise<InfoOnlyAnswer | null> {
  try {
    const { data: flows } = await db
      .from("flows")
      .select("id")
      .eq("account_id", accountId)
      .eq("status", "active");
    for (const flow of (flows ?? []) as { id: string }[]) {
      const nodes = await loadAllNodes(db, flow.id);
      for (const node of nodes.values()) {
        let nextKey: string | undefined;
        if (node.node_type === "send_list") {
          const cfg = node.config as unknown as SendListNodeConfig;
          nextKey = cfg.sections
            ?.flatMap((s) => s.rows ?? [])
            .find((r) => r.reply_id === replyId)?.next_node_key;
        } else if (node.node_type === "send_buttons") {
          const cfg = node.config as unknown as SendButtonsNodeConfig;
          nextKey = cfg.buttons?.find((b) => b.reply_id === replyId)?.next_node_key;
        }
        if (!nextKey) continue;
        const target = nodes.get(nextKey);
        // A catalog / brochure option: one file (send_media) and nothing after.
        if (target?.node_type === "send_media") {
          const media = target.config as unknown as SendMediaNodeConfig;
          const tail = media.next_node_key ? nodes.get(media.next_node_key) : undefined;
          if (!media.media_url || media.caption?.includes("{{") || (tail && tail.node_type !== "end")) {
            return null;
          }
          return { kind: "media", media };
        }
        if (target?.node_type !== "send_message") return null;
        const cfg = target.config as unknown as SendMessageNodeConfig;
        const after = cfg.next_node_key ? nodes.get(cfg.next_node_key) : undefined;
        const text = cfg.text?.trim();
        if (!text || text.includes("{{") || (after && after.node_type !== "end")) return null;
        return { kind: "text", text };
      }
    }
  } catch (err) {
    console.error("[flows] info-only option lookup failed:", err);
  }
  return null;
}

/**
 * Pure decision for whether /api/flows/cron should send an inactivity
 * nudge right now. No I/O — the cron route does the DB reads/writes
 * and the actual send; this only computes the boolean.
 *
 * Node-type agnostic: used both for a `collect_ai` node awaiting free
 * text and for a `send_buttons` / `send_list` node awaiting a tap —
 * both configure the same `nudge_after_minutes` / `nudge_text` pair
 * (`CollectAiNodeConfig` and `UnmatchedTextHandling` respectively), and
 * the silence math is identical either way.
 *
 * `optedOut` (contacts.ai_nudge_opt_out) short-circuits everything
 * else — checked first, deliberately, so it can never be bypassed by
 * some combination of the other conditions.
 *
 * The "already nudged" check compares TIMESTAMPS rather than treating
 * `lastNudgeSentAt` as a sticky boolean: a nudge only counts as
 * covering the CURRENT silence period if it was sent AFTER the run's
 * last real activity (`lastAdvancedAt`). Once the customer replies —
 * which already bumps `last_advanced_at` unconditionally, including
 * on a non-text reply via handleCollectAiNonTextReply — any earlier
 * nudge is naturally stale and a fresh silence period becomes
 * nudge-eligible again, with no explicit reset write needed anywhere
 * else in the codebase.
 */
export function shouldSendInactivityNudge(args: {
  ageMinutes: number;
  nudgeAfterMinutes: number;
  lastAdvancedAt: string;
  lastNudgeSentAt: string | null;
  optedOut: boolean;
}): boolean {
  const { ageMinutes, nudgeAfterMinutes, lastAdvancedAt, lastNudgeSentAt, optedOut } = args;
  if (optedOut) return false;
  const alreadyNudgedThisPeriod =
    lastNudgeSentAt !== null && new Date(lastNudgeSentAt) > new Date(lastAdvancedAt);
  if (alreadyNudgedThisPeriod) return false;
  return ageMinutes >= nudgeAfterMinutes;
}

/** Reset the node-visit turn counter to 0. Mirrors how `reprompt_count`
 *  already resets to 0 on every successful match elsewhere in this file. */
async function resetAiTurnCount(db: AdminClient, run: FlowRunRow): Promise<void> {
  const { error } = await db
    .from("flow_runs")
    .update({ ai_turn_count: 0 })
    .eq("id", run.id);
  if (!error) run.ai_turn_count = 0;
}

async function incrementAiTurnCount(db: AdminClient, run: FlowRunRow): Promise<void> {
  const next = (run.ai_turn_count ?? 0) + 1;
  const { error } = await db
    .from("flow_runs")
    .update({ ai_turn_count: next })
    .eq("id", run.id);
  if (!error) run.ai_turn_count = next;
}

/**
 * Merge only the non-empty values `extractWithReply` returned this
 * turn into `run.vars` — never overwrites an already-captured field
 * with an absent/empty extraction, since the model not mentioning a
 * field this turn must not erase a previous answer. No-ops (no write)
 * when there's nothing new, same defensive style as `set_tag`'s
 * failure handling below.
 */
async function mergeCollectAiFields(
  db: AdminClient,
  run: FlowRunRow,
  extracted: Record<string, string>,
): Promise<void> {
  if (Object.keys(extracted).length === 0) return;
  const newVars = { ...run.vars, ...extracted };
  const { error } = await db.from("flow_runs").update({ vars: newVars }).eq("id", run.id);
  if (!error) run.vars = newVars;
  // Persist per-contact, independent of whether the run-row write above
  // succeeded — a future run for this same contact should never have
  // to ask this again. AWAITED, not fire-and-forget: a serverless
  // instance can freeze right after the response is sent, before a
  // dangling (un-awaited) promise gets to run — losing this write
  // silently. That previously meant a customer re-tapping an old
  // menu option sometimes got treated as brand new (the "already
  // selected" check reads this same per-contact state) instead of the
  // honest "ya tenemos tus datos" notice. mergeFlowKnownVars swallows
  // its own errors (never throws), so this can't turn a DB hiccup into
  // a broken turn — it only adds the RPC's own latency, a few ms.
  await mergeFlowKnownVars(db, run.account_id, run.contact_id, extracted);
}

function collectAiCollectedKeys(
  fields: ExtractionField[],
  vars: Record<string, unknown>,
): string[] {
  return fields
    .filter((f) => typeof vars[f.key] === "string" && (vars[f.key] as string).trim())
    .map((f) => f.key);
}

/**
 * Make one `extractWithReply` call for this node: loads the account's
 * AI config, builds the known-vs-missing field view from `run.vars`,
 * and feeds the same recent-conversation context the auto-reply bot
 * uses (`buildConversationContext`) — so the opening call already
 * sees whatever text triggered entry into this node (e.g. a keyword
 * flow whose trigger message already contains everything). Returns
 * `null` on ANY failure — missing/inactive AI config, network error,
 * timeout, invalid key, malformed extraction — so the caller can
 * route to a handoff instead of throwing mid-run (this function NEVER
 * throws, mirroring `dispatchInboundToAiReply`'s own contract).
 */
async function runCollectAiTurn(
  db: AdminClient,
  run: FlowRunRow,
  cfg: CollectAiNodeConfig,
  nodeKey?: string,
): Promise<ExtractResult | null> {
  let config;
  try {
    config = await loadAiConfig(db, run.account_id);
  } catch (err) {
    console.error(
      "[flows] collect_ai loadAiConfig failed:",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
  if (!config) {
    console.error(
      `[flows] collect_ai node fired for account ${run.account_id} with no active AI config — handing off.`,
    );
    return null;
  }

  const knownValues: Record<string, string> = {};
  for (const f of cfg.fields) {
    const v = run.vars[f.key];
    if (typeof v === "string" && v.trim()) knownValues[f.key] = v;
  }

  const messages = run.conversation_id
    ? await buildConversationContext(db, run.conversation_id, undefined, {
        includeImages: config.visionEnabled,
      })
    : [];

  try {
    const result = await extractWithReply({
      config,
      fields: cfg.fields,
      knownValues,
      systemContext: cfg.system_context,
      messages,
      // Empty/omitted when the node offers no documents — the schema
      // then never exposes a `send_document` slot at all (schema.ts).
      documents: cfg.documents?.map((d) => ({ key: d.key, label: d.label })),
      customerMemory: await loadCustomerMemory(db, run.account_id, run.contact_id),
      learnedRules: await loadLearnedRules(db, run.account_id),
    });
    // Fire-and-forget, same as dispatchInboundToAiReply's own call site
    // — logAiUsage never throws, and awaiting it would only add latency
    // to the customer-facing send for zero benefit. Logged under its
    // own 'flow_collect' mode so the Usage tab can break this node's
    // spend out from auto-reply/draft rather than folding it in.
    void logAiUsage(db, {
      accountId: run.account_id,
      conversationId: run.conversation_id,
      mode: "flow_collect",
      provider: config.provider,
      model: config.model,
      usage: result.usage,
    });
    return result;
  } catch (err) {
    console.error(
      "[flows] collect_ai extractWithReply failed:",
      err instanceof Error ? err.message : err,
    );
    if (isAiOutOfServiceError(err)) void notifyAdminsAiUnavailable(db, run.account_id);
    // Why the AI failed, for diagnosis — only the provider's error code
    // and HTTP status, never its message (it can echo request details).
    await logEvent(db, run.id, "error", nodeKey ?? run.current_node_key ?? null, {
      reason: "collect_ai_provider_error",
      ai_error_code: err instanceof AiError ? err.code : "unknown",
      ...(err instanceof AiError ? { ai_error_status: err.status } : {}),
    });
    return null;
  }
}

/** True only when the account's AI key is currently paused for lack of
 *  credit (lib/ai/availability.ts). A config read failure counts as
 *  "not known" — the normal path then decides. Never throws. */
async function isAiKnownUnavailable(db: AdminClient, accountId: string): Promise<boolean> {
  try {
    const config = await loadAiConfig(db, accountId);
    return config !== null && isAiKeyPaused(config.apiKey);
  } catch {
    return false;
  }
}

/**
 * Route a collect_ai exit that isn't a clean `done` toward its
 * configured `handoff_node_key`, or — when unset — straight to a
 * human via the same conversation-pending mechanics `executeHandoff`
 * uses below. Whatever was already merged into `run.vars` travels
 * with the run either way, so a human (or the next node) sees
 * whatever got captured before the loop bailed.
 *
 * `message` is the model's own courtesy line (only ever set for
 * `model_handoff`) — the other three handoff reasons (provider
 * failure, max_turns exhausted, empty reply) have no model text to
 * fall back on, so without `cfg.handoff_fallback_text` those exits
 * are silent: the customer sees the bot just stop replying. Prefer
 * the model's message when there is one; otherwise fall back to the
 * flow author's configured text, and only stay silent if neither is
 * set (backward-compatible default for nodes saved before this field
 * existed).
 */
async function handOffFromCollectAi(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  cfg: CollectAiNodeConfig,
  nodes: Map<string, FlowNodeRow>,
  reason: CollectAiHandoffReason,
  message?: string,
): Promise<{ outcome: "advanced" | "handed_off" | "completed" }> {
  if (reason === "not_lead") return handOffNotLeadFromCollectAi(db, run, node, cfg, message);
  // A handoff that gathered NOTHING (the customer tapped "asesor" and
  // the model gave up on the opening call, or they insisted before
  // answering) must not claim "ya tengo tu información". On the opening
  // turn it asks the node's first question instead — same no-AI form
  // the node falls back to when the provider fails — so the advisor
  // gets business context; if the customer still doesn't answer, the
  // handoff goes through with an honest text below.
  const noData = collectAiCollectedKeys(cfg.fields, run.vars).length === 0;
  if (
    noData &&
    (reason === "model_handoff" || reason === "empty_reply") &&
    (run.ai_turn_count ?? 0) <= 1 &&
    run.conversation_id
  ) {
    return handleCollectAiWithoutAi(db, run, node, cfg, nodes);
  }

  // Outside business hours, the configured after-hours text wins over
  // EVERYTHING else — including the model's own courtesy line — because
  // the model has no clock and must never be the one deciding
  // time-sensitive wording. Only kicks in when the node actually
  // configured `handoff_fallback_text_after_hours`; unset means this
  // whole check is skipped and behavior is identical to before it
  // existed. Scoped to this one function only — every other node type,
  // the welcome menu, and collect_ai's own continue/complete sends
  // never call isWithinBusinessHours at all.
  const afterHoursText = cfg.handoff_fallback_text_after_hours?.trim();
  const useAfterHoursText =
    Boolean(afterHoursText) && !isWithinBusinessHours() && !noData;
  // Last resort for a terminal handoff with nothing configured (e.g. the
  // AI ran out of credit mid-flow): the general assistant's closing line,
  // so the customer is never left with silence. Not when the handoff
  // advances to another node — that node sends its own message.
  const outgoingText = noData
    ? await handoffTextForContact(
        db,
        run.contact_id,
        isWithinBusinessHours()
          ? message?.trim() || DEFAULT_HANDOFF_CUSTOMER_MESSAGE
          : fillBusinessHoursPlaceholders(NO_DATA_AFTER_HOURS_HANDOFF_MESSAGE),
      )
    : useAfterHoursText
      ? fillBusinessHoursPlaceholders(afterHoursText!)
      : message?.trim() ||
        cfg.handoff_fallback_text?.trim() ||
        (cfg.handoff_node_key ? undefined : handoffClosingText());
  // True only when `outgoingText` actually ended up being the model's
  // own courtesy line (`message`, model_handoff only) — the static
  // `handoff_fallback_text` / after-hours fallback is author-written,
  // not AI-generated, same distinction the inbox badge relies on.
  const usedModelMessage =
    !useAfterHoursText && !(noData && !isWithinBusinessHours()) && Boolean(message?.trim());

  // Duplicate guard — only for the TERMINAL handoff below (no
  // handoff_node_key): that's the branch that can repeat verbatim for
  // a customer already queued for a human, see wasHandedOffRecently's
  // doc comment. When handoff_node_key IS set this call advances to a
  // different node instead, which is never a "same outcome again" —
  // that branch sends its message unless the next node is a handoff
  // that sends its own (see nodeWillSpeak below).
  const isDuplicate =
    !cfg.handoff_node_key && run.conversation_id
      ? await wasHandedOffRecently(db, run.conversation_id)
      : false;

  // provider_error: neutral wording — why the AI failed is for admins
  // only (notifyAdminsAiUnavailable), not the agent's note.
  const handoffHeadline =
    reason === "provider_error"
      ? "🤖 El asistente derivó la conversación a un asesor."
      : `🤖 El asistente derivó la conversación a un asesor. Motivo: ${collectAiHandoffReasonText(reason, cfg.fields, run.vars)}`;
  // The customer's answers, without AI — kept even if the model brief fails.
  const fieldsBrief = buildCollectedFieldsBrief(cfg.fields, run.vars);
  const handoffSummary = fieldsBrief ? `${handoffHeadline}\n${fieldsBrief}` : handoffHeadline;

  // A contact with no number (WhatsApp, or Instagram/Messenger without a typed one) is never told an advisor writes
  // back: the terminal handoff is put on hold (holdFlowHandoffForPhone).
  // The run ends here; the general assistant repeats the ask and the
  // webhook completes the handoff once the number arrives.
  const hold =
    cfg.handoff_node_key || isDuplicate
      ? "proceed"
      : await holdFlowHandoffForPhone(db, {
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id,
          contactId: run.contact_id,
          summary: handoffSummary,
          options: {
            closing: cfg.handoff_fallback_text,
            closingAfterHours: cfg.handoff_fallback_text_after_hours,
          },
        });
  if (hold === "held") {
    await logEvent(db, run.id, "message_sent", node.node_key, {
      reason: "collect_ai_handoff_awaiting_phone",
      handoff_reason: reason,
      collected_keys: collectAiCollectedKeys(cfg.fields, run.vars),
    });
    await endRun(db, run.id, "handed_off", `collect_ai_${reason}_awaiting_phone`);
    return { outcome: "handed_off" };
  }
  const noPhoneText = hold === "give_up" ? await giveUpTextForContact(db, run.contact_id) : undefined;
  // Advancing to a handoff node for a contact with no number:
  // that node asks for it and holds the handoff (holdFlowHandoffForPhone),
  // so collect_ai sends nothing here — its text usually promises an
  // advisor — and logs no "handoff" event, which would make the node
  // read as a duplicate (wasHandedOffRecently) and skip the ask.
  const nodeWillAskPhone =
    Boolean(cfg.handoff_node_key) &&
    nodes.get(cfg.handoff_node_key!)?.node_type === "handoff" &&
    !isDuplicate &&
    Boolean(run.contact_id) &&
    (await contactNeedsPhone(db, run.contact_id!));
  // Advancing to a handoff node that sends its own closing (hour-aware):
  // collect_ai stays quiet so the customer gets one goodbye, not two —
  // and logs no "handoff" event, which would make that node read as a
  // duplicate (wasHandedOffRecently) and go silent instead.
  const nodeWillSpeak =
    nodeWillAskPhone || (await handoffNodeWillSpeak(db, run, nodes, cfg.handoff_node_key));
  const closingText = noPhoneText ?? (await socialClosingOr(db, run.contact_id, outgoingText));
  const finalText = nodeWillSpeak ? undefined : closingText;

  // Tracked so the handoff node we're about to advance into (below)
  // knows a customer-facing message already went out for this exact
  // transition and doesn't send its own on top of it — see
  // advanceFromNodeKey's `suppressHandoffCustomerMessage` doc comment.
  // Stays false on a send failure, so executeHandoff's own message
  // still reaches the customer as a fallback instead of them getting
  // nothing.
  let sentOutgoingMessage = false;
  if (finalText && !isDuplicate) {
    try {
      await engineSendText({
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id!,
        contactId: run.contact_id!,
        text: finalText,
        aiGenerated: usedModelMessage && closingText === outgoingText,
      });
      sentOutgoingMessage = true;
    } catch (err) {
      await logEvent(db, run.id, "error", node.node_key, {
        reason: "collect_ai_handoff_message_send_failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  await logEvent(db, run.id, nodeWillSpeak ? "message_sent" : "handoff", node.node_key, {
    node_type: "collect_ai",
    reason,
    collected_keys: collectAiCollectedKeys(cfg.fields, run.vars),
    ...(isDuplicate ? { duplicate: true } : {}),
  });

  if (cfg.handoff_node_key) {
    // Lets the handoff node's note say WHY (executeHandoff) instead of
    // only its generic author-written text.
    await setRunVar(db, run, COLLECT_AI_HANDOFF_REASON_VAR, {
      target: cfg.handoff_node_key,
      text: collectAiHandoffReasonText(reason, cfg.fields, run.vars),
    });
    return advanceFromNodeKey(db, run, cfg.handoff_node_key, nodes, {
      suppressHandoffCustomerMessage: sentOutgoingMessage,
    });
  }

  if (run.conversation_id) {
    // Always runs, duplicate or not — it's what keeps the conversation
    // correctly `pending`/`ai_autoreply_disabled: true`; see
    // executeHandoff's identical note on why this write can't be
    // skipped just because the customer-facing message was.
    await markConversationPendingHandoff(db, run.conversation_id, handoffSummary);
  }
  await endRun(
    db,
    run.id,
    "handed_off",
    isDuplicate ? `collect_ai_${reason}_duplicate` : `collect_ai_${reason}`,
  );
  return { outcome: "handed_off" };
}

/**
 * Lo que el flujo de fin de semana (lib/finde-llamada/bot.ts) usa del
 * motor para tratar un caso ATC, un extranjero o un contacto sin celular
 * igual que el resto del bot.
 */
function findeDeps(db: AdminClient, input: DispatchInboundInput): FindeDeps {
  return {
    clasificar: clasificadorOpenAi(db),
    verificarPeru: verificadorPeruOpenAi(db),
    avisoPeru: () => findeAvisoPeru(db, input.accountId),
    noCliente: () => findeNoCliente(db, input),
    fueraDePeru: async (phone) => {
      // Import diferido: lib/extranjero-fuera-peru importa este módulo.
      const { despedirFueraDePeru } = await import("@/lib/extranjero-fuera-peru");
      await despedirFueraDePeru(db, { ...input, phone });
    },
    guardarCelular: (phone) => saveHeldPhone(db, input.accountId, input.contactId, phone),
  };
}

/** Aviso "solo atendemos Perú" (isPeruNoticeNode) de la bienvenida activa, o null. */
async function findeAvisoPeru(db: AdminClient, accountId: string): Promise<AvisoPeru | null> {
  try {
    const { data: flows } = await db
      .from("flows")
      .select("id")
      .eq("account_id", accountId)
      .eq("status", "active")
      .in("trigger_type", ["first_inbound_message", "returning_message"])
      .order("created_at", { ascending: true });
    for (const flow of (flows ?? []) as { id: string }[]) {
      const nodes = await loadAllNodes(db, flow.id);
      for (const node of nodes.values()) {
        if (!isPeruNoticeNode(node)) continue;
        const cfg = node.config as unknown as SendButtonsNodeConfig;
        const boton = cfg.buttons[0];
        return {
          texto: cfg.text,
          ...(cfg.header_text ? { header: cfg.header_text } : {}),
          ...(cfg.footer_text ? { footer: cfg.footer_text } : {}),
          boton: { reply_id: boton.reply_id, title: boton.title },
        };
      }
    }
  } catch (err) {
    console.error("[finde-llamada] aviso de Perú no encontrado:", err);
  }
  return null;
}

/**
 * Fin de semana, cliente que no es cliente (trabajo, spam, proveedor, otro
 * tema): lo mismo que collect_ai con not_lead (handOffNotLeadFromCollectAi)
 * — la línea de cortesía y el traspaso; la derivación (en cola hasta el
 * lunes) lo clasifica y lo manda a ATC.
 */
async function findeNoCliente(db: AdminClient, input: DispatchInboundInput): Promise<void> {
  if (!(await wasHandedOffRecently(db, input.conversationId))) {
    try {
      await engineSendText({
        accountId: input.accountId,
        userId: input.userId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        text: COLLECT_AI_NOT_LEAD_TEXT,
        aiGenerated: false,
      });
    } catch (err) {
      console.error("[finde-llamada] no se pudo enviar la línea de cortesía:", err);
    }
  }
  await markConversationPendingHandoff(
    db,
    input.conversationId,
    `🤖 El asistente derivó la conversación. Motivo: ${collectAiHandoffReasonText("not_lead", [], {})}`,
    undefined,
    { casoAtc: true },
  );
}

/** Courtesy line when the model flagged `not_lead` without a reply. */
export const COLLECT_AI_NOT_LEAD_TEXT = "Gracias por escribirnos. Este WhatsApp es solo para consultas comerciales.";

/**
 * collect_ai exit for a customer who is not a potential buyer: only the
 * model's courtesy line (never the advisor closing, the phone ask or a
 * handoff node, which would promise a callback), then the conversation
 * is marked pending — markConversationPendingHandoff schedules the
 * derivation once per conversation, and its classifier decides lead vs
 * ATC. A repeat within the duplicate window sends nothing again.
 */
async function handOffNotLeadFromCollectAi(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  cfg: CollectAiNodeConfig,
  message?: string,
): Promise<{ outcome: "handed_off" }> {
  const isDuplicate = run.conversation_id ? await wasHandedOffRecently(db, run.conversation_id) : false;
  if (run.conversation_id && run.contact_id && !isDuplicate) {
    try {
      await engineSendText({
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id,
        contactId: run.contact_id,
        text: message?.trim() || COLLECT_AI_NOT_LEAD_TEXT,
        aiGenerated: Boolean(message?.trim()),
      });
    } catch (err) {
      await logEvent(db, run.id, "error", node.node_key, {
        reason: "collect_ai_handoff_message_send_failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  await logEvent(db, run.id, "handoff", node.node_key, {
    node_type: "collect_ai",
    reason: "not_lead",
    collected_keys: collectAiCollectedKeys(cfg.fields, run.vars),
    ...(isDuplicate ? { duplicate: true } : {}),
  });
  if (run.conversation_id) {
    await markConversationPendingHandoff(
      db,
      run.conversation_id,
      `🤖 El asistente derivó la conversación. Motivo: ${collectAiHandoffReasonText("not_lead", cfg.fields, run.vars)}`,
    );
  }
  await endRun(db, run.id, "handed_off", isDuplicate ? "collect_ai_not_lead_duplicate" : "collect_ai_not_lead");
  return { outcome: "handed_off" };
}

/**
 * Send `text` on a collect_ai node and mark the run suspended there.
 * Idempotent when it's already the current node (the "still missing
 * fields, ask again" case on a reply turn) — `advanceCurrentNodeKey`'s
 * expected-old-key check just matches itself. A Meta-send failure
 * here is an infra failure, not an AI one — mirrors collect_input's
 * own prompt-send handling: hard-fail the run rather than leave it in
 * an undefined state.
 */
async function sendCollectAiTextAndSuspend(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  text: string,
  /** False for `intro_text` (author-written, static); true for a
   *  model-drafted follow-up question (`decideCollectAiOutcome`'s
   *  `continue` case) — see each call site. */
  aiGenerated: boolean,
): Promise<{ outcome: "advanced" | "completed" }> {
  try {
    const { whatsapp_message_id } = await engineSendText({
      accountId: run.account_id,
      userId: run.user_id,
      conversationId: run.conversation_id!,
      contactId: run.contact_id!,
      text,
      aiGenerated,
    });
    await logEvent(db, run.id, "message_sent", node.node_key, {
      node_type: "collect_ai",
      whatsapp_message_id,
    });
  } catch (err) {
    await logEvent(db, run.id, "error", node.node_key, {
      reason: "collect_ai_send_failed",
      detail: err instanceof Error ? err.message : String(err),
    });
    await endRun(db, run.id, "failed", "collect_ai_send_failed");
    return { outcome: "completed" };
  }
  const advanced = await advanceCurrentNodeKey(db, run.id, run.current_node_key, node.node_key);
  if (!advanced) {
    await logEvent(db, run.id, "error", node.node_key, {
      reason: "lost_race_during_advance",
    });
  }
  return { outcome: "advanced" };
}

/**
 * Send the document the customer asked for this turn (Opción B), if
 * any. A pure side effect alongside whatever continue/complete/handoff
 * `decideCollectAiOutcome` also produces — requesting a catalog mid-
 * collection doesn't interrupt the field-gathering loop, so this is
 * dispatched independently of (and before) that decision. Best-effort:
 * a failed send is logged but never blocks the turn's normal reply —
 * the customer still gets `reply_text` either way.
 */
async function sendCollectAiDocumentIfRequested(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  cfg: CollectAiNodeConfig,
  result: ExtractResult | null,
): Promise<void> {
  if (!result?.sendDocument) return;
  const doc = cfg.documents?.find((d) => d.key === result.sendDocument);
  // Absent despite passing parseExtraction's own key check would mean
  // cfg.documents changed between building the schema and this call —
  // stale, not a bug to crash over. Silently skip; reply_text still sends.
  if (!doc) return;

  try {
    await engineSendMedia({
      accountId: run.account_id,
      userId: run.user_id,
      conversationId: run.conversation_id!,
      contactId: run.contact_id!,
      kind: doc.media_type,
      link: doc.media_url,
      caption: doc.caption,
      filename: doc.filename,
    });
    await logEvent(db, run.id, "message_sent", node.node_key, {
      node_type: "collect_ai",
      document_key: doc.key,
    });
  } catch (err) {
    await logEvent(db, run.id, "error", node.node_key, {
      reason: "collect_ai_document_send_failed",
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

// ------------------------------------------------------------
// collect_ai without AI. When the provider can't answer (no credit,
// rejected key, outage — lib/ai/availability.ts), the node keeps asking
// what it needs the way the model would: one short question per
// message for a missing field (required first), at most
// MAX_NO_AI_QUESTIONS, saving each answer as that field. Then a human
// takes over — so the node's handoff texts ("ya tengo tu información")
// are true. With AI back, the next turn just runs the model again,
// with whatever was answered already in vars.
// ------------------------------------------------------------

/** `run.vars` key holding the no-AI question state for this visit.
 *  Run-scoped only — never written to the per-contact known vars. */
export const NO_AI_FORM_VAR = "__sin_ia_formulario";

/** Same budget the model usually needs for these nodes. */
export const MAX_NO_AI_QUESTIONS = 3;

interface NoAiFormState {
  node: string;
  /** Field the last question asked for — the next reply answers it. */
  field: string;
  asked: number;
}

function readNoAiFormState(vars: Record<string, unknown>, nodeKey: string): NoAiFormState | null {
  const v = vars[NO_AI_FORM_VAR] as Partial<NoAiFormState> | undefined;
  if (!v || typeof v !== "object" || v.node !== nodeKey || typeof v.field !== "string") return null;
  return { node: v.node, field: v.field, asked: typeof v.asked === "number" ? v.asked : 1 };
}

/**
 * One short question for a field, phrased for the field keys the
 * lines' flows use; anything else falls back to its label. The
 * description's own examples ("(restaurante, hotel, etc.)") help the
 * customer answer the business-type question.
 */
export function noAiQuestion(field: ExtractionField): string {
  const label = field.label.trim();
  const description = field.description ?? "";
  const examples = description.match(/\(([^)]+)\)/)?.[1];
  switch (field.key) {
    case "equipos":
      return `¿Qué ${label.toLowerCase()} quieres cotizar?`;
    case "ciudad":
      return "¿En qué ciudad te encuentras?";
    case "rubro":
    case "tipo_proyecto":
      if (/hogar/i.test(description)) return "¿Es para tu hogar o para un negocio?";
      return examples ? `¿Qué tipo de negocio tienes? (${examples})` : "¿Qué tipo de negocio tienes?";
    case "tipo_consulta":
      return "Cuéntanos brevemente qué necesitas.";
    case "espacio_a_equipar":
      return "¿Qué espacio quieres equipar?";
    case "medidas_aproximadas":
      return "¿Qué medidas aproximadas tiene el espacio?";
    case "nombre":
      return "¿Cuál es tu nombre?";
    default:
      return `¿Nos indicas ${label.toLowerCase()}?`;
  }
}

/** Last question a collect_ai node sent (normalized) and how many times
 *  the model tried to send it again verbatim — run.vars only, no
 *  migration. See guardRepeatedCollectAiQuestion. */
export const COLLECT_AI_LAST_QUESTION_VAR = "__collect_ai_ultima_pregunta";
/** The real reason a collect_ai exit was routed to its handoff node —
 *  read by executeHandoff for the advisor's note. */
export const COLLECT_AI_HANDOFF_REASON_VAR = "__collect_ai_motivo_derivacion";
/** Verbatim repeats tolerated (each answered with a reworded question)
 *  before handing off with `repeated_question`. */
const MAX_REPEATED_QUESTIONS = 2;
/** Few questions, as in the general assistant: whatever a collect_ai
 *  node's own max_turns says, after this many customer replies the node
 *  completes if the required data is in, or goes to an advisor with
 *  what was collected. */
export const MAX_COLLECT_AI_TURNS = 3;

/** Only the question being asked — "Perfecto, ya quedó registrado.
 *  ¿Qué tipo de negocio es?" and "Gracias. ¿Qué tipo de negocio es?"
 *  are the same question for the repeat guard. */
export function collectAiQuestionKey(text: string): string {
  const start = text.lastIndexOf("¿");
  return normalizeQuestionText(start >= 0 ? text.slice(start) : text);
}

/** Lowercase, accent/punctuation/emoji-free, single-spaced — so "¿Qué
 *  tipo de espacio vas a equipar? 🙂" equals "que tipo de espacio vas a
 *  equipar". */
export function normalizeQuestionText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9ñ\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function missingCollectAiFields(
  fields: ExtractionField[],
  vars: Record<string, unknown>,
): ExtractionField[] {
  const isMissing = (f: ExtractionField) =>
    !(typeof vars[f.key] === "string" && (vars[f.key] as string).trim());
  const required = fields.filter((f) => f.required && isMissing(f));
  return required.length > 0 ? required : fields.filter(isMissing);
}

/** Longest single answer kept in the no-AI advisor brief. */
const FIELDS_BRIEF_MAX_VALUE_CHARS = 160;

/**
 * Deterministic advisor brief ("📋 Espacio: …\nMedidas: …\nNegocio: …")
 * built from the answers already saved in `run.vars`, labelled with the
 * collect_ai fields' own labels. Goes into the handoff note up front so
 * the advisor always sees what the customer said even when the AI is
 * unavailable; when the model-written brief (writeFlowHandoffBrief)
 * succeeds it replaces the whole note, so the two never pile up.
 * Null when no field has an answer. Exported for tests only.
 */
export function buildCollectedFieldsBrief(
  fields: ExtractionField[],
  vars: Record<string, unknown>,
): string | null {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const f of fields) {
    if (seen.has(f.key)) continue;
    const raw = vars[f.key];
    if (typeof raw !== "string") continue;
    const value = raw.replace(/\s+/g, " ").trim();
    if (!value) continue;
    seen.add(f.key);
    const label = f.label.trim() || f.key;
    const shown =
      value.length > FIELDS_BRIEF_MAX_VALUE_CHARS
        ? `${value.slice(0, FIELDS_BRIEF_MAX_VALUE_CHARS - 1).trimEnd()}…`
        : value;
    lines.push(`${label}: ${shown}`);
  }
  return lines.length > 0 ? `📋 ${lines.join("\n")}` : null;
}

/** Every collect_ai field in the flow, so a handoff node can label the
 *  answers gathered earlier in the run. */
function flowCollectAiFields(nodes: Map<string, FlowNodeRow> | undefined): ExtractionField[] {
  if (!nodes) return [];
  const out: ExtractionField[] = [];
  for (const n of nodes.values()) {
    if (n.node_type !== "collect_ai") continue;
    const fields = (n.config as unknown as Partial<CollectAiNodeConfig>).fields;
    if (Array.isArray(fields)) out.push(...fields);
  }
  return out;
}

/** Advisor-facing, neutral-Spanish reason for a collect_ai handoff. */
export function collectAiHandoffReasonText(
  reason: CollectAiHandoffReason,
  fields: ExtractionField[],
  vars: Record<string, unknown>,
): string {
  const labels = missingCollectAiFields(fields, vars)
    .map((f) => f.label.trim().toLowerCase())
    .filter(Boolean)
    .join(", ");
  const which = labels ? ` (${labels})` : "";
  switch (reason) {
    case "max_turns_exhausted":
      return `El bot no pudo completar los datos${which}.`;
    case "repeated_question":
      return `El cliente no respondió lo que el bot le preguntaba${which}.`;
    case "model_handoff":
      return "El asistente decidió derivar: el cliente pidió un asesor o la consulta salió de lo previsto.";
    case "empty_reply":
      return `El asistente no generó una respuesta${which}.`;
    case "provider_error":
      return "El asistente IA no estuvo disponible.";
    case "not_lead":
      return "No parece un cliente (busca trabajo, proveedor, spam u otro tema).";
  }
}

/** A different wording for the field the model keeps asking about —
 *  sent instead of repeating its question verbatim. */
function rewordedCollectAiQuestion(field: ExtractionField | undefined): string {
  if (!field) return "Disculpa, quizá no me expliqué bien. ¿Me cuentas un poco más con tus palabras?";
  const label = field.label.trim().toLowerCase();
  const examples = (field.description ?? "").match(/\(([^)]+)\)/)?.[1]?.trim();
  return examples
    ? `Disculpa, quizá no me expliqué bien 🙂 Me ayudaría saber ${label}, por ejemplo: ${examples}.`
    : `Disculpa, quizá no me expliqué bien 🙂 Me ayudaría saber ${label}. Puedes responderme en pocas palabras.`;
}

/**
 * Engine-side backstop for the prompt's "never repeat the previous
 * question" rule. Returns what to do with the model's `continue` text:
 * send it as is (new question), send a reworded one instead (the model
 * repeated itself), or hand off (it repeated itself MAX_REPEATED_QUESTIONS
 * times on the same question).
 */
async function guardRepeatedCollectAiQuestion(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  cfg: CollectAiNodeConfig,
  message: string,
): Promise<{ kind: "send"; text: string; aiGenerated: boolean } | { kind: "handoff" }> {
  const normalized = collectAiQuestionKey(message);
  const prev = run.vars[COLLECT_AI_LAST_QUESTION_VAR] as
    | { node?: string; text?: string; repeats?: number }
    | undefined;
  if (!normalized || prev?.node !== node.node_key || prev.text !== normalized) {
    await setRunVar(db, run, COLLECT_AI_LAST_QUESTION_VAR, {
      node: node.node_key,
      text: normalized,
      repeats: 0,
    });
    return { kind: "send", text: message, aiGenerated: true };
  }
  const repeats = (prev.repeats ?? 0) + 1;
  if (repeats >= MAX_REPEATED_QUESTIONS) return { kind: "handoff" };
  await setRunVar(db, run, COLLECT_AI_LAST_QUESTION_VAR, { ...prev, repeats });
  return {
    kind: "send",
    text: rewordedCollectAiQuestion(missingCollectAiFields(cfg.fields, run.vars)[0]),
    aiGenerated: false,
  };
}

async function setRunVar(
  db: AdminClient,
  run: FlowRunRow,
  key: string,
  value: unknown,
): Promise<void> {
  const newVars = { ...run.vars };
  if (value === null) delete newVars[key];
  else newVars[key] = value;
  const { error } = await db.from("flow_runs").update({ vars: newVars }).eq("id", run.id);
  if (!error) run.vars = newVars;
}

/**
 * The provider call for this turn failed (`result === null`). Saves
 * `replyText` as the answer to the question asked last on this node (if
 * any), then asks the next missing field — or hands off once nothing is
 * missing or MAX_NO_AI_QUESTIONS were asked.
 */
async function handleCollectAiWithoutAi(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  cfg: CollectAiNodeConfig,
  nodes: Map<string, FlowNodeRow>,
  replyText?: string,
): Promise<{ outcome: "advanced" | "handed_off" | "completed" }> {
  const state = readNoAiFormState(run.vars, node.node_key);
  if (state && replyText?.trim()) {
    await mergeCollectAiFields(db, run, { [state.field]: replyText.trim() });
  }
  const asked = state?.asked ?? 0;
  const isMissing = (f: ExtractionField) =>
    !(typeof run.vars[f.key] === "string" && (run.vars[f.key] as string).trim());
  const next =
    cfg.fields.find((f) => f.required && isMissing(f)) ?? cfg.fields.find((f) => isMissing(f));
  if (next && asked < MAX_NO_AI_QUESTIONS && run.conversation_id) {
    await setRunVar(db, run, NO_AI_FORM_VAR, { node: node.node_key, field: next.key, asked: asked + 1 });
    return sendCollectAiTextAndSuspend(db, run, node, noAiQuestion(next), false);
  }
  return handOffFromCollectAi(db, run, node, cfg, nodes, "provider_error");
}

/**
 * Shared conclusion of one collect_ai turn — used both by the node's
 * entry call (no intro_text configured) and by every reply while
 * suspended on it. Bumps `ai_turn_count` + merges extracted fields
 * (skipped when `result` is null — nothing to merge on a failed
 * call), sends a requested document if any, then dispatches on
 * `decideCollectAiOutcome`.
 */
async function handleCollectAiOutcome(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  cfg: CollectAiNodeConfig,
  nodes: Map<string, FlowNodeRow>,
  result: ExtractResult | null,
  /** The customer's text this turn, when there is one — only read
   *  without AI, to save it as the answer to the last question. */
  replyText?: string,
): Promise<{ outcome: "advanced" | "handed_off" | "completed" }> {
  if (!result) {
    return handleCollectAiWithoutAi(db, run, node, cfg, nodes, replyText);
  }
  await incrementAiTurnCount(db, run);
  await mergeCollectAiFields(db, run, result.fields);

  await sendCollectAiDocumentIfRequested(db, run, node, cfg, result);

  const decision = decideCollectAiOutcome({
    result,
    fields: cfg.fields,
    vars: run.vars,
    turnCount: run.ai_turn_count,
    // Without intro_text the opening question already used one model turn.
    maxTurns: Math.min(cfg.max_turns, MAX_COLLECT_AI_TURNS + (cfg.intro_text?.trim() ? 0 : 1)),
  });

  if (decision.kind === "handoff") {
    return handOffFromCollectAi(db, run, node, cfg, nodes, decision.reason, decision.message);
  }

  if (decision.kind === "complete") {
    // Same precedence rule as handOffFromCollectAi: outside business
    // hours, the configured after-hours text wins over the model's own
    // closing line, because the model has no clock and must never be
    // the one deciding time-sensitive wording. Only kicks in when the
    // node configured `handoff_fallback_text_after_hours` — unset
    // means this is skipped and behavior is identical to before.
    const afterHoursText = cfg.handoff_fallback_text_after_hours?.trim();
    const useAfterHoursText = Boolean(afterHoursText) && !isWithinBusinessHours();
    const outgoingText = useAfterHoursText
      ? fillBusinessHoursPlaceholders(afterHoursText!)
      : decision.message;
    // Tracked so the node we advance into below (often a handoff node)
    // knows a closing message already went out for this exact
    // transition and doesn't send its own on top of it — see
    // advanceFromNodeKey's `suppressHandoffCustomerMessage` doc comment.
    let sentClosingMessage = false;
    // Next stop is a handoff node that will send its own closing (it
    // knows the business hours; the model doesn't): the model's "un
    // asesor te contactará en breve" would be a second goodbye. With
    // nothing sent here, sentClosingMessage stays false and the handoff
    // node speaks.
    const handoffSpeaksNext = await handoffNodeWillSpeak(db, run, nodes, cfg.next_node_key);
    if (outgoingText && !handoffSpeaksNext) {
      try {
        const { whatsapp_message_id } = await engineSendText({
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          text: outgoingText,
          // decision.message on "complete" is always result.replyText
          // (decideCollectAiOutcome) — the model's own closing line.
          // Not AI-generated when the after-hours override wins.
          aiGenerated: !useAfterHoursText,
        });
        await logEvent(db, run.id, "message_sent", node.node_key, {
          node_type: "collect_ai",
          whatsapp_message_id,
          closing: true,
          ...(useAfterHoursText ? { after_hours_fallback: true } : {}),
        });
        sentClosingMessage = true;
      } catch (err) {
        // Best-effort — the run still completed successfully even if
        // this closing line didn't land.
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "collect_ai_closing_send_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
    await logEvent(db, run.id, "node_entered", node.node_key, {
      node_type: "collect_ai",
      collected_keys: collectAiCollectedKeys(cfg.fields, run.vars),
      ...(decision.message && handoffSpeaksNext ? { closing_left_to_handoff: true } : {}),
    });
    return advanceFromNodeKey(db, run, cfg.next_node_key, nodes, {
      suppressHandoffCustomerMessage: sentClosingMessage,
    });
  }

  // decision.kind === "continue" — decision.message is always
  // result.replyText (decideCollectAiOutcome), model-drafted. Never
  // sent verbatim twice in a row — see guardRepeatedCollectAiQuestion.
  const guarded = await guardRepeatedCollectAiQuestion(db, run, node, cfg, decision.message);
  if (guarded.kind === "handoff") {
    return handOffFromCollectAi(db, run, node, cfg, nodes, "repeated_question");
  }
  return sendCollectAiTextAndSuspend(db, run, node, guarded.text, guarded.aiGenerated);
}

/**
 * Enter a collect_ai node for the first time (advancing into it from
 * a prior node, or as a flow's entry node). Resets `ai_turn_count` to
 * 0 for this fresh visit. `intro_text`, when configured, is sent
 * verbatim (zero token cost — matches collect_input's deterministic
 * prompt_text); otherwise one extractWithReply call is made with no
 * known values yet so the model drafts the opening question itself
 * from the surrounding conversation.
 */
export async function enterCollectAiNode(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  nodes: Map<string, FlowNodeRow>,
): Promise<{ outcome: "advanced" | "handed_off" | "completed" }> {
  const cfg = node.config as unknown as CollectAiNodeConfig;
  await resetAiTurnCount(db, run);
  // A fresh visit — a no-AI question from an earlier visit doesn't count.
  if (run.vars[NO_AI_FORM_VAR] !== undefined) await setRunVar(db, run, NO_AI_FORM_VAR, null);
  if (run.vars[COLLECT_AI_LAST_QUESTION_VAR] !== undefined) {
    await setRunVar(db, run, COLLECT_AI_LAST_QUESTION_VAR, null);
  }

  // AI known to be down: skip the intro (it opens a conversation only
  // the model can carry on) and go straight to the no-AI question.
  if (await isAiKnownUnavailable(db, run.account_id)) {
    return handleCollectAiWithoutAi(db, run, node, cfg, nodes);
  }

  if (cfg.intro_text && cfg.intro_text.trim()) {
    // Author-written, static — not the model.
    return sendCollectAiTextAndSuspend(
      db,
      run,
      node,
      interpolateVars(cfg.intro_text, run.vars),
      false,
    );
  }

  const result = await runCollectAiTurn(db, run, cfg, node.node_key);
  return handleCollectAiOutcome(db, run, node, cfg, nodes, result);
}

/**
 * Process one customer text reply while suspended on a collect_ai
 * node. Exported (alongside `enterCollectAiNode`) as the two seams
 * `engine.test.ts` drives directly with `extractWithReply` mocked —
 * together they cover the full collect_ai lifecycle without needing
 * to fixture the rest of the dispatch pipeline (flows/flow_nodes
 * lookups, idempotency, the bot-eligibility gate, etc.).
 */
export async function handleCollectAiReply(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  nodes: Map<string, FlowNodeRow>,
  replyText?: string,
): Promise<{ outcome: "advanced" | "handed_off" | "completed" }> {
  const cfg = node.config as unknown as CollectAiNodeConfig;
  const result = await runCollectAiTurn(db, run, cfg, node.node_key);
  return handleCollectAiOutcome(db, run, node, cfg, nodes, result, replyText);
}

/**
 * Handle a non-text reply (image/audio/sticker/video with no caption)
 * while suspended on a collect_ai node. Exported alongside
 * `handleCollectAiReply` as its own testable seam — kept separate
 * rather than folded into `handleCollectAiReply` so this guard-and-skip
 * path doesn't ripple into that function's existing signature/tests.
 * Never calls extractWithReply: no provider call, no ai_turn_count
 * spent — just the node's configured (or default) fixed reply, reusing
 * the same send-and-stay-suspended helper as intro_text/continue.
 */
export async function handleCollectAiNonTextReply(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<{ outcome: "advanced" | "completed" }> {
  const cfg = node.config as unknown as CollectAiNodeConfig;
  const text = cfg.non_text_reply_text?.trim() || DEFAULT_NON_TEXT_REPLY_TEXT;
  // Fixed reply (author-configured or the hardcoded default) — not the model.
  return sendCollectAiTextAndSuspend(db, run, node, text, false);
}

/**
 * Handle a blank-text reply while suspended on a collect_ai node —
 * the same situation `handleCollectAiNonTextReply` handles, except
 * this is the entry point when the reply carries `audio` (a voice
 * note specifically): attempts a transcription first, before falling
 * back to the fixed non-text reply. Exported alongside
 * `handleCollectAiNonTextReply` as its own testable seam, same reason:
 * keeps `handleReplyForActiveRun` from having to fixture the gate/
 * transcription logic just to exercise its own dispatch.
 *
 * Same gate as `dispatchInboundToAiReply`'s own audio handling
 * (lib/ai/auto-reply.ts): `transcribeAudioEnabled` and
 * `embeddingsApiKey` both required, treated as "off" otherwise — never
 * an error. `transcribeInboundAudio` never throws and returns `null`
 * for every failure mode (download error, transcription error, empty
 * transcript), all of which fall through to the exact same
 * `handleCollectAiNonTextReply` call as when there's no audio at all.
 *
 * On a usable transcript, does NOT pass it to `handleCollectAiReply` —
 * that function never takes reply text as a parameter; it always
 * re-reads the conversation via `buildConversationContext`, which
 * already surfaces a transcribed audio message as if it were text
 * (see context.ts). Persisting the transcript (inside
 * `transcribeInboundAudio`) is the entire job here.
 *
 * `isImageMessage` is the same idea, simpler: unlike audio, there's no
 * secondary key and no transcription-equivalent step to attempt — the
 * webhook already persisted the image's Storage copy synchronously
 * (piece b) before this ever runs, so the gate is just `visionEnabled`.
 * On success, `handleCollectAiReply` re-reads `buildConversationContext`
 * (now with `includeImages`, via `runCollectAiTurn`), which already
 * surfaces the persisted image as vision content — nothing else to do
 * here. Mutually exclusive with the `audio` branch — a single inbound
 * is never both.
 */
export async function handleCollectAiBlankReply(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  nodes: Map<string, FlowNodeRow>,
  audio?: InboundAudioRef,
  isImageMessage?: boolean,
): Promise<{ outcome: "advanced" | "handed_off" | "completed" }> {
  if (audio) {
    if (await transcribeCollectAiAudio(db, run, audio)) {
      return handleCollectAiReply(db, run, node, nodes);
    }
  } else if (isImageMessage) {
    const config = await loadAiConfig(db, run.account_id);
    if (config?.visionEnabled) {
      return handleCollectAiReply(db, run, node, nodes);
    }
  }
  return handleCollectAiNonTextReply(db, run, node);
}

/** Transcribe a voice note received on a collect_ai node — same gate as
 *  handleCollectAiBlankReply. True when a usable transcript was saved. */
async function transcribeCollectAiAudio(
  db: AdminClient,
  run: FlowRunRow,
  audio: InboundAudioRef,
): Promise<boolean> {
  try {
    const config = await loadAiConfig(db, run.account_id);
    if (!config?.transcribeAudioEnabled || !config.embeddingsApiKey) return false;
    const transcript = await transcribeInboundAudio(db, {
      accountId: run.account_id,
      audio,
      embeddingsApiKey: config.embeddingsApiKey,
    });
    return Boolean(transcript);
  } catch {
    return false;
  }
}

/**
 * One collect_ai turn for everything the customer sent since the bot
 * last wrote (the burst): one extraction + one reply when any of it is
 * usable (text, a transcribed voice note, a photo with vision on);
 * otherwise the fixed non-text reply — once per batch of files, not
 * once per file. `own` is the inbound that triggered this turn (absent
 * on a rerun / cron recovery, where only the burst is read — `scope`
 * then says which messages are still unanswered, and when there are
 * none the turn does nothing).
 */
/** El chat pasó a reclamo mientras esperaba esta ventana (lib/ai/reclamo.ts). */
async function atendidoComoReclamo(db: AdminClient, run: FlowRunRow): Promise<boolean> {
  if (!run.conversation_id || !run.contact_id) return false;
  return atenderReclamoVigente(db, {
    accountId: run.account_id,
    userId: run.user_id,
    conversationId: run.conversation_id,
    contactId: run.contact_id,
  });
}

async function collectAiTurnForBurst(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  nodes: Map<string, FlowNodeRow>,
  own: { text: string; hasUsableContent: boolean; isImageMessage: boolean } | null,
  scope: BurstScope = {},
): Promise<"advanced" | "handed_off" | "completed"> {
  if (await atendidoComoReclamo(db, run)) return "handed_off";
  let usable = Boolean(own?.hasUsableContent);
  if (!usable) {
    const burst = run.conversation_id
      ? await summarizePendingBurst(db, run.conversation_id, own ? {} : scope)
      : null;
    // Nothing unanswered (e.g. the previous turn already covered it):
    // never send the file notice to a customer who wrote text.
    if (!own && burst && burst.count === 0) return "advanced";
    usable = Boolean(burst?.hasText);
    if (!usable && (burst?.hasImage || own?.isImageMessage)) {
      try {
        usable = Boolean((await loadAiConfig(db, run.account_id))?.visionEnabled);
      } catch {
        usable = false;
      }
    }
  }
  if (usable) {
    return (await handleCollectAiReply(db, run, node, nodes, own?.text || undefined)).outcome;
  }
  const cfg = node.config as unknown as CollectAiNodeConfig;
  const noticeText = cfg.non_text_reply_text?.trim() || DEFAULT_NON_TEXT_REPLY_TEXT;
  if (run.conversation_id && (await lastBusinessMessageIs(db, run.conversation_id, noticeText))) {
    return "advanced"; // already told — still waiting on this node
  }
  return (await handleCollectAiNonTextReply(db, run, node)).outcome;
}

/**
 * collect_ai entry from handleReplyForActiveRun, debounced with the same
 * per-conversation window as the general auto-reply (lib/ai/debounce.ts):
 * several quick messages in a row get ONE extraction and ONE reply
 * instead of one per message. A follower returns `debounced` (consumed —
 * the owner answers for it). If messages keep arriving while the owner
 * is answering, it runs once more for only those messages: through this
 * node while the run still waits on it, through the collect_ai node the
 * run moved to, or — when the run left collect_ai (advanced to another
 * kind of node, completed, handed off) — through the general assistant,
 * since the flow already consumed them and nobody else would answer.
 */
async function handleCollectAiInboundDebounced(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  nodes: Map<string, FlowNodeRow>,
  message: Extract<ParsedInbound, { kind: "text" }>,
): Promise<DispatchInboundResult> {
  // A voice note is transcribed by its own delivery before joining the
  // burst, so the owner already finds the transcript in the context.
  const transcribed =
    !message.text.trim() && message.audio
      ? await transcribeCollectAiAudio(db, run, message.audio)
      : false;
  const own = {
    text: message.text,
    hasUsableContent: Boolean(message.text.trim()) || transcribed,
    isImageMessage: Boolean(message.isImageMessage),
  };

  if (!run.conversation_id) {
    const outcome = await collectAiTurnForBurst(db, run, node, nodes, own);
    return { consumed: true, flow_run_id: run.id, outcome };
  }

  let outcome: "advanced" | "handed_off" | "completed" = "advanced";
  const conversationId = run.conversation_id;
  const role = await runDebounced(db, conversationId, async ({ rerunSince }) => {
    if (rerunSince === null) {
      outcome = await collectAiTurnForBurst(db, run, node, nodes, own);
      return;
    }
    // Un reclamo se atiende aunque el flujo ya haya hecho su traspaso.
    if (await atendidoComoReclamo(db, run)) return;
    // Rerun for messages that arrived meanwhile — the run may have
    // advanced or ended during the previous turn. A handoff means an
    // advisor takes over: the bot must not answer what came in after it.
    if (outcome === "handed_off" || !run.contact_id) return;
    const current = await loadActiveRunForContact(db, run.account_id, run.contact_id);
    // Same run only: `nodes` belongs to this run's flow.
    const currentNode =
      current?.id !== run.id || !current.current_node_key
        ? undefined
        : current.current_node_key === node.node_key
          ? node
          : nodes.get(current.current_node_key);
    if (current && currentNode?.node_type === "collect_ai") {
      outcome = await collectAiTurnForBurst(db, current, currentNode, nodes, null, {
        since: rerunSince,
      });
      return;
    }
    await runAutoReplyForPendingBurst(
      {
        accountId: run.account_id,
        conversationId,
        contactId: run.contact_id,
        configOwnerUserId: run.user_id,
      },
      rerunSince,
    );
  });
  if (role === "follower") {
    return { consumed: true, flow_run_id: run.id, outcome: "debounced" };
  }
  return { consumed: true, flow_run_id: run.id, outcome };
}

/**
 * Cron-sweep entry (/api/flows/cron): when an orphaned debounce window
 * belongs to a contact whose active run is waiting on a collect_ai node,
 * answer it through that node — not through the general assistant.
 * Returns false when there's no such run (the caller then uses the
 * general auto-reply). Never throws.
 */
export async function recoverCollectAiDebounce(
  accountId: string,
  contactId: string,
): Promise<boolean> {
  const db = supabaseAdmin();
  try {
    const run = await loadActiveRunForContact(db, accountId, contactId);
    if (!run?.current_node_key) return false;
    const nodes = await loadAllNodes(db, run.flow_id);
    const node = nodes.get(run.current_node_key);
    if (!node || node.node_type !== "collect_ai") return false;
    await collectAiTurnForBurst(db, run, node, nodes, null, { orphaned: true });
    return true;
  } catch (err) {
    console.error(
      "[flows] collect_ai debounce recovery failed:",
      err instanceof Error ? err.message : err,
    );
    return true; // it was a collect_ai run — don't let the general bot answer over it
  }
}

/**
 * Cooldown (minutes) before a new handoff outcome for the same
 * conversation is treated as genuine again, instead of a duplicate of
 * one the customer already saw. Shared by all three handoff exits —
 * `executeHandoff`, `handOffFromCollectAi`, and the generic
 * `fallback_policy` "handoff" action — via `wasHandedOffRecently`.
 *
 * Why this exists: `isConversationBotEligible` deliberately lets a
 * flow keep reacting to a PENDING, unclaimed conversation (see its own
 * doc comment) so a customer nobody has picked up yet isn't left
 * stranded. But a `returning_message` trigger starts a brand-new flow
 * run on every single inbound message, and once a topics/menu node's
 * options are all exhausted (`all_selected_node_key`) that new run
 * often lands right back on a handoff node — so a customer who is
 * ALREADY queued and just sends "hola" again a few seconds later used
 * to get the exact same "un asesor va a continuar tu consulta" message
 * again, and the agent-facing pending note got rewritten again, every
 * single time. 30 minutes is long enough to absorb a burst of
 * check-ins while queued, short enough that a customer coming back
 * after a real gap still gets a fresh, visible acknowledgment.
 */
const HANDOFF_DUPLICATE_COOLDOWN_MINUTES = 30;

/**
 * True when this conversation already logged a `handoff` flow_run_event
 * within `HANDOFF_DUPLICATE_COOLDOWN_MINUTES`, across ANY flow_run —
 * a returning customer gets a brand-new run each time (see
 * `HANDOFF_DUPLICATE_COOLDOWN_MINUTES`'s doc comment), so this can't
 * just check the CURRENT run's own events. Reuses `flow_run_events`
 * (already written by every handoff exit) instead of adding a new
 * column — the existing audit trail already answers "when did this
 * conversation last actually hand off", and unlike `conversations.updated_at`
 * it can't be bumped by unrelated activity (a plain inbound message
 * touches that column too, which would make it useless as a cooldown
 * anchor here).
 *
 * `false` on a DB read failure — fails toward the customer still
 * getting a real, visible response rather than silently swallowing a
 * genuine handoff, same convention as this file's other guard checks
 * (e.g. `isConversationBotEligible`, `loadActiveRunForContact`).
 */
async function wasHandedOffRecently(
  db: AdminClient,
  conversationId: string,
): Promise<boolean> {
  const cutoff = new Date(
    Date.now() - HANDOFF_DUPLICATE_COOLDOWN_MINUTES * 60 * 1000,
  ).toISOString();
  const { data, error } = await db
    .from("flow_run_events")
    .select("id, flow_runs!inner(conversation_id)")
    .eq("event_type", "handoff")
    .eq("flow_runs.conversation_id", conversationId)
    .gte("created_at", cutoff)
    .limit(1);
  if (error) return false;
  return Boolean(data && data.length > 0);
}

/**
 * True when advancing to `nodeKey` lands on a handoff node that will
 * send its own customer-facing closing (executeHandoff) — i.e. it is a
 * handoff node and not within the duplicate cooldown (where it stays
 * silent). A collect_ai about to hand over to such a node must not send
 * its own goodbye too, or the customer reads two in a row; the handoff
 * node's text is the one that knows the business hours.
 */
async function handoffNodeWillSpeak(
  db: AdminClient,
  run: FlowRunRow,
  nodes: Map<string, FlowNodeRow>,
  nodeKey: string | null | undefined,
): Promise<boolean> {
  if (!nodeKey || nodes.get(nodeKey)?.node_type !== "handoff") return false;
  if (!run.conversation_id || !run.contact_id) return false;
  return !(await wasHandedOffRecently(db, run.conversation_id));
}

async function executeHandoff(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  // True when the caller already sent its own hours-aware closing
  // message for this exact transition (see advanceFromNodeKey's
  // `suppressHandoffCustomerMessage` doc comment) — skips ONLY the
  // customer-visible send below; markConversationPendingHandoff still
  // always runs.
  suppressCustomerMessage = false,
  nodes?: Map<string, FlowNodeRow>,
): Promise<void> {
  const cfg = node.config as {
    assign_to?: string;
    note?: string;
    customer_message?: string;
    customer_message_after_hours?: string;
  };
  // Duplicate guard: a customer already queued for a human who sends
  // another message within the cooldown must NOT get the same "un
  // asesor va a continuar tu consulta" message again — see
  // wasHandedOffRecently's doc comment. Only the CUSTOMER-VISIBLE send
  // is skipped; markConversationPendingHandoff below still always
  // runs — it's what keeps the conversation correctly `pending` with
  // `ai_autoreply_disabled: true` (insertAndAdvanceRun unconditionally
  // resets both to "open"/false at the top of every new run, duplicate
  // or not, so skipping this write would wrongly leave a duplicate
  // run's conversation looking "open" and re-eligible for AI auto-reply
  // even though a human still hasn't claimed it).
  const isDuplicate = run.conversation_id
    ? await wasHandedOffRecently(db, run.conversation_id)
    : false;
  // After-hours wins over everything else, same precedence rule as
  // collect_ai's own handoff_fallback_text_after_hours (see
  // handOffFromCollectAi) — only a human/config, never a static
  // author-written string meant for business hours, should decide
  // time-sensitive wording.
  const outOfHours = !isWithinBusinessHours();
  const outgoingMessage = outOfHours
    ? fillBusinessHoursPlaceholders(
        cfg.customer_message_after_hours?.trim() || DEFAULT_HANDOFF_CUSTOMER_MESSAGE_AFTER_HOURS,
      )
    : cfg.customer_message?.trim() || DEFAULT_HANDOFF_CUSTOMER_MESSAGE;
  // Interpolated so a note like "Quiere agendar visita para
  // {{vars.visita_dia}} a las {{vars.visita_hora}}" actually shows the
  // customer's answers in the agent-facing summary, instead of the
  // literal template — the only place besides customer-facing prompts
  // this file uses interpolateVars.
  const authorNote = cfg.note ? interpolateVars(cfg.note, run.vars) : null;
  // Arrived here from a collect_ai that couldn't finish: lead with the
  // real reason, not just this node's generic note.
  const collectAiReason = run.vars[COLLECT_AI_HANDOFF_REASON_VAR] as
    | { target?: string; text?: string }
    | undefined;
  const reasonText =
    collectAiReason?.target === node.node_key && collectAiReason.text
      ? `Motivo: ${collectAiReason.text}`
      : null;
  const note = [reasonText, authorNote].filter(Boolean).join(" ") || null;
  const handoffHeadline = note
    ? `🤖 El bot derivó la conversación a un asesor: ${note}`
    : "🤖 El bot derivó la conversación a un asesor.";
  // Answers gathered by the flow's collect_ai nodes, without AI — the
  // advisor sees them even when the model brief can't be written.
  const fieldsBrief = buildCollectedFieldsBrief(flowCollectAiFields(nodes), run.vars);
  const handoffSummary = fieldsBrief ? `${handoffHeadline}\n${fieldsBrief}` : handoffHeadline;
  // No number yet: hold the handoff and ask for it (see
  // holdFlowHandoffForPhone); the author's text goes out once it arrives.
  const hold = isDuplicate
    ? "proceed"
    : await holdFlowHandoffForPhone(db, {
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id,
        contactId: run.contact_id,
        summary: handoffSummary,
        options: {
          closing: cfg.customer_message,
          closingAfterHours: cfg.customer_message_after_hours,
          assignTo: cfg.assign_to,
        },
      });
  if (hold === "held") {
    await logEvent(db, run.id, "message_sent", node.node_key, {
      reason: "handoff_awaiting_phone",
      note: cfg.note ?? null,
    });
    await endRun(db, run.id, "handed_off", "handoff_node_awaiting_phone");
    return;
  }
  // Sent BEFORE the DB-side handoff writes — best-effort, mirrors every
  // other closing-message send in this file (a failure here is logged
  // but must never block the handoff itself from completing).
  if (!isDuplicate && !suppressCustomerMessage && run.conversation_id && run.contact_id) {
    try {
      await engineSendText({
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id,
        contactId: run.contact_id,
        text:
          hold === "give_up"
            ? await giveUpTextForContact(db, run.contact_id)
            : await handoffTextForContact(db, run.contact_id, outgoingMessage),
      });
    } catch (err) {
      await logEvent(db, run.id, "error", node.node_key, {
        reason: "handoff_customer_message_send_failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (run.conversation_id) {
    await markConversationPendingHandoff(db, run.conversation_id, handoffSummary, cfg.assign_to);
  }
  await logEvent(db, run.id, "handoff", node.node_key, {
    note: cfg.note ?? null,
    assigned_to: cfg.assign_to ?? null,
    ...(isDuplicate ? { duplicate: true } : {}),
  });
  await endRun(db, run.id, "handed_off", isDuplicate ? "handoff_node_duplicate" : "handoff_node");
}

/**
 * Resolve a condition node's subject value from DB / run state, then
 * call the pure `evaluateConditionPredicate`. Splits out so the
 * predicate itself stays unit-testable without a Supabase mock.
 *
 * Subject sources:
 *   - `var` → `flow_runs.vars[subject_key]` (captured by collect_input
 *     or http_fetch in v2).
 *   - `tag` → present iff `contact_tags(contact_id, tag_id)` exists.
 *     `subject_key` IS the tag UUID; the SELECT returns 1 row or 0.
 *   - `contact_field` → one of name/email/phone/company on `contacts`.
 */
/** Exported for tests only. */
export async function evaluateConditionNode(
  db: AdminClient,
  run: FlowRunRow,
  cfg: ConditionNodeConfig,
): Promise<boolean> {
  let subjectValue: string | undefined;
  if (cfg.subject === "var") {
    const v = run.vars[cfg.subject_key];
    subjectValue = typeof v === "string" ? v : v === undefined ? undefined : String(v);
  } else if (cfg.subject === "tag") {
    const { count } = await db
      .from("contact_tags")
      .select("contact_id", { count: "exact", head: true })
      .eq("contact_id", run.contact_id!)
      .eq("tag_id", cfg.subject_key);
    // For tags, "present" really is the only meaningful test — the
    // `present`/`absent` operators are the natural fit. equals/contains
    // against a tag UUID would still work mechanically (compare its
    // existence to the value).
    subjectValue = (count ?? 0) > 0 ? cfg.subject_key : undefined;
  } else {
    const ALLOWED = ["name", "email", "phone", "company"] as const;
    type AllowedField = (typeof ALLOWED)[number];
    if (!ALLOWED.includes(cfg.subject_key as AllowedField)) {
      throw new Error(`unsupported contact_field: ${cfg.subject_key}`);
    }
    const { data } = await db
      .from("contacts")
      .select("*")
      .eq("id", run.contact_id!)
      .maybeSingle();
    const row = data as Record<string, unknown> | null;
    // Instagram / Messenger keep `phone` NULL on purpose (migration 081);
    // the number the customer typed is `contact_phone` (086), same digits
    // shape ("51926843129"), so the welcome's phone gate and its Peru /
    // foreign branch work the same as on WhatsApp.
    const social = typeof row?.channel === "string" && row.channel !== "whatsapp";
    const raw =
      cfg.subject_key === "phone" && social ? row?.contact_phone : row?.[cfg.subject_key];
    subjectValue = typeof raw === "string" && raw.length > 0 ? raw : undefined;
  }
  return evaluateConditionPredicate({
    operator: cfg.operator,
    subjectValue,
    configValue: cfg.value,
  });
}

/**
 * Tiny `{{vars.foo}}` interpolation. Used by send_message + collect_input
 * prompt text so a captured `name` can show up in the next prompt
 * ("Thanks {{vars.name}}, what's your email?"). Missing vars render as
 * empty string — the same behavior as the automations engine.
 */
function interpolateVars(template: string, vars: Record<string, unknown>): string {
  if (!template) return "";
  return template.replace(/\{\{vars\.([a-zA-Z0-9_]+)\}\}/g, (_, key) => {
    const v = vars[key];
    return v === undefined || v === null ? "" : String(v);
  });
}

/**
 * A flow handoff for a contact with no number on file (WhatsApp phone or social contact_phone) is never
 * told an advisor writes back: it's put on hold and the customer is asked
 * for the number (lib/ai/awaiting-phone.ts) — not `pending`, bot still
 * on. The general assistant repeats the ask on the next messages and the
 * webhook completes the handoff (closing text in `options`, pending,
 * 📋 brief) once the number arrives. Outcomes:
 *   - 'proceed': the contact has a number (or the column of 086 is missing) — normal handoff.
 *   - 'held': asked, or another actor already dealt with the held handoff —
 *     the caller ends its run and does nothing else.
 *   - 'give_up': MAX_PHONE_ASKS asks unanswered — normal handoff, but
 *     with the give-up line (giveUpTextForContact) instead of the closing text.
 */
async function holdFlowHandoffForPhone(
  db: AdminClient,
  args: {
    accountId: string;
    userId: string;
    conversationId: string | null | undefined;
    contactId: string | null | undefined;
    summary: string;
    options?: HeldHandoffOptions;
  },
): Promise<"proceed" | "held" | "give_up"> {
  if (!args.conversationId || !args.contactId) return "proceed";
  if (!(await contactNeedsPhone(db, args.contactId))) return "proceed";
  const result = await askPhoneBeforeHandoff(db, {
    accountId: args.accountId,
    conversationId: args.conversationId,
    contactId: args.contactId,
    userId: args.userId,
    summary: args.summary,
    options: args.options,
  });
  return result === "give_up" ? "give_up" : "held";
}

/**
 * Shared conversation-side effect of every flow handoff (collect_ai's
 * own handoff, a `handoff` node, or fallback_policy exhaustion): mark
 * the thread `pending` AND disable the general assistant's auto-reply
 * on it in the SAME write. The two must always move together — a
 * handoff the customer was just told about ("un asesor va a continuar
 * contigo") must never leave one of the two systems (Flows vs the AI
 * auto-reply) still willing to answer while the other has already
 * stood down.
 *
 * Bug this fixes: a flow-side handoff used to only set `status`, never
 * `ai_autoreply_disabled` — so `dispatchInboundToAiReply` (which only
 * ever checks `ai_autoreply_disabled`/`assigned_agent_id`, never
 * `status`) kept answering new free-text messages on a thread the flow
 * had already told the customer a human would take over.
 */
async function markConversationPendingHandoff(
  db: AdminClient,
  conversationId: string,
  summary: string,
  assignTo?: string,
  opciones: { casoAtc?: boolean } = {},
): Promise<void> {
  // Surface the handed-off chat like a fresh WhatsApp message — top of
  // the inbox + unread badge (see lib/conversations/attention.ts).
  const { data: current } = await db
    .from("conversations")
    .select("unread_count, account_id, contact_id, assigned_agent_id, ai_handoff_summary")
    .eq("id", conversationId)
    .maybeSingle();
  // Instagram / Messenger: the number the customer typed, for the team.
  const phoneNote =
    typeof current?.contact_id === "string"
      ? socialPhoneNote(await loadContactPhoneState(db, current.contact_id))
      : "";
  // Simulador "Probar bot" (lib/modo-prueba): sin asignar asesor ni
  // marcar no leído; el simulador muestra una nota en su lugar.
  const prueba = await esConversacionPrueba(db, conversationId);
  const update: Record<string, unknown> = {
    ...(prueba ? {} : attentionFields(current?.unread_count)),
    status: "pending",
    ai_autoreply_disabled: true,
    // Conserva las notas de la derivación automática (asesor XLR8, cola).
    ai_handoff_summary: conservarNotasDerivacion(
      current?.ai_handoff_summary as string | null | undefined,
      phoneNote && !summary.includes(phoneNote) ? `${summary}\n${phoneNote}` : summary,
    ),
    updated_at: new Date().toISOString(),
  };
  // A Community Manager only owns Messenger/Instagram chats — the DB
  // trigger would reject the whole write, so hand off unassigned instead.
  // Ya derivada a un asesor (derivación automática): no se le quita. El
  // perfil "@" (chats sin número) cuenta como sin asesor.
  if (
    assignTo &&
    !prueba &&
    !(await asesorReal(db, current?.assigned_agent_id as string | null | undefined)) &&
    (await canAssignAgentToConversation(db, assignTo, conversationId))
  ) {
    update.assigned_agent_id = assignTo;
  }
  await db.from("conversations").update(update).eq("id", conversationId);
  // Caso ATC (fin de semana, no cliente): el simulador ya dejó la nota
  // "Detectado como … iría a ATC"; "pasaría a un asesor" la contradiría.
  const sinNotaAsesor = prueba && opciones.casoAtc === true;
  if (prueba && !sinNotaAsesor) await registrarNotaPrueba(db, conversationId, NOTA_TRASPASO);
  // Same advisor brief ("📋 Producto: …, Distrito: …") the free AI leaves
  // on its handoffs — without it a menu/collect_ai handoff only showed
  // the node's generic author note. `summary` stays as the fallback.
  if (current?.account_id) {
    await writeFlowHandoffBrief(db, current.account_id as string, conversationId, phoneNote);
  }
  // Derivación automática al PHP XLR8 (lib/derivacion-auto.ts), en
  // segundo plano y una sola vez por conversación. En prueba solo deja la
  // nota "a un asesor": un caso ATC no la lleva.
  if (!sinNotaAsesor) programarDerivacionAuto(db, conversationId);
}

/** Best-effort: a missing/inactive AI config or a model failure keeps
 *  the deterministic note — the handoff itself never depends on it. */
async function writeFlowHandoffBrief(
  db: AdminClient,
  accountId: string,
  conversationId: string,
  appendNote = "",
): Promise<void> {
  try {
    const config = await loadAiConfig(db, accountId);
    if (!config) return;
    await writeHandoffBrief(db, { accountId, conversationId, config, ...(appendNote ? { appendNote } : {}) });
  } catch (err) {
    console.error(
      "[flows] handoff brief failed:",
      err instanceof Error ? err.message : err,
    );
  }
}

/** True when a free-text inbound explicitly asks for a person — see
 *  HUMAN_REQUEST_KEYWORDS. */
function isHumanRequest(message: ParsedInbound): boolean {
  return (
    message.kind === "text" &&
    matchesKeywordTrigger(message.text, {
      keywords: HUMAN_REQUEST_KEYWORDS,
      match_type: "word",
    })
  );
}

/** The customer typed "humano"/"asesor"/etc. — skip the flow entirely
 *  (ending the active run, if any), acknowledge once, and queue the
 *  conversation for a human, same as a handoff node would. */
async function handOffOnHumanRequest(
  db: AdminClient,
  input: DispatchInboundInput,
  activeRun: FlowRunRow | null,
): Promise<DispatchInboundResult> {
  const isDuplicate = await wasHandedOffRecently(db, input.conversationId);
  const text = input.message.kind === "text" ? input.message.text.trim() : "";
  const handoffSummary = `🙋 El cliente pidió hablar con un asesor ("${text.slice(0, 80)}").`;
  // No number yet: hold the handoff and ask for it (holdFlowHandoffForPhone).
  const hold = isDuplicate
    ? "proceed"
    : await holdFlowHandoffForPhone(db, {
        accountId: input.accountId,
        userId: input.userId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        summary: handoffSummary,
      });
  if (hold === "held") {
    if (activeRun) {
      await logEvent(db, activeRun.id, "message_sent", activeRun.current_node_key, {
        reason: "customer_requested_human_awaiting_phone",
      });
      await endRun(db, activeRun.id, "handed_off", "customer_requested_human_awaiting_phone");
    }
    return { consumed: true, flow_run_id: activeRun?.id, outcome: "handed_off" };
  }
  if (!isDuplicate) {
    try {
      await engineSendText({
        accountId: input.accountId,
        userId: input.userId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        text:
          hold === "give_up"
            ? await giveUpTextForContact(db, input.contactId)
            : await handoffTextForContact(
                db,
                input.contactId,
                isWithinBusinessHours()
                  ? DEFAULT_HANDOFF_CUSTOMER_MESSAGE
                  : fillBusinessHoursPlaceholders(DEFAULT_HANDOFF_CUSTOMER_MESSAGE_AFTER_HOURS),
              ),
        aiGenerated: false,
      });
    } catch (err) {
      console.error(
        "[flows] human-request ack send failed:",
        err instanceof Error ? err.message : err,
      );
    }
  }
  if (activeRun) {
    await logEvent(db, activeRun.id, "handoff", activeRun.current_node_key, {
      reason: "customer_requested_human",
    });
    await endRun(db, activeRun.id, "handed_off", "customer_requested_human");
  }
  await markConversationPendingHandoff(db, input.conversationId, handoffSummary);
  return { consumed: true, flow_run_id: activeRun?.id, outcome: "handed_off" };
}

async function endRun(
  db: AdminClient,
  runId: string,
  status: "completed" | "handed_off" | "timed_out" | "failed",
  reason: string,
): Promise<void> {
  await db
    .from("flow_runs")
    .update({
      status,
      ended_at: new Date().toISOString(),
      end_reason: reason,
    })
    .eq("id", runId);
}

/** True for the "solo atendemos Perú" notice: a send_buttons node whose
 *  only button is the Perú confirmation ("Sí, estoy en Perú"). */
export function isPeruNoticeNode(node: Pick<FlowNodeRow, "node_type" | "config"> | null | undefined): boolean {
  if (!node || node.node_type !== "send_buttons") return false;
  const buttons = (node.config as unknown as Partial<SendButtonsNodeConfig> | null)?.buttons ?? [];
  return buttons.length === 1 && /\bperu\b/.test(foldDiacritics((buttons[0]?.title ?? "").toLowerCase()));
}

/**
 * Active run of this contact waiting on the "solo atendemos Perú" notice
 * (isPeruNoticeNode), or null. Used by lib/extranjero-fuera-peru.ts to
 * catch a typed "No" before the flow treats it as an unmatched reply.
 */
export async function findPeruNoticeRun(accountId: string, contactId: string): Promise<string | null> {
  const db = supabaseAdmin();
  const run = await loadActiveRunForContact(db, accountId, contactId);
  if (!run?.current_node_key) return null;
  const { data } = await db
    .from("flow_nodes")
    .select("node_type, config")
    .eq("flow_id", run.flow_id)
    .eq("node_key", run.current_node_key)
    .maybeSingle();
  return isPeruNoticeNode(data as Pick<FlowNodeRow, "node_type" | "config"> | null) ? run.id : null;
}

/**
 * A foreign number whose message asks for an advisor before anyone asked
 * where they are: sends the "solo atendemos Perú" notice (the question)
 * instead of handing off. Returns null — the usual handoff continues —
 * for a Peruvian or unknown number, a customer who already said where
 * they are, one who already got the notice, or a line without it.
 */
async function askPeruBeforeHandoff(
  db: AdminClient,
  input: DispatchInboundInput,
): Promise<DispatchInboundResult | null> {
  try {
    const { data: contact } = await db
      .from("contacts")
      .select("phone")
      .eq("id", input.contactId)
      .maybeSingle();
    if (!esNumeroExtranjero((contact as { phone?: string | null } | null)?.phone)) return null;

    const { data: flows } = await db
      .from("flows")
      .select("id")
      .eq("account_id", input.accountId)
      .eq("status", "active")
      .order("created_at", { ascending: true });
    for (const { id: flowId } of (flows ?? []) as { id: string }[]) {
      const nodes = await loadAllNodes(db, flowId);
      const notice = [...nodes.values()].find((n) => isPeruNoticeNode(n));
      if (!notice) continue;
      // Asked once already (any earlier run of this flow went through it).
      const { data: runs, error } = await db
        .from("flow_runs")
        .select("id")
        .eq("flow_id", flowId)
        .eq("contact_id", input.contactId)
        .limit(1);
      if (error || (runs && runs.length > 0)) return null;
      const where = await verificadorPeruOpenAi(db)({
        accountId: input.accountId,
        conversationId: input.conversationId,
      });
      if (where === "peru" || where === "fuera_de_peru") return null;
      const started = await startFlowRunAtNode({
        accountId: input.accountId,
        flowId,
        nodeKey: notice.node_key,
        contactId: input.contactId,
        conversationId: input.conversationId,
        startedVia: { reason: "foreign_number_asked_for_advisor" },
      });
      return started.consumed ? started : null;
    }
  } catch (err) {
    console.error(
      "[flows] askPeruBeforeHandoff failed:",
      err instanceof Error ? err.message : err,
    );
  }
  return null;
}

/** Ends the Perú-notice run once the customer said they are not in Perú. */
export async function endPeruNoticeRun(runId: string): Promise<void> {
  await endRun(supabaseAdmin(), runId, "completed", "extranjero_fuera_peru");
}

// ============================================================
// The synchronous advance loop. Walks through auto-advance nodes
// until it hits one that suspends (send_buttons/send_list) or
// terminates (handoff/end). Each suspending node persists the
// new current_node_key before returning.
// ============================================================

async function advanceFromNodeKey(
  db: AdminClient,
  run: FlowRunRow,
  startNodeKey: string,
  nodes: Map<string, FlowNodeRow>,
  // `suppressHandoffCustomerMessage`: true when the caller (a
  // collect_ai node's "complete" or "handoff" exit) already sent its
  // own customer-facing closing message for THIS transition — e.g.
  // handOffFromCollectAi or handleCollectAiOutcome's "complete"
  // branch, both of which pick one hours-aware message and then hand
  // off straight into a `handoff_node_key`/`next_node_key` that may
  // itself be a `node_type: "handoff"` node. Without this,
  // executeHandoff (below) would independently re-check business
  // hours and send a SECOND, possibly contradictory message for the
  // same handoff. Only applies to the very first node this call
  // processes — never a later hop reached via a "start"/redirect
  // continue — since that's the only one collect_ai is actually
  // handing off into.
  opts?: { suppressHandoffCustomerMessage?: boolean },
): Promise<{ outcome: "advanced" | "completed" | "handed_off" }> {
  let currentKey: string | null = startNodeKey;
  let isFirstNode = true;
  // Defensive cap — if a flow has a cycle (which the validator
  // SHOULD catch but doesn't yet in v1), we bail rather than loop.
  for (let safety = 0; safety < 64; safety += 1) {
    if (!currentKey) {
      await logEvent(db, run.id, "error", null, {
        reason: "next_node_key was null mid-advance",
      });
      await endRun(db, run.id, "failed", "missing_next_node");
      return { outcome: "completed" };
    }
    const node: FlowNodeRow | null = nodes.get(currentKey) ?? null;
    if (!node) {
      await logEvent(db, run.id, "error", currentKey, {
        reason: "node_not_found",
      });
      await endRun(db, run.id, "failed", "node_not_found");
      return { outcome: "completed" };
    }
    await logEvent(db, run.id, "node_entered", node.node_key, {
      node_type: node.node_type,
    });
    const suppressThisNode = isFirstNode;
    isFirstNode = false;

    if (node.node_type === "start") {
      currentKey = (node.config as unknown as StartNodeConfig).next_node_key;
      continue;
    }
    if (node.node_type === "send_message") {
      const cfg = node.config as unknown as SendMessageNodeConfig;
      try {
        const { whatsapp_message_id } = await engineSendText({
          accountId: run.account_id,
    userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          text: interpolateVars(cfg.text, run.vars),
        });
        await logEvent(db, run.id, "message_sent", node.node_key, {
          node_type: "send_message",
          whatsapp_message_id,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_text_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_text_failed");
        return { outcome: "completed" };
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "send_media") {
      const cfg = node.config as unknown as SendMediaNodeConfig;
      try {
        const { whatsapp_message_id } = await engineSendMedia({
          accountId: run.account_id,
    userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          kind: cfg.media_type,
          link: cfg.media_url,
          caption: cfg.caption
            ? interpolateVars(cfg.caption, run.vars)
            : undefined,
          filename: cfg.filename,
        });
        await logEvent(db, run.id, "message_sent", node.node_key, {
          node_type: "send_media",
          media_type: cfg.media_type,
          whatsapp_message_id,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_media_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_media_failed");
        return { outcome: "completed" };
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "collect_input") {
      const cfg = node.config as unknown as CollectInputNodeConfig;
      // Already known from a PRIOR run for this same contact (seeded
      // into run.vars at run creation — see insertAndAdvanceRun /
      // flow_contact_state, migration 061)? Skip straight past this
      // question instead of asking it again — this is the manual/
      // collect_input equivalent of collect_ai's own "already
      // collected, don't ask again" behavior.
      const known = run.vars[cfg.var_key];
      if (typeof known === "string" && known.trim()) {
        await logEvent(db, run.id, "node_entered", node.node_key, {
          skipped_already_known: true,
          captured_key: cfg.var_key,
        });
        currentKey = cfg.next_node_key;
        continue;
      }
      // Send the prompt and suspend. Customer's next TEXT reply will
      // wake us up via handleReplyForActiveRun's collect_input branch.
      try {
        const { whatsapp_message_id } = await engineSendText({
          accountId: run.account_id,
    userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          text: interpolateVars(cfg.prompt_text, run.vars),
        });
        await logEvent(db, run.id, "message_sent", node.node_key, {
          node_type: "collect_input",
          whatsapp_message_id,
        });
        const { data: msg } = await db
          .from("messages")
          .select("id")
          .eq("message_id", whatsapp_message_id)
          .maybeSingle();
        await db
          .from("flow_runs")
          .update({
            last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
          })
          .eq("id", run.id);
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "collect_input_prompt_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "collect_input_prompt_failed");
        return { outcome: "completed" };
      }
      const advanced = await advanceCurrentNodeKey(
        db,
        run.id,
        run.current_node_key,
        node.node_key,
      );
      if (!advanced) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "lost_race_during_advance",
        });
      }
      return { outcome: "advanced" };
    }
    if (node.node_type === "collect_ai") {
      return enterCollectAiNode(db, run, node, nodes);
    }
    if (node.node_type === "condition") {
      const cfg = node.config as unknown as ConditionNodeConfig;
      let branch: "true" | "false";
      try {
        branch = (await evaluateConditionNode(db, run, cfg))
          ? "true"
          : "false";
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "condition_evaluation_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "condition_evaluation_failed");
        return { outcome: "completed" };
      }
      currentKey =
        branch === "true" ? cfg.true_next : cfg.false_next;
      await logEvent(db, run.id, "node_entered", node.node_key, {
        condition_result: branch,
        advancing_to: currentKey,
      });
      continue;
    }
    if (node.node_type === "set_tag") {
      const cfg = node.config as unknown as SetTagNodeConfig;
      try {
        if (cfg.mode === "add") {
          await addContactTagAndDispatch({
            db,
            accountId: run.account_id,
            contactId: run.contact_id!,
            tagId: cfg.tag_id,
            context: {
              conversation_id: run.conversation_id ?? undefined,
              vars: run.vars,
            },
          });
        } else {
          await removeContactTag(db, {
            accountId: run.account_id,
            contactId: run.contact_id!,
            tagId: cfg.tag_id,
          });
        }
      } catch (err) {
        // Non-fatal — log + advance. A tag-write failure shouldn't
        // strand the customer mid-flow.
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "set_tag_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "send_buttons") {
      const result = await sendButtonsAndSuspend(db, run, node);
      if (result.outcome === "redirect") {
        // Every button here has already been picked by this contact —
        // nothing was sent. Continue the SAME advance loop from the
        // configured all_selected_node_key instead.
        currentKey = result.node_key;
        continue;
      }
      // Persist the new current_node_key via optimistic UPDATE.
      const advanced = await advanceCurrentNodeKey(
        db,
        run.id,
        run.current_node_key,
        node.node_key,
      );
      if (!advanced) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "lost_race_during_advance",
        });
      }
      return { outcome: "advanced" };
    }
    if (node.node_type === "send_list") {
      const result = await sendListAndSuspend(db, run, node);
      if (result.outcome === "redirect") {
        currentKey = result.node_key;
        continue;
      }
      const advanced = await advanceCurrentNodeKey(
        db,
        run.id,
        run.current_node_key,
        node.node_key,
      );
      if (!advanced) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "lost_race_during_advance",
        });
      }
      return { outcome: "advanced" };
    }
    if (node.node_type === "handoff") {
      await executeHandoff(
        db,
        run,
        node,
        suppressThisNode && Boolean(opts?.suppressHandoffCustomerMessage),
        nodes,
      );
      return { outcome: "handed_off" };
    }
    if (node.node_type === "end") {
      await logEvent(db, run.id, "completed", node.node_key);
      await endRun(db, run.id, "completed", "end_node");
      return { outcome: "completed" };
    }
    // Unknown node type — shouldn't happen given the CHECK constraint.
    await logEvent(db, run.id, "error", node.node_key, {
      reason: `unknown_node_type:${node.node_type}`,
    });
    await endRun(db, run.id, "failed", "unknown_node_type");
    return { outcome: "completed" };
  }
  // Safety break — log + fail.
  await logEvent(db, run.id, "error", currentKey, {
    reason: "advance_loop_safety_break",
  });
  await endRun(db, run.id, "failed", "advance_loop_overflow");
  return { outcome: "completed" };
}

/**
 * Optimistic UPDATE — only advance current_node_key when it matches
 * the value we read at the top of dispatch. If another webhook beat
 * us, the row's pointer has already moved and our UPDATE returns
 * zero rows; we treat that as a no-op and let the other run continue.
 */
async function advanceCurrentNodeKey(
  db: AdminClient,
  runId: string,
  expectedOldKey: string | null,
  newKey: string,
): Promise<boolean> {
  // PostgREST: when expectedOldKey is null we can't `.eq` (would match
  // any row); use `.is('current_node_key', null)` instead.
  let q = db
    .from("flow_runs")
    .update({
      current_node_key: newKey,
      last_advanced_at: new Date().toISOString(),
    })
    .eq("id", runId)
    .eq("status", "active");
  if (expectedOldKey === null) {
    q = q.is("current_node_key", null);
  } else {
    q = q.eq("current_node_key", expectedOldKey);
  }
  const { data, error } = await q.select("id");
  if (error) {
    console.error("[flows] advanceCurrentNodeKey error:", error.message);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

// ============================================================
// Public entry point — the webhook calls this on every inbound.
// ============================================================

export async function dispatchInboundToFlows(
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
): Promise<DispatchInboundResult> {
  const db = supabaseAdmin();
  try {
    const activeRun = await loadActiveRunForContact(
      db,
      input.accountId,
      input.contactId,
    );

    // Idempotency — only matters if there's already a run for this
    // contact. For new runs, the partial unique index catches duplicate
    // starts at INSERT time.
    if (activeRun) {
      const dupe = await isDuplicateInbound(
        db,
        input.accountId,
        input.contactId,
        input.message.meta_message_id,
      );
      if (dupe) {
        return {
          consumed: true,
          flow_run_id: activeRun.id,
          outcome: "duplicate_inbound_ignored",
        };
      }
      if (isHumanRequest(input.message)) {
        return handOffOnHumanRequest(db, input, activeRun);
      }
      // One SELECT for the whole flow's nodes — advance loop is now
      // in-memory. See loadAllNodes.
      const nodes = await loadAllNodes(db, activeRun.flow_id);
      // "menú" typed while the menu is waiting for a tap: show it again
      // (the reentry keywords) instead of treating it as an unmatched reply.
      const waitingNode = activeRun.current_node_key
        ? nodes.get(activeRun.current_node_key)
        : undefined;
      if (
        input.message.kind === "text" &&
        waitingNode &&
        (waitingNode.node_type === "send_list" || waitingNode.node_type === "send_buttons")
      ) {
        const reentry = await findReentryFlow(db, input.accountId, input.message);
        if (reentry && reentry.id === activeRun.flow_id) {
          const again =
            waitingNode.node_type === "send_list"
              ? await sendListAndSuspend(db, activeRun, waitingNode)
              : await sendButtonsAndSuspend(db, activeRun, waitingNode);
          if (again.outcome === "advanced") {
            return { consumed: true, flow_run_id: activeRun.id, outcome: "menu_resent" };
          }
        }
      }
      return handleReplyForActiveRun(db, activeRun, input.message, nodes);
    }

    // No active run → before even looking for a matching entry
    // trigger, check whether a human has actually CLAIMED this
    // conversation. A flow (any trigger_type — keyword,
    // first_inbound_message, returning_message) must never start over
    // a conversation an agent owns; see isConversationBotEligible for
    // why 'pending' alone no longer blocks this.
    const conversationGate = await loadConversationGateInfo(
      db,
      input.conversationId,
    );
    if (!isConversationBotEligible(conversationGate)) {
      // Fin de semana: el cliente que vuelve a un chat con asesor (que no
      // escribió en las últimas 24 h) recibe el mismo flujo de fin de
      // semana; la llamada queda asignada a su asesor (lib/finde-llamada).
      // Solo con contenido real: una reacción, un sticker o un "gracias"
      // al asesor no abren el flujo.
      const conContenido =
        input.message.kind === "text" &&
        (Boolean(input.message.audio) ||
          input.message.isImageMessage === true ||
          (input.message.text.trim() !== "" && !isAcknowledgement(input.message.text, false)));
      if (conContenido && ahoraFinde() && !(await hasRecentHumanReply(db, input.conversationId))) {
        const deps = findeDeps(db, input);
        const finde =
          (await responderFindeSiToca(db, input, deps)) ?? (await iniciarFindeSiToca(db, input, deps));
        if (finde?.consumed) return finde;
      }
      return { consumed: false, outcome: "no_match" };
    }
    // Flujo de fin de semana en curso (lib/finde-llamada): la respuesta
    // del cliente con sus datos o la hora para llamarlo. Solo con
    // FINDE_LLAMADA=1 o "Simular fin de semana" en Probar bot.
    const finde = await responderFindeSiToca(db, input, findeDeps(db, input));
    if (finde) return finde;
    // A handoff on hold for the customer's number (lib/ai/awaiting-phone.ts):
    // no welcome, menu or new flow — the general assistant asks again.
    if (parseAwaitingPhone(conversationGate?.ai_handoff_summary)) {
      return { consumed: false, outcome: "no_match" };
    }
    // A teammate answered by hand recently (but nobody is assigned —
    // e.g. before auto-assign-on-reply existed): don't re-show the menu
    // on the customer's next "gracias". Only an explicit "menú" (the
    // reentry keywords) brings the bot back while the human is active.
    if (
      (await hasRecentHumanReply(db, input.conversationId)) &&
      !(await findReentryFlow(db, input.accountId, input.message))
    ) {
      return { consumed: false, outcome: "no_match" };
    }
    if (isHumanRequest(input.message)) {
      // Already queued for an advisor: a new run would undo that handoff.
      const asked = isAwaitingAdvisor(conversationGate)
        ? null
        : await askPeruBeforeHandoff(db, input);
      if (asked) return asked;
      return handOffOnHumanRequest(db, input, null);
    }
    // Transferred in from another Sagama line: the customer already said
    // what they need there, so no welcome menu — the AI assistant (which
    // gets the handover history) or a human picks it up instead.
    if (await isRecentLineTransfer(db, input.conversationId)) {
      return { consumed: false, outcome: "no_match" };
    }

    // An interactive tap with no active run left to match it against —
    // the run it belonged to already completed or handed off. findEntryFlow
    // below never matches interactive replies (only text can start a flow),
    // so left unchecked this would silently fall through to the general
    // assistant, which has no memory of ever having sent this option and
    // would re-process it as a brand new request. Most common real-world
    // cause: the customer scrolls up in WhatsApp and re-taps an old button
    // whose option (per flow_contact_state, migration 061) was already
    // fully resolved in some earlier run — give them an honest answer and
    // route to a human instead of restarting or repeating the flow.
    if (input.message.kind === "interactive_reply") {
      const contactState = await loadFlowContactState(
        db,
        input.accountId,
        input.contactId,
      );
      const replyId = input.message.reply_id;
      // An info-only option (ubicación, horarios, catálogo) is simply
      // answered again — nothing to hand to a human.
      const infoAnswer = await findInfoOnlyOptionAnswer(db, input.accountId, replyId);
      if (infoAnswer) {
        try {
          if (infoAnswer.kind === "media") {
            await engineSendMedia({
              accountId: input.accountId,
              userId: input.userId,
              conversationId: input.conversationId,
              contactId: input.contactId,
              kind: infoAnswer.media.media_type,
              link: infoAnswer.media.media_url,
              caption: infoAnswer.media.caption || undefined,
              filename: infoAnswer.media.filename,
            });
          } else {
            await engineSendText({
              accountId: input.accountId,
              userId: input.userId,
              conversationId: input.conversationId,
              contactId: input.contactId,
              text: infoAnswer.text,
              aiGenerated: false,
            });
          }
          return { consumed: true, outcome: "stale_info_answered" };
        } catch (err) {
          console.error(
            "[flows] stale info answer send failed:",
            err instanceof Error ? err.message : err,
          );
        }
      }
      // Already handed to an advisor who hasn't picked it up yet: an old
      // menu's option (quote, project…) must not start a flow over it —
      // that would reopen the chat with the AI answering and undo the
      // handoff. Acknowledge it and leave the tap for the advisor,
      // without rewriting the advisor brief already on the chat.
      if (isAwaitingAdvisor(conversationGate)) {
        try {
          await engineSendText({
            accountId: input.accountId,
            userId: input.userId,
            conversationId: input.conversationId,
            contactId: input.contactId,
            text: withOpeningTime(STALE_INTERACTIVE_TEXT),
            aiGenerated: false,
          });
        } catch (err) {
          console.error(
            "[flows] stale-tap notice (awaiting advisor) send failed:",
            err instanceof Error ? err.message : err,
          );
        }
        return { consumed: true, outcome: "stale_tap_awaiting_advisor" };
      }
      const alreadyHandled = Object.values(contactState.selected_options).some(
        (ids) => ids.includes(replyId),
      );
      // An old menu's option that needs a live flow (project, quote…):
      // run it now, as if tapped on the current menu, instead of a
      // generic notice. A repeat of an already-resolved option keeps the
      // notice below.
      if (!alreadyHandled) {
        const target = await findStaleOptionTarget(db, input.accountId, replyId);
        if (target) {
          await recordFlowOptionSelected(
            db,
            input.accountId,
            input.contactId,
            target.menuNodeKey,
            replyId,
          );
          const replay = await startFlowRunAtNode({
            accountId: input.accountId,
            flowId: target.flowId,
            nodeKey: target.nextKey,
            contactId: input.contactId,
            conversationId: input.conversationId,
            startedVia: { reason: "stale_tap_replayed", reply_id: replyId },
          });
          if (replay.consumed) return { ...replay, outcome: "stale_tap_replayed" };
        }
      }
      // "Ya tenemos tus datos" is only true if we actually have a
      // phone number — a BSUID-only contact (see
      // sendBsuidContactInfoRequest in the webhook) has neither, so
      // that wording would overclaim. Best-effort lookup: a failure
      // here just falls back to the original wording rather than
      // blocking the notice send entirely.
      let hasPhone = true;
      try {
        const { data: contactRow } = await db
          .from("contacts")
          .select("phone")
          .eq("id", input.contactId)
          .maybeSingle();
        hasPhone = Boolean(contactRow?.phone);
      } catch (err) {
        console.error("[flows] contact phone lookup failed:", err);
      }
      // Either way there is no live run this tap can advance — never
      // fall through to `no_match` here (that used to mean total
      // silence: findEntryFlow never matches interactive replies, and
      // the general assistant has no context for a bare button-tap
      // payload). alreadyHandled just picks the more specific, honest
      // wording when flow_contact_state can actually confirm it.
      try {
        await engineSendText({
          accountId: input.accountId,
          userId: input.userId,
          conversationId: input.conversationId,
          contactId: input.contactId,
          text: withOpeningTime(
            alreadyHandled
              ? ALREADY_HANDLED_OPTION_TEXT
              : hasPhone
                ? STALE_INTERACTIVE_TEXT
                : STALE_INTERACTIVE_TEXT_NO_PHONE,
          ),
          aiGenerated: false,
        });
      } catch (err) {
        console.error(
          "[flows] stale-interactive notice send failed:",
          err instanceof Error ? err.message : err,
        );
      }
      await markConversationPendingHandoff(
        db,
        input.conversationId,
        alreadyHandled
          ? "El cliente reabrió una opción del menú que ya había completado antes."
          : "El cliente tocó un botón/lista de un mensaje anterior sin una conversación activa.",
      );
      return {
        consumed: true,
        outcome: alreadyHandled ? "already_selected_notice" : "stale_interactive_notice",
      };
    }

    // No active run, conversation not human-owned → look for a flow
    // whose entry trigger matches.
    const { flow, answerWithAi, notLead } = await findEntryFlowWithContext(
      db,
      input.accountId,
      input.conversationId,
      input.message,
      input.isFirstInboundMessage,
    );
    if (!flow || !flow.entry_node_id) {
      // Fin de semana y el primer mensaje ya no es de un cliente (busca
      // trabajo, proveedor…): el flujo de fin de semana lo clasifica y
      // responde con la línea de cortesía (lib/finde-llamada). Si no lo
      // confirma, responde la IA general, igual que entre semana.
      if (notLead) {
        const finde = await iniciarFindeSiToca(db, input, findeDeps(db, input), { noCliente: true });
        if (finde) return finde;
      }
      return { consumed: false, outcome: "no_match" };
    }
    // Sábado 12:30 → lunes 08:00: en vez de la bienvenida con menú, el
    // saludo corto del flujo de fin de semana (lib/finde-llamada).
    if (
      flow.trigger_type === "first_inbound_message" ||
      flow.trigger_type === "returning_message"
    ) {
      const finde = await iniciarFindeSiToca(db, input, findeDeps(db, input));
      if (finde) return finde;
    }
    const nodes = await loadAllNodes(db, flow.id);
    const started = await startNewRun(db, flow, input, nodes);
    if (answerWithAi && (await isSuspendedOnMenu(db, started, nodes))) {
      // The welcome menu is out and its run stays active (the customer
      // can still tap an option); the webhook now lets the general
      // assistant answer the question the customer opened with.
      return { ...started, answer_with_ai: true };
    }
    return started;
  } catch (err) {
    console.error(
      "[flows] dispatchInboundToFlows threw:",
      err instanceof Error ? err.message : err,
    );
    return { consumed: false, outcome: "no_match" };
  }
}

/** True when a just-started run is waiting on a send_buttons/send_list
 *  node — the only state where an extra assistant answer after the
 *  welcome is safe (a collect_ai/collect_input step would be talked
 *  over; a run that already ended has nothing left to show). */
async function isSuspendedOnMenu(
  db: AdminClient,
  result: DispatchInboundResult,
  nodes: Map<string, FlowNodeRow>,
): Promise<boolean> {
  if (!result.consumed || result.outcome !== "started" || !result.flow_run_id) return false;
  const { data } = await db
    .from("flow_runs")
    .select("status, current_node_key")
    .eq("id", result.flow_run_id)
    .maybeSingle();
  const row = data as { status: string; current_node_key: string | null } | null;
  if (!row || row.status !== "active" || !row.current_node_key) return false;
  const type = nodes.get(row.current_node_key)?.node_type;
  return type === "send_buttons" || type === "send_list";
}

// Exported alongside enterCollectAiNode/handleCollectAiReply as its own
// testable seam — engine.test.ts drives it directly with a
// pre-constructed run/node/message, without needing to fixture
// dispatchInboundToFlows's own active-run lookup + idempotency check.
export async function handleReplyForActiveRun(
  db: AdminClient,
  run: FlowRunRow,
  message: ParsedInbound,
  nodes: Map<string, FlowNodeRow>,
): Promise<DispatchInboundResult> {
  // Note: we intentionally do NOT persist the raw customer text. A
  // `collect_input` prompt that asks "what's your card number?" would
  // otherwise leave the PAN sitting in flow_run_events.payload forever,
  // visible to anyone with access to the runs viewer or the events
  // table. Length is enough for "did they actually reply?" debugging;
  // for the captured value itself, the `node_entered` event already
  // records `captured_key` + `captured_length` after the var is stored.
  //
  // This is also the atomic duplicate-inbound claim — see
  // claimReplyReceived's own doc comment. Must run BEFORE anything else
  // in this function (matching, capturing, advancing, sending): a
  // losing concurrent delivery needs to stop here, before it can ever
  // reach a customer-facing send.
  const claimed = await claimReplyReceived(db, run.id, run.current_node_key, message);
  if (!claimed) {
    return {
      consumed: true,
      flow_run_id: run.id,
      outcome: "duplicate_inbound_ignored",
    };
  }

  if (!run.current_node_key) {
    // Defensive — a run with status='active' but no current node is
    // malformed. Fail the run rather than spin.
    await endRun(db, run.id, "failed", "active_run_missing_current_node");
    return {
      consumed: true,
      flow_run_id: run.id,
      outcome: "no_match",
    };
  }

  const currentNode = nodes.get(run.current_node_key) ?? null;
  if (!currentNode) {
    await endRun(db, run.id, "failed", "current_node_not_found");
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }

  // collect_ai owns its own turn-by-turn control flow (extractWithReply,
  // then continue/complete/handoff via decideCollectAiOutcome) — it has
  // no "matched vs unmatched" notion and no fallback_policy reprompt
  // cycle, so every text reply on this node type is handled here and
  // returns early, bypassing the matched/fallback machinery below
  // entirely. A stray interactive_reply on a collect_ai node (should
  // not happen — this node never sends buttons/lists) falls through to
  // the generic fallback path unchanged, same as any other unrecognized
  // node/message combination.
  //
  // The webhook collapses every inbound kind into this same text-shaped
  // message, using an empty string when there's no caption — so a blank
  // `message.text` here means the customer sent media (image, audio,
  // sticker, video), not that they typed nothing. That case skips
  // extractWithReply entirely (handleCollectAiBlankReply →
  // handleCollectAiNonTextReply): no provider call, no ai_turn_count
  // spent — UNLESS `message.audio` is set (a voice note specifically)
  // and the account opted into transcription, or `message.isImageMessage`
  // is set and the account opted into vision — both of which
  // handleCollectAiBlankReply tries first before falling back.
  if (message.kind === "text" && currentNode.node_type === "collect_ai") {
    return handleCollectAiInboundDebounced(db, run, currentNode, nodes, message);
  }

  // Three ways a reply can advance:
  //   1. Interactive button/list tap on a send_buttons/send_list node.
  //   2. Text reply on a collect_input node — capture into vars.
  //   3. Free text on a send_buttons/send_list node that hits an
  //      escalation keyword (e.g. "quiero hablar con un asesor") —
  //      jumps straight to handoff_node_key, bypassing the
  //      reprompt/max_reprompts cycle entirely for this reply.
  //
  // Everything else falls through to the fallback policy below.
  let matched: string | null = null;
  // Set only for a collect_input reply that failed `validation` — see
  // isValidCollectInputValue's doc comment. Picks a more specific
  // reprompt message (collectInputValidationErrorText) than the
  // generic "resend prompt_text" used for a genuinely empty reply.
  let collectInputValidationFailed = false;
  if (
    message.kind === "interactive_reply" &&
    (currentNode.node_type === "send_buttons" ||
      currentNode.node_type === "send_list")
  ) {
    matched = matchReplyId(currentNode, message.reply_id);
    if (matched) {
      // Remembered per contact (flow_contact_state) so this exact
      // option is filtered out next time this node is shown — see
      // sendButtonsAndSuspend/sendListAndSuspend. AWAITED — see
      // mergeCollectAiFields' identical note on why fire-and-forget
      // here risked the write never landing (a serverless instance can
      // freeze right after the response, before a dangling promise
      // runs) and the customer's own dispatchInboundToFlows "already
      // selected" check (reads this same state) silently missing it on
      // a re-tap. recordFlowOptionSelected swallows its own errors.
      await recordFlowOptionSelected(
        db,
        run.account_id,
        run.contact_id,
        currentNode.node_key,
        message.reply_id,
      );
    }
  } else if (
    message.kind === "text" &&
    currentNode.node_type === "collect_input"
  ) {
    const cfg = currentNode.config as unknown as CollectInputNodeConfig;
    const captured = message.text.trim();
    if (captured.length > 0 && cfg.var_key) {
      if (!isValidCollectInputValue(cfg.validation, captured, cfg.regex)) {
        // Leave `matched` unset — falls through to the same
        // fallback_policy reprompt/handoff machinery as an empty
        // reply below, just with collectInputValidationFailed flagging
        // which message to use for the reprompt.
        collectInputValidationFailed = true;
      } else {
        // Persist captured value + reset reprompt count atomically.
        const newVars = { ...run.vars, [cfg.var_key]: captured };
        const { error: capErr } = await db
          .from("flow_runs")
          .update({
            vars: newVars,
            reprompt_count: 0,
          })
          .eq("id", run.id);
        if (!capErr) {
          // Mirror the UPDATE in-memory so downstream interpolation in
          // the advance loop sees the captured var without us having to
          // re-SELECT the whole row.
          run.vars = newVars;
          run.reprompt_count = 0;
          await logEvent(db, run.id, "node_entered", currentNode.node_key, {
            captured_key: cfg.var_key,
            captured_length: captured.length,
          });
          // Same reasoning as mergeCollectAiFields' own persistence — a
          // future run for this contact shouldn't have to ask again.
          // Awaited for the same reliability reason (see that function's
          // doc comment).
          await mergeFlowKnownVars(db, run.account_id, run.contact_id, {
            [cfg.var_key]: captured,
          });
          matched = cfg.next_node_key;
        }
      }
    }
  } else if (
    message.kind === "text" &&
    (currentNode.node_type === "send_buttons" ||
      currentNode.node_type === "send_list")
  ) {
    const cfg = currentNode.config as unknown as
      | SendButtonsNodeConfig
      | SendListNodeConfig;
    const textRoute = matchTextRoute(cfg.text_routes, message.text);
    // A typed option number or name ("2", "cotizar") on a list menu counts
    // as a tap — see menu-text.ts.
    let menuChoice: ReturnType<typeof matchMenuTextChoice> = null;
    if (currentNode.node_type === "send_list" && run.contact_id) {
      const picked = new Set(
        (await loadFlowContactState(db, run.account_id, run.contact_id))
          .selected_options[currentNode.node_key] ?? [],
      );
      const rows = (cfg as SendListNodeConfig).sections
        .flatMap((sec) => sec.rows)
        .filter((r) => !picked.has(r.reply_id));
      menuChoice = matchMenuTextChoice(message.text, rows);
    }
    if (menuChoice) {
      matched = menuChoice.next_node_key;
      await recordFlowOptionSelected(
        db,
        run.account_id,
        run.contact_id,
        currentNode.node_key,
        menuChoice.reply_id,
      );
    } else if (
      cfg.handoff_node_key &&
      cfg.unmatched_text_keywords &&
      cfg.unmatched_text_keywords.length > 0 &&
      matchesKeywordTrigger(message.text, {
        keywords: cfg.unmatched_text_keywords,
        match_type: "contains",
      })
    ) {
      matched = cfg.handoff_node_key;
    } else if (textRoute) {
      // e.g. "precio"/"cotizar" jumping straight to collect_inox_quote
      // instead of a generic reprompt or human handoff. See TextRoute's
      // doc comment (types.ts) for precedence vs. the escalation branch
      // above and release_unmatched_text_to_assistant below.
      matched = textRoute.node_key;
      if (textRoute.also_marks_selected) {
        // e.g. typing "catálogo" instead of tapping the row — treated
        // exactly like a real tap for exclusion purposes, see
        // TextRoute.also_marks_selected's doc comment. Awaited — same
        // reliability reason as the interactive-tap branch above.
        await recordFlowOptionSelected(
          db,
          run.account_id,
          run.contact_id,
          currentNode.node_key,
          textRoute.also_marks_selected,
        );
      }
    } else if (await isVisionPhoto(db, run.account_id, message)) {
      // A photo (vision on) while the menu waits: the reprompt / fixed
      // text would ignore it. Let the general assistant look at it; the
      // run stays active so the customer can still tap an option.
      return {
        consumed: false,
        flow_run_id: run.id,
        outcome: "released_to_assistant",
      };
    } else if (cfg.release_unmatched_text_to_assistant) {
      // Free text that isn't a button tap and isn't an escalation
      // keyword (checked above — always wins first) — end the run and
      // let the webhook fall through to the general auto-reply
      // assistant with this same inbound message, instead of applying
      // fallback_policy. Ends the run (rather than leaving it active,
      // the way fallback_policy's own "ignore" action does) so a LATER
      // message can match an entry trigger again — dispatchInboundToFlows
      // never even looks at entry triggers while an active run exists.
      await endRun(db, run.id, "completed", "released_to_assistant");
      return {
        consumed: false,
        flow_run_id: run.id,
        outcome: "released_to_assistant",
      };
    }
  }

  if (matched) {
    // Reset reprompt count on a successful match. Skip the write when
    // already 0 — the collect_input capture branch above already
    // zeroed it, and interactive-reply matches against a fresh run
    // (post-prior-reset) are also already 0. The previous re-read of
    // the whole row was needed only because we weren't mirroring the
    // capture UPDATE into the in-memory `run`; now that we do, the
    // local copy is the source of truth.
    if (run.reprompt_count !== 0) {
      const { error } = await db
        .from("flow_runs")
        .update({ reprompt_count: 0 })
        .eq("id", run.id);
      if (!error) run.reprompt_count = 0;
    }
    const outcome = await advanceFromNodeKey(db, run, matched, nodes);
    return {
      consumed: true,
      flow_run_id: run.id,
      outcome: outcome.outcome,
    };
  }

  // No match → fallback. Apply the policy.
  const policy = resolveFallbackPolicy(
    (await loadFlow(db, run.flow_id))?.fallback_policy,
  );
  const newReprompts = run.reprompt_count + 1;
  await db
    .from("flow_runs")
    .update({ reprompt_count: newReprompts })
    .eq("id", run.id);

  const action = decideFallback({ policy, reprompt_count: newReprompts });
  await logEvent(db, run.id, "fallback_fired", run.current_node_key, {
    action: action.type,
    reprompt_count: newReprompts,
  });
  if (action.type === "ignore") {
    // Don't consume — let automations have a shot at it.
    return { consumed: false, flow_run_id: run.id, outcome: "no_match" };
  }
  if (action.type === "reprompt") {
    // Re-send the same prompt. Same node, no current_node_key change.
    if (
      currentNode.node_type === "send_buttons" ||
      currentNode.node_type === "send_list"
    ) {
      // Optional clarifying line ("¿Podés elegir una opción de la
      // lista de arriba?") sent as its own message right before the
      // resend, so the customer understands why they're seeing the
      // same prompt again. Best-effort — a failure here must not
      // block the resend itself.
      const cfg = currentNode.config as unknown as
        | SendButtonsNodeConfig
        | SendListNodeConfig;
      const hintText = !isWithinBusinessHours()
        ? fillBusinessHoursPlaceholders(
            cfg.reprompt_hint_text_after_hours?.trim() || cfg.reprompt_hint_text || "",
          )
        : cfg.reprompt_hint_text;
      if (hintText) {
        try {
          await engineSendText({
            accountId: run.account_id,
            userId: run.user_id,
            conversationId: run.conversation_id!,
            contactId: run.contact_id!,
            text: hintText,
          });
        } catch (err) {
          await logEvent(db, run.id, "error", currentNode.node_key, {
            reason: "reprompt_hint_send_failed",
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    if (currentNode.node_type === "send_buttons") {
      const result = await sendButtonsAndSuspend(db, run, currentNode);
      if (result.outcome === "redirect") {
        // This contact has since picked every button here (e.g. via a
        // different, now-ended run) — hand off to the normal advance
        // loop instead of resending an all-hidden prompt.
        const outcome = await advanceFromNodeKey(db, run, result.node_key, nodes);
        return { consumed: true, flow_run_id: run.id, outcome: outcome.outcome };
      }
    } else if (currentNode.node_type === "send_list") {
      const result = await sendListAndSuspend(db, run, currentNode);
      if (result.outcome === "redirect") {
        const outcome = await advanceFromNodeKey(db, run, result.node_key, nodes);
        return { consumed: true, flow_run_id: run.id, outcome: outcome.outcome };
      }
    } else if (currentNode.node_type === "collect_input") {
      // Customer typed something we couldn't accept: either empty
      // after trim / var_key missing (rare), or it failed `validation`
      // (collectInputValidationFailed) — e.g. "987" isn't a valid
      // 9-digit phone number. The latter gets a specific, more formal
      // re-ask instead of just repeating the original question
      // verbatim; either way the SAME reprompt/max_reprompts/handoff
      // cycle as every other node type applies (see fallback_policy).
      const cfg = currentNode.config as unknown as CollectInputNodeConfig;
      const reText = collectInputValidationFailed
        ? collectInputValidationErrorText(cfg)
        : cfg.prompt_text;
      try {
        await engineSendText({
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          text: interpolateVars(reText, run.vars),
        });
      } catch (err) {
        await logEvent(db, run.id, "error", currentNode.node_key, {
          reason: "reprompt_send_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { consumed: true, flow_run_id: run.id, outcome: "fallback_fired" };
  }
  if (action.type === "handoff") {
    // Duplicate guard — same reasoning as executeHandoff's own, see
    // wasHandedOffRecently's doc comment: a customer already queued
    // for a human who keeps typing off-script must not get the same
    // closing message every single time their fallback_policy exhausts
    // again. markConversationPendingHandoff below still always runs
    // regardless — see executeHandoff's note on why that write can't
    // be skipped just because the customer-facing message was.
    const isDuplicate = run.conversation_id
      ? await wasHandedOffRecently(db, run.conversation_id)
      : false;
    const handoffSummary =
      "🤖 El bot derivó la conversación a un asesor tras varios intentos sin una respuesta reconocida.";
    // No number yet: hold the handoff and ask for it (holdFlowHandoffForPhone).
    const hold = isDuplicate
      ? "proceed"
      : await holdFlowHandoffForPhone(db, {
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id,
          contactId: run.contact_id,
          summary: handoffSummary,
        });
    if (hold === "held") {
      await logEvent(db, run.id, "message_sent", run.current_node_key, {
        reason: "fallback_exhausted_awaiting_phone",
      });
      await endRun(db, run.id, "handed_off", "fallback_exhausted_awaiting_phone");
      return { consumed: true, flow_run_id: run.id, outcome: "handed_off" };
    }
    // Same reasoning as executeHandoff's own send: this exit used to be
    // completely silent to the customer — best-effort, must not block
    // the handoff itself.
    if (!isDuplicate && run.conversation_id && run.contact_id) {
      try {
        await engineSendText({
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id,
          contactId: run.contact_id,
          text:
            hold === "give_up"
              ? await giveUpTextForContact(db, run.contact_id)
              : await handoffTextForContact(
                  db,
                  run.contact_id,
                  isWithinBusinessHours()
                    ? DEFAULT_HANDOFF_CUSTOMER_MESSAGE
                    : DEFAULT_HANDOFF_CUSTOMER_MESSAGE_AFTER_HOURS,
                ),
        });
      } catch (err) {
        await logEvent(db, run.id, "error", run.current_node_key, {
          reason: "fallback_handoff_customer_message_send_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (run.conversation_id) {
      await markConversationPendingHandoff(db, run.conversation_id, handoffSummary);
    }
    await logEvent(db, run.id, "handoff", run.current_node_key, {
      reason: "fallback_exhausted",
      ...(isDuplicate ? { duplicate: true } : {}),
    });
    await endRun(
      db,
      run.id,
      "handed_off",
      isDuplicate ? "fallback_exhausted_duplicate" : "fallback_exhausted",
    );
    return { consumed: true, flow_run_id: run.id, outcome: "handed_off" };
  }
  // action.type === 'end'
  await endRun(db, run.id, "completed", "fallback_exhausted_end");
  return { consumed: true, flow_run_id: run.id, outcome: "completed" };
}

/**
 * Shared insert+advance logic for starting a brand-new flow_run,
 * entering directly at `nodeKey`. Used by both `startNewRun` (normal
 * entry-trigger match — `nodeKey` is always `flow.entry_node_id`) and
 * the exported `startFlowRunAtNode` below (started from OUTSIDE normal
 * entry-trigger matching, at whatever node the caller already knows is
 * the right one).
 */
async function insertAndAdvanceRun(
  db: AdminClient,
  flow: FlowRow,
  nodeKey: string,
  contactId: string,
  conversationId: string,
  nodes: Map<string, FlowNodeRow>,
  startedVia: Record<string, unknown>,
  isReentryOverride?: boolean,
): Promise<DispatchInboundResult> {
  // Has THIS flow ever run for this contact before? Checked BEFORE the
  // insert below (a fresh row for this exact run would otherwise always
  // count as "one prior run"). Drives `vars.is_reentry`, which
  // send_list/send_buttons nodes can use (via `reentry_text`) to skip
  // re-showing a "Bienvenido..." framing that only makes sense the
  // first time — see sendListAndSuspend/sendButtonsAndSuspend. Scoped
  // to (contact_id, flow_id): switching between two DIFFERENT flows
  // (e.g. the AI and manual variants) is its own "first time" each.
  const { count: priorRunCount } = await db
    .from("flow_runs")
    .select("id", { count: "exact", head: true })
    .eq("contact_id", contactId)
    .eq("flow_id", flow.id);
  const isReentry = isReentryOverride ?? (priorRunCount ?? 0) > 0;

  // Seed this run's vars with whatever this contact has already told
  // ANY prior run (see flow_contact_state, migration 061) — so
  // collect_ai's own "already known, don't ask again" logic and
  // collect_input's skip-if-known check (advanceFromNodeKey) both see
  // it from the very first turn, instead of asking again from scratch.
  const contactState = await loadFlowContactState(db, flow.account_id, contactId);

  // INSERT — partial unique index `idx_one_active_run_per_contact`
  // catches concurrent inserts with 23505. We catch and return as
  // consumed:true (the parallel webhook — or in startFlowRunAtNode's
  // case, an already-active run from some other path — handles it).
  const { data: inserted, error: insErr } = await db
    .from("flow_runs")
    .insert({
      flow_id: flow.id,
      // Tenancy: NOT NULL post-017. The partial unique index
      // `idx_one_active_run_per_contact` is over (account_id,
      // contact_id) WHERE status='active', so two accounts sharing
      // a contact phone number each run their own flows independently.
      account_id: flow.account_id,
      // Audit: preserves the flow's author on the run row for log
      // attribution.
      user_id: flow.user_id,
      contact_id: contactId,
      conversation_id: conversationId,
      status: "active",
      current_node_key: nodeKey,
      vars: { ...contactState.known_vars, is_reentry: isReentry },
    })
    .select("*")
    .maybeSingle();
  if (insErr) {
    // 23505 = unique_violation → another webhook is starting the run.
    const msg = insErr.message ?? "";
    if (msg.includes("23505") || msg.includes("duplicate key")) {
      return { consumed: true, outcome: "duplicate_inbound_ignored" };
    }
    console.error("[flows] insertAndAdvanceRun insert error:", insErr.message);
    return { consumed: false, outcome: "no_match" };
  }
  const run = inserted as FlowRunRow;
  await logEvent(db, run.id, "started", nodeKey, {
    flow_id: flow.id,
    trigger_type: flow.trigger_type,
    ...startedVia,
  });

  // A new run starting means the bot is actively engaging this contact
  // again — reset the conversation off of any stale 'pending'/disabled
  // state left over from a PRIOR run's handoff that nobody ended up
  // claiming. Unconditional (not just when it was actually pending) —
  // a harmless no-op write when it was already open. Mirrors, in
  // reverse, markConversationPendingHandoff's own write.
  await db
    .from("conversations")
    .update({ status: "open", ai_autoreply_disabled: false, updated_at: new Date().toISOString() })
    .eq("id", conversationId);
  // Bump the flow's execution counter — used by the builder UI to
  // surface "X runs since activation" on the flow card.
  //
  // Atomic RPC (migration 012) rather than read-modify-write: two
  // concurrent webhooks starting runs for different contacts on the
  // same flow would otherwise both read N and both write N+1, losing
  // a count. Mirrors the automations engine's use of
  // `increment_automation_execution_count` (migration 007).
  const { error: incErr } = await db.rpc("increment_flow_execution_count", {
    p_flow_id: flow.id,
  });
  if (incErr) {
    // Non-fatal — the run itself succeeded; only the counter is off.
    console.error("[flows] execution_count rpc error:", incErr.message);
  }

  // Run the advance loop starting from the entry node.
  const outcome = await advanceFromNodeKey(db, run, nodeKey, nodes);
  return {
    consumed: true,
    flow_run_id: run.id,
    outcome: outcome.outcome === "advanced" ? "started" : outcome.outcome,
  };
}

async function startNewRun(
  db: AdminClient,
  flow: FlowRow,
  input: DispatchInboundInput,
  nodes: Map<string, FlowNodeRow>,
): Promise<DispatchInboundResult> {
  return insertAndAdvanceRun(
    db,
    flow,
    flow.entry_node_id!,
    input.contactId,
    input.conversationId,
    nodes,
    { meta_message_id: input.message.meta_message_id },
  );
}

/**
 * Start a flow_run OUTSIDE the normal entry-trigger flow, entering
 * directly at `nodeKey` — for a caller that already knows exactly
 * which node is the right starting point, because Flow entry triggers
 * (text/keyword-only — see `findEntryFlow`'s `if (message.kind !==
 * "text") return null`) could never have matched what actually
 * happened. Today's only caller: the webhook's template-button-reply
 * handler — a WhatsApp template quick-reply tap arrives as Meta
 * `type: 'button'`, structurally different from (and unhandled by) the
 * `interactive` shape send_buttons/send_list use, and there's no
 * active flow_run to advance either (the template was sent well after
 * any prior conversation ended).
 *
 * Self-contained (own `supabaseAdmin()`, own flow/nodes load) so a
 * caller outside this file's own dispatch loop — like the webhook —
 * doesn't need to pre-load anything. Scoped to `accountId` defensively:
 * a caller passing a `flowId` from the wrong account gets `no_match`,
 * never a cross-tenant write.
 */
export async function startFlowRunAtNode(args: {
  accountId: string;
  flowId: string;
  nodeKey: string;
  contactId: string;
  conversationId: string;
  /** Logged on the 'started' flow_run_events row for audit context —
   *  e.g. `{ reason: 'template_button_reply', button_text: '...' }`. */
  startedVia: Record<string, unknown>;
  /** Overrides the prior-run count behind `vars.is_reentry` — e.g. the
   *  welcome restarted once a BSUID contact's phone is known: the prior
   *  run ended at the phone gate without showing anything, so this is
   *  still the customer's first real welcome. */
  isReentry?: boolean;
}): Promise<DispatchInboundResult> {
  const db = supabaseAdmin();
  const flow = await loadFlow(db, args.flowId);
  if (!flow || flow.account_id !== args.accountId) {
    return { consumed: false, outcome: "no_match" };
  }
  const nodes = await loadAllNodes(db, flow.id);
  if (!nodes.has(args.nodeKey)) {
    console.error(
      `[flows] startFlowRunAtNode: node "${args.nodeKey}" not found in flow ${flow.id}`,
    );
    return { consumed: false, outcome: "no_match" };
  }
  return insertAndAdvanceRun(
    db,
    flow,
    args.nodeKey,
    args.contactId,
    args.conversationId,
    nodes,
    args.startedVia,
    args.isReentry,
  );
}

/**
 * Llamada perdida de un cliente que nunca escribió: le manda la misma
 * bienvenida que recibiría con su primer mensaje (el flujo activo con
 * trigger first_inbound_message, o returning_message si no hay). Una
 * llamada entrante abre la ventana de 24 h, así que el mensaje sale.
 * No hace nada si ya hay mensajes en el chat, un flujo en curso, o el
 * chat está tomado por un asesor. Nunca lanza.
 */
export async function startWelcomeAfterMissedCall(args: {
  accountId: string;
  contactId: string;
  conversationId: string;
  waCallId: string;
}): Promise<DispatchInboundResult> {
  const none: DispatchInboundResult = { consumed: false, outcome: "no_match" };
  const db = supabaseAdmin();
  try {
    // Solo la primera vez: sin mensajes en ningún chat del contacto y sin
    // llamadas anteriores a esta.
    const { data: convs } = await db
      .from("conversations")
      .select("id")
      .eq("contact_id", args.contactId);
    const convIds = ((convs ?? []) as { id: string }[]).map((c) => c.id);
    if (!convIds.includes(args.conversationId)) convIds.push(args.conversationId);
    const { count: msgCount, error: msgErr } = await db
      .from("messages")
      .select("id", { count: "exact", head: true })
      .in("conversation_id", convIds);
    if (msgErr || (msgCount ?? 0) > 0) return none;
    const { count: callCount, error: callErr } = await db
      .from("whatsapp_calls")
      .select("id", { count: "exact", head: true })
      .eq("contact_id", args.contactId)
      .neq("wa_call_id", args.waCallId);
    if (callErr || (callCount ?? 0) > 0) return none;
    if (await loadActiveRunForContact(db, args.accountId, args.contactId)) return none;
    const gate = await loadConversationGateInfo(db, args.conversationId);
    if (!isConversationBotEligible(gate)) return none;
    if (parseAwaitingPhone(gate?.ai_handoff_summary)) return none;
    if (await isRecentLineTransfer(db, args.conversationId)) return none;

    const { data: flows } = await db
      .from("flows")
      .select("*")
      .eq("account_id", args.accountId)
      .eq("status", "active")
      .in("trigger_type", ["first_inbound_message", "returning_message"])
      .order("created_at", { ascending: true });
    const typed = (flows ?? []) as FlowRow[];
    const flow =
      typed.find((f) => f.trigger_type === "first_inbound_message" && f.entry_node_id) ??
      typed.find((f) => f.trigger_type === "returning_message" && f.entry_node_id);
    if (!flow) return none;
    const nodes = await loadAllNodes(db, flow.id);
    if (!nodes.has(flow.entry_node_id!)) return none;
    return await insertAndAdvanceRun(
      db,
      flow,
      flow.entry_node_id!,
      args.contactId,
      args.conversationId,
      nodes,
      { reason: "missed_call", wa_call_id: args.waCallId },
    );
  } catch (err) {
    console.error(
      "[flows] startWelcomeAfterMissedCall threw:",
      err instanceof Error ? err.message : err,
    );
    return none;
  }
}
