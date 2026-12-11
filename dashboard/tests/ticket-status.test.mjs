// docs/ticketing.md §3–5, §7 — phases 1 and 2. The ladder, the number, and the one rule that makes
// the Pending clock safe: it runs where the CUSTOMER owes us a reply, and nowhere else.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  TICKET_STATUSES, TICKET_STATUS_ALIAS, TICKET_DONE, TICKET_LIVE, TICKET_DONE_SQL,
  ticketStatusKey, ticketStatusLabel, ticketIsOpen, ticketOwes, ticketClockRuns, ticketNext,
  ticketDaysSince, makeTicketNo, parseTicketNo, sanitizeTicket, TICKET_CLOSE_REASONS,
} from "../lib/ticket-status.js";
import { can } from "../lib/roles.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const db      = read("../lib/db.js");
const actions = read("../app/tickets/actions.js");
const page    = read("../app/tickets/[id]/page.jsx");
const detail  = read("../app/tickets/[id]/ticket-detail-client.jsx");
const list    = read("../app/tickets/tickets-client.jsx");
const search  = read("../lib/search.js");

test("five statuses, one model, and every live/done key accounted for", () => {
  assert.deepEqual(TICKET_STATUSES.map((s) => s.key), ["new", "open", "pending", "solved", "closed"]);
  assert.deepEqual([...TICKET_LIVE, ...TICKET_DONE].sort(), TICKET_STATUSES.map((s) => s.key).sort());
  for (const s of TICKET_STATUSES) assert.equal(ticketIsOpen(s.key), TICKET_LIVE.includes(s.key));
  assert.equal(ticketStatusLabel("pending"), "Pending");
});

test("the keys the first release stored resolve, and an unknown one never crashes a page", () => {
  assert.equal(ticketStatusKey("resolved"), "solved");      // legacy
  assert.equal(ticketStatusKey("in_progress"), "open");     // legacy
  assert.equal(ticketStatusKey(undefined), "open");
  assert.equal(ticketStatusKey("nonsense"), "open");
  assert.equal(ticketIsOpen("resolved"), false, "a legacy resolved ticket is still off the board");
  assert.equal(ticketStatusLabel("in_progress"), "Open");
  // The SQL fragment the queries interpolate must cover the legacy value too, or a row written
  // before the normalization reads as live forever.
  for (const k of [...TICKET_DONE, ...Object.keys(TICKET_STATUS_ALIAS).filter((a) => TICKET_DONE.includes(TICKET_STATUS_ALIAS[a]))]) {
    assert.ok(TICKET_DONE_SQL.includes(`'${k}'`), `${k} missing from TICKET_DONE_SQL`);
  }
});

test("THE RULE: the clock runs only where the customer owes us a reply", () => {
  assert.deepEqual(TICKET_STATUSES.filter((s) => s.clock).map((s) => s.key), ["pending"]);
  for (const s of TICKET_STATUSES) assert.equal(s.clock, s.owes === "customer", `${s.key}: a clock without a customer to wait on`);
  // An un-answered ticket is the OFFICE's problem. It can age forever; it can never auto-close.
  assert.equal(ticketClockRuns("new"), false);
  assert.equal(ticketClockRuns("open"), false);
  assert.equal(ticketOwes("new"), "us");
  assert.equal(ticketOwes("open"), "us");
  assert.equal(ticketOwes("solved"), null);
});

test("the ladder moves on events, not on assignments", () => {
  assert.equal(ticketNext("new", "staff_reply"), "open");
  assert.equal(ticketNext("open", "staff_reply"), null, "answering twice doesn't churn the status");
  assert.equal(ticketNext("solved", "staff_reply"), null, "a staff reply does not reopen a solved ticket");
  assert.equal(ticketNext("open", "staff_ask"), "pending");
  assert.equal(ticketNext("new", "staff_ask"), "pending");
  assert.equal(ticketNext("closed", "staff_ask"), null, "a closed ticket does not start a clock");
  // Any customer reply cancels the clock, from wherever it was.
  assert.equal(ticketNext("pending", "customer_reply"), "open");
  assert.equal(ticketNext("solved", "customer_reply"), "open");
  assert.equal(ticketNext("closed", "customer_reply"), "open");
  assert.equal(ticketNext("open", "customer_reply"), null);
  assert.equal(ticketNext("closed", "reopen"), "open");
  assert.equal(ticketNext("open", "nonsense"), null);
});

test("TKT-1001 reads aloud, round-trips, and starts where the owner asked", () => {
  assert.equal(makeTicketNo(1), "TKT-1001");
  assert.equal(makeTicketNo(42), "TKT-1042");
  assert.equal(parseTicketNo(makeTicketNo(7)), "TKT-1007");
  for (const q of ["1001", "TKT-1001", "tkt1001", "tkt 1001", " TKT-1001 "]) assert.equal(parseTicketNo(q), "TKT-1001", q);
  for (const q of ["", "ASC0050", "abc", "12"]) assert.equal(parseTicketNo(q), null, q);
});

test("pending age is whole days, and absent when there is nothing to count", () => {
  const now = Date.parse("2026-12-11T12:00:00Z");
  assert.equal(ticketDaysSince("2026-12-08 12:00:00", now), 3);
  assert.equal(ticketDaysSince("2026-12-11 11:00:00", now), 0);
  assert.equal(ticketDaysSince(null, now), null);
  assert.equal(ticketDaysSince("not a date", now), null);
});

// ---- Phase 2: internal notes -------------------------------------------------------------------

test("an internal note is REMOVED from a non-staff payload, not hidden in the UI", () => {
  const t = { id: 1, messages: [{ id: 1, body: "hi", internal: 0 }, { id: 2, body: "call the vendor", internal: 1 }] };
  assert.equal(sanitizeTicket(t, "admin").messages.length, 2);
  assert.equal(sanitizeTicket(t, "tech").messages.length, 2);
  for (const role of ["customer", "vendor"]) {
    const out = sanitizeTicket(t, role);
    assert.equal(out.messages.length, 1, role);
    assert.equal(out.messages[0].id, 1);
    assert.ok(!JSON.stringify(out).includes("call the vendor"), `${role} received the note's text`);
  }
  assert.equal(sanitizeTicket(null, "customer"), null);
  // The original is untouched — sanitize returns a copy, it does not mutate the row.
  assert.equal(t.messages.length, 2);
});

test("who may read and write a note is a capability, not a role string", () => {
  assert.equal(can("customer", "ticket.internal.view"), false);
  assert.equal(can("vendor", "ticket.internal.view"), false);
  assert.equal(can("readonly", "ticket.internal.view"), true);
  assert.equal(can("readonly", "ticket.internal.write"), false, "readonly reads everything, writes nothing");
  for (const r of ["admin", "manager", "sales", "tech"]) assert.equal(can(r, "ticket.internal.write"), true, r);
  assert.equal(can("customer", "ticket.internal.write"), false);
});

// ---- The wiring, where the behaviour lives in a module a test cannot instantiate ---------------

test("db.js owns the ladder's stamps — no surface can contradict them", () => {
  const at = db.indexOf("export function updateTicket(");
  const body = db.slice(at, db.indexOf("\n}", at));
  assert.match(body, /ticketStatusKey\(fields\.status\)/, "a caller's status is canonicalized before it is stored");
  assert.match(body, /to === "pending"/);
  assert.match(body, /put\("awaiting_since", "__now__"\)/, "entering pending stamps the clock");
  assert.match(body, /pending_round", Number\(cur\.pending_round \|\| 0\) \+ 1/, "each round nudges and closes on its own");
  assert.match(body, /from === "pending"\) put\("awaiting_since", null\)/, "leaving pending cancels it");
  assert.match(body, /datetime\('now'\)/, "stamps come from SQLite, not from the calling machine");
});

test("an internal note never moves the ladder, never touches the clock", () => {
  const at = db.indexOf("export function addTicketMessage(");
  const body = db.slice(at, db.indexOf("\n}\n", at));
  assert.match(body, /internal = 0/);
  assert.match(body, /if \(t && !note && !opening\)/, "a note, and the opening request, stay off the ladder");
  assert.match(body, /ticketNext\(t\.status, staff \? \(ask \? "staff_ask" : "staff_reply"\) : "customer_reply"\)/);
  assert.match(body, /first_reply_at/, "the office's first response is recorded");
  // A public staff reply while pending gives the customer fresh time.
  assert.match(body, /ticketStatusKey\(t\.status\) === "pending"\) db\.prepare\("UPDATE tickets SET awaiting_since/);
});

test("the schema is additive and every existing ticket gets a number", () => {
  assert.match(db, /ALTER TABLE tickets ADD COLUMN \$\{col\} \$\{ddl\}/, "the house ensure-column pattern");
  for (const col of ["ticket_no", "awaiting_since", "pending_round", "first_reply_at", "solved_at", "closed_at", "close_reason"]) {
    assert.ok(db.includes(`["${col}",`), `${col} not migrated`);
  }
  assert.match(db, /ALTER TABLE ticket_messages ADD COLUMN internal INTEGER NOT NULL DEFAULT 0/);
  assert.match(db, /UPDATE tickets SET ticket_no = 'TKT-' \|\| \(1000 \+ id\) WHERE ticket_no IS NULL/, "back-fill, so no ticket is without one");
  assert.match(db, /CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_no/);
  assert.match(db, /for \(const \[from, to\] of Object\.entries\(TICKET_STATUS_ALIAS\)\) db\.prepare\("UPDATE tickets SET status/);
  assert.ok(!/DROP COLUMN|DELETE FROM tickets WHERE status/.test(db), "nothing is dropped or deleted by the migration");
});

test("the note is stripped on the server and refused for anyone without the capability", () => {
  assert.match(page, /sanitizeTicket\(getTicketById\(id\), user\.role\)/, "stripped before it is serialized to the client");
  assert.match(actions, /if \(internal && !can\(actor\.role, "ticket\.internal\.write"\)\) return \{ error/,
    "refused outright — never silently downgraded to a public reply");
  assert.match(actions, /staffOnly: !!internal/, "the customer is not even told a note exists");
  assert.match(actions, /if \(!staffOnly && ticket\.audienceList\.includes\("customer"\)/);
  assert.match(detail, /can\(user\.role, "ticket\.internal\.write"\)/, "the composer offers Note only where it is allowed");
  assert.match(detail, /mode === "note"/, "and the compose area looks different when it is one");
});

test("no surface hand-rolls the ladder's labels or its done-list", () => {
  for (const [name, src] of [["list", list], ["detail", detail]]) {
    assert.match(src, /from "\.\.(?:\/\.\.)*\/lib\/ticket-status"/, `${name} reads the canonical model`);
    assert.ok(!/in_progress/.test(src), `${name} still knows a status that no longer exists`);
    assert.ok(!/status === "resolved"|status !== "resolved"/.test(src), `${name} compares to a legacy key by hand`);
  }
  assert.match(search, /ticketStatusLabel\(t\.status\)/);
  assert.match(search, /id: t\.ticket_no/, "a customer quoting TKT-1001 lands on the ticket");
  assert.deepEqual(TICKET_CLOSE_REASONS.map((r) => r.key), ["answered", "no_response", "duplicate", "withdrawn"]);
});
