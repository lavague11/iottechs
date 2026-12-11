"use client";

import { useState } from "react";
import { Wordmark } from "../components/brand";
import { PUBLIC_FORM_CSS } from "../components/public-form-css";
import { TICKET_CATEGORIES, validateIntake, ticketCategoryKey } from "../../lib/ticket-intake";

// The same validator the server runs, so the two can never disagree about what a valid request is.
export default function HelpClient({ loggedIn, prefill, projects = [], presetCategory = "" }) {
  const [name, setName]   = useState(prefill.name || "");
  const [email, setEmail] = useState(prefill.email || "");
  const [phone, setPhone] = useState(prefill.phone || "");
  const [project, setProject] = useState(projects[0]?.accessId || "");
  const [category, setCategory] = useState(presetCategory ? ticketCategoryKey(presetCategory) : "question");
  const [message, setMessage] = useState("");
  const [company, setCompany] = useState("");   // honeypot — no human ever sees this
  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState("");
  const [done, setDone] = useState(null);       // { ticketNo, path, name }

  async function submit(e) {
    e.preventDefault();
    setErr("");
    const payload = { name, email, phone, category, message, company, project: project || "" };
    const v = validateIntake(payload);
    if (v.error) { setErr(v.error); return; }
    setBusy(true);
    try {
      const res = await fetch("/api/ticket", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const j = await res.json();
      if (j.ok) setDone(j);
      else { setErr(j.error || "Something went wrong."); setBusy(false); }
    } catch (_) {
      setErr("Connection error. Please try again."); setBusy(false);
    }
  }

  return (
    <div className="ri-root">
      <header className="ri-top">
        <a href="/go" className="ri-brand" aria-label="IOT TECHS home"><Wordmark height={24} /></a>
        <a href="/" className="ri-x" aria-label="Close">✕</a>
      </header>

      <main className="ri-main">
        {done ? (
          <div className="ri-card ri-success">
            <div className="ri-check"><svg viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5" /></svg></div>
            <h1>We have it{done.name ? `, ${done.name}` : ""}.</h1>
            <p className="ri-sub">Someone from the office will reply. Keep this number — it&rsquo;s how you follow the conversation.</p>
            <div className="ri-ticket">
              <div className="ri-ticket-row">
                <span className="ri-ticket-lbl">Ticket</span>
                <span className="ri-ticket-val mono">{done.ticketNo}</span>
              </div>
            </div>
            <div className="ri-actions">
              {done.path && <a className="ri-btn ri-btn-gold" href={done.path}>Open my ticket</a>}
              <a className="ri-btn ri-btn-ghost" href="/">Back to home</a>
            </div>
            {done.path && <p className="ri-note">Bookmark that link — it opens this ticket without a password.</p>}
          </div>
        ) : (
          <form className="ri-card" onSubmit={submit}>
            <div className="ri-tag">Support</div>
            <h1>How can we help?</h1>
            <p className="ri-sub">System down right now? <a href="/report-issue">Report an issue</a> instead — that goes straight to a technician.</p>

            <label className="ri-label">What&rsquo;s it about?</label>
            <div className="ri-cats hk-cats">
              {TICKET_CATEGORIES.map((c) => (
                <button type="button" key={c.key} className={`ri-cat${category === c.key ? " on" : ""}`} onClick={() => setCategory(c.key)}>
                  <span className="ri-cat-lbl">{c.label}</span>
                </button>
              ))}
            </div>

            <label className="ri-label" htmlFor="hk-msg">Your message</label>
            <textarea id="hk-msg" className="ri-input" rows={5} value={message} onChange={(e) => setMessage(e.target.value)}
              placeholder="Tell us what you need — the more detail, the fewer questions back." />

            {projects.length > 0 && (
              <>
                <label className="ri-label" htmlFor="hk-project">Which system?</label>
                <select id="hk-project" className="ri-input" value={project} onChange={(e) => setProject(e.target.value)}>
                  {projects.map((p) => <option key={p.accessId} value={p.accessId}>{p.service || "System"} — {p.address || p.accessId}</option>)}
                  <option value="">Not about a system</option>
                </select>
              </>
            )}

            <div className="ri-two">
              <div>
                <label className="ri-label" htmlFor="hk-name">Full name <span className="ri-req" aria-hidden="true">*</span></label>
                <input id="hk-name" className="ri-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Jane Smith" autoComplete="name" aria-required="true" />
              </div>
              <div>
                <label className="ri-label" htmlFor="hk-phone">Phone <span className="ri-opt">(email or phone)</span></label>
                <input id="hk-phone" className="ri-input" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="(646) 000-0000" autoComplete="tel" inputMode="tel" />
              </div>
            </div>
            <div className="ri-two">
              <div>
                <label className="ri-label" htmlFor="hk-email">Email</label>
                <input id="hk-email" className="ri-input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@email.com" autoComplete="email" />
              </div>
              <div aria-hidden="true" className="hk-trap">
                <label htmlFor="hk-company">Company</label>
                <input id="hk-company" className="ri-input" tabIndex={-1} autoComplete="off" value={company} onChange={(e) => setCompany(e.target.value)} />
              </div>
            </div>

            {err && <div className="ri-err">{err}</div>}
            <button className="ri-btn ri-btn-gold ri-submit" type="submit" disabled={busy}>{busy ? "Sending…" : "Send"}</button>
            {!loggedIn && <p className="ri-note">We&rsquo;ll send you a ticket number and a link to follow the reply.</p>}
          </form>
        )}
      </main>

      <style>{PUBLIC_FORM_CSS}</style>
      <style>{`
        .ri-root .hk-cats{grid-template-columns:repeat(4,1fr)}
        .ri-root .hk-cats .ri-cat{align-items:center;padding:11px 8px}
        .ri-root .hk-trap{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
        @media(max-width:560px){.ri-root .hk-cats{grid-template-columns:repeat(3,1fr)}}
      `}</style>
    </div>
  );
}
