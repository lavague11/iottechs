import { notFound, redirect } from "next/navigation";
import { getTicketById, getAllUsers } from "../../../lib/db";
import { getSessionUser, getNotifSummary } from "../../../lib/session";
import { sanitizeTicket } from "../../../lib/ticket-status";
import TicketDetailClient from "./ticket-detail-client";

export default async function TicketDetailPage({ params }) {
  const { id } = await params;
  const user   = await getSessionUser();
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
