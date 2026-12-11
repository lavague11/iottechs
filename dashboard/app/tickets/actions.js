"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { parseToken } from "../../lib/auth";
import { getUserById, getTicketById, updateTicket, addTicketMessage, notifyRoles, getUserByEmail, createNotification, deleteTicket } from "../../lib/db";
import { can } from "../../lib/roles";
import { ticketStatusLabel } from "../../lib/ticket-status";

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
export async function postMessageAction(ticketId, body, { internal = false, ask = false } = {}) {
  const actor = await getActor();
  if (!actor) return { error: "Unauthorized." };
  if (!String(body || "").trim()) return { error: "Message is empty." };
  if (internal && !can(actor.role, "ticket.internal.write")) return { error: "You cannot add an internal note." };
  const ticket = getTicketById(ticketId);
  if (!ticket) return { error: "Ticket not found." };

  addTicketMessage(ticketId, { author_id: actor.id, author_name: actor.name, author_role: actor.role, body, internal, ask: ask && !internal });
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
  if (fields.status) notifyParticipants(ticket, actor, `${ticketStatusLabel(fields.status)}: ${ticket.subject}`, `Updated by ${actor.name || actor.role}`);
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
