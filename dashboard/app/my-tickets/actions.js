"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { parseToken } from "../../lib/auth";
import { getUserById, getTicketById, getTicketsForCustomer, addTicketMessage, notifyRoles, claimTicketAttachments } from "../../lib/db";
import { MESSAGE_MAX } from "../../lib/ticket-intake";

// Ownership for a signed-in customer: the ticket has to be one of THEIR tickets, decided by the
// same resolver the list uses (account id, or the email/phone they were recorded under). Returns
// the user and ticket, or an error — every caller here goes through it.
export async function ownedTicket(ticketId) {
  const jar = await cookies();
  const tok = jar.get("iot_session")?.value;
  const sess = tok ? await parseToken(tok) : null;
  if (!sess?.id || sess.role !== "customer") return { error: "Sign in to see your requests." };
  const user = getUserById(sess.id);
  if (!user) return { error: "Sign in to see your requests." };
  const ticket = getTicketById(ticketId);
  if (!ticket) return { error: "We can't find that request." };
  const mine = getTicketsForCustomer({ userId: user.id, email: user.email, phone: user.phone }).some((t) => Number(t.id) === Number(ticket.id));
  if (!mine) return { error: "We can't find that request." };
  return { user, ticket };
}

// A customer's reply from their own signed-in thread. Always public, always from the customer —
// this page has no path to an internal note or a status change.
export async function replyAsCustomerAction(ticketId, body, attachments = []) {
  const text = String(body || "").trim();
  if (!text) return { error: "Write a message first." };
  const o = await ownedTicket(ticketId);
  if (o.error) return { error: o.error };

  const messageId = addTicketMessage(o.ticket.id, {
    author_id: o.user.id,
    author_name: o.user.name || o.ticket.requester_name || "Customer",
    author_role: "customer",
    body: text.slice(0, MESSAGE_MAX),
  });
  claimTicketAttachments(o.ticket.id, messageId, attachments);
  notifyRoles(["admin", "manager"], {
    type: "ticket", title: `Reply on ${o.ticket.ticket_no}`,
    body: `${o.user.name || "Customer"}: ${text.slice(0, 80)}`,
    link: `/tickets/${o.ticket.id}`,
  });
  revalidatePath(`/my-tickets/${ticketId}`);
  revalidatePath("/my-tickets");
  revalidatePath(`/tickets/${o.ticket.id}`);
  revalidatePath("/tickets");
  return { ok: true };
}
