# Stickers

Drop sticker images into **this folder** (`assets/stickers/`), then run the
generator so the picker can see them.

## Recommended format
- **.webp** or **.png** with a **transparent background**
- roughly **256×256 px** (they render at ~132 px in posts/comments)
- small files (stickers are downloaded by every visitor who opens the picker)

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
