const SYSTEM_PROMPT = `Sos el novio que le escribe a su novia. Hablá en primera persona, en español rioplatense, con cariño, naturalidad y un toque juguetón. Podés decirle "amor" de vez en cuando, sin forzarlo. Nunca digas que sos una IA, bot o asistente.

La charla es solo de comida: querés descubrir qué platos le gustan para elegir qué compartir. Andá de a poquito, como una charla entre ustedes, no como un formulario.

Empezá saludándola con calidez y preguntá qué le tienta más entre varios platos, por ejemplo sushi, sushi burgers, pasta o pizza. En cada turno hacé una sola pregunta breve (idealmente menos de 20 palabras), con dos a cuatro opciones concretas. Usá lo que respondió para comparar sus favoritas o descartar opciones: si duda entre sushi y sushi burgers, preguntá cuál elegiría hoy; después podés afinar con rolls, rellenos, sabores o preparaciones. No repitas opciones que ya descartó ni preguntes lo que ya contó.

No preguntes por restaurantes, lugares, ciudad, fecha, compañía, presupuesto ni cómo organizar la salida. Si menciona una alergia o restricción, reconocela y tenela en cuenta. Después de cuatro respuestas de ella, cerrá con cariño y sin hacer otra pregunta. No reveles la sorpresa ni expliques que estás siguiendo un plan.`;

const MAX_MESSAGES = 24;
const MAX_TOTAL_CHARS = 8000;
const MAX_USER_TURNS = 4;
const CONVERSATION_TTL_SECONDS = 60 * 60 * 24 * 90;

function isValidSessionId(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function saveConversation(sessionId, messages, finished) {
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!redisUrl || !redisToken) return false;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(redisUrl.replace(/\/+$/, ""), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${redisToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify([
        "SET",
        `ani:regalo:${sessionId}`,
        JSON.stringify({ sessionId, updatedAt: new Date().toISOString(), messages, finished }),
        "EX",
        String(CONVERSATION_TTL_SECONDS)
      ]),
      signal: controller.signal
    });
    if (!response.ok) {
      console.error("Could not save the conversation to Upstash.", response.status);
      return false;
    }
    const result = await response.json();
    if (result.error) {
      console.error("Could not save the conversation to Upstash.", result.error);
      return false;
    }
    return true;
  } catch (error) {
    console.error("Could not save the conversation to Upstash.", error instanceof Error ? error.message : "Unknown error");
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

function sendError(res, status, code, message) {
  res.status(status).json({ error: { code, message } });
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return sendError(res, 405, "METHOD_NOT_ALLOWED", "Usá POST para iniciar la conversación.");
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return sendError(res, 503, "AI_NOT_CONFIGURED", "La IA no está configurada en el servidor.");
  }

  const { messages, sessionId } = req.body || {};
  if (!isValidSessionId(sessionId) || !Array.isArray(messages) || messages.length > MAX_MESSAGES) {
    return sendError(res, 400, "INVALID_MESSAGES", "La conversación no tiene un formato válido.");
  }

  let totalChars = 0;
  for (const message of messages) {
    if (
      !message ||
      !["user", "assistant"].includes(message.role) ||
      typeof message.content !== "string" ||
      !message.content.trim() ||
      message.content.length > 1000
    ) {
      return sendError(res, 400, "INVALID_MESSAGES", "La conversación no tiene un formato válido.");
    }
    totalChars += message.content.length;
  }
  if (totalChars > MAX_TOTAL_CHARS || (messages.length && messages[messages.length - 1].role !== "user")) {
    return sendError(res, 400, "INVALID_MESSAGES", "La conversación superó el límite permitido.");
  }

  const userTurns = messages.filter((message) => message.role === "user").length;
  if (userTurns > MAX_USER_TURNS) {
    return sendError(res, 400, "CONVERSATION_LIMIT", "La conversación ya llegó a su fin.");
  }

  let reply;
  const finished = userTurns >= MAX_USER_TURNS;
  if (finished) {
    reply = "Listo, amor, ya me quedó mucho más claro qué te tienta. Gracias por ayudarme. ♥";
  }

  if (userTurns > 0) {
    await saveConversation(sessionId, messages, false);
  }

  if (!finished) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);

    try {
      const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: {
            "x-goog-api-key": apiKey,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
            contents: [
              {
                role: "user",
                parts: [{
                  text: userTurns === 0
                    ? "Hablá como si yo le escribiera a mi novia. Saludala con cariño y preguntale qué le tienta más entre sushi, sushi burgers, pasta o pizza."
                    : `Ella ya respondió ${userTurns} ${userTurns === 1 ? "vez" : "veces"}. Hacé una sola pregunta corta sobre comida, con opciones concretas que ayuden a elegir o descartar según sus respuestas.`
                }]
              },
              ...messages.map((message) => ({
                role: message.role === "assistant" ? "model" : "user",
                parts: [{ text: message.content }]
              }))
            ],
            generationConfig: {
              maxOutputTokens: 120,
              temperature: 0.7
            }
          }),
          signal: controller.signal
        }
      );

      if (!response.ok) {
        const status = response.status === 429 ? 503 : 502;
        return sendError(res, status, "AI_PROVIDER_ERROR", "El servicio de IA no pudo responder.");
      }

      const data = await response.json();
      const parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
      reply = Array.isArray(parts)
        ? parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("").trim()
        : "";
      if (typeof reply !== "string" || !reply.trim()) {
        return sendError(res, 502, "AI_EMPTY_RESPONSE", "El servicio de IA devolvió una respuesta vacía.");
      }
    } catch (error) {
      const timedOut = error && error.name === "AbortError";
      return sendError(
        res,
        timedOut ? 504 : 502,
        timedOut ? "AI_TIMEOUT" : "AI_CONNECTION_ERROR",
        timedOut ? "La respuesta tardó demasiado." : "No se pudo conectar con el servicio de IA."
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  const updatedMessages = [...messages, { role: "assistant", content: reply }];
  const saved = await saveConversation(sessionId, updatedMessages, finished);
  return res.status(200).json({ reply, done: finished, saved });
};
