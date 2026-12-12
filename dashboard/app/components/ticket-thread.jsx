"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Wordmark } from "./brand";
import { PUBLIC_FORM_CSS } from "./public-form-css";
import { replyWithGrantAction } from "../t/[token]/actions";
import { replyAsCustomerAction } from "../my-tickets/actions";
import { AttachButton, PendingFiles, MessageFiles, useTicketUpload, TICKET_ATTACH_CSS } from "./ticket-attach";

function fmt(ts) {
  if (!ts) return "";
  const d = new Date((String(ts).includes("T") ? ts : String(ts).replace(" ", "T")) + "Z");
  return isNaN(d) ? "" : d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true });
}

// ONE customer-facing thread, reached two ways: a public requester holding a grant link, and a
// signed-in customer reading their own ticket. The page decides which, and the only difference is
// which action authorizes the reply — the view, and what it is allowed to show, are the same.
export default function TicketThread({ token = null, ticketId = null, ticket, error }) {
  const router = useRouter();
  const [pending, startTx] = useTransition();
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  // The ticket's own id, not the token: an upload is authorized server-side from the grant anyway.
  const up = useTicketUpload({ ticketId: ticketId || ticket?.id, token });

  function send(e) {
    e.preventDefault();
    // A photo with no words is a perfectly good reply — "here is what it looks like".
    if (!msg.trim() && !up.ids.length) return;
    setErr("");
    startTx(async () => {
      const res = token ? await replyWithGrantAction(token, msg, up.ids) : await replyAsCustomerAction(ticketId, msg, up.ids);
      if (res.error) setErr(res.error);
      else { setMsg(""); up.reset(); router.refresh(); }
    });
  }

  if (error) {
    return (
      <div className="ri-root">
        <header className="ri-top"><a href="/go" className="ri-brand" aria-label="IOT TECHS home"><Wordmark height={24} /></a></header>
        <main className="ri-main">
          <div className="ri-card">
            <h1>This link doesn&rsquo;t work</h1>
            <p className="ri-sub">{error}</p>
            <div className="ri-actions"><a className="ri-btn ri-btn-gold" href="/help">Send a new message</a></div>
          </div>
        </main>
        <style>{PUBLIC_FORM_CSS}</style>
      </div>
    );
  }

  return (
    <div className="ri-root">
      <header className="ri-top">
        <a href="/go" className="ri-brand" aria-label="IOT TECHS home"><Wordmark height={24} /></a>
        <a href="/" className="ri-x" aria-label="Close">✕</a>
      </header>

      <main className="ri-main">
        <div className="ri-card">
          <div className="ri-tag">{ticket.ticketNo}</div>
          <h1>{ticket.subject}</h1>
          {/* One line of state, and only where it tells them something they can act on. */}
          <p className="ri-sub">
            {ticket.closed ? "Closed — reply to reopen it."
              : ticket.owes === "customer" ? "We're waiting on your answer."
              : "With the office."}
            {ticket.category ? ` · ${ticket.category}` : ""}
          </p>

          <div className="tg-thread">
            {ticket.messages.map((m) => (
              <div key={m.id} className={`tg-msg${m.mine ? " mine" : ""}`}>
                <div className="tg-meta">{m.author} · {fmt(m.at)}</div>
                <div className="tg-body">{m.body}</div>
                <MessageFiles files={m.files} token={token} />
              </div>
            ))}
          </div>

          <form onSubmit={send}>
            <label className="ri-label" htmlFor="tg-reply">Reply</label>
            <textarea id="tg-reply" className="ri-input" rows={4} value={msg} onChange={(e) => setMsg(e.target.value)}
              placeholder={ticket.owes === "customer" ? "Answer here and we'll pick it straight back up." : "Add anything else we should know."} />
            <PendingFiles up={up} />
            {(err || up.err) && <div className="ri-err">{err || up.err}</div>}
            <div className="tg-send">
              <AttachButton onPick={up.add} disabled={pending || up.busy} />
              <button className="ri-btn ri-btn-gold ri-submit" type="submit" disabled={pending || up.busy || (!msg.trim() && !up.ids.length)}>
                {pending ? "Sending…" : up.busy ? "Uploading…" : "Send"}
              </button>
            </div>
          </form>
        </div>
      </main>

      <style>{PUBLIC_FORM_CSS}</style>
      <style>{`
        .ri-root .tg-thread{display:flex;flex-direction:column;gap:12px;margin:4px 0 6px}
        .ri-root .tg-msg{border:1px solid var(--line);border-radius:13px;padding:11px 14px;background:var(--bg-soft);max-width:88%}
        .ri-root .tg-msg.mine{align-self:flex-end;background:#fdfaf2;border-color:rgba(201,169,110,.45)}
        .ri-root .tg-meta{font-size:.74rem;color:var(--muted);margin-bottom:3px}
        .ri-root .tg-body{font-size:.94rem;line-height:1.5;white-space:pre-wrap}
        .ri-root .tg-send{display:flex;align-items:center;gap:9px;margin-top:12px}
        .ri-root .tg-send .ri-submit{margin-top:0;flex:1}
        ${TICKET_ATTACH_CSS}
      `}</style>
    </div>
  );
}
