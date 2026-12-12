// docs/ticketing.md §5 — phase 5, the Pending clock. Nudge at 3 days, close at 5, and the one rule
// not to relax: no auto-close on a nudge that did not genuinely send.
//
// Every write lands in a THROWAWAY DB_DIR, set before lib/db.js is imported, so the real
// dashboard/data database is never opened. EMAIL_DISABLED keeps the mailer off: a dormant send
// returns {skipped}, which is exactly the case the no-nudge-no-close rule has to survive.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DB_DIR = mkdtempSync(path.join(tmpdir(), "tkt-sweep-"));
process.env.EMAIL_DISABLED = "1";

import { ticketClockDue, ticketClockDays, lastAsk, nudgeKey, closeKey } from "../lib/ticket-sweep.js";
import { TICKET_CLOCK } from "../lib/ticket-status.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const sweepSrc = read("../lib/ticket-sweep.js");
const instr = read("../instrumentation.js");
const route = read("../app/api/cron/tickets/route.js");

const DAY = 86400000;
const NOW = Date.parse("2026-12-20T12:00:00Z");
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const DAYS = { nudge: 3, autoclose: 5 };
const pending = (daysAgo, over = {}) => ({ status: "pending", awaiting_since: stamp(NOW - daysAgo * DAY), pending_round: 1, ...over });
const due = (t, extra = {}) => ticketClockDue(t, { now: NOW, ...DAYS, ...extra });

test("the clock runs ONLY in pending — an unanswered ticket is the office's problem", () => {
  for (const status of ["new", "open", "solved", "closed"]) {
    assert.equal(due({ ...pending(99), status }), null, `${status} must never be swept`);
  }
  // No stamp means the clock never started: a ticket that was pending before this existed is left
  // alone rather than closed on the strength of a date nobody recorded.
  assert.equal(due({ status: "pending", awaiting_since: null, pending_round: 1 }), null);
  assert.equal(due(null), null);
});

test("nudge at 3 days, not before", () => {
  assert.equal(due(pending(0)), null);
  assert.equal(due(pending(2)), null, "two days of silence is not silence yet");
  assert.deepEqual(due(pending(3)), { action: "nudge", round: 1, days: 3, overdue: false });
  assert.equal(due(pending(4)).action, "nudge", "still only a nudge until the close threshold");
});

test("THE RULE: no sent nudge, no close — however old it gets", () => {
  // Past the close threshold with nothing sent. It is a nudge, never a close.
  const old = due(pending(40));
  assert.equal(old.action, "nudge", "closing a request we never managed to ask about is indefensible");
  assert.equal(old.overdue, true, "and it is flagged for a human");
  // With a nudge that genuinely sent, and the promised days elapsed, it closes.
  assert.deepEqual(due(pending(5), { nudgeSentAt: stamp(NOW - 2 * DAY) }), { action: "close", round: 1, days: 5 });
});

test("a late nudge restarts the promise — we never warn and close in the same breath", () => {
  // Email was dormant for a fortnight, then configured: the nudge goes out on day 14 and promises
  // two more days. Closing that same day would be the same wrong as never warning at all.
  const t = pending(14);
  assert.equal(due(t, { nudgeSentAt: stamp(NOW) }), null, "sent today → nothing is due today");
  assert.equal(due(t, { nudgeSentAt: stamp(NOW - 1 * DAY) }), null, "one of the two promised days gone");
  assert.equal(due(t, { nudgeSentAt: stamp(NOW - 2 * DAY) }).action, "close", "both promised days gone");
});

test("each entry into pending is its own round, with its own claims", () => {
  assert.equal(due(pending(3, { pending_round: 2 })).round, 2, "a second ask earns a second nudge");
  assert.equal(due(pending(3, { pending_round: 0 })).round, 1, "a missing round is round one, never zero");
  assert.equal(nudgeKey(2), "pending_nudge:2");
  assert.equal(closeKey(2), "pending_close:2");
});

test("the thresholds are configurable, and a close can never land on its own nudge", () => {
  const d = ticketClockDays();
  assert.equal(d.nudge, TICKET_CLOCK.nudge);
  assert.equal(d.autoclose, TICKET_CLOCK.autoclose);
  assert.ok(d.autoclose > d.nudge, "there is always at least one day between the warning and the act");
  // Misconfigured to warn and close together: the close moves, the warning is not skipped.
  process.env.TICKET_NUDGE_DAYS = "5"; process.env.TICKET_AUTOCLOSE_DAYS = "5";
  const bad = ticketClockDays();
  assert.equal(bad.nudge, 5);
  assert.equal(bad.autoclose, 6, "a same-day close is pushed out, not honoured");
  process.env.TICKET_NUDGE_DAYS = "0"; process.env.TICKET_AUTOCLOSE_DAYS = "abc";
  const junk = ticketClockDays();
  assert.deepEqual(junk, { nudge: TICKET_CLOCK.nudge, autoclose: TICKET_CLOCK.autoclose }, "junk falls back to the defaults");
  delete process.env.TICKET_NUDGE_DAYS; delete process.env.TICKET_AUTOCLOSE_DAYS;
});

test("the nudge repeats what we ASKED — never an internal note", () => {
  const t = { messages: [
    { author_role: "customer", body: "my camera is black", internal: 0 },
    { author_role: "admin", body: "margin is thin here", internal: 1 },
    { author_role: "admin", body: "Which door is it?", internal: 0 },
    { author_role: "admin", body: "chase this one", internal: 1 },
  ] };
  assert.equal(lastAsk(t), "Which door is it?");
  assert.equal(lastAsk({ messages: [{ author_role: "customer", body: "hello", internal: 0 }] }), null,
    "the customer's own words are not something we asked for");
  assert.equal(lastAsk({}), null);
});

test("the sweep is driven two ways and both are safe to hit twice", () => {
  assert.match(route, /user\?\.role === "admin" \|\| \(key && provided && provided === key\)/, "admin session or CRON_KEY");
  assert.match(route, /sweepTickets\(\)/);
  assert.match(instr, /const \{ sweepTickets \} = await import\("\.\/lib\/ticket-sweep\.js"\)/);
  assert.match(instr, /setInterval\(sweepTicketClock, 60 \* 60 \* 1000\)/, "hourly — the thresholds are day-grained");
  // The claim is taken BEFORE the row is touched, so two overlapping runs cannot both close it.
  const at = sweepSrc.indexOf('if (!claimTicketEvent(row.id, closeKey(due.round)');
  assert.ok(at > 0, "the close claims first");
  assert.ok(at < sweepSrc.indexOf('updateTicket(row.id, { status: "closed"'), "and only then writes");
  assert.match(sweepSrc, /releaseTicketEvent\(row\.id, closeKey\(due\.round\)\)/, "a failed close is retryable");
});

test("end to end, in the actual database: ask → nudge → close, and never twice", async () => {
  const db = await import("../lib/db.js");
  const { sweepTickets } = await import("../lib/ticket-sweep.js");

  const id = db.createTicket({ subject: "Which door is it?", status: "new", audience: "admin,manager,customer", body: "my camera is black" });
  db.updateTicket(id, { category: "service" });
  db.sqliteHandle().prepare("UPDATE tickets SET requester_name = ?, requester_email = ? WHERE id = ?")
    .run("Jane Smith", "jane@example.com", id);
  // Staff ASK → pending, stamped, round 1.
  db.addTicketMessage(id, { author_name: "Carlos", author_role: "admin", body: "Which door is it?", ask: true });
  let t = db.getTicketById(id);
  assert.equal(t.status, "pending");
  assert.equal(t.pending_round, 1);
  assert.ok(t.awaiting_since, "the clock started");

  // Day 0: nothing is due.
  assert.deepEqual(await sweepTickets({ now: Date.now() }), { scanned: 1, nudged: 0, closed: 0, held: 0, waiting: 1 });

  // Day 4. The mailer is OFF, so the nudge cannot send — and that is the whole test: it does not
  // bank a nudge it never delivered, and the close that follows must not happen.
  // Captured once: `t` is reassigned below, and a closed ticket has no awaiting_since to read.
  const askedAt = Date.parse(t.awaiting_since.replace(" ", "T") + "Z");
  const day = (n) => askedAt + n * DAY;
  let r = await sweepTickets({ now: day(4) });
  assert.equal(r.nudged, 0, "a dormant mailer sends no nudge");
  assert.equal(db.ticketEvent(id, nudgeKey(1)).result, "not-configured", "and the ledger says so plainly");

  // Day 40. Still pending, still not closed, now reported as HELD for a person.
  r = await sweepTickets({ now: day(40) });
  assert.equal(r.closed, 0, "NEVER closed on a nudge that did not send");
  assert.equal(db.getTicketById(id).status, "pending");

  // Now pretend the nudge did send, three days ago. The close may run.
  db.noteTicketEvent(id, nudgeKey(1), "sent", stamp(day(40) - 3 * DAY));
  r = await sweepTickets({ now: day(40) });
  assert.equal(r.closed, 1);
  t = db.getTicketById(id);
  assert.equal(t.status, "closed");
  assert.equal(t.close_reason, "no_response");
  assert.ok(t.closed_at, "stamped, so it is auditable and reversible");

  // Twice is never. The ticket is out of `pending`, and the claim is spent either way.
  r = await sweepTickets({ now: day(41) });
  assert.deepEqual(r, { scanned: 0, nudged: 0, closed: 0, held: 0, waiting: 0 });
  assert.equal(db.ticketEvent(id, closeKey(1)).result, "closed");

  // Reopen gives the customer their request back, and a fresh round gets a fresh nudge.
  db.updateTicket(id, { status: "open" });
  t = db.getTicketById(id);
  assert.equal(t.status, "open");
  assert.equal(t.closed_at, null, "a reopened ticket is not still carrying its closure");
  db.addTicketMessage(id, { author_name: "Carlos", author_role: "admin", body: "Still the front door?", ask: true });
  t = db.getTicketById(id);
  assert.equal(t.pending_round, 2, "round two");
  r = await sweepTickets({ now: Date.parse(t.awaiting_since.replace(" ", "T") + "Z") + 3 * DAY });
  assert.ok(db.ticketEvent(id, nudgeKey(2)), "round two earns its own nudge claim");
  assert.equal(db.ticketEvent(id, closeKey(2)), null, "and its own, unspent, close claim");
});

test("a customer's reply cancels the clock, and the sweep then has nothing to do", async () => {
  const db = await import("../lib/db.js");
  const { sweepTickets } = await import("../lib/ticket-sweep.js");
  const id = db.createTicket({ subject: "Cancelled clock", status: "new", audience: "admin,customer", body: "help" });
  db.sqliteHandle().prepare("UPDATE tickets SET requester_email = ? WHERE id = ?").run("ada@example.com", id);
  db.addTicketMessage(id, { author_name: "Carlos", author_role: "admin", body: "Which door?", ask: true });
  assert.ok(db.getTicketById(id).awaiting_since);

  db.addTicketMessage(id, { author_name: "Ada", author_role: "customer", body: "the back one" });
  const t = db.getTicketById(id);
  assert.equal(t.status, "open", "their reply puts the ball back on our side");
  assert.equal(t.awaiting_since, null, "and the clock is cancelled, not merely paused");

  // The scan is global, so assert about THIS ticket rather than the count: ninety-nine days on, an
  // open ticket has been neither nudged nor closed.
  await sweepTickets({ now: Date.now() + 99 * DAY });
  assert.equal(db.getTicketById(id).status, "open", "an open ticket is never swept, however old");
  assert.equal(db.ticketEvent(id, nudgeKey(1)), null, "and nothing was ever said to them about it");
  assert.equal(db.ticketEvent(id, closeKey(1)), null);
});

test("an internal note never touches the clock", async () => {
  const db = await import("../lib/db.js");
  const id = db.createTicket({ subject: "Note vs clock", status: "new", audience: "admin", body: "help" });
  db.addTicketMessage(id, { author_name: "Carlos", author_role: "admin", body: "Which door?", ask: true });
  const before = db.getTicketById(id).awaiting_since;
  db.addTicketMessage(id, { author_name: "Carlos", author_role: "admin", body: "chasing this", internal: 1 });
  const after = db.getTicketById(id);
  assert.equal(after.status, "pending", "a note is not a reply");
  assert.equal(after.awaiting_since, before, "and it does not give the customer fresh time");
});

test("a public staff reply while pending gives the customer fresh time", async () => {
  const db = await import("../lib/db.js");
  const id = db.createTicket({ subject: "Fresh time", status: "new", audience: "admin", body: "help" });
  db.addTicketMessage(id, { author_name: "Carlos", author_role: "admin", body: "Which door?", ask: true });
  db.sqliteHandle().prepare("UPDATE tickets SET awaiting_since = ? WHERE id = ?").run("2026-01-01 00:00:00", id);
  db.addTicketMessage(id, { author_name: "Carlos", author_role: "admin", body: "Here's a photo of what I mean.", ask: true });
  const t = db.getTicketById(id);
  assert.notEqual(t.awaiting_since, "2026-01-01 00:00:00", "more information resets the silence");
  assert.equal(t.status, "pending");
});
