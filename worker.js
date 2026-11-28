// Cloudflare Worker: يخدم الصفحة (public/index.html) + نقاط النهاية التي تحتاجها
//   /m.m3u8?url=   بروكسي قوائم HLS (يعيد كتابة الروابط الداخلية)
//   /m?url=        بروكسي خام للقطع (ts / mp4 / m4s ...) مع دعم Range
//   /api/ticker    إعدادات شريط الأخبار
//   /api/hit       عدّاد مشاهدات (لا يخزّن شيئاً)
//   /api/extract   يرجع نتيجة فارغة، فتعرض الصفحة الرابط مباشرة داخل الإطار
//   /page?url=     تحويل مباشر للصفحة المطلوبة

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36";
const TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 5;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    try {
      if (path === "/m.m3u8") return await proxy(request, url, env, true);
      if (path === "/m") return await proxy(request, url, env, url.searchParams.get("v") === "hls");
      if (path === "/api/ticker") return ticker(env);
      if (path === "/api/hit") return new Response(null, { status: 204, headers: CORS });
      if (path === "/api/extract") return jsonRes({ streams: [] });
      if (path === "/page") return pageRedirect(url);
    } catch (e) {
      return jsonRes({ error: String((e && e.message) || e) }, 502);
    }

    // الملفات الثابتة (index.html ...)
    return env.ASSETS.fetch(request);
  },
};

// ---------- الصلاحيات ----------
function authorized(target, sig, env) {
  const allow = (env.ALLOW_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const hasKey = !!env.SIG_KEY;
  if (!hasKey && !allow.length) return true; // غير مُهيّأ: مفتوح (استخدام شخصي فقط)
  if (hasKey && sig && safeEqual(sig, env.SIG_KEY)) return true;
  const h = target.hostname.toLowerCase();
  return allow.some((a) => h === a || h.endsWith("." + a));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ---------- البروكسي ----------
async function proxy(request, url, env, asPlaylist) {
  const raw = url.searchParams.get("url");
  const sig = url.searchParams.get("sig") || "";
  if (!raw) return jsonRes({ error: "Missing url" }, 400);

  let target;
  try { target = new URL(raw); } catch { return jsonRes({ error: "Invalid URL" }, 400); }

  const bad = checkTarget(target, url.hostname);
  if (bad) return jsonRes({ error: bad }, 403);
  if (!authorized(target, sig, env)) return jsonRes({ error: "Unauthorized" }, 401);

  const headers = new Headers({ "User-Agent": UA, Accept: "*/*" });
  const range = request.headers.get("Range");
  if (range) headers.set("Range", range);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res, finalURL;
  try {
    ({ res, finalURL } = await guardedFetch(target.toString(), headers, ctrl.signal, url.hostname, env, sig));
  } catch (e) {
    const timedOut = e && e.name === "AbortError";
    return jsonRes({ error: timedOut ? "Upstream timeout" : String((e && e.message) || e) }, timedOut ? 504 : 502);
  } finally {
    clearTimeout(timer); // بعد وصول الرؤوس لا نقطع البث
  }

  if (res instanceof Response && res.__blocked) return res;

  const ct = res.headers.get("content-type") || "";
  const looksM3u8 = /mpegurl/i.test(ct) || /\.m3u8?(\?|$)/i.test(finalURL);

  if (asPlaylist && res.ok && (looksM3u8 || /text|octet/i.test(ct) || !ct)) {
    const buf = await res.arrayBuffer();
    const text = new TextDecoder().decode(buf).replace(/^\uFEFF/, "");
    if (text.trimStart().startsWith("#EXTM3U")) {
      const out = rewritePlaylist(text, finalURL, sig);
      return new Response(out, {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Cache-Control": "no-store",
          ...CORS,
        },
      });
    }
    // ليست قائمة HLS: نعيد البايتات كما هي
    return new Response(buf, { status: res.status, headers: passHeaders(res) });
  }

  return new Response(res.body, { status: res.status, headers: passHeaders(res) });
}

function passHeaders(res) {
  const h = new Headers(CORS);
  for (const k of ["content-type", "content-length", "content-range", "accept-ranges"]) {
    const v = res.headers.get(k);
    if (v) h.set(k, v);
  }
  h.set("Cache-Control", "no-store");
  return h;
}

async function guardedFetch(start, headers, signal, selfHost, env, sig) {
  let current = start;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const res = await fetch(current, { method: "GET", headers, redirect: "manual", signal });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel().catch(() => {});
      const next = new URL(loc, current);
      const bad = checkTarget(next, selfHost);
      if (bad) {
        const r = jsonRes({ error: "Blocked redirect: " + bad }, 403);
        r.__blocked = true;
        return { res: r, finalURL: current };
      }
      // وجهة جديدة غير مسموحة بالمرور؟
      if (!authorized(next, sig, env)) {
        const r = jsonRes({ error: "Unauthorized redirect target" }, 401);
        r.__blocked = true;
        return { res: r, finalURL: current };
      }
      current = next.toString();
      continue;
    }
    return { res, finalURL: current };
  }
  throw new Error("Too many redirects");
}

function rewritePlaylist(text, base, sig) {
  const sg = sig ? "&sig=" + encodeURIComponent(sig) : "";
  const hls = (u) => "/m.m3u8?url=" + encodeURIComponent(new URL(u, base).toString()) + sg;
  const rawP = (u) => "/m?url=" + encodeURIComponent(new URL(u, base).toString()) + sg;
  const isPl = (u) => /\.m3u8?(\?|$)/i.test(u);

  const lines = text.split(/\r?\n/);
  let nextIsVariant = false;
  return lines
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith("#")) {
        if (t.startsWith("#EXT-X-STREAM-INF") || t.startsWith("#EXT-X-I-FRAME-STREAM-INF")) {
          nextIsVariant = t.startsWith("#EXT-X-STREAM-INF");
        }
        return line.replace(/URI="([^"]+)"/g, (m, u) => {
          const isMedia = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF)/.test(t);
          try {
            return 'URI="' + (isMedia || isPl(u) ? hls(u) : rawP(u)) + '"';
          } catch {
            return m;
          }
        });
      }
      try {
        const out = nextIsVariant || isPl(t) ? hls(t) : rawP(t);
        nextIsVariant = false;
        return out;
      } catch {
        return line;
      }
    })
    .join("\n");
}

// ---------- أخرى ----------
function ticker(env) {
  let cfg = { first: 8, every: 5, stay: 30, messages: [] };
  if (env.TICKER_JSON) {
    try { cfg = { ...cfg, ...JSON.parse(env.TICKER_JSON) }; } catch {}
  }
  return jsonRes(cfg);
}

function pageRedirect(url) {
  try {
    const t = new URL(url.searchParams.get("url") || "");
    if (t.protocol !== "http:" && t.protocol !== "https:") throw 0;
    return Response.redirect(t.toString(), 302);
  } catch {
    return jsonRes({ error: "Invalid url" }, 400);
  }
}

function checkTarget(u, selfHost) {
  if (u.protocol !== "http:" && u.protocol !== "https:") return "Only HTTP and HTTPS are allowed";
  if (u.hostname === selfHost) return "Blocked host (self)";
  if (isBlockedHost(u.hostname)) return "Blocked host";
  return null;
}

function isBlockedHost(host) {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h.startsWith("[")) {
    const v6 = h.slice(1, -1);
    if (v6 === "::1" || v6 === "::" || /^f[cd]/.test(v6) || v6.startsWith("fe80") || v6.startsWith("::ffff:")) return true;
    return false;
  }
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const a = +m[1], b = +m[2];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=UTF-8", "Cache-Control": "no-store", ...CORS },
  });
}
