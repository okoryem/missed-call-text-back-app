import type { AiTurn, Brain } from "./ai.ts";
import {
  MAX_ASKS, MAX_REPLIES, MINUTE, nextDaytime, QUIET_AFTER, REPLY_DELAY, SAME_JOB_WINDOW, type Config,
} from "./config.ts";
import { isDanger, isEmergency, isOptIn, isOptOut, makesPromise } from "./detect.ts";
import * as texts from "./texts.ts";
import { FIELDS, neededFields, type Conversation, type Field, type Lead, type Media, type Message, type SendText } from "./types.ts";

export interface Deps {
  db: D1Database;
  config: Config;
  brain: Brain;
  send: SendText;
  now: () => number;
}

type JobKind = "reply" | "quiet" | "summary";

// ---------- What can happen ----------

export async function handleMissedCall(d: Deps, call: { callSid: string; from: string }): Promise<void> {
  const now = d.now();
  const added = await d.db.prepare(
    "INSERT OR IGNORE INTO calls (call_sid, customer_phone, outcome, created_at) VALUES (?, ?, 'pending', ?)",
  ).bind(call.callSid, call.from, now).run();
  if (!added.meta.changes) return; // Same webhook twice.

  const finish = (outcome: string, conversationId: number | null) =>
    d.db.prepare("UPDATE calls SET outcome = ?, conversation_id = ? WHERE call_sid = ?")
      .bind(outcome, conversationId, call.callSid).run();

  if (await isOptedOut(d, call.from)) return void await finish("opted_out", null);
  const current = await currentConversation(d, call.from);
  if (current) return void await finish("ignored", current.id);

  const { conversation, isNew } = await startConversation(d, call.from);
  if (!isNew) return void await finish("ignored", conversation.id); // Another call or text got here first.
  let texted = false;
  try {
    const body = d.config.existingNumber ? texts.firstTextFrom(d.config.businessName) : texts.FIRST_TEXT;
    texted = await sendToCustomer(d, conversation, body, "first");
  } catch (error) {
    // Don't lose the call: if it can't be texted now, the owner should know.
    console.error("First text failed", error);
    await alertCannotText(d, conversation).catch((e) => console.error("Owner alert failed", e));
  }
  await finish(texted ? "texted" : "pending", conversation.id);
}

export async function handleIncomingText(
  d: Deps, text: { messageSid: string; from: string; body: string; media?: Media[] },
): Promise<void> {
  const seen = () => d.db.prepare("SELECT 1 FROM messages WHERE message_sid = ?").bind(text.messageSid).first();
  if (await seen()) return;

  const now = d.now();
  const conversation = (await currentConversation(d, text.from)) ?? (await startConversation(d, text.from)).conversation;
  try {
    // One transaction: a saved text always has a reply job, so a crash after this can't lose it.
    await d.db.batch([
      d.db.prepare(
        "INSERT INTO messages (conversation_id, direction, message_sid, body, media, created_at) VALUES (?, 'in', ?, ?, ?, ?)",
      ).bind(conversation.id, text.messageSid, text.body, JSON.stringify(text.media ?? []), now),
      d.db.prepare("UPDATE conversations SET last_activity_at = ? WHERE id = ?").bind(now, conversation.id),
      jobStatement(d, conversation.id, "reply", now + REPLY_DELAY),
    ]);
  } catch (error) {
    if (await seen()) return; // The same webhook arrived twice at once.
    throw error;
  }
  // Opt-outs and danger don't wait for the reply job. It repeats these checks if this fails.
  await urgentChecks(d, conversation.id);
}

/** A text never reached the customer, most likely because it's a landline. */
export async function handleDeliveryFailure(d: Deps, messageSid: string): Promise<void> {
  const row = await d.db.prepare("SELECT conversation_id AS id FROM messages WHERE message_sid = ? AND direction = 'out'")
    .bind(messageSid).first<{ id: number }>();
  if (row) await alertCannotText(d, await getConversation(d, row.id));
}

/** Runs everything that is due. Call it on a timer; the simulator can move the clock instead. */
export async function runDueJobs(d: Deps): Promise<void> {
  const { results } = await d.db.prepare("SELECT * FROM jobs WHERE due_at <= ? ORDER BY due_at")
    .bind(d.now()).all<{ conversation_id: number; kind: JobKind; due_at: number; attempts: number }>();
  for (const job of results) {
    // Claim the job by pushing it back a minute. If this run dies, it comes due again.
    const retryAt = d.now() + MINUTE;
    const claimed = await d.db.prepare(
      "UPDATE jobs SET due_at = ?, attempts = attempts + 1 WHERE conversation_id = ? AND kind = ? AND due_at = ?",
    ).bind(retryAt, job.conversation_id, job.kind, job.due_at).run();
    if (!claimed.meta.changes) continue;
    try {
      await { reply: processReply, quiet: sendPartialLead, summary: sendSummary }[job.kind](d, job.conversation_id);
    } catch (error) {
      console.error(`Job ${job.kind} failed for conversation ${job.conversation_id}`, error);
      if (job.attempts + 1 < 5) continue;
      if (job.kind === "reply") {
        await alertCannotText(d, await getConversation(d, job.conversation_id)).catch((e) => console.error("Owner alert failed", e));
      }
    }
    // Only if a new text hasn't rescheduled it meanwhile.
    await d.db.prepare("DELETE FROM jobs WHERE conversation_id = ? AND kind = ? AND due_at = ?")
      .bind(job.conversation_id, job.kind, retryAt).run();
  }
}

export async function nextJobDue(db: D1Database): Promise<number | null> {
  return (await db.prepare("SELECT MIN(due_at) AS due FROM jobs").first<{ due: number | null }>())?.due ?? null;
}

// ---------- Opt-outs, danger and emergencies ----------

/** Returns true if the pending texts are fully dealt with and need no AI reply. */
async function urgentChecks(d: Deps, id: number): Promise<boolean> {
  const conversation = await getConversation(d, id);
  const pending = await pendingTexts(d, id);
  if (!pending.length) return true;
  const phone = conversation.customer_phone;
  const danger = pending.some((m) => isDanger(m.body));

  if (await isOptedOut(d, phone)) {
    if (pending.some((m) => isOptIn(m.body))) {
      await d.db.prepare("DELETE FROM opt_outs WHERE phone = ?").bind(phone).run();
      await setState(d, id, "open");
      await sendToCustomer(d, conversation, texts.optInText, "opt_in");
    } else if (danger) {
      // They can't be texted, but the owner can still be told.
      await alertOwner(d, id, "danger", `DANGER from ${phone}, who opted out of texts:\n${quote(pending)}`);
    }
    await markProcessed(d, pending);
    return true;
  }
  if (danger && !conversation.danger_at) {
    await handleDanger(d, conversation, pending);
    // "I smell gas, stop texting me": they get the safety message, then the opt-out.
    if (pending.some((m) => isOptOut(m.body))) await optOut(d, conversation);
    return true;
  }
  if (pending.some((m) => isOptOut(m.body))) {
    await optOut(d, conversation);
    await markProcessed(d, pending);
    return true;
  }
  if (conversation.state === "danger") {
    await alertOwner(d, id, "danger_update", `More from ${phone} (danger reported):\n${quote(pending)}`);
    if (!(await hasSent(d, id, "danger_follow_up"))) {
      await sendToCustomer(d, conversation, texts.dangerFollowUp(d.config.businessName), "danger_follow_up");
    }
    await markProcessed(d, pending);
    return true;
  }
  if (pending.some((m) => isEmergency(m.body, d.config, d.now()))) await handleEmergency(d, conversation, pending);
  return false;
}

async function handleDanger(d: Deps, conversation: Conversation, pending: Message[]): Promise<void> {
  const { id, customer_phone: phone } = conversation;
  const claimed = await d.db.prepare(
    "UPDATE conversations SET danger_at = ?, state = 'danger' WHERE id = ? AND danger_at IS NULL",
  ).bind(d.now(), id).run();
  if (!claimed.meta.changes) return;
  const lead = await getLead(d, id);
  // Both must be tried, even if one fails.
  const results = await Promise.allSettled([
    sendToCustomer(d, conversation, texts.safetyText(d.config.businessName), "safety"),
    alertOwner(d, id, "danger",
      texts.leadText("DANGER: customer told to get out and call 911", lead, phone, []) + `\nThey said: ${quote(pending)}`),
  ]);
  const failed = results.find((r) => r.status === "rejected");
  if (failed) {
    // Undo the claim so the reply job tries again. A repeated warning beats a missing one.
    await d.db.prepare("UPDATE conversations SET danger_at = NULL, state = ? WHERE id = ?")
      .bind(conversation.state, id).run();
    throw failed.reason;
  }
  await d.db.batch([
    d.db.prepare("UPDATE leads SET urgency = 'emergency', updated_at = ? WHERE conversation_id = ?").bind(d.now(), id),
    d.db.prepare("DELETE FROM jobs WHERE conversation_id = ? AND kind != 'reply'").bind(id),
  ]);
  await markProcessed(d, pending);
}

async function handleEmergency(d: Deps, conversation: Conversation, pending: Message[]): Promise<void> {
  const { id, customer_phone: phone } = conversation;
  const claimed = await d.db.prepare("UPDATE conversations SET emergency_at = ? WHERE id = ? AND emergency_at IS NULL")
    .bind(d.now(), id).run();
  if (!claimed.meta.changes) return;
  await d.db.prepare("UPDATE leads SET urgency = 'emergency' WHERE conversation_id = ?").bind(id).run();
  try {
    const heading = "EMERGENCY: still getting details";
    await alertOwner(d, id, "emergency",
      texts.leadText(heading, await getLead(d, id), phone, []) + `\nThey said: ${quote(pending)}`);
  } catch (error) {
    await d.db.prepare("UPDATE conversations SET emergency_at = NULL WHERE id = ?").bind(id).run();
    throw error;
  }
}

async function optOut(d: Deps, conversation: Conversation): Promise<void> {
  const { id, customer_phone: phone } = conversation;
  const wasOpen = (await getConversation(d, id)).state === "open";
  const added = await d.db.prepare("INSERT OR IGNORE INTO opt_outs (phone, created_at) VALUES (?, ?)")
    .bind(phone, d.now()).run();
  await setState(d, id, "opted_out");
  await d.db.prepare("DELETE FROM jobs WHERE conversation_id = ? AND kind = 'quiet'").bind(id).run();
  if (added.meta.changes) {
    // The only text allowed after an opt-out, so it skips the check in sendToCustomer.
    await deliver(d, conversation, texts.optOutText(d.config.businessName), "opt_out");
  }
  // What they told us before opting out is still a lead the owner can call.
  if (wasOpen && (await getLead(d, id)).problem) await scheduleSummary(d, id);
}

// ---------- The AI conversation ----------

async function processReply(d: Deps, id: number): Promise<void> {
  if (await urgentChecks(d, id)) return;
  const conversation = await getConversation(d, id);
  const pending = await pendingTexts(d, id);
  const lead = await getLead(d, id);
  const lastPending = pending.at(-1)!.id;
  const phone = conversation.customer_phone;

  if (conversation.state === "muted") return markProcessed(d, pending);
  if ((await countReplies(d, id)) >= MAX_REPLIES) {
    await alertOwner(d, id, "forwarded", `${phone} is still texting and needs a person:\n${quote(pending)}`);
    return markProcessed(d, pending);
  }

  const asks = JSON.parse(lead.asks) as Partial<Record<Field, number>>;
  const canStillAsk = (field: Field) => (asks[field] ?? 0) < MAX_ASKS;
  const wasFinished = conversation.state === "complete";

  let turn: AiTurn;
  try {
    turn = await d.brain({
      config: d.config,
      localNow: new Date(d.now()).toLocaleString("en-US", { timeZone: d.config.timeZone, dateStyle: "full", timeStyle: "short" }),
      state: conversation.state,
      lead,
      canAsk: wasFinished ? [] : askOrder(conversation.emergency_at !== null).filter((f) => canStillAsk(f) && (!lead[f] || (f === "problem" && !asks.problem))),
      transcript: await transcript(d, id),
    });
  } catch (error) {
    console.error(`AI failed for conversation ${id}`, error);
    await alertOwner(d, id, "forwarded", `The assistant couldn't answer ${phone}. They said:\n${quote(pending)}`);
    if (!(await hasSent(d, id, "fallback"))) {
      await sendToCustomer(d, conversation, texts.fallbackText(d.config.businessName), "fallback");
    }
    return markProcessed(d, pending);
  }

  if (turn.danger && !conversation.danger_at) return handleDanger(d, conversation, pending);

  // They texted again while the AI was thinking. Drop this answer; the next run covers everything.
  const newest = (await pendingTexts(d, id)).at(-1);
  if (newest && newest.id !== lastPending) return;

  const updated: Lead = {
    ...lead,
    name: turn.name || lead.name,
    address: turn.address || lead.address,
    problem: turn.problem || lead.problem,
    // Once it's an emergency it stays one; the owner decides otherwise.
    urgency: turn.emergency || conversation.emergency_at ? "emergency" : turn.urgency ?? lead.urgency,
    callback_time: turn.callback_time || lead.callback_time,
    owner_note: addNote(lead.owner_note, turn.owner_note),
    kind: turn.kind,
  };
  await saveLead(d, updated);
  const reply = turn.reply.trim();

  if (turn.wants_opt_out) {
    await optOut(d, conversation);
    return markProcessed(d, pending);
  }
  if (turn.emergency && turn.kind === "job") await handleEmergency(d, conversation, pending);

  if (turn.kind === "abusive") {
    await setState(d, id, "muted");
    await sendToCustomer(d, conversation, texts.abusiveText(d.config.businessName), "closing");
    return markProcessed(d, pending);
  }
  if (turn.kind === "not_a_lead") {
    // Say goodbye once, then stay quiet unless it turns into a real job.
    if (conversation.state !== "closed" && reply) await sendToCustomer(d, conversation, safe(d, reply), "closing");
    await setState(d, id, "closed");
    return markProcessed(d, pending);
  }

  if (wasFinished) {
    const changed = FIELDS.some((f) => updated[f] !== lead[f]) || updated.owner_note !== lead.owner_note;
    if (changed) {
      // Something new came in, so it needs another look even if it was marked done.
      await d.db.prepare("UPDATE leads SET status = 'new' WHERE conversation_id = ?").bind(id).run();
      await scheduleSummary(d, id);
    }
    if (reply) await sendToCustomer(d, conversation, safe(d, reply), "chat");
    return markProcessed(d, pending);
  }

  const needed = askOrder(updated.urgency === "emergency").filter((f) => neededFields(turn.kind).includes(f));
  const open = needed.filter((f) => !updated[f] && canStillAsk(f));
  const asked = turn.asking_about;
  const askIsFine = asked !== null && needed.includes(asked) && canStillAsk(asked) &&
    (!updated[asked] || (asked === "problem" && !asks.problem));

  let text = reply;
  let asking: Field | null = null;
  const done = turn.wants_call_now || (!open.length && !askIsFine);
  if (done) {
    if (!text || asked !== null || makesPromise(text)) text = texts.closingText(d.config.businessName);
  } else if (askIsFine && text && !makesPromise(text)) {
    asking = asked;
  } else {
    // The AI's question is missing or not allowed, so ask the next one in fixed words.
    asking = open[0] ?? asked!;
    const start = makesPromise(text) ? texts.noPromiseText(d.config.businessName) : asked === null ? text : "";
    text = `${start} ${texts.QUESTIONS[asking]}`.trim();
  }

  await sendToCustomer(d, conversation, text, done ? "closing" : "chat");
  if (asking) {
    asks[asking] = (asks[asking] ?? 0) + 1;
    await d.db.prepare("UPDATE leads SET asks = ? WHERE conversation_id = ?").bind(JSON.stringify(asks), id).run();
  }
  await setState(d, id, done ? "complete" : "open");
  await markProcessed(d, pending);
  if (done) {
    await d.db.prepare("DELETE FROM jobs WHERE conversation_id = ? AND kind = 'quiet'").bind(id).run();
    await scheduleSummary(d, id);
  } else {
    await jobStatement(d, id, "quiet", d.now() + QUIET_AFTER).run();
  }
}

/** In an emergency the address matters most. */
const askOrder = (emergency: boolean): readonly Field[] =>
  emergency ? ["address", ...FIELDS.filter((f) => f !== "address")] : FIELDS;

/** For replies that bypass the question logic: never let a price or time through. */
const safe = (d: Deps, reply: string) => (makesPromise(reply) ? texts.noPromiseText(d.config.businessName) : reply);

function addNote(old: string | null, added: string | null): string | null {
  if (!added || old?.includes(added)) return old;
  if (!old || added.includes(old)) return added;
  return `${old}; ${added}`;
}

// ---------- Telling the owner ----------

async function scheduleSummary(d: Deps, id: number): Promise<void> {
  const { emergency_at } = await getConversation(d, id);
  await jobStatement(d, id, "summary", emergency_at ? d.now() : nextDaytime(d.now(), d.config.timeZone)).run();
}

/** The customer went quiet: pass on what we have. */
async function sendPartialLead(d: Deps, id: number): Promise<void> {
  if ((await getConversation(d, id)).state === "open") await scheduleSummary(d, id);
}

/** Written when it is sent, so a summary held overnight includes later corrections. */
async function sendSummary(d: Deps, id: number): Promise<void> {
  const conversation = await getConversation(d, id);
  if (["closed", "muted", "danger"].includes(conversation.state)) return;
  const lead = await getLead(d, id);
  const missing = neededFields(lead.kind).filter((f) => !lead[f]);
  const label = conversation.state === "open" ? "partial lead"
    : lead.kind === "existing_customer" ? "message from a customer" : "lead";
  const heading = `${conversation.emergency_at ? "EMERGENCY " : ""}${lead.owner_notified_at ? "Updated" : "New"} ${label}`;
  await alertOwner(d, id, "summary", texts.leadText(heading, lead, conversation.customer_phone, missing));
  await d.db.prepare("UPDATE leads SET owner_notified_at = ? WHERE conversation_id = ?").bind(d.now(), id).run();
}

async function alertOwner(d: Deps, id: number, kind: string, body: string): Promise<void> {
  const { failure } = await d.send(d.config.ownerPhone, body);
  if (failure) throw new Error(`Can't text the owner: ${failure}`);
  await d.db.prepare("INSERT INTO owner_alerts (conversation_id, kind, body, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, kind, body, d.now()).run();
}

/** Once per conversation. Not for people who opted out: that isn't a fault. */
async function alertCannotText(d: Deps, { id, customer_phone: phone }: Conversation): Promise<void> {
  if (await isOptedOut(d, phone)) return;
  const told = await d.db.prepare("SELECT 1 FROM owner_alerts WHERE conversation_id = ? AND kind = 'cannot_text'").bind(id).first();
  if (told) return;
  const lead = await getLead(d, id);
  await alertOwner(d, id, "cannot_text", texts.leadText("Couldn't text this caller. Please call them back", lead, phone, []));
}

// ---------- Texting the customer ----------

/** Every customer text goes through here, so nobody is texted after opting out. */
async function sendToCustomer(d: Deps, conversation: Conversation, body: string, kind: string): Promise<boolean> {
  if (await isOptedOut(d, conversation.customer_phone)) return false;
  return deliver(d, conversation, body, kind);
}

async function deliver(d: Deps, conversation: Conversation, body: string, kind: string): Promise<boolean> {
  const { sid, failure } = await d.send(conversation.customer_phone, body);
  if (failure === "opted_out") {
    // Twilio saw their STOP and already confirmed it, so make sure we remember it too.
    await d.db.prepare("INSERT OR IGNORE INTO opt_outs (phone, created_at) VALUES (?, ?)")
      .bind(conversation.customer_phone, d.now()).run();
    return false;
  }
  if (failure) {
    await alertCannotText(d, conversation);
    return false;
  }
  await d.db.batch([
    d.db.prepare("INSERT INTO messages (conversation_id, direction, message_sid, body, kind, created_at) VALUES (?, 'out', ?, ?, ?, ?)")
      .bind(conversation.id, sid ?? null, body, kind, d.now()),
    d.db.prepare("UPDATE conversations SET last_activity_at = ? WHERE id = ?").bind(d.now(), conversation.id),
  ]);
  return true;
}

// ---------- Database ----------

const isOptedOut = async (d: Deps, phone: string) =>
  (await d.db.prepare("SELECT 1 FROM opt_outs WHERE phone = ?").bind(phone).first()) !== null;

/** The conversation this number is still in: active within the last 24 hours. */
const currentConversation = (d: Deps, phone: string) =>
  d.db.prepare("SELECT * FROM conversations WHERE customer_phone = ? AND last_activity_at > ? ORDER BY id DESC LIMIT 1")
    .bind(phone, d.now() - SAME_JOB_WINDOW).first<Conversation>();

/** Safe when two texts from a new number arrive at once: only one of them starts the conversation. */
async function startConversation(d: Deps, phone: string): Promise<{ conversation: Conversation; isNew: boolean }> {
  const now = d.now();
  const [added] = await d.db.batch<Conversation>([
    d.db.prepare(
      `INSERT INTO conversations (customer_phone, created_at, last_activity_at) SELECT ?1, ?2, ?2
       WHERE NOT EXISTS (SELECT 1 FROM conversations WHERE customer_phone = ?1 AND last_activity_at > ?3) RETURNING *`,
    ).bind(phone, now, now - SAME_JOB_WINDOW),
    d.db.prepare(
      "INSERT OR IGNORE INTO leads (conversation_id, updated_at) SELECT MAX(id), ? FROM conversations WHERE customer_phone = ?",
    ).bind(now, phone),
  ]);
  const conversation = added!.results[0];
  return conversation ? { conversation, isNew: true } : { conversation: (await currentConversation(d, phone))!, isNew: false };
}

const getConversation = async (d: Deps, id: number) =>
  (await d.db.prepare("SELECT * FROM conversations WHERE id = ?").bind(id).first<Conversation>())!;

const getLead = async (d: Deps, id: number) =>
  (await d.db.prepare("SELECT * FROM leads WHERE conversation_id = ?").bind(id).first<Lead>())!;

const saveLead = (d: Deps, l: Lead) =>
  d.db.prepare(
    "UPDATE leads SET name=?, address=?, problem=?, urgency=?, callback_time=?, owner_note=?, kind=?, updated_at=? WHERE conversation_id=?",
  ).bind(l.name, l.address, l.problem, l.urgency, l.callback_time, l.owner_note, l.kind, d.now(), l.conversation_id).run();

const setState = (d: Deps, id: number, state: Conversation["state"]) =>
  d.db.prepare("UPDATE conversations SET state = ? WHERE id = ?").bind(state, id).run();

const pendingTexts = async (d: Deps, id: number) =>
  (await d.db.prepare(
    "SELECT * FROM messages WHERE conversation_id = ? AND direction = 'in' AND processed_at IS NULL ORDER BY id",
  ).bind(id).all<Message>()).results;

async function markProcessed(d: Deps, messages: Message[]): Promise<void> {
  if (!messages.length) return;
  await d.db.batch(messages.map((m) =>
    d.db.prepare("UPDATE messages SET processed_at = ? WHERE id = ?").bind(d.now(), m.id)));
}

const hasSent = async (d: Deps, id: number, kind: string) =>
  (await d.db.prepare("SELECT 1 FROM messages WHERE conversation_id = ? AND direction = 'out' AND kind = ?")
    .bind(id, kind).first()) !== null;

const countReplies = async (d: Deps, id: number) =>
  (await d.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND direction = 'out'")
    .bind(id).first<{ n: number }>())!.n;

const jobStatement = (d: Deps, id: number, kind: JobKind, dueAt: number) =>
  d.db.prepare(
    `INSERT INTO jobs (conversation_id, kind, due_at) VALUES (?, ?, ?)
     ON CONFLICT (conversation_id, kind) DO UPDATE SET due_at = excluded.due_at, attempts = 0`,
  ).bind(id, kind, dueAt);

async function transcript(d: Deps, id: number) {
  const { results } = await d.db.prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY id").bind(id).all<Message>();
  return results.map((m) => ({
    from: m.direction === "in" ? "customer" as const : "business" as const,
    text: describe(m),
    ...(m.direction === "in" && !m.processed_at ? { pending: true as const } : {}),
  }));
}

function describe(m: Message): string {
  const media = (JSON.parse(m.media) as Media[]).map(({ contentType }) =>
    contentType.startsWith("image/") ? "[photo]" : contentType.startsWith("audio/") ? "[voice message]" : "[file]");
  return [m.body, ...media].filter(Boolean).join(" ");
}

const quote = (messages: Message[]) => messages.map((m) => `"${describe(m)}"`).join("\n");
