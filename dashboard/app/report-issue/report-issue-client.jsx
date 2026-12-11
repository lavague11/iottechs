"use client";

import { useState } from "react";
import { Wordmark } from "../components/brand";
import AddressAutocomplete from "../components/address-autocomplete";
import { PUBLIC_FORM_CSS } from "../components/public-form-css";

const CATEGORIES = [
  { key: "camera", label: "Camera offline", hint: "A camera is black, frozen, or dropped off", icon: <><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" /><circle cx="12" cy="13" r="4" /></> },
  { key: "dropout", label: "Cutting out", hint: "Video freezes, lags, or glitches", icon: <><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" /></> },
  { key: "nvr", label: "Recorder / NVR", hint: "No recordings, storage, or remote view", icon: <><rect x="2" y="2" width="20" height="8" rx="2" /><rect x="2" y="14" width="20" height="8" rx="2" /><line x1="6" y1="6" x2="6.01" y2="6" /><line x1="6" y1="18" x2="6.01" y2="18" /></> },
  { key: "other", label: "Something else", hint: "Audio, access control, network, other", icon: <><circle cx="12" cy="12" r="10" /><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" /><line x1="12" y1="17" x2="12.01" y2="17" /></> },
];

const URGENCY = [
  { key: "low", label: "Low", hint: "Minor — whenever you can" },
  { key: "medium", label: "Normal", hint: "Standard service" },
  { key: "high", label: "High", hint: "Affecting the business" },
  { key: "urgent", label: "Urgent", hint: "System down / security risk" },
];

export default function ReportIssueClient({ loggedIn, prefill, projects = [], presetService = "", presetProject = "" }) {
  const [name, setName]   = useState(prefill.name || "");
  const [email, setEmail] = useState(prefill.email || "");
  const [phone, setPhone] = useState(prefill.phone || "");
  const [address, setAddress] = useState("");
  const [project, setProject] = useState(presetProject || (projects[0]?.accessId || ""));
  const [category, setCategory] = useState("camera");
  const [priority, setPriority] = useState("medium");
  const [issue, setIssue] = useState(presetService ? `${presetService}: ` : "");
  const [busy, setBusy]   = useState(false);
  const [err, setErr]     = useState("");
  const [done, setDone]   = useState(null); // { svcId, pin, name }

  const pickedProject = projects.find((p) => p.accessId === project);

  async function submit(e) {
    e.preventDefault();
    setErr("");
    if (!name.trim()) { setErr("Tell us your name so we can reach you."); return; }
    // A reachable contact method is required — a name alone leaves no way to follow up.
    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
    const phoneOk = phone.replace(/\D/g, "").length >= 10;
    if (!emailOk && !phoneOk) { setErr("Add a valid email or phone so we can reach you."); return; }
    if (email.trim() && !emailOk) { setErr("Enter a valid email address."); return; }
    if (phone.trim() && !phoneOk) { setErr("Enter a valid phone number (at least 10 digits)."); return; }
    if (!issue.trim()) { setErr("Describe the issue so we can help."); return; }
    setBusy(true);
    try {
      const res = await fetch("/api/service-call", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name, email, phone,
          address: address || pickedProject?.address || "",
          project: project || "",
          category, priority, issue,
        }),
      });
      const j = await res.json();
      if (j.ok) setDone({ svcId: j.svcId, pin: j.pin, name: j.name });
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
            <h1>Service call logged{done.name ? `, ${done.name}` : ""}.</h1>
            <p className="ri-sub">Our team has your report and will reach out to schedule a technician. Keep your Service Call ID handy — it&rsquo;s how you track progress.</p>
            <div className="ri-ticket">
              <div className="ri-ticket-row">
                <span className="ri-ticket-lbl">Service Call ID</span>
                <span className="ri-ticket-val mono">{done.svcId}</span>
              </div>
              <div className="ri-ticket-row">
                <span className="ri-ticket-lbl">Your PIN</span>
                <span className="ri-ticket-val mono">{done.pin || "—"}</span>
              </div>
            </div>
            <div className="ri-actions">
              <a className="ri-btn ri-btn-gold" href={`/service-call/${done.svcId}`}>Track my service call</a>
              <a className="ri-btn ri-btn-ghost" href="/">Back to home</a>
            </div>
          </div>
        ) : (
          <form className="ri-card" onSubmit={submit}>
            <div className="ri-tag">Service Call</div>
            <h1>What&rsquo;s going on?</h1>
            <p className="ri-sub">This opens a tracked service call — not a new project.</p>

            {/* What's wrong */}
            <label className="ri-label">What&rsquo;s the issue?</label>
            <div className="ri-cats">
              {CATEGORIES.map((c) => (
                <button type="button" key={c.key} className={`ri-cat${category === c.key ? " on" : ""}`} onClick={() => setCategory(c.key)}>
                  <svg viewBox="0 0 24 24">{c.icon}</svg>
                  <span className="ri-cat-lbl">{c.label}</span>
                  <span className="ri-cat-hint">{c.hint}</span>
                </button>
              ))}
            </div>

            {/* Describe */}
            <label className="ri-label" htmlFor="ri-issue">Describe what you&rsquo;re seeing</label>
            <textarea id="ri-issue" className="ri-input" rows={3} value={issue} onChange={(e) => setIssue(e.target.value)}
              placeholder="e.g. Front-door camera has been black since last night — the other cameras look fine." />

            {/* Urgency */}
            <label className="ri-label">How urgent is it?</label>
            <div className="ri-urg">
              {URGENCY.map((u) => (
                <button type="button" key={u.key} className={`ri-urg-btn${priority === u.key ? " on" : ""} u-${u.key}`} onClick={() => setPriority(u.key)}>
                  <span className="ri-urg-lbl">{u.label}</span>
                  <span className="ri-urg-hint">{u.hint}</span>
                </button>
              ))}
            </div>

            {/* Which system (logged-in customers with projects) */}
            {projects.length > 0 && (
              <>
                <label className="ri-label" htmlFor="ri-project">Which system?</label>
                <select id="ri-project" className="ri-input" value={project} onChange={(e) => setProject(e.target.value)}>
                  {projects.map((p) => (
                    <option key={p.accessId} value={p.accessId}>{p.service || "System"} — {p.address || p.accessId}</option>
                  ))}
                  <option value="">Not listed / a different location</option>
                </select>
              </>
            )}

            {/* Contact */}
            <div className="ri-two">
              <div>
                <label className="ri-label" htmlFor="ri-name">Full name <span className="ri-req" aria-hidden="true">*</span></label>
                <input id="ri-name" className="ri-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Jane Smith" autoComplete="name" aria-required="true" />
              </div>
              <div>
                <label className="ri-label" htmlFor="ri-phone">Phone <span className="ri-opt">(email or phone)</span></label>
                <input id="ri-phone" className="ri-input" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="(646) 000-0000" autoComplete="tel" inputMode="tel" />
              </div>
            </div>
            <div className="ri-two">
              <div>
                <label className="ri-label" htmlFor="ri-email">Email</label>
                <input id="ri-email" className="ri-input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@email.com" autoComplete="email" />
              </div>
              <div>
                <label className="ri-label" htmlFor="ri-addr">Service address {pickedProject ? "" : <span className="ri-opt">(optional)</span>}</label>
                <AddressAutocomplete id="ri-addr" className="ri-input" value={address} onChange={setAddress}
                  placeholder={pickedProject?.address || "Where is the system?"} />
              </div>
            </div>

            {err && <div className="ri-err">{err}</div>}
            <button className="ri-btn ri-btn-gold ri-submit" type="submit" disabled={busy}>{busy ? "Submitting…" : "Submit service call"}</button>
            <p className="ri-note">Your PIN is the last 4 digits of your phone — you&rsquo;ll use your Service Call ID and PIN to track progress.</p>
          </form>
        )}
      </main>

      <style>{PUBLIC_FORM_CSS}</style>
    </div>
  );
}
