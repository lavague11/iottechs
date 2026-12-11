"use client";
import { svcIsOpen, svcStepIndex } from "../../lib/svc-status";
import { statusToneHex } from "../../lib/project-status";
import { projectCardAction } from "../../lib/my-projects-card";
import { TICKET_CATEGORIES, validateIntake } from "../../lib/ticket-intake";

import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { skipOutsideClose } from "../../lib/outside-click";
import Link from "next/link";
import { logoutAction } from "../login/actions";
import { TaglinePill, Wordmark } from "../components/brand";
import AddressAutocomplete from "../components/address-autocomplete";

// PIN masked by default; the eye reveals it for 10 seconds, then it re-hides.
function PinReveal({ pin }) {
  const [shown, setShown] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const toggle = () => {
    clearTimeout(timer.current);
    if (shown) { setShown(false); return; }
    setShown(true);
    timer.current = setTimeout(() => setShown(false), 10000);
  };
  return (
    <span className="cp-pin">
      <span className="cp-pin-lbl">PIN</span>
      <span className="cp-pin-num">{shown ? pin : "•".repeat(pin.length || 4)}</span>
      <button type="button" className="cp-pin-eye" onClick={toggle} aria-label={shown ? "Hide PIN" : "Show PIN"}>
        {shown ? (
          <svg viewBox="0 0 24 24"><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M6.61 6.61A18.45 18.45 0 0 0 1 12s4 8 11 8a9.12 9.12 0 0 0 5.39-1.61"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24M1 1l22 22"/></svg>
        ) : (
          <svg viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
        )}
      </button>
    </span>
  );
}

// Project kind: A = a full new system, B = an add-on, C = a service call. Only the non-default kinds
// get a chip — a plain new system needs no label.
const KIND = {
  B: { label: "Add-on",       cls: "k-addon" },
  C: { label: "Service Call", cls: "k-svc" },
};
const kindOf = (p) => KIND[p.kind] || null;

// Status / stage / percent are computed on the server (lib/my-projects-card.js) from the same
// resolvers as the staff portal — the card only displays them.
function filterState(p) {
  const k = p.status?.key;
  return k === "done" ? "completed" : k === "closed" ? "closed" : "open";
}
function initials(name) { return (name||"?").trim().split(/\s+/).map(w=>w[0]).slice(0,2).join("").toUpperCase(); }
function firstName(name) { return (name||"").trim().split(/\s+/)[0]||""; }

// ─── Action Modal ─────────────────────────────────────────────────────────────
const SERVICES = [
  "Security Cameras / CCTV","Commercial Audio","Networking & Cat6",
  "Toast / POS Cabling","Access Control / Door Entry","NVR & Storage",
  "ADT Monitoring","AI Camera Development","LPR & Automation","Other",
];

function toTitleCase(v) {
  return v.replace(/(?:^|[\s\-\/])(\S)/g, (m, c) => m.slice(0, -1) + c.toUpperCase());
}
function formatPhone(v) {
  const d = v.replace(/\D/g, '').slice(0, 10);
  if (d.length === 0) return '';
  if (d.length <= 3) return d;
  if (d.length <= 6) return `(${d.slice(0,3)}) ${d.slice(3)}`;
  return `(${d.slice(0,3)}) ${d.slice(3,6)}-${d.slice(6)}`;
}

// Shared Google Maps loader — injects script once, calls all queued callbacks
// Address + business autocomplete now come from the shared, race-safe component (imported above).

function IntakeForm({ user, label, service: defaultService, onDone }) {
  const [f, setF] = useState({
    name: user?.name||"", email: user?.email||"", phone: user?.phone||"",
    company:"", address:"", service: defaultService||"", message:"",
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [addrPicked, setAddrPicked] = useState(false);   // true only once a Google place is chosen
  function set(k,v){ setF(p=>({...p,[k]:v})); }
  function setTC(k,v){ setF(p=>({...p,[k]:toTitleCase(v)})); }
  async function submit(e){
    e.preventDefault(); setErr("");
    if(!f.service){ setErr("Please choose a service type."); return; }
    // ADT Monitoring is its own portal (Apply → Quote → Complete on the /adt deck) with a dedicated
    // equipment intake — NOT a generic alarm project. Route the customer there (it prefills from their
    // session) instead of filing a mis-typed project that would leave them lost between two flows.
    if(/\badt\b/i.test(f.service)){ window.location.href = "/adt"; return; }
    if(!addrPicked || !/\b\d{5}\b/.test(f.address)){ setErr("Pick your service address from the suggestions — a full address including ZIP code."); return; }
    setBusy(true);
    try {
      const r = await fetch("/api/demo",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(f)});
      const j = await r.json();
      if(j.ok) onDone(j);
      else setErr(j.error||"Something went wrong.");
    } catch { setErr("Connection error."); }
    setBusy(false);
  }
  return (
    <form onSubmit={submit} className="am-form">
      <div className="am-row2">
        <div className="am-field"><label>Full Name</label><input value={f.name} onChange={e=>setTC("name",e.target.value)} placeholder="Your name" required/></div>
        <div className="am-field"><label>Email</label><input type="email" value={f.email} onChange={e=>set("email",e.target.value)} placeholder="you@company.com" required/></div>
      </div>
      <div className="am-row2">
        <div className="am-field"><label>Phone</label><input type="tel" value={f.phone} onChange={e=>set("phone",formatPhone(e.target.value))} placeholder="(646) 555-0100"/></div>
        <div className="am-field"><label>Company Name <span className="am-opt">(optional)</span></label><AddressAutocomplete types={["establishment"]} value={f.company} onChange={v=>set("company",toTitleCase(v))} onPlace={p=>{ setF(prev=>({...prev, company:toTitleCase(p.name||prev.company), address:p.address||prev.address})); if(p.address) setAddrPicked(true); }} placeholder="Acme Corp"/></div>
      </div>
      <div className="am-field">
        <label>Service Address</label>
        <AddressAutocomplete value={f.address}
          onChange={v=>{ set("address",v); setAddrPicked(false); }}
          onPlace={p=>{ set("address", p.address||p.name||""); setAddrPicked(!!p.address); }}
          placeholder="Start typing your address…"/>
      </div>
      <div className="am-field">
        <label>Service Type</label>
        <select value={f.service} onChange={e=>set("service",e.target.value)} required>
          <option value="">Select a service…</option>
          {SERVICES.map(s=><option key={s}>{s}</option>)}
        </select>
      </div>
      <div className="am-field"><label>Message / Notes <span className="am-opt">(optional)</span></label><textarea value={f.message} onChange={e=>set("message",e.target.value)} rows={3} placeholder="Tell us more…"/></div>
      {err && <div className="am-err">{err}</div>}
      <button className="am-submit" type="submit" disabled={busy}>{busy?"Sending…":label||"Submit"}</button>
    </form>
  );
}

// What's-not-working categories for a service call. Everything that isn't one of these three
// common cases falls under "Something else" (free-text describes it).
const ISSUE_TYPES = [
  { v: "camera", label: "A camera (1–2)" },
  { v: "nvr",    label: "NVR / Recorder" },
  { v: "app",    label: "Phone app / remote viewing" },
  { v: "other",  label: "Something else" },
];

function ExistingProjectForm({ user, projects, openSvcProjectIds, actionLabel, placeholder, serviceHint, onDone }) {
  const isServiceCall = serviceHint === "Service Call";
  const [projectId, setProjectId] = useState(projects[0]?.access_id||"");
  const [issueType, setIssueType] = useState("");
  const [camera, setCamera]   = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const proj = projects.find(p=>p.access_id===projectId);
  const cams = proj?.cameraLabels || [];   // named camera locations (survey → proposal fallback)
  // One open service call per project — if this project already has one, send them to track it.
  const hasOpenCall = isServiceCall && !!openSvcProjectIds?.has(projectId);
  async function submit(e){
    e.preventDefault(); setErr("");
    if (hasOpenCall) { setErr("You already have an open service call for this project. Please track that one — we'll add your note there."); return; }
    if (isServiceCall && !issueType) { setErr("Please tell us what's not working."); return; }
    setBusy(true);
    try {
      // Prefix the note with the structured selections so the office/tech sees exactly what and where.
      const itLabel = ISSUE_TYPES.find(t=>t.v===issueType)?.label;
      const tags = [];
      if (isServiceCall && itLabel) tags.push(itLabel);
      if (issueType==="camera" && camera) tags.push(`Camera: ${camera}`);
      const prefix = tags.length ? `[${tags.join(" · ")}] ` : "";
      const r = await fetch("/api/demo",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({
        name: user?.name||"", email: user?.email||"", phone: user?.phone||"",
        address: proj?.address||"", service: serviceHint||(proj?.service||""),
        message: `[Project: ${projectId}] ${prefix}${message}`.trim(),
      })});
      const j = await r.json();
      if(j.ok) onDone(j);
      else setErr(j.error||"Something went wrong.");
    } catch { setErr("Connection error."); }
    setBusy(false);
  }
  return (
    <form onSubmit={submit} className="am-form">
      <div className="am-field">
        <label>Select Project</label>
        <select value={projectId} onChange={e=>{setProjectId(e.target.value); setCamera("");}} required>
          {projects.map(p=>(
            <option key={p.access_id} value={p.access_id}>{p.service} — {p.address||p.title} ({p.access_id})</option>
          ))}
        </select>
      </div>
      {isServiceCall && (
        <div className="am-field">
          <label>What&apos;s not working?</label>
          <select value={issueType} onChange={e=>{setIssueType(e.target.value); setCamera("");}} required>
            <option value="">Select…</option>
            {ISSUE_TYPES.map(t=>(<option key={t.v} value={t.v}>{t.label}</option>))}
          </select>
        </div>
      )}
      {isServiceCall && issueType==="camera" && cams.length>0 && (
        <div className="am-field">
          <label>Which camera?</label>
          <select value={camera} onChange={e=>setCamera(e.target.value)}>
            <option value="">Select the camera…</option>
            {cams.map((c,i)=>(<option key={i} value={c}>{c}</option>))}
            <option value="Not sure / more than one">Not sure / more than one</option>
          </select>
        </div>
      )}
      <div className="am-field">
        <label>{actionLabel}{isServiceCall ? <span className="am-opt"> (optional)</span> : null}</label>
        <textarea value={message} onChange={e=>setMessage(e.target.value)} rows={4} placeholder={placeholder} required={!isServiceCall}/>
      </div>
      {hasOpenCall && <div className="am-note">You already have an open service call for this project. We&apos;ll add anything new to that one — no need to open another.</div>}
      {err && <div className="am-err">{err}</div>}
      <button className="am-submit" type="submit" disabled={busy || hasOpenCall}>{busy?"Sending…":"Submit"}</button>
    </form>
  );
}

// A question is a TICKET, not a lead. This used to POST to /api/demo, which created a project in
// the CRM pipeline every time a customer asked something — the request and the work are different
// things (docs/ticketing.md §2). No subject field: it is derived from what they write.
function QuestionForm({ user, onDone }) {
  const [category, setCategory] = useState("question");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function submit(e){
    e.preventDefault(); setErr("");
    const payload = { name: user?.name||"", email: user?.email||"", phone: user?.phone||"", category, message };
    const v = validateIntake(payload);
    if (v.error) { setErr(v.error); return; }
    setBusy(true);
    try {
      const r = await fetch("/api/ticket",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
      const j = await r.json();
      if(j.ok) onDone(j);
      else { setErr(j.error||"Something went wrong."); setBusy(false); }
    } catch { setErr("Connection error."); setBusy(false); }
  }
  return (
    <form onSubmit={submit} className="am-form">
      <div className="am-field">
        <label>What's it about?</label>
        <select value={category} onChange={e=>setCategory(e.target.value)}>
          {TICKET_CATEGORIES.map((c)=>(<option key={c.key} value={c.key}>{c.label}</option>))}
        </select>
      </div>
      <div className="am-field"><label>Message</label><textarea value={message} onChange={e=>setMessage(e.target.value)} rows={5} placeholder="Ask us anything — we'll get back to you shortly." required/></div>
      {err && <div className="am-err">{err}</div>}
      <button className="am-submit" type="submit" disabled={busy}>{busy?"Sending…":"Submit"}</button>
    </form>
  );
}

function ChoiceCard({ icon, title, sub, onClick, tone = "slate" }) {
  return (
    <button className={`am-choice tone-${tone}`} onClick={onClick} type="button">
      <span className="am-choice-ic">{icon}</span>
      <div className="am-choice-tx"><div className="am-choice-title">{title}</div><div className="am-choice-sub">{sub}</div></div>
      <span className="am-choice-arr" aria-hidden="true"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6"/></svg></span>
    </button>
  );
}

function SuccessView({ name, data, onClose }) {
  const pid = data?.accessId;
  const pin = data?.customerPin;
  const tkt = data?.ticketNo;
  return (
    <div className="am-success">
      <div className="am-check-wrap">
        <div className="am-check">
          <svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>
        </div>
      </div>
      <h3>{tkt ? "We have it" : "Project Submitted"}{name ? `, ${firstName(name)}` : ""}.</h3>
      <p className="am-success-sub">{tkt
        ? "Someone from the office will reply. You can follow it under Your requests."
        : "Your inquiry has been logged and a project has been created. Our team will be in touch shortly."}</p>
      {tkt && (
        <div className="am-proj-card">
          <div className="am-proj-row">
            <span className="am-proj-lbl">Ticket</span>
            <span className="am-proj-val">{tkt}</span>
          </div>
        </div>
      )}
      {pid && (
        <div className="am-proj-card">
          <div className="am-proj-row">
            <span className="am-proj-lbl">Project ID</span>
            <span className="am-proj-val">{pid}</span>
          </div>
          {pin && (
            <div className="am-proj-row">
              <span className="am-proj-lbl">Access PIN</span>
              <span className="am-proj-pin">{pin}</span>
            </div>
          )}
        </div>
      )}
      {tkt
        ? <a className="am-submit am-done-btn" href="/my-tickets" style={{ display: "block", textAlign: "center", textDecoration: "none" }}>My requests</a>
        : <button className="am-submit am-done-btn" onClick={onClose}>Done</button>}
    </div>
  );
}

function ActionModal({ type, user, projects, openSvcProjectIds, onClose }) {
  const router = useRouter();
  const [step, setStep]       = useState("start");
  const [doneData, setDoneData] = useState(null);

  // Show the success card AND refresh the server data so the new project appears without a manual reload.
  function handleDone(data) { setDoneData(data || {}); router.refresh(); }

  if (doneData) return (
    <div className="am-overlay" onClick={e=>{ if(e.target.classList.contains("am-overlay")) onClose(); }}>
      <div className="am-box am-box-success">
        <button className="am-x" onClick={onClose}>×</button>
        <SuccessView name={user?.name} data={doneData} onClose={onClose}/>
      </div>
    </div>
  );

  const hasProjects = projects && projects.length > 0;

  // ── NEW PROJECT ─────────────────────────────────────────────
  if (type === "new") return (
    <div className="am-overlay" onClick={e=>{ if(e.target.classList.contains("am-overlay")) onClose(); }}>
      <div className="am-box">
        <button className="am-x" onClick={onClose}>×</button>
        <div className="am-head">
          <div className="am-icon am-icon-blue"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg></div>
          <h2>Start a New Project</h2>
          <p>Tell us about your new location or system — we'll reach out to schedule a survey.</p>
        </div>
        <IntakeForm user={user} onDone={handleDone}/>
      </div>
    </div>
  );

  // ── ADD TO MY SYSTEM ─────────────────────────────────────────
  if (type === "add") {
    if (step === "start") return (
      <div className="am-overlay" onClick={e=>{ if(e.target.classList.contains("am-overlay")) onClose(); }}>
        <div className="am-box">
          <button className="am-x" onClick={onClose}>×</button>
          <div className="am-head">
            <div className="am-icon am-icon-gold"><svg viewBox="0 0 24 24"><rect x="2" y="7" width="13" height="10" rx="1"/><path d="M15 10l6-3v10l-6-3"/><path d="M19 19v3M17.5 20.5h3"/></svg></div>
            <h2>Add to My System</h2>
            <p>What best describes what you need?</p>
          </div>
          <div className="am-choices">
            {hasProjects && (
              <ChoiceCard
                icon={<svg viewBox="0 0 24 24"><path d="M9 11l3 3L22 4"/><rect x="3" y="3" width="18" height="18" rx="2"/></svg>}
                title="Add to a project we did"
                tone="gold"
                sub="Expand cameras, audio, access, or storage on an existing IOT TECHS installation"
                onClick={()=>setStep("existing")}
              />
            )}
            <ChoiceCard
              icon={<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>}
              title="New location or system"
              tone="blue"
              sub="Brand new site or a system installed by someone else"
              onClick={()=>setStep("new")}
            />
          </div>
        </div>
      </div>
    );
    if (step === "existing") return (
      <div className="am-overlay" onClick={e=>{ if(e.target.classList.contains("am-overlay")) onClose(); }}>
        <div className="am-box">
          <button className="am-x" onClick={onClose}>×</button>
          <button className="am-back" onClick={()=>setStep("start")}>← Back</button>
          <div className="am-head">
            <h2>Add to an Existing Project</h2>
            <p>Select the project and describe what you'd like to add.</p>
          </div>
          <ExistingProjectForm user={user} projects={projects} actionLabel="What would you like to add?" placeholder="e.g. 4 more cameras on the west wall, additional NVR storage…" onDone={handleDone}/>
        </div>
      </div>
    );
    if (step === "new") return (
      <div className="am-overlay" onClick={e=>{ if(e.target.classList.contains("am-overlay")) onClose(); }}>
        <div className="am-box">
          <button className="am-x" onClick={onClose}>×</button>
          <button className="am-back" onClick={()=>setStep("start")}>← Back</button>
          <div className="am-head"><h2>New Location or System</h2><p>We'll schedule a site survey and put together a quote.</p></div>
          <IntakeForm user={user} onDone={handleDone}/>
        </div>
      </div>
    );
  }

  // ── SERVICE CALL ─────────────────────────────────────────────
  if (type === "service") {
    if (step === "start") return (
      <div className="am-overlay" onClick={e=>{ if(e.target.classList.contains("am-overlay")) onClose(); }}>
        <div className="am-box">
          <button className="am-x" onClick={onClose}>×</button>
          <div className="am-head">
            <div className="am-icon am-icon-red"><svg viewBox="0 0 24 24"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg></div>
            <h2>Service Call</h2>
            <p>What best describes this service call?</p>
          </div>
          <div className="am-choices">
            {hasProjects && (
              <ChoiceCard
                icon={<svg viewBox="0 0 24 24"><path d="M9 11l3 3L22 4"/><rect x="3" y="3" width="18" height="18" rx="2"/></svg>}
                title="A project we did"
                tone="gold"
                sub="Something isn't working or needs attention on a system IOT TECHS installed"
                onClick={()=>setStep("existing")}
              />
            )}
            <ChoiceCard
              icon={<svg viewBox="0 0 24 24"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>}
              title="New service call"
              tone="slate"
              sub="System installed by someone else, or a new site that needs attention"
              onClick={()=>setStep("new")}
            />
          </div>
        </div>
      </div>
    );
    if (step === "existing") return (
      <div className="am-overlay" onClick={e=>{ if(e.target.classList.contains("am-overlay")) onClose(); }}>
        <div className="am-box">
          <button className="am-x" onClick={onClose}>×</button>
          <button className="am-back" onClick={()=>setStep("start")}>← Back</button>
          <div className="am-head"><h2>Service Call — Existing Project</h2><p>Select the project and describe the issue.</p></div>
          <ExistingProjectForm user={user} projects={projects} openSvcProjectIds={openSvcProjectIds} actionLabel="Describe the issue" placeholder="e.g. Camera on the east side is offline, NVR not recording…" serviceHint="Service Call" onDone={handleDone}/>
        </div>
      </div>
    );
    if (step === "new") return (
      <div className="am-overlay" onClick={e=>{ if(e.target.classList.contains("am-overlay")) onClose(); }}>
        <div className="am-box">
          <button className="am-x" onClick={onClose}>×</button>
          <button className="am-back" onClick={()=>setStep("start")}>← Back</button>
          <div className="am-head"><h2>New Service Call</h2><p>Tell us about the system and the issue — we'll get a tech out to you.</p></div>
          <IntakeForm user={user} service="Service Call" onDone={handleDone}/>
        </div>
      </div>
    );
  }

  // ── QUICK QUESTION ────────────────────────────────────────────
  if (type === "question") return (
    <div className="am-overlay" onClick={e=>{ if(e.target.classList.contains("am-overlay")) onClose(); }}>
      <div className="am-box">
        <button className="am-x" onClick={onClose}>×</button>
        <div className="am-head">
          <div className="am-icon am-icon-purple"><svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></div>
          <h2>Quick Question</h2>
          <p>Send us a message and we'll get back to you shortly.</p>
        </div>
        <QuestionForm user={user} onDone={handleDone}/>
      </div>
    </div>
  );

  return null;
}

// ─── Main Page ────────────────────────────────────────────────────────────────
export default function MyProjectsClient({ user, projects, serviceCalls = [], tickets = [] }) {
  const cardRouter = useRouter();
  const [filter, setFilter]     = useState("all");
  const [userOpen, setUserOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [activeModal, setActiveModal] = useState(null);
  const userRef  = useRef(null);
  const notifRef = useRef(null);
  const [copiedId, setCopiedId] = useState(null);
  const [origin, setOrigin]     = useState("");
  // Projects that already have an OPEN service call — a customer may only have one open at a time
  // per project (a second request just adds noise to the same open ticket).
  const openSvcProjectIds = new Set(
    serviceCalls.filter((c) => c.project_access_id && svcIsOpen(c.stage)).map((c) => c.project_access_id)
  );

  useEffect(() => { setOrigin(window.location.origin); }, []);
  useEffect(() => {
    function handleClick(e) {
      if (skipOutsideClose(e)) return;
      if (userRef.current  && !userRef.current.contains(e.target))  setUserOpen(false);
      if (notifRef.current && !notifRef.current.contains(e.target)) setNotifOpen(false);
    }
    document.addEventListener("click", handleClick);
    return () => document.removeEventListener("click", handleClick);
  }, []);

  function copyLink(p) {
    const link = `${origin}/project/${p.access_id}`;
    const text = p.customer_pin ? `${link}\nProject PIN: ${p.customer_pin}` : link;
    navigator.clipboard?.writeText(text).catch(()=>{});
    setCopiedId(p.access_id);
    setTimeout(()=>setCopiedId(null),1600);
  }

  const name  = user?.name  || "Customer";
  const email = user?.email || "";
  const first = firstName(name);
  const avtr  = initials(name);

  // What the customer actually owes right now, precise + ordered chronologically (survey → accept →
  // sign → deposit → final balance). Each links straight to its project, where the gateway centers on
  // the exact step. Only real customer actions appear — never "QC" (that's the office's move).
  const actionItems = projects.filter(p => p.todo).sort((a, b) => (a.todo.order || 9) - (b.todo.order || 9));
  const notifCount = actionItems.length;

  const counts = {
    all: projects.length,
    open: projects.filter(p=>filterState(p)==="open").length,
    closed: projects.filter(p=>filterState(p)==="closed").length,
    completed: projects.filter(p=>filterState(p)==="completed").length,
  };
  const visible = projects.filter(p => filter==="all" || filterState(p)===filter);

  return (
    <>
      <style>{`
        /* Fonts: Hanken Grotesk + Bricolage Grotesque are self-hosted and declared once in
   app/globals.css. They used to be pulled in here with an @import to fonts.googleapis.com,
   which the browser could not discover until this stylesheet had been parsed. */
        .cp-root{--bg:#ffffff;--bg-soft:#f6f7f9;--bg-tint:#f0f2f7;--ink:#0e1320;--slate:#2C3347;--muted:#5b6275;--line:#e6e8ee;--gold:#C9A96E;--gold-deep:#b08f4f;--accent:#3257ff;--accent-soft:#eef1ff;--green:#1c8a45;--green-soft:#e7f6ec;--red:#d23c3c;--red-soft:#fdeaea;font-family:'Hanken Grotesk',sans-serif;background:var(--bg-soft);color:var(--ink);line-height:1.6;-webkit-font-smoothing:antialiased;min-height:100vh}
        .cp-root *{box-sizing:border-box;margin:0;padding:0}
        .cp-root a{text-decoration:none;color:inherit}
        .cp-wrap{max-width:1180px;margin:0 auto;padding:0 26px}
        .cp-disp{font-family:'Bricolage Grotesque',sans-serif;letter-spacing:-.02em;line-height:1.02}

        .cp-nav{position:sticky;top:0;z-index:60;background:rgba(255,255,255,.9);backdrop-filter:blur(14px);border-bottom:1px solid var(--line)}
        .cp-nav-inner{display:flex;align-items:center;justify-content:space-between;height:72px}
        .cp-brand{display:flex;align-items:center;gap:11px}
        .cp-brand .bname{font-family:'Bricolage Grotesque',sans-serif;font-weight:700;font-size:1.25rem;letter-spacing:-.02em}
        .cp-brand .bname b{color:var(--gold-deep)}

        .cp-notif-wrap{position:relative}
        .cp-notif-btn{display:grid;place-items:center;width:40px;height:40px;border-radius:50%;background:#fff;border:1px solid var(--line);cursor:pointer;transition:.18s;position:relative}
        .cp-notif-btn:hover{border-color:var(--gold);box-shadow:0 6px 16px -8px rgba(14,19,32,.35)}
        .cp-notif-btn svg{width:18px;height:18px;stroke:var(--ink);fill:none;stroke-width:2}
        .cp-notif-badge{position:absolute;top:-3px;right:-3px;min-width:17px;height:17px;border-radius:50%;background:var(--red);color:#fff;font-size:.62rem;font-weight:700;display:grid;place-items:center;border:2px solid var(--bg-soft)}
        .cp-notif-panel{position:absolute;right:0;top:calc(100% + 10px);width:310px;background:#fff;border:1px solid var(--line);border-radius:16px;box-shadow:0 24px 50px -18px rgba(14,19,32,.4);padding:6px;opacity:0;visibility:hidden;transform:translateY(-6px);transition:.18s;z-index:80}
        .cp-notif-panel.open{opacity:1;visibility:visible;transform:translateY(0)}
        .cp-np-head{font-weight:700;font-size:.82rem;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);padding:10px 12px 8px}
        .cp-np-item{display:flex;align-items:flex-start;gap:11px;padding:11px 12px;border-radius:10px;cursor:pointer;transition:.15s}
        .cp-np-item:hover{background:var(--bg-soft)}
        .cp-np-dot{width:8px;height:8px;border-radius:50%;background:var(--accent);flex-shrink:0;margin-top:5px}
        .cp-np-title{font-weight:600;font-size:.9rem;margin-bottom:2px}
        .cp-np-sub{font-size:.8rem;color:var(--muted);line-height:1.35}
        .cp-no-notif{padding:16px 12px;text-align:center;font-size:.88rem;color:var(--muted)}

        .cp-user-wrap{position:relative}
        .cp-user-chip{display:flex;align-items:center;gap:11px;background:#fff;border:1px solid var(--line);padding:6px 8px 6px 6px;border-radius:50px;cursor:pointer;transition:border-color .2s,box-shadow .2s}
        .cp-user-chip:hover{border-color:var(--gold);box-shadow:0 8px 20px -12px rgba(14,19,32,.4)}
        .cp-avatar{width:34px;height:34px;border-radius:50%;background:linear-gradient(145deg,var(--gold),var(--gold-deep));color:#fff;display:grid;place-items:center;font-weight:700;font-size:.9rem;font-family:'Bricolage Grotesque',sans-serif;flex-shrink:0}
        .cp-uname{font-weight:600;font-size:.92rem}
        .cp-caret{color:var(--muted);font-size:.7rem}
        .cp-user-menu{position:absolute;right:0;top:calc(100% + 10px);min-width:210px;background:#fff;border:1px solid var(--line);border-radius:14px;box-shadow:0 24px 50px -18px rgba(14,19,32,.4);padding:8px;opacity:0;visibility:hidden;transform:translateY(-6px);transition:.18s;z-index:80}
        .cp-user-menu.open{opacity:1;visibility:visible;transform:translateY(0)}
        .cp-um-head{padding:10px 12px 12px;border-bottom:1px solid var(--line);margin-bottom:6px}
        .cp-um-head .n{font-weight:700;font-size:.95rem}
        .cp-um-head .e{color:var(--muted);font-size:.82rem}
        .cp-user-menu .um-link{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:9px;font-size:.92rem;font-weight:500;color:var(--ink);width:100%;background:none;border:none;cursor:pointer;font-family:inherit;text-align:left}
        .cp-user-menu .um-link:hover{background:var(--bg-soft)}
        .cp-user-menu .um-link.danger{color:var(--red)}
        .cp-user-menu .um-link svg{width:16px;height:16px;stroke:currentColor;fill:none;stroke-width:1.9;flex-shrink:0}

        .cp-req-actions{display:grid;gap:10px;margin-top:16px}
        .cp-req-card{display:flex;align-items:center;gap:16px;background:#fff;border:1px solid var(--line);border-radius:16px;padding:20px 22px;transition:border-color .2s,box-shadow .2s;cursor:pointer;text-decoration:none;color:inherit}
        .cp-req-card:hover{border-color:var(--gold);box-shadow:0 10px 24px -14px rgba(14,19,32,.35)}
        .cp-req-card.pay{border-color:#bfe0cd;background:#f6fbf8}
        .cp-req-card.pay:hover{border-color:#2E7D5B}
        .cp-req-ic{width:48px;height:48px;border-radius:12px;display:grid;place-items:center;flex-shrink:0}
        .cp-req-ic svg{width:23px;height:23px;fill:none;stroke-width:2}
        .cp-req-ic.sig{background:#faf4e8}.cp-req-ic.sig svg{stroke:var(--gold-deep)}
        .cp-req-ic.review{background:#faf4e8}.cp-req-ic.review svg{stroke:var(--gold-deep)}
        .cp-req-ic.money{background:#e9f3ed}.cp-req-ic.money svg{stroke:#2E7D5B}
        .cp-req-body{flex:1;min-width:0}
        .cp-req-body .r-title{font-weight:700;font-size:1.08rem;margin-bottom:3px}
        .cp-req-body .r-sub{font-size:.9rem;color:var(--muted)}
        .cp-req-cta{font-size:.92rem;font-weight:800;color:var(--gold-deep);white-space:nowrap;transition:transform .2s}
        .cp-req-card:hover .cp-req-cta{transform:translateX(3px)}
        .cp-req-card.pay .cp-req-cta{color:#2E7D5B}

        .cp-welcome{padding:36px 0 0}
        .cp-welcome h1{font-size:clamp(1.35rem,2.6vw,1.8rem);font-weight:700;margin-bottom:14px}
        .cp-welcome h1 em{font-style:normal;color:var(--gold-deep)}

        .cp-section{padding:34px 0}
        .cp-sec-head{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:18px;gap:16px;flex-wrap:wrap}
        .cp-sec-head h2{font-family:'Bricolage Grotesque',sans-serif;font-size:1.35rem;font-weight:700}
        /* Quick actions sit UNDER the projects now, so they are rendered smaller and quieter than the
           project cards above them — a secondary offer, not the first thing on the page. */
        .cp-section-quiet{padding:10px 0 34px}
        .cp-section-quiet .cp-sec-head{margin-bottom:12px}
        .cp-section-quiet .cp-sec-head h2{font-size:1.05rem;color:var(--muted);font-weight:600}
        .cp-actions{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}
        .cp-action{display:flex;flex-direction:row;align-items:center;gap:10px;background:#fff;border:1px solid var(--line);border-radius:10px;padding:9px 12px;transition:transform .18s,box-shadow .22s,border-color .2s;cursor:pointer;font-family:inherit;font-size:inherit;text-align:left;width:100%}
        .cp-action:hover{transform:translateY(-2px);box-shadow:0 14px 28px -18px rgba(14,19,32,.4);border-color:rgba(201,169,110,.6)}
        .cp-action .ic{width:28px;height:28px;border-radius:8px;display:grid;place-items:center;flex-shrink:0}
        .cp-action .ic svg{width:14px;height:14px;fill:none;stroke-width:2}
        .cp-action h3{font-family:'Bricolage Grotesque',sans-serif;font-size:.84rem;font-weight:700;color:var(--ink)}
        .cp-a-blue .ic{background:var(--accent-soft)}.cp-a-blue .ic svg{stroke:var(--accent)}
        .cp-a-gold .ic{background:#faf4e8}.cp-a-gold .ic svg{stroke:var(--gold-deep)}
        .cp-a-red .ic{background:var(--red-soft)}.cp-a-red .ic svg{stroke:var(--red)}
        .cp-a-purple .ic{background:#f3eeff}.cp-a-purple .ic svg{stroke:#7c3aed}
        .cp-a-slate{text-decoration:none;color:inherit}
        .cp-a-slate .ic{background:#eef1f8}.cp-a-slate .ic svg{stroke:#3a4a72}

        .cp-filters{display:inline-flex;gap:4px;background:#fff;border:1px solid var(--line);border-radius:50px;padding:5px}
        .cp-filters button{border:none;background:transparent;font-family:inherit;font-weight:600;font-size:.88rem;color:var(--muted);padding:8px 16px;border-radius:50px;cursor:pointer;transition:.18s}
        .cp-filters button:hover{color:var(--ink)}
        .cp-filters button.on{background:var(--ink);color:#fff}
        .cp-filters .cnt{opacity:.6;font-weight:600;margin-left:4px}

        .cp-proj-list{display:grid;gap:14px}
        .cp-proj{display:grid;grid-template-columns:1fr auto;gap:18px;align-items:center;background:#fff;border:1px solid var(--line);border-radius:18px;padding:20px 22px;transition:border-color .2s,box-shadow .2s}
        .cp-proj:hover{border-color:rgba(201,169,110,.6);box-shadow:0 14px 30px -18px rgba(14,19,32,.35)}
        .cp-proj .p-top{display:flex;align-items:center;gap:12px;margin-bottom:4px;flex-wrap:wrap}
        .cp-proj h4{font-family:'Bricolage Grotesque',sans-serif;font-size:1.08rem;font-weight:700}
        .cp-proj .p-addr{display:block;color:var(--muted);font-size:.9rem;margin-bottom:4px}
        .cp-proj .p-addr:hover{color:var(--ink);text-decoration:underline}
        .cp-kind{font-size:.66rem;font-weight:800;letter-spacing:.05em;text-transform:uppercase;padding:3px 10px;border-radius:100px;border:1px solid transparent}
        .cp-kind.k-new{background:#eef1f8;color:#3a4a72;border-color:#d6def0}
        .cp-kind.k-addon{background:#f8f0e0;color:var(--gold-deep,#a8894e);border-color:#e6d3a8}
        .cp-kind.k-svc{background:#fdecec;color:#b03a3a;border-color:#f0c9c9}
        .cp-proj{border-left:3px solid var(--st,var(--line))}
        .cp-status{display:inline-flex;align-items:center;gap:7px;font-size:.78rem;font-weight:700;color:var(--st,var(--muted))}
        .cp-status em{font-style:normal;font-weight:500;color:var(--muted)}
        .cp-status em::before{content:"\\00b7";margin-right:7px}
        .cp-dot{width:8px;height:8px;border-radius:50%;background:var(--st,var(--muted))}
        .p-svc{display:flex;align-items:center;gap:8px;font-size:.82rem;color:var(--muted);margin-bottom:12px}
        .cp-steps{display:flex;gap:16px;font-size:.78rem;font-weight:600;color:var(--muted);margin-bottom:6px}
        .cp-steps .past{color:var(--ink)}
        .cp-steps .now{color:var(--st,var(--ink));font-weight:700}
        .cp-bar{height:7px;border-radius:100px;background:var(--bg-tint);overflow:hidden;max-width:420px}
        .cp-bar span{display:block;height:100%;border-radius:100px;background:linear-gradient(90deg,var(--gold),var(--gold-deep))}
        .cp-stage{font-size:.82rem;color:var(--muted);margin-top:8px}
        .cp-stage b{color:var(--ink);font-weight:600}
        .cp-p-act{display:flex;flex-direction:column;align-items:flex-end;gap:7px}
        .cp-view{display:inline-flex;align-items:center;gap:7px;font-weight:600;font-size:.9rem;border:1px solid var(--line);padding:9px 16px;border-radius:10px;transition:background .2s,border-color .2s;white-space:nowrap}
        .cp-view:hover{background:var(--bg-soft);border-color:var(--gold)}
        /* The card's action is the one thing on it the customer must do — Sign / Pay / Approve carry
           weight; Open and View stay quiet so a list of idle projects has no false urgency. */
        .cp-view.go{background:var(--gold,#C9A96E);border-color:var(--gold,#C9A96E);color:#1b1a16}
        .cp-view.go:hover{filter:brightness(1.06);background:var(--gold,#C9A96E)}
        .cp-act2{font-size:.8rem;color:var(--muted);white-space:nowrap}
        .cp-act2:hover{color:var(--ink);text-decoration:underline}
        .cp-proj h4 a:hover{text-decoration:underline}
        .cp-proj.clickable{cursor:pointer}
        .cp-proj.clickable a,.cp-proj.clickable button{cursor:pointer}
        .cp-p-foot{display:flex;align-items:center;gap:14px;margin-top:14px;flex-wrap:wrap}
        .cp-pin{display:inline-flex;align-items:center;gap:8px;background:var(--bg-soft);border:1px solid var(--line);border-radius:10px;padding:7px 12px}
        .cp-pin-lbl{font-size:.7rem;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--muted)}
        .cp-pin-num{font-family:'Bricolage Grotesque',monospace;font-weight:700;font-size:1.05rem;letter-spacing:.18em;color:var(--ink);min-width:3.2em}
        .cp-pin-eye{background:none;border:0;padding:2px;margin:0;cursor:pointer;display:inline-flex;color:var(--muted);line-height:0}
        .cp-pin-eye:hover{color:var(--ink)}
        .cp-pin-eye svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
        .cp-copy{display:inline-flex;align-items:center;gap:7px;background:#fff;border:1px solid var(--line);border-radius:10px;padding:8px 14px;font-family:inherit;font-weight:600;font-size:.86rem;color:var(--ink);cursor:pointer;transition:.18s}
        .cp-copy:hover{border-color:var(--gold);background:var(--bg-soft)}
        .cp-copy svg{width:15px;height:15px;stroke:var(--gold-deep);fill:none;stroke-width:2}
        .cp-copy.copied{border-color:var(--green);color:var(--green)}
        .cp-copy.copied svg{stroke:var(--green)}
        .cp-empty-proj{background:#fff;border:1px dashed var(--line);border-radius:18px;padding:30px;text-align:center;color:var(--muted)}
        .cp-empty{background:#fff;border:1px dashed var(--line);border-radius:18px;padding:40px;text-align:center;color:var(--muted)}
        .cp-empty-icon{font-size:2rem;margin-bottom:12px}
        .cp-empty-title{font-weight:700;font-size:1.1rem;color:var(--ink);margin-bottom:8px}

        .cp-footer{background:var(--ink);color:#9aa1b3;margin-top:50px;padding:30px 0}
        .cp-foot-inner{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;font-size:.88rem}
        .cp-foot-inner .bname{color:#fff}
        .cp-foot-inner a:hover{color:#fff}

        /* ACTION MODAL */
        .am-overlay{position:fixed;inset:0;background:rgba(14,19,32,.55);backdrop-filter:blur(4px);z-index:200;display:flex;align-items:center;justify-content:center;padding:16px}
        .am-box{position:relative;background:#fff;border-radius:22px;width:100%;max-width:520px;max-height:90vh;overflow-y:auto;padding:18px 28px 28px;box-shadow:0 32px 80px -24px rgba(14,19,32,.5)}
        .am-box-success{padding:28px}
        .am-x{position:absolute;top:16px;right:16px;background:none;border:none;font-size:1.4rem;cursor:pointer;color:#9ca3af;line-height:1;padding:4px 8px;border-radius:8px}
        .am-x:hover{background:var(--bg-soft);color:var(--ink)}
        .am-back{display:inline-flex;align-items:center;gap:6px;background:none;border:none;font-family:inherit;font-size:.88rem;font-weight:600;color:var(--muted);cursor:pointer;margin-bottom:16px;padding:0}
        .am-back:hover{color:var(--ink)}
        .am-head{margin-bottom:22px}
        .am-icon{width:44px;height:44px;border-radius:12px;display:grid;place-items:center;margin-bottom:14px}
        .am-icon svg{width:20px;height:20px;fill:none;stroke-width:2}
        .am-icon-blue{background:var(--accent-soft)}.am-icon-blue svg{stroke:var(--accent)}
        .am-icon-gold{background:#faf4e8}.am-icon-gold svg{stroke:var(--gold-deep)}
        .am-icon-red{background:var(--red-soft,#fdecec)}.am-icon-red svg{stroke:var(--red,#d64545)}
        .am-icon-purple{background:#f3eeff}.am-icon-purple svg{stroke:#7c3aed}
        .am-head h2{font-family:'Bricolage Grotesque',sans-serif;font-size:1.3rem;font-weight:700;margin-bottom:6px}
        .am-head p{color:var(--muted);font-size:.92rem}
        .am-choices{display:grid;gap:12px}
        .am-choice{display:flex;align-items:center;gap:15px;background:#fff;border:1px solid var(--line);border-radius:16px;padding:16px 18px;cursor:pointer;width:100%;text-align:left;font-family:inherit;transition:border-color .18s,box-shadow .18s,transform .18s,background .18s}
        .am-choice:hover{border-color:var(--gold);background:#fffdf9;box-shadow:0 16px 34px -20px rgba(14,19,32,.4);transform:translateY(-2px)}
        .am-choice-ic{width:46px;height:46px;border-radius:13px;display:grid;place-items:center;flex-shrink:0;transition:transform .18s}
        .am-choice:hover .am-choice-ic{transform:scale(1.05)}
        .am-choice-ic svg{width:21px;height:21px;fill:none;stroke-width:2}
        .am-choice.tone-gold  .am-choice-ic{background:#f8efd9}.am-choice.tone-gold  .am-choice-ic svg{stroke:var(--gold-deep)}
        .am-choice.tone-slate .am-choice-ic{background:#eef1f8}.am-choice.tone-slate .am-choice-ic svg{stroke:#3a4a72}
        .am-choice.tone-blue  .am-choice-ic{background:var(--accent-soft)}.am-choice.tone-blue  .am-choice-ic svg{stroke:var(--accent)}
        .am-choice-tx{min-width:0;flex:1}
        .am-choice-title{font-weight:800;font-size:.98rem;margin-bottom:3px;color:var(--ink);letter-spacing:-.01em}
        .am-choice-sub{font-size:.83rem;color:var(--muted);line-height:1.45}
        .am-choice-arr{width:30px;height:30px;border-radius:50%;display:grid;place-items:center;background:var(--bg-soft);color:var(--muted);flex-shrink:0;transition:background .18s,color .18s,transform .18s}
        .am-choice:hover .am-choice-arr{background:var(--gold);color:#fff;transform:translateX(3px)}
        .am-form{display:grid;gap:14px}
        .am-row2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
        .am-field{display:flex;flex-direction:column;gap:6px}
        .am-field label{font-size:.84rem;font-weight:600;color:var(--ink)}
        .am-opt{font-weight:400;color:var(--muted)}
        .am-field input,.am-field select,.am-field textarea{padding:10px 12px;border:1px solid var(--line);border-radius:10px;font-family:inherit;font-size:.92rem;color:var(--ink);background:#fff;transition:border-color .18s,box-shadow .18s;outline:none;width:100%}
        .am-field input:focus,.am-field select:focus,.am-field textarea:focus{border-color:var(--gold);box-shadow:0 0 0 3px rgba(201,169,110,.15)}
        .am-field textarea{resize:vertical;min-height:90px}
        .am-err{font-size:.85rem;color:var(--red);background:var(--red-soft);padding:8px 12px;border-radius:8px}
        .am-hint{font-size:.78rem;color:var(--muted);margin-top:5px}
        .am-note{font-size:.83rem;color:#7a5f1f;background:#faf4e8;border:1px solid #ecdcb4;border-left:3px solid var(--gold,#C9A96E);border-radius:0 8px 8px 0;padding:9px 12px;line-height:1.45}
        .am-submit{width:100%;padding:13px;background:var(--gold);color:var(--ink);border:none;border-radius:12px;font-family:'Bricolage Grotesque',sans-serif;font-weight:700;font-size:1rem;cursor:pointer;transition:background .18s,transform .15s}
        .am-submit:hover:not(:disabled){background:var(--ink);color:var(--gold);transform:translateY(-1px)}
        .am-submit:disabled{opacity:.6;cursor:not-allowed}
        .am-success{text-align:center;padding:8px 0 0}
        .am-check-wrap{margin:0 auto 18px}
        .am-check{width:60px;height:60px;border-radius:50%;background:var(--green-soft);display:grid;place-items:center;margin:0 auto}
        .am-check svg{width:26px;height:26px;stroke:var(--green);fill:none;stroke-width:2.5;stroke-linecap:round;stroke-linejoin:round}
        .am-success h3{font-family:'Bricolage Grotesque',sans-serif;font-size:1.35rem;font-weight:800;margin-bottom:8px}
        .am-success-sub{color:var(--muted);font-size:.9rem;margin-bottom:20px;line-height:1.55}
        .am-proj-card{background:var(--bg-soft);border:1px solid var(--line);border-radius:14px;padding:16px 18px;margin-bottom:20px;text-align:left}
        .am-proj-row{display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--line)}
        .am-proj-row:last-of-type{border-bottom:none}
        .am-proj-lbl{font-size:.78rem;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--muted)}
        .am-proj-val{font-family:'Bricolage Grotesque',monospace;font-weight:700;font-size:1rem;letter-spacing:.06em;color:var(--ink)}
        .am-proj-pin{font-family:'Bricolage Grotesque',monospace;font-weight:700;font-size:1.15rem;letter-spacing:.22em;color:var(--gold-deep)}
        .am-proj-note{font-size:.78rem;color:var(--muted);margin-top:10px;line-height:1.4}
        .am-done-btn{margin-top:0}

        @media(max-width:900px){.cp-actions{grid-template-columns:1fr 1fr}}
        @media(max-width:620px){
          .cp-actions{grid-template-columns:1fr}
          .cp-uname{display:none}
          .cp-proj{grid-template-columns:1fr}
          .cp-p-act{justify-content:flex-start}
          .am-row2{grid-template-columns:1fr}
        }
      `}</style>

      <div className="cp-root">
        {/* NAV */}
        <header className="cp-nav">
          <div className="cp-wrap cp-nav-inner">
            <a href="/go" className="cp-brand" aria-label="IOT TECHS home">
              <span className="bname"><Wordmark height={22} /></span>
            </a>
            <div style={{display:"flex",alignItems:"center",gap:10}}>
              <div className="cp-notif-wrap" ref={notifRef}>
                <button className="cp-notif-btn" onClick={e=>{e.stopPropagation();setNotifOpen(o=>!o);}}>
                  <svg viewBox="0 0 24 24"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
                  {notifCount>0 && <span className="cp-notif-badge">{notifCount}</span>}
                </button>
                <div className={`cp-notif-panel${notifOpen?" open":""}`}>
                  <div className="cp-np-head">Notifications</div>
                  {notifCount===0 && <div className="cp-no-notif">You're all caught up.</div>}
                  {actionItems.map(p=>(
                    <a key={p.access_id} href={`/project/${p.access_id}`} className="cp-np-item" style={{textDecoration:"none",color:"inherit"}}>
                      <span className="cp-np-dot"/><div><div className="cp-np-title">{p.todo.label}</div><div className="cp-np-sub">{p.title}</div></div>
                    </a>
                  ))}
                </div>
              </div>
              <div className="cp-user-wrap" ref={userRef}>
                <div className="cp-user-chip" onClick={e=>{e.stopPropagation();setUserOpen(o=>!o);}}>
                  <span className="cp-avatar">{avtr}</span>
                  <span className="cp-uname">{first}</span>
                  <span className="cp-caret">▾</span>
                </div>
                <div className={`cp-user-menu${userOpen?" open":""}`}>
                  <div className="cp-um-head"><div className="n">{name}</div><div className="e">{email}</div></div>
                  <form action={logoutAction} style={{margin:0}}>
                    <button type="submit" className="um-link danger">
                      <svg viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5M21 12H9"/></svg>
                      Log out
                    </button>
                  </form>
                </div>
              </div>
            </div>
          </div>
        </header>

        {/* WELCOME */}
        <section className="cp-welcome">
          <div className="cp-wrap">
            <h1 className="cp-disp">Welcome back, <em>{first}</em>.</h1>
            {actionItems.length>0 && (
              <div className="cp-req-actions">
                {actionItems.map(p=>{
                  const pay = (p.todo.order||0) >= 4;   // deposit / final balance
                  const sign = p.todo.order === 3;
                  return (
                    <a key={p.access_id} href={`/project/${p.access_id}`} className={`cp-req-card${pay?" pay":""}`}>
                      <span className={`cp-req-ic ${pay?"money":sign?"sig":"review"}`}>
                        {pay ? (
                          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v10M9.5 9.5a2.5 2 0 0 1 2.5-1.5c1.4 0 2.5.8 2.5 1.8 0 2.4-5 1.4-5 3.6 0 1 1.1 1.8 2.5 1.8a2.5 2 0 0 0 2.5-1.5"/></svg>
                        ) : sign ? (
                          <svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>
                        ) : (
                          <svg viewBox="0 0 24 24"><rect x="4.5" y="11" width="15" height="9.5" rx="2"/><path d="M8 11V7.5a4 4 0 0 1 8 0V11"/></svg>
                        )}
                      </span>
                      <div className="cp-req-body"><div className="r-title">{p.todo.label}</div><div className="r-sub">{p.title}{p.address?` · ${p.address}`:""}</div></div>
                      <span className="cp-req-cta">{p.todo.cta} →</span>
                    </a>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* MY PROJECTS */}
        <section className="cp-section" id="projects">
          <div className="cp-wrap">
            <div className="cp-sec-head">
              <h2>My Projects</h2>
              <div className="cp-filters">
                {[["all","All"],["open","Open"],["closed","Closed"],["completed","Completed"]].map(([key,lbl])=>(
                  <button key={key} className={filter===key?"on":""} onClick={()=>setFilter(key)}>
                    {lbl} <span className="cnt">{counts[key]}</span>
                  </button>
                ))}
              </div>
            </div>
            {projects.length===0 ? (
              <div className="cp-empty">
                <div className="cp-empty-icon">📋</div>
                <div className="cp-empty-title">No projects on file</div>
                <div style={{fontSize:".9rem"}}>Your projects will appear here once your account is linked. Contact <a href="mailto:support@iot-techs.com" style={{color:"var(--accent)"}}>support@iot-techs.com</a>.</div>
              </div>
            ) : (
              <div className="cp-proj-list">
                {visible.length===0
                  ? <div className="cp-empty-proj">No projects in this view.</div>
                  : visible.map(p=>{
                      const st = p.status;
                      return (
                        <div key={p.access_id} className="cp-proj clickable" style={{ "--st": st.color || "var(--muted)" }}
                          // Spec O·166: "Card click still opens the project page." The body is the click
                          // target; anything genuinely interactive inside it (the title link, the action,
                          // the address, Copy link, the PIN reveal) handles its own click first. Keyboard
                          // users reach the project through the title link, which is a real anchor.
                          onClick={(e) => { if (e.target.closest("a,button,input,select,textarea,[role='button']")) return; cardRouter.push(`/project/${p.access_id}`); }}>
                          <div>
                            <div className="p-top">
                              <h4><Link href={`/project/${p.access_id}`}>{p.title}</Link></h4>
                              <span className="cp-status"><i className="cp-dot" />{st.label}{st.detail ? <em>{st.detail}</em> : null}</span>
                            </div>
                            {p.address && <a className="p-addr" href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.address)}`} target="_blank" rel="noreferrer">{p.address}</a>}
                            <div className="p-svc">{p.service}{kindOf(p) && <span className={`cp-kind ${kindOf(p).cls}`}>{kindOf(p).label}</span>}</div>
                            {p.pct != null && (
                              <>
                                <div className="cp-steps">
                                  {p.steps.map((x) => (
                                    <span key={x.key} className={x.key === p.step.key ? "now" : x.unlocked ? "past" : ""}>{x.label}</span>
                                  ))}
                                </div>
                                <div className="cp-bar"><span style={{width:`${p.pct}%`}}/></div>
                                <div className="cp-stage"><b>{p.pct}%</b>{p.appt ? ` · ${p.appt.kind} ${p.appt.date}${p.appt.time ? `, ${p.appt.time}` : ""}` : ""}</div>
                              </>
                            )}
                            <div className="cp-p-foot">
                              {p.customer_pin && <PinReveal pin={String(p.customer_pin)} />}
                              <button className={`cp-copy${copiedId===p.access_id?" copied":""}`} onClick={()=>copyLink(p)}>
                                <svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/></svg>
                                {copiedId===p.access_id?"Copied!":"Copy link"}
                              </button>
                            </div>
                          </div>
                          <div className="cp-p-act">
                            {(() => {
                              const act = projectCardAction(p);
                              return (
                                <>
                                  <Link href={act.href} className={`cp-view${act.label === "Open" || act.label === "View" ? "" : " go"}`}>{act.label} →</Link>
                                  {act.secondary && <Link href={act.secondary.href} className="cp-act2">{act.secondary.label}</Link>}
                                </>
                              );
                            })()}
                          </div>
                        </div>
                      );
                    })
                }
              </div>
            )}
          </div>
        </section>

        {/* MY SERVICE CALLS — its own section under Projects; renders only when the customer has one */}
        {serviceCalls.length > 0 && (
          <section className="cp-section" id="service-calls">
            <div className="cp-wrap">
              <div className="cp-sec-head"><h2>My Service Calls</h2></div>
              <div className="cp-proj-list">
                {serviceCalls.map((c) => {
                  const step = svcStepIndex(c.stage) + 1;
                  const lbl  = step === 3 ? "Resolved" : step === 2 ? "Troubleshooting" : "Received";
                  return (
                    <div key={c.svc_id} className="cp-proj">
                      <div>
                        <div className="p-top">
                          <h4>{c.issue || "Service call"}</h4>
                          <span className="cp-status" style={{ "--st": statusToneHex(step === 3 ? "green" : "neutral") }}>{lbl}</span>
                        </div>
                        <div className="p-addr">{c.svc_id}{c.created_at ? ` · Opened ${String(c.created_at).slice(0, 10)}` : ""}</div>
                        <div className="cp-bar"><span style={{ width: `${Math.round((step / 3) * 100)}%` }} /></div>
                        <div className="cp-stage">Step {step} of 3 · <b>{lbl}</b></div>
                      </div>
                      <div className="cp-p-act">
                        <Link href={`/service-call/${c.svc_id}`} className="cp-view">Track →</Link>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        )}

        {/* MY REQUESTS — their support tickets. Renders only when they have one, and says which one
            is waiting on THEM: that is the only row here that is a call to action. */}
        {tickets.length > 0 && (
          <section className="cp-section" id="requests">
            <div className="cp-wrap">
              <div className="cp-sec-head"><h2>My Requests</h2></div>
              <div className="cp-proj-list">
                {tickets.map((t) => (
                  <Link key={t.id} href={`/my-tickets/${t.id}`} className="cp-proj cp-tkt">
                    <div>
                      <div className="p-top">
                        <h4>{t.subject}</h4>
                        <span className="cp-status" style={{ "--st": statusToneHex(t.owes === "customer" ? "gold" : t.open ? "neutral" : "green") }}>
                          {t.owes === "customer" ? "Needs you" : t.status}
                        </span>
                      </div>
                      <div className="p-addr">{t.ticketNo}</div>
                    </div>
                    <div className="cp-p-act"><span className="cp-view">Open →</span></div>
                  </Link>
                ))}
              </div>
            </div>
          </section>
        )}

        {/* QUICK ACTIONS — below the projects (spec O·165: the list is why they came; this is the
            secondary offer), and rendered smaller than the project cards it now sits under. */}
        <section className="cp-section cp-section-quiet">
          <div className="cp-wrap">
            <div className="cp-sec-head"><h2>What would you like to do?</h2></div>
            <div className="cp-actions">
              <button className="cp-action cp-a-blue" onClick={()=>setActiveModal("new")}>
                <span className="ic"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg></span>
                <h3>Start a New Project</h3>
              </button>
              <button className="cp-action cp-a-gold" onClick={()=>setActiveModal("add")}>
                <span className="ic"><svg viewBox="0 0 24 24"><rect x="2" y="7" width="13" height="10" rx="1"/><path d="M15 10l6-3v10l-6-3"/><path d="M19 19v3M17.5 20.5h3"/></svg></span>
                <h3>Add to My System</h3>
              </button>
              <button className="cp-action cp-a-red" onClick={()=>setActiveModal("service")}>
                <span className="ic"><svg viewBox="0 0 24 24"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg></span>
                <h3>Service Call</h3>
              </button>
              <button className="cp-action cp-a-purple" onClick={()=>setActiveModal("question")}>
                <span className="ic"><svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></span>
                <h3>Quick Question</h3>
              </button>
              <Link href="/adt" className="cp-action cp-a-slate">
                <span className="ic"><svg viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/></svg></span>
                <h3>ADT Monitoring</h3>
              </Link>
            </div>
          </div>
        </section>

        <footer className="cp-footer">
          <div className="cp-wrap cp-foot-inner">
            <a href="/go" className="cp-brand" style={{ gap: 12 }} aria-label="IOT TECHS home">
              <span className="bname"><Wordmark height={20} /></span>
              <TaglinePill tone="dark" style={{ borderColor: "rgba(255,255,255,.3)" }} />
            </a>
            <div>© 2026 IOT TECHS · La Vague Inc.</div>
            <div><Link href="/">Help</Link> · <Link href="/">Privacy</Link></div>
          </div>
        </footer>
      </div>

      {/* ACTION MODALS */}
      {activeModal && (
        <ActionModal
          type={activeModal}
          user={user}
          projects={projects}
          openSvcProjectIds={openSvcProjectIds}
          onClose={()=>setActiveModal(null)}
        />
      )}
    </>
  );
}
