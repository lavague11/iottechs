// The public intake stylesheet — ONE source for every form a customer meets without a login
// (/report-issue, /help, the ticket thread at /t/<token>). They are the same visual family: a card
// on a soft radial field, the gold selection state, the same inputs. Kept here rather than copied
// so a change to one public form never silently leaves the others behind.
//
// Fonts: Hanken Grotesk + Bricolage Grotesque are self-hosted and declared once in app/globals.css.
// They used to be pulled in with an @import to fonts.googleapis.com, which the browser could not
// discover until this stylesheet had been parsed — never re-add that.
export const PUBLIC_FORM_CSS = `
.ri-root{--bg:#fff;--bg-soft:#f6f7f9;--ink:#0e1320;--muted:#5b6275;--line:#e6e8ee;--gold:#C9A96E;--gold-deep:#b08f4f;--accent:#3257ff;--accent-soft:#eef1ff;
  min-height:100vh;background:radial-gradient(1200px 500px at 50% -10%,#f0f2f7 0%,#fff 60%);color:var(--ink);font-family:'Hanken Grotesk',system-ui,sans-serif;line-height:1.55}
.ri-top{display:flex;align-items:center;justify-content:space-between;max-width:640px;margin:0 auto;padding:22px 20px 0}
.ri-brand{display:inline-flex;color:var(--ink)}
.ri-x{color:var(--muted);text-decoration:none;font-size:1.1rem;width:34px;height:34px;display:grid;place-items:center;border-radius:9px;transition:background .15s,color .15s}
.ri-x:hover{background:var(--bg-soft);color:var(--ink)}
.ri-main{max-width:640px;margin:0 auto;padding:18px 20px 60px}
.ri-card{background:#fff;border:1px solid var(--line);border-radius:20px;padding:28px 26px;box-shadow:0 24px 60px -30px rgba(14,19,32,.28)}
.ri-tag{display:inline-block;font-size:.72rem;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:var(--gold-deep);background:#f8f0e0;padding:5px 12px;border-radius:20px;margin-bottom:12px}
.ri-card h1{font-family:'Bricolage Grotesque',sans-serif;font-weight:800;letter-spacing:-.02em;font-size:1.85rem;margin:0 0 6px}
.ri-sub{color:var(--muted);margin:0 0 22px;font-size:.96rem}
.ri-label{display:block;font-weight:700;font-size:.86rem;margin:18px 0 9px}
.ri-opt{font-weight:500;color:var(--muted)}
.ri-req{color:#A8842F;font-weight:700}
.ri-cats{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.ri-cat{display:flex;flex-direction:column;align-items:flex-start;gap:3px;text-align:left;padding:13px 14px;border:1.5px solid var(--line);border-radius:13px;background:#fff;cursor:pointer;font-family:inherit;transition:border-color .15s,background .15s,transform .1s}
.ri-cat:hover{border-color:#d6c091}
.ri-cat.on{border-color:var(--gold);background:#fdfaf2;box-shadow:0 0 0 3px rgba(201,169,110,.18)}
.ri-cat svg{width:22px;height:22px;fill:none;stroke:var(--gold-deep);stroke-width:2;stroke-linecap:round;stroke-linejoin:round;margin-bottom:3px}
.ri-cat-lbl{font-weight:700;font-size:.92rem}
.ri-cat-hint{font-size:.76rem;color:var(--muted);line-height:1.3}
.ri-input{width:100%;padding:12px 14px;border:1.5px solid var(--line);border-radius:11px;font-family:inherit;font-size:.95rem;background:var(--bg-soft);color:var(--ink);transition:border-color .15s,background .15s}
.ri-input:focus{outline:none;border-color:var(--gold);background:#fff}
textarea.ri-input{resize:vertical;min-height:76px}
.ri-urg{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.ri-urg-btn{display:flex;flex-direction:column;gap:2px;text-align:left;padding:11px 12px;border:1.5px solid var(--line);border-radius:12px;background:#fff;cursor:pointer;font-family:inherit;transition:border-color .15s,background .15s}
.ri-urg-btn:hover{border-color:#c9ccd6}
.ri-urg-lbl{font-weight:700;font-size:.88rem}
.ri-urg-hint{font-size:.72rem;color:var(--muted);line-height:1.25}
.ri-urg-btn.on{border-color:var(--ink);background:var(--bg-soft)}
.ri-urg-btn.u-high.on{border-color:#b3541e;background:#fdf0e5}
.ri-urg-btn.u-high.on .ri-urg-lbl{color:#b3541e}
.ri-urg-btn.u-urgent.on{border-color:#c9382b;background:#fdecec}
.ri-urg-btn.u-urgent.on .ri-urg-lbl{color:#c9382b}
.ri-two{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.ri-two .ri-label{margin-top:16px}
.ri-err{margin-top:16px;color:#c9382b;background:#fdecec;border:1px solid #f2c4c4;border-radius:10px;padding:10px 13px;font-size:.88rem;font-weight:600}
.ri-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;font-weight:700;border-radius:12px;cursor:pointer;border:none;font-size:.98rem;font-family:inherit;text-decoration:none;transition:transform .15s,box-shadow .2s,background .2s}
.ri-btn-gold{background:var(--gold);color:var(--ink);padding:15px 26px}
.ri-btn-gold:hover{transform:translateY(-2px);background:var(--gold-deep);color:#fff;box-shadow:0 14px 28px -12px rgba(176,143,79,.6)}
.ri-btn-gold:disabled{opacity:.6;cursor:default;transform:none;box-shadow:none;background:var(--gold)}
.ri-btn-ghost{background:#fff;color:var(--ink);border:1.5px solid var(--line);padding:14px 24px}
.ri-btn-ghost:hover{border-color:var(--ink)}
.ri-submit{width:100%;margin-top:24px}
.ri-note{text-align:center;color:var(--muted);font-size:.8rem;margin:12px 0 0}
.mono{font-family:Menlo,Consolas,monospace;letter-spacing:.5px}
/* success */
.ri-success{text-align:center}
.ri-check{width:64px;height:64px;border-radius:50%;background:#e7f6ec;display:grid;place-items:center;margin:0 auto 16px}
.ri-check svg{width:32px;height:32px;fill:none;stroke:#1c8a45;stroke-width:2.5;stroke-linecap:round;stroke-linejoin:round}
.ri-success h1{font-size:1.6rem}
.ri-ticket{background:var(--bg-soft);border:1px solid var(--line);border-radius:14px;padding:6px 18px;margin:22px 0}
.ri-ticket-row{display:flex;align-items:center;justify-content:space-between;padding:12px 0}
.ri-ticket-row+.ri-ticket-row{border-top:1px dashed var(--line)}
.ri-ticket-lbl{color:var(--muted);font-weight:600;font-size:.9rem}
.ri-ticket-val{font-weight:800;font-size:1.2rem}
.ri-actions{display:flex;gap:10px;justify-content:center;flex-wrap:wrap}
@media(max-width:560px){.ri-cats,.ri-urg,.ri-two{grid-template-columns:1fr 1fr}.ri-urg{grid-template-columns:1fr 1fr}.ri-card h1{font-size:1.55rem}}
`;
