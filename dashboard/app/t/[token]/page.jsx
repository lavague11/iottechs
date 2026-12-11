import { getTicketById } from "../../../lib/db";
import { validateTicketGrant, touchTicketGrant, GRANT_MESSAGE } from "../../../lib/ticket-access";
import { customerTicketView } from "../../../lib/ticket-status";
import TicketThread from "../../components/ticket-thread";

// A link is not a page anyone should find: no indexing, no caching, no referrer carrying the token.
export const metadata = { title: "Your ticket | IOT TECHS", robots: { index: false, follow: false }, referrer: "no-referrer" };
export const dynamic = "force-dynamic";

// The requester's own view of one ticket (docs/ticketing.md §9). The token in the path IS the
// credential, so this page grants the least it can: this ticket's PUBLIC messages, and a reply box.
export default async function TicketGrantPage({ params }) {
  const { token } = await params;
  const v = validateTicketGrant(token);
  if (!v.ok) return <TicketThread error={GRANT_MESSAGE[v.code] || GRANT_MESSAGE.NO_GRANT} />;

  const full = getTicketById(v.ticketId);
  if (!full) return <TicketThread error={GRANT_MESSAGE.NO_GRANT} />;
  touchTicketGrant(v.grant.id);

  // customerTicketView is the whole of what the browser gets: notes stripped, then a whitelist.
  const ticket = customerTicketView(full);
  return <TicketThread token={token} ticket={ticket} />;
}
