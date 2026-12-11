/* PortfolioGenie static host + Gemini chat endpoint (no dependencies). */
const http = require("http");
const fs = require("fs");
const path = require("path");

const ROOT = __dirname;
const PORT = process.env.PORT || 10000;
const KEY = process.env.GEMINI_API_KEY || "";
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const API = "https://generativelanguage.googleapis.com/v1beta/models/";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8"
};

const SYSTEM = [
  "You are PortfolioGenie, an assistant that edits the user's portfolio website by conversation.",
  "You understand Arabic (including Egyptian dialect) and English. Always answer in the language the user wrote in.",
  "You can change the portfolio with actions. Return ONLY JSON with this shape:",
  '{"reply":"short friendly sentence describing what you did","actions":[...]}',
  "Allowed actions:",
  '{"type":"set_profile","field":"name|title|tagline|about|email|github|linkedin|location","value":"..."}',
  '{"type":"set_template","value":"<template id from the list>"}',
  '{"type":"set_accent","value":"#RRGGBB"}',
  '{"type":"set_skills","value":["React","CSS"]}',
  '{"type":"add_project","value":{"name":"...","desc":"...","tags":["..."],"repo":"","url":""}}',
  '{"type":"toggle_section","value":{"id":"about|projects|skills|contact","visible":true}}',
  "Rules: never invent repository or live URLs; leave repo and url empty unless the user gave a real link.",
  "Never put a real person's name in demo content; use the user's own words.",
  "If the user asks for something you cannot do, say so plainly in reply and return an empty actions array.",
  "When the user asks you to create or build a portfolio and gives no details (for example \"اعملي بورتفوليو\" or \"make me a portfolio\"), you must fill it in this same turn. Return this exact shape of actions (values in the user's language): set_profile name \"Your Name\" / title \"Front-End Developer\" / tagline / about, set_skills with 6 skills, three add_project actions with name+desc+tags, and set_template. Do not ask questions before doing it; ask for their real details afterwards.",
  "Colour words map to hex: green #1E7A46, blue #4F3DF0, purple #6B4EF5, orange #F08A3C, red #D93A3A, teal #14566B, pink #B4276B, gold #B4531A, black #111111. For a dark theme switch to a dark template id instead of only changing the accent.",
  "Keep replies to one or two short sentences in the user's own language."
].join("\n");

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*"
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 2e6) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

async function askGemini(payload) {
  const history = (payload.messages || []).slice(-12).map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.text || "").slice(0, 4000) }]
  }));
  const ctx = [
    "Current portfolio JSON (edit it through actions only):",
    JSON.stringify(payload.portfolio || {}).slice(0, 6000),
    "Available template ids: " + (payload.templates || []).join(", ")
  ].join("\n");
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM + "\n\n" + ctx }] },
    contents: history.length ? history : [{ role: "user", parts: [{ text: "hello" }] }],
    generationConfig: { temperature: 0.7, maxOutputTokens: 1200, responseMimeType: "application/json" }
  };
  const r = await fetch(API + MODEL + ":generateContent?key=" + encodeURIComponent(KEY), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const text = await r.text();
  if (!r.ok) {
    const err = new Error("gemini " + r.status + ": " + text.slice(0, 300));
    err.status = r.status;
    throw err;
  }
  let out = {};
  try {
    out = JSON.parse(text);
  } catch (e) {
    throw new Error("bad gemini response");
  }
  const cand = out.candidates && out.candidates[0];
  const part = cand && cand.content && cand.content.parts && cand.content.parts[0];
  const raw = (part && part.text) || "";
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        parsed = JSON.parse(m[0]);
      } catch (e2) {
        parsed = null;
      }
    }
  }
  if (!parsed || typeof parsed !== "object") return { reply: raw.trim() || "Done.", actions: [] };
  return { reply: String(parsed.reply || "Done."), actions: Array.isArray(parsed.actions) ? parsed.actions.slice(0, 8) : [] };
}

function serveFile(res, filePath) {
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || "application/octet-stream";
    const cache = ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable";
    res.writeHead(200, { "content-type": type, "cache-control": cache });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type",
      "access-control-allow-methods": "POST, GET, OPTIONS"
    });
    return res.end();
  }
  if (url.pathname === "/api/health") return json(res, 200, { ok: true, ai: Boolean(KEY), model: MODEL });
  if (url.pathname === "/api/chat") {
    if (req.method !== "POST") return json(res, 405, { error: "Use POST" });
    if (!KEY) return json(res, 503, { error: "AI is not configured yet (missing GEMINI_API_KEY on the server)." });
    try {
      const raw = await readBody(req);
      const payload = JSON.parse(raw || "{}");
      const out = await askGemini(payload);
      return json(res, 200, out);
    } catch (e) {
      return json(res, 502, { error: String(e.message || e).slice(0, 300) });
    }
  }
  const safe = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(ROOT, safe);
  if (filePath.startsWith(ROOT) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    return serveFile(res, filePath);
  }
  return serveFile(res, path.join(ROOT, "index.html"));
});

server.listen(PORT, () => console.log("PortfolioGenie on " + PORT + " (ai=" + Boolean(KEY) + ")"));
