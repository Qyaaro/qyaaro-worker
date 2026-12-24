// QYAARO Worker v13 — models + vision + Tavily web search
// Secrets: GROQ_KEY, TAVILY_KEY (optional but needed for search)

const ALLOWED_ORIGINS = [
  "https://qyaaro.github.io",
  "https://reliable-tarsier-fdbc17.netlify.app"
];

const TEXT_SKIP = /whisper|guard|tts|moderation|speech|prompt-guard|orpheus/i;

const TEXT_PREF = [
  /qwen3\.8-27b/i,
  /gpt-oss-120b/i,
  /gpt-oss-20b/i,
  /120b/,
  /qwen/,
  /llama/
];

const VISION_PREF = [
  "qwen/qwen3.8-27b"
];

// Hinglish + English triggers for live web search
const NEED_SEARCH = /\b(aaj|aajkal|abhi|latest|news|headline|price|rate|score|match|weather|mausam|stock|share|gold|petrol|diesel|dollar|usd|inr|election|result|kitna|kab|current|today|tomorrow|kal|sasta|mehnga|update|trending|live|scorecard|ipl|world cup|cricket|football|sensex|nifty|bitcoin|crypto|who won|kya hua|kya chal raha)\b/i;

let modelCache = { all: null, at: 0 };

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : "";
  return {
    "Access-Control-Allow-Origin": allow || "null",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
}

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors, "Content-Type": "application/json" }
  });
}

async function listModels(env) {
  try {
    const r = await fetch("https://api.groq.com/openai/v1/models", {
      headers: { Authorization: "Bearer " + env.GROQ_KEY }
    });
    if (!r.ok) return [];
    const j = await r.json();
    if (!j || !Array.isArray(j.data)) return [];
    return j.data.filter(function (m) { return m.active !== false; }).map(function (m) { return m.id; });
  } catch (e) {
    return [];
  }
}

async function refreshCache(env) {
  if (modelCache.all && Date.now() - modelCache.at < 8 * 60 * 1000) return;
  modelCache.all = await listModels(env);
  modelCache.at = Date.now();
}

async function pickTextModel(env) {
  await refreshCache(env);
  const ids = (modelCache.all || []).filter(function (id) { return !TEXT_SKIP.test(id); });
  for (let i = 0; i < TEXT_PREF.length; i++) {
    const hit = ids.find(function (id) { return TEXT_PREF[i].test(id); });
    if (hit) return hit;
  }
  return ids[0] || null;
}

async function pickVisionModel(env) {
  await refreshCache(env);
  const ids = modelCache.all || [];
  for (let i = 0; i < VISION_PREF.length; i++) {
    if (ids.includes(VISION_PREF[i])) return VISION_PREF[i];
  }
  const fallback = ids.find(function (id) { return /vision|qwen3\.8/i.test(id); });
  return fallback || VISION_PREF[0];
}

function hasImage(messages) {
  return messages.some(function (m) {
    return Array.isArray(m.content) && m.content.some(function (p) { return p && p.type === "image_url"; });
  });
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      const t = m.content.filter(function (p) { return p && p.type === "text"; }).map(function (p) { return p.text || ""; }).join(" ");
      return t;
    }
  }
  return "";
}

function needsWebSearch(text) {
  if (!text || text.length < 3) return false;
  if (text.length > 500) return false; // long pastes usually not search
  return NEED_SEARCH.test(text);
}

async function tavilySearch(query, apiKey) {
  try {
    const r = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: apiKey,
        query: query.slice(0, 300),
        search_depth: "basic",
        max_results: 5,
        include_answer: false
      })
    });
    if (!r.ok) return "";
    const j = await r.json();
    const results = (j && j.results) || [];
    if (!results.length) return "";
    return results.slice(0, 5).map(function (item, i) {
      const title = item.title || "";
      const url = item.url || "";
      const content = (item.content || "").slice(0, 280);
      return (i + 1) + ". " + title + "\n" + content + (url ? "\nSource: " + url : "");
    }).join("\n\n");
  } catch (e) {
    return "";
  }
}

async function safeText(r) {
  try { return await r.text(); } catch (e) { return ""; }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin);

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (!ALLOWED_ORIGINS.includes(origin)) return json({ reply: "Ye site allowed nahi hai." }, 403, cors);
    if (request.method !== "POST") return json({ reply: "Method not allowed." }, 405, cors);
    if (!env.GROQ_KEY) return json({ reply: "Server set up nahi hai (GROQ_KEY missing)." }, 500, cors);

    let body;
    try { body = await request.json(); } catch (e) {
      return json({ reply: "Galat request bheji gayi." }, 400, cors);
    }

    let system = typeof body.system === "string" ? body.system.slice(0, 14000) : "";
    const messages = Array.isArray(body.messages) ? body.messages : null;
    if (!messages || !messages.length) return json({ reply: "Khali sandesh." }, 400, cors);

    // --- Web search (Tavily) ---
    const userText = lastUserText(messages);
    if (env.TAVILY_KEY && needsWebSearch(userText) && !hasImage(messages)) {
      const found = await tavilySearch(userText, env.TAVILY_KEY);
      if (found) {
        system += "\n\n[WEB SEARCH RESULTS — use only if relevant; answer in Hinglish; short; mention source if useful]\n" + found;
      }
    }

    const wantsVision = hasImage(messages);
    const model = wantsVision ? await pickVisionModel(env) : await pickTextModel(env);
    if (!model) return json({ reply: "Abhi koi model available nahi hai, thodi der baad try karo." }, 503, cors);

    const payload = {
      model: model,
      messages: [{ role: "system", content: system }].concat(messages),
      temperature: 0.75,
      max_completion_tokens: wantsVision ? 1280 : 2048,
      top_p: 0.95,
      stream: !!body.stream
    };

    let upstream;
    try {
      upstream = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + env.GROQ_KEY
        },
        body: JSON.stringify(payload)
      });
    } catch (e) {
      return json({ reply: "Connection error: " + e.message }, 502, cors);
    }

    if (body.stream) {
      if (!upstream.ok || !upstream.body) {
        const t = await safeText(upstream);
        return json({ reply: "Groq error (" + upstream.status + "): " + t.slice(0, 220) }, 200, cors);
      }
      return new Response(upstream.body, {
        status: 200,
        headers: {
          ...cors,
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache"
        }
      });
    }

    const data = await upstream.json().catch(function () { return null; });
    if (!upstream.ok || !data) {
      const t = data ? JSON.stringify(data).slice(0, 220) : await safeText(upstream);
      return json({ reply: "Groq error (" + upstream.status + "): " + t }, 200, cors);
    }
    const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    return json({ reply: text || "Khali jawab aaya (code " + upstream.status + ")." }, 200, cors);
  }
};
