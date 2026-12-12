// docs/ticketing.md §9–10 — phase 3. A customer can open a ticket and read it back, and the two
// ways in (a grant link, a signed-in session) reach the SAME customer-safe view.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  TICKET_CATEGORIES, ticketCategoryKey, ticketCategoryLabel,
  validateIntake, subjectFrom, validEmail, validPhone, titleCase, MESSAGE_MAX,
} from "../lib/ticket-intake.js";
import { customerTicketView } from "../lib/ticket-status.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
// Prose says what code must not do; these guards have to read the CODE, not the comment.
const code = (p) => read(p).split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
const access  = read("../lib/ticket-access.js");
const route   = read("../app/api/ticket/route.js");
const svcRoute = read("../app/api/service-call/route.js");
const grantPg = read("../app/t/[token]/page.jsx");
const grantAct = read("../app/t/[token]/actions.js");
const mineAct = read("../app/my-tickets/actions.js");
const minePg  = read("../app/my-tickets/[id]/page.jsx");
const thread  = read("../app/components/ticket-thread.jsx");
const dbSrc   = read("../lib/db.js");
const mine    = read("../app/my-projects/my-projects-client.jsx");

const ok = (over = {}) => ({ name: "jane smith", email: "jane@example.com", message: "My recorder keeps beeping.", ...over });

test("the office's category axis is its own, and junk falls to Other", () => {
  assert.deepEqual(TICKET_CATEGORIES.map((c) => c.key),
    ["service", "billing", "account", "scheduling", "equipment", "question", "other"]);
  assert.equal(ticketCategoryKey("billing"), "billing");
  assert.equal(ticketCategoryKey("camera"), "other", "a service-call category is not a ticket category");
  assert.equal(ticketCategoryLabel(undefined), "Other");
});

test("a request needs a name, a way to reach them, and something to act on", () => {
  assert.ok(validateIntake(ok()).fields);
  assert.match(validateIntake(ok({ name: "" })).error, /name/i);
  assert.match(validateIntake(ok({ message: "hi" })).error, /what you need/i);
  // A contact method is required BECAUSE of the clock: a ticket we cannot reply to would otherwise
  // sit until something closed it for "no response".
  assert.match(validateIntake(ok({ email: "", phone: "" })).error, /email or phone/i);
  assert.ok(validateIntake(ok({ email: "", phone: "(201) 555-0100" })).fields, "phone alone is enough");
  assert.match(validateIntake(ok({ email: "not-an-email" })).error, /valid email/i);
  assert.match(validateIntake(ok({ email: "", phone: "555" })).error, /valid phone/i);
  assert.equal(validEmail("a@b.co"), true);
  assert.equal(validEmail("a@b"), false);
  assert.equal(validPhone("201-555-0100"), true);
  assert.equal(validPhone("12345"), false);
});

test("the honeypot is a silent refusal, and a name is tidied not trusted", () => {
  assert.ok(validateIntake(ok({ company: "Acme" })).error, "a filled trap never becomes a ticket");
  assert.equal(titleCase("  jANE   smith "), "Jane Smith");
  assert.equal(validateIntake(ok({ name: "jane smith" })).fields.name, "Jane Smith");
  assert.equal(validateIntake(ok({ message: "x".repeat(MESSAGE_MAX + 500) })).fields.message.length, MESSAGE_MAX);
});

test("the subject is DERIVED — a customer never titles their own problem", () => {
  assert.equal(subjectFrom("Front door camera is black", "service"), "Front door camera is black");
  assert.equal(subjectFrom("Invoice question\nThe second line is ignored", "billing"), "Invoice question");
  const long = subjectFrom("My back door camera has been offline since the storm on Sunday and I cannot see any of the recordings", "service");
  assert.ok(long.length <= 71, `too long: ${long.length}`);
  assert.ok(long.endsWith("…"), "a cut subject says it was cut");
  assert.ok(!/\s…$/.test(long), "no space before the ellipsis");
  // Nothing usable to title it with → the category stands in, never an empty subject.
  assert.equal(subjectFrom("", "billing"), "Billing");
  assert.equal(subjectFrom("?", "question"), "Question");
});

test("the grant is hashed, bound to one ticket, and grants the least it can", () => {
  assert.match(access, /createHash\("sha256"\)/, "the token is stored hashed");
  assert.ok(!/INSERT INTO ticket_grants \([^)]*\btoken\b[^_]/.test(access), "the plaintext token is never stored");
  assert.match(access, /timingSafeEqual/);
  assert.match(access, /revoked_at/);
  assert.match(access, /expires_at/);
  // Phase 4 revised this: minting no longer revokes the previous link, it retires only the oldest
  // beyond GRANT_KEEP_LIVE, so an email we sent earlier still opens the thread. See
  // tests/ticket-email.test.mjs for that rule; here, only that a mint is SCOPED to one requester.
  assert.match(access, /revoked_at IS NULL AND COALESCE\(email,''\) = COALESCE\(\?,''\)/,
    "a mint only ever touches that requester's own links");
  assert.match(dbSrc, /CREATE TABLE IF NOT EXISTS ticket_grants/);
  assert.match(dbSrc, /token_hash TEXT NOT NULL UNIQUE/);
});

test("a grant reply is re-validated server-side and can only ever be a public customer message", () => {
  assert.match(grantAct, /validateTicketGrant\(token\)/, "the token is re-checked on every post");
  assert.match(grantAct, /author_role: "customer"/);
  assert.ok(!/internal/.test(code("../app/t/[token]/actions.js")), "there is no path from the grant page to an internal note");
  assert.ok(!/updateTicket|status:/.test(code("../app/t/[token]/actions.js")), "nor to a status change");
  assert.match(grantPg, /robots: \{ index: false/, "a credential in a URL is never indexed");
  assert.match(grantPg, /referrer: "no-referrer"/, "and never leaks in a Referer header");
});

test("both customer surfaces render the SAME whitelist, and ownership is the same resolver", () => {
  for (const [name, src] of [["grant page", grantPg], ["my-tickets", minePg]]) {
    assert.match(src, /customerTicketView\(/, `${name} builds the view from one place`);
  }
  assert.match(mineAct, /getTicketsForCustomer\(\{ userId: user\.id, email: user\.email, phone: user\.phone \}\)\.some/,
    "a customer's own ticket is decided by the same resolver the list uses");
  assert.match(minePg, /redirect\("\/my-tickets"\)/, "someone else's ticket is not found, not forbidden");
  // Phase 6 added the attachment ids to both calls; the property is unchanged — one thread, and the
  // only difference between the two ways in is which action authorizes the reply.
  assert.match(thread, /token \? await replyWithGrantAction\(token, msg, up\.ids\) : await replyAsCustomerAction\(ticketId, msg, up\.ids\)/,
    "one thread, two authorizations");
});

test("the customer view carries no staff field", () => {
  const row = {
    id: 9, ticket_no: "TKT-1009", subject: "Beeping", status: "pending", category: "equipment",
    priority: "urgent", assignee_name: "Carlos", assignee_id: 7, audience: "admin,manager",
    access_id: "ASC0050", requester_name: "Jane", requester_email: "jane@example.com",
    created_at: "2026-12-01 10:00:00", updated_at: "2026-12-02 10:00:00",
    messages: [
      { id: 1, author_role: "customer", author_name: "Jane", body: "it beeps", internal: 0, created_at: "2026-12-01 10:00:00" },
      { id: 2, author_role: "admin", author_name: "Office", body: "margin is thin on this one", internal: 1, created_at: "2026-12-01 11:00:00" },
    ],
  };
  const v = customerTicketView(row);
  const json = JSON.stringify(v);
  for (const leak of ["Carlos", "assignee", "audience", "ASC0050", "margin is thin", "urgent", "priority"]) {
    assert.ok(!json.includes(leak), `the customer's browser received: ${leak}`);
  }
  assert.equal(v.messages.length, 1);
  assert.equal(v.status, "Pending");
  assert.equal(v.owes, "customer", "the view says who owes the next move");
  assert.equal(v.category, "Equipment");
  assert.equal(customerTicketView(null), null);
});

test("intake is throttled on the same numbers as the existing public form", () => {
  const n = (src) => String(src.match(/MAX_(?:CALLS|TICKETS)\s*=\s*(\d+)/)?.[1]);
  const w = (src) => String(src.match(/WINDOW_MS\s*=\s*([\d *]+);/)?.[1]).replace(/\s/g, "");
  assert.equal(n(route), n(svcRoute), "one set of limits, not two to keep in step");
  assert.equal(w(route), w(svcRoute));
  assert.match(route, /throttled\(`ip:\$\{ip\}`\) \|\| \(mail && throttled\(`em:\$\{mail\}`\)\)/,
    "per IP and per email — neither alone can be walked around");
  assert.ok(!/captcha/i.test(code("../app/api/ticket/route.js")), "no CAPTCHA on a support form");
  assert.match(route, /validateIntake\(body\)/, "the server validates for itself — the browser's check is a courtesy");
});

test("a project is linked only when the requester proves they own it", () => {
  const at = dbSrc.indexOf("export function createCustomerTicket(");
  const body = dbSrc.slice(at, dbSrc.indexOf("\n}", at));
  assert.match(body, /phoneOwns/);
  assert.match(body, /emailOwns/);
  assert.match(body, /if \(!phoneOwns && !emailOwns\) job = null/, "an unproven reference is dropped, not rejected");
  assert.match(body, /status: "new"/, "a customer request lands un-answered");
  assert.match(body, /opened_by_role: "customer"/);
});

test("a customer's question opens a TICKET, not a lead project", () => {
  const at = mine.indexOf("function QuestionForm(");
  const body = mine.slice(at, mine.indexOf("\n}", mine.indexOf("return (", at)));
  assert.match(body, /fetch\("\/api\/ticket"/);
  assert.ok(!/\/api\/demo/.test(body), "asking a question must not create a project in the pipeline");
  assert.match(body, /validateIntake\(payload\)/, "the browser runs the server's own validator");
});
