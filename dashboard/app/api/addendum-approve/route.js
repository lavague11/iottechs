import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { verifyAddendumToken, makeAccessToken, accessTtlFor } from "../../../lib/auth";
import { getJobByAccessId } from "../../../lib/db";

// Addendum approval MAGIC LINK (no PIN). The customer-approval email's "Approve" button points here with
// ?t=<signed token>. We verify the token (project + addendum + expiry), then grant exactly the same
// short-lived customer access the PIN gate would (iot_access cookie) and land them on the add-on with the
// signer open. They still sign — the token replaces the PIN, never the signature.
//
// It carries BOTH `view` and `open`. They name the same destination for two different surfaces: `view` is
// the customer portal's own overlay key, `open` is the staff deck's tool name. Sending one alone was the
// bug: the deck strips `open` from the URL on mount (it has already captured it in a ref), and the portal
// reads the LIVE query string — so an `open`-only link had its instruction erased before the portal could
// act on it, and the customer landed on the portal home with no idea what the email had sent them to do.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request) {
  const url = new URL(request.url);
  const token = url.searchParams.get("t") || "";
  const grant = await verifyAddendumToken(token);
  if (!grant || !getJobByAccessId(grant.accessId)) {
    return NextResponse.redirect(`${url.origin}/?addendum=link-expired`);
  }
  const jar = await cookies();
  jar.set("iot_access", await makeAccessToken(grant.accessId, "customer"), {
    httpOnly: true, sameSite: "lax", path: "/", maxAge: Math.ceil(accessTtlFor("customer") / 1000),
  });
  const id = encodeURIComponent(grant.addendumId);
  return NextResponse.redirect(`${url.origin}/project/${grant.accessId}?view=addendum&open=addendum&approve=${id}`);
}
