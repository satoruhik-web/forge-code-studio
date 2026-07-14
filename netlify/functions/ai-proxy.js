// netlify/functions/ai-proxy.js
//
// Единая серверная точка входа для всех AI-провайдеров.
// Фронтенд шлёт сюда POST { provider, apiKey, system, userText },
// функция сама делает запрос к нужному API с сервера (без CORS-ограничений
// браузера) и возвращает нормализованный ответ { ok, text } или { ok:false, error }.
//
// Ключ API передаётся от клиента (пользователь вводит свой ключ в Настройках)
// и НЕ сохраняется на сервере — только пробрасывается дальше в запросе.

const PROVIDERS = {
  claude:   { model: "claude-sonnet-4-6" },
  openai:   { model: "gpt-4o", url: "https://api.openai.com/v1/chat/completions" },
  deepseek: { model: "deepseek-chat", url: "https://api.deepseek.com/chat/completions" },
  grok:     { model: "grok-2-latest", url: "https://api.x.ai/v1/chat/completions" },
  gemini:   { model: "gemini-2.5-flash" },
};

exports.handler = async function (event) {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers, body: "" };
  }
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, headers, body: JSON.stringify({ ok: false, error: "Method not allowed" }) };
  }

  let payload;
  try {
    payload = JSON.parse(event.body || "{}");
  } catch (e) {
    return { statusCode: 400, headers, body: JSON.stringify({ ok: false, error: "Некорректный JSON в запросе" }) };
  }

  const { provider, apiKey, system, userText } = payload;
  const key = (apiKey || "").trim();

  if (!PROVIDERS[provider]) {
    return { statusCode: 400, headers, body: JSON.stringify({ ok: false, error: "Неизвестный провайдер: " + provider }) };
  }

  try {
    let result;
    switch (provider) {
      case "claude":
        result = await callAnthropic(key, system, userText);
        break;
      case "gemini":
        result = await callGemini(key, system, userText);
        break;
      case "openai":
      case "deepseek":
      case "grok":
        result = await callOpenAICompatible(provider, key, system, userText);
        break;
    }
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true, text: result }) };
  } catch (err) {
    return {
      statusCode: err.statusCode || 500,
      headers,
      body: JSON.stringify({ ok: false, error: err.message || "Внутренняя ошибка прокси", needsKey: !!err.needsKey }),
    };
  }
};

function apiError(message, statusCode, needsKey) {
  const e = new Error(message);
  e.statusCode = statusCode;
  e.needsKey = !!needsKey;
  return e;
}

async function callAnthropic(key, system, userText) {
  if (!key) throw apiError("Не указан Anthropic API-ключ.", 400, true);

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: PROVIDERS.claude.model,
      max_tokens: 8000,
      system: system,
      messages: [{ role: "user", content: userText }],
    }),
  });

  const data = await safeJson(res);
  if (res.status === 401) throw apiError("Неверный Anthropic API-ключ.", 401, true);
  if (!res.ok) throw apiError("Anthropic API ошибка " + res.status + (data && data.error && data.error.message ? ": " + data.error.message : ""), res.status);

  return (data.content || []).map((b) => (b.type === "text" ? b.text : "")).join("\n").trim();
}

async function callGemini(key, system, userText) {
  if (!key) throw apiError("Не указан Gemini API-ключ.", 400, true);

  const url = "https://generativelanguage.googleapis.com/v1beta/models/" + PROVIDERS.gemini.model + ":generateContent?key=" + encodeURIComponent(key);
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: userText }] }],
      generationConfig: { maxOutputTokens: 8000 },
    }),
  });

  const data = await safeJson(res);
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    throw apiError("Неверный Gemini API-ключ или запрос отклонён" + (data && data.error && data.error.message ? ": " + data.error.message : "") + ".", res.status, true);
  }
  if (res.status === 404) throw apiError("Gemini: модель '" + PROVIDERS.gemini.model + "' не найдена (404). Возможно, поменялось имя модели у Google.", 404);
  if (!res.ok) throw apiError("Gemini API ошибка " + res.status, res.status);

  const cand = data.candidates && data.candidates[0];
  const parts = (cand && cand.content && cand.content.parts) || [];
  return parts.map((p) => p.text || "").join("\n").trim();
}

async function callOpenAICompatible(provider, key, system, userText) {
  const cfg = PROVIDERS[provider];
  if (!key) throw apiError("Не указан API-ключ для " + provider + ".", 400, true);

  const res = await fetch(cfg.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + key,
    },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 8000,
      messages: [
        { role: "system", content: system },
        { role: "user", content: userText },
      ],
    }),
  });

  const data = await safeJson(res);
  if (res.status === 401 || res.status === 403) throw apiError("Неверный API-ключ (" + provider + ").", res.status, true);
  if (!res.ok) throw apiError(provider + " API ошибка " + res.status + (data && data.error && data.error.message ? ": " + data.error.message : ""), res.status);

  const choice = data.choices && data.choices[0];
  return ((choice && choice.message && choice.message.content) || "").trim();
}

async function safeJson(res) {
  try {
    return await res.json();
  } catch (e) {
    return null;
  }
      }
