// The private Worker's gate: only a current token signed by the team's key, for this application, gets through.
import { webcrypto as c } from "node:crypto";
const worker = (await import(process.argv[2])).default;
const kp = await c.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const other = await c.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const jwk = { ...(await c.subtle.exportKey("jwk", kp.publicKey)), kid: "k1" };
globalThis.fetch = async (u) => { if (!String(u).startsWith("https://team.cloudflareaccess.com/cdn-cgi/access/certs")) throw new Error("unexpected " + u); return new Response(JSON.stringify({ keys: [jwk] })); };
const b64 = (x) => Buffer.from(typeof x === "string" ? x : new Uint8Array(x)).toString("base64url");
async function token(claims, key = kp.privateKey, head = { alg: "RS256", kid: "k1" }) {
  const body = b64(JSON.stringify(head)) + "." + b64(JSON.stringify(claims));
  return body + "." + b64(await c.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body)));
}
const now = Math.floor(Date.now() / 1000);
const good = { aud: ["AUD"], iss: "https://team.cloudflareaccess.com", exp: now + 600, email: "a@example.com" };
const env = { ACCESS_TEAM: "team", ACCESS_AUD: "AUD", ASSETS: { fetch: async () => new Response("PAGE") }, DATA: {} };
const call = async (tok, e = env) => (await worker.fetch(new Request("https://x/", { headers: tok ? { "Cf-Access-Jwt-Assertion": tok } : {} }), e, {})).status;
const cases = [
  ["valid token", await call(await token(good)), 200],
  ["no token", await call(null), 403],
  ["garbage", await call("a.b.c"), 403],
  ["expired", await call(await token({ ...good, exp: now - 5 })), 403],
  ["other application", await call(await token({ ...good, aud: ["OTHER"] })), 403],
  ["other team", await call(await token({ ...good, iss: "https://evil.cloudflareaccess.com" })), 403],
  ["signed by another key", await call(await token(good, other.privateKey)), 403],
  ["alg none", await call(b64(JSON.stringify({ alg: "none", kid: "k1" })) + "." + b64(JSON.stringify(good)) + "."), 403],
  ["tampered claims", await call((await token(good)).replace(/\.[^.]+\./, "." + b64(JSON.stringify({ ...good, email: "b@x" })) + ".")), 403],
  ["settings unset", await call(await token(good), { ...env, ACCESS_AUD: "" }), 503],
];
let bad = 0;
for (const [n, got, want] of cases) { if (got !== want) bad++; console.log(got === want ? "ok  " : "FAIL", n, got); }
process.exit(bad ? 1 : 0);
