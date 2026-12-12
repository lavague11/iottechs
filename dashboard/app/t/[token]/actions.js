"use server";

import { revalidatePath } from "next/cache";
import { getTicketById, addTicketMessage, notifyRoles, claimTicketAttachments } from "../../../lib/db";
import { validateTicketGrant, touchTicketGrant, GRANT_MESSAGE } from "../../../lib/ticket-access";
import { MESSAGE_MAX } from "../../../lib/ticket-intake";

// The requester replies through their link. The grant is re-validated HERE, on every post — the
// client's copy of the token is just a string, and nothing else it sends decides anything.
// A reply is always public and always from the customer: there is no path from this page to an
// internal note, a status change or another ticket.
export async function replyWithGrantAction(token, body, attachments = []) {
  const text = String(body || "").trim();
  if (!text) return { error: "Write a message first." };

  const v = validateTicketGrant(token);
  if (!v.ok) return { error: GRANT_MESSAGE[v.code] || GRANT_MESSAGE.NO_GRANT };
  const ticket = getTicketById(v.ticketId);
  if (!ticket) return { error: GRANT_MESSAGE.NO_GRANT };

  // The ladder does the rest: a customer reply reopens the ticket and cancels the Pending clock.
  const messageId = addTicketMessage(ticket.id, {
    author_name: ticket.requester_name || ticket.opened_by_name || "Customer",
    author_role: "customer",
    body: text.slice(0, MESSAGE_MAX),
  });
  claimTicketAttachments(ticket.id, messageId, attachments);
  touchTicketGrant(v.grant.id);
  notifyRoles(["admin", "manager"], {
    type: "ticket", title: `Reply on ${ticket.ticket_no}`,
    body: `${ticket.requester_name || "Customer"}: ${text.slice(0, 80)}`,
    link: `/tickets/${ticket.id}`,
  });
  revalidatePath(`/t/${token}`);
  revalidatePath(`/tickets/${ticket.id}`);
  revalidatePath("/tickets");
  return { ok: true };
}
