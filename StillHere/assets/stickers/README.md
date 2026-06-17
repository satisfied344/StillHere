# Stickers

Drop sticker images into **this folder** (`assets/stickers/`), then run the
generator so the picker can see them.

## Recommended format
- **.webp** or **.png** with a **transparent background**
- roughly **256×256 px** (they render at ~196 px in posts/comments)
- small files (stickers are downloaded by every visitor who opens the picker)

## ⚠️ Filenames: ASCII only, no spaces or parentheses
Use plain names like `sticker-01.webp`, `hug-cat.png`. **Avoid spaces, parentheses,
emoji and other non-ASCII characters.** Names like `1 (1).jpg` or `Sticker 🤍.jpg`
load fine locally but some of them **404 on Vercel's CDN** (spaces + `()` are a
fragile combo for static URLs), so a few stickers show up broken in production.

## How the picker finds them
The picker reads `manifest.json` in this folder — a plain list of filenames:

```json
["hug.webp", "heart.webp", "im-here.webp"]
```

You can edit `manifest.json` by hand, **or** regenerate it automatically:

```powershell
# from the repo root
pwsh tools/gen-stickers.ps1      # or:  powershell -File tools/gen-stickers.ps1
```

The script scans this folder for image files and rewrites `manifest.json`.

## No moderation
Stickers are a trusted, curated set, so they skip image moderation
(unlike user-uploaded photos). Keep the folder clean.
