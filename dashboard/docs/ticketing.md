# Ticketing — spec

Customer-facing support tickets: a number the customer can quote, a thread they can follow by email, files
on both sides, and a Pending clock that nudges once and then closes rather than letting a request rot.

Decided with the owner, 2026-12-11. Status: **phases 1–3 built** (§12) — a customer can open a ticket,
and read and answer it; the clock's stamps are live but the SWEEP (§5) and the email (§6) are not. Marked _exists_ = was already there before
this document. Repo is the source of truth; the Vault copy is a mirror.

---

## 1. What already exists

Worth reading before writing anything, because most of the skeleton is there and must not be forked.

| Thing | Where | State |
|---|---|---|
| `tickets` table | `lib/db.js` | _exists_ — `access_id, subject, status, priority, opened_by_{id,name,role}, assignee_{id,name}, audience, created_at, updated_at` |
| `ticket_messages` table | `lib/db.js` | _exists_ — `ticket_id, author_{id,name,role}, body, created_at` |
| List + thread UI | `app/tickets/`, `app/tickets/[id]/` | _exists_ — assignee, priority, status, role-filtered by `audience` |
| Reads / writes | `getTickets`, `getTicketById`, `createTicket`, `updateTicket`, `addTicketMessage`, `deleteTicket` | _exists_ |
| In-app notifications | `notifyRoles`, `createNotification` via `app/tickets/actions.js` | _exists_ |
| Delete = archive | `deleteTicket(id, actor)` | _exists_ — archived with its messages, never erased |
| Uploads | `media` table + `POST /api/media` | _exists_ — HEIC→JPEG server-side, 30MB cap. **Staff-only today** |
| Email | `lib/email.js` (Resend) + `renderEmail` + `sendEmail` | _exists_ — dormant until `RESEND_API_KEY`; `EMAIL_DISABLED=1` and `NODE_ENV=test` force it off |
| Send-once ledger | `onceForProject` + `customer_email_log` | _exists_ — **project-scoped**, so a ticket with no project cannot use it |
| Timed sweeps | `instrumentation.js` boot scheduler + `/api/cron/<name>` (admin session or `CRON_KEY`) | _exists_ — the pattern to reuse |
| Auto-close precedent | receivables sweep closes approved-but-unsigned projects past their 30-day deadline | _exists_ |
| Ticket ↔ service call link | `service_calls.ticket_id` | _exists_, unused |

Today every ticket is **staff- or system-generated** (reopen requests, PIN conflicts, appointments). No
customer can open one. `/report-issue` is the public form, and it creates a **service call**, not a ticket.

---

## 2. The front door

**A customer request opens a TICKET. A ticket becomes a service call when triage says it is a field fault.**

```
customer writes in ──→ TKT-1001 (ticket)
                          │
                          ├── answered in the thread ──→ solved
                          └── it is a real fault ──→ SVC0042 (service call)
                                                      service_calls.ticket_id = the ticket
                                                      ticket stays open, linked, and closes with the call
```

Why this way round: a customer should not have to classify their own problem before they can reach us.
`/report-issue` keeps working and keeps creating service calls — it is the "something is broken" express
lane and it is good at that — but the ticket is the general door, and the service call becomes a thing the
office *creates from* a ticket rather than something the customer has to pick.

A service call keeps everything it has (SVC id, PIN gate, the 13-state `svc-status.js` ladder, diagnosis
document, invoice). Nothing about it changes. The ticket is the conversation; the service call is the work.

---

## 3. Ticket number

`TKT-1001`, plain sequential, starting at 1001 so the first real ticket does not read as a test.

- New column `tickets.ticket_no TEXT`, unique index, assigned at insert. **Built as `1000 + id`**
  (`makeTicketNo`) rather than a second counter: same decimal shape as `makeSvcId`'s but derived from the
  row, so it is unique and monotone with nothing to keep in step. A gap in the series means an archived
  ticket — which is the truth, and preferable to two numbers that can drift apart.
- `lib/doc-filename.js` stays the only place a download is named; a ticket export uses the number as its
  `fileBase` the same way a project does.
- Back-fill: existing rows get numbers in `id` order on migration, so no ticket is without one.
- The bare `id` stays the primary key and the URL (`/tickets/42`); the number is the human reference,
  searchable in global search.

---

## 4. Status ladder

ONE canonical model, in the shape of `lib/svc-status.js`. New file `lib/ticket-status.js`.

| Key | Means | Who owes a reply | Clock runs |
|---|---|---|---|
| `new` | opened, nobody has answered yet | **us** | no |
| `open` | the customer spoke last | **us** | no |
| `pending` | we asked for information | **the customer** | **yes** |
| `solved` | we consider it done, customer may still reopen | nobody | no |
| `closed` | terminal | nobody | no |

Migration: the stored `resolved` maps to `solved` and `in_progress` to `open` (the old UI offered both);
`open` and `closed` carry over unchanged. `TICKET_STATUS_ALIAS` in `lib/ticket-status.js` is that map, and
it stays after the one-time `UPDATE` so a row written by an older build still reads correctly.

Transitions:

- customer opens → `new`
- first staff public reply → `open`, or `pending` if the reply is a request for information
- any customer reply → `open`, and the clock is cancelled
- staff mark done → `solved`
- `solved` + 7 days with no reply → `closed` (quiet, no email — it was already answered)
- Reopen (customer or staff, from any terminal state) → `open`, logged

**The clock only runs in `pending`.** A `new` or `open` ticket can never auto-close, however old it gets.
If the office has not answered, the ticket is the office's problem and it stays on the board — it earns an
*overdue* badge, not a closure.

---

## 5. The Pending clock

Owner's rule: ask for information, nudge at **3 days**, close at **5 days** of silence.

```
staff ask for information
   │  status → pending, awaiting_since = now, pending_round += 1
   │
   ├─ day 3  ──→ REMINDER email to the customer: what we need, and that it closes in 2 days
   │
   ├─ day 5  ──→ AUTO-CLOSE: status → closed, close_reason = "no_response"
   │             email: closed for no response, here is how to reopen
   │
   └─ customer replies at any point ──→ status → open, awaiting_since = NULL, clock cancelled
```

Mechanics:

- `awaiting_since TEXT` — stamped on entering `pending`, cleared on leaving it.
- `pending_round INTEGER DEFAULT 0` — incremented each time the ticket enters `pending`, so a ticket that
  goes pending a second time gets its own nudge and its own closure. Without this, a second request for
  information would never nudge, because the first round's claim is already spent.
- A staff **public** reply while pending re-stamps `awaiting_since` — adding information gives the customer
  fresh time. An **internal note** never touches the clock.
- Days are **calendar** days, not business days: the shop runs 7 days a week. Counted in
  `America/New_York` (the server is pinned there).
- Thresholds are vault-configurable — `TICKET_NUDGE_DAYS` (3), `TICKET_AUTOCLOSE_DAYS` (5),
  `TICKET_SOLVED_CLOSE_DAYS` (7) — because these numbers will want tuning once it is live.

**Auto-close requires the nudge to have actually been sent.** Closing someone's request for "no response"
when we never managed to ask them is indefensible, so if the nudge did not send — email dormant, demo
project, send failed — the ticket stays in `pending` and shows as overdue for a human to deal with. This is
the one rule in this document not to relax.

Every auto-close is logged with its reason and is reversible by Reopen, per the project's
archive-not-delete and undo rules.

### Where it runs

A new `lib/ticket-sweep.js` with `sweepTickets()`, driven two ways, exactly like the existing sweeps:

- the boot scheduler in `instrumentation.js`, hourly (the thresholds are day-grained, so hourly is ample);
- `GET /api/cron/tickets`, gated by an admin session or the `CRON_KEY` header, for an external cron and for
  testing by hand.

Safe to run repeatedly: every send and every closure is **claimed before it happens**.

### The claim ledger

`customer_email_log` is keyed `(project_access_id, key)` and a ticket may have no project, so it cannot be
reused. New table, which doubles as the Zendesk-style event history the office will want anyway:

```sql
CREATE TABLE ticket_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id  INTEGER NOT NULL,
  key        TEXT NOT NULL,          -- "pending_nudge:3", "pending_close:3", "status:open", "assigned"
  kind       TEXT NOT NULL,          -- email | status | assign | attach | link | note
  detail     TEXT,
  actor_name TEXT,                   -- NULL for the sweep
  result     TEXT,                   -- sent | not-configured | skipped | failed
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE UNIQUE INDEX idx_ticket_events_claim ON ticket_events(ticket_id, key);
```

Append-only. The unique index is what makes an action unrepeatable — the sweep's arithmetic only decides
*when* something is due; the claim decides whether it has already happened. Same discipline as
`onceForProject`, and for the same reason: a sweep is the thing most likely to run twice.

---

## 6. Email

Four sends. All through `lib/email.js` (`renderEmail` + `sendEmail`), all no-ops while email is dormant,
all honouring `EMAIL_DISABLED` and the demo guard.

| # | Trigger | To | Carries |
|---|---|---|---|
| 1 | ticket opened | the customer | `TKT-1001`, their own words back, what happens next, link |
| 2 | ticket opened | the office | number, requester, category, priority, link |
| 3 | staff **public** reply | the customer | the reply, the thread, link |
| 4 | ticket closed | the customer | why (answered / no response), how to reopen |

Plus the two clock sends: the **nudge** (§5) and the **auto-close** notice, which is send 4 with
`close_reason = "no_response"`.

An **internal note never emails the customer.** That is the whole point of having the distinction, so it
gets a test, not a comment.

`sendCustomerEmail(accessId, …)` is project-scoped and cannot serve a ticket with no project: ticket email
addresses the requester directly via `sendEmail({ to })`, with the office BCC'd on customer mail the way
the existing customer sends do.

---

## 7. Internal notes

`ticket_messages.internal INTEGER DEFAULT 0`.

- `internal = 1` — visible to staff only, never emailed, never in the customer's thread. Server-side
  stripped from any customer read, not merely hidden in the UI (project rule 4: sanitize, don't CSS-hide).
- `internal = 0` — the public conversation; emails the customer (send 3).
- The composer makes the choice unmissable, because getting it wrong is a real-world harm. Built as ONE
  three-mode control — `Reply · Ask · Note` — with Reply the default, the compose area tinted while Note
  is selected, and the note's own bubble hatched and tagged in the thread. `Ask` is the public reply that
  is a request for information, and so the only thing in the UI that starts the clock.
- A note is **refused** for a role without `ticket.internal.write`, never silently downgraded to a public
  reply: a note its author believed was private, landing in the customer's thread, is the exact harm the
  flag exists to prevent. The customer is not notified that a note exists either.

The existing `audience` CSV stays as the ticket-level role gate and is unchanged.

---

## 8. Attachments

`media` already does the hard part (HEIC→JPEG server-side, 30MB cap, `/api/media/:id` URLs). Two gaps:

1. `media` is scoped by `project_access_id`; a ticket attachment needs a ticket scope.
2. Uploads are **staff-only** — `UPLOAD_ROLES` is `admin|manager|sales|tech`, and a customer on a project
   PIN is confined to check photos. Customer ticket uploads need a deliberate, narrow grant.

Plan:

- New table `ticket_attachments (ticket_id, message_id, media_id, filename, mime, bytes, uploaded_by_*)`,
  so an attachment belongs to the message it arrived with and the thread reads in order.
- `/api/media` gains a `ticket` kind: permitted for staff, for a signed-in customer **on their own
  ticket**, and for a public requester holding that ticket's access grant (§9) — nobody else.
- Images keep the HEIC/resize path. Documents (PDF) are stored as-is. **Decide before building:** whether
  video is allowed at all — a 30MB cap makes it mostly useless, and storing video as a BLOB in SQLite is a
  bad idea at any size. Recommendation: images + PDF only at launch; if video is needed it goes to object
  storage, not `media`.
- Every attachment is served through a gate like `/api/proposal-doc`'s: no raw media id is a bearer token.

---

## 9. Who can open one, and who can read it back

**Portal + public form.**

- **Signed-in customer** — form in the portal, prefilled, their ticket list visible, thread readable.
- **Anyone else** — public form (name, email, phone, category, message, files), same shape as
  `/report-issue`. They get `TKT-1001` by email with a link.

A public requester has no login, so reading the thread back needs a grant. Two existing patterns:

- the **PIN gate** (`service_calls.customer_pin`, last 4 of phone), or
- a **random expiring token, hashed, bound to the ticket** — exactly what `lib/esign/session.js` does.

**Built as the esign-style token** (`lib/ticket-access.js`, table `ticket_grants`): random, stored hashed,
bound to one ticket, 30 days, revocable, sliding on use. A public requester may be someone with no
relationship to us, and "last 4 of your phone" is weak when the phone number is in the email we just sent.
The link grants the least it can — that ticket's PUBLIC messages and a reply, nothing else — so a leaked
link exposes one conversation, the same exposure as the email it arrived in. Minting again for the same
requester REVOKES the previous link, so the newest email always carries the only working one. The page is
`noindex` + `no-referrer`, because a credential in a URL must not reach a search engine or a Referer header.

A signed-in customer never needs a token: `/my-tickets` and `/my-tickets/<id>` authorize from the session
and render the same view. One thread component, two authorizations.

Spam: **5 submissions per 10 minutes, per IP and per email** — the same numbers `/api/service-call`
already uses, rather than a second set of limits to keep in step — plus a honeypot field. **No CAPTCHA**:
this codebase does not have one and adding a third-party one to a support form is a poor trade.

---

## 10. Category

`tickets.category TEXT` — the office's own axis, separate from priority:

`service · billing · account · scheduling · equipment · question · other`

`/report-issue`'s four categories (`camera · dropout · nvr · other`) stay as the service-call axis. A ticket
in `service` that becomes a service call hands its category over at conversion.

---

## 11. Schema delta, in one place

Shipped in phase 1: `ticket_no`, `awaiting_since`, `pending_round`, `first_reply_at`, `solved_at`,
`closed_at`, `close_reason`, and `ticket_messages.internal` (phase 2). The clock's two columns went in
with the rest so a ticket is never in a state its own timestamps contradict — only the SWEEP waits for
phase 5. Phase 3 added `category`, `source` (staff | portal | public) and the `requester_*` trio, plus the
new `ticket_grants` table. `service_call_id` waits for phase 7.

```sql
-- tickets
ALTER TABLE tickets ADD COLUMN ticket_no      TEXT;      -- "TKT-1001", unique, back-filled
ALTER TABLE tickets ADD COLUMN category       TEXT;
ALTER TABLE tickets ADD COLUMN requester_name  TEXT;     -- a public requester is not a users row
ALTER TABLE tickets ADD COLUMN requester_email TEXT;
ALTER TABLE tickets ADD COLUMN requester_phone TEXT;
ALTER TABLE tickets ADD COLUMN awaiting_since TEXT;      -- the Pending clock
ALTER TABLE tickets ADD COLUMN pending_round  INTEGER DEFAULT 0;
ALTER TABLE tickets ADD COLUMN first_reply_at TEXT;      -- first-response time, for the office
ALTER TABLE tickets ADD COLUMN solved_at      TEXT;
ALTER TABLE tickets ADD COLUMN closed_at      TEXT;
ALTER TABLE tickets ADD COLUMN close_reason   TEXT;      -- answered | no_response | duplicate | withdrawn
ALTER TABLE tickets ADD COLUMN service_call_id INTEGER;  -- the other half of service_calls.ticket_id

-- ticket_messages
ALTER TABLE ticket_messages ADD COLUMN internal INTEGER DEFAULT 0;

-- new: ticket_events (§5), ticket_attachments (§8)
```

All additive, through the project's existing ensure-column migration pattern in `db.js`. No column is
dropped and no row is rewritten.

---

## 12. Build order

Each phase ends shippable, with `npm test` and `npm run build` green.

1. **Numbers and status.** ✅ `ticket_no` + back-fill, `lib/ticket-status.js`, `resolved → solved`,
   `closed_at` / `close_reason`, the number in global search (a closed ticket is reachable by its number
   even though it is otherwise out of the results). The ladder is server-owned in `db.js`:
   `updateTicket` decides what a status means for the stamps, `addTicketMessage` moves it on events.
2. **Internal notes.** ✅ `ticket_messages.internal`, `sanitizeTicket` stripping server-side before the
   thread is serialized, `ticket.internal.view` / `.write` in `roles.js`, the three-mode composer.
3. **Customer intake.** ✅ Public form at `/help` (the general door; `/report-issue` keeps the broken-now
   express lane), the portal's "Quick Question" — which used to POST to `/api/demo` and created a LEAD
   PROJECT for every question — `POST /api/ticket`, requester + category + source columns, the grant
   (§9), the throttle and honeypot, `/my-tickets` for a signed-in customer, and `My Requests` on the
   customer home. The subject is DERIVED from the message: a customer does not title their own problem.
4. **Email.** Sends 1–4 behind the existing dormancy. `ticket_events` lands here as the claim ledger.
5. **The Pending clock.** `lib/ticket-sweep.js`, boot scheduler, `/api/cron/tickets`, nudge + auto-close,
   the "no nudge, no close" guard.
6. **Attachments.** `ticket_attachments`, the `ticket` media kind, the customer upload grant, the serve gate.
7. **Ticket → service call.** Conversion, both-way link, category hand-over, shared closure.

Phases 1–3 are done. Tests: `tests/ticket-status.test.mjs`, `tests/ticket-intake.test.mjs`. Phase 4
(email) is next, and until `RESEND_API_KEY` is set the confirmation screen's link is the only way a
public requester reaches their ticket — which is why the grant is minted at intake rather than waiting
for the email that will carry it.

---

## 13. Open — needs an answer before the phase that touches it

- **Video attachments** (§8). Recommendation: no at launch.
- **Public-form rate limit** (§9) — what number, per email and per IP.
- **`solved → closed` at 7 days** (§4) — right, or should solved tickets just stay solved?
- **First-response target.** `first_reply_at` is recorded from phase 1, but no SLA is enforced. If the
  office wants a target ("4 hours on urgent"), that is a later phase and needs the numbers.
- **Email reply-in.** Declined for now: customers get links, not a reply-to-thread address. The inbound
  pattern exists (`/api/rsvp-inbound`, Resend Inbound) if it is wanted later.
- **`RESEND_API_KEY`** is not set, so phases 4–5 ship dormant and cannot be verified end-to-end on
  production until it is. The sweep's arithmetic is testable without it; the sends are not.
