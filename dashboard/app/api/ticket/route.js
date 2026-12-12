import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { parseToken } from "../../../lib/auth";
import { createCustomerTicket, getUserById, notifyRoles } from "../../../lib/db";
import { validateIntake } from "../../../lib/ticket-intake";
import { mintTicketGrant } from "../../../lib/ticket-access";
import { emailTicketOpened } from "../../../lib/ticket-emails";

// Public ticket intake (docs/ticketing.md §9). Every submission writes a real row, so it is
// throttled per IP on the SAME numbers as /api/service-call — 5 in 10 minutes — rather than a
// second set of limits to keep in step. In-memory; resets on restart, which is fine for the job.
// No CAPTCHA: a honeypot plus a rate limit is the right trade for a support form.
const HITS = new Map();
const WINDOW_MS = 10 * 60 * 1000;
const MAX_TICKETS = 5;
function throttled(key) {
  const now = Date.now();
  const rec = HITS.get(key);
  if (!rec || now > rec.resetAt) { HITS.set(key, { n: 1, resetAt: now + WINDOW_MS }); return false; }
  rec.n += 1;
  if (HITS.size > 5000) HITS.clear();
  return rec.n > MAX_TICKETS;
}

export async function POST(request) {
  try {
    const hdrs = await headers();
    const ip = hdrs.get("x-forwarded-for")?.split(",")[0]?.trim() || hdrs.get("x-real-ip") || "local";
    const body = await request.json().catch(() => null) || {};
    // Per IP and per email: one address cannot walk around the limit by changing networks, and one
    // network cannot flood with different addresses.
    const mail = String(body.email || "").trim().toLowerCase();
    if (throttled(`ip:${ip}`) || (mail && throttled(`em:${mail}`))) {
      return Response.json({ ok: false, error: "Too many requests — give us a call instead." }, { status: 429 });
    }

    const v = validateIntake(body);
    if (v.error) return Response.json({ ok: false, error: v.error }, { status: 400 });
    const f = v.fields;

    // A signed-in customer's own account is the identity; anyone else is a requester on the row.
    const jar = await cookies();
    const tok = jar.get("iot_session")?.value;
    const sess = tok ? await parseToken(tok) : null;
    const user = sess?.id && sess.role === "customer" ? getUserById(sess.id) : null;

    const ticket = createCustomerTicket({
      name: f.name, email: f.email, phone: f.phone,
      category: f.category, subject: f.subject, message: f.message,
      project: f.project, source: user ? "portal" : "public", user,
    });

    // The link is the requester's only way back in, so it is minted here rather than waiting for
    // the email phase — while email is dormant the confirmation screen is what carries it.
    const grant = mintTicketGrant(ticket.id, { email: f.email || null });

    notifyRoles(["admin", "manager"], {
      type: "ticket", title: `New request — ${ticket.ticket_no}`,
      body: `${f.name}: ${f.subject}`, link: `/tickets/${ticket.id}`,
    });
    // Sends 1 + 2 (docs/ticketing.md §6): the requester's confirmation and the office's heads-up.
    // Awaited so a transport error is logged against this request, never thrown into it — the
    // ticket is already saved and the confirmation screen must render either way.
    await emailTicketOpened(ticket, { message: f.message }).catch(() => {});
    revalidatePath("/tickets");

    return Response.json({ ok: true, ticketNo: ticket.ticket_no, path: grant?.path || null, name: f.name.split(" ")[0] || "there" });
  } catch (e) {
    console.error("ticket intake error", e);
    return Response.json({ ok: false, error: "Server error. Please try again." }, { status: 500 });
  }
}
