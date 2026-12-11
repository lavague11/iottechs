// THE DOWNLOAD SAYS WHAT THE PROPOSAL SAYS.
//
// The PDF and the customer's on-screen proposal each carried their own copy of the payment-schedule
// mapping, and they had drifted the worst possible way: the PDF turned "to begin" into a CALENDAR DATE
// derived from the send date (sent_at + 0 days) and "at midpoint" into sent_at + 14 days — so a customer
// signed a contract committing them to dates that appeared nowhere on the proposal they approved, and the
// midpoint date was invented outright. The customer view's copy was dead code: it computed the same labels
// and rendered none of them, while the page showed the bare milestone words.
//
// Now lib/proposal.js paymentScheduleView is the ONE presenter for both, a milestone states the trigger
// the proposal actually agreed, and a date appears only where the office CHOSE one. The payment methods
// and the price-validity line moved to lib/proposal-terms.js, beside the contract language, because the
// methods line existed in the document only — the page never told the customer how to pay.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { downloadProposalPdf } from "../lib/proposal-pdf.js";
import { paymentTrigger, paymentPhaseLabel, paymentScheduleView, optionTotals, isEmptyRow, customerItems,
  orderServiceItems, baseRowBand, lineRole, surveyToImport, cameraBaselineItems, ensureNvrSetup } from "../lib/proposal.js";
import { PAYMENT_METHODS, PAYMENT_METHODS_LINE, PROPOSAL_FINEPRINT } from "../lib/proposal-terms.js";

const DATE_RE = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+\d{1,2},?\s+20\d\d\b/;

function proposal(payload = {}, over = {}) {
  return {
    id: 7, version: 1, tax_rate: 0, deposit_pct: 50,
    created_at: "2026-09-27 10:00:00", sent_at: "2026-10-01 09:00:00", created_by_name: "Ahmed",
    ...over,
    payload: {
      options: [{ id: "A", name: "Premium", services: [{ key: "camera", label: "Security Cameras",
        items: [{ id: "a", name: "Front Camera", qty: 1, price: 600 }, { id: "b", name: "Rear Camera", qty: 1, price: 750 }] }] }],
      payment_plan: "50_50", discount: { type: "flat", value: 0 }, pcp_credit: 0,
      ...payload,
    },
  };
}
function render(p) {
  const trace = [];
  downloadProposalPdf(p, { customerName: "Test Client", customerAddress: "1 Main St", __trace: trace, __return: true });
  return trace.map((t) => t.text);
}
// The payment block's timing line is "<pct> · <trigger>"; grab those rows only.
const timingLines = (texts) => texts.filter((t) => /^\d/.test(t) && t.includes("%") && t.includes("·"));

// ---- the schedule presenter -------------------------------------------------------------------------

test("a milestone states its trigger, and a date only where the office chose one", () => {
  assert.equal(paymentTrigger("to begin"), "Before we begin");
  assert.equal(paymentTrigger("before we begin"), "Before we begin");
  assert.equal(paymentTrigger("at midpoint"), "At project midpoint");
  assert.equal(paymentTrigger("upon completion"), "Upon completion");
  assert.equal(paymentTrigger("by Oct 15, 2026"), "Oct 15, 2026", "a chosen pay-in-full date passes through");
  assert.equal(paymentTrigger("Nov 3, 2026"), "Nov 3, 2026", "a custom dated row reads as its own date");
  assert.equal(paymentTrigger(""), "Before we begin");
  assert.equal(paymentTrigger(undefined), "Before we begin");
  // Nothing here can produce a date out of thin air.
  for (const w of ["to begin", "at midpoint", "upon completion", "", null]) {
    assert.ok(!DATE_RE.test(paymentTrigger(w)), `${w} invented a date`);
  }
});

test("the phase word: one payment is just Payment; otherwise Deposit / Progress / Final", () => {
  assert.equal(paymentPhaseLabel("upon completion", 0, 1), "Payment");
  assert.deepEqual(["to begin", "upon completion"].map((w, i) => paymentPhaseLabel(w, i, 2)), ["Deposit", "Final"]);
  assert.deepEqual(["to begin", "at midpoint", "upon completion"].map((w, i) => paymentPhaseLabel(w, i, 3)),
    ["Deposit", "Progress", "Final"]);
});

test("the schedule's amounts sum EXACTLY to the grand total, at every plan", () => {
  for (const plan of ["100", "100_end", "50_50", "50_30_20"]) {
    const p = proposal({ payment_plan: plan });
    const t = optionTotals(p.payload.options[0], p.tax_rate, p.payload.discount, p.deposit_pct, p.payload.pcp_credit);
    const rows = paymentScheduleView(plan, null, t.grand, null);
    const sum = Math.round(rows.reduce((s, r) => s + (+r.amount || 0), 0) * 100) / 100;
    assert.equal(sum, t.grand, `${plan} milestones sum to the total`);
    rows.forEach((r) => { assert.ok(r.phase && r.trigger, `${plan} row is renderable`); });
  }
  // The classic rounding case: 50/50 of an odd total must not print the same cent twice and lose one.
  const odd = paymentScheduleView("50_50", null, 2649.55, null);
  assert.equal(odd[0].amount + odd[1].amount, 2649.55);
});

// ---- what the PDF actually prints -------------------------------------------------------------------

test("the PDF payment block states the triggers, with no date the proposal never gave", () => {
  const texts = render(proposal({ payment_plan: "50_50" }));
  const lines = timingLines(texts);
  assert.deepEqual(lines, ["50% · Before we begin", "50% · Upon completion"]);
  lines.forEach((l) => assert.ok(!DATE_RE.test(l), `the PDF invented a date: ${l}`));
  // The phase words still anchor the rows.
  assert.ok(texts.includes("DEPOSIT") && texts.includes("FINAL"));
});

test("a three-phase plan says At project midpoint, not a fortnight after the send date", () => {
  const lines = timingLines(render(proposal({ payment_plan: "50_30_20" })));
  assert.deepEqual(lines, ["50% · Before we begin", "30% · At project midpoint", "20% · Upon completion"]);
});

test("a pay-in-full date the office CHOSE is printed, as a date", () => {
  const lines = timingLines(render(proposal({ payment_plan: "100", full_date: "2026-10-15" })));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^100% · Due Oct 15, 2026$/);
});

test("a custom plan prints each installment's own date", () => {
  const lines = timingLines(render(proposal({ payment_plan: "custom",
    custom_plan: { rows: [{ pct: 40, when: "date", due: "2026-10-05" }, { pct: 60, when: "completion" }] } })));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^40% · Due Oct 5 '26$/);   // fmtDueShort's compact form
  assert.match(lines[1], /^60% · Upon completion$/);
});

test("the methods and validity lines are printed from proposal-terms, not re-typed", () => {
  const texts = render(proposal());
  assert.ok(texts.includes(PAYMENT_METHODS_LINE), "the methods line as the one constant defines it");
  assert.ok(texts.includes(PROPOSAL_FINEPRINT), "and the validity line");
  // The constant is built from the method list, so the document can never name a method the list lacks.
  PAYMENT_METHODS.filter((m) => m !== "Zelle").forEach((m) => assert.ok(PAYMENT_METHODS_LINE.includes(m), m));
  assert.match(PAYMENT_METHODS_LINE, /^Zelle preferred/);
});

test("neither the PDF nor the customer view keeps its own copy of the mapping", () => {
  const pdf = readFileSync(new URL("../lib/proposal-pdf.js", import.meta.url), "utf8");
  const cv = readFileSync(new URL("../app/project/[accessId]/proposal-customer-view.jsx", import.meta.url), "utf8");
  for (const [name, src] of [["pdf", pdf], ["customer view", cv]]) {
    assert.match(src, /paymentScheduleView\(/, `${name} uses the shared presenter`);
    assert.ok(!/dueOn\s*\(/.test(src), `${name} no longer derives a due date from the send date`);
    assert.ok(!/const (dueFor|phaseFor|payWhen|payPhase)\b/.test(src), `${name} keeps no local label mapping`);
  }
  // And the two literals that used to live in each surface now have exactly one home.
  assert.ok(!/Zelle preferred/.test(pdf) && !/Zelle preferred/.test(cv), "methods line is not re-typed");
  assert.ok(!/Proposal valid 7 days/.test(pdf) && !/Proposal valid 7 days/.test(cv), "validity line is not re-typed");
  assert.match(cv, /PAYMENT_METHODS_LINE/, "the page now tells the customer how to pay, like the document");
});

// ---- the row list the document prints ----------------------------------------------------------------

test("an unnamed, componentless, $0 leftover is not a customer row anywhere", () => {
  assert.equal(isEmptyRow({ name: "", qty: 1, price: 0 }), true);
  assert.equal(isEmptyRow({ name: "   ", qty: 1, price: 0 }), true);
  // Anything that carries a name, a price or parts is real and stays.
  assert.equal(isEmptyRow({ name: "", qty: 1, price: 50 }), false, "$50 with no name is a FINDING, not a row to hide");
  assert.equal(isEmptyRow({ name: "ISP", qty: 1, price: 0 }), false);
  assert.equal(isEmptyRow({ name: "", qty: 1, price: 0, sub: [{ name: "Camera", qty: 1, price: 70 }] }), false);
  // A waived line reads $0 but is a deliberate comp shown at its struck value.
  assert.equal(isEmptyRow({ name: "", qty: 1, price: 150, waived: true }), false);

  const svc = { key: "camera", items: [{ id: "a", name: "Camera", qty: 1, price: 350 }, { id: "b", name: "", qty: 1, price: 0 }] };
  assert.deepEqual(customerItems(svc).map((it) => it.id), ["a"]);
});

test("the PDF prints the customer row list, and dropping a leftover moves no total", () => {
  const withLeftover = proposal();
  withLeftover.payload.options[0].services[0].items.push({ id: "x", name: "", qty: 1, price: 0 });
  const t = optionTotals(withLeftover.payload.options[0], 0, { type: "flat", value: 0 }, 50, 0);
  assert.equal(t.grand, 1350, "the leftover was worth nothing, so the total is unchanged");

  const texts = render(withLeftover);
  assert.ok(texts.includes("Front Camera") && texts.includes("Rear Camera"), "the real rows print");
  assert.ok(texts.includes("$1,350.00"), "and the grand total is intact");
  // A row with a blank description and a price column beside it is what used to print.
  const blankDesc = texts.filter((x) => x === "");
  assert.deepEqual(blankDesc, [], "nothing prints an empty description");
});

test("a service left with nothing a customer should see prints no band at all", () => {
  const p = proposal();
  p.payload.options[0].services.push({ key: "wiring", label: "Wiring / Low-Voltage", items: [{ id: "z", name: "", qty: 1, price: 0 }] });
  const texts = render(p);
  assert.ok(!texts.includes("WIRING / LOW-VOLTAGE"), "no empty shell for a service with only leftovers");
  assert.ok(texts.includes("SECURITY CAMERAS"), "the real service still bands");
});

// ---- the head end is the base of the quote, so it reads first ---------------------------------------
// The builder always showed it that way: its grouped NVR and Displays rows render ABOVE the item list.
// The customer's proposal and the PDF did not, because surveyToImport appends the recorder AFTER the
// camera locations and the displays after that — so the document listed the base of the system at the
// BOTTOM, under every camera. One canonical order (lib/proposal.js orderServiceItems) now applies to the
// stored array and to both customer surfaces.

test("the head end sorts to the top, in bay order, and the rest keeps its order", () => {
  const svc = { key: "camera", items: [
    { id: "c1", name: "Front Camera", qty: 1, price: 0, sub: [{ name: "Camera", qty: 1, price: 70 }] },
    { id: "p2", name: "Monitor + Mount", qty: 1, price: 200, displaySlot: 2 },
    { id: "d2", name: "8TB Storage Drive", qty: 1, price: 220, slot: 2 },
    { id: "c2", name: "Rear Camera", qty: 1, price: 0, sub: [{ name: "Camera", qty: 1, price: 70 }] },
    { id: "n", name: "NVR (16-Channel)", qty: 1, price: 300 },
    { id: "d1", name: "4TB Storage Drive", qty: 1, price: 120, slot: 1 },
    { id: "s", name: "NVR Setup", qty: 1, price: 85, nvrSetup: true },
    { id: "p1", name: "Customer Provided", qty: 1, price: 0, displaySlot: 1 },
    { id: "poe", name: "PoE Switch", qty: 1, price: 140 },
  ] };
  assert.deepEqual(orderServiceItems(svc).map((it) => it.id),
    ["n", "d1", "d2", "s", "p1", "p2", "c1", "c2", "poe"],
    "recorder → drives by bay → setup → displays by bay → then the original order");
  // Stable: nothing outside the head end moves relative to anything else.
  assert.deepEqual(orderServiceItems(svc).filter((it) => baseRowBand(it) === 4).map((it) => it.id), ["c1", "c2", "poe"]);
  // Idempotent.
  const once = orderServiceItems(svc);
  assert.deepEqual(orderServiceItems({ ...svc, items: once }).map((it) => it.id), once.map((it) => it.id));
  // Only the camera service has a head end; every other service is left exactly as the office arranged it.
  const sound = { key: "sound", items: [{ id: "s1", name: "Ceiling Speaker" }, { id: "a", name: "Amplifier (4-Zone)", ampSlot: 1 }] };
  assert.equal(orderServiceItems(sound), sound.items, "same ref, untouched");
});

test("putting the head end first never renumbers a camera", () => {
  const svc = { key: "camera", items: [
    { id: "c1", name: "Front Camera", qty: 1, price: 0, sub: [{ name: "Camera", qty: 1, price: 70 }] },
    { id: "n", name: "NVR (16-Channel)", qty: 1, price: 300 },
    { id: "d1", name: "4TB Storage Drive", qty: 1, price: 120, slot: 1 },
    { id: "p1", name: "Customer Provided", qty: 1, price: 0, displaySlot: 1 },
    { id: "c2", name: "Rear Camera", qty: 1, price: 0, sub: [{ name: "Camera", qty: 1, price: 70 }] },
  ] };
  const endpoints = customerItems(svc).filter((it) => lineRole(it) === "endpoint").map((it) => it.id);
  assert.deepEqual(endpoints, ["c1", "c2"], "two cameras, numbered 1 and 2, with four head-end rows above them");
});

test("a fresh camera service is already in the canonical order — nothing churns", () => {
  const svc = { key: "camera", items: ensureNvrSetup(cameraBaselineItems()) };
  assert.deepEqual(svc.items.map((it) => it.name), orderServiceItems(svc).map((it) => it.name));
  assert.deepEqual(svc.items.map((it) => it.name),
    ["NVR (8-Channel)", "4TB Storage Drive", "NVR Setup", "Customer Provided"]);
});

test("a survey import STORES the head end first, not just renders it that way", () => {
  const svc = surveyToImport({ floors: [{ markers: [
    { kind: "cam", name: "A", mode: "in" }, { kind: "cam", name: "B", mode: "in" },
    { kind: "nvr", name: "Rack" }, { kind: "disp", name: "TV" }, { kind: "poe", name: "Closet" },
  ] }] }).find((g) => g.key === "camera");
  const names = svc.items.map((it) => it.name);
  assert.deepEqual(names.slice(0, 4),
    ["NVR (8-Channel)", "4TB Storage Drive", "NVR Setup", "Customer Provided"],
    "the whole head end, in the same order the manual baseline builds it — the recorder used to land " +
    "after both cameras and the display bay last of all");
  assert.ok(/Camera/.test(names[4]) && /Camera/.test(names[5]));
});

test("the PDF prints the head end above the camera locations", () => {
  const p = proposal();
  p.payload.options[0].services[0].items = [
    { id: "c1", name: "Front Camera", qty: 1, price: 600 },
    { id: "p1", name: "Monitor + Mount", qty: 1, price: 200, displaySlot: 1 },
    { id: "n", name: "NVR (16-Channel)", qty: 1, price: 300 },
    { id: "d1", name: "4TB Storage Drive", qty: 1, price: 120, slot: 1 },
  ];
  const texts = render(p);
  const at = (needle) => texts.findIndex((t) => t.includes(needle));
  assert.ok(at("Nvr (16-Channel)") >= 0 || at("NVR (16-Channel)") >= 0, "the recorder prints");
  const nvr = Math.max(at("Nvr (16-Channel)"), at("NVR (16-Channel)"));
  assert.ok(nvr < at("Front Camera"), "recorder above the camera");
  assert.ok(Math.max(at("4Tb Storage Drive"), at("4TB Storage Drive")) < at("Front Camera"), "drive above the camera");
  assert.ok(Math.max(at("Monitor + Mount")) < at("Front Camera"), "display above the camera");
});

test("the builder stores the order too: a merge and a drag both keep the head end on top", () => {
  const builder = readFileSync(new URL("../app/project/[accessId]/proposal-builder.jsx", import.meta.url), "utf8");
  const editor = readFileSync(new URL("../app/project/[accessId]/proposal-items-editor.jsx", import.meta.url), "utf8");
  assert.match(builder, /ex\.items = orderServiceItems\(\{ \.\.\.ex, items: ensureOneRecorder\(/, "merge re-sorts");
  assert.match(editor, /patchItems\(orderServiceItems\(\{ \.\.\.svc, items: \[\.\.\.svc\.items\.filter\(inSysbar\), \.\.\.vis\] \}\)\)/,
    "a drag re-sorts instead of appending the grouped rows at the end");
  assert.ok(!/patchItems\(\[\.\.\.vis, \.\.\.svc\.items\.filter\(inSysbar\)\]\)/.test(editor),
    "the old concatenation buried the recorder under every camera in the stored order");
});
