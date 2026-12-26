const { timingSafeEqual } = require("node:crypto");

function sendError(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

function tokenMatches(expected, authorization) {
  if (typeof expected !== "string" || expected.length < 32 || typeof authorization !== "string") return false;
  const match = authorization.match(/^Bearer (.+)$/);
  if (!match) return false;

  const expectedBytes = Buffer.from(expected);
  const providedBytes = Buffer.from(match[1]);
  return expectedBytes.length === providedBytes.length && timingSafeEqual(expectedBytes, providedBytes);
}

async function redisCommand(redisUrl, redisToken, command) {
  const response = await fetch(redisUrl.replace(/\/+$/, ""), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${redisToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(command)
  });
  if (!response.ok) throw new Error(`Upstash returned HTTP ${response.status}.`);

  const data = await response.json();
  if (data.error) throw new Error("Upstash returned a storage error.");
  return data.result;
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return sendError(res, 405, "METHOD_NOT_ALLOWED", "Usá GET para consultar las respuestas.");
  }

  const adminToken = process.env.ANSWERS_ADMIN_TOKEN;
  if (typeof adminToken !== "string" || adminToken.length < 32) {
    return sendError(res, 503, "ADMIN_ACCESS_NOT_CONFIGURED", "El acceso privado no está configurado.");
  }
  if (!tokenMatches(adminToken, req.headers.authorization)) {
    return sendError(res, 401, "UNAUTHORIZED", "La clave de acceso no es válida.");
  }

  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!redisUrl || !redisToken) {
    return sendError(res, 503, "STORAGE_NOT_CONFIGURED", "El almacenamiento de respuestas no está configurado.");
  }

  try {
    const keys = [];
    let cursor = "0";
    let pages = 0;
    do {
      const result = await redisCommand(redisUrl, redisToken, [
        "SCAN",
        cursor,
        "MATCH",
        "ani:regalo:*",
        "COUNT",
        "100"
      ]);
      cursor = result[0];
      keys.push(...result[1]);
      pages += 1;
      if (pages >= 50 && cursor !== "0") throw new Error("Too many saved conversations to fetch in one request.");
    } while (cursor !== "0");

    const records = keys.length
      ? await redisCommand(redisUrl, redisToken, ["MGET", ...keys])
      : [];
    const conversations = records
      .filter((record) => typeof record === "string")
      .map((record) => JSON.parse(record))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return res.status(200).json({ conversations });
  } catch (error) {
    console.error("Could not read saved conversations.", error instanceof Error ? error.message : "Unknown error");
    return sendError(res, 502, "STORAGE_READ_FAILED", "No se pudieron cargar las respuestas guardadas.");
  }
};
