"use client";

import { useRef, useState } from "react";
import { MAX_FILES, TICKET_FILE_ACCEPT, isImage, fileSize, fileUrl } from "../../lib/ticket-files";

export { MAX_FILES, isImage, fileSize, fileUrl };

// One attach control and one file list, for both ticket threads — the staff composer and the
// customer's (docs/ticketing.md §8). Written once because the rules are the same on both sides:
// images and PDF, one gated URL, and never a raw media id.
//
// Uploads happen as the file is chosen, so the post that follows carries ids rather than bytes; the
// ids are bound to the message when it is posted (`claimTicketAttachments`). An upload the author
// then abandons is simply never bound, and never renders.

// Upload state for a composer. `token` is the grant, when the uploader is a public requester.
export function useTicketUpload({ ticketId, token = null }) {
  const [items, setItems] = useState([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function add(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    setErr("");
    setBusy(true);
    const added = [];
    for (const file of files) {
      if (items.length + added.length >= MAX_FILES) { setErr(`Up to ${MAX_FILES} files.`); break; }
      const fd = new FormData();
      fd.append("file", file);
      fd.append("kind", "ticket");
      // With a grant the token names the ticket; without one the id does, and the server proves
      // ownership of it. Never both — there is only ever one thing saying which ticket this is.
      if (token) fd.append("t", token);
      else fd.append("ticket", String(ticketId));
      try {
        const res = await fetch("/api/media", { method: "POST", body: fd });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || !j.ok) { setErr(j.error || "That file didn't upload."); continue; }
        added.push({ id: j.id, name: j.name, mime: j.mime, bytes: j.bytes });
      } catch { setErr("That file didn't upload."); }
    }
    if (added.length) setItems((prev) => [...prev, ...added]);
    setBusy(false);
  }

  return {
    items, busy, err,
    ids: items.map((f) => f.id),
    add,
    drop: (id) => setItems((prev) => prev.filter((f) => f.id !== id)),
    reset: () => { setItems([]); setErr(""); },
  };
}

// The paperclip. Icon-only: attaching a file is a familiar action and does not need a sentence.
export function AttachButton({ onPick, disabled, full }) {
  const ref = useRef(null);
  return (
    <>
      <input ref={ref} type="file" accept={TICKET_FILE_ACCEPT} multiple hidden
        onChange={(e) => { onPick(e.target.files); e.target.value = ""; }} />
      <button type="button" className={`tka-clip${full ? " full" : ""}`} aria-label="Attach" title="Attach"
        disabled={disabled} onClick={() => ref.current?.click()}>
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
        </svg>
      </button>
    </>
  );
}

// What is staged but not yet sent, each with a way to take it back off.
export function PendingFiles({ up }) {
  if (!up.items.length) return null;
  return (
    <div className="tka-pending">
      {up.items.map((f) => (
        <span key={f.id} className="tka-chip">
          {f.name}
          <button type="button" aria-label="Remove" title="Remove" onClick={() => up.drop(f.id)}>
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
          </button>
        </span>
      ))}
    </div>
  );
}

// A posted message's files. An image shows itself; a PDF is a line to click.
export function MessageFiles({ files, token = null, onVoid = null }) {
  if (!files?.length) return null;
  return (
    <div className="tka-files">
      {files.map((f) => {
        const href = fileUrl(f, token);
        return isImage(f.mime) ? (
          <a key={f.id} className="tka-thumb" href={href} target="_blank" rel="noreferrer">
            <img src={href} alt={f.name || "Attachment"} loading="lazy" />
            {onVoid && <button type="button" aria-label="Remove" title="Remove" onClick={(e) => { e.preventDefault(); onVoid(f.id); }}>
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
            </button>}
          </a>
        ) : (
          <a key={f.id} className="tka-doc" href={href} target="_blank" rel="noreferrer">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" />
            </svg>
            {f.name || "Attachment"}<span>{fileSize(f.bytes)}</span>
          </a>
        );
      })}
    </div>
  );
}

// One stylesheet for both threads, scoped by the classes above.
export const TICKET_ATTACH_CSS = `
.tka-clip{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;flex:0 0 auto;border:1px solid var(--line);background:#fff;border-radius:9px;color:var(--muted);cursor:pointer}
.tka-clip:hover:not(:disabled){border-color:var(--gold);color:var(--gold-deep)}
.tka-clip:disabled{opacity:.45;cursor:default}
.tka-pending{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 0}
.tka-chip{display:inline-flex;align-items:center;gap:6px;max-width:220px;font-size:.76rem;border:1px solid var(--line);border-radius:20px;padding:4px 6px 4px 11px;background:#fff;color:var(--muted);overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.tka-chip button{display:inline-flex;border:0;background:transparent;color:inherit;cursor:pointer;padding:2px;border-radius:50%}
.tka-chip button:hover{color:#b4231f}
.tka-files{display:flex;flex-wrap:wrap;gap:8px;margin-top:9px}
.tka-thumb{position:relative;display:block;width:92px;height:92px;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:#fff}
.tka-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.tka-thumb button{position:absolute;top:3px;right:3px;display:inline-flex;border:0;border-radius:50%;padding:3px;background:rgba(11,15,26,.72);color:#fff;cursor:pointer}
.tka-doc{display:inline-flex;align-items:center;gap:7px;font-size:.8rem;text-decoration:none;color:inherit;border:1px solid var(--line);border-radius:9px;padding:7px 11px;background:#fff}
.tka-doc:hover{border-color:var(--gold)}
.tka-doc span{color:var(--muted);font-size:.74rem}
`;
