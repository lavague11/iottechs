import { redirect } from "next/navigation";
import { getTickets } from "../../lib/db";
import { getSessionUser, getNotifSummary } from "../../lib/session";
import { can } from "../../lib/roles";
import TicketsClient from "./tickets-client";

export default async function TicketsPage() {
  const user   = await getSessionUser();
  // The queue is STAFF furniture. `audience` says who a ticket concerns, and every customer-facing
  // ticket lists "customer" in it — so gating this page on the audience alone let any signed-in
  // customer read the whole queue. Their own requests are at /my-tickets (docs/ticketing.md §9).
  if (!can(user.role, "ticket.queue.view")) redirect("/my-tickets");
  const alerts = getNotifSummary(user.id);

  let tickets = getTickets();
  // Admin & manager see everything; other staff see only tickets whose audience includes their role.
  if (!["admin", "manager"].includes(user.role)) {
    tickets = tickets.filter((t) => t.audienceList.includes(user.role) || t.assignee_id === user.id || t.opened_by_id === user.id);
  }

  const slim = tickets.map((t) => ({
    id: t.id, ticket_no: t.ticket_no, subject: t.subject, status: t.status, priority: t.priority,
    customer: t.project_customer || t.opened_by_name || "—", access_id: t.access_id,
    opened_by_name: t.opened_by_name, opened_by_role: t.opened_by_role,
    assignee_name: t.assignee_name, audienceList: t.audienceList,
    message_count: t.message_count, updated_at: t.updated_at, awaiting_since: t.awaiting_since,
  }));

  return <TicketsClient user={user} alerts={alerts} tickets={slim} />;
}
