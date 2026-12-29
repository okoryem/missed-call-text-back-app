/** The details we collect, in the order we ask for them. */
export const FIELDS = ["problem", "name", "address", "urgency", "callback_time"] as const;
export type Field = (typeof FIELDS)[number];

export interface Lead {
  conversation_id: number;
  name: string | null;
  address: string | null;
  problem: string | null;
  urgency: "emergency" | "soon" | "flexible" | null;
  callback_time: string | null;
  owner_note: string | null;
  kind: "job" | "existing_customer" | "not_a_lead" | "abusive";
  asks: string;
  status: "new" | "called_back" | "done";
  owner_notified_at: number | null;
}

/** An existing customer only leaves a message; a new job needs everything. */
export const neededFields = (kind: Lead["kind"]): readonly Field[] => (kind === "existing_customer" ? ["problem", "name"] : FIELDS);

export interface Conversation {
  id: number;
  customer_phone: string;
  state: "open" | "complete" | "closed" | "muted" | "danger" | "opted_out";
  created_at: number;
  last_activity_at: number;
  emergency_at: number | null;
  danger_at: number | null;
}

export interface Media { url: string; contentType: string }

export interface Message {
  id: number;
  direction: "in" | "out";
  body: string;
  media: string;
  kind: string;
  processed_at: number | null;
}

/** Sends a real text (Twilio) or a pretend one (simulator, tests). */
export type SendText = (to: string, body: string) => Promise<SendResult>;
/** Throws if trying again might work. A `failure` won't be fixed by trying again. */
export interface SendResult { sid?: string; failure?: "opted_out" | "unreachable" }
