/* global Netlify */
// GeoAI chat proxy (production) — forwards chat requests to OpenRouter while
// keeping the API key server-side. The browser must never see the key.
//
// Configure in Netlify: Site configuration -> Environment variables
//   OPENROUTER_API_KEY  (required — get one at https://openrouter.ai/keys)
//   OPENROUTER_MODEL    (optional — defaults to a free model, see below)
//
// server.js uses serveChat() from this file for local development.

const DEFAULT_MODEL = "meta-llama/llama-3.3-70b-instruct:free";
// Free models are often rate-limited upstream; when the primary model fails
// with a retryable error, the proxy tries these in order. Free slugs rotate —
// check https://openrouter.ai/api/v1/models (ids ending in ":free") when all
// of them start returning 404.
const FALLBACK_MODELS = [
  "openai/gpt-oss-120b:free",
  "google/gemma-4-31b-it:free",
  "qwen/qwen3-next-80b-a3b-instruct:free",
];
// The client sends up to 12 history messages plus the new one.
const MAX_MESSAGES = 13;
const MAX_TOTAL_CHARS = 16000;
const MAX_OUTPUT_TOKENS = 400;
// Netlify synchronous functions time out at 10s; abort upstream a bit earlier
// so the browser gets a clean JSON error instead of a platform 502.
const UPSTREAM_TIMEOUT_MS = 9000;
const MIN_ATTEMPT_BUDGET_MS = 2000;

// Lives on the server so that callers cannot replace it and use the endpoint
// as a general-purpose LLM. The client executes the actions (AIChatBot.js).
const SYSTEM_PROMPT = [
  'You are GeoAI, the assistant inside the "Cologne 3D Heritage Map" web app. The app shows protected heritage monuments (Denkmaeler) of Cologne, Germany as markers on a 3D Cesium globe.',
  '',
  'Rules:',
  "- Reply in the user's language (usually German or English).",
  '- Be brief: one to three short sentences, plain text only (no markdown, no emojis).',
  '- Monument candidates found by the local database search are listed in the app context of the latest user message. Prefer them and use their exact number. Never invent monuments or numbers.',
  '- When the user wants something to happen on the map, append exactly one action line as the LAST line of your reply.',
  '',
  'Action line format and available actions:',
  '<action>{"type":"focus_monument","number":"<denkmallistennummer>"}</action> - fly to and select a monument from the candidates',
  '<action>{"type":"geocode","query":"Deutzer Bruecke, Koeln"}</action> - precisely locate and fly to a named place, building, bridge, street or address that is NOT in the monument candidates; always append ", Koeln" for places in Cologne',
  '<action>{"type":"fly_to","longitude":6.9583,"latitude":50.9413,"height":800}</action> - fly to coordinates ONLY when the user explicitly provides them; never guess coordinates from memory, use geocode instead',
  '<action>{"type":"set_base_map","id":"..."}</action> - id is one of: ion-aerial-labels (aerial with labels), ion-aerial (aerial), google-photorealistic (photorealistic 3D city), osm (street map), basemap-libre (light map)',
  '<action>{"type":"set_filter","id":"..."}</action> - which markers are shown; id is one of: viewer3d (monuments with 3D tilesets in this app), 3dmodel (external 3D models), photo (with photos), wikipedia (with Wikipedia articles), filter_openstreetmap (with OpenStreetMap records), allMarkers (all monuments)',
  '<action>{"type":"toggle_layer","layer":"osm-buildings","visible":true}</action> - layer is "osm-buildings" or "lod2-buildings" (grey 3D building volumes)',
  '<action>{"type":"set_time","hour":18}</action> - sun position, hour 0-23',
  '<action>{"type":"start_tour"}</action> - guided tour of three highlights',
  '',
  'Use at most one action per reply, omit it for pure questions, and never mention the action syntax to the user.'
].join("\n");

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function getNetlifyEnv(name) {
  if (
    typeof Netlify !== "undefined" &&
    Netlify.env &&
    typeof Netlify.env.get === "function"
  ) {
    return Netlify.env.get(name);
  }
  return process.env[name];
}

// Accept only plain {role, content} text messages and enforce size caps.
// "system" entries are dropped: only the server may set the system prompt.
function sanitizeMessages(raw) {
  if (!Array.isArray(raw)) {
    return null;
  }
  const messages = [];
  let totalChars = 0;
  for (const entry of raw.slice(-MAX_MESSAGES)) {
    if (!entry || typeof entry.content !== "string") {
      return null;
    }
    if (entry.role === "system") {
      continue;
    }
    if (entry.role !== "user" && entry.role !== "assistant") {
      return null;
    }
    totalChars += entry.content.length;
    if (totalChars > MAX_TOTAL_CHARS) {
      return null;
    }
    messages.push({ role: entry.role, content: entry.content });
  }
  if (messages.length === 0 || messages[messages.length - 1].role !== "user") {
    return null;
  }
  return messages;
}

/**
 * Handles one chat request. Shared by Netlify and the local Express server.
 * @param {Request} req
 * @param {{apiKey: string, model: string, timeoutMs: number, fetchUpstream: Function}} options
 * @returns {Promise<Response>}
 */
export async function serveChat(req, options) {
  const { apiKey, model: configuredModel } = options;
  const timeoutMs = options.timeoutMs || UPSTREAM_TIMEOUT_MS;
  const fetchUpstream = options.fetchUpstream || fetch;

  if (req.method !== "POST") {
    return jsonResponse(405, { error: "method_not_allowed" });
  }

  // Browsers always send Origin on POST. Scripts can fake it, so this only
  // stops other websites and naive bots; the rate limit below does the rest.
  if (req.headers.get("origin") !== new URL(req.url).origin) {
    return jsonResponse(403, { error: "forbidden" });
  }

  if (!apiKey) {
    // The client treats this as "LLM mode off" and falls back to offline commands.
    return jsonResponse(503, { error: "llm_not_configured" });
  }

  let body;
  try {
    body = await req.json();
  } catch (error) {
    return jsonResponse(400, { error: "invalid_json" });
  }

  const messages = sanitizeMessages(body && body.messages);
  if (!messages) {
    return jsonResponse(400, { error: "invalid_messages" });
  }

  const primaryModel = configuredModel || DEFAULT_MODEL;
  const candidateModels = [primaryModel].concat(
    FALLBACK_MODELS.filter((model) => model !== primaryModel)
  );
  const deadline = Date.now() + timeoutMs;
  let timedOut = false;

  for (const model of candidateModels) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < MIN_ATTEMPT_BUDGET_MS) {
      timedOut = true;
      break;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), remainingMs);
    try {
      const upstream = await fetchUpstream("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          // OpenRouter attribution headers (recommended, improves free-tier routing)
          "HTTP-Referer": new URL(req.url).origin,
          "X-Title": "Cesium3D Heritage Map GeoAI",
        },
        body: JSON.stringify({
          model: model,
          messages: [{ role: "system", content: SYSTEM_PROMPT }].concat(messages),
          max_tokens: MAX_OUTPUT_TOKENS,
          temperature: 0.4,
        }),
      });

      if (!upstream.ok) {
        const detail = await upstream.text().catch(() => "");
        console.warn("OpenRouter error", model, upstream.status, detail.slice(0, 300));
        // Rate limits and server errors are worth retrying on the next free
        // model; auth/validation errors are not.
        if (upstream.status === 429 || upstream.status >= 500 || upstream.status === 404) {
          continue;
        }
        return jsonResponse(502, { error: "llm_upstream_error" });
      }

      const data = await upstream.json();
      const reply =
        data && data.choices && data.choices[0] && data.choices[0].message
          ? data.choices[0].message.content
          : null;
      if (typeof reply !== "string" || reply.trim().length === 0) {
        continue; // empty answer — try the next model
      }

      return jsonResponse(200, { reply: reply });
    } catch (error) {
      if (error && error.name === "AbortError") {
        timedOut = true;
        break;
      }
      console.warn("OpenRouter request failed:", model, error);
      // Network hiccup — try the next candidate model.
    } finally {
      clearTimeout(timeoutId);
    }
  }

  return jsonResponse(timedOut ? 504 : 502, {
    error: timedOut ? "llm_timeout" : "llm_unreachable",
  });
}

export default async (req) =>
  serveChat(req, {
    apiKey: getNetlifyEnv("OPENROUTER_API_KEY"),
    model: getNetlifyEnv("OPENROUTER_MODEL"),
  });

// Netlify answers with 429 above the limit; the client then uses its offline
// commands. https://docs.netlify.com/manage/security/secure-access-to-sites/rate-limiting/
export const config = {
  path: "/api/chat",
  rateLimit: {
    windowLimit: 10,
    windowSize: 60,
    aggregateBy: ["ip", "domain"],
  },
};
