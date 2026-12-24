import { auth } from "@/auth";
import { linkWallet, walletByToken } from "@/lib/v2";
import { allowedReturn, FOUR_MINDS } from "@/lib/v2return";
import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const cookieName = "__Host-fourminds-link";
const validToken = /^w_[0-9a-f]{48}$/;

// Keep the wallet out of OAuth callback URLs. Auth.js and both provider
// callbacks remain on their existing first-party host.
export async function POST(request: Request) {
  if (request.headers.get("origin") !== FOUR_MINDS) return new Response(null, { status: 403 });
  const token = (await request.formData()).get("wallet");
  if (typeof token !== "string" || !validToken.test(token)) return new Response(null, { status: 400 });
  const guest = await walletByToken(token);
  if (!guest || guest.user_id) return new Response(null, { status: 403 });
  const url = new URL("/api/v2/link", request.url);
  const state = randomBytes(20).toString("hex");
  url.searchParams.set("return", FOUR_MINDS + "/");
  url.searchParams.set("state", state);
  const response = NextResponse.redirect(url, 303);
  response.cookies.set(cookieName, state + "." + token, {
    httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 900,
  });
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const back = allowedReturn(url.searchParams.get("return"));
  if (!back) return new Response("Return URL not allowed", { status: 400 });
  const standalone = back === FOUR_MINDS + "/";
  let token = url.searchParams.get("wallet");
  if (standalone) {
    const [state, guest] = (await cookies()).get(cookieName)?.value.split(".") ?? [];
    if (!state || state !== url.searchParams.get("state") || !guest || !validToken.test(guest)) {
      return Response.redirect(FOUR_MINDS + "/?signin=expired", 303);
    }
    token = guest;
  }
  const session = await auth().catch(() => null);
  const userId = session?.user?.id;
  if (!userId) {
    const signin = new URL("/api/auth/signin", url.origin);
    signin.searchParams.set("callbackUrl", url.toString());
    return Response.redirect(signin.toString(), 302);
  }
  const w = await linkWallet(token, userId);
  if (!standalone) return Response.redirect(`${back.split("#")[0]}#wallet=${w.token}`, 302);

  if (!validToken.test(w.token)) return new Response(null, { status: 500 });
  const nonce = randomBytes(16).toString("hex");
  const response = new NextResponse(`<!doctype html><title>Four Minds</title>
    <form method="post" action="${FOUR_MINDS}/api/four-minds-import">
    <input type="hidden" name="wallet" value="${w.token}"><button>Return to Four Minds</button></form>
    <script nonce="${nonce}">document.forms[0].submit()</script>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "origin",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action ${FOUR_MINDS}; script-src 'nonce-${nonce}'`,
    },
  });
  response.cookies.set(cookieName, "", { secure: true, path: "/", maxAge: 0 });
  return response;
}
