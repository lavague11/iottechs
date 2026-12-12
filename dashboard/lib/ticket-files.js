// Ticket attachments, the parts that are neither storage nor markup (docs/ticketing.md §8). Pure, so
// the upload route and the two threads share ONE list of what is allowed and ONE way to build a file's
// URL, rather than each keeping its own copy to drift.

// Images and PDF. Video is deliberately absent: the 30MB cap makes it mostly useless and video as a
// SQLite BLOB is a bad idea at any size — if it is ever wanted it goes to object storage, not `media`.
export const TICKET_FILE_MIMES = Object.freeze([
  "image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif", "application/pdf",
]);
export const TICKET_FILE_ACCEPT = "image/*,application/pdf";
export const MAX_FILES = 6;

export const allowedTicketFile = (mime) => TICKET_FILE_MIMES.includes(String(mime || "").toLowerCase());
export const isImage = (mime) => String(mime || "").startsWith("image/");

export function fileSize(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

// The GATED route, keyed by the attachment id, carrying the requester's grant when that is how they
// are reading the thread. Never /api/media/<id>, which serves by link alone.
export const fileUrl = (f, token) => `/api/ticket-file/${f.id}${token ? `?t=${encodeURIComponent(token)}` : ""}`;

// What a refusal says. A customer who just tried to send a video needs the way forward, not a shrug.
export const fileRefusal = (mime) =>
  String(mime || "").toLowerCase().startsWith("video/")
    ? "videos aren't supported — send a photo, or call us"
    : "only images and PDFs";
