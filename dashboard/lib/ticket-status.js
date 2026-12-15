// Ticket status — ONE canonical model for a support ticket, in the shape of lib/svc-status.js.
// Imported by db.js (the transitions and their stamps), the list/detail pages (pills, filters,
// roll-ups) and global search. Pure: safe on client and server. Spec: docs/ticketing.md §4–5.
//
// The axis that matters is WHO OWES THE NEXT REPLY. `pending` is the only state where the customer
// owes us, and so the only state a clock may ever run in: a `new` or `open` ticket can never
// auto-close however old it gets, because if the office has not answered, the ticket is the
// office's problem. It earns an overdue badge, not a closure.
import { can } from "./roles.js";
import { ticketCategoryLabel } from "./ticket-intake.js";

export const TICKET_STATUSES = [
  { key: "new",     label: "New",     owes: "us",       clock: false },
  { key: "open",    label: "Open",    owes: "us",       clock: false },
  { key: "pending", label: "Pending", owes: "customer", clock: true  },
  { key: "solved",  label: "Solved",  owes: null,       clock: false },
  { key: "closed",  label: "Closed",  owes: null,       clock: false },
];
// Keys the first release stored → canonical keys (one-time data normalization in db.js).
export const TICKET_STATUS_ALIAS = { in_progress: "open", resolved: "solved" };
// Off the board. `solved` is terminal-ish — done, but a reply reopens it; `closed` is terminal.
export const TICKET_DONE = ["solved", "closed"];
export const TICKET_LIVE = ["new", "open", "pending"];
// The same list as a SQL literal, for the queries that ask "is this ticket still live". Includes
// the legacy keys, so a row written before the normalization still reads as done.
export const TICKET_DONE_SQL = "('solved','closed','resolved')";

export const ticketStatusKey = (key) => {
  const k = TICKET_STATUS_ALIAS[key] || key;
  return TICKET_STATUSES.some((s) => s.key === k) ? k : "open";
};
export const ticketStatus = (key) => TICKET_STATUSES.find((s) => s.key === ticketStatusKey(key));
export const ticketStatusIndex = (key) => TICKET_STATUSES.findIndex((s) => s.key === ticketStatusKey(key));
export const ticketStatusLabel = (key) => ticketStatus(key).label;
export const ticketIsOpen = (key) => !TICKET_DONE.includes(ticketStatusKey(key));
export const ticketOwes = (key) => ticketStatus(key).owes;
export const ticketClockRuns = (key) => ticketStatus(key).clock;

export const TICKET_CLOSE_REASONS = [
  { key: "answered",    label: "Answered" },
  { key: "no_response", label: "No response" },
  { key: "duplicate",   label: "Duplicate" },
  { key: "withdrawn",   label: "Withdrawn" },
];
export const ticketCloseReasonLabel = (key) => TICKET_CLOSE_REASONS.find((r) => r.key === key)?.label || "";

// The Pending clock's thresholds, in calendar days (docs/ticketing.md §5). Defaults here, overridable
// from the vault in the sweep that reads them — the numbers live in one place so the email that warns
// the customer and the sweep that acts on them can never quote different figures.
export const TICKET_CLOCK = { nudge: 3, autoclose: 5, solvedClose: 7 };

// The number a customer quotes on the phone — plain decimal, derived from the row id so it is
// unique and monotone without a second counter to keep in step. A gap means an archived ticket.
export const makeTicketNo = (id) => `TKT-${1000 + Number(id)}`;
// "1001", "tkt-1001", "TKT 1001" → "TKT-1001". Null when it isn't a ticket number at all.
export function parseTicketNo(s) {
  const m = String(s || "").trim().match(/^(?:tkt[\s-]*)?(\d{3,7})$/i);
  return m ? `TKT-${m[1]}` : null;
}

// The ladder, as events rather than assignments: a surface says what happened, this says what the
// status becomes. null = nothing moves. SERVER-OWNED — db.js is the only caller that writes it.
export function ticketNext(current, event) {
  const cur = ticketStatusKey(current);
  switch (event) {
    case "staff_reply":    return cur === "new" ? "open" : null;       // answering doesn't reopen a solved ticket
    case "staff_ask":      return cur === "closed" ? null : "pending"; // we asked for information — their turn
    case "customer_reply": return cur === "open" ? null : "open";      // any reply cancels the clock
    case "solve":          return "solved";
    case "close":          return "closed";
    case "reopen":         return "open";
    default:               return null;
  }
}

// Whole days elapsed since a UTC "YYYY-MM-DD HH:MM:SS" stamp. Used for "Pending 4d" and, from the
// sweep's phase, for the nudge/close arithmetic. Returns null when there is nothing to count.
export function ticketDaysSince(ts, now = Date.now()) {
  if (!ts) return null;
  const t = Date.parse(String(ts).includes("T") ? ts : String(ts).replace(" ", "T") + "Z");
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((now - t) / 86400000));
}

// Does this ticket face the customer at all? `audience` is the staff control under "Who can see
// this ticket", and unticking Customer there promises "Internal — hidden from the customer." This
// predicate IS that promise: every customer-side read goes through it, so the label is enforced by
// the server rather than asserted by the UI. Strict — an audience with no "customer" in it, empty
// included, is internal, because the whole purpose of the control is to say who is left out.
export function ticketFacesCustomer(ticket) {
  if (!ticket) return false;
  const list = ticket.audienceList || String(ticket.audience || "").split(",");
  return list.map((s) => String(s).trim()).includes("customer");
}

// Server-side strip for a reader who may not see internal notes: they are REMOVED from the payload,
// not hidden in the UI (project rule 4 — sanitize, don't CSS-hide). docs/ticketing.md §7.
export function sanitizeTicket(ticket, role) {
  if (!ticket) return ticket;
  if (can(role, "ticket.internal.view")) return ticket;
  const messages = (ticket.messages || []).filter((m) => !m.internal);
  return { ...ticket, messages };
}

// Everything a CUSTOMER's browser receives about a ticket, in one place. Notes are stripped first,
// then an explicit whitelist is built — so no staff field (assignee, audience, priority, internal
// ids, the project link) can ride along on a row that happens to carry it. Both customer-facing
// surfaces render this and nothing else: the grant link at /t/<token> and /my-tickets/<id>.
export function customerTicketView(ticket) {
  if (!ticket) return null;
  const safe = sanitizeTicket(ticket, "customer");
  return {
    ticketNo: safe.ticket_no,
    subject: safe.subject,
    category: safe.category ? ticketCategoryLabel(safe.category) : null,
    status: ticketStatusLabel(safe.status),
    owes: ticketOwes(safe.status),
    closed: !ticketIsOpen(safe.status),
    createdAt: safe.created_at,
    updatedAt: safe.updated_at,
    messages: (safe.messages || []).map((m) => ({
      id: m.id,
      mine: m.author_role === "customer",
      author: m.author_role === "customer" ? (safe.requester_name || m.author_name || "You") : (m.author_name || "IOT TECHS"),
      body: m.body,
      at: m.created_at,
      // Whitelisted like everything else here: an id, a name and a type. Never the media id, which
      // is what the public /api/media route would serve by link alone (docs/ticketing.md §8).
      files: (m.files || []).map((f) => ({ id: f.id, name: f.filename || "Attachment", mime: f.mime, bytes: f.bytes })),
    })),
  };
}
