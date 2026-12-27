type Env = {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB?: any;
  VIDEOS?: any;
  ADMIN_PIN?: string;
  SESSION_SECRET?: string;
};

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Range",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, ETag"
};
const DAY = 24 * 60 * 60 * 1000;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
const base64 = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)));

async function sign(secret: string, value: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
}
async function createToken(env: Env): Promise<string> {
  const timestamp = String(Date.now());
  return base64(await sign(env.SESSION_SECRET!, "nevie-admin:" + timestamp)) + "." + timestamp;
}
async function authorized(request: Request, env: Env): Promise<boolean> {
  if (!env.SESSION_SECRET) return false;
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const parts = token.split(".");
  const signature = parts[0], timestamp = parts[1];
  const issued = Number(timestamp);
  if (!signature || !Number.isFinite(issued) || issued > Date.now() + 60000 || Date.now() - issued > DAY) return false;
  return signature === base64(await sign(env.SESSION_SECRET, "nevie-admin:" + timestamp));
}
function error(message: string, status = 500) {
  return json({ error: message }, status);
}
async function serveVideo(request: Request, env: Env, key: string): Promise<Response> {
  if (!env.VIDEOS) return error("Хранилище видео R2 ещё не подключено.", 503);
  const head = await env.VIDEOS.head(key);
  if (!head) return new Response("Not found", { status: 404, headers: CORS });
  const rangeHeader = request.headers.get("Range") || "";
  let range: { offset: number; length: number } | undefined;
  let status = 200;
  const match = new RegExp("^bytes=([0-9]*)-([0-9]*)$").exec(rangeHeader.trim());
  if (match) {
    let start = match[1] === "" ? null : Number(match[1]);
    let end = match[2] === "" ? null : Number(match[2]);
    if (start === null && end !== null) {
      const suffix = Math.min(end, head.size);
      start = head.size - suffix;
      end = head.size - 1;
    } else {
      start = start === null ? 0 : start;
      end = end === null ? head.size - 1 : end;
    }
    if (start < 0 || end < start || start >= head.size) {
      return new Response(null, {
        status: 416,
        headers: { ...CORS, "Content-Range": "bytes */" + head.size }
      });
    }
    end = Math.min(end, head.size - 1);
    range = { offset: start, length: end - start + 1 };
    status = 206;
  }
  const object = await env.VIDEOS.get(key, range ? { range } : {});
  if (!object) return new Response("Not found", { status: 404, headers: CORS });
  const headers = new Headers(CORS);
  object.writeHttpMetadata(headers);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Length", String(range ? range.length : object.size));
  headers.set("Cache-Control", "public, max-age=3600");
  if (object.httpEtag) headers.set("ETag", object.httpEtag);
  if (range) headers.set("Content-Range", "bytes " + range.offset + "-" + (range.offset + range.length - 1) + "/" + object.size);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/octet-stream");
  return new Response(object.body, { status, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    const path = url.pathname;
    if (!path.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }
    try {
      if (path === "/api/health" && request.method === "GET") {
        return json({ ok: true, service: "Nevie" });
      }
      if (path === "/api/login" && request.method === "POST") {
        if (!env.ADMIN_PIN || !env.SESSION_SECRET) {
          return error("Администратор ещё не настроен в Cloudflare Secrets.", 503);
        }
        const body = await request.json() as { pin?: string };
        if (String(body.pin || "") !== env.ADMIN_PIN) return error("Неверный PIN-код.", 401);
        return json({ token: await createToken(env) });
      }
      if (path === "/api/movies" && request.method === "GET") {
        if (!env.DB) return error("База данных D1 ещё не подключена к Worker.", 503);
        const result = await env.DB.prepare(
          "SELECT id, title, description, age_rating, kind, collection, season, episode, video_key, video_url, poster_url, created_at FROM movies ORDER BY created_at DESC"
        ).all();
        return json((result.results || []).map((movie: any) => ({
          ...movie,
          video_url: movie.video_url || (movie.video_key ? "/api/video/" + encodeURIComponent(movie.video_key) : null)
        })));
      }
      if (path.startsWith("/api/video/") && request.method === "GET") {
        return serveVideo(request, env, decodeURIComponent(path.slice("/api/video/".length)));
      }
      if (path === "/api/movies" && request.method === "POST") {
        if (!await authorized(request, env)) return error("Сеанс администратора истёк. Войди снова.", 401);
        if (!env.DB) return error("База данных D1 ещё не подключена к Worker.", 503);
        const form = await request.formData();
        const title = String(form.get("title") || "").trim();
        if (!title) return error("Укажи название.", 400);
        const age = String(form.get("age_rating") || "0+");
        if (!["0+", "6+", "12+", "16+", "18+"].includes(age)) return error("Неверное возрастное ограничение.", 400);
        const kind = String(form.get("kind") || "movie");
        if (!["movie", "part", "series"].includes(kind)) return error("Неверный тип записи.", 400);
        const video = form.get("video");
        let videoKey: string | null = null;
        if (video && typeof (video as File).arrayBuffer === "function" && (video as File).size > 0) {
          if (!env.VIDEOS) return error("Сначала подключи хранилище R2 для видео.", 503);
          const file = video as File;
          if (file.type && !file.type.startsWith("video/")) return error("Нужно выбрать видеофайл.", 400);
          videoKey = crypto.randomUUID() + "-" + String(file.name || "video").split(/[^a-zA-Z0-9._-]/).join("_");
          await env.VIDEOS.put(videoKey, await file.arrayBuffer(), {
            httpMetadata: { contentType: file.type || "application/octet-stream" }
          });
        }
        try {
          const result = await env.DB.prepare(
            "INSERT INTO movies (title, description, age_rating, kind, collection, season, episode, video_key, video_url, poster_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
          ).bind(
            title,
            String(form.get("description") || ""),
            age,
            kind,
            String(form.get("collection") || "").trim(),
            Math.max(0, Number(form.get("season") || 0)),
            Math.max(0, Number(form.get("episode") || 0)),
            videoKey,
            String(form.get("video_url") || "").trim(),
            String(form.get("poster_url") || "").trim(),
            Date.now()
          ).run();
          return json({ ok: true, id: result.meta.last_row_id });
        } catch (e) {
          if (videoKey && env.VIDEOS) await env.VIDEOS.delete(videoKey).catch(() => {});
          throw e;
        }
      }
      if (path.startsWith("/api/movies/") && request.method === "DELETE") {
        if (!await authorized(request, env)) return error("Сеанс администратора истёк. Войди снова.", 401);
        if (!env.DB) return error("База данных D1 ещё не подключена к Worker.", 503);
        const id = Number(path.slice("/api/movies/".length));
        if (!Number.isSafeInteger(id) || id <= 0) return error("Неверный номер записи.", 400);
        const row = await env.DB.prepare("SELECT video_key FROM movies WHERE id = ?").bind(id).first();
        if (!row) return error("Запись не найдена.", 404);
        await env.DB.prepare("DELETE FROM movies WHERE id = ?").bind(id).run();
        if (row.video_key && env.VIDEOS) await env.VIDEOS.delete(row.video_key).catch(() => {});
        return json({ ok: true });
      }
      return error("Маршрут не найден.", 404);
    } catch (e) {
      const message = e instanceof Error ? e.message : "Внутренняя ошибка сервера.";
      return error(message, 500);
    }
  }
};
