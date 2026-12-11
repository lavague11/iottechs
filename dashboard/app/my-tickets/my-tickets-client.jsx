"use client";

import { Wordmark } from "../components/brand";
import { PUBLIC_FORM_CSS } from "../components/public-form-css";

function when(ts) {
  if (!ts) return "";
  const d = new Date((String(ts).includes("T") ? ts : String(ts).replace(" ", "T")) + "Z");
  if (isNaN(d)) return "";
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 30) return `${days} days ago`;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export default function MyTicketsClient({ name, tickets }) {
  const live = tickets.filter((t) => t.open);
  const done = tickets.filter((t) => !t.open);

  return (
    <div className="ri-root">
      <header className="ri-top">
        <a href="/go" className="ri-brand" aria-label="IOT TECHS home"><Wordmark height={24} /></a>
        <a href="/my-projects" className="ri-x" aria-label="Close">✕</a>
      </header>

      <main className="ri-main">
        <div className="ri-card">
          <h1>Your requests</h1>
          {tickets.length === 0 ? (
            <>
              <p className="ri-sub">Nothing open.</p>
              <div className="ri-actions"><a className="ri-btn ri-btn-gold" href="/help">Ask us something</a></div>
            </>
          ) : (
            <>
              <div className="ri-actions" style={{ justifyContent: "flex-start", marginBottom: 18 }}>
                <a className="ri-btn ri-btn-gold" href="/help">+ New</a>
              </div>
              {[["Open", live], ["Closed", done]].map(([label, rows]) => rows.length > 0 && (
                <div key={label} className="mt-group">
                  <div className="mt-head">{label}</div>
                  {rows.map((t) => (
                    <a key={t.id} className={`mt-row${t.open ? "" : " done"}`} href={`/my-tickets/${t.id}`}>
                      <div className="mt-main">
                        <div className="mt-subj">{t.subject}</div>
                        <div className="mt-meta">{[t.ticketNo, t.category, when(t.updatedAt)].filter(Boolean).join(" · ")}</div>
                      </div>
                      {/* Only one state is a call to action: the rest is just where it sits. */}
                      <span className={`mt-chip${t.owes === "customer" ? " act" : ""}`}>
                        {t.owes === "customer" ? "Needs you" : t.status}
                      </span>
                    </a>
                  ))}
                </div>
              ))}
            </>
          )}
        </div>
      </main>

      <style>{PUBLIC_FORM_CSS}</style>
      <style>{`
        .ri-root .mt-group{margin-bottom:22px}
        .ri-root .mt-head{font-size:.74rem;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin-bottom:9px}
        .ri-root .mt-row{display:flex;align-items:center;gap:12px;justify-content:space-between;padding:13px 15px;border:1px solid var(--line);border-radius:13px;margin-bottom:8px;text-decoration:none;color:inherit;background:#fff;transition:border-color .15s,background .15s}
        .ri-root .mt-row:hover{border-color:#d6c091;background:#fdfaf2}
        .ri-root .mt-row.done{opacity:.62}
        .ri-root .mt-subj{font-weight:700;font-size:.95rem;line-height:1.35}
        .ri-root .mt-meta{font-size:.78rem;color:var(--muted);margin-top:2px}
        .ri-root .mt-chip{flex-shrink:0;font-size:.74rem;font-weight:700;border:1px solid var(--line);border-radius:20px;padding:4px 11px;color:var(--muted);white-space:nowrap}
        .ri-root .mt-chip.act{border-color:var(--gold);background:#f8f0e0;color:var(--gold-deep)}
      `}</style>
    </div>
  );
}
