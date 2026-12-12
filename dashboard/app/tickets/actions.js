"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { parseToken } from "../../lib/auth";
import { getUserById, getTicketById, updateTicket, addTicketMessage, notifyRoles, getUserByEmail, createNotification, deleteTicket, logTicketEvent, claimTicketAttachments, voidTicketAttachment, convertTicketToServiceCall } from "../../lib/db";
import { can } from "../../lib/roles";
import { ticketStatusKey, ticketStatusLabel } from "../../lib/ticket-status";
import { emailTicketReply, emailTicketResolved } from "../../lib/ticket-emails";

const STAFF = ["admin", "manager", "sales", "tech"];

async function getActor() {
  const jar   = await cookies();
  const token = jar.get("iot_session")?.value;
  const tok   = token ? await parseToken(token) : null;
  if (!tok?.id) return null;
  const u = getUserById(tok.id);
  return u ? { ...u } : { id: tok.id, role: tok.role };
}

// Notify everyone in the ticket's audience (except the actor) about an update. `staffOnly` is what
// an internal note uses: the customer is not told a note exists, because the note does not exist as
// far as they are concerned (docs/ticketing.md §7).
function notifyParticipants(ticket, actor, title, body, { staffOnly = false } = {}) {
  const link = `/tickets/${ticket.id}`;
  const roles = ticket.audienceList.filter((r) => STAFF.includes(r));
  if (roles.length) notifyRoles(roles, { type: "ticket", title, body, link }, actor.id);
  // Customer participant: the project's contact, if audience allows
  if (!staffOnly && ticket.audienceList.includes("customer") && ticket.project_email) {
    const cust = getUserByEmail(ticket.project_email);
    if (cust && Number(cust.id) !== Number(actor.id)) createNotification({ user_id: cust.id, type: "ticket", title, body, link });
  }
}

// Post to a thread. `internal` is a staff-only note and is REFUSED for anyone without the
// capability — never silently downgraded to a public reply, because a note the author believed was
// private arriving in the customer's thread is the exact harm the flag exists to prevent.
// `ask` marks a public staff reply as a request for information: the ladder moves to Pending.
export async function postMessageAction(ticketId, body, { internal = false, ask = false, attachments = [] } = {}) {
  const actor = await getActor();
  if (!actor) return { error: "Unauthorized." };
  // STAFF composer. Being signed in was never enough: without this, any customer account could post
  // into any ticket by id, under its own role. A customer writes through their own actions, where
  // ownership is proved first — replyAsCustomerAction (the account) or replyWithGrantAction (the
  // link). docs/ticketing.md §9.
  if (!can(actor.role, "ticket.reply")) return { error: "Unauthorized." };
  if (!String(body || "").trim()) return { error: "Message is empty." };
  if (internal && !can(actor.role, "ticket.internal.write")) return { error: "You cannot add an internal note." };
  const ticket = getTicketById(ticketId);
  if (!ticket) return { error: "Ticket not found." };

  const messageId = addTicketMessage(ticketId, { author_id: actor.id, author_name: actor.name, author_role: actor.role, body, internal, ask: ask && !internal });
  // Bind whatever the author had uploaded to the message it arrived with. Only unbound uploads on
  // THIS ticket move, so an id from another thread cannot be stapled on (docs/ticketing.md §8).
  claimTicketAttachments(ticketId, messageId, attachments);

  // Send 3 (docs/ticketing.md §6) — only ever for a PUBLIC reply. The ticket is re-read because
  // the ladder has just moved underneath it: an Ask leaves it pending, and that is what decides
  // whether the email quotes the clock. An internal note takes neither branch.
  if (!internal) {
    const after = getTicketById(ticketId);
    await emailTicketReply(after || ticket, { body, messageId, authorName: actor.name || "IOT TECHS" });
  } else {
    logTicketEvent(ticketId, { key: `note:${messageId}`, kind: "note", actor_name: actor.name || actor.role });
  }

  notifyParticipants(ticket, actor,
    internal ? `Note on: ${ticket.subject}` : `Reply on: ${ticket.subject}`,
    `${actor.name || actor.role}: ${String(body).slice(0, 80)}`,
    { staffOnly: !!internal });
  revalidatePath(`/tickets/${ticketId}`);
  revalidatePath("/tickets");
  return { ok: true };
}

export async function updateTicketAction(ticketId, fields) {
  const actor = await getActor();
  if (!actor || !["admin", "manager", "sales", "tech"].includes(actor.role)) return { error: "Unauthorized." };
  // Only admin/manager may change audience (who can see it)
  if (fields.audience !== undefined && !["admin", "manager"].includes(actor.role)) {
    return { error: "Only an admin or manager can change visibility." };
  }
  const ticket = getTicketById(ticketId);
  if (!ticket) return { error: "Ticket not found." };

  updateTicket(ticketId, fields);
  if (fields.status) {
    const was = ticketStatusKey(ticket.status), now = ticketStatusKey(fields.status);
    logTicketEvent(ticketId, { key: `status:${now}:${Date.now()}`, kind: "status", detail: `${was} → ${now}`, actor_name: actor.name || actor.role });
    // Send 4. Solved is the moment the customer cares about; a closure gets its reason. The quiet
    // solved → closed tidy-up says nothing, because the customer has already been told the answer
    // and a second email about the same outcome is noise.
    if (now !== was && (now === "solved" || (now === "closed" && was !== "solved"))) {
      const after = getTicketById(ticketId);
      await emailTicketResolved(after || ticket, { reason: after?.close_reason || fields.close_reason || (now === "solved" ? "answered" : null) });
    }
    notifyParticipants(ticket, actor, `${ticketStatusLabel(fields.status)}: ${ticket.subject}`, `Updated by ${actor.name || actor.role}`);
  }
  revalidatePath(`/tickets/${ticketId}`);
  revalidatePath("/tickets");
  return { ok: true };
}

// Admin/manager delete a ticket — archived (with its messages) for recovery, not hard-erased.
export async function deleteTicketAction(ticketId) {
  const actor = await getActor();
  if (!actor || !["admin", "manager"].includes(actor.role)) return { error: "Only Admin & Manager can delete tickets." };
  const r = deleteTicket(ticketId, { id: actor.id, name: actor.name });
  if (r?.error) return r;
  revalidatePath("/tickets");
  revalidatePath("/archives");
  return { ok: true };
}

// Remove an attachment: voided, never erased (the project's archive-not-delete rule) — the row and
// its bytes stay, the gate simply stops serving them. Admin and manager only, like a ticket delete.
export async function voidTicketAttachmentAction(ticketId, attachmentId) {
  const actor = await getActor();
  if (!actor || !["admin", "manager"].includes(actor.role)) return { error: "Only Admin & Manager can remove an attachment." };
  const r = voidTicketAttachment(attachmentId, { id: actor.id, name: actor.name });
  if (r?.error) return r;
  revalidatePath(`/tickets/${ticketId}`);
  return { ok: true };
}

// Triage says it is a field fault, so the conversation becomes work (docs/ticketing.md §2). The call
// adopts this ticket; the ticket then closes when the call does. Office roles only — a tech does the
// work but does not decide that there is a job, and a readonly auditor decides nothing.
export async function convertToServiceCallAction(ticketId, { category, priority, address } = {}) {
  const actor = await getActor();
  if (!actor || !["admin", "manager", "sales"].includes(actor.role)) return { error: "Only Admin, Manager & Sales can open a service call." };
  const r = convertTicketToServiceCall(ticketId, {
    category, priority, address,
    actor_role: actor.role, actor_name: actor.name,
  });
  if (r?.error) return r;
  revalidatePath(`/tickets/${ticketId}`);
  revalidatePath("/tickets");
  revalidatePath("/service-calls");
  return { ok: true, svcId: r.call.svc_id };
}
