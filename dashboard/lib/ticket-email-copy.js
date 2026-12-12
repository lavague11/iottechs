// The WORDS of every ticket email, and who receives it (docs/ticketing.md §6) — pure, so they can
// be asserted without a database or a network. The sending half is lib/ticket-emails.js.
//
// Prose is the half most likely to drift, and in this particular set a wrong word is a real-world
// harm: a closure notice that says we never heard back when we never asked, or a reply that quotes
// a deadline that is not running. So the copy is data, and it has tests.
import { ticketCategoryLabel } from "./ticket-intake.js";
import { ticketCloseReasonLabel, TICKET_CLOCK } from "./ticket-status.js";
import { SUPPORT_PHONE } from "./nap.js";

const firstNameOf = (s) => String(s || "").trim().split(/\s+/)[0] || "there";
const quote = (body) => `“${String(body || "").trim().replace(/\s+/g, " ").slice(0, 600)}”`;

// A demo/journey-test requester never receives mail — a test run must not reach a real inbox, and a
// seeded address is how a test run is recognised.
export const isDemoAddress = (e) => /@journey-test\.local$/i.test(String(e || "").trim());

// Who the customer mail goes to. The requester columns come first: they are what the person who
// opened the ticket actually typed. A staff-opened ticket on a project falls back to the project's
// contact. Null means there is nobody to write to — not an error; plenty of tickets are internal.
export function ticketRecipient(ticket) {
  if (!ticket) return null;
  const email = String(ticket.requester_email || ticket.project_email || "").trim();
  if (!email.includes("@")) return null;
  const name = ticket.requester_name || ticket.opened_by_name || ticket.project_customer || "there";
  return { email, name, firstName: firstNameOf(name) };
}

export function ticketEmailCopy(kind, ctx = {}) {
  const no = ctx.ticketNo || "your request";
  const subject = String(ctx.subject || "your request").trim();
  switch (kind) {
    case "opened":
      return {
        subject: `${no} — we've got your request`,
        heading: "We've got your request",
        intro: `Hi ${ctx.firstName || "there"} — this is what you sent us:`,
        lines: [
          quote(ctx.message),
          "Someone from the office reads every one of these. You'll get an email the moment we reply.",
          `Your reference is ${no} — quote it if you call us on ${SUPPORT_PHONE}.`,
        ],
        ctaLabel: "View request",
        footNote: "The link above opens this request without a password, so keep it to yourself.",
      };

    case "office":
      return {
        subject: `New request — ${no}${ctx.category ? ` · ${ticketCategoryLabel(ctx.category)}` : ""}`,
        heading: `New request — ${no}`,
        intro: subject,
        lines: [
          [ctx.requesterName, ctx.requesterEmail, ctx.requesterPhone].filter(Boolean).join(" · "),
          ctx.accessId ? `Project ${ctx.accessId}` : null,
          quote(ctx.message),
        ].filter(Boolean),
        ctaLabel: "Open ticket",
        footNote: "You're receiving this as an IOT TECHS admin/manager.",
      };

    case "reply":
      return {
        subject: `${no} — ${subject}`,
        heading: subject,
        intro: `${ctx.authorName || "IOT TECHS"} replied to your request:`,
        lines: [
          quote(ctx.body),
          // The deadline is mentioned ONLY while the clock is actually running, and it quotes the
          // same number the sweep acts on. Telling someone their request closes when it will not is
          // worse than saying nothing.
          ctx.pending
            ? `We need an answer to carry on. Reply below — without one this request closes in ${TICKET_CLOCK.autoclose} days.`
            : "Reply below if there's more to it.",
        ],
        ctaLabel: "Reply",
        footNote: null,
      };

    case "nudge":
      return {
        subject: `${no} — still waiting on you`,
        heading: "We're still waiting on you",
        intro: `Hi ${ctx.firstName || "there"} — we asked for something to carry on with ${no} and haven't heard back.`,
        lines: [
          ctx.ask ? quote(ctx.ask) : null,
          `Reply below and we'll pick it straight back up. Without an answer this request closes in ${Math.max(1, TICKET_CLOCK.autoclose - TICKET_CLOCK.nudge)} days.`,
        ].filter(Boolean),
        ctaLabel: "Reply",
        footNote: `If it's easier, call us on ${SUPPORT_PHONE}.`,
      };

    case "resolved": {
      // "No response" is the only closure the customer did not take part in, so it is the only one
      // that explains itself. Every closure says how to undo it, because every one is reversible.
      const noResponse = ctx.reason === "no_response";
      const other = ctx.reason && ctx.reason !== "answered" && !noResponse;
      return {
        subject: noResponse ? `${no} — closed` : `${no} — solved`,
        heading: noResponse ? "We've closed this request" : "Your request is solved",
        intro: noResponse
          ? `Hi ${ctx.firstName || "there"} — we asked for more information on ${no} and didn't hear back, so we've closed it.`
          : `Hi ${ctx.firstName || "there"} — ${no} is done: ${subject}.`,
        lines: [
          other ? `Closed as ${ticketCloseReasonLabel(ctx.reason).toLowerCase()}.` : null,
          "Nothing is lost. Reply below and it reopens exactly where it was.",
        ].filter(Boolean),
        ctaLabel: "Reopen",
        footNote: `Or call us on ${SUPPORT_PHONE}.`,
      };
    }

    default:
      return null;
  }
}
