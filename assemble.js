/* PlayCapture — ensamblaje HLS / DASH / MSE → blob descargable
 * Compartido por:
 *  - Chrome/Edge: pestaña motor oculta con offscreen.html (full APIs)
 *  - Firefox: scripts del event page (manifest.firefox.json)
 * Solo registra listener de mensajes si es el contexto motor (pestaña/offscreen/event page).
 */

const liveBlobs = new Map(); // blobUrl -> blob

async function fetchText(url, headers) {
  const res = await fetch(url, {
    headers: headers || {},
    credentials: "include",
    signal: AbortSignal.timeout(30000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} al obtener ${shortUrl(url)}`);
  return res.text();
}

/** Cabeceras reenviadas: las originales (Referer/Origin) + Referer fallback de la página. */
function mergeFetchHeaders(extra, pageUrl) {
  const out = {};
  if (extra && typeof extra === "object") {
    for (const [k, v] of Object.entries(extra)) {
      if (v) out[k] = v;
    }
  }
  if (!out.Referer && pageUrl) {
    try {
      const u = new URL(pageUrl);
      out.Referer = u.origin + "/";
      if (!out.Origin) out.Origin = u.origin;
    } catch (e) { /* ignore */ }
  }
  return out;
}

async function fetchBytes(url, range, extraHeaders) {
  const headers = mergeFetchHeaders(extraHeaders);
  if (range) headers.Range = range;
  // Con Range el body es pequeño; sin Range puede ser el vídeo completo (decenas de MB)
  const timeoutMs = range ? 45000 : 180000;
  const res = await fetch(url, {
    headers,
    credentials: "include",
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok && res.status !== 206) {
    const err = new Error(`HTTP ${res.status} al obtener ${shortUrl(url)}`);
    err.status = res.status;
    throw err;
  }
  return new Uint8Array(await res.arrayBuffer());
}

// Reintenta fallos transitorios de CDN/red (429/5xx/timeout). 4xx permanentes no.
// En 403: un reintento SIN Range (a veces el CDN rechaza el header) + headers ya incluidos.
async function fetchBytesRetry(url, range, extraHeaders, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetchBytes(url, range, extraHeaders);
    } catch (e) {
      lastErr = e;
      const code = e && e.status != null
        ? e.status
        : parseInt((/HTTP (\d+)/.exec(String((e && e.message) || "")) || [])[1] || "0", 10);
      // 403 con Range → un intento sin Range antes de rendirnos
      if (code === 403 && range && i === 0) {
        try {
          return await fetchBytes(url, null, extraHeaders);
        } catch (e2) {
          lastErr = e2;
        }
      }
      const permanent = code >= 400 && code < 500 && code !== 429 && code !== 408;
      if (permanent || i === attempts - 1) throw lastErr;
      await new Promise((r) => setTimeout(r, 250 * (i + 1) + Math.random() * 200));
    }
  }
  throw lastErr;
}

function shortUrl(url) {
  try {
    const u = new URL(url);
    return u.pathname.split("/").pop() || u.hostname;
  } catch (e) {
    return String(url).slice(0, 60);
  }
}

function resolveUrl(base, rel) {
  return new URL(rel, base).href;
}

function sanitize(name) {
  return (name || "video")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150) || "video";
}

function registerBlob(parts, mime) {
  const blob = new Blob(parts, { type: mime || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  liveBlobs.set(url, blob);
  return url;
}

/** Progreso de ensamblaje → storage.session (popup lo pinta en la barra). */
async function reportProgress(phase, pct) {
  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.session) {
      await chrome.storage.session.set({
        pc_progress: { phase: String(phase || ""), pct: pct == null ? null : pct, ts: Date.now() }
      });
    }
  } catch (e) { /* ignore */ }
}

/**
 * Descarga los blobs del motor desde SU propio contexto (offscreen/pestaña).
 * El SW no puede consumir blob: URLs creadas en otro documento.
 * Devuelve res con { id, downloaded: true } o res original si no hay downloads.
 */
async function engineDownload(res) {
  if (!res || !res.ok || res.id != null) return res;
  const hasBlob = res.blobUrl || (Array.isArray(res.files) && res.files.length);
  if (!hasBlob) return res;
  if (typeof chrome === "undefined" || !chrome.downloads || typeof chrome.downloads.download !== "function") {
    return res; // sin API: el SW intentará (solo fiable en mismo contexto)
  }

  const toDownload = Array.isArray(res.files) && res.files.length
    ? res.files
    : [{ blobUrl: res.blobUrl, filename: res.filename }];

  let lastId = null;
  let lastFilename = res.filename;
  try {
    for (const f of toDownload) {
      if (!f || !f.blobUrl) continue;
      lastId = await chrome.downloads.download({
        url: f.blobUrl,
        filename: f.filename,
        saveAs: false
      });
      lastFilename = f.filename || lastFilename;
    }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  if (lastId == null) return res;

  // Revocar blobs cuando la descarga termine (aquí siguen vivos)
  const pending = new Set(toDownload.map((f) => f.blobUrl).filter(Boolean));
  const listener = (delta) => {
    if (delta.id !== lastId || !delta.state) return;
    const st = delta.state.current;
    if (st === "complete" || st === "interrupted") {
      try { chrome.downloads.onChanged.removeListener(listener); } catch (e) { /* ignore */ }
      for (const u of pending) {
        try { globalThis.playCaptureRevoke(u); } catch (e) { /* ignore */ }
      }
    }
  };
  try { chrome.downloads.onChanged.addListener(listener); } catch (e) { /* ignore */ }

  return { ...res, id: lastId, filename: lastFilename, downloaded: true };
}

// ───────────────────────── HLS ─────────────────────────

function parseAttributes(s) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) {
    let v = m[2];
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    attrs[m[1]] = v;
  }
  return attrs;
}

function parseMaster(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  let pending = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      pending = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
    } else if (!line.startsWith("#") && pending) {
      variants.push({ attrs: pending, url: resolveUrl(baseUrl, line), bandwidth: parseInt(pending.BANDWIDTH || "0", 10) });
      pending = null;
    }
  }
  return variants;
}

function heightFromRes(res) {
  if (!res) return 0;
  const m = /(\d+)\s*x\s*(\d+)/i.exec(String(res));
  return m ? parseInt(m[2], 10) || 0 : 0;
}

/** Elige variante HLS: con audio si es posible; si maxHeight>0, la más alta ≤ maxHeight (o la más baja por encima). */
function pickHlsVariant(variants, maxHeight) {
  if (!variants || !variants.length) return null;
  const withAudio = variants.filter((v) => variantHasAudio(v.attrs));
  let pool = withAudio.length ? withAudio : variants.slice();
  pool.sort((a, b) => b.bandwidth - a.bandwidth);

  const hOf = (v) => heightFromRes(v.attrs && v.attrs.RESOLUTION);
  const maxH = parseInt(maxHeight, 10) || 0;
  if (maxH > 0) {
    const under = pool.filter((v) => {
      const h = hOf(v);
      return h > 0 && h <= maxH;
    });
    if (under.length) {
      under.sort((a, b) => hOf(b) - hOf(a) || b.bandwidth - a.bandwidth);
      return under[0];
    }
    const above = pool.filter((v) => hOf(v) > 0);
    if (above.length) {
      above.sort((a, b) => hOf(a) - hOf(b) || b.bandwidth - a.bandwidth);
      return above[0];
    }
  }
  return pool[0];
}

/** Compara dos candidatos de vídeo DASH. maxHeight>0 respeta el techo. */
function isBetterVideoRep(cand, best, maxHeight) {
  if (!best) return true;
  const maxH = parseInt(maxHeight, 10) || 0;
  const ch = cand.height || 0;
  const bh = best.height || 0;
  if (maxH > 0) {
    const fits = (h) => h > 0 && h <= maxH;
    const cFit = fits(ch);
    const bFit = fits(bh);
    if (cFit !== bFit) return cFit;
    if (cFit && bFit) {
      if (ch !== bh) return ch > bh;
      return (cand.bw || 0) > (best.bw || 0);
    }
    // ninguna cabe: la más cercana por debajo de maxH (la más baja)
    if (ch > 0 && bh > 0 && ch !== bh) return ch < bh;
    if (ch > 0 && bh <= 0) return true;
    if (ch <= 0 && bh > 0) return false;
    return (cand.bw || 0) > (best.bw || 0);
  }
  if ((cand.bw || 0) !== (best.bw || 0)) return (cand.bw || 0) > (best.bw || 0);
  if ((cand.width || 0) !== (best.width || 0)) return (cand.width || 0) > (best.width || 0);
  return (cand.height || 0) > (best.height || 0);
}

function parseMedia(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const segments = [];
  let init = null;
  let key = null;
  let pendingDur = null;
  let pendingRange = null;
  let endlist = false;
  let mediaSequence = 0;
  let segIndex = 0;
  let discontinuity = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-ENDLIST")) endlist = true;
    else if (line.startsWith("#EXT-X-DISCONTINUITY")) discontinuity = true;
    else if (line.startsWith("#EXT-X-MAP:")) {
      const a = parseAttributes(line.slice("#EXT-X-MAP:".length));
      init = { url: resolveUrl(baseUrl, a.URI), range: a.BYTERANGE || null };
    } else if (line.startsWith("#EXT-X-KEY:")) {
      const a = parseAttributes(line.slice("#EXT-X-KEY:".length));
      if (a.METHOD && a.METHOD !== "NONE") {
        key = { method: a.METHOD, uri: a.URI ? resolveUrl(baseUrl, a.URI) : null, iv: a.IV || null };
      } else {
        key = null;
      }
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingRange = line.slice("#EXT-X-BYTERANGE:".length);
    } else if (line.startsWith("#EXTINF:")) {
      pendingDur = parseFloat(line.slice("#EXTINF:".length)) || 0;
    } else if (!line.startsWith("#")) {
      let range = pendingRange;
      if (range) {
        const m = /^(\d+)(?:@(\d+))?$/.exec(range);
        if (m) {
          const len = parseInt(m[1], 10);
          // sin @offset: continúa donde terminó el anterior (spec HLS)
          const prev = segments.length ? segments[segments.length - 1] : null;
          const start = m[2] != null
            ? parseInt(m[2], 10)
            : prev && prev.range
              ? prev.range.start + prev.range.len
              : 0;
          range = { len, start };
        } else range = null;
      }
      segments.push({
        url: resolveUrl(baseUrl, line),
        duration: pendingDur || 0,
        range,
        mediaSequence: mediaSequence + segIndex,
        discontinuity
      });
      discontinuity = false;
      segIndex++;
      pendingDur = null;
      pendingRange = null;
    }
  }
  return { segments, init, key, endlist };
}

async function decryptSegment(data, key, ivInput) {
  if (!key || !key.method || key.method.toUpperCase() !== "AES-128") {
    if (key) throw new Error(`Cifrado no soportado: ${key.method}`);
    return data;
  }
  if (!key.iv && key.iv !== 0) {
    // IV por defecto: número de secuencia de 16 bytes big-endian
    const n = ivInput || 0;
    const iv = new Uint8Array(16);
    new DataView(iv.buffer).setUint32(12, n >>> 0, false);
    return await aesDecrypt(data, key.url, iv);
  }
  let iv;
  if (key.iv.startsWith("0x") || key.iv.startsWith("0X")) {
    const hex = key.iv.slice(2);
    iv = new Uint8Array(hex.match(/.{1,2}/g).map((b) => parseInt(b, 16)));
  } else {
    iv = new Uint8Array(16);
  }
  return await aesDecrypt(data, key.url, iv);
}

async function aesDecrypt(data, keyUrl, iv) {
  const keyBytes = await fetchBytes(keyUrl);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-CBC" },
    false,
    ["decrypt"]
  );
  // crypto.subtle necesita ArrayBuffer con offset exacto
  const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  const out = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, buf);
  return new Uint8Array(out);
}

function parseMasterMedia(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const media = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-MEDIA:".length));
      if (attrs.TYPE === "AUDIO" && attrs.URI) {
        media.push({
          attrs,
          url: resolveUrl(baseUrl, attrs.URI),
          groupId: attrs["GROUP-ID"] || ""
        });
      }
    }
  }
  return media;
}

function variantHasAudio(attrs) {
  const codecs = (attrs.CODECS || "").toLowerCase();
  if (!codecs) return true; // sin CODECS: asumir muxed (típico HLS progresivo)
  if (codecs.includes("mp4a") || codecs.includes("aac") || codecs.includes("opus") || codecs.includes("ec-3")) {
    return true;
  }
  // solo codecs de vídeo (avc1, hvc1, vp09…)
  return false;
}

async function downloadHlsPlaylist(mediaUrl, keyHint, jobHeaders, pageUrl) {
  const hdrs = mergeFetchHeaders(jobHeaders, pageUrl);
  let text = await fetchText(mediaUrl, hdrs);
  let currentUrl = mediaUrl;
  if (/#EXT-X-STREAM-INF/.test(text)) {
    const variants = parseMaster(text, mediaUrl);
    if (!variants.length) throw new Error("Master playlist sin variantes");
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    currentUrl = variants[0].url;
    text = await fetchText(currentUrl, hdrs);
  }
  const media = parseMedia(text, currentUrl);
  if (!media.segments.length) throw new Error("Playlist sin segmentos");

  let initBytes = null;
  if (media.init) {
    initBytes = await fetchBytesRetry(media.init.url, rangeToHeader(media.init.range), hdrs);
    if (media.key) initBytes = await decryptSegment(initBytes, media.key, 0);
  }
  const parts = initBytes ? [initBytes] : [];
  const isTs = !initBytes && /\.ts($|\?)/i.test(media.segments[0].url);
  let failed = 0;
  const total = media.segments.length;
  for (let i = 0; i < total; i++) {
    const seg = media.segments[i];
    try {
      let bytes = await fetchBytesRetry(seg.url, rangeToHeader(seg.range), hdrs);
      bytes = await decryptSegment(bytes, media.key, seg.mediaSequence);
      parts.push(bytes);
    } catch (e) {
      failed++;
      console.warn("PlayCapture: fallo en segmento", i, e.message);
      // Tras fetchBytesRetry, los fallos restantes suelen ser URLs caducadas
      // o CDN hostil. 40% todavía deja un archivo usable; mejor bajar parcial
      // que abortar la descarga entera.
      if (failed > Math.max(25, total * 0.4)) {
        throw new Error(`Demasiados segmentos fallidos (${failed}/${total})`);
      }
    }
    if ((i + 1) % 5 === 0 || i === total - 1) {
      // 0–90%: el resto (mux/pack) cierra al 100%
      const pct = Math.round(((i + 1) / total) * 90);
      await reportProgress(`Fragmentos ${i + 1}/${total}…`, pct);
    }
  }
  return {
    parts,
    isTs,
    segCount: media.segments.length,
    endlist: media.endlist,
    keyHint
  };
}

async function assembleHls(job) {
  await reportProgress("Leyendo manifiesto…");
  const hdrs = mergeFetchHeaders(job.headers, job.pageUrl);
  let text = await fetchText(job.url, hdrs);
  let mediaUrl = job.url;
  let variant = null;
  let audioMedia = null;

  // ¿master playlist?
  if (/#EXT-X-STREAM-INF/.test(text)) {
    const variants = parseMaster(text, job.url);
    if (!variants.length) throw new Error("Master playlist sin variantes");
    const audioTracks = parseMasterMedia(text, job.url);

    // preferir variante con audio incluido; si maxHeight, la más alta que quepa
    variant = pickHlsVariant(variants, job.maxHeight);
    mediaUrl = variant.url;

    // si la elegida no lleva audio y hay pista de audio separada → ensamblar también
    if (!variantHasAudio(variant.attrs) && audioTracks.length) {
      const group = variant.attrs.AUDIO || audioTracks[0].groupId;
      audioMedia = audioTracks.find((t) => t.groupId === group) || audioTracks[0];
    } else if (variantHasAudio(variant.attrs)) {
      // muxed: no hace falta pista aparte
      audioMedia = null;
    }

    await reportProgress("Seleccionando calidad…");
    text = await fetchText(mediaUrl, hdrs);
  }

  await reportProgress("Descargando segmentos…");
  const video = await downloadHlsPlaylist(mediaUrl, "video", job.headers, job.pageUrl);
  if (!video.endlist) {
    console.warn("PlayCapture: playlist en directo (sin EXT-X-ENDLIST)");
  }

  const files = [];
  const base = sanitize(job.filename).replace(/\.[a-z0-9]{2,5}$/i, "");
  const audioOnly = job.audioOnly === "mp3" || job.audioOnly === true;
  const vExt = video.isTs ? "ts" : "mp4";

  // Solo audio (MP3): si hay pista aparte, solo esa; si no, extraer del muxed
  if (audioOnly && audioMedia) {
    try {
      const audio = await downloadHlsPlaylist(audioMedia.url, "audio", job.headers, job.pageUrl);
      const aParts = audio.parts;
      files.push({
        parts: aParts,
        mime: audio.isTs ? "video/mp2t" : "audio/mp4",
        filename: ensureExt(`${base}`, "m4a")
      });
      return packFiles(files, `hls audio (${audio.segCount} seg)`, {
        audioOnly: "mp3",
        base
      });
    } catch (e) {
      console.warn("PlayCapture: audio HLS para MP3 falló", e.message);
    }
  }

  files.push({
    parts: video.parts,
    mime: video.isTs ? "video/mp2t" : "video/mp4",
    filename: ensureExt(sanitize(job.filename), vExt)
  });

  let modeBits = `${video.segCount} segmentos${variant ? `, ${variant.attrs.RESOLUTION || variant.bandwidth + "bps"}` : ""}`;

  if (audioMedia) {
    try {
      const audio = await downloadHlsPlaylist(audioMedia.url, "audio", job.headers, job.pageUrl);
      const aExt = audio.isTs ? "ts" : "m4a";
      files.push({
        parts: audio.parts,
        mime: audio.isTs ? "video/mp2t" : "audio/mp4",
        filename: ensureExt(`${base}_audio`, aExt)
      });
      modeBits += ` + audio (${audio.segCount} seg)`;
    } catch (e) {
      console.warn("PlayCapture: audio HLS separado falló", e.message);
      modeBits += " (audio separado no disponible)";
    }
  }

  return packFiles(files, `hls (${modeBits})`, {
    audioOnly: audioOnly ? "mp3" : "",
    base
  });
}

function packFilesSync(files, mode) {
  if (files.length === 1) {
    const f = files[0];
    const blobUrl = registerBlob(f.parts, f.mime);
    return { ok: true, blobUrl, filename: f.filename, mode };
  }
  const out = files.map((f) => ({
    blobUrl: registerBlob(f.parts, f.mime),
    filename: f.filename
  }));
  return { ok: true, files: out, filename: out[0].filename, mode: mode + " (2 archivos: sin mux)" };
}

// ───────────────────────── mux ffmpeg.wasm → MP4 Telegram ─────────────────────────
// Probe primero: si el input ya es H.264+AAC+yuv420p → -c copy (rápido).
// Si no → re-encode con progreso ff.on("progress"). Fallback -c copy si falla.

let _ffPromise = null;
let _muxChain = Promise.resolve();

const TG = {
  crf: "21",
  preset: "veryfast",
  vbitrate: "4M",
  abitrate: "160k",
  ar: "48000"
};

function concatByteParts(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

async function getFFmpeg() {
  if (_ffPromise) return _ffPromise;
  _ffPromise = (async () => {
    const base = chrome.runtime.getURL("");
    const mod = await import(`${base}lib/ffmpeg/index.js`);
    const { FFmpeg } = mod;
    const ff = new FFmpeg();
    // timeout: si el core (~31 MB) no carga, no colgar la descarga para siempre
    const loadP = ff.load({
      classWorkerURL: `${base}lib/ffmpeg/worker.js`,
      coreURL: `${base}ffmpeg/ffmpeg-core.js`,
      wasmURL: `${base}ffmpeg/ffmpeg-core.wasm`
    });
    const timeoutMs = 45000;
    let timer = null;
    const timeoutP = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`ffmpeg load timeout (${timeoutMs}ms)`)),
        timeoutMs
      );
    });
    try {
      await Promise.race([loadP, timeoutP]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return ff;
  })().catch((e) => {
    _ffPromise = null;
    throw e;
  });
  return _ffPromise;
}

function enqueueMux(fn) {
  const run = _muxChain.then(fn, fn);
  _muxChain = run.then(() => {}, () => {});
  return run;
}

function extForMime(mime, fallback) {
  const m = (mime || "").split(";")[0].trim().toLowerCase();
  if (m.includes("webm")) return "webm";
  if (m.includes("audio/mpeg") || m.endsWith("mp3")) return "mp3";
  if (m.includes("mp2t") || m.endsWith("ts")) return "ts";
  if (m.includes("audio/mp4") || m.includes("m4a")) return "m4a";
  if (m.includes("hls") || m.includes("mpegurl")) return "m3u8";
  return fallback || "mp4";
}

async function ffprobeJson(ff, name) {
  try {
    const outName = `probe_${Date.now().toString(36)}.json`;
    await ff.ffprobe([
      "-v", "error",
      "-print_format", "json",
      "-show_format",
      "-show_streams",
      name,
      "-o", outName
    ]);
    const data = await ff.readFile(outName);
    try { await ff.deleteFile(outName); } catch (e) { /* ignore */ }
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    return JSON.parse(text || "{}");
  } catch (e) {
    console.warn("PlayCapture: ffprobe falló", e.message);
    return null;
  }
}

function probeIsTelegramReady(probe) {
  if (!probe || !Array.isArray(probe.streams)) return false;
  const v = probe.streams.find((s) => s.codec_type === "video");
  const a = probe.streams.find((s) => s.codec_type === "audio");
  if (!v) return false;
  const vOk =
    (v.codec_name === "h264" || v.codec_tag_string === "avc1") &&
    (v.pix_fmt === "yuv420p" || v.pix_fmt === "yuvj420p");
  const aOk = !a || a.codec_name === "aac";
  return vOk && aOk;
}

/**
 * Args de salida Telegram (H.264 + AAC + yuv420p + faststart).
 * `allowCopy` → remux -c copy (rápido) si el input ya es telegram-ready.
 * Sin allowCopy → re-encode libx264 (máxima compatibilidad).
 */
function telegramOutputArgs(probe, outName, { allowCopy = false } = {}) {
  const flags = [
    "-movflags", "+faststart",
    "-tag:v", "avc1",
    "-tag:a", "mp4a",
    "-metadata", "handler_name=PlayCapture"
  ];

  if (allowCopy) {
    const ready = probeIsTelegramReady(probe);
    if (ready) {
      return { args: ["-c:v", "copy", "-c:a", "copy", ...flags, outName], copied: true };
    }
    // fallback crudo (último recurso)
    return { args: ["-c", "copy", ...flags, outName], copied: true };
  }

  return {
    args: [
      "-c:v", "libx264",
      "-preset", TG.preset,
      "-crf", TG.crf,
      "-maxrate", TG.vbitrate,
      "-bufsize", "8M",
      "-pix_fmt", "yuv420p",
      "-profile:v", "high",
      "-level", "4.1",
      "-g", "48",
      "-bf", "2",
      "-sc_threshold", "0",
      "-c:a", "aac",
      "-b:a", TG.abitrate,
      "-ar", TG.ar,
      "-ac", "2",
      ...flags,
      outName
    ],
    copied: false
  };
}

/** Ejecuta ff.exec con listener de progreso → reportProgress (fase %). */
async function execWithFfProgress(ff, args, timeoutMs, phasePrefix) {
  const onProg = (data) => {
    if (data && typeof data.progress === "number") {
      const pct = Math.round(Math.max(0, Math.min(1, data.progress)) * 100);
      reportProgress(`${phasePrefix} ${pct}%…`, pct);
    }
  };
  ff.on("progress", onProg);
  try {
    return await ff.exec(args, timeoutMs);
  } finally {
    ff.off("progress", onProg);
  }
}

async function muxTracksToSingle(files, baseFilename) {
  return enqueueMux(async () => {
    // Fase = última zona alcanzada; si algo revienta, el mensaje la incluye
    // (Chrome no expande el stack de la función anónima de enqueueMux).
    let phase = "init";
    try {
      const ff = await getFFmpeg();
      const stamp = Date.now().toString(36);
      const inNames = [];
      const setupArgs = [];

      phase = "validate-input";
      const valid = (Array.isArray(files) ? files : []).filter(
        (f) => f && Array.isArray(f.parts) && f.parts.length
      );
      if (!valid.length) {
        throw new Error("mux: sin pistas válidas (files vacío o entradas null)");
      }
      files = valid;

      phase = "write-inputs";
      for (let i = 0; i < files.length; i++) {
        const bytes = concatByteParts(files[i].parts);
        const ext = extForMime(files[i].mime, "mp4");
        const name = `in_${stamp}_${i}.${ext}`;
        await ff.writeFile(name, bytes);
        inNames.push(name);
        setupArgs.push("-i", name);
      }

      phase = "detect-mime";
      const mimeOf = (f) => (f && f.mime ? String(f.mime) : "");
      const hasVideo = files.some((f) => mimeOf(f).startsWith("video/"));
      const hasAudio = files.some((f) => mimeOf(f).startsWith("audio/"));
      const outExt = hasVideo ? "mp4" : extForMime(mimeOf(files[files.length - 1]), "m4a");
      const outName = `out_${stamp}.${outExt}`;

      phase = "map-tracks";
      const mapArgs = [];
      const vIdx = files.findIndex((f) => mimeOf(f).startsWith("video/"));
      const aIdx = files.findIndex((f) => mimeOf(f).startsWith("audio/"));
      if (files.length >= 2 && hasVideo && hasAudio && vIdx >= 0 && aIdx >= 0) {
        mapArgs.push("-map", `${vIdx}:v:0`, "-map", `${aIdx}:a:0`);
      } else if (files.length >= 2) {
        mapArgs.push("-map", "0", "-map", "1");
      }

      phase = "probe";
      await reportProgress("Analizando streams…", null);
      let alreadyReady = false;
      if (vIdx >= 0) {
        const vProbe = await ffprobeJson(ff, inNames[vIdx]);
        const vStreams = (vProbe && vProbe.streams) || [];
        const v = vStreams.find((s) => s.codec_type === "video");
        const vOk =
          !!v &&
          (v.codec_name === "h264" || v.codec_tag_string === "avc1") &&
          (v.pix_fmt === "yuv420p" || v.pix_fmt === "yuvj420p");
        let aOk = true;
        if (aIdx >= 0) {
          const aProbe = await ffprobeJson(ff, inNames[aIdx]);
          const a = ((aProbe && aProbe.streams) || []).find((s) => s.codec_type === "audio");
          aOk = !a || a.codec_name === "aac";
        }
        alreadyReady = vOk && aOk;
      }

      let code = -1;
      let usedCopyPath = false;
      let usedCopyFallback = false;

      if (alreadyReady) {
        phase = "remux-copy";
        usedCopyPath = true;
        await reportProgress("Remux rápido (-c copy)…", null);
        const { args: copyArgs } = telegramOutputArgs(
          { streams: [{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p" }] },
          outName,
          { allowCopy: true }
        );
        const args = [...setupArgs, ...mapArgs, ...copyArgs];
        try {
          code = await ff.exec(args, 120000);
        } finally {
          phase = "cleanup-copy";
          for (const n of inNames) {
            try { await ff.deleteFile(n); } catch (e) { /* ignore */ }
          }
        }
        if (code !== 0) {
          phase = "rewrite-for-reencode";
          usedCopyPath = false;
          for (let i = 0; i < files.length; i++) {
            const bytes = concatByteParts(files[i].parts);
            const ext = extForMime(files[i].mime, "mp4");
            const name = `in_${stamp}_${i}.${ext}`;
            await ff.writeFile(name, bytes);
            inNames.push(name);
          }
          phase = "reencode-after-copy-fail";
          const { args: outArgs } = telegramOutputArgs(null, outName);
          // null = indeterminate hasta que ffmpeg emita progress (0% congelaba la barra)
          await reportProgress("Re-encode H.264 (puede tardar)…", null);
          try {
            code = await execWithFfProgress(ff, [...inNames.flatMap((n) => ["-i", n]), ...(mapArgs.length ? mapArgs : []), ...outArgs], 600000, "Re-encode");
          } finally {
            phase = "cleanup-reencode1";
            for (const n of inNames) {
              try { await ff.deleteFile(n); } catch (e) { /* ignore */ }
            }
          }
        }
      } else {
        phase = "reencode";
        const { args: outArgs } = telegramOutputArgs(null, outName);
        const args = [...setupArgs, ...mapArgs, ...outArgs];
        await reportProgress("Re-encode H.264 (puede tardar)…", null);
        try {
          code = await execWithFfProgress(ff, args, 600000, "Re-encode");
        } finally {
          phase = "cleanup-reencode";
          for (const n of inNames) {
            try { await ff.deleteFile(n); } catch (e) { /* ignore */ }
          }
        }
        if (code !== 0) {
          phase = "rewrite-for-fallback";
          console.warn("PlayCapture: re-encode H.264 falló, reintento -c copy");
          usedCopyFallback = true;
          for (let i = 0; i < files.length; i++) {
            const bytes = concatByteParts(files[i].parts);
            const ext = extForMime(files[i].mime, "mp4");
            const name = `in_${stamp}_${i}.${ext}`;
            await ff.writeFile(name, bytes);
            inNames.push(name);
          }
          phase = "fallback-copy";
          const { args: copyArgs } = telegramOutputArgs(null, outName, { allowCopy: true });
          const retry = [
            ...inNames.flatMap((n) => ["-i", n]),
            ...(mapArgs.length ? mapArgs : []),
            ...copyArgs
          ];
          try {
            code = await ff.exec(retry, 120000);
          } finally {
            phase = "cleanup-fallback";
            for (const n of inNames) {
              try { await ff.deleteFile(n); } catch (e) { /* ignore */ }
            }
          }
          if (code !== 0) {
            try { await ff.deleteFile(outName); } catch (e) { /* ignore */ }
            throw new Error(`ffmpeg remux exit ${code}`);
          }
        }
      }

      phase = "read-output";
      const data = await ff.readFile(outName);
      try { await ff.deleteFile(outName); } catch (e) { /* ignore */ }

      phase = "register-blob";
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
      const mime = hasVideo ? "video/mp4" : (files[files.length - 1].mime || "audio/mp4");
      const filename = ensureExt(sanitize(baseFilename), outExt);
      const blobUrl = registerBlob([u8], mime);
      await reportProgress("Archivo listo", 100);
      const mode = usedCopyPath
        ? "mux -c copy (ya era H.264+AAC) · listo p/Telegram"
        : usedCopyFallback
          ? "mux -c copy (fallback; puede no ser H.264)"
          : "mux re-encode H.264+AAC · listo p/Telegram";
      return { ok: true, blobUrl, filename, mode };
    } catch (e) {
      const msg = `mux[${phase}]: ${(e && e.message) || e}`;
      console.error("PlayCapture:", msg, e);
      throw new Error(msg);
    }
  });
}

/** 1 pista → probe: si ya es H.264+AAC+yuv420p → -c copy; si no → re-encode con progreso. */
async function normalizeSingleForTelegram(file, baseFilename) {
  return enqueueMux(async () => {
    const ff = await getFFmpeg();
    const stamp = Date.now().toString(36);
    const bytes = concatByteParts(file.parts);
    const ext = extForMime(file.mime, "mp4");
    const inName = `in_${stamp}.${ext}`;
    const outName = `out_${stamp}.mp4`;
    await ff.writeFile(inName, bytes);

    await reportProgress("Analizando streams…", null);
    const probe = await ffprobeJson(ff, inName);
    const alreadyReady = probeIsTelegramReady(probe);

    let code = -1;
    let usedCopyPath = false;
    let usedCopyFallback = false;

    try {
      if (alreadyReady) {
        // Ya telegram-ready → remux -c copy (rápido)
        usedCopyPath = true;
        await reportProgress("Remux rápido (-c copy)…", null);
        const { args: copyArgs } = telegramOutputArgs(probe, outName, { allowCopy: true });
        code = await ff.exec(["-i", inName, ...copyArgs], 120000);
      } else {
        await reportProgress("Re-encode H.264 (puede tardar)…", null);
        const { args: outArgs } = telegramOutputArgs(null, outName);
        code = await execWithFfProgress(ff, ["-i", inName, ...outArgs], 600000, "Re-encode");
        if (code !== 0) {
          usedCopyFallback = true;
          await reportProgress("Reintento -c copy…", null);
          const { args: copyArgs } = telegramOutputArgs(null, outName, { allowCopy: true });
          code = await ff.exec(["-i", inName, ...copyArgs], 120000);
        }
      }
    } finally {
      try { await ff.deleteFile(inName); } catch (e) { /* ignore */ }
    }
    if (code !== 0) {
      try { await ff.deleteFile(outName); } catch (e) { /* ignore */ }
      throw new Error(`ffmpeg normalize exit ${code}`);
    }

    const data = await ff.readFile(outName);
    try { await ff.deleteFile(outName); } catch (e) { /* ignore */ }
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    const mime = "video/mp4";
    const filename = ensureExt(sanitize(baseFilename || file.filename), "mp4");
    const blobUrl = registerBlob([u8], mime);
    await reportProgress("Archivo listo", 100);
    return {
      ok: true,
      blobUrl,
      filename,
      mode: usedCopyPath
        ? "mp4 -c copy (ya era H.264+AAC) · listo p/Telegram"
        : usedCopyFallback
          ? "mp4 -c copy (fallback; puede no ser H.264)"
          : "mp4 re-encode H.264+AAC · listo p/Telegram"
    };
  });
}

async function packFiles(files, mode, opts = {}) {
  if (files.length === 0) throw new Error("Sin archivos que empaquetar");
  const base =
    sanitize(opts.base || files[0].filename || "video").replace(/\.[a-z0-9]{2,5}$/i, "");

  await reportProgress("Preparando archivo…", 92);

  // Extraer solo audio → MP3 (estilo VDH "download audio")
  if (opts.audioOnly === "mp3" || opts.audioOnly === true) {
    try {
      return await extractAudioToMp3(files, base);
    } catch (e) {
      console.warn("PlayCapture: MP3 falló, intento solo audio crudo", e.message);
      try {
        const only = files.filter(
          (f) => (f.mime || "").startsWith("audio/") || /\.(m4a|mp3|aac|ogg|opus)$/i.test(f.filename || "")
        );
        const pick = only.length ? only : files.slice(-1);
        if (pick.length === 1 && !(pick[0].mime || "").startsWith("video/")) {
          const f = pick[0];
          const blobUrl = registerBlob(f.parts, f.mime);
          await reportProgress("Archivo listo", 100);
          return {
            ok: true,
            blobUrl,
            filename: ensureExt(sanitize(base), "m4a"),
            mode: "audio crudo (sin convertir a mp3)"
          };
        }
      } catch (e2) { /* ignore */ }
      // último recurso: comportamiento normal (vídeo)
    }
  }

  try {
    if (files.length === 1) {
      return await normalizeSingleForTelegram(files[0], base);
    }
    return await muxTracksToSingle(files, base);
  } catch (e) {
    console.warn("PlayCapture: normalización Telegram falló, archivo crudo", e.message);
    const packed = packFilesSync(files, mode + " (sin normalizar)");
    await reportProgress("Archivo listo", 100);
    return packed;
  }
}

/** Convierte a MP3 con ffmpeg.wasm; fallback a audio crudo (.m4a) si falta libmp3lame. */
async function extractAudioToMp3(files, baseFilename) {
  return enqueueMux(async () => {
    const ff = await getFFmpeg();
    const stamp = Date.now().toString(36);

    // Preferir pistas de audio; si solo hay vídeo muxed, extraer con -vn
    let audioOnlyFiles = files.filter(
      (f) => (f.mime || "").startsWith("audio/") || /\.(m4a|mp3|aac|ogg|opus)$/i.test(f.filename || "")
    );
    const useFiles = audioOnlyFiles.length ? audioOnlyFiles : files;

    const inNames = [];
    const setupArgs = [];
    for (let i = 0; i < useFiles.length; i++) {
      const bytes = concatByteParts(useFiles[i].parts);
      const ext = extForMime(useFiles[i].mime, "mp4");
      const name = `ain_${stamp}_${i}.${ext}`;
      await ff.writeFile(name, bytes);
      inNames.push(name);
      setupArgs.push("-i", name);
    }

    const outName = `aout_${stamp}.mp3`;
    const mapArgs = useFiles.length > 1 ? ["-map", "0:a:0"] : [];
    const args = [
      ...setupArgs,
      ...mapArgs,
      "-vn",
      "-codec:a", "libmp3lame",
      "-b:a", "192k",
      "-ar", "44100",
      "-ac", "2",
      outName
    ];

    await reportProgress("Extrayendo audio → MP3…", null);
    let code = -1;
    try {
      code = await ff.exec(args, 300000);
      if (code !== 0) {
        // fallback: copiar audio sin transcodificar → .m4a
        try { await ff.deleteFile(outName); } catch (e) { /* ignore */ }
        const m4a = `aout_${stamp}.m4a`;
        const copyArgs = [...setupArgs, ...mapArgs, "-vn", "-c:a", "copy", m4a];
        code = await ff.exec(copyArgs, 120000);
        if (code === 0) {
          const data = await ff.readFile(m4a);
          try { await ff.deleteFile(m4a); } catch (e) { /* ignore */ }
          for (const n of inNames) {
            try { await ff.deleteFile(n); } catch (e) { /* ignore */ }
          }
          const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
          await reportProgress("Archivo listo", 100);
          return {
            ok: true,
            blobUrl: registerBlob([u8], "audio/mp4"),
            filename: ensureExt(sanitize(baseFilename), "m4a"),
            mode: "audio -c copy (mp3 no disponible)"
          };
        }
        throw new Error(`ffmpeg mp3 exit ${code}`);
      }
    } finally {
      for (const n of inNames) {
        try { await ff.deleteFile(n); } catch (e) { /* ignore */ }
      }
    }

    const data = await ff.readFile(outName);
    try { await ff.deleteFile(outName); } catch (e) { /* ignore */ }
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    await reportProgress("Archivo listo", 100);
    return {
      ok: true,
      blobUrl: registerBlob([u8], "audio/mpeg"),
      filename: ensureExt(sanitize(baseFilename), "mp3"),
      mode: "mp3 192k (solo audio)"
    };
  });
}

function rangeToHeader(range) {
  if (!range) return null;
  return `bytes=${range.start}-${range.start + range.len - 1}`;
}

function ensureExt(name, ext) {
  return /\.[a-z0-9]{2,5}$/i.test(name) ? name : `${name}.${ext}`;
}

// ───────────────────────── DASH ─────────────────────────

function localName(el) {
  return (el && (el.localName || el.tagName || "") || "").toLowerCase().replace(/^.*:/, "");
}

function childByLocal(el, name) {
  if (!el) return null;
  const n = name.toLowerCase();
  for (const c of el.children || []) {
    if (localName(c) === n) return c;
  }
  return null;
}

function childrenByLocal(el, name) {
  const out = [];
  if (!el) return out;
  const n = name.toLowerCase();
  for (const c of el.children || []) {
    if (localName(c) === n) out.push(c);
  }
  return out;
}

/** Descendientes por localName (tolera namespaces y anidados raros). */
function descendantsByLocal(root, name) {
  const out = [];
  if (!root || !root.querySelectorAll) return out;
  const n = name.toLowerCase();
  const all = root.getElementsByTagName("*");
  for (const el of all) {
    if (localName(el) === n) out.push(el);
  }
  return out;
}

function nearestByLocal(el, name, stopAt) {
  let cur = el;
  while (cur && cur !== stopAt && cur.nodeType === 1) {
    const hit = childByLocal(cur, name);
    if (hit) return hit;
    // también puede estar como hijo directo de un ancestro
    cur = cur.parentElement || cur.parentNode;
    if (cur && cur.nodeType !== 1) break;
  }
  return null;
}

function textOf(el) {
  return (el && el.textContent || "").trim();
}

function attr(el, ...names) {
  if (!el) return "";
  for (const n of names) {
    const v = el.getAttribute(n);
    if (v != null && v !== "") return v;
  }
  return "";
}

function classifyRep(rep, as, period) {
  const contentType = attr(as, "contentType").toLowerCase();
  const asMime = attr(as, "mimeType").toLowerCase();
  const repMime = attr(rep, "mimeType").toLowerCase();
  const mime = repMime || asMime;
  const codecs = (attr(rep, "codecs") || attr(as, "codecs") || "").toLowerCase();

  let isAudio =
    contentType.startsWith("audio") ||
    mime.startsWith("audio") ||
    /mp4a|aac|opus|ec-3|ac-3/.test(codecs);
  let isVideo =
    contentType.startsWith("video") ||
    mime.startsWith("video") ||
    /avc1|avc3|hvc1|hev1|vp09|av01|mp4v/.test(codecs);

  // sin pistas claras: si hay width/height → vídeo; si no, asumir vídeo
  if (!isAudio && !isVideo) {
    if (attr(rep, "width") || attr(as, "width") || attr(rep, "height") || attr(as, "height")) {
      isVideo = true;
    } else if (mime || contentType || codecs) {
      // mime raro (p. ej. application/mp4) → tratar como vídeo
      isVideo = true;
    } else {
      isVideo = true; // último recurso: no descartar
    }
  }
  if (isVideo && isAudio) isAudio = false; // preferir vídeo si codecs confusos

  const bw = parseInt(attr(rep, "bandwidth") || "0", 10) || 0;
  const width = parseInt(attr(rep, "width") || attr(as, "width") || "0", 10) || 0;
  const height = parseInt(attr(rep, "height") || attr(as, "height") || "0", 10) || 0;
  return { isVideo, isAudio, mime: mime || (isAudio ? "audio/mp4" : "video/mp4"), bw, width, height };
}

async function assembleDash(job) {
  await reportProgress("Leyendo manifiesto DASH…");
  const hdrs = mergeFetchHeaders(job.headers, job.pageUrl);
  const xmlText = await fetchText(job.url, hdrs);
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("MPD inválido");

  const mpd = doc.documentElement;
  const mpdType = attr(mpd, "type").toLowerCase();
  if (mpdType === "dynamic") throw new Error("MPD en directo (type=dynamic) no soportado");

  // Todos los Period (no solo el primero)
  const periods = descendantsByLocal(mpd, "period");
  if (!periods.length) throw new Error("MPD sin Period");

  let bestVideo = null;
  let bestAudio = null;
  let repCount = 0;
  const maxHeight = parseInt(job.maxHeight, 10) || 0;

  for (const period of periods) {
    // AdaptationSet directos o anidados
    let adapts = childrenByLocal(period, "adaptationSet");
    if (!adapts.length) adapts = descendantsByLocal(period, "adaptationSet");

    for (const as of adapts) {
      let reps = childrenByLocal(as, "representation");
      if (!reps.length) reps = descendantsByLocal(as, "representation");
      // algunos MPDs cuelgan Representation del Period
      if (!reps.length) continue;

      for (const rep of reps) {
        repCount++;
        const cls = classifyRep(rep, as, period);
        const cand = { rep, as, period, ...cls };
        if (cls.isVideo) {
          if (isBetterVideoRep(cand, bestVideo, maxHeight)) {
            bestVideo = cand;
          }
        } else if (cls.isAudio) {
          if (!bestAudio || cls.bw > bestAudio.bw) bestAudio = cand;
        }
      }
    }

    // Representation colgando directo del Period (MPD no estándar)
    if (!bestVideo && !bestAudio) {
      const directReps = childrenByLocal(period, "representation");
      for (const rep of directReps) {
        repCount++;
        const cls = classifyRep(rep, period, period);
        const cand = { rep, as: period, period, ...cls };
        if (cls.isAudio && (!bestAudio || cls.bw > bestAudio.bw)) bestAudio = cand;
        else if (cls.isVideo && isBetterVideoRep(cand, bestVideo, maxHeight)) bestVideo = cand;
        else if (!cls.isAudio && !cls.isVideo && isBetterVideoRep(cand, bestVideo, maxHeight)) bestVideo = cand;
      }
    }
  }

  // Búsqueda de red si aún no hay nada (namespaces raros / anidados profundos)
  if (!bestVideo && !bestAudio) {
    const reps = descendantsByLocal(mpd, "representation");
    repCount = reps.length;
    for (const rep of reps) {
      let as = rep.parentElement;
      while (as && localName(as) !== "adaptationset" && localName(as) !== "period" && localName(as) !== "mpd") {
        as = as.parentElement;
      }
      if (!as || localName(as) === "mpd") as = mpd;
      const cls = classifyRep(rep, as, as);
      const cand = { rep, as, period: as, ...cls };
      if (cls.isAudio && (!bestAudio || cls.bw > bestAudio.bw)) bestAudio = cand;
      else if (cls.isVideo && isBetterVideoRep(cand, bestVideo, maxHeight)) bestVideo = cand;
    }
  }

  if (!bestVideo && !bestAudio) {
    throw new Error(
      `Sin representaciones en el MPD (${repCount} Representation; periods=${periods.length})`
    );
  }

  const base = sanitize(job.filename).replace(/\.[a-z0-9]{2,5}$/i, "");

  async function buildTrack(cand, filename, fallbackMime) {
    const { rep, as, period } = cand;
    // BaseURL en jerarquía: Representation → AdaptationSet → Period → MPD
    const periodBase =
      childByLocal(period, "BaseURL") ||
      descendantsByLocal(period, "BaseURL")[0] ||
      null;
    const asBase = childByLocal(as, "BaseURL");
    const repBase = childByLocal(rep, "BaseURL");

    let periodUrl = job.url;
    if (periodBase && textOf(periodBase)) periodUrl = resolveUrl(job.url, textOf(periodBase));
    let repUrl = periodUrl;
    if (asBase && textOf(asBase)) repUrl = resolveUrl(periodUrl, textOf(asBase));
    if (repBase && textOf(repBase)) repUrl = resolveUrl(repUrl, textOf(repBase));

    const template =
      childByLocal(rep, "SegmentTemplate") ||
      childByLocal(as, "SegmentTemplate") ||
      childByLocal(period, "SegmentTemplate") ||
      descendantsByLocal(rep, "SegmentTemplate")[0] ||
      descendantsByLocal(as, "SegmentTemplate")[0] ||
      null;
    const list =
      childByLocal(rep, "SegmentList") ||
      childByLocal(as, "SegmentList") ||
      childByLocal(period, "SegmentList") ||
      null;
    const mime = cand.mime || fallbackMime || "video/mp4";

    if (list) {
      const init = childByLocal(list, "Initialization");
      let initUrl = null;
      if (init) {
        const src = childByLocal(init, "SourceURL");
        const u = src ? textOf(src) : attr(init, "sourceURL");
        if (u) initUrl = resolveUrl(repUrl, u);
      }
      const segUrls = childrenByLocal(list, "SegmentURL")
        .map((s) => attr(s, "media"))
        .filter(Boolean)
        .map((u) => resolveUrl(repUrl, u));
      if (!segUrls.length) throw new Error("SegmentList vacío");
      return await concatTrack(initUrl, segUrls, mime, filename, job.headers, job.pageUrl);
    }

    if (template) {
      const mediaTpl = attr(template, "media");
      const initTpl = attr(template, "initialization");
      const startNumber = parseInt(attr(template, "startNumber") || "1", 10);
      const timescale = parseInt(attr(template, "timescale") || "1", 10);
      const pto = parseInt(
        attr(template, "presentationTimeOffset") ||
          attr(rep, "presentationTimeOffset") ||
          attr(as, "presentationTimeOffset") ||
          "0",
        10
      );
      if (!mediaTpl) throw new Error("SegmentTemplate sin media");

      const timeline =
        childByLocal(template, "SegmentTimeline") ||
        descendantsByLocal(template, "SegmentTimeline")[0];
      const timelineSegs = [];

      if (timeline) {
        let n = startNumber;
        let currentTime = 0;
        let first = true;
        const sNodes = childrenByLocal(timeline, "S").length
          ? childrenByLocal(timeline, "S")
          : descendantsByLocal(timeline, "S");
        for (const s of sNodes) {
          const tAttr = attr(s, "t");
          const d = parseInt(attr(s, "d") || "0", 10);
          const r = parseInt(attr(s, "r") || "0", 10);
          if (tAttr !== "") {
            currentTime = parseInt(tAttr, 10);
          } else if (first && pto) {
            currentTime = pto;
          }
          first = false;
          for (let i = 0; i <= r; i++) {
            timelineSegs.push({ n, t: currentTime });
            n++;
            currentTime += d;
          }
        }
      } else {
        const segDur = parseInt(attr(template, "duration") || "0", 10);
        const mpdDur = attr(mpd, "mediaPresentationDuration");
        const secs = parseIsoDuration(mpdDur);
        if (!segDur || !secs) throw new Error("No se pudo calcular el nº de segmentos DASH");
        const count = Math.ceil((secs * timescale) / segDur);
        const t0 = pto || 0;
        for (let i = 0; i < count; i++) {
          timelineSegs.push({ n: startNumber + i, t: t0 + i * segDur });
        }
      }
      if (!timelineSegs.length) throw new Error("SegmentTemplate sin segmentos");

      const repId = attr(rep, "id");
      const width = attr(rep, "width") || attr(as, "width");
      const bandw = attr(rep, "bandwidth");
      const NUM = "«NUM»";
      const TIME = "«TIME»";
      const fill = (tpl) =>
        tpl
          .replace(/\$RepresentationID\$/g, repId)
          .replace(/\$Bandwidth\$/g, bandw)
          .replace(/\$Width\$/g, width)
          .replace(/\$Number(%0\d+d)?\$/g, (m, pad) => NUM + (pad || ""))
          .replace(/\$Time\$/g, TIME);

      const applyNum = (s, n) =>
        s.replace(/«NUM»(%0\d+d)?/g, (m, pad) => {
          if (pad) {
            const mm = /0(\d+)/.exec(pad);
            const w = mm ? parseInt(mm[1], 10) : 0;
            return w ? String(n).padStart(w, "0") : String(n);
          }
          return String(n);
        });

      const mediaPattern = fill(mediaTpl);
      const firstT = pto || (timelineSegs[0] ? timelineSegs[0].t : 0);
      const initUrl = initTpl
        ? resolveUrl(repUrl, applyNum(fill(initTpl), startNumber).split(TIME).join(String(firstT)))
        : null;

      const segUrls = timelineSegs.map((seg) => {
        const u = applyNum(mediaPattern, seg.n).split(TIME).join(String(seg.t));
        return resolveUrl(repUrl, u);
      });
      return await concatTrack(initUrl, segUrls, mime, filename, job.headers, job.pageUrl);
    }

    if (repBase && textOf(repBase)) {
      const bytes = await fetchBytes(repUrl, null, hdrs);
      const ext = extFromMime(mime);
      return {
        parts: [bytes],
        mime,
        filename: ensureExt(sanitize(filename), ext),
        segCount: 1
      };
    }

    // BaseURL en AdaptationSet/Period sin Representation BaseURL
    if (periodBase || asBase) {
      const bytes = await fetchBytes(repUrl, null, hdrs);
      const ext = extFromMime(mime);
      return {
        parts: [bytes],
        mime,
        filename: ensureExt(sanitize(filename), ext),
        segCount: 1
      };
    }

    throw new Error("Estructura DASH no soportada (falta SegmentTemplate/SegmentList/BaseURL)");
  }

  const files = [];
  let mode = "dash";
  const audioOnly = job.audioOnly === "mp3" || job.audioOnly === true;

  // Solo audio: preferir pista de audio; si no hay, extraer del vídeo
  if (!audioOnly && bestVideo) {
    const track = await buildTrack(bestVideo, job.filename, "video/mp4");
    files.push(track);
    mode = `dash vídeo (${track.segCount || "?"} frag)`;
  }

  if (bestAudio) {
    try {
      const track = await buildTrack(
        bestAudio,
        audioOnly ? base : `${base}_audio`,
        "audio/mp4"
      );
      files.push(track);
      mode = audioOnly
        ? `dash audio (${track.segCount || "?"} frag)`
        : mode + ` + audio (${track.segCount || "?"} frag)`;
    } catch (e) {
      console.warn("PlayCapture: audio DASH separado falló", e.message);
      if (audioOnly) throw e;
      mode += " (audio no disponible)";
    }
  } else if (!bestVideo && bestAudio) {
    mode = `dash audio (${files[0] ? files[0].segCount : "?"} frag)`;
  }

  if (!files.length) throw new Error("Sin representaciones en el MPD");

  return packFiles(
    files.map((f) => ({ parts: f.parts, mime: f.mime, filename: f.filename })),
    mode,
    { audioOnly: audioOnly ? "mp3" : "", base }
  );
}

async function concatTrack(initUrl, segUrls, mime, filename, jobHeaders, pageUrl) {
  const parts = [];
  const cHdrs = mergeFetchHeaders(jobHeaders, pageUrl);
  if (initUrl) parts.push(await fetchBytesRetry(initUrl, null, cHdrs));
  let failed = 0;
  const total = segUrls.length;
  for (let i = 0; i < total; i++) {
    try {
      parts.push(await fetchBytesRetry(segUrls[i], null, cHdrs));
    } catch (e) {
      failed++;
      if (failed > Math.max(25, total * 0.4)) {
        throw new Error(`Demasiados fragmentos fallidos (${failed}/${total})`);
      }
    }
    if ((i + 1) % 5 === 0 || i === total - 1) {
      const pct = Math.round(((i + 1) / total) * 90);
      await reportProgress(`Fragmentos ${i + 1}/${total}…`, pct);
    }
  }
  const ext = extFromMime(mime);
  return {
    parts,
    mime,
    filename: ensureExt(sanitize(filename), ext),
    segCount: segUrls.length
  };
}

function parseIsoDuration(s) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/.exec(s || "");
  if (!m) return 0;
  return (parseInt(m[1] || "0", 10) * 3600) +
    (parseInt(m[2] || "0", 10) * 60) +
    parseFloat(m[3] || "0");
}

function extFromMime(mime) {
  const map = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "audio/mp4": "m4a",
    "audio/mpeg": "mp3"
  };
  return map[(mime || "").split(";")[0].trim().toLowerCase()] || "mp4";
}

// ───────────────────────── MSE (YouTube / videoplayback) ─────────────────────────

async function fetchSegs(segs, jobHeaders, pageUrl) {
  const parts = [];
  let failed = 0;
  const baseHeaders = mergeFetchHeaders(jobHeaders, pageUrl);
  const sorted = segs.slice().sort((a, b) => (a.start || 0) - (b.start || 0));
  const total = sorted.length;
  // Escala 0–90%: el 10% restante es empaquetado/mux (evita barra en 100%
  // y luego salto a indeterminate al entrar en packFiles).
  for (let i = 0; i < total; i++) {
    const s = sorted[i];
    if (i === 0 || i % 5 === 0 || i === total - 1) {
      const pct = Math.round((i / total) * 90);
      await reportProgress(`Fragmentos ${i + 1}/${total}…`, pct);
    }
    try {
      let range = null;
      if (s.start != null && s.end != null && s.end > s.start) {
        range = `bytes=${s.start}-${s.end}`;
      }
      parts.push(await fetchBytesRetry(s.url, range, baseHeaders));
    } catch (e) {
      failed++;
      // URLs MSE (YouTube) caducan a menudo: se tolera hasta ~45% de fallos
      // (180/719 ≈ 25% ha de seguir siendo descargable)
      if (failed > Math.max(50, total * 0.45)) {
        throw new Error(`Demasiados fragmentos fallidos (${failed}/${total})`);
      }
    }
  }
  if (!parts.length) throw new Error("Ningún fragmento MSE se pudo descargar");
  await reportProgress(`Fragmentos ${total}/${total}…`, 90);
  return parts;
}

async function assembleMse(job) {
  const segs = Array.isArray(job.segs) ? job.segs.slice() : [];
  if (!segs.length) throw new Error("Grupo MSE sin segmentos");

  await reportProgress(`Descargando ${segs.length} fragmentos…`, 0);
  const parts = await fetchSegs(segs, job.headers, job.pageUrl);
  const base = sanitize(job.filename || "video").replace(/\.[a-z0-9]{2,5}$/i, "");
  const isTs = !/mp4|cmfv|init/i.test(String(job.filename || ""));
  const ext = /\.(ts)$/i.test(String(job.filename || "")) ? "ts" : "mp4";
  const files = [
    {
      parts,
      mime: isTs ? "video/mp2t" : "video/mp4",
      filename: ensureExt(sanitize(job.filename || "video"), ext)
    }
  ];

  let mode = `mse (${segs.length} fragmentos)`;
  const audioOnly = job.audioOnly === "mp3" || job.audioOnly === true;

  // audio separado (p. ej. YouTube adaptive: itag de audio con mismo id)
  const audioSegs = Array.isArray(job.audioSegs) ? job.audioSegs : [];
  if (audioSegs.length) {
    try {
      const aParts = await fetchSegs(audioSegs, job.audioHeaders || job.headers, job.pageUrl);
      const aMime = /webm|opus/i.test(String(job.audioMime || "")) ? "audio/webm" : "audio/mp4";
      const aExt = aMime === "audio/webm" ? "webm" : "m4a";
      files.push({
        parts: aParts,
        mime: aMime,
        filename: ensureExt(audioOnly ? base : `${base}_audio`, aExt)
      });
      mode += ` + audio (${audioSegs.length} frag)`;
    } catch (e) {
      console.warn("PlayCapture: audio MSE separado falló", e.message);
      mode += " (audio no disponible)";
    }
  }

  return packFiles(files, mode, {
    audioOnly: audioOnly ? "mp3" : "",
    base
  });
}

// ───────────────────────── archivo directo → Telegram ─────────────────────────

async function assembleFile(job) {
  const url = job.url;
  if (!url || !/^https?:/i.test(url)) throw new Error("URL de archivo no válida");
  await reportProgress("Descargando archivo…", 0);
  const bytes = await fetchBytes(url, null, mergeFetchHeaders(job.headers, job.pageUrl));
  if (!bytes || !bytes.length) throw new Error("Archivo vacío o no accesible");
  await reportProgress("Preparando archivo…", 92);
  const ext = extFromUrlLocal(url) || "mp4";
  const mime =
    /webm/i.test(ext) ? "video/webm" :
    /mkv/i.test(ext) ? "video/x-matroska" :
    /mp3/i.test(ext) ? "audio/mpeg" :
    /m4a/i.test(ext) ? "audio/mp4" :
    "video/mp4";
  const filename = ensureExt(sanitize(job.filename || "video"), ext);
  return packFiles([{ parts: [bytes], mime, filename }], `archivo directo (.${ext})`, {
    audioOnly: job.audioOnly === "mp3" || job.audioOnly === true ? "mp3" : "",
    base: sanitize(job.filename || "video").replace(/\.[a-z0-9]{2,5}$/i, "")
  });
}

function extFromUrlLocal(url) {
  try {
    const p = new URL(url).pathname;
    const m = p.match(/\.([a-z0-9]{2,5})(?:$|\?)/i);
    return m ? m[1].toLowerCase() : "";
  } catch (e) {
    return "";
  }
}

// ───────────────────────── mensajes (motor: offscreen / event page FF) ─────────────────────────

globalThis.assembleHls = assembleHls;
globalThis.assembleDash = assembleDash;
globalThis.assembleMse = assembleMse;
globalThis.assembleFile = assembleFile;
globalThis.playCaptureRevoke = function revokeBlob(url) {
  const blob = liveBlobs.get(url);
  if (blob) {
    URL.revokeObjectURL(url);
    liveBlobs.delete(url);
  }
};

// MV3 CSP bloquea scripts inline → engine-init.js pone __PC_ENGINE__.
// Si aún no está (p. ej. event page Firefox sin ese fichero), lo detectamos:
// solo registramos listener fuera del service worker (SW de Chrome no carga este fichero).
function pcShouldRegisterEngineListener() {
  if (globalThis.__PC_ENGINE__) return true;
  try {
    if (typeof ServiceWorkerGlobalScope !== "undefined" && globalThis instanceof ServiceWorkerGlobalScope) {
      return false;
    }
  } catch (e) { /* ignore */ }
  // offscreen / event page con chrome.runtime
  return typeof chrome !== "undefined" && !!chrome.runtime && typeof chrome.runtime.onMessage === "function";
}

if (pcShouldRegisterEngineListener()) {
  globalThis.__PC_ENGINE__ = true;
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (!msg || msg.target !== "offscreen") return false;

    if (msg.type === "PING") {
      respond({ ok: true, engine: true });
      return false;
    }

    if (msg.type === "REVOKE") {
      globalThis.playCaptureRevoke(msg.url);
      if (Array.isArray(msg.urls)) {
        for (const u of msg.urls) globalThis.playCaptureRevoke(u);
      }
      respond({ ok: true });
      return false;
    }

    const runners = {
      HLS_ASSEMBLE: assembleHls,
      DASH_ASSEMBLE: assembleDash,
      MSE_ASSEMBLE: assembleMse,
      FILE_ASSEMBLE: assembleFile
    };
    const run = runners[msg.type];
    if (run) {
      run(msg)
        .then(async (res) => {
          // Quien crea el blob lo descarga aquí mismo (contexto válido)
          try { res = await engineDownload(res); } catch (e) { /* seguir con res */ }
          try { respond(res); } catch (e) { /* canal cerrado */ }
        })
        .catch((e) => {
          try {
            respond({ ok: false, error: String((e && e.message) || e) });
          } catch (e2) { /* canal cerrado */ }
        });
      return true;
    }

    return false;
  });
}
