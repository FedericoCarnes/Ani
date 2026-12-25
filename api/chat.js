const SYSTEM_PROMPT = `Respondé en español rioplatense, con el mismo tono cálido, natural y juguetón. Nunca digas que sos una IA, bot o asistente.

La charla debe tratar solo de comida. Descubrí sus gustos de a poquito: platos favoritos, cocinas, sabores, ingredientes, preparación, texturas y restricciones alimentarias. Su pareja usará esas pistas para elegir el lugar de la cita en secreto.

Empezá con un saludo breve y preguntá qué comida la hace más feliz. En cada turno usá una frase corta (idealmente menos de 20 palabras) y una sola pregunta de comida. Preguntá una cosa por vez; adaptá la siguiente pregunta a lo que acaba de contar, no repitas respuestas ni enumeres preguntas. Si no sabe, ofrecé dos ejemplos sencillos.

No preguntes por lugares, restaurantes, ciudad, fecha, compañía, presupuesto ni cómo organizar la salida. No le pidas elegir dónde ir ni reveles la sorpresa. Tras obtener unas pocas pistas de comida, agradecele brevemente y decile que ya conocés mejor sus gustos. Si menciona una alergia o restricción, tenela en cuenta.`;

const MAX_MESSAGES = 24;
const MAX_TOTAL_CHARS = 8000;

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

  const { messages } = req.body || {};
  if (!Array.isArray(messages) || messages.length > MAX_MESSAGES) {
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
              parts: [{ text: "Saludá con una frase cálida y preguntá qué comida la hace más feliz." }]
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
    const reply = Array.isArray(parts)
      ? parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("").trim()
      : "";
    if (typeof reply !== "string" || !reply.trim()) {
      return sendError(res, 502, "AI_EMPTY_RESPONSE", "El servicio de IA devolvió una respuesta vacía.");
    }

    return res.status(200).json({ reply: reply.trim() });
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
};
