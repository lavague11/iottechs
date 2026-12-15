// Ticket email — the four sends of docs/ticketing.md §6, plus the Pending clock's nudge. The WORDS
// live in lib/ticket-email-copy.js (pure, tested); this is the sending half.
//
// Why its own module rather than lib/email.js: every send here is addressed to a REQUESTER, not to
// a project. `sendCustomerEmail` resolves its recipient from `projects.contact_email`, and a ticket
// may have no project at all, so it cannot serve — the same reason `customer_email_log` cannot be
// the send-once ledger and `ticket_events` is (§5). Everything else is the house pattern: renderEmail
// + sendEmail, the office BCC'd on customer mail, a silent no-op while email is dormant, and never
// throwing into the caller — email is a side effect, not a blocker for the action that fired it.
//
// THE ONE RULE: an internal note never reaches the customer. The reply sender REFUSES a message
// flagged internal rather than filtering it, so a caller that gets the flag wrong fails loudly
// instead of mailing a private note to the customer. It has a test, not a comment.
import { sendEmail, renderEmail, renderEmailText, absoluteUrl, customerCopyBcc, sendOfficeEmail, isDemoProject, isDemoAddress, emailEnabled } from "./email.js";
import { ticketStatusKey, ticketFacesCustomer } from "./ticket-status.js";
import { mintTicketGrant } from "./ticket-access.js";
import { ticketEmailCopy, ticketRecipient } from "./ticket-email-copy.js";

export { ticketEmailCopy, ticketRecipient };

// ---- Send once, and only once -----------------------------------------------------------------
// The ticket half of `onceForProject`: the claim is taken BEFORE the send and handed back only when
// the send genuinely FAILED. A skip has had its one chance — otherwise every live ticket would
// receive its whole backlog the moment a Resend key is configured.
export async function onceForTicket(ticketId, key, send) {
  const { claimTicketEvent, releaseTicketEvent, noteTicketEvent } = await import("./db.js");
  if (!claimTicketEvent(ticketId, key)) return { skipped: "already-sent", key };
  let r;
  try { r = await send(); }
  catch (e) {
    releaseTicketEvent(ticketId, key);
    console.error(`[ticket:email:${key}] ${e?.message || e}`);
    return { ok: false, error: "exception", key };
  }
  const ok = !!(r && (r.ok || r.id || r.sent));
  const skipped = !!(r && r.skipped);
  if (!ok && !skipped) { releaseTicketEvent(ticketId, key); return { ...(r || {}), key, retryable: true }; }
  noteTicketEvent(ticketId, key, ok ? "sent" : (r.skipped === true ? "not-configured" : String(r.skipped || "skipped")));
  return { ...(r || {}), key };
}

// The link the customer's mail points at: a fresh grant per send. The plaintext token exists only
// inside the link we send, so an existing grant cannot be re-sent — which is exactly why several
// stay live at once (GRANT_KEEP_LIVE), so an older email of ours still opens the thread.
function customerLink(ticket, email) {
  const g = mintTicketGrant(ticket.id, { email });
  return g ? g.path : `/tickets/${ticket.id}`;
}

// A customer send, with the guards every one of them shares: somebody to write to, never a demo
// address, never a demo project, and one claim per event.
async function sendToRequester(ticket, key, kind, ctx) {
  const to = ticketRecipient(ticket);
  if (!to) return { skipped: "no-recipient" };
  // An internal ticket writes to nobody outside the office — the strongest form of "hidden from the
  // customer", because mail arrives whether or not they go looking. Like the demo guard, this
  // returns BEFORE the claim is taken, so a ticket made customer-facing again can still send.
  if (!ticketFacesCustomer(ticket)) return { skipped: "internal" };
  if (isDemoAddress(to.email)) return { skipped: "demo" };
  if (ticket.access_id) {
    try {
      const { getJobByAccessId } = await import("./db.js");
      if (isDemoProject(getJobByAccessId(ticket.access_id))) return { skipped: "demo-project" };
    } catch {}
  }
  return onceForTicket(ticket.id, key, async () => {
    const copy = ticketEmailCopy(kind, { ...ctx, firstName: to.firstName, ticketNo: ticket.ticket_no, subject: ticket.subject });
    const payload = { ...copy, ctaUrl: absoluteUrl(customerLink(ticket, to.email)) };
    return sendEmail({
      to: to.email,
      subject: copy.subject,
      html: renderEmail(payload),
      text: renderEmailText(payload),
      bcc: await customerCopyBcc(to.email),
    });
  });
}

// ---- The sends --------------------------------------------------------------------------------

// 1 + 2: the customer's confirmation and the office's heads-up, on one event. The office copy is
// claimed under its OWN key — a customer send that skips (demo, no address) must not also silence
// the office, which is the half that makes someone answer the ticket.
export async function emailTicketOpened(ticket, { message = "" } = {}) {
  if (!ticket?.id) return { skipped: "no-ticket" };
  const customer = await sendToRequester(ticket, "opened:customer", "opened", { message });
  const office = await onceForTicket(ticket.id, "opened:office", async () => {
    const copy = ticketEmailCopy("office", {
      ticketNo: ticket.ticket_no, subject: ticket.subject, category: ticket.category, message,
      requesterName: ticket.requester_name, requesterEmail: ticket.requester_email,
      requesterPhone: ticket.requester_phone, accessId: ticket.access_id,
    });
    const r = await sendOfficeEmail({ ...copy, ctaUrl: `/tickets/${ticket.id}` });
    // sendOfficeEmail counts a dormant no-op as a send, because it reports how many recipients it
    // walked. The ledger is read by a human asking "did they get it?", and later by the sweep that
    // may only close a ticket on a nudge that GENUINELY sent, so it records the truth instead.
    return emailEnabled() ? r : { skipped: true };
  });
  return { customer, office };
}

// 3: a staff PUBLIC reply. Keyed on the message id, so each reply mails once and an edit or a
// repeated action cannot mail twice.
export async function emailTicketReply(ticket, { body, messageId, authorName, internal = false } = {}) {
  if (!ticket?.id) return { skipped: "no-ticket" };
  if (internal) return { skipped: "internal-note" };
  if (!String(body || "").trim()) return { skipped: "empty" };
  return sendToRequester(ticket, `reply:${messageId || Date.now()}`, "reply", {
    body, authorName, pending: ticketStatusKey(ticket.status) === "pending",
  });
}

// 4: solved, or closed with a reason. Keyed on the STAMP, so a ticket that is solved, reopened and
// solved again tells the customer each time, while the quiet solved → closed tidy-up says nothing.
export async function emailTicketResolved(ticket, { reason = null, stamp = null } = {}) {
  if (!ticket?.id) return { skipped: "no-ticket" };
  const at = stamp || ticket.closed_at || ticket.solved_at || new Date().toISOString();
  return sendToRequester(ticket, `resolved:${at}`, "resolved", { reason });
}

// The Pending clock's nudge (§5). Claimed per ROUND, so a ticket that goes pending a second time
// gets its own nudge — the first round's claim is already spent. Called by the sweep in phase 5.
export async function emailTicketNudge(ticket, { round = 1, ask = null } = {}) {
  if (!ticket?.id) return { skipped: "no-ticket" };
  return sendToRequester(ticket, `pending_nudge:${Number(round) || 1}`, "nudge", { ask });
}
