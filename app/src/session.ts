import { DAY, MINUTE } from "./config.ts";

const COOKIE = "session";
const LASTS = 30 * DAY;
const MAX_WRONG = 10;
const WRONG_WINDOW = 15 * MINUTE;
export const MIN_PASSWORD = 12;

const encode = (s: string) => new TextEncoder().encode(s);
const hmacKey = (secret: string) =>
  crypto.subtle.importKey("raw", encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const toHex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((n) => n.toString(16).padStart(2, "0")).join("");

/** Signed with the password, so changing the password signs everyone out. */
export async function sessionCookie(password: string, secure: boolean): Promise<string> {
  const expires = String(Date.now() + LASTS);
  const signature = toHex(await crypto.subtle.sign("HMAC", await hmacKey(password), encode(`session:${expires}`)));
  return `${COOKIE}=${expires}.${signature}; Path=/leads; HttpOnly; SameSite=Lax; Max-Age=${LASTS / 1000}${secure ? "; Secure" : ""}`;
}
export const clearedCookie = `${COOKIE}=; Path=/leads; HttpOnly; SameSite=Lax; Max-Age=0`;

export async function isSignedIn(request: Request, password: string): Promise<boolean> {
  const match = /(?:^|; )session=(\d{13})\.([0-9a-f]{64})(?:;|$)/.exec(request.headers.get("cookie") ?? "");
  if (!match || Number(match[1]) < Date.now()) return false;
  const signature = Uint8Array.from(match[2]!.match(/../g)!, (h) => parseInt(h, 16));
  return crypto.subtle.verify("HMAC", await hmacKey(password), signature, encode(`session:${match[1]}`));
}

/** Each try is counted before it is checked, so many at once can't slip past the limit. */
export async function checkPassword(db: D1Database, ip: string, given: string, password: string): Promise<"ok" | "wrong" | "wait"> {
  const now = Date.now();
  const [, , count] = await db.batch<{ n: number }>([
    db.prepare("DELETE FROM login_attempts WHERE at < ?").bind(now - WRONG_WINDOW),
    db.prepare("INSERT INTO login_attempts (ip, at) VALUES (?, ?)").bind(ip, now),
    db.prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ?").bind(ip),
  ]);
  if (count!.results[0]!.n > MAX_WRONG) return "wait";
  // Comparing signatures takes the same time however close the guess is.
  const key = await hmacKey(password);
  const matches = await crypto.subtle.verify("HMAC", key, await crypto.subtle.sign("HMAC", key, encode(given)), encode(password));
  if (!matches) return "wrong";
  await db.prepare("DELETE FROM login_attempts WHERE ip = ?").bind(ip).run();
  return "ok";
}
