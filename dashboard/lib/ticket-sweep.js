// The Pending clock (docs/ticketing.md §5). The owner's rule: ask for information, nudge at 3 days,
// close at 5 days of silence.
//
//   staff ask ──→ pending, awaiting_since = now, pending_round += 1
//      ├─ day 3  NUDGE: what we need, and that it closes in 2 days
//      ├─ day 5  AUTO-CLOSE: closed, close_reason = "no_response", and we say so
//      └─ customer replies at any point ──→ open, awaiting_since = NULL, clock cancelled
//
// THE RULE NOT TO RELAX: an auto-close requires the nudge to have ACTUALLY SENT, and to have sent
// long enough ago that the deadline it promised has really passed. Closing someone's request for
// "no response" when we never managed to ask them — email dormant, a demo address, a failed send —
// is indefensible. Such a ticket stays pending and is reported as HELD, for a human to deal with.
//
// A clock runs ONLY in `pending`, the one state where the customer owes us the next move. A `new` or
// `open` ticket never auto-closes however old it gets: an unanswered ticket is the office's problem,
// not the customer's.
//
// Arithmetic here only decides WHEN something is due. Whether it has already happened is decided by
// the claim in `ticket_events` — because a sweep is the thing most likely to run twice (overlapping
// timers, a manual cron hit, two instances).
import {
  getPendingClockTickets, getTicketById, updateTicket, secretValue,
  claimTicketEvent, releaseTicketEvent, noteTicketEvent, ticketEvent, logTicketEvent,
} from "./db.js";
import { ticketStatusKey, ticketDaysSince, TICKET_CLOCK } from "./ticket-status.js";
import { emailTicketNudge, emailTicketResolved } from "./ticket-emails.js";

// Vault first (Development ▸ API Keys), then env, then the default — these numbers will want tuning
// once this is live, and tuning them must not need a deploy.
function num(key, fallback) {
  const raw = (() => { try { return secretValue(key); } catch { return null; } })() ?? process.env[key];
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
export function ticketClockDays() {
  const nudge = num("TICKET_NUDGE_DAYS", TICKET_CLOCK.nudge);
  const autoclose = num("TICKET_AUTOCLOSE_DAYS", TICKET_CLOCK.autoclose);
  // A close that lands on or before its own nudge would warn and close in the same breath. If the
  // numbers are configured that way, the close waits a day past the nudge rather than ignoring them.
  return { nudge, autoclose: Math.max(autoclose, nudge + 1) };
}

export const nudgeKey = (round) => `pending_nudge:${round}`;
export const closeKey = (round) => `pending_close:${round}`;

// Pure: what, if anything, is due for this ticket. `nudgeSentAt` is the UTC stamp of a nudge that
// GENUINELY sent (null when none has), which is what makes the no-nudge-no-close rule arithmetic
// rather than a good intention.
export function ticketClockDue(ticket, { now = Date.now(), nudge, autoclose, nudgeSentAt = null } = {}) {
  if (!ticket || ticketStatusKey(ticket.status) !== "pending" || !ticket.awaiting_since) return null;
  const days = ticketDaysSince(ticket.awaiting_since, now);
  if (days == null) return null;
  // Each entry into `pending` is its own round with its own claims: a ticket asked a second time
  // earns a second nudge, because the first round's claim is already spent.
  const round = Math.max(1, Number(ticket.pending_round) || 1);

  if (nudgeSentAt) {
    const sinceNudge = ticketDaysSince(nudgeSentAt, now);
    // The nudge promises them (autoclose - nudge) days. If it went out late — email was dormant for
    // a week and then configured — the clock restarts from the promise, not from the ask. Warning
    // and closing on the same day is the same wrong as never warning at all.
    const promised = autoclose - nudge;
    if (days >= autoclose && (sinceNudge == null || sinceNudge >= promised)) return { action: "close", round, days };
    return null;
  }
  // Past the close threshold with no sent nudge: still a NUDGE, never a close. Late is recoverable;
  // closing unasked is not.
  if (days >= nudge) return { action: "nudge", round, days, overdue: days >= autoclose };
  return null;
}

// The last PUBLIC staff message — what we actually asked for, repeated in the nudge so the customer
// does not have to go and find it. An internal note is never it.
export function lastAsk(ticket) {
  const staff = new Set(["admin", "manager", "sales", "tech"]);
  const msgs = (ticket?.messages || []).filter((m) => !m.internal && staff.has(String(m.author_role || "")));
  return msgs.length ? msgs[msgs.length - 1].body : null;
}

export async function sweepTickets({ now = Date.now() } = {}) {
  const { nudge, autoclose } = ticketClockDays();
  const out = { scanned: 0, nudged: 0, closed: 0, held: 0, waiting: 0 };

  for (const row of getPendingClockTickets()) {
    out.scanned++;
    const sent = ticketEvent(row.id, nudgeKey(Math.max(1, Number(row.pending_round) || 1)));
    const nudgeSentAt = sent?.result === "sent" ? (sent.detail || sent.created_at) : null;
    const due = ticketClockDue(row, { now, nudge, autoclose, nudgeSentAt });
    if (!due) { out.waiting++; continue; }

    if (due.action === "nudge") {
      const full = getTicketById(row.id);
      const r = await emailTicketNudge(full || row, { round: due.round, ask: lastAsk(full) });
      const ok = !!(r && (r.ok || r.id));
      // Record WHEN it sent, in the same UTC basis as awaiting_since, so the close arithmetic has one
      // clock to read. (ticket_events.created_at is written in localtime.)
      if (ok) noteTicketEvent(row.id, nudgeKey(due.round), "sent", new Date(now).toISOString().slice(0, 19).replace("T", " "));
      if (ok) out.nudged++;
      // Past the deadline and the nudge could not go out — it holds, visibly, for a person.
      else if (due.overdue) { out.held++; logTicketEvent(row.id, { key: `pending_held:${due.round}:${due.days}`, kind: "status", detail: `held at ${due.days}d — no nudge sent`, result: String(r?.skipped || r?.error || "not-sent") }); }
      continue;
    }

    // Close. The claim is taken BEFORE the row is touched, so two overlapping runs cannot both close
    // it and cannot both tell the customer.
    if (!claimTicketEvent(row.id, closeKey(due.round), { kind: "status", detail: `auto-closed at ${due.days}d — no response` })) continue;
    try {
      updateTicket(row.id, { status: "closed", close_reason: "no_response" });
      noteTicketEvent(row.id, closeKey(due.round), "closed");
      const after = getTicketById(row.id);
      await emailTicketResolved(after || row, { reason: "no_response" });
      out.closed++;
    } catch (e) {
      // The row was not closed, so the claim must go back or it would never be closed at all.
      releaseTicketEvent(row.id, closeKey(due.round));
      console.error(`[ticket-sweep] close failed for ${row.ticket_no || row.id}: ${e?.message || e}`);
    }
  }

  if (out.nudged || out.closed || out.held) {
    console.log(`[ticket-sweep] scanned ${out.scanned} · nudged ${out.nudged} · closed ${out.closed} · held ${out.held}`);
  }
  return out;
}
