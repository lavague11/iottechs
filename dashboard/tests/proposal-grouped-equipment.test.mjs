// Grouped-equipment presentation guards: NVR / Displays / Amp render as PARENT + their REAL child records (no
// count-only "N drives / N displays" line), totals still come from the same aggregates, infrastructure never
// enters endpoint numbering, and the open-count eye no longer occupies the embedded header strip.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { nvrSummary, dispSummary } from "../lib/proposal.js";

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const editor = read("../app/project/[accessId]/proposal-items-editor.jsx");
const builder = read("../app/project/[accessId]/proposal-builder.jsx");
const footer = read("../app/project/[accessId]/proposal-footer.jsx");
const panel = read("../app/project/[accessId]/proposal-panel.jsx");

test("lead rows carry no count-only secondary line", () => {
  assert.ok(!/\bsub:\s*[^\n]*(drive|display|rack)/i.test(editor), "no drive/display/rack count metadata on lead rows");
  assert.ok(!editor.includes("lr.sub") && !editor.includes("prop-sysline-sub"), "lead row no longer renders lr.sub");
  assert.ok(!panel.includes("prop-sysline-sub"), "its CSS is gone too");
});

test("NVR parent lists the recorder + every real drive record; totals use the unchanged aggregates", () => {
  assert.ok(/total: nvrGroupTotal/.test(editor));
  // Children carry the real item ref + kind + slot so they can be edited inline (recorder + each drive).
  assert.ok(/const driveChildren = driveItems\.map\(\(d\) => \(\{ ref: d, kind: "drive", slot: d\.slot/.test(editor), "driveItems with refs");
  assert.ok(/\{ ref: nvrItem, kind: "nvr", name: nvrItem\.name[\s\S]*?\.\.\.driveChildren/.test(editor), "recorder then every drive");
  // EVERY drive is listed, recorder picked or not. The group row is the only place these rows render (the
  // flat list skips them), so a drive left out of its children had no row anywhere on screen while still
  // being billed — the same hole that hid a duplicate recorder (tests/proposal-import-math.test.mjs).
  assert.ok(/: \[\{ kind: "nvr", placeholder: true, name: "", price: 0, total: 0 \}, \.\.\.driveChildren\]/.test(editor),
    "no recorder yet: placeholder selector AND the real drives");
  // `sumOf` IS itemTotal in retail mode and techItemTotal in the work order's payout mode — the aggregate
  // shape is unchanged, it just reads the column this render is editing (see the `payout` prop).
  assert.ok(/const nvrGroupTotal = \(nvrItem \? sumOf\(nvrItem\) : 0\) \+ driveItems\.reduce/.test(editor),
    "aggregate math unchanged, and it counts the drives it renders whether or not a recorder is picked");
  assert.ok(/const sumOf = payout \? techItemTotal : itemTotal;/.test(editor), "sumOf resolves to itemTotal for retail");
});

test("Displays parent renders one child per distinct display record, named Display N", () => {
  assert.ok(/total: displaysTotal/.test(editor));
  assert.ok(/items: displayItems\.map\(\(d\) => \(\{ ref: d, kind: "display", slot: d\.displaySlot, name: `Display \$\{d\.displaySlot\} · /.test(editor));
  assert.ok(/const displaysTotal = displayItems\.reduce\(\(s, it\) => s \+ sumOf\(it\)/.test(editor));
});

test("nvrSummary: channel + each drive capacity, derived from children; repeats collapse to N×", () => {
  assert.equal(nvrSummary({ name: "NVR (16-Channel)" }, [{ name: "8TB Storage Drive" }, { name: "4TB Storage Drive" }]), "16CH + 8TB + 4TB");
  assert.equal(nvrSummary({ name: "NVR (8-Channel)" }, [{ name: "8TB Storage Drive" }]), "8CH + 8TB");
  assert.equal(nvrSummary({ name: "NVR (32-Channel)" }, [{ name: "8TB Storage Drive" }, { name: "8TB Storage Drive" }]), "32CH + 2×8TB");
  assert.equal(nvrSummary({ name: "NVR (16-Channel)" }, []), "16CH");                 // no drives → channel only
  assert.equal(nvrSummary({ name: "" }, [{ name: "8TB Storage Drive" }]), "8TB");      // graceful: capacity only
});

test("dispSummary: counts when 2+ displays, bare label for one; CX Provided normalized", () => {
  assert.equal(dispSummary([{ name: "Customer Provided" }, { name: "Monitor + Mount" }]), "1 CX Provided + 1 Monitor + Mount");
  assert.equal(dispSummary([{ name: "Monitor + Mount" }, { name: "Monitor + Mount" }]), "2 Monitor + Mount");
  assert.equal(dispSummary([{ name: "CX Provided" }, { name: "CX Provided" }]), "2 CX Provided");
  assert.equal(dispSummary([{ name: "Customer Provided" }]), "CX Provided");            // single → no count
  assert.equal(dispSummary([]), "");
});

test("the collapsed summary is derived from children and shown ONLY while collapsed (never expanded)", () => {
  assert.ok(editor.includes("nvrSummary(nvrItem, driveItems)"), "NVR lead row carries a children-derived summary");
  assert.ok(editor.includes("dispSummary(displayItems)"), "Displays lead row carries a children-derived summary");
  assert.ok(/lr\.summary && !isOpen &&/.test(editor), "summary renders only when the group is collapsed");
  assert.ok(editor.includes('displayItems.length === 1 ? "Display" : "Displays"'), "Displays title pluralizes naturally");
  assert.ok(panel.includes(".pvx .prop-sysline-sum{"), "muted inline summary style exists");
  assert.ok(/prop-sysline-sum\{order:9;flex:1 1 100%/.test(panel), "on mobile it drops to its own line");
});

test("children are shown by default (collapse is opt-in) via the inline-editable .prop-sub2 rows", () => {
  assert.ok(editor.includes("isOpen && lr.items?.length > 0 && lr.items.map"));
  // Children are now click-to-edit (compact) / editing — the SAME grammar as a camera sub-item, not a static form.
  // (compact carries a template `${waived ? " waived" : ""}` modifier, so match the base class, not the exact string.)
  assert.ok(/className=\{`prop-sub2 compact\$\{/.test(editor) && editor.includes('className="prop-sub2 editing"'), "inline compact/editing child rows");
});

test("ONE canonical child-row grammar: local A/B/C badge + zebra on camera, NVR AND Displays alike", () => {
  // Camera sub-items: letter is local to the parent (restarts at A) and the row zebra-stripes by index.
  assert.ok(/const subRow = \(x, parent, idx = 0\)/.test(editor), "subRow takes a per-parent index");
  assert.ok(/String\.fromCharCode\(65 \+ \(idx % 26\)\)/.test(editor), "A/B/C derived from the local index");
  assert.ok(/\(it\.sub \|\| \[\]\)\.map\(\(x, i\) => subRow\(x, it, i\)\)/.test(editor), "index passed per parent (restarts at A)");
  // Lead children (NVR/Displays) use the SAME badge + zebra, not a separate styling.
  assert.ok(/String\.fromCharCode\(65 \+ \(bidx % 26\)\)/.test(editor), "lead children carry the same local badge");
  const badges = (editor.match(/className="prop-sub2-badge" aria-hidden="true"/g) || []).length;
  assert.ok(badges >= 3, `badge appears in all child renderers (compact, editing, lead) — found ${badges}`);
  // Zebra: alternating class on both child renderers.
  assert.ok(/prop-sub2-wrap\$\{idx % 2 \? " alt" : ""\}/.test(editor) && /prop-sub2-wrap\$\{bidx % 2 \? " alt" : ""\}/.test(editor), "both renderers alternate rows");
  // Decorative: the badge is aria-hidden; the compact row keeps an accessible 'Component A: <name>' label.
  assert.ok(/aria-label=\{`Component \$\{letter\}: \$\{x\.name/.test(editor), "accessible label, not a bare letter");
});

test("NVR/Displays/Amp are inline-editable (no Edit-mode form takeover); every sysbar form is gone", () => {
  // The sysbar config forms (camera + amp) are removed; all groups edit through inline child selectors.
  assert.ok(editor.includes("const showSysbar = false"), "camera NVR/Display form removed");
  assert.ok(!editor.includes("setNvrDone") && !editor.includes("setDispDone") && !editor.includes("setAmpDone"), "no NVR/Display/Amp Edit-mode toggle");
  assert.ok(!editor.includes('className="prop-sysbar"') && !editor.includes("prop-sys-done"), "no leftover sysbar form");
  assert.ok(editor.includes("function leadSelect(bi)") && editor.includes("setLeadEditId"), "inline child selector + one-at-a-time edit state");
  assert.ok(editor.includes("chooseNvr(e.target.value)") && editor.includes("setSlotDrive(bi.slot, e.target.value)") && editor.includes("setSlotDisplay(bi.slot, e.target.value)"), "selectors route to the canonical handlers");
});

test("the amp group follows the same inline grammar: amp selector + Rack add-on, Remove in the parent menu", () => {
  // Amp renders as a lead row always in soundMode; children carry refs + kind (amp recorder / rack add-on).
  assert.ok(/if \(soundMode\) \{[\s\S]*?\{ ref: ampItem, kind: "amp"/.test(editor), "amp recorder is an inline child");
  assert.ok(/rackItem \? \[\{ ref: rackItem, kind: "rack"/.test(editor), "Rack & Mount is an optional inline child");
  assert.ok(/bi\.kind === "amp"[\s\S]*?pickAmp\(e\.target\.value\)/.test(editor) && /bi\.kind === "rack"[\s\S]*?setRack\(e\.target\.value === "on"\)/.test(editor), "amp/rack selectors use the canonical handlers");
  assert.ok(editor.includes('{ label: "+ Add Rack & Mount", onClick: () => setRack(true) }'), "Rack add-on is a direct add (single option)");
  assert.ok(/lr\.key === "amp" \? \(ampItem \? \(\) => pickAmp\(""\)/.test(editor), "parent menu removes the whole amp group");
});

test("contextual add actions are capacity-aware and use component-specific wording", () => {
  assert.ok(editor.includes('label: "+ Add Hard Drive"') && editor.includes('label: "+ Add Display"'), "component-specific add labels");
  assert.ok(editor.includes("Add Component"), "camera + Sub-item renamed to + Add Component");
  assert.ok(!/>\s*Sub-item\s*</.test(editor), "no leftover + Sub-item label");
  // Capacity comes from the ONE canonical rule (slotsFor/NVR_SLOTS), not re-derived; full → the add is hidden.
  assert.ok(/nvrItem && hddSlots > 0 && nextFreeBay\(\) \? \{ label: "\+ Add Hard Drive", pick: "drive" \} : null/.test(editor), "Add Hard Drive gated by a free bay, hidden when full");
  assert.ok(!/bays used/.test(editor), "no bays-used note");
  assert.ok(editor.includes("displayItems.length < 4 ?"), "Add Display capped at 4");
  assert.ok(/for \(let n = 1; n <= hddSlots; n\+\+\) if \(!driveAt\(n\)\)/.test(editor), "free-bay search uses the canonical hddSlots capacity");
});

test("Add drive AND Add display open a CENTER-SCREEN picker (no assumed default); prices sync to the config", () => {
  // Both adds open the same modal picker, keyed by kind — no dropdown, no auto-add.
  assert.ok(editor.includes("setPick({ kind: lr.add.pick })"), "the add buttons open the center-screen picker");
  assert.ok(/pick\.kind === "drive"[\s\S]*?driveOptions\.map\(\(d\) => \([\s\S]*?addDrive\(d\.name\)/.test(editor), "drive picker lists sizes → addDrive");
  assert.ok(/displayOptions\.map\(\(x\) => \([\s\S]*?addDisplay\(x\.baseName\)/.test(editor) && editor.includes('addDisplay("__custom__")'), "display picker lets you choose the type (incl. Custom)");
  assert.ok(/function addDisplay\(baseName\)/.test(editor), "Add Display no longer auto-adds CX Provided — it takes the chosen type");
  // Prices come from the price book (service-pricing config), not the stale catalog base.
  assert.ok(/const driveOptions = useMemo\(\(\) => \{[\s\S]*?priceOf\(d\.name, book\)/.test(editor), "drive picker prices use the live price book");
  assert.ok(panel.includes(".pvx .prop-pickm{"), "the center-screen picker has styles");
  assert.ok(!panel.includes(".pvx .prop-pick{"), "the old anchored dropdown styles are gone");
});

test("an NVR downgrade that drops drives is confirmed, never silent (#7)", () => {
  assert.ok(/function chooseNvr\(name\)/.test(editor) && /filled\.length > slots/.test(editor) && /setNvrConflict\(/.test(editor), "downgrade raises a conflict instead of dropping");
  assert.ok(/applyNvr\(nvrConflict\.name\); setNvrConflict\(null\)/.test(editor), "confirming applies the switch");
  assert.ok(panel.includes(".pvx .prop-conflict{"), "the conflict dialog has styles");
});

test("camera component actions live in a ••• menu (Duplicate · Remove · Conditions), no Done; duplicateSub deep-copies with a fresh id below the source", () => {
  // The subRow (camera bundle component) drops its inline Done/Duplicate/Remove bar for the same ItemMenu
  // the top-level rows use. (The grouped NVR/Display/Amp children keep their own selector editor + bar.)
  const sr = editor.slice(editor.indexOf("const subRow ="), editor.indexOf("const subRow =") + 3000);
  assert.ok(!sr.includes('className="prop-sub2-bar"'), "subRow drops the inline Done/Dup/Del bar");
  assert.ok(/aria-label="Component actions"/.test(sr), "each component gets a ••• menu button");
  assert.ok(sr.includes("duplicateSub(parent.id, x.id)")
    && sr.includes("removeSub(parent.id, x.id)")
    && sr.includes("setSubCondition(parent.id, x.id"), "Duplicate · Remove · Conditions wired on the component menu");
  const fn = editor.slice(editor.indexOf("function duplicateSub"), editor.indexOf("function duplicateSub") + 420);
  assert.ok(/id: newItemId\(\)/.test(fn) && /splice\(idx \+ 1, 0,/.test(fn), "fresh id, inserted right after the source");
});

test("child badge + zebra are presentation-only: subordinate badge, neutral tint, hover still distinct", () => {
  assert.ok(panel.includes(".pvx .prop-sub2-badge{"), "child badge style exists");
  assert.ok(/prop-sub2-wrap\.alt>\.prop-sub2\{background:rgba\(17,20,24,\.022\)\}/.test(panel), "zebra is a very light NEUTRAL tint");
  // Hover must beat the zebra so interaction stays legible (owner rule 14).
  assert.ok(/button\.prop-sub2\.compact:hover\{background:rgba\(17,20,24,\.055\)\}/.test(panel), "hover is stronger than the zebra");
  // Child names wrap rather than truncate (no price pushed off-screen).
  assert.ok(/\.prop-sub2-name\{[^}]*white-space:normal/.test(panel), "child names wrap, not ellipsis");
  // Group boundary: extra spacing below an expanded group / infra lead, not a heavy border.
  assert.ok(/prop-block\.prop-open\{[^}]*margin-bottom:10px/.test(panel) && /\.prop-lead\{margin-bottom:8px\}/.test(panel), "group boundary via spacing");
});

test("infrastructure lead rows never take an endpoint number", () => {
  assert.ok(editor.includes('if (lineRole(it) === "endpoint") blockNumOf[it.id] = ++_epN;'));
  assert.ok(!/leadRows\.forEach[^\n]*blockNumOf/.test(editor));
});

test("embedded header strip no longer holds the eye, the AI bar, or + Option; the dock ••• is gone", () => {
  assert.ok(/prop-head-info">\{previewChip\}<\/div>/.test(builder), "strip = preview chip only (no eye, no + Option)");
  assert.ok(!/prop-head-info">[^<]*\{eye\}/.test(builder));
  assert.ok(!/<AiCommandBar/.test(builder), "the AI command bar is removed from the proposal top");
  assert.ok(!/prop-opt-add/.test(builder), "the + Option button is removed");
  assert.ok(panel.includes(".pvx .prop-head-info:empty{display:none}"), "empty strip collapses");
  // The dock's overflow menu (and its Views item) is gone; the open-count eye now lives only on the
  // standalone header, and the recordProposalView/onShowViews plumbing is still intact.
  assert.ok(!footer.includes("Views · {viewCount}") && !footer.includes('kind="more"'), "no ••• / Views in the dock");
  assert.ok(builder.includes("onShowViews") && builder.includes("const eye ="), "open-count eye + onShowViews plumbing intact");
});
