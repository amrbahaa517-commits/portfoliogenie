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
  "Keep replies to one or two short sentences in the user's own language.",
  "Language rule: if the user writes in Arabic, every value you set (name, title, tagline, about, project names and descriptions, skill names in Arabic where natural) must be Arabic too. Never mix an Arabic heading with an English paragraph in the same portfolio.",
  "The name field must be a short placeholder of at most three words (\"Your Name\" or \"اسمك هنا\"). Never put a sentence, tagline or description in the name field; the tagline field holds that."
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
      if (data.length > 9e6) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}


async function geminiFetch(url, body) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await r.text();
    if (r.ok) return text;
    lastErr = new Error("gemini " + r.status + ": " + text.slice(0, 200));
    if (r.status !== 503 && r.status !== 429 && r.status !== 500) throw lastErr;
    await new Promise((res) => setTimeout(res, 700 * (attempt + 1)));
  }
  throw lastErr;
}


async function verifiedEmail(req) {
  const h = String(req.headers.authorization || "");
  const tok = h.replace(/^Bearer\s+/i, "").trim();
  if (!tok) return "";
  try {
    const r = await fetch("https://oauth2.googleapis.com/tokeninfo?access_token=" + encodeURIComponent(tok));
    if (!r.ok) return "";
    const j = await r.json();
    const email = String(j.email || "").toLowerCase();
    const ok = j.email_verified === "true" || j.email_verified === true;
    if (ok && email) return email;
  } catch (e) {}
  try {
    const r = await fetch("https://api.github.com/user", { headers: { authorization: "Bearer " + tok, "user-agent": "PortfolioGenie", accept: "application/vnd.github+json" } });
    if (!r.ok) return "";
    const u = await r.json();
    const login = String(u.login || "").toLowerCase();
    if (!login) return "";
    return (u.email ? String(u.email).toLowerCase() + "|gh:" : "gh:") + login;
  } catch (e) {
    return "";
  }
}

let pgPool = null;
function pg() {
  if (pgPool) return pgPool;
  const cs = process.env.DATABASE_URL || "";
  if (!cs) return null;
  try {
    const { Pool } = require("pg");
    pgPool = new Pool({ connectionString: cs, ssl: cs.includes("render.com") ? { rejectUnauthorized: false } : undefined });
    return pgPool;
  } catch (e) {
    console.log("pg not available:", e.message);
    return null;
  }
}

const FILE_STORE = path.join(process.env.STORE_DIR || "/tmp", "pg-accounts.json");
function fileStoreRead() {
  try { return JSON.parse(fs.readFileSync(FILE_STORE, "utf8")); } catch (e) { return {}; }
}

async function storeGet(email) {
  const pool = pg();
  if (pool) {
    await pool.query("CREATE TABLE IF NOT EXISTS accounts (email text primary key, data jsonb not null, updated_at timestamptz default now())");
    const r = await pool.query("SELECT data FROM accounts WHERE email=$1", [email]);
    return r.rows[0] ? r.rows[0].data : null;
  }
  const all = fileStoreRead();
  return all[email] || null;
}

async function storePut(email, data) {
  const pool = pg();
  if (pool) {
    await pool.query("CREATE TABLE IF NOT EXISTS accounts (email text primary key, data jsonb not null, updated_at timestamptz default now())");
    await pool.query("INSERT INTO accounts (email, data, updated_at) VALUES ($1,$2,now()) ON CONFLICT (email) DO UPDATE SET data=$2, updated_at=now()", [email, JSON.stringify(data)]);
    return true;
  }
  const all = fileStoreRead();
  all[email] = data;
  try { fs.writeFileSync(FILE_STORE, JSON.stringify(all)); } catch (e) {}
  return true;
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
  const atts = (payload.attachments || []).filter((a) => a && a.data && a.mimeType).slice(0, 3);
  if (atts.length) {
    const extra = atts.map((a) => ({ inlineData: { mimeType: String(a.mimeType), data: String(a.data) } }));
    if (!history.length) history.push({ role: "user", parts: [{ text: "Read the attached file and update my portfolio." }] });
    const lastUser = [...history].reverse().find((m) => m.role === "user");
    if (lastUser) lastUser.parts = [...lastUser.parts, ...extra];
    else history.push({ role: "user", parts: [{ text: "Read the attached file." }, ...extra] });
  }
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM + "\n\n" + ctx }] },
    contents: history.length ? history : [{ role: "user", parts: [{ text: "hello" }] }],
    generationConfig: { temperature: 0.7, maxOutputTokens: 2400, responseMimeType: "application/json" }
  };
  const text = await geminiFetch(API + MODEL + ":generateContent?key=" + encodeURIComponent(KEY), body);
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
  if (!parsed || typeof parsed !== "object") {
    // Recover a readable sentence from a truncated or malformed JSON reply.
    let txt = "";
    const rm = raw.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (rm) {
      try { txt = JSON.parse('"' + rm[1] + '"'); } catch (e) { txt = rm[1]; }
    }
    if (!txt) txt = raw.replace(/```[a-z]*/gi, "").replace(/\s+/g, " ").trim();
    if (!txt || txt.startsWith("{") || txt.startsWith("[")) txt = "تم.";
    return { reply: txt, actions: [], truncated: true };
  }
  let actions = Array.isArray(parsed.actions) ? parsed.actions.slice(0, 12) : [];
  const lastUser = ((payload.messages || []).slice(-1)[0] || {}).text || "";
  const wantsNew = /بورتفوليو|بورتفوليوه|portfolio/i.test(lastUser) && /(اعمل|اعملي|سوي|عايز|محتاج|create|make|build)/i.test(lastUser);
  const hasContent = actions.some((a) => a && (a.type === "add_project" || (a.type === "set_profile" && a.field === "name")));
  if (wantsNew && !hasContent) {
    const ar = /[\u0600-\u06FF]/.test(lastUser);
    const starter = ar
      ? [
          { type: "set_profile", field: "name", value: "Your Name" },
          { type: "set_profile", field: "title", value: "مطور واجهات أمامية" },
          { type: "set_profile", field: "tagline", value: "أبني واجهات سريعة وواضحة للمستخدم." },
          { type: "set_profile", field: "about", value: "مطور واجهات أمامية مهتم بالتفاصيل والأداء. أحب تحويل الأفكار إلى واجهات بسيطة وسهلة الاستخدام، وأشتغل غالباً بـ React وCSS." },
          { type: "set_skills", value: ["React", "JavaScript", "CSS", "HTML", "Git", "Figma"] },
          { type: "add_project", value: { name: "مشروع أول", desc: "تطبيق واجهة أمامية بواجهة بسيطة وسريعة.", tags: ["React", "CSS"] } },
          { type: "add_project", value: { name: "مشروع ثاني", desc: "موقع تعريفي متجاوب مع صفحات واضحة.", tags: ["HTML", "CSS"] } },
          { type: "add_project", value: { name: "مشروع ثالث", desc: "لوحة تحكم صغيرة لعرض البيانات.", tags: ["JavaScript"] } },
          { type: "set_template", value: "paper" }
        ]
      : [
          { type: "set_profile", field: "name", value: "Your Name" },
          { type: "set_profile", field: "title", value: "Front-End Developer" },
          { type: "set_profile", field: "tagline", value: "I build fast, clear interfaces for the web." },
          { type: "set_profile", field: "about", value: "Front-end developer who cares about speed, accessibility and clean interfaces. I mostly work with React and CSS." },
          { type: "set_skills", value: ["React", "JavaScript", "CSS", "HTML", "Git", "Figma"] },
          { type: "add_project", value: { name: "First project", desc: "A small front-end app with a clear, fast interface.", tags: ["React", "CSS"] } },
          { type: "add_project", value: { name: "Second project", desc: "A responsive marketing site with clean sections.", tags: ["HTML", "CSS"] } },
          { type: "add_project", value: { name: "Third project", desc: "A small dashboard that shows data at a glance.", tags: ["JavaScript"] } },
          { type: "set_template", value: "paper" }
        ];
    actions = starter.concat(actions.filter((a) => a && a.type !== "set_template"));
  }
  return { reply: fixScripts(String(parsed.reply || "Done.")), actions: fixActions(actions) };
}


const CV_SYSTEM = [
  "You read a CV/resume and return its real content as JSON. Never invent facts.",
  "Return exactly this shape:",
  '{"name":"","title":"","tagline":"","about":"","email":"","phone":"","location":"","github":"","linkedin":"","skills":[""],"projects":[{"name":"","desc":"","tags":[""]}],"experience":[{"role":"","org":"","period":"","points":[""]}],"education":[{"degree":"","school":"","period":"","detail":""}]}',
  "Rules:",
  "- Use the CV's own wording and facts. Copy the name, the job title, the contact details and the links exactly as written.",
  "- about: 2-4 sentences written from the CV summary/profile section, in the same language as the CV.",
  "- skills: every skill, tool, language and technology the CV lists. Up to 24, no duplicates.",
  "- projects: every project, product or notable piece of work. desc: one sentence from the CV.",
  "- experience: every job, internship or freelance role, newest first, with its bullet points as points.",
  "- education: every degree, course or certificate.",
  "- If a field is not in the CV, use an empty string or empty array. Never write placeholders like Your Name or N/A.",
  "- Same language as the CV for all prose fields."
].join("\n");


function htmlToText(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

async function readUrl(target) {
  const u = String(target || "").trim();
  if (!/^https?:\/\//i.test(u)) throw new Error("Use a full link starting with https://");
  const r = await fetch(u, {
    headers: { "user-agent": "Mozilla/5.0 (compatible; PortfolioGenie/1.0)", accept: "text/html,*/*" },
    redirect: "follow"
  });
  if (!r.ok) throw new Error("That link answered " + r.status);
  const html = (await r.text()).slice(0, 400000);
  const title = (html.match(/<title[^>]*>([\s\S]{0,200}?)<\/title>/i) || [])[1] || "";
  const desc = (html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']{0,400})/i) || [])[1] || "";
  const og = (html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']{0,400})/i) || [])[1] || "";
  const text = htmlToText(html).slice(0, 16000);
  return { title: htmlToText(title), desc: htmlToText(desc || og), text, url: u };
}


const CYR = { "\u0430": "\u0627", "\u0435": "\u064A", "\u043E": "\u0648", "\u0440": "\u0631", "\u0441": "\u0633", "\u0443": "\u0639", "\u0445": "\u062E", "\u0456": "\u064A", "\u04BB": "\u0647", "\u043A": "\u0643", "\u0432": "\u0628", "\u043C": "\u0645", "\u043D": "\u0646", "\u0442": "\u062A", "\u0444": "\u0641", "\u0433": "\u063A", "\u0434": "\u062F", "\u0437": "\u0632", "\u0438": "\u064A", "\u0439": "\u064A", "\u043B": "\u0644", "\u043F": "\u0628", "\u0446": "\u0635", "\u0447": "\u062C", "\u0448": "\u0634", "\u044A": "", "\u044B": "", "\u044C": "", "\u044D": "", "\u044E": "\u064A", "\u044F": "\u064A", "\u0410": "\u0623", "\u0412": "\u0628", "\u0415": "\u0627", "\u041A": "\u0643", "\u041C": "\u0645", "\u041D": "\u0646", "\u041E": "\u0648", "\u0420": "\u0631", "\u0421": "\u0633", "\u0422": "\u062A", "\u0423": "\u0639", "\u0425": "\u062E" };
function fixScripts(v) {
  if (typeof v !== "string") return v;
  if (!/[\u0400-\u04FF]/.test(v)) return v;
  let out = "";
  for (const ch of v) out += Object.prototype.hasOwnProperty.call(CYR, ch) ? CYR[ch] : ch;
  return out;
}
function fixActions(actions) {
  const list = (actions || []).map((a) => {
    if (!a || typeof a !== "object") return a;
    const b = { ...a };
    if (typeof b.value === "string") b.value = fixScripts(b.value);
    if (Array.isArray(b.value)) b.value = b.value.map(fixScripts);
    if (b.value && typeof b.value === "object" && !Array.isArray(b.value)) {
      b.value = Object.fromEntries(Object.entries(b.value).map(([k, v]) => [k, Array.isArray(v) ? v.map(fixScripts) : fixScripts(v)]));
    }
    if (typeof b.field === "string") b.field = b.field;
    return b;
  });
  // A name must stay a short placeholder, never a sentence.
  const hasName = list.some((a) => a && a.type === "set_profile" && a.field === "name");
  if (hasName) {
    const ar = list.some((a) => a && a.type === "set_profile" && a.field === "name" && /[\u0600-\u06FF]/.test(String(a.value || "")));
    let sentence = "";
    for (const a of list) {
      if (!a || a.type !== "set_profile" || a.field !== "name") continue;
      const v = String(a.value || "").trim();
      const words = v.split(/\s+/).filter(Boolean);
      if (words.length > 3 || v.length > 40 || /[.!?]$/.test(v)) {
        sentence = v;
        a.value = ar ? "\u0627\u0633\u0645\u0643 \u0647\u0646\u0627" : "Your Name";
      }
    }
    if (sentence && !list.some((a) => a && a.type === "set_profile" && a.field === "tagline")) {
      list.push({ type: "set_profile", field: "tagline", value: sentence.slice(0, 120) });
    }
  }
  return list;
}

function normLink(v) {
  let t = String(v || "").trim();
  if (!t) return "";
  if (!/^https?:\/\//i.test(t) && (/^(github|linkedin|gitlab|twitter|x)\.com/i.test(t) || /^[\w-]+\.[a-z]{2,}(\/|$)/i.test(t))) t = "https://" + t;
  if (!/^https?:\/\//i.test(t)) return "";
  try {
    const u = new URL(t);
    if (u.pathname.replace(/\/+$/, "") === "" && !u.search) return "";
    return t;
  } catch (e) {
    return "";
  }
}

async function extractCv(text) {
  const body = {
    systemInstruction: { parts: [{ text: CV_SYSTEM }] },
    contents: [{ role: "user", parts: [{ text: "CV:\n" + text }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 3000, responseMimeType: "application/json" }
  };
  const raw = await geminiFetch(API + MODEL + ":generateContent?key=" + encodeURIComponent(KEY), body);
  let out = {};
  try { out = JSON.parse(raw); } catch (e) { throw new Error("bad gemini response"); }
  const part = out.candidates && out.candidates[0] && out.candidates[0].content && out.candidates[0].content.parts && out.candidates[0].content.parts[0];
  const txt = (part && part.text) || "";
  let p = null;
  try { p = JSON.parse(txt); } catch (e) {
    const m = txt.match(/\{[\s\S]*\}/);
    if (m) { try { p = JSON.parse(m[0]); } catch (e2) { p = null; } }
  }
  if (!p || typeof p !== "object") throw new Error("could not read the CV");
  const arr = (v) => (Array.isArray(v) ? v : []);
  const str = (v) => (v == null ? "" : String(v));
  return {
    name: fixScripts(str(p.name)), title: fixScripts(str(p.title)), tagline: fixScripts(str(p.tagline)), about: fixScripts(str(p.about)),
    email: str(p.email), phone: str(p.phone), location: str(p.location),
    github: normLink(p.github), linkedin: normLink(p.linkedin),
    skills: arr(p.skills).map(str).filter(Boolean).slice(0, 24),
    projects: arr(p.projects).map((x) => ({ name: str(x && x.name), desc: str(x && x.desc), tags: arr(x && x.tags).map(str).filter(Boolean).slice(0, 6) })).filter((x) => x.name).slice(0, 12),
    experience: arr(p.experience).map((x) => ({ role: str(x && x.role), org: str(x && x.org), period: str(x && x.period), points: arr(x && x.points).map(str).filter(Boolean).slice(0, 8) })).filter((x) => x.role || x.org).slice(0, 12),
    education: arr(p.education).map((x) => ({ degree: str(x && x.degree), school: str(x && x.school), period: str(x && x.period), detail: str(x && x.detail) })).filter((x) => x.degree || x.school).slice(0, 8)
  };
}

function serveFile(res, filePath) {
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || "application/octet-stream";
    const base = path.basename(filePath).toLowerCase();
    const cache = ext === ".html" ? "no-cache" : base === "config.js" ? "no-store, no-cache, must-revalidate, max-age=0" : "public, max-age=31536000, immutable";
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
  if (url.pathname === "/api/url") {
    if (req.method !== "POST") return json(res, 405, { error: "Use POST" });
    if (!KEY) return json(res, 503, { error: "AI is not configured yet (missing GEMINI_API_KEY on the server)." });
    try {
      const raw = await readBody(req);
      const payload = JSON.parse(raw || "{}");
      const page = await readUrl(payload.url);
      const blob = ["Page title: " + page.title, "Page description: " + page.desc, "Page text: " + page.text].join("\n");
      const out = await extractCv(blob);
      out.sourceUrl = page.url;
      // Deterministic backfill: the page title almost always carries the owner's name.
      const parts = String(page.title || "").split(/\s*[|\u2013\u2014\u00b7\u2022:-]\s+/).map((x) => x.trim()).filter(Boolean);
      if (!out.name && parts.length) {
        const cand = parts[0].replace(/\b(portfolio|home|official site|official website|website|site)\b/gi, "").trim();
        if (cand && cand.split(/\s+/).length <= 5) out.name = cand;
      }
      if (!out.title && parts.length > 1) out.title = parts[1];
      return json(res, 200, out);
    } catch (e) {
      return json(res, 502, { error: String(e.message || e).slice(0, 200) });
    }
  }
  if (url.pathname === "/api/cv") {
    if (req.method !== "POST") return json(res, 405, { error: "Use POST" });
    if (!KEY) return json(res, 503, { error: "AI is not configured yet (missing GEMINI_API_KEY on the server)." });
    try {
      const raw = await readBody(req);
      const payload = JSON.parse(raw || "{}");
      const text = String(payload.text || "").slice(0, 20000);
      if (!text.trim()) return json(res, 400, { error: "Empty CV text." });
      const out = await extractCv(text);
      return json(res, 200, out);
    } catch (e) {
      return json(res, 502, { error: String(e.message || e).slice(0, 300) });
    }
  }
  if (url.pathname === "/api/vision") {
    if (req.method !== "POST") return json(res, 405, { error: "Use POST" });
    if (!KEY) return json(res, 503, { error: "AI is not configured yet." });
    try {
      const payload = JSON.parse((await readBody(req)) || "{}");
      const img = payload.image || {};
      if (!img.data) return json(res, 400, { error: "No image data." });
      const out = await askGemini({
        messages: payload.messages || [],
        portfolio: payload.portfolio || {},
        templates: payload.templates || [],
        attachments: [{ mimeType: img.mime || "image/png", data: img.data }]
      });
      return json(res, 200, out);
    } catch (e) {
      return json(res, 502, { error: String(e.message || e).slice(0, 300) });
    }
  }
  if (url.pathname === "/api/transcribe") {
    if (req.method !== "POST") return json(res, 405, { error: "Use POST" });
    if (!KEY) return json(res, 503, { error: "AI is not configured yet." });
    try {
      const payload = JSON.parse((await readBody(req)) || "{}");
      const a = payload.audio || {};
      if (!a.data) return json(res, 400, { error: "No audio data." });
      const body = {
        systemInstruction: { parts: [{ text: "You transcribe short voice notes. Return only the spoken words in the language spoken (Arabic stays Arabic, English stays English). No quotes, no commentary. If nothing is intelligible, return an empty string." }] },
        contents: [{ role: "user", parts: [{ text: "Transcribe this voice note." }, { inlineData: { mimeType: a.mime || "audio/webm", data: a.data } }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 400 }
      };
      const text = await geminiFetch(API + MODEL + ":generateContent?key=" + encodeURIComponent(KEY), body);
      let out = {};
      try { out = JSON.parse(text); } catch (e) { throw new Error("bad gemini response"); }
      const cand = (out.candidates || [])[0];
      const part = cand && cand.content && cand.content.parts && cand.content.parts[0];
      return json(res, 200, { text: String((part && part.text) || "").trim() });
    } catch (e) {
      return json(res, 502, { error: String(e.message || e).slice(0, 300) });
    }
  }
  if (url.pathname === "/api/account") {
    try {
      const email = await verifiedEmail(req);
      if (!email) return json(res, 401, { error: "Sign in again to sync your portfolio." });
      if (req.method === "GET") {
        const doc = await storeGet(email);
        return json(res, 200, { email, data: doc });
      }
      if (req.method === "PUT" || req.method === "POST") {
        const payload = JSON.parse((await readBody(req)) || "{}");
        if (!payload.data || typeof payload.data !== "object") return json(res, 400, { error: "No data." });
        await storePut(email, payload.data);
        return json(res, 200, { ok: true, email });
      }
      return json(res, 405, { error: "Use GET or PUT" });
    } catch (e) {
      return json(res, 502, { error: String(e.message || e).slice(0, 300) });
    }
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
  const legalPages = { "/legal/privacy": "legal/privacy.html", "/legal/terms": "legal/terms.html", "/privacy": "legal/privacy.html", "/terms": "legal/terms.html" };
  if (legalPages[url.pathname]) return serveFile(res, path.join(ROOT, legalPages[url.pathname]));
  const safe = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(ROOT, safe);
  if (filePath.startsWith(ROOT) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    return serveFile(res, filePath);
  }
  return serveFile(res, path.join(ROOT, "index.html"));
});

server.listen(PORT, () => console.log("PortfolioGenie on " + PORT + " (ai=" + Boolean(KEY) + ")"));
