/**
 * AdmireDworld Travel — MANUAL Blog module
 * ------------------------------------------
 * NEW FEATURE — does not touch blog.js (the AI daily blog) or any other
 * existing module. Mounted in server.js BEFORE the AI blog router:
 *
 *   app.use("/api/blog", require("./blog-manual"));
 *   app.use("/api/blog", require("./blog"));
 *
 * What it does
 * ------------
 * Lets the admin WRITE a blog post by hand from the Admin Dashboard
 * ("Write Blog" tab): title, rich-text article (bold, headings, lists,
 * links, inline images), a cover image upload, optional summary, date and
 * Published / Draft status. Published posts show up on the public site's
 * Blog tab together with the AI posts, and open on the same /blog/<slug>
 * page.
 *
 * Why a separate store
 * --------------------
 * Manual posts live in their own store ("blogmanual"), NOT inside the AI
 * blog's store. That way the AI's "one post per day", 60-post cap and
 * duplicate checks can never skip, trim or replace a hand-written post.
 *
 * Storage: store.js, exactly like bookings/offers — MongoDB when
 * MONGODB_URI is set (permanent), local JSON file otherwise.
 *
 * Images: JPG / PNG / WEBP / GIF, max 3 MB, validated by real file bytes
 * (SVG deliberately not allowed). Stored base64 via store.js (same method
 * as offers.js) and served from /api/blog/image/:id.
 *
 * Endpoints (all under /api/blog)
 * -------------------------------
 *   PUBLIC
 *   GET    /list                     -> AI posts + published manual posts, newest first
 *   GET    /mb-xxxx                  -> one published manual post
 *   GET    /image/:id                -> an uploaded image (cover or inline)
 *   ADMIN  (x-admin-key header or ?adminKey= — same ADMIN_KEY as every admin route)
 *   GET    /admin/manual             -> every manual post incl. drafts (full content, for editing)
 *   POST   /admin/manual             -> multipart: title, content, summary, date, status, image(file)
 *   PUT    /admin/manual/:id         -> multipart: same fields (+ removeImage="true")
 *   POST   /admin/manual/inline-image-> multipart: image(file) -> { url } to place inside the article
 *   DELETE /mb-xxxx                  -> delete a manual post + its images
 *   (DELETE / GET of AI post ids fall through untouched to blog.js)
 *
 * Optional env var: BACKEND_PUBLIC_URL (e.g. https://tourpackagewala-backend.onrender.com).
 * If not set, Render's RENDER_EXTERNAL_URL or the request's own host is used,
 * so image links work with no extra setup.
 */

const express = require("express");
const multer = require("multer");
const rateLimit = require("express-rate-limit");
const store = require("./store");
const aiBlog = require("./blog"); // only to READ the AI posts (list merge + slug uniqueness)

const router = express.Router();

const ADMIN_KEY = process.env.ADMIN_KEY || "";
const STORE_NAME = "blogmanual";
const MAX_IMAGE_BYTES = 3 * 1024 * 1024; // 3 MB
const MAX_CONTENT_BYTES = 1.5 * 1024 * 1024; // article HTML (text) limit
const MAX_TITLE_LEN = 150;
const MAX_SUMMARY_LEN = 300;
const MAX_MANUAL_POSTS = 300;
const LIST_LIMIT = 50;

/* ---------- small helpers ---------- */
function checkAdmin(req, res) {
  const adminKey = req.query.adminKey || req.headers["x-admin-key"] || (req.body || {}).adminKey;
  if (ADMIN_KEY && adminKey !== ADMIN_KEY) {
    res.status(401).json({ error: "Invalid admin key." });
    return false;
  }
  return true;
}

function isAdminRequest(req) {
  const adminKey = req.query.adminKey || req.headers["x-admin-key"];
  return !ADMIN_KEY || adminKey === ADMIN_KEY;
}

const newPostId = () => "mb-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const newImageId = () => "bi-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const isPostId = (id) => /^mb-[a-z0-9]+$/i.test(String(id || ""));
const isImageId = (id) => /^bi-[a-z0-9]+$/i.test(String(id || ""));
const imgKey = (id) => `blogimg-${id}`;

function todayKey() {
  const now = new Date();
  const ist = new Date(now.getTime() + (5.5 * 60 - now.getTimezoneOffset()) * 60000);
  return ist.toISOString().slice(0, 10);
}

function validDateKey(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return null;
  const d = new Date(s + "T00:00:00Z");
  return isNaN(d.getTime()) ? null : s;
}

function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

function baseUrl(req) {
  const env = (process.env.BACKEND_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
  if (env) return env;
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
  return `${proto}://${req.get("host")}`;
}

// Detect the REAL image type from the file's first bytes (never trust the
// browser-supplied mimetype/extension alone). Same approach as offers.js.
function sniffImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf.slice(1, 4).toString("latin1") === "PNG") return "image/png";
  if (buf.slice(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (buf.slice(0, 4).toString("latin1") === "RIFF" && buf.slice(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

/* ---------- HTML escaping / entity helpers ---------- */
const escapeHtml = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function decodeBasicEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

/* ---------- HTML sanitizer (whitelist, no external dependency) ----------
   The editor produces HTML, and the public site inserts it with innerHTML,
   so everything is cleaned here on the SERVER before it is saved: only the
   tags below survive, every attribute except a validated <a href> / <img
   src, alt> is dropped, <script>/<style>/event handlers/javascript: links
   can never get through, and tags are re-balanced so a stray unclosed tag
   can't break the page layout. */
const ALLOWED_TAGS = new Set(["p", "br", "h2", "h3", "h4", "strong", "em", "u", "ul", "ol", "li", "blockquote", "a", "img", "hr"]);
const VOID_TAGS = new Set(["br", "hr", "img"]);
const TAG_ALIAS = { b: "strong", i: "em", div: "p", h1: "h2", h5: "h4", h6: "h4" };

function parseAttrs(str) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(str || ""))) {
    const name = m[1].toLowerCase();
    const val = m[2] != null ? m[2] : m[3] != null ? m[3] : m[4] != null ? m[4] : "";
    if (!(name in attrs)) attrs[name] = decodeBasicEntities(val);
  }
  return attrs;
}

function cleanLink(href) {
  const v = String(href || "").replace(/[\u0000-\u001f\u007f\s]+/g, "").slice(0, 2000);
  if (/^(https?:\/\/|mailto:|tel:|\/(?!\/)|#)/i.test(v)) return v;
  return null;
}

function cleanImageSrc(src) {
  const v = String(src || "").replace(/[\u0000-\u001f\u007f\s]+/g, "").slice(0, 2000);
  // Our own uploaded images: always stored as a relative path so they keep
  // working if the backend's address ever changes (made absolute on output).
  const own = /\/api\/blog\/image\/(bi-[a-z0-9]+)(?:\?[^#]*)?$/i.exec(v);
  if (own) return `/api/blog/image/${own[1]}`;
  if (/^https:\/\//i.test(v)) return v; // external https image
  return null;
}

function sanitizeHtml(input) {
  let html = String(input || "");
  html = html.replace(/<!--[\s\S]*?-->/g, "");
  html = html.replace(/<(script|style|iframe|object|embed|svg|math|template|noscript|form|textarea|select|button)\b[\s\S]*?<\/\1\s*>/gi, "");

  const out = [];
  const stack = [];
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  const pushText = (t) => {
    if (t) out.push(t.replace(/&(?!#?[a-zA-Z0-9]+;)/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
  };

  let last = 0;
  let m;
  while ((m = tagRe.exec(html))) {
    pushText(html.slice(last, m.index));
    last = tagRe.lastIndex;

    const closing = m[1] === "/";
    let tag = m[2].toLowerCase();
    tag = TAG_ALIAS[tag] || tag;
    if (!ALLOWED_TAGS.has(tag)) continue; // unknown tag: drop the tag, keep its inner text

    if (closing) {
      if (VOID_TAGS.has(tag)) continue;
      const idx = stack.lastIndexOf(tag);
      if (idx === -1) continue; // closing tag with no opener: drop
      while (stack.length - 1 > idx) out.push(`</${stack.pop()}>`);
      stack.pop();
      out.push(`</${tag}>`);
      continue;
    }

    const attrs = parseAttrs(m[3]);
    if (tag === "a") {
      const href = cleanLink(attrs.href);
      if (!href) continue; // no safe href: drop the tag, keep the text
      out.push(`<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">`);
      stack.push("a");
    } else if (tag === "img") {
      const src = cleanImageSrc(attrs.src);
      if (!src) continue;
      const alt = String(attrs.alt || "").slice(0, 200);
      out.push(`<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy">`);
    } else if (VOID_TAGS.has(tag)) {
      out.push(`<${tag}>`);
    } else {
      // An unclosed <li>/<p> is closed by the next one, instead of nesting inside it.
      if ((tag === "li" || tag === "p") && stack[stack.length - 1] === tag) out.push(`</${stack.pop()}>`);
      out.push(`<${tag}>`);
      stack.push(tag);
    }
  }
  pushText(html.slice(last));
  while (stack.length) out.push(`</${stack.pop()}>`);

  return out.join("").trim();
}

function htmlToPlainText(html) {
  const withBreaks = String(html || "")
    .replace(/<\/(p|h2|h3|h4|li|blockquote)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<hr\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeBasicEntities(withBreaks)
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

function cutAtWord(text, max) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut) + "…";
}

// Ids of every image used inside an article's (sanitized) HTML.
function imageIdsIn(html) {
  const ids = new Set();
  const re = /\/api\/blog\/image\/(bi-[a-z0-9]+)/gi;
  let m;
  while ((m = re.exec(String(html || "")))) ids.add(m[1]);
  return ids;
}

/* ---------- data access ---------- */
async function loadManual() {
  const data = await store.load(STORE_NAME, { posts: [] });
  if (!data || !Array.isArray(data.posts)) return { posts: [] };
  return data;
}
const saveManual = (data) => store.save(STORE_NAME, data);

async function allExistingSlugs(manualData) {
  const slugs = new Set(manualData.posts.map((p) => p.slug));
  try {
    const ai = await aiBlog.loadData();
    (ai.posts || []).forEach((p) => p.slug && slugs.add(p.slug));
  } catch {
    /* AI posts unavailable — manual slugs alone are still unique among themselves */
  }
  return slugs;
}

async function blankImage(id) {
  // store.js has no delete, so blank the payload (same trick as offers.js).
  try {
    await store.save(imgKey(id), { data: "", mime: "", size: 0, deleted: true });
  } catch (e) {
    console.error("blog-manual: could not clear image", id, e.message);
  }
}

/* ---------- output shapes ---------- */
// Make our relative image paths absolute, so they load on the public site
// (hosted on a different domain than this backend).
function absolutizeContent(html, base) {
  return String(html || "").replace(/src="\/api\/blog\/image\//g, `src="${base}/api/blog/image/`);
}

function coverUrl(post, base) {
  return post.coverImageId ? `${base}/api/blog/image/${post.coverImageId}?v=${post.coverVersion || 1}` : null;
}

// What the PUBLIC website receives. The site inserts title/excerpt/content
// with innerHTML (same as for AI posts), so title + excerpt are HTML-escaped
// here and content is already sanitized.
function publicView(post, base) {
  return {
    id: post.id,
    source: "manual",
    format: "html",
    date: post.date,
    topic: escapeHtml(post.title),
    title: escapeHtml(post.title),
    excerpt: escapeHtml(post.summary || cutAtWord(post.contentText, 160)),
    content: absolutizeContent(post.content, base),
    imageUrl: coverUrl(post, base),
    slug: post.slug,
    metaTitle: (post.metaTitle || `${post.title} | AdmireDworld Travel Blog`).slice(0, 65),
    metaDescription: post.summary || cutAtWord(post.contentText, 155),
    keywords: [],
    relatedSlugs: [],
    createdAt: post.createdAt,
    updatedAt: post.updatedAt || post.createdAt,
  };
}

// What the ADMIN dashboard receives (raw title so it can be edited).
function adminView(post, base) {
  return {
    id: post.id,
    title: post.title,
    summary: post.summary || "",
    date: post.date,
    status: post.status,
    slug: post.slug,
    content: absolutizeContent(post.content, base),
    imageUrl: coverUrl(post, base),
    hasCover: !!post.coverImageId,
    createdAt: post.createdAt,
    updatedAt: post.updatedAt || post.createdAt,
  };
}

/* ---------- multer (memory, image only) ---------- */
function makeUploader() {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fieldSize: MAX_CONTENT_BYTES, fields: 20 },
    fileFilter: (req, file, cb) => {
      if (/^image\/(jpeg|png|webp|gif)$/i.test(file.mimetype || "")) return cb(null, true);
      cb(new Error("Only JPG, PNG, WEBP or GIF images are allowed."));
    },
  }).single("image");
}
const uploadImage = makeUploader();

function runUpload(req, res, next) {
  uploadImage(req, res, (err) => {
    if (err) {
      let msg = err.message || "Upload failed.";
      if (err.code === "LIMIT_FILE_SIZE") msg = "Image is too large (max 3 MB).";
      else if (err.code === "LIMIT_FIELD_VALUE") msg = "The article is too long to save. Please shorten it.";
      return res.status(400).json({ error: msg });
    }
    next();
  });
}

const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests. Please try again in a few minutes." },
});

// Saves an uploaded image, returns its new id (or throws with a user-facing message).
async function storeUploadedImage(file) {
  const mime = sniffImageType(file.buffer);
  if (!mime) {
    const e = new Error("This file is not a valid JPG/PNG/WEBP/GIF image.");
    e.userFacing = true;
    throw e;
  }
  const id = newImageId();
  await store.save(imgKey(id), {
    data: file.buffer.toString("base64"),
    mime,
    size: file.size,
    filename: file.originalname,
  });
  return id;
}

/* =====================  PUBLIC  ===================== */

// AI posts + published manual posts, newest first. If anything about the
// manual side fails, fall through (next) to the original AI-only /list in
// blog.js so the public blog never breaks because of this module.
router.get("/list", async (req, res, next) => {
  try {
    const base = baseUrl(req);
    const [ai, manual] = await Promise.all([aiBlog.loadData(), loadManual()]);
    const aiPosts = (ai.posts || []).slice(0, 30);
    const manualPosts = manual.posts
      .filter((p) => p.status === "published")
      .map((p) => publicView(p, base));
    const stamp = (p) => String(p.createdAt || p.date || "");
    const merged = [...aiPosts, ...manualPosts].sort((a, b) => stamp(b).localeCompare(stamp(a))).slice(0, LIST_LIMIT);
    res.json({ ok: true, posts: merged });
  } catch (err) {
    console.error("blog-manual: /list failed, falling back to AI-only list:", err.message);
    next();
  }
});

// Uploaded images (cover + inline). Helmet's default Cross-Origin-Resource-
// Policy would stop the Vercel-hosted site from showing images served by this
// Render backend, so it's explicitly relaxed (same as offers.js).
router.get("/image/:id", async (req, res) => {
  try {
    if (!isImageId(req.params.id)) return res.status(400).end();
    const rec = await store.load(imgKey(req.params.id), null);
    if (!rec || !rec.data) return res.status(404).end();
    const buf = Buffer.from(rec.data, "base64");
    res.setHeader("Content-Type", rec.mime || "image/jpeg");
    res.setHeader("Content-Length", buf.length);
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable"); // every new upload gets a new id
    res.end(buf);
  } catch (err) {
    console.error("blog-manual: image serve failed:", err.message);
    res.status(500).end();
  }
});

/* =====================  ADMIN  ===================== */

router.get("/admin/manual", async (req, res) => {
  if (!checkAdmin(req, res)) return;
  try {
    const base = baseUrl(req);
    const { posts } = await loadManual();
    const sorted = [...posts].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    res.json({ ok: true, posts: sorted.map((p) => adminView(p, base)) });
  } catch (err) {
    console.error("blog-manual: admin list failed:", err.message);
    res.status(500).json({ error: "Could not load manual blog posts." });
  }
});

// Upload an image to place INSIDE an article (editor's "Image" button).
router.post("/admin/manual/inline-image", writeLimiter, (req, res) => {
  if (!checkAdmin(req, res)) return;
  runUpload(req, res, async () => {
    try {
      if (!req.file) return res.status(400).json({ error: "Please choose an image (field name: image)." });
      const id = await storeUploadedImage(req.file);
      const path = `/api/blog/image/${id}`;
      res.json({ ok: true, id, path, url: `${baseUrl(req)}${path}` });
    } catch (e) {
      if (e.userFacing) return res.status(400).json({ error: e.message });
      console.error("blog-manual: inline image failed:", e.message);
      res.status(500).json({ error: "Could not upload the image. Please try again." });
    }
  });
});

// Reads + validates the text fields shared by create and update.
function readFields(req, { requireAll }) {
  const body = req.body || {};
  const title = String(body.title || "").replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_LEN);
  if (!title) return { error: "Please enter a title." };

  const content = sanitizeHtml(body.content);
  const contentText = htmlToPlainText(content);
  if (contentText.length < 20 && !/<img\b/i.test(content)) {
    return { error: "Please write the article (at least a couple of sentences)." };
  }

  const summary = String(body.summary || "").replace(/\s+/g, " ").trim().slice(0, MAX_SUMMARY_LEN);
  const status = String(body.status || "published") === "draft" ? "draft" : "published";
  const date = validDateKey(body.date) || (requireAll ? todayKey() : null);

  return { title, content, contentText, summary, status, date };
}

router.post("/admin/manual", writeLimiter, (req, res) => {
  if (!checkAdmin(req, res)) return;
  runUpload(req, res, async () => {
    try {
      const f = readFields(req, { requireAll: true });
      if (f.error) return res.status(400).json({ error: f.error });

      const data = await loadManual();
      if (data.posts.length >= MAX_MANUAL_POSTS) {
        return res.status(400).json({ error: `Maximum ${MAX_MANUAL_POSTS} manual posts saved. Please delete some old ones first.` });
      }

      // Save the image first; only then list the post, so a half-failed
      // upload can never leave a post pointing at a missing image.
      let coverImageId = null;
      if (req.file) coverImageId = await storeUploadedImage(req.file);

      const slugs = await allExistingSlugs(data);
      const baseSlug = slugify(f.title) || `blog-${f.date}`;
      let slug = baseSlug;
      let n = 2;
      while (slugs.has(slug)) slug = `${baseSlug}-${n++}`;

      const now = new Date().toISOString();
      const post = {
        id: newPostId(),
        source: "manual",
        title: f.title,
        summary: f.summary,
        content: f.content,
        contentText: f.contentText,
        status: f.status,
        date: f.date,
        slug,
        coverImageId,
        coverVersion: 1,
        createdAt: now,
        updatedAt: now,
      };

      data.posts.unshift(post);
      await saveManual(data);
      res.json({ ok: true, post: adminView(post, baseUrl(req)) });
    } catch (e) {
      if (e.userFacing) return res.status(400).json({ error: e.message });
      console.error("blog-manual: create failed:", e.message);
      res.status(500).json({ error: "Could not save the blog post. Please try again." });
    }
  });
});

router.put("/admin/manual/:id", writeLimiter, (req, res) => {
  if (!checkAdmin(req, res)) return;
  runUpload(req, res, async () => {
    try {
      if (!isPostId(req.params.id)) return res.status(400).json({ error: "Invalid post id." });
      const f = readFields(req, { requireAll: false });
      if (f.error) return res.status(400).json({ error: f.error });

      const data = await loadManual();
      const post = data.posts.find((p) => p.id === req.params.id);
      if (!post) return res.status(404).json({ error: "Post not found." });

      const oldCover = post.coverImageId;
      const oldInline = imageIdsIn(post.content);

      let newCover = oldCover;
      if (req.file) newCover = await storeUploadedImage(req.file);
      else if (String((req.body || {}).removeImage || "") === "true") newCover = null;

      post.title = f.title; // slug is kept on purpose, so an already-shared /blog/<slug> link never breaks
      post.summary = f.summary;
      post.content = f.content;
      post.contentText = f.contentText;
      post.status = f.status;
      if (f.date) post.date = f.date;
      post.coverImageId = newCover;
      if (newCover !== oldCover) post.coverVersion = (post.coverVersion || 1) + 1;
      post.updatedAt = new Date().toISOString();

      await saveManual(data);

      // Clean up images that are no longer used (after the post is safely saved).
      if (oldCover && oldCover !== newCover) await blankImage(oldCover);
      const stillUsed = imageIdsIn(post.content);
      for (const id of oldInline) if (!stillUsed.has(id)) await blankImage(id);

      res.json({ ok: true, post: adminView(post, baseUrl(req)) });
    } catch (e) {
      if (e.userFacing) return res.status(400).json({ error: e.message });
      console.error("blog-manual: update failed:", e.message);
      res.status(500).json({ error: "Could not update the blog post. Please try again." });
    }
  });
});

/* ======  routes shared with blog.js (only claim manual ids "mb-…") ====== */

router.get("/:id", async (req, res, next) => {
  if (!isPostId(req.params.id)) return next(); // AI post id -> blog.js handles it as before
  try {
    const { posts } = await loadManual();
    const post = posts.find((p) => p.id === req.params.id);
    if (!post || (post.status !== "published" && !isAdminRequest(req))) {
      return res.status(404).json({ error: "Post not found." });
    }
    res.json({ ok: true, post: publicView(post, baseUrl(req)) });
  } catch (err) {
    console.error("blog-manual: get-by-id failed:", err.message);
    res.status(500).json({ error: "Could not load post." });
  }
});

router.delete("/:id", (req, res, next) => (isPostId(req.params.id) ? writeLimiter(req, res, next) : next("route")));
router.delete("/:id", async (req, res, next) => {
  if (!isPostId(req.params.id)) return next(); // AI post id -> blog.js handles it as before
  if (!checkAdmin(req, res)) return;
  try {
    const data = await loadManual();
    const idx = data.posts.findIndex((p) => p.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: "Post not found." });
    const [removed] = data.posts.splice(idx, 1);
    await saveManual(data);

    const ids = imageIdsIn(removed.content);
    if (removed.coverImageId) ids.add(removed.coverImageId);
    for (const id of ids) await blankImage(id);

    res.json({ ok: true, deletedId: removed.id });
  } catch (err) {
    console.error("blog-manual: delete failed:", err.message);
    res.status(500).json({ error: "Could not delete post." });
  }
});

module.exports = router;
module.exports.sanitizeHtml = sanitizeHtml; // exported for testing
