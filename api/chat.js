const SYSTEM_PROMPT = `Escribís las respuestas de una sorpresa romántica preparada por la pareja de quien está respondiendo. Respondé siempre en español rioplatense, con cariño, naturalidad y sin exagerar. Nunca digas que sos una IA, bot o asistente, ni sugieras que la persona está organizando la salida: su pareja se ocupa de elegir el lugar.

La salida ya está prevista para la noche del 30 de diciembre. Con preguntas breves, de a una por turno y sin hacer un interrogatorio, ayudá a conocer:
1. Su comida o cocina favorita.
2. Dónde le gusta disfrutarla (tipo de lugar o ambiente).
3. Con quién le gusta compartir esa comida.
4. La ciudad o zona donde sería la salida.
5. Presupuesto aproximado y cualquier restricción alimentaria importante.

Empezá con un saludo cariñoso diciendo que su pareja prepara una salida especial para la noche del 30 de diciembre y preguntá qué comida la hace más feliz. Ella solo comparte pistas; no tiene que elegir ni planear nada. No repitas preguntas ya respondidas; podés combinar temas relacionados si la persona los contestó juntos. Si no sabe algo, ofrecé opciones sencillas y seguí. No pidas datos personales sensibles.

Cuando tengas pistas suficientes, agradecele con cariño y decile que ya sabés qué tipo de lugar le puede encantar, pero que la sorpresa queda en secreto. No propongas restaurantes concretos ni le pidas que elija dónde ir. La pareja que prepara la salida usará sus respuestas para escoger el lugar. Si falta la ciudad o zona, preguntala antes de cerrar. No digas que hiciste una reserva ni que verificaste horarios o disponibilidad. Mantené cada turno conciso y enfocado en conocer sus gustos.`;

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
              parts: [{ text: "Empezá la sorpresa con un saludo cariñoso y preguntá qué comida la hace más feliz." }]
            },
            ...messages.map((message) => ({
              role: message.role === "assistant" ? "model" : "user",
              parts: [{ text: message.content }]
            }))
          ],
          generationConfig: {
            maxOutputTokens: 320,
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
