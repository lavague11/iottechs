import { notFound, redirect } from "next/navigation";
import { getTicketById, getAllUsers } from "../../../lib/db";
import { getSessionUser, getNotifSummary } from "../../../lib/session";
import { sanitizeTicket } from "../../../lib/ticket-status";
import { can } from "../../../lib/roles";
import TicketDetailClient from "./ticket-detail-client";

export default async function TicketDetailPage({ params }) {
  const { id } = await params;
  const user   = await getSessionUser();
  // Staff only, for the same reason as the queue: this is the office's view of the ticket, with the
  // assignee, the priority, the audience editor and the staff directory on it. A customer reads
  // their own request through `customerTicketView` at /my-tickets/<id> or /t/<token>.
  if (!can(user.role, "ticket.queue.view")) redirect(`/my-tickets/${id}`);
  const alerts = getNotifSummary(user.id);

  // Internal notes are STRIPPED here, server-side, before the thread is serialized to the client —
  // a reader who may not see them never receives them (docs/ticketing.md §7).
  const ticket = sanitizeTicket(getTicketById(id), user.role);
  if (!ticket) notFound();

  const canView = ["admin", "manager"].includes(user.role)
    || ticket.audienceList.includes(user.role)
    || ticket.assignee_id === user.id
    || ticket.opened_by_id === user.id;
  if (!canView) redirect("/tickets");

  const staff = getAllUsers()
    .filter((u) => ["admin", "manager", "sales", "tech"].includes(u.role) && !u.disabled)
    .map((u) => ({ id: u.id, name: u.name, role: u.role }));

  return <TicketDetailClient user={user} alerts={alerts} ticket={ticket} staff={staff} />;
}
