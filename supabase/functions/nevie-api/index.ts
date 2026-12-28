const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-premium-token",
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: cors });
const fail = (message: string, status = 400) => json({ error: message }, status);

const enc = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

async function signature(secret: string, value: string) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return enc(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))));
}

async function makeToken(secret: string) {
  const timestamp = String(Date.now());
  return (await signature(secret, "nevie-admin:" + timestamp)) + "." + timestamp;
}

async function hashCode(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map(x => x.toString(16).padStart(2, "0")).join("");
}
async function premiumTokenValid(token: string, secret: string) {
  const [sig, expiryText, nonce] = token.split(".");
  const expiry = Number(expiryText);
  if (!sig || !nonce || !Number.isFinite(expiry) || expiry <= Date.now()) return false;
  return sig === await signature(secret, "nevie-premium:" + expiryText + ":" + nonce);
}
async function isAdmin(req: Request, secret: string) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const [sig, timestamp] = token.split(".");
  const issued = Number(timestamp);
  if (!sig || !Number.isFinite(issued) || issued > Date.now() + 60000 || Date.now() - issued > 86400000) return false;
  return sig === await signature(secret, "nevie-admin:" + timestamp);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  const url = new URL(req.url);
  const segments = url.pathname.split("/").filter(Boolean);
  const functionIndex = segments.indexOf("nevie-api");
  const route = segments.slice(functionIndex >= 0 ? functionIndex + 1 : segments.length).join("/");
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const adminPin = Deno.env.get("ADMIN_PIN") || "";
  const sessionSecret = Deno.env.get("SESSION_SECRET") || "";

  if (!supabaseUrl || !serviceKey) return fail("Supabase server is not configured.", 503);
  const headers = {
    apikey: serviceKey,
    Authorization: "Bearer " + serviceKey,
    "Content-Type": "application/json",
  };

  async function db(path: string, init: RequestInit = {}) {
    return fetch(supabaseUrl + path, { ...init, headers: { ...headers, ...(init.headers || {}) } });
  }

  try {
    if (route === "health" && req.method === "GET") return json({ ok: true, service: "Nevie" });

    if (route === "login" && req.method === "POST") {
      if (!adminPin || !sessionSecret) return fail("Admin PIN is not configured.", 503);
      const body = await req.json();
      if (String(body.pin || "") !== adminPin) return fail("Неверный PIN-код.", 401);
      return json({ token: await makeToken(sessionSecret) });
    }

    if (route === "movies" && req.method === "GET") {
      const response = await db("/rest/v1/movies?select=*&order=created_at.desc");
      if (!response.ok) return fail(await response.text(), response.status);
      const rows = await response.json();
      const cleanUrl = (value: unknown) => {
        const input = String(value || "").trim();
        const match = input.match(/^\[.*?\]\((https?:\/\/[^\s)]+)\)$/);
        return match ? match[1] : input || null;
      };
      return json(rows.map((movie: any) => ({
        ...movie,
        video_url: movie.is_premium ? null : cleanUrl(movie.video_url),
        poster_url: cleanUrl(movie.poster_url),
      })));
    }

    if (route.startsWith("video/") && req.method === "GET") {
      const id = route.slice("video/".length);
      const lookup = await db("/rest/v1/movies?id=eq." + encodeURIComponent(id) + "&select=id,is_premium,video_key,video_url");
      if (!lookup.ok) return fail("Не удалось получить фильм.", lookup.status);
      const rows = await lookup.json();
      if (!rows.length) return fail("Фильм не найден.", 404);
      const movie = rows[0];
      if (movie.is_premium === true) {
        const token = req.headers.get("x-premium-token") || "";
        if (!sessionSecret || !await premiumTokenValid(token, sessionSecret)) {
          return fail("Для просмотра нужна подписка Nevie Premium.", 403);
        }
      }
      if (movie.video_key) {
        const signed = await db("/storage/v1/object/sign/nevie-videos/" + encodeURIComponent(movie.video_key), {
          method: "POST",
          body: JSON.stringify({ expiresIn: 3600 }),
        });
        const result = await signed.json();
        if (!signed.ok) return fail(result.message || "Не удалось открыть видео.", signed.status);
        const signedPath = String(result.signedURL || result.signedUrl || "");
        const signedUrl = signedPath.startsWith("http") ? signedPath : supabaseUrl + "/storage/v1" + (signedPath.startsWith("/") ? signedPath : "/" + signedPath);
        return json({ url: signedUrl });
      }
      const externalUrl = String(movie.video_url || "").trim();
      if (!externalUrl) return fail("Для этого фильма не указано видео.", 404);
      return json({ url: externalUrl });
    }

    if (route === "premium/redeem" && req.method === "POST") {
      if (!sessionSecret) return fail("Premium пока не настроен.", 503);
      const body = await req.json();
      const code = String(body.code || "").trim().toUpperCase();
      if (!/^NEVIE-[A-F0-9]{4}-[A-F0-9]{4}$/.test(code)) return fail("Проверь код и попробуй снова.", 400);
      const codeHash = await hashCode(code);
      const expiry = Date.now() + 30 * 24 * 60 * 60 * 1000;
      const redeemedAt = new Date().toISOString();
      const response = await db("/rest/v1/premium_codes?code_hash=eq." + codeHash + "&redeemed_at=is.null&select=code_hash", {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ redeemed_at: redeemedAt, expires_at: new Date(expiry).toISOString() }),
      });
      if (!response.ok) return fail("Не удалось проверить код.", response.status);
      const rows = await response.json();
      if (!rows.length) return fail("Код недействителен или уже использован.", 400);
      const expiryText = String(expiry);
      const nonce = enc(crypto.getRandomValues(new Uint8Array(12)));
      const sig = await signature(sessionSecret, "nevie-premium:" + expiryText + ":" + nonce);
      return json({ ok: true, token: sig + "." + expiryText + "." + nonce, expires_at: new Date(expiry).toISOString() });
    }

    if (route === "premium/status" && req.method === "GET") {
      const token = req.headers.get("x-premium-token") || "";
      return json({ active: !!sessionSecret && await premiumTokenValid(token, sessionSecret) });
    }

    if (!sessionSecret || !await isAdmin(req, sessionSecret)) {
      return fail("Сеанс администратора истёк. Войди снова.", 401);
    }

    if (route === "upload-url" && req.method === "POST") {
      const body = await req.json();
      const bucket = body.bucket === "nevie-posters" ? "nevie-posters" : "nevie-videos";
      const original = String(body.fileName || "video").split(/[\\/]/).pop() || "video";
      const safeName = original.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100);
      const key = crypto.randomUUID() + "-" + safeName;
      const response = await db("/storage/v1/object/upload/sign/" + bucket + "/" + encodeURIComponent(key), {
        method: "POST",
        body: JSON.stringify({ upsert: false }),
      });
      const result = await response.json();
      if (!response.ok) return fail(result.message || "Не удалось подготовить загрузку.", response.status);
      const signedPath = result.url || result.signedURL;
      const signedUrl = String(signedPath).startsWith("http")
        ? signedPath
        : supabaseUrl + "/storage/v1" + (String(signedPath).startsWith("/") ? signedPath : "/" + signedPath);
      return json({ key, bucket, signedUrl, token: result.token || null, publicUrl: bucket === "nevie-posters" ? supabaseUrl + "/storage/v1/object/public/" + bucket + "/" + encodeURIComponent(key) : null });
    }

    if (route === "movies" && req.method === "POST") {
      const body = await req.json();
      const title = String(body.title || "").trim();
      if (!title) return fail("Укажи название.");
      const age = String(body.age_rating || "0+");
      const kind = String(body.kind || "movie");
      if (!["0+","6+","12+","16+","18+"].includes(age)) return fail("Неверное возрастное ограничение.");
      if (!["movie","part","series"].includes(kind)) return fail("Неверный тип записи.");
      const record = {
        title,
        description: String(body.description || ""),
        age_rating: age,
        kind,
        collection: String(body.collection || "").trim(),
        season: Math.max(0, Number(body.season || 0)),
        episode: Math.max(0, Number(body.episode || 0)),
        video_key: body.video_key ? String(body.video_key) : null,
        video_url: String(body.video_url || "").trim() || null,
        poster_url: String(body.poster_url || "").trim() || null,
        is_premium: body.is_premium === true,
      };
      const response = await db("/rest/v1/movies?select=id", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(record),
      });
      const result = await response.json();
      if (!response.ok) return fail(result.message || "Не удалось сохранить фильм.", response.status);
      return json({ ok: true, id: result[0]?.id });
    }

    if (route.startsWith("movies/") && req.method === "PATCH") {
      const id = route.slice("movies/".length);
      const body = await req.json();
      const allowed = ["title","description","age_rating","kind","collection","season","episode","video_key","video_url","poster_url","is_premium"];
      const record: Record<string, unknown> = {};
      for (const key of allowed) if (Object.prototype.hasOwnProperty.call(body, key)) record[key] = body[key];
      if (record.title !== undefined && !String(record.title || "").trim()) return fail("Укажи название.");
      if (record.age_rating !== undefined && !["0+","6+","12+","16+","18+"].includes(String(record.age_rating))) return fail("Неверное возрастное ограничение.");
      if (record.kind !== undefined && !["movie","part","series"].includes(String(record.kind))) return fail("Неверный тип записи.");
      if (record.title !== undefined) record.title = String(record.title).trim();
      if (record.description !== undefined) record.description = String(record.description || "");
      if (record.collection !== undefined) record.collection = String(record.collection || "").trim();
      for (const key of ["video_url","poster_url","video_key"]) if (record[key] !== undefined) record[key] = String(record[key] || "").trim() || null;
      for (const key of ["season","episode"]) if (record[key] !== undefined) record[key] = Math.max(0, Number(record[key] || 0));
      const response = await db("/rest/v1/movies?id=eq." + encodeURIComponent(id), {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(record),
      });
      if (!response.ok) return fail("Не удалось сохранить изменения: " + await response.text(), response.status);
      const rows = await response.json();
      if (!rows.length) return fail("Запись не найдена.", 404);
      return json({ ok: true });
    }

    if (route.startsWith("movies/") && req.method === "DELETE") {
      const id = route.slice("movies/".length);
      const lookup = await db("/rest/v1/movies?id=eq." + encodeURIComponent(id) + "&select=video_key");
      const rows = await lookup.json();
      if (!lookup.ok) return fail("Не удалось найти фильм.", lookup.status);
      if (!rows.length) return fail("Запись не найдена.", 404);
      const remove = await db("/rest/v1/movies?id=eq." + encodeURIComponent(id), { method: "DELETE" });
      if (!remove.ok) return fail("Не удалось удалить запись.", remove.status);
      if (rows[0].video_key) {
        await db("/storage/v1/object/nevie-videos", {
          method: "DELETE",
          body: JSON.stringify({ prefixes: [rows[0].video_key] }),
        });
      }
      return json({ ok: true });
    }

    return fail("Маршрут не найден.", 404);
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Внутренняя ошибка сервера.", 500);
  }
});
