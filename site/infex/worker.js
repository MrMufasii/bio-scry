// The private site's Worker (Infex Bioinformatics): the public site's Worker behind a
// check that the visitor signed in through Cloudflare Access.
//
// Access sits in front of the address and sends every request it lets through with a
// signed token (the Cf-Access-Jwt-Assertion header). The token is checked here as well,
// so the site stays closed if the Access application is ever removed, misconfigured or
// bypassed through another address (workers.dev): no valid token, no page.
//
// Settings (wrangler.jsonc "vars"):
//   ACCESS_TEAM  the Zero Trust team name: <team>.cloudflareaccess.com
//   ACCESS_AUD   the Access application's audience tag
// With either one unset every request is refused.
import site from "../worker.js";

const HEADERS = { "Cross-Origin-Resource-Policy": "same-origin", "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" };
const refuse = (status, text) => new Response(text, { status, headers: HEADERS });

let keys = null; // { at, byKid: Map<kid, CryptoKey> }
async function signingKeys(team, refresh = false) {
  if (keys && !refresh && Date.now() - keys.at < 3600e3) return keys.byKid;
  const res = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error("Access keys: " + res.status);
  const byKid = new Map();
  for (const jwk of (await res.json()).keys || []) {
    byKid.set(jwk.kid, await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  keys = { at: Date.now(), byKid };
  return byKid;
}

const fromB64Url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const json = (s) => JSON.parse(new TextDecoder().decode(fromB64Url(s)));

/** True if `token` is a current Access token for this application. */
async function signedIn(token, team, aud) {
  const parts = (token || "").split(".");
  if (parts.length !== 3) return false;
  let head, claims;
  try { head = json(parts[0]); claims = json(parts[1]); } catch { return false; }
  if (head.alg !== "RS256") return false;
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const now = Date.now() / 1000;
  if (!auds.includes(aud) || claims.iss !== `https://${team}.cloudflareaccess.com`) return false;
  if (!(claims.exp > now) || (claims.nbf && claims.nbf > now + 60)) return false;
  let key = (await signingKeys(team)).get(head.kid);
  if (!key) key = (await signingKeys(team, true)).get(head.kid); // (Access rotates its keys)
  if (!key) return false;
  return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromB64Url(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
}

export default {
  async fetch(request, env, ctx) {
    const team = env.ACCESS_TEAM, aud = env.ACCESS_AUD;
    if (!team || !aud) return refuse(503, "This site is not open yet.");
    let ok = false;
    try { ok = await signedIn(request.headers.get("Cf-Access-Jwt-Assertion"), team, aud); }
    catch { return refuse(503, "Sign-in could not be checked. Try again in a moment."); }
    if (!ok) return refuse(403, "Sign in to use this site.");
    return site.fetch(request, env, ctx);
  },
};
