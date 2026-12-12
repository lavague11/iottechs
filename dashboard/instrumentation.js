// Runs once when the Next.js server process starts (Node runtime only). Starts the 24-hour
// appointment-reminder sweep on a timer, so no external cron is needed — it works on Render today
// and on any VPS the app is later moved to. Dedup lives in the DB, so overlapping runs are safe.

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  // Pin the process timezone to Eastern on hosts that don't set TZ (Hostinger runs UTC; Render
  // already sets TZ=America/New_York). The app is Eastern-pinned by design — datetime('now',
  // 'localtime') and all appointment/date formatting depend on it. Assigning process.env.TZ
  // triggers Node's tzset(), so it applies to both JS Date and the in-process SQLite localtime.
  if (!process.env.TZ) process.env.TZ = "America/New_York";

  if (globalThis.__apptReminderStarted) return;   // survive HMR / repeated registration in dev
  globalThis.__apptReminderStarted = true;

  // Stage 5 item 11 of docs/customer-flow-v2.md removed the AUTOMATIC appointment reminders — the
  // day-before and the same-day sweep. The manual per-appointment "Remind" button is untouched
  // (sendAppointmentEmailAction), so the office can still send one deliberately. lib/appointment-
  // reminders.js and its model are left in the tree: nothing calls the sweep, so nothing fires.

  // Finance sweep: auto-close approved-but-unsigned projects whose 30-day signature deadline has passed
  // ("Closed — Unsigned"). Server-side so the status is correct even if nobody opens the page. The query
  // only matches OPEN deals, so it is idempotent — overlapping/repeat runs never double-close or
  // duplicate the close event. Signed / deposit / completed projects are never touched.
  const sweepReceivables = async () => {
    try {
      const { autoCloseExpiredUnsigned } = await import("./lib/db.js");
      const r = autoCloseExpiredUnsigned();
      if (r.closed) console.log(`[receivables] auto-closed ${r.closed} unsigned project(s) past the signature deadline`);
    } catch (e) { console.error("[receivables] auto-close sweep failed:", e?.message || e); }
  };
  setTimeout(sweepReceivables, 120_000);              // first sweep ~2 min after boot
  setInterval(sweepReceivables, 6 * 60 * 60 * 1000);  // then every 6 hours (cheap + idempotent)

  // Scheduled add-on approval emails: send any whose scheduledSendAt has passed, skipping ones no longer
  // pending (approved/voided/deleted). Idempotent — a sent/cleared add-on drops its schedule.
  const sweepAddendumEmails = async () => {
    try {
      const { sendDueAddendumEmails } = await import("./lib/addendum-emails.js");
      const r = await sendDueAddendumEmails();
      if (r?.sent) console.log(`[addendum] sent ${r.sent} scheduled approval email(s)`);
    } catch (e) { console.error("[addendum] scheduled-email sweep failed:", e?.message || e); }
  };
  setTimeout(sweepAddendumEmails, 100_000);            // ~1.5 min after boot
  setInterval(sweepAddendumEmails, 15 * 60 * 1000);    // then every 15 minutes

  // Scheduled signature-request emails: same pattern — send any due, skip ones no longer live (signed,
  // voided, revised, demo). Idempotent; a sent/stale schedule clears itself.
  const sweepSignatureEmails = async () => {
    try {
      const { sendDueSignatureEmails } = await import("./lib/signature-emails.js");
      const r = await sendDueSignatureEmails();
      if (r?.sent) console.log(`[signature] sent ${r.sent} scheduled request email(s)`);
    } catch (e) { console.error("[signature] scheduled-email sweep failed:", e?.message || e); }
  };
  setTimeout(sweepSignatureEmails, 110_000);           // ~2 min after boot
  setInterval(sweepSignatureEmails, 15 * 60 * 1000);   // then every 15 minutes

  // Scheduled invoice sends + automatic invoice reminders (3 days before due + on the due date, if unpaid).
  const sweepInvoiceEmails = async () => {
    try {
      const { sendDueInvoiceEmails } = await import("./lib/invoice-emails.js");
      const r = await sendDueInvoiceEmails();
      if (r?.sent || r?.reminders) console.log(`[invoice] sent ${r.sent || 0} invoice(s), ${r.reminders || 0} reminder(s)`);
    } catch (e) { console.error("[invoice] sweep failed:", e?.message || e); }
  };
  setTimeout(sweepInvoiceEmails, 130_000);             // ~2 min after boot
  setInterval(sweepInvoiceEmails, 60 * 60 * 1000);     // then hourly (reminders are day-grained)

  // Work orders (docs/WORK_ORDERS.md, Stage 4): two nudges, both claimed once in the DB so repeats and
  // overlapping runs are harmless.
  //   • End of day — 12 hours after a technician's own check-in, not on a clock, so a crew that starts
  //     at 7am is reminded at 7pm and one that starts at 2pm at 2am. The office is told either way.
  //   • Sign-off — the customer was asked to sign the finished work off a day ago and hasn't.
  const sweepWorkOrders = async () => {
    try {
      // Stage 5 item 8: the automatic ~24h sign-off chase is gone. The sign-off REQUEST still fires when
      // the last line completes, and the office can still ask again by hand (requestSignoffAction) — the
      // customer is simply no longer chased on a timer. sweepSignoffReminders is left unused in
      // lib/wo-notify.js rather than deleted, so re-enabling it is one line.
      const { sweepEndOfDayReminders } = await import("./lib/wo-notify.js");
      const d = await sweepEndOfDayReminders();
      if (d?.sent) console.log(`[workorder] reminded ${d.sent} technician(s) to end their day`);
    } catch (e) { console.error("[workorder] sweep failed:", e?.message || e); }
  };
  // Stage 5 items 3, 4 and 9 of docs/customer-flow-v2.md — the customer emails that fire because a DATE
  // arrived: the quote-expiry pair, the 2-day post-signing payment reminder, and the plan's milestone
  // notices. Every send is claimed in customer_email_log before it goes, so overlapping or repeated runs
  // send nothing twice. Hourly, because all of its thresholds are day-grained.
  const sweepCustomerFlow = async () => {
    try {
      const { sweepCustomerFlowEmails } = await import("./lib/customer-flow-sweep.js");
      const r = await sweepCustomerFlowEmails();
      if (r?.sent) console.log(`[flow] sent ${r.sent} customer email(s) — expiry ${r.expiry}, unpaid ${r.unpaid}, milestones ${r.milestones}`);
    } catch (e) { console.error("[flow] customer-email sweep failed:", e?.message || e); }
  };
  setTimeout(sweepCustomerFlow, 150_000);              // ~2.5 min after boot
  setInterval(sweepCustomerFlow, 60 * 60 * 1000);      // then hourly (every threshold is day-grained)

  setTimeout(sweepWorkOrders, 140_000);             // ~2.5 min after boot
  setInterval(sweepWorkOrders, 60 * 60 * 1000);     // then hourly; both are time-since, not time-of-day

  // The ticket Pending clock (docs/ticketing.md §5): nudge a customer who owes us information at 3
  // days, close at 5. Only tickets in `pending` with a stamped awaiting_since are ever touched, every
  // nudge and closure is claimed in ticket_events first, and a close NEVER happens on a nudge that
  // did not genuinely send — so repeated or overlapping runs cannot nudge twice, close twice, or
  // close a request we never managed to ask about.
  const sweepTicketClock = async () => {
    try {
      const { sweepTickets } = await import("./lib/ticket-sweep.js");
      const r = await sweepTickets();
      if (r?.nudged || r?.closed || r?.held) console.log(`[tickets] nudged ${r.nudged}, closed ${r.closed}, held ${r.held} of ${r.scanned} pending`);
    } catch (e) { console.error("[tickets] pending-clock sweep failed:", e?.message || e); }
  };
  setTimeout(sweepTicketClock, 160_000);            // ~2.5 min after boot
  setInterval(sweepTicketClock, 60 * 60 * 1000);    // then hourly (the thresholds are day-grained)
}
