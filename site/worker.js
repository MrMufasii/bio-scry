// The public site's Worker. The site's files are static assets (see wrangler.jsonc);
// this code runs only for /data/*, the reference databases, which are too large for
// static assets and live in an R2 bucket.
//
// A file over the upload tool's size limit is stored in parts (<key>.part-0000, ...;
// tools/web/upload-data.sh) and sent here as one stream, so the app sees one file.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/data/")) return env.ASSETS.fetch(request);
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    const key = decodeURIComponent(url.pathname.slice("/data/".length));
    const headers = new Headers({
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=3600",
      "Content-Type": key.endsWith(".json") ? "application/json" : "application/octet-stream",
    });
    const head = request.method === "HEAD";

    const whole = head ? await env.DATA.head(key) : await env.DATA.get(key);
    if (whole) {
      headers.set("Content-Length", String(whole.size));
      headers.set("ETag", whole.httpEtag);
      return new Response(head ? null : whole.body, { headers });
    }

    const parts = [];
    let cursor;
    do {
      const page = await env.DATA.list({ prefix: key + ".part-", cursor });
      parts.push(...page.objects);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    if (!parts.length) return new Response("Not found", { status: 404, headers: { "Cross-Origin-Resource-Policy": "same-origin" } });
    parts.sort((a, b) => (a.key < b.key ? -1 : 1));
    headers.set("Content-Length", String(parts.reduce((s, p) => s + p.size, 0)));
    if (head) return new Response(null, { headers });

    const { readable, writable } = new FixedLengthStream(Number(headers.get("Content-Length")));
    const pump = (async () => {
      for (const p of parts) {
        const obj = await env.DATA.get(p.key);
        if (!obj) throw new Error("missing part " + p.key);
        await obj.body.pipeTo(writable, { preventClose: true });
      }
      await writable.close();
    })();
    pump.catch(() => writable.abort().catch(() => {}));
    return new Response(readable, { headers });
  },
};
