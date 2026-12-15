// The read-back grant for a ticket (docs/ticketing.md §9). A public requester has no login, so the
// link we send them IS the credential: a random token, stored HASHED, bound to one ticket, expiring.
// Same shape as lib/esign/session.js, deliberately simpler — an esign session is layered on top of
// an existing PIN/login grant, whereas this one stands alone, so it grants the least it can:
//
//   read this ONE ticket's public messages · post a public reply to it · nothing else.
//
// No status control, no other ticket, no project, no account. A leaked link exposes one
// conversation, which is the same exposure as the email it arrived in.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { sqliteHandle } from "./db.js";
import { ticketFacesCustomer } from "./ticket-status.js";

export const GRANT_TTL_DAYS = 30;
const DAY_MS = 86400000;
const h = () => sqliteHandle();
const hashToken = (t) => createHash("sha256").update(String(t)).digest("hex");
const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const iso = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

export const grantPath = (token) => `/t/${token}`;

// How many of a requester's links stay live at once. Phase 3 revoked the previous grant on every
// mint, so "the latest email carries the only working link". Phase 4 made that wrong: once each
// email carries a link, the customer opening the FIRST email we sent them would hit a dead end on
// their own thread. Revocation bought nothing either — the newest email is exactly as leakable as
// the old one, and the plaintext token is unrecoverable, so an existing grant cannot be re-sent.
// So several links may be live, each for the same one ticket, each expiring on its own, with the
// oldest beyond this many retired. Revoking ALL of them is still one call (revokeTicketGrants).
export const GRANT_KEEP_LIVE = 5;

// Mint a grant for a ticket. The plaintext token is returned once, to be put in exactly one link;
// only its hash is stored.
export function mintTicketGrant(ticketId, { email = null, ttlDays = GRANT_TTL_DAYS, now = Date.now(), keep = GRANT_KEEP_LIVE } = {}) {
  const id = Number(ticketId);
  if (!id) return null;
  const key = String(email || "").trim().toLowerCase() || null;
  h().prepare(`UPDATE ticket_grants SET revoked_at = datetime('now')
     WHERE ticket_id = ? AND revoked_at IS NULL AND COALESCE(email,'') = COALESCE(?,'')
       AND id NOT IN (SELECT id FROM ticket_grants
                      WHERE ticket_id = ? AND revoked_at IS NULL AND COALESCE(email,'') = COALESCE(?,'')
                      ORDER BY id DESC LIMIT ?)`)
    .run(id, key, id, key, Math.max(0, Number(keep) - 1));
  const token = randomBytes(24).toString("base64url");
  h().prepare("INSERT INTO ticket_grants (ticket_id, token_hash, email, expires_at) VALUES (?,?,?,?)")
    .run(id, hashToken(token), key, iso(now + ttlDays * DAY_MS));
  return { token, path: grantPath(token), expiresAt: iso(now + ttlDays * DAY_MS) };
}

// Validate a token. Returns { ok, ticketId, grant } or { ok:false, code }. Nothing about the caller
// is trusted — the token alone decides, and it decides for exactly one ticket.
export function validateTicketGrant(token, { now = Date.now() } = {}) {
  if (!token || typeof token !== "string" || token.length < 20) return { ok: false, code: "NO_GRANT" };
  const row = h().prepare("SELECT * FROM ticket_grants WHERE token_hash = ?").get(hashToken(token));
  if (!row || !same(row.token_hash, hashToken(token))) return { ok: false, code: "NO_GRANT" };
  if (row.revoked_at) return { ok: false, code: "REVOKED" };
  if (Date.parse(String(row.expires_at).replace(" ", "T") + "Z") <= now) return { ok: false, code: "EXPIRED" };
  // The grant is for a CONVERSATION WITH THE CUSTOMER, so it lives or dies with the audience: a
  // ticket the office has since made internal stops opening. It answers NO_GRANT rather than a code
  // of its own, so the holder learns the link does not work and not that the thread was
  // reclassified. Checked live rather than revoking the rows on the flip, so one rule decides this
  // in one place and re-ticking Customer restores the links they already hold, as it does the list.
  const t = h().prepare("SELECT audience FROM tickets WHERE id = ?").get(Number(row.ticket_id));
  if (!ticketFacesCustomer(t)) return { ok: false, code: "NO_GRANT" };
  return { ok: true, ticketId: Number(row.ticket_id), grant: row };
}

// Stamp a use, and slide the expiry forward: someone actively following a thread should not lose
// their link mid-conversation.
export function touchTicketGrant(grantId, { ttlDays = GRANT_TTL_DAYS, now = Date.now() } = {}) {
  h().prepare("UPDATE ticket_grants SET used_at = datetime('now'), uses = uses + 1, expires_at = ? WHERE id = ?")
    .run(iso(now + ttlDays * DAY_MS), Number(grantId));
}

export function revokeTicketGrants(ticketId) {
  h().prepare("UPDATE ticket_grants SET revoked_at = datetime('now') WHERE ticket_id = ? AND revoked_at IS NULL").run(Number(ticketId));
}

export const GRANT_MESSAGE = {
  NO_GRANT: "This link isn't valid. Check the latest email we sent you, or call us.",
  EXPIRED:  "This link has expired. Call us and we'll send a new one.",
  REVOKED:  "This link has been replaced. Check the latest email we sent you.",
};
