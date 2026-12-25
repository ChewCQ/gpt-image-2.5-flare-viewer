const MAX_BODY_BYTES = 16384;
const MAX_HISTORY_PER_KEY = 100;
const KEY_HASH_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Key-Hash",
  "Access-Control-Max-Age": "86400",
};

function jsonResponse(payload, status = 200) {
  return Response.json(payload, { status, headers: CORS_HEADERS });
}

async function readLimitedJson(request) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new HttpError(413, "Payload too large");
  }
  if (!request.body) {
    throw new HttpError(400, "Missing request body");
  }

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new HttpError(413, "Payload too large");
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder().decode(merged));
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireKeyHash(request) {
  const keyHash = (request.headers.get("x-key-hash") || "").trim().toLowerCase();
  if (!KEY_HASH_RE.test(keyHash)) {
    throw new HttpError(400, "Invalid or missing X-Key-Hash header");
  }
  return keyHash;
}

function validateUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1000) {
    throw new HttpError(400, "Invalid image url");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(400, "Invalid image url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(400, "Unsupported url protocol");
  }
  return raw;
}

function validatePrompt(raw) {
  if (typeof raw !== "string") {
    throw new HttpError(400, "Invalid prompt");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4000) {
    throw new HttpError(400, "Prompt must be 1-4000 characters");
  }
  return trimmed;
}

function validateCost(raw) {
  if (raw == null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1000) {
    throw new HttpError(400, "Invalid costUsd");
  }
  return Math.round(raw * 1e8) / 1e8;
}

function validateCreatedAt(raw) {
  if (raw == null) return new Date().toISOString();
  if (typeof raw !== "string" || raw.length > 40 || Number.isNaN(Date.parse(raw))) {
    throw new HttpError(400, "Invalid createdAt");
  }
  return new Date(raw).toISOString();
}

async function handleHistoryGet(env, keyHash) {
  const { results } = await env.DB.prepare(
    `SELECT id, url, prompt, cost_usd AS costUsd, created_at AS createdAt
     FROM history
     WHERE key_hash = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT ?`
  )
    .bind(keyHash, MAX_HISTORY_PER_KEY)
    .all();

  return jsonResponse({ items: results || [] });
}

async function handleHistoryPost(request, env, keyHash) {
  const body = await readLimitedJson(request);
  const id = body?.id == null ? crypto.randomUUID() : String(body.id).trim();
  if (!ID_RE.test(id)) {
    throw new HttpError(400, "Invalid entry id");
  }

  const url = validateUrl(body?.url);
  const prompt = validatePrompt(body?.prompt);
  const costUsd = validateCost(body?.costUsd);
  const createdAt = validateCreatedAt(body?.createdAt);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO history (id, key_hash, url, prompt, cost_usd, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(key_hash, id) DO UPDATE SET
         url = excluded.url,
         prompt = excluded.prompt,
         cost_usd = COALESCE(excluded.cost_usd, history.cost_usd),
         created_at = excluded.created_at`
    ).bind(id, keyHash, url, prompt, costUsd, createdAt),
    env.DB.prepare(
      `DELETE FROM history
       WHERE key_hash = ?
         AND id NOT IN (
           SELECT id FROM history
           WHERE key_hash = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         )`
    ).bind(keyHash, keyHash, MAX_HISTORY_PER_KEY),
  ]);

  return jsonResponse({ ok: true, id }, 201);
}

async function handleHistoryPatch(request, env, keyHash) {
  const body = await readLimitedJson(request);
  const id = typeof body?.id === "string" ? body.id.trim() : "";
  if (!ID_RE.test(id)) {
    throw new HttpError(400, "Invalid entry id");
  }
  const costUsd = validateCost(body?.costUsd);
  if (costUsd == null) {
    throw new HttpError(400, "Missing costUsd");
  }

  await env.DB.prepare(
    `UPDATE history SET cost_usd = ? WHERE key_hash = ? AND id = ?`
  )
    .bind(costUsd, keyHash, id)
    .run();

  return jsonResponse({ ok: true });
}

async function handleHistoryDelete(urlObj, env, keyHash) {
  const id = (urlObj.searchParams.get("id") || "").trim();
  if (id) {
    if (!ID_RE.test(id)) {
      throw new HttpError(400, "Invalid entry id");
    }
    await env.DB.prepare(`DELETE FROM history WHERE key_hash = ? AND id = ?`)
      .bind(keyHash, id)
      .run();
  } else {
    await env.DB.prepare(`DELETE FROM history WHERE key_hash = ?`)
      .bind(keyHash)
      .run();
  }
  return jsonResponse({ ok: true });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const urlObj = new URL(request.url);
    try {
      if (urlObj.pathname === "/health" && request.method === "GET") {
        return jsonResponse({ ok: true });
      }

      if (urlObj.pathname !== "/history") {
        return jsonResponse({ error: "Not found" }, 404);
      }

      const keyHash = requireKeyHash(request);
      if (request.method === "GET") {
        return await handleHistoryGet(env, keyHash);
      }
      if (request.method === "POST") {
        return await handleHistoryPost(request, env, keyHash);
      }
      if (request.method === "PATCH") {
        return await handleHistoryPatch(request, env, keyHash);
      }
      if (request.method === "DELETE") {
        return await handleHistoryDelete(urlObj, env, keyHash);
      }

      return jsonResponse({ error: "Method not allowed" }, 405);
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonResponse({ error: err.message }, err.status);
      }
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        JSON.stringify({
          message: "history worker error",
          method: request.method,
          path: urlObj.pathname,
          error: message,
        })
      );
      return jsonResponse({ error: "Internal server error" }, 500);
    }
  },
};
