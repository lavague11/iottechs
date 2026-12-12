import { cookies } from "next/headers";
import { parseToken } from "../../../../lib/auth";
import { getMedia, getTicketAttachment, getUserById, getTicketsForCustomer } from "../../../../lib/db";
import { can } from "../../../../lib/roles";
import { validateTicketGrant } from "../../../../lib/ticket-access";

// Serves ONE ticket attachment, gated (docs/ticketing.md §8). Deliberately not /api/media/<id>: that
// route is public-by-link on purpose — a 128-bit id is treated as unguessable — and a file somebody
// attached to a support request is not something to hand out to whoever holds a URL. So no raw media
// id ever reaches a client, and the gate is re-checked on every request rather than at render time.
//
// Three principals, the same three that may upload (§8):
//   • staff who may read the queue;
//   • a signed-in customer, on THEIR OWN ticket;
//   • a public requester holding that ticket's grant, passed as ?t= — the one credential they have.
//
// The grant in the query string is the same exposure as the /t/<token> page it is rendered on, so the
// response is private and uncacheable: a shared machine must not keep someone's support photos.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const notFound = () => new Response("Not found", { status: 404 });

export async function GET(req, ctx) {
  const params = await ctx.params;
  const att = getTicketAttachment(params?.id);
  if (!att) return notFound();

  const token = new URL(req.url).searchParams.get("t");
  let allowed = false;

  const jar = await cookies();
  const sess = jar.get("iot_session")?.value;
  const tok = sess ? await parseToken(sess).catch(() => null) : null;
  if (tok?.id) {
    const u = getUserById(tok.id);
    if (u && can(u.role, "ticket.queue.view")) allowed = true;
    else if (u?.role === "customer") {
      allowed = getTicketsForCustomer({ userId: u.id, email: u.email, phone: u.phone })
        .some((t) => Number(t.id) === Number(att.ticket_id));
    }
  }
  if (!allowed && token) {
    const v = validateTicketGrant(token);
    allowed = v.ok && Number(v.ticketId) === Number(att.ticket_id);
  }
  // Not found, not forbidden: a refusal would confirm the file exists.
  if (!allowed) return notFound();

  const m = getMedia(att.media_id);
  if (!m || m.voided) return notFound();
  const bytes = m.bytes instanceof Uint8Array ? m.bytes : Buffer.from(m.bytes || []);
  const name = String(att.filename || "attachment").replace(/[^\w.\- ]+/g, "_");
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": m.mime || "application/octet-stream",
      "Content-Length": String(bytes.length),
      // inline so a photo renders in the thread; the filename is what a download should be called.
      "Content-Disposition": `inline; filename="${name}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
