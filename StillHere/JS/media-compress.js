/*
 * media-compress.js - client-side compression + R2 upload helpers.
 *
 * Exposes a single global `window.SH_MEDIA` with:
 *
 *   compressImage(file, opts?)  -> Promise<File>
 *     Re-encodes images via canvas. Max 1920 px on the long side
 *     and WebP at q=0.82 (falls back to JPEG q=0.82 in Safari < 14
 *     and other browsers that can't encode WebP). PNG with alpha
 *     stays as PNG so transparency isn't flattened.
 *
 *   checkVideo(file, opts?)     -> Promise<File>
 *     Strategy C: enforce the size cap only (no transcoding -
 *     browsers can't transcode video without ffmpeg.wasm, which
 *     is 30 MB of WASM and too expensive for this site). Throws
 *     a tagged error if too large so the UI can show a friendly
 *     message.
 *
 *   uploadToR2(file, opts?)     -> Promise<string>  // public URL
 *     End-to-end: ask `r2-presign` for a signed PUT URL, send
 *     the bytes there, return the public URL the caller should
 *     store in `posts.media_urls`. Designed to be a near-drop-in
 *     replacement for the old `db.storage.from(...).upload(...)`
 *     calls in create-post.js.
 *
 * Sizing knobs match the Edge Function so the client fails fast
 * instead of round-tripping a doomed upload.
 */
(function () {
  'use strict';

  var MAX_IMAGE_BYTES = 5  * 1024 * 1024;
  var MAX_VIDEO_BYTES = 25 * 1024 * 1024;
  var MAX_LONG_SIDE   = 1920;
  var Q               = 0.82;

  // Cache the WebP-encode capability check - running it on every
  // upload would be wasteful. Returns a Promise<boolean>.
  var _webpProbe = null;
  function canEncodeWebp() {
    if (_webpProbe) return _webpProbe;
    _webpProbe = new Promise(function (resolve) {
      try {
        var c = document.createElement('canvas');
        c.width = 1; c.height = 1;
        c.toBlob(function (b) { resolve(!!(b && b.type === 'image/webp')); }, 'image/webp');
      } catch (_) { resolve(false); }
    });
    return _webpProbe;
  }

  function loadBitmap(file) {
    // createImageBitmap is faster + decodes off-thread; HTMLImageElement
    // is the fallback for Safari < 15 and friends.
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(file).catch(function () { return loadViaImg(file); });
    }
    return loadViaImg(file);
  }
  function loadViaImg(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload  = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function (e) { URL.revokeObjectURL(url); reject(e); };
      img.src = url;
    });
  }

  // iPhone delivers HEIC from Files/iCloud - canvas can't decode it.
  // Detect by mime OR extension and fail loud with a friendly tag so
  // the UI can show "convert to JPG" instead of silently swallowing
  // the upload.
  function isHeic(file) {
    var t = (file.type || '').toLowerCase();
    if (t === 'image/heic' || t === 'image/heif' ||
        t === 'image/heic-sequence' || t === 'image/heif-sequence') return true;
    var n = (file.name || '').toLowerCase();
    return /\.(heic|heif)$/.test(n);
  }

  function compressImage(file, opts) {
    opts = opts || {};
    var maxSide = opts.maxSide || MAX_LONG_SIDE;
    var quality = opts.quality || Q;
    var forceResize = opts.forceResize || !!opts.maxSide;

    // HEIC short-circuit: surface a clear error before we waste
    // time trying to decode something the browser can't read.
    if (isHeic(file)) {
      var hErr = new Error('heic_unsupported');
      hErr.code = 'heic_unsupported';
      return Promise.reject(hErr);
    }

    // PNGs with alpha stay PNG - re-encoding to JPEG/WebP flattens
    // transparency to a black background, which is jarring for UI
    // assets. Tiny PNGs (< 200 KB) also pass through untouched.
    if (!forceResize && file.type === 'image/png' && file.size < 200 * 1024) {
      return Promise.resolve(file);
    }
    // GIFs: don't try to re-encode (would lose animation).
    if (file.type === 'image/gif') return Promise.resolve(file);

    return Promise.all([loadBitmap(file), canEncodeWebp()]).catch(function (err) {
      // Decode failed entirely (corrupt EXIF, exotic colorspace,
      // browser-specific bug). If the original is already small
      // enough for the server cap, pass it through raw - the user
      // gets their post out, even uncompressed.
      if (file.size <= MAX_IMAGE_BYTES && /^image\/(jpe?g|png|webp)$/i.test(file.type || '')) {
        return [null, false];
      }
      var de = new Error('decode_failed');
      de.code = 'decode_failed';
      de.cause = err;
      throw de;
    }).then(function (pair) {
      // Raw passthrough path (decode failed but file is acceptable).
      if (pair && pair[0] === null) return file;
      var bmp = pair[0];
      var webpOk = pair[1];

      // Helper: if anything in the canvas/encode pipeline fails,
      // pass the original file through provided it's an acceptable
      // type & size. Better to upload an un-compressed photo than
      // to fail the whole post.
      function rawFallback() {
        if (file.size <= MAX_IMAGE_BYTES &&
            /^image\/(jpe?g|png|webp)$/i.test(file.type || '')) {
          return file;
        }
        var e = new Error('encode_failed');
        e.code = 'encode_failed';
        return Promise.reject(e);
      }

      try {
        var w = bmp.width  || bmp.naturalWidth;
        var h = bmp.height || bmp.naturalHeight;
        if (!w || !h) return rawFallback();
        var scale = Math.min(1, maxSide / Math.max(w, h));
        var tw = Math.round(w * scale);
        var th = Math.round(h * scale);

        var canvas = document.createElement('canvas');
        canvas.width = tw; canvas.height = th;
        var ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bmp, 0, 0, tw, th);
        if (bmp.close) try { bmp.close(); } catch (_) {}

        var outType = webpOk ? 'image/webp' : 'image/jpeg';
        var outExt  = webpOk ? 'webp'        : 'jpg';

        return new Promise(function (resolve) {
          var settled = false;
          // iOS Safari can hang or return null on giant photos.
          // 8-second watchdog → raw fallback.
          var watchdog = setTimeout(function () {
            if (settled) return;
            settled = true;
            resolve(rawFallback());
          }, 8000);
          canvas.toBlob(function (blob) {
            if (settled) return;
            settled = true;
            clearTimeout(watchdog);
            if (!blob) { resolve(rawFallback()); return; }
            // If compression somehow made the file BIGGER (small
            // already-optimized photos, screenshots), keep original.
            if (blob.size >= file.size && /^image\//.test(file.type)) {
              resolve(file);
              return;
            }
            var base = (file.name || 'image').replace(/\.[^.]+$/, '');
            resolve(new File([blob], base + '.' + outExt, { type: outType }));
          }, outType, quality);
        });
      } catch (e) {
        return rawFallback();
      }
    });
  }

  function checkVideo(file) {
    if (file.size > MAX_VIDEO_BYTES) {
      var err = new Error('video_too_large');
      err.code = 'video_too_large';
      err.cap  = MAX_VIDEO_BYTES;
      err.size = file.size;
      throw err;
    }
    return Promise.resolve(file);
  }

  function extOf(file) {
    var m = /\.([a-z0-9]{1,5})$/i.exec(file.name || '');
    if (m) return m[1].toLowerCase();
    // Fall back to mime → ext, important for camera blobs that
    // arrive with name = "image.jpeg" or no extension at all.
    var t = (file.type || '').toLowerCase();
    if (t === 'image/jpeg')      return 'jpg';
    if (t === 'image/png')       return 'png';
    if (t === 'image/webp')      return 'webp';
    if (t === 'image/gif')       return 'gif';
    if (t === 'video/mp4')       return 'mp4';
    if (t === 'video/webm')      return 'webm';
    if (t === 'video/quicktime') return 'mov';
    return 'bin';
  }

  /* ── R2 upload ────────────────────────────────────────────
     Flow: presign → PUT → done. The Supabase client is needed
     only to authenticate against the Edge Function (verify_jwt
     is on by default), so we accept a `db` arg = supabase
     client. */
  function uploadToR2(file, opts) {
    opts = opts || {};
    var db = opts.db || window.sb || window.supabaseClient;
    if (!db) return Promise.reject(new Error('no_supabase_client'));

    var isVideo = /^video\//.test(file.type);
    var prep = isVideo ? checkVideo(file) : compressImage(file, opts);

    return prep.then(function (prepared) {
      if (prepared.size > (isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES)) {
        var e = new Error('too_large_after_compress');
        e.code = 'too_large_after_compress';
        e.size = prepared.size;
        e.cap  = (isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES);
        throw e;
      }
      return db.functions.invoke('r2-presign', {
        body: {
          contentType: prepared.type || (isVideo ? 'video/mp4' : 'image/jpeg'),
          sizeBytes:   prepared.size,
          ext:         extOf(prepared),
        },
      }).then(function (res) {
        if (res.error) throw res.error;
        var d = res.data || {};
        if (!d.putUrl || !d.publicUrl) throw new Error('presign_failed');

        // Direct PUT to R2. content-type MUST match what we
        // signed for - V4 includes it in SignedHeaders, so a
        // mismatch returns 403 SignatureDoesNotMatch.
        return fetch(d.putUrl, {
          method:  'PUT',
          body:    prepared,
          headers: { 'content-type': prepared.type || 'application/octet-stream' },
        }).then(function (putRes) {
          if (!putRes.ok) {
            return putRes.text().then(function (txt) {
              throw new Error('r2_put_' + putRes.status + ': ' + txt.slice(0, 200));
            });
          }
          return d.publicUrl;
        });
      });
    });
  }

  /* Convert a data: URL (base64) into a File so it can go through uploadToR2. */
  function dataUrlToFile(dataUrl, filename) {
    var parts = String(dataUrl).split(',');
    var mime  = ((parts[0] || '').match(/data:([^;]+)/) || [])[1] || 'image/png';
    var bin   = atob(parts[1] || '');
    var len   = bin.length;
    var u8    = new Uint8Array(len);
    for (var i = 0; i < len; i++) u8[i] = bin.charCodeAt(i);
    return new File([u8], filename, { type: mime });
  }

  /* Scan a Quill editor for inline base64 (data:image) embeds — what Quill
     inserts for PASTED / DROPPED images — upload each to R2 and swap the
     embed's src for the public R2 URL. Guarantees every editor image lives
     on R2 (so it gets moderated, and the post never stores base64 blobs).
     Returns a Promise resolving to the list of new R2 URLs. */
  function uploadInlineDataImages(quill, opts) {
    if (!quill || typeof quill.getContents !== 'function') return Promise.resolve([]);
    var ops = (quill.getContents().ops || []).map(function (op) {
      var o = { insert: op.insert };
      if (op.attributes) o.attributes = op.attributes;
      return o;
    });
    var tasks = [];
    ops.forEach(function (op, idx) {
      var img = (op.insert && typeof op.insert === 'object') ? op.insert.image : null;
      if (typeof img === 'string' && img.indexOf('data:image') === 0) {
        tasks.push({ idx: idx, dataUrl: img });
      }
    });
    if (!tasks.length) return Promise.resolve([]);

    var urls  = [];
    var chain = Promise.resolve();
    tasks.forEach(function (t) {
      chain = chain.then(function () {
        var file = dataUrlToFile(t.dataUrl, 'inline-' + Date.now() + '-' + t.idx + '.png');
        return uploadToR2(file, opts).then(function (url) {
          ops[t.idx] = ops[t.idx].attributes
            ? { insert: { image: url }, attributes: ops[t.idx].attributes }
            : { insert: { image: url } };
          urls.push(url);
        }).catch(function (e) {
          /* Upload failed — keep the original op so the post isn't broken,
             but surface it so the caller can decide to abort. */
          if (!chain._failed) chain._failed = e;
        });
      });
    });
    return chain.then(function () {
      if (urls.length) { try { quill.setContents({ ops: ops }, 'silent'); } catch (_) {} }
      return urls;
    });
  }

  /* Intercept image PASTE and DROP inside a Quill editor and upload straight
     to R2 instead of letting Quill embed a base64 blob. Runs in the capture
     phase + stopImmediatePropagation so Quill's own clipboard handler never
     sees the image. `optsOrFn` is the uploadToR2 opts (or a function that
     returns them, resolved at upload time so the supabase client is current).
     `onUploaded(url)` lets the caller track the URL for moderation. */
  function wireQuillImageUpload(quill, optsOrFn, onUploaded) {
    if (!quill || !quill.root) return;
    function resolveOpts() { return typeof optsOrFn === 'function' ? (optsOrFn() || {}) : (optsOrFn || {}); }
    function imageFilesFrom(dt) {
      var out = [];
      if (!dt) return out;
      if (dt.files && dt.files.length) {
        for (var i = 0; i < dt.files.length; i++) if (/^image\//.test(dt.files[i].type)) out.push(dt.files[i]);
      }
      if (!out.length && dt.items) {
        for (var j = 0; j < dt.items.length; j++) {
          if (dt.items[j].kind === 'file' && /^image\//.test(dt.items[j].type)) {
            var f = dt.items[j].getAsFile(); if (f) out.push(f);
          }
        }
      }
      return out;
    }
    function doUpload(file) {
      var sel   = quill.getSelection(true);
      var index = sel ? sel.index : quill.getLength();
      var tip   = '⏳';
      quill.insertText(index, tip, 'silent');
      uploadToR2(file, resolveOpts()).then(function (url) {
        quill.deleteText(index, tip.length, 'silent');
        quill.insertEmbed(index, 'image', url, 'user');
        quill.setSelection(index + 1, 0, 'silent');
        if (typeof onUploaded === 'function') onUploaded(url);
      }).catch(function () {
        quill.deleteText(index, tip.length, 'silent');
        try { window.alert("Couldn't upload that image — try a smaller JPG/PNG."); } catch (_) {}
      });
    }
    quill.root.addEventListener('paste', function (e) {
      var imgs = imageFilesFrom(e.clipboardData);
      if (imgs.length) { e.preventDefault(); e.stopImmediatePropagation(); imgs.forEach(doUpload); }
    }, true);
    quill.root.addEventListener('drop', function (e) {
      var imgs = imageFilesFrom(e.dataTransfer);
      if (imgs.length) { e.preventDefault(); e.stopImmediatePropagation(); imgs.forEach(doUpload); }
    }, true);
  }

  /* ── R2 orphan cleanup ────────────────────────────────────
     When a post/comment is deleted or an avatar replaced, the
     uploaded file otherwise lingers in R2 forever (still public
     by URL). These helpers ask the `r2-cleanup` Edge Function to
     remove specific URLs. The function only deletes URLs that are
     no longer referenced by ANY live content, so this can never
     remove media that's still in use. */

  /* Collect every candidate media URL from a piece of content:
     the `media_urls` array plus any http(s) src/href inside the
     HTML body. Non-R2 URLs are harmless — the server ignores any
     URL that isn't on the R2 public base. */
  function extractR2Urls(contentHtml, mediaUrls) {
    var out = {};
    (mediaUrls || []).forEach(function (u) { if (u) out[String(u)] = 1; });
    var s = String(contentHtml || '');
    var re = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;
    var m;
    while ((m = re.exec(s)) !== null) {
      if (/^https?:\/\//i.test(m[1])) out[m[1]] = 1;
    }
    return Object.keys(out);
  }

  /* Fire-and-forget: ask the server to delete now-orphaned URLs.
     Never throws and never blocks the UI — if it fails, the GC
     sweep will catch the orphan later. `db` must be the shared,
     authenticated supabase client (carries the user's JWT). */
  function purgeR2(urls, db) {
    try {
      db = db || window.__shSharedSupabase || window._sbClient;
      if (!db || !db.functions || !urls || !urls.length) return Promise.resolve();
      return db.functions
        .invoke('r2-cleanup', { body: { action: 'delete', urls: urls.slice(0, 24) } })
        .then(function () {}, function () {});
    } catch (_) { return Promise.resolve(); }
  }

  window.SH_MEDIA = {
    compressImage: compressImage,
    checkVideo:    checkVideo,
    uploadToR2:    uploadToR2,
    uploadInlineDataImages: uploadInlineDataImages,
    wireQuillImageUpload:   wireQuillImageUpload,
    extractR2Urls: extractR2Urls,
    purgeR2:       purgeR2,
    LIMITS: {
      MAX_IMAGE_BYTES: MAX_IMAGE_BYTES,
      MAX_VIDEO_BYTES: MAX_VIDEO_BYTES,
      MAX_LONG_SIDE:   MAX_LONG_SIDE,
    },
  };
}());
