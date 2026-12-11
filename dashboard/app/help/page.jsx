import { getSessionUser } from "../../lib/session";
import { getUserById, getOwnedProjectsForCustomer } from "../../lib/db";
import HelpClient from "./help-client";

export const metadata = {
  title: "Contact Support — Security Cameras & Alarms | IOT TECHS",
  description: "A question about your system, an invoice, a visit or your account? Send us a message and we'll reply with a ticket number you can follow.",
  alternates: { canonical: "/help" },
};

// The general front door (docs/ticketing.md §2). /report-issue stays the express lane for "something
// is broken" and still opens a service call; this opens a TICKET, because a customer should not have
// to classify their own problem before they can reach us.
export default async function HelpPage({ searchParams }) {
  const sp   = await searchParams;
  const user = await getSessionUser();
  const isCustomer = user?.id && user.role === "customer";

  // Signed in: everything we already know is filled in, and their own systems are offered to link.
  let prefill = { name: "", email: "", phone: "" };
  let projects = [];
  if (isCustomer) {
    const u = getUserById(user.id) || {};
    prefill = { name: u.name || "", email: u.email || "", phone: u.phone || "" };
    projects = getOwnedProjectsForCustomer({ userId: u.id, email: u.email, phone: u.phone })
      .map((p) => ({ accessId: p.access_id, address: p.address || "", service: p.service || "" }));
  }

  return <HelpClient loggedIn={!!isCustomer} prefill={prefill} projects={projects} presetCategory={sp?.about || ""} />;
}
