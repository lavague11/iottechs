import { redirect } from "next/navigation";
import { customerTicketView } from "../../../lib/ticket-status";
import TicketThread from "../../components/ticket-thread";
import { ownedTicket } from "../actions";

export const metadata = { title: "Your request | IOT TECHS", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

// The signed-in half of §9 — the same thread a grant link shows, authorized by the session instead
// of a token. A ticket that is not theirs is not "forbidden", it simply isn't found: a customer
// should never learn that someone else's ticket number exists.
export default async function MyTicketPage({ params }) {
  const { id } = await params;
  const o = await ownedTicket(id);
  if (o.error) redirect("/my-tickets");
  return <TicketThread ticketId={Number(id)} ticket={customerTicketView(o.ticket)} />;
}
