# Manual Blog (write blogs by hand) — setup & usage

## What was added
- **Backend:** `blog-manual.js` (new) + 1 line group in `server.js` that mounts it **before** the AI blog router.
  `blog.js` (the AI daily blog) is **not changed**.
- **Frontend / Admin:** `admin.html` → new sidebar tab **"Write Blog (Manual)"**; `script.js` + `style.css` →
  manual posts show on the public Blog tab and open on `/blog/<slug>` like AI posts.
- No new npm packages (uses the existing `multer`).

## How to use
1. Open the admin dashboard → **Write Blog (Manual)**.
2. Enter a title, (optional) short summary, upload a **cover image**, write the article in the editor
   (Bold / Italic / H2 / H3 / lists / quote / link / **Image** button to upload a picture inside the article).
3. Status **Published** = visible on the website immediately, **Draft** = saved but hidden.
4. Use **Edit** / **Delete** in the "Your manual posts" table any time.

On the website the newest post (manual or AI) is featured at the top; the rest appear under "Recent posts".

## Notes
- Images: JPG / PNG / WEBP / GIF, max 3 MB each (checked by real file contents).
- Posts and images are stored through `store.js` like bookings/offers: **permanent only if `MONGODB_URI` is set**
  (otherwise Render's free disk is wiped on restart — same as every other module).
- Optional env var `BACKEND_PUBLIC_URL` (e.g. `https://tourpackagewala-backend.onrender.com`). If not set,
  Render's `RENDER_EXTERNAL_URL` / the request host is used automatically.
- The article HTML is sanitized on the server (only safe tags kept; scripts/event handlers are removed).
