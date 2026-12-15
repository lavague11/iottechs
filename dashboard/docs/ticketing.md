# Ticketing — spec

Customer-facing support tickets: a number the customer can quote, a thread they can follow by email, files
on both sides, and a Pending clock that nudges once and then closes rather than letting a request rot.

Decided with the owner, 2026-12-11. Status: **BUILT — all seven phases** (§12). A customer can open a
ticket, read and answer it with files attached; the four emails are wired behind the existing dormancy;
the Pending clock runs; and triage turns a request into a service call.
Marked _exists_ = was already there before this document. Repo is the source of truth; the Vault copy is
a mirror.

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

**Built (phase 7).** `lib/ticket-convert.js` is the pure half (what may be converted, what the call
inherits, what the ticket does afterwards); `db.convertTicketToServiceCall` writes it; the control is one
row in the ticket's Manage panel and the call shows a **Request** card back.

- **The call ADOPTS the ticket.** `createServiceCall` already minted a companion ticket for every call,
  so it gained a `ticket_id` option: a converted call reuses the conversation instead of starting a
  second one, which would split one thread in two and leave the customer holding a link to the half
  nobody reads. `tickets.service_call_id` is the other half of the link and is set ONLY on conversion —
  that is what tells a converted request from a call's own companion ticket.
- **The fault category is never guessed.** A ticket's category says what KIND of request came in; a
  call's says WHICH fault. Deriving one from the other — or from the customer's prose — is the same
  mistake as inferring a service from item names, so the office picks it, starting at "Something else".
  Priority *is* the same three words on both sides, so that one carries over by itself.
- **What the call inherits:** the requester's own name, email and phone first, falling back to the
  project's contact — the person who wrote in is the person to call back, and a project contact may be a
  different human in the same building. The address comes from the system, because that is where the
  fault is. The subject is already derived from their first message (§3), so it becomes the `issue`.
- **A request with no phone and no email is refused**, with the reason: a call's PIN is the last 4 of the
  phone and an estimate has to reach someone. That request is a conversation, not yet a job.
- **Shared closure runs one way.** The ticket follows the call: `completed`/`warranty` → solved
  (`answered`), `canceled` → closed (`withdrawn`), anything else leaves it open. It only ever closes an
  OPEN ticket — never reopens one, never relabels a closure a human chose, and never touches a companion.
  Hooked into both places a stage moves (`setServiceCallStage` and the forward-only auto-advance), and
  the set of stages that close a ticket is asserted equal to `SVC_CLOSED`, so there is one definition.
- Converting is **admin, manager and sales**: a tech does the work but does not decide there is a job.
- `close_reason` now also applies to `solved` — it is why a ticket ENDED, and solved is an ending, so a
  shared closure can record "answered" without having to close the ticket to say so. Nothing invents one.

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

**Built (phase 5).** `lib/ticket-sweep.js`: `ticketClockDue()` is the pure decision (what is due for one
ticket, given the thresholds and whether a nudge has genuinely sent), `sweepTickets()` is the run, and
`ticketClockDays()` reads the thresholds vault → env → default. Driven hourly from
`instrumentation.js` and by `GET /api/cron/tickets` (admin session or `CRON_KEY`).

Three deviations from this document, all deliberate:

1. **Elapsed days, not calendar days.** `ticketDaysSince` counts whole 24-hour periods since the ask.
   Calendar-day counting in Eastern would nudge and close SOONER — a ticket asked at 11pm would be one
   day old an hour later — and the bias on something that closes a customer's request should be towards
   waiting longer, not acting earlier. It is also immune to the server's timezone being wrong.
2. **A late nudge restarts the promise.** If the nudge goes out on day 14 because email was dormant for
   a fortnight, the close does not fire that same day just because day 5 is long past. It waits
   `autoclose - nudge` days from the nudge ACTUALLY sending. Warning and closing in the same breath is
   the same wrong as never warning at all, so the nudge's own sent-stamp is written into the ledger row
   (`ticket_events.detail`, in the same UTC basis as `awaiting_since`) and the close reads it.
3. **`solved → closed` at 7 days is NOT built.** It is still an open question in §13, and
   `TICKET_SOLVED_CLOSE_DAYS` is therefore unused. Nothing auto-closes a solved ticket today.

Also fixed, because the clock exposed it: **a staff ask while the ticket was ALREADY pending did not
re-stamp the clock.** This section always said it should — `updateTicket` only stamped on a state
*change*, and pending → pending is not one — so a ticket we added information to on day 4 would still
have closed on day 5. It re-stamps now, without opening a new round: the round is what a nudge and a
closure are claimed against, so it belongs to the ENTRY into pending, not to every ask within it.

**Nothing is retro-acted on.** The sweep only reads tickets `WHERE status='pending' AND awaiting_since
IS NOT NULL`, so a ticket that was already pending before phase 1 has no stamp and is never touched —
no request is closed on the strength of a date the system never recorded.

**Held is visible, not just logged.** A ticket past the close threshold whose nudge could not go out
shows its age in red on the staff queue, and a `pending_held:<round>:<days>` line lands in its history.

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
gets a test, not a comment. The reply sender REFUSES a message flagged internal rather than filtering it,
so a caller that gets the flag wrong fails loudly instead of mailing a private note to the customer.

`sendCustomerEmail(accessId, …)` is project-scoped and cannot serve a ticket with no project: ticket email
addresses the requester directly via `sendEmail({ to })`, with the office BCC'd on customer mail the way
the existing customer sends do.

**Built (phase 4).** `lib/ticket-email-copy.js` holds the WORDS, pure, so they can be asserted without a
database — prose is the half most likely to drift and a wrong word in a closure notice is a real-world
harm. `lib/ticket-emails.js` is the sending half: `onceForTicket` (the ticket twin of `onceForProject`,
claiming through `ticket_events`), `emailTicketOpened` (1 + 2), `emailTicketReply` (3),
`emailTicketResolved` (4) and `emailTicketNudge` (the §5 nudge, waiting for the sweep to call it).

Decisions worth keeping:

- **Who receives it** — `requester_email` first, then the linked project's contact. Null means nobody to
  write to, which is not an error: plenty of tickets are internal.
- **Send 4 fires on `solved`, and on `closed` only when the previous state was not solved.** The quiet
  `solved → closed` tidy-up says nothing: the customer already has the answer and a second email about
  the same outcome is noise. Keyed on the STAMP, so solve → reopen → solve tells them each time.
- **Send 3 quotes the deadline only while the clock is actually running** (status `pending` after the
  ladder has moved), and quotes `TICKET_CLOCK.autoclose`, the same number the sweep will act on.
- **The office copy is claimed under its own key.** A customer send that skips — demo address, no
  address — must not also silence the office, which is the half that makes someone answer the ticket.
- **The office ledger records the truth.** `sendOfficeEmail` reports how many recipients it walked, so a
  dormant no-op looked like a send; the ticket sender overrides that to `not-configured`, because phase 5
  may only auto-close on a nudge that GENUINELY sent.
- `sendOfficeEmail` gained `ctaUrl`/`ctaLabel`/`intro`/`footNote` so office mail can point at something
  that is not a project. `absoluteUrl`, `renderEmailText` and `customerCopyBcc` are now exported from
  `lib/email.js` for senders that live in their own module.
- **Office mail had no demo guard.** Every other recipient list in `lib/email.js` dropped
  `@journey-test.local`; `sendOfficeEmail` read the users table raw, so a seeded local demo admin
  received every office send — a hard bounce against our own sending domain on every ticket,
  appointment and reschedule the moment a key is configured. The rule is now ONE named predicate
  (`isDemoAddress`, exported) instead of a regex each list remembered to repeat, which is exactly how
  one list came to be missing it. Both lists go through it, and a test fails if either stops.

**Not wired on purpose:** the staff- and system-opened tickets (reopen requests, PIN conflicts,
appointments) still email nobody. Send 1 is a confirmation for a request the customer made; a ticket the
office opened about them is not that, and their behaviour is unchanged by this phase.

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
- Images keep the HEIC/resize path. Documents (PDF) are stored as-is. **Decided: images + PDF only.** A
  30MB cap makes video mostly useless and video as a SQLite BLOB is a bad idea at any size; a refused
  video says *"videos aren't supported — send a photo, or call us"*, because a refusal should carry the
  way forward. If video is ever wanted it goes to object storage, not `media`.
- Every attachment is served through a gate like `/api/proposal-doc`'s: no raw media id is a bearer token.

**Built (phase 6.)**

- `ticket_attachments` is the ticket SCOPE `media` has no column for, plus the original filename, which
  `media` does not keep either. The bytes stay in `media` (`kind: "ticket"`, no project).
- **Files ride on the message they arrived with.** `getTicketById` hangs them off each message, so
  `sanitizeTicket` — which drops internal messages — strips an attachment on an internal note by the
  SAME rule, with no second one to remember. `customerTicketView` whitelists them down to
  `{ id, name, mime, bytes }`: the media id never reaches a browser.
- `/api/media` gained a `ticket` kind with its own branch that RETURNS, so none of the project scoping
  applies to it. Three principals and nobody else: staff with `ticket.reply`, a signed-in customer on
  their own ticket, and a requester holding that ticket's grant. The form is read BEFORE the principal,
  because the requester has no session at all — their credential is in the form.
- **A grant names its own ticket.** The form's ticket id is ignored when a token is present. Found by
  live testing: the customer view is a whitelist with no numeric id in it, so a requester reading
  through a link had no id to send and every upload was refused. Deciding it from the token is also one
  less thing to distrust.
- `GET /api/ticket-file/<attachmentId>` is the gate — the same three principals, re-checked on every
  request, `private, no-store`, `nosniff`, and **404 rather than 403**, because a refusal confirms the
  file exists. The requester's grant rides in `?t=`, the same exposure as the page it is rendered on.
- Uploads happen as the file is chosen and are BOUND to the message when it posts
  (`claimTicketAttachments`) — only unbound uploads on that same ticket move, so an id from another
  thread cannot be stapled on. An upload the author then abandons is never bound and never renders.
- Removing one **voids** it: the row and the bytes stay, the gate stops serving, and the removal lands
  in the ticket's history. Admin and manager only.
- One attach control and one file list for both threads (`app/components/ticket-attach.jsx`), with the
  rules in `lib/ticket-files.js` so the picker cannot offer what the server would refuse. The control is
  an icon-only paperclip, and **a photo with no words is a reply** — on both sides.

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
link exposes one conversation, the same exposure as the email it arrived in. The page is `noindex` +
`no-referrer`, because a credential in a URL must not reach a search engine or a Referer header.

**Revised in phase 4 — several links stay live.** Phase 3 revoked the previous grant on every mint, so
"the newest email carries the only working link". Once each email carries a link that became wrong: the
customer opening the FIRST email we sent them would hit a dead end on their own thread. Revocation bought
nothing either — the newest email is exactly as leakable as the old one — and the plaintext token is
unrecoverable by design, so an existing grant cannot be re-sent in a later email. So up to
`GRANT_KEEP_LIVE` (5) links may be live per requester, each for the same one ticket, each expiring on its
own, with the oldest beyond that retired. Revoking all of them is still one call (`revokeTicketGrants`).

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
new `ticket_grants` table. Phase 4 added the `ticket_events` table below. `service_call_id` waits for
phase 7.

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
4. **Email.** ✅ Sends 1–4 behind the existing dormancy (`lib/ticket-email-copy.js` for the words,
   `lib/ticket-emails.js` for the sending), `ticket_events` as the claim ledger, `onceForTicket`, and the
   nudge's copy ready for the sweep to call. Two things it forced: the grant no longer revokes its
   predecessor (§9), and the staff queue is now gated on a capability instead of the ticket's audience
   (below).
5. **The Pending clock.** ✅ `lib/ticket-sweep.js` (pure `ticketClockDue` + `sweepTickets`), the boot
   scheduler, `/api/cron/tickets`, nudge + auto-close, the "no nudge, no close" guard, and the overdue
   marker on the queue. `solved → closed` is NOT in it — still an open question (§13).
6. **Attachments.** ✅ `ticket_attachments`, the `ticket` media kind, the customer upload grant, and the
   serve gate at `/api/ticket-file/<id>`. Images + PDF; video refused. Files ride on their message, so
   the internal-note strip covers them.
7. **Ticket → service call.** ✅ `lib/ticket-convert.js` + `db.convertTicketToServiceCall`, the
   both-way link (`service_calls.ticket_id` ⇄ `tickets.service_call_id`), the call adopting the ticket
   instead of minting a companion, priority carried over and the fault category picked, and shared
   closure driven from the call's stage.

All seven phases are done. Tests: `tests/ticket-status.test.mjs`, `tests/ticket-intake.test.mjs`,
`tests/ticket-email.test.mjs`, `tests/ticket-attachments.test.mjs`, `tests/ticket-convert.test.mjs`,
`tests/ticket-sweep.test.mjs` — the last of which drives a real
(throwaway) database through ask → nudge → close → never-twice, with the mailer OFF, because a dormant
mailer is exactly the case the no-nudge-no-close rule has to survive.

Until `RESEND_API_KEY` is set the confirmation screen's link is still the only way a public requester
reaches their ticket — which is why the grant is minted at intake and not left to the email that will
carry it. **While email is dormant the clock can nudge nobody, so it closes nothing**: every pending
ticket past five days simply shows as overdue. That is the intended behaviour, not a gap.

One incidental fix with a long reach: `lib/email.js` imported `./db`, `./auth` and
`./appt-reminder-model` without file extensions. That resolves under the bundler but not under bare
`node`, so nothing that imported the mailer could be tested — which is why phase 4 had to split the
ticket copy into its own module to get tests onto it. The extensions are explicit now and
`lib/email.js` loads in a test process.

### Fixed in passing (phase 4) — the staff queue was readable by any customer

Found while tracing the sends with a customer session signed in. `/tickets` and `/tickets/<id>` gated on
`audienceList.includes(user.role)`, and **every customer-facing ticket lists `customer` in its audience**
— so any signed-in customer could read the whole queue: other people's subjects and names, the assignee,
the priority, the audience editor and the staff directory. `postMessageAction` checked only that the
caller was signed in, so a customer account could also post into any ticket by id, under its own role.
Internal notes were never exposed (`sanitizeTicket` already stripped them), and nothing had exploited it.

`audience` says who a ticket CONCERNS; it was never a gate for the office's own screens. Two new
capabilities in `roles.js`: `ticket.queue.view` (admin · manager · sales · tech · readonly) for the pages,
and `ticket.reply` (admin · manager · sales · tech) for the composer — separate, because `readonly` is an
auditor that reads the queue and writes nothing. A customer is redirected to their own copy of the
request rather than refused, so the redirect does not confirm that a ticket id exists. The audience
filter still applies on top, within staff.

### Fixed after phase 7 — "Internal — hidden from the customer" was not true

The mirror image of the phase-4 bug, and the reason that one is worth reading twice: phase 4 gated the
STAFF queue on `audience` and should not have; the customer side was never gated on it and should have
been. Unticking **Customer** under "Who can see this ticket" (admin/manager only) made the staff page
promise *"Internal — hidden from the customer."*, while `getTicketsForCustomer` matched on identity
alone — `opened_by_id`, `requester_email`, `requester_phone` — with no audience filter at all. On a
ticket staff had deliberately made internal, the requester still saw it in their list, still saw **its
subject**, and still saw every public reply. Internal notes were stripped the whole time
(`customerTicketView`), which is exactly what made it easy to miss: the private part was safe, so the
label looked kept. The subject is the dangerous half — it is where someone writes plainly *because* they
believe the thing is hidden. Nothing had exploited it, and on the live data no internal ticket carried a
customer identity (the auto-opened "Archived project: …" tickets record the ARCHIVING STAFF member's
account id, not a customer's).

The promise is now one predicate, `ticketFacesCustomer` (`lib/ticket-status.js`), asked at every door a
customer can learn about a ticket through:

| Door | Where | Note |
|---|---|---|
| Their list, their thread, their project page, the upload target, the file gate | `getTicketsForCustomer` (`lib/db.js`) | one chokepoint — all five callers resolve ownership through it |
| A grant link, which has no account to resolve | `validateTicketGrant` (`lib/ticket-access.js`) | answers `NO_GRANT`, so the holder learns the link does not work, not that the thread was reclassified |
| Mail, which arrives whether or not they go looking | `sendToRequester` (`lib/ticket-emails.js`) | returns BEFORE the claim, like the demo guard (§6) — so a ticket made customer-facing again can still send |

Checked live rather than revoking grants on the flip, so one rule decides it in one place and ticking
Customer back restores the list, the links they already hold, and the mail — exactly as the control
implies. Strict: an audience with no `customer` in it, empty included, is internal. `tests/ticket-audience.test.mjs`
asserts the caption and the three enforcement points together, so the label and the server cannot drift
apart again.

---

## 13. Open — needs an answer before the phase that touches it

- ~~**Video attachments** (§8)~~ — decided in phase 6: no. Images and PDF only; a refused video is told
  to send a photo or call. Object storage, not `media`, if it is ever wanted.
- ~~**Public-form rate limit** (§9)~~ — answered in phase 3: 5 per 10 minutes, per IP and per email, the
  numbers `/api/service-call` already uses.
- **`solved → closed` at 7 days** (§4) — right, or should solved tickets just stay solved? **Phase 5
  shipped without it**; `TICKET_SOLVED_CLOSE_DAYS` exists and is unused. Nothing closes a solved ticket.
- **First-response target.** `first_reply_at` is recorded from phase 1, but no SLA is enforced. If the
  office wants a target ("4 hours on urgent"), that is a later phase and needs the numbers.
- **Email reply-in.** Declined for now: customers get links, not a reply-to-thread address. The inbound
  pattern exists (`/api/rsvp-inbound`, Resend Inbound) if it is wanted later.
- **`RESEND_API_KEY`** is not set, so phases 4–5 ship dormant and cannot be verified end-to-end on
  production until it is. The sweep's arithmetic is testable without it; the sends are not.
