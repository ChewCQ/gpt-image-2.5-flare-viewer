import { connect } from "cloudflare:sockets";

const MAX_BODY_BYTES = 16384;
const MAX_HEADER_BYTES = 16384;
const MAX_HISTORY_PER_KEY = 100;
const IMAGE_ORIGIN = "http://38.247.39.201:18080";
const IMAGE_HOST = "38.247.39.201";
const IMAGE_PORT = 18080;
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

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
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

function validateProxyImageUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1000) {
    throw new HttpError(400, "Invalid image url");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(400, "Invalid image url");
  }
  if (
    parsed.origin !== IMAGE_ORIGIN ||
    !parsed.pathname.startsWith("/images/") ||
    parsed.pathname.includes("..") ||
    /[\r\n]/.test(parsed.pathname + parsed.search)
  ) {
    throw new HttpError(403, "URL not allowed for image proxy");
  }
  return parsed;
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

function findHeaderEnd(buf) {
  for (let i = 0; i <= buf.length - 4; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}

function parseHttpHeaders(headerText) {
  const lines = headerText.split("\r\n");
  const statusMatch = (lines[0] || "").match(/^HTTP\/\d\.\d\s+(\d{3})/);
  const status = statusMatch ? Number(statusMatch[1]) : 502;
  const headers = {};
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i].indexOf(":");
    if (idx > 0) {
      const key = lines[i].slice(0, idx).trim().toLowerCase();
      const val = lines[i].slice(idx + 1).trim();
      headers[key] = val;
    }
  }
  return { status, headers };
}

async function handleImageProxy(urlObj) {
  const target = validateProxyImageUrl(urlObj.searchParams.get("url"));
  const sock = connect({ hostname: IMAGE_HOST, port: IMAGE_PORT }, { secureTransport: "off" });

  let reader;
  try {
    await sock.opened;
    const writer = sock.writable.getWriter();
    const reqPath = `${target.pathname}${target.search}`;
    const rawReq =
      `GET ${reqPath} HTTP/1.1\r\n` +
      `Host: ${IMAGE_HOST}:${IMAGE_PORT}\r\n` +
      `Connection: close\r\n\r\n`;
    await writer.write(new TextEncoder().encode(rawReq));
    writer.releaseLock();

    reader = sock.readable.getReader();
    let headerBuf = new Uint8Array(0);
    let headerEnd = -1;

    while (headerEnd === -1) {
      const { done, value } = await reader.read();
      if (done) break;
      const combined = new Uint8Array(headerBuf.length + value.length);
      combined.set(headerBuf);
      combined.set(value, headerBuf.length);
      headerBuf = combined;
      headerEnd = findHeaderEnd(headerBuf);
      if (headerEnd === -1 && headerBuf.length > MAX_HEADER_BYTES) {
        throw new HttpError(502, "Upstream headers too large");
      }
    }

    if (headerEnd === -1) {
      throw new HttpError(502, "Invalid upstream response");
    }

    const headerText = new TextDecoder().decode(headerBuf.subarray(0, headerEnd));
    const { status, headers: upHeaders } = parseHttpHeaders(headerText);
    const contentType = upHeaders["content-type"] || "";

    if (status < 200 || status >= 300 || !contentType.toLowerCase().startsWith("image/")) {
      await reader.cancel().catch(() => {});
      await sock.close().catch(() => {});
      return jsonResponse({ error: "Upstream did not return an image", upstreamStatus: status }, status >= 400 ? status : 502);
    }

    const initialBody = headerBuf.subarray(headerEnd + 4);
    const isChunked = (upHeaders["transfer-encoding"] || "").toLowerCase().includes("chunked");
    const contentLength = Number(upHeaders["content-length"]);
    let bytesSent = 0;
    let chunkBuf = isChunked ? new Uint8Array(initialBody) : new Uint8Array(0);

    const stream = new ReadableStream({
      start(controller) {
        if (initialBody.length > 0 && !isChunked) {
          bytesSent += initialBody.length;
          controller.enqueue(initialBody);
        }
      },
      async pull(controller) {
        try {
          if (isChunked) {
            while (true) {
              let lineEnd = -1;
              for (let i = 0; i < chunkBuf.length - 1; i++) {
                if (chunkBuf[i] === 13 && chunkBuf[i + 1] === 10) {
                  lineEnd = i;
                  break;
                }
              }
              if (lineEnd !== -1) {
                const sizeHex = new TextDecoder().decode(chunkBuf.subarray(0, lineEnd)).split(";")[0].trim();
                const chunkSize = parseInt(sizeHex, 16);
                if (!Number.isFinite(chunkSize)) throw new Error("Invalid chunk size");
                if (chunkSize === 0) {
                  controller.close();
                  await sock.close().catch(() => {});
                  return;
                }
                const needed = lineEnd + 2 + chunkSize + 2;
                while (chunkBuf.length < needed) {
                  const { done, value } = await reader.read();
                  if (done) throw new Error("Unexpected EOF in chunk");
                  const next = new Uint8Array(chunkBuf.length + value.length);
                  next.set(chunkBuf);
                  next.set(value, chunkBuf.length);
                  chunkBuf = next;
                }
                controller.enqueue(chunkBuf.subarray(lineEnd + 2, lineEnd + 2 + chunkSize));
                chunkBuf = chunkBuf.subarray(needed);
                return;
              }
              const { done, value } = await reader.read();
              if (done) {
                controller.close();
                await sock.close().catch(() => {});
                return;
              }
              const next = new Uint8Array(chunkBuf.length + value.length);
              next.set(chunkBuf);
              next.set(value, chunkBuf.length);
              chunkBuf = next;
            }
          }

          if (Number.isFinite(contentLength) && contentLength >= 0 && bytesSent >= contentLength) {
            controller.close();
            await sock.close().catch(() => {});
            return;
          }

          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            await sock.close().catch(() => {});
            return;
          }
          bytesSent += value.byteLength;
          controller.enqueue(value);
          if (Number.isFinite(contentLength) && contentLength >= 0 && bytesSent >= contentLength) {
            controller.close();
            await sock.close().catch(() => {});
          }
        } catch (err) {
          controller.error(err);
          await sock.close().catch(() => {});
        }
      },
      async cancel() {
        await reader?.cancel().catch(() => {});
        await sock.close().catch(() => {});
      },
    });

    const respHeaders = {
      ...CORS_HEADERS,
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=86400, immutable",
      "X-Content-Type-Options": "nosniff",
    };
    if (!isChunked && Number.isFinite(contentLength) && contentLength > 0) {
      respHeaders["Content-Length"] = String(contentLength);
    }

    return new Response(stream, { status, headers: respHeaders });
  } catch (err) {
    await reader?.cancel().catch(() => {});
    await sock.close().catch(() => {});
    throw err;
  }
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

async function handleHistoryBulkDelete(request, env, keyHash) {
  const body = await readLimitedJson(request);
  const rawIds = Array.isArray(body?.ids) ? body.ids : [];
  const ids = [...new Set(rawIds.map((x) => (typeof x === "string" ? x.trim() : "")))]
    .filter((id) => ID_RE.test(id))
    .slice(0, MAX_HISTORY_PER_KEY);

  if (!ids.length) {
    throw new HttpError(400, "No valid ids provided");
  }

  const placeholders = ids.map(() => "?").join(", ");
  await env.DB.prepare(
    `DELETE FROM history WHERE key_hash = ? AND id IN (${placeholders})`
  )
    .bind(keyHash, ...ids)
    .run();

  return jsonResponse({ ok: true, deleted: ids.length });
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

      if (urlObj.pathname === "/img" && request.method === "GET") {
        return await handleImageProxy(urlObj);
      }

      if (urlObj.pathname === "/history/delete" && request.method === "POST") {
        const keyHash = requireKeyHash(request);
        return await handleHistoryBulkDelete(request, env, keyHash);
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
