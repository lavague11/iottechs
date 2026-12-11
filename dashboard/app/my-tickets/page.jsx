import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { parseToken } from "../../lib/auth";
import { getUserById, getTicketsForCustomer } from "../../lib/db";
import { ticketStatusLabel, ticketIsOpen, ticketOwes } from "../../lib/ticket-status";
import { ticketCategoryLabel } from "../../lib/ticket-intake";
import MyTicketsClient from "./my-tickets-client";

export const metadata = { title: "Your requests | IOT TECHS", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

// A signed-in customer's own requests (docs/ticketing.md §9). Whitelisted here, server-side: the
// browser gets a number, a subject, where it stands and when — never the staff row.
export default async function MyTicketsPage() {
  const jar  = await cookies();
  const tok  = jar.get("iot_session")?.value;
  const sess = tok ? await parseToken(tok) : null;
  if (!sess?.id || sess.role !== "customer") redirect("/login");
  const user = getUserById(sess.id);
  if (!user) redirect("/login");

  const tickets = getTicketsForCustomer({ userId: user.id, email: user.email, phone: user.phone }).map((t) => ({
    id: t.id,
    ticketNo: t.ticket_no,
    subject: t.subject,
    category: t.category ? ticketCategoryLabel(t.category) : null,
    status: ticketStatusLabel(t.status),
    open: ticketIsOpen(t.status),
    owes: ticketOwes(t.status),
    updatedAt: t.updated_at,
  }));

  return <MyTicketsClient name={user.name || ""} tickets={tickets} />;
}
