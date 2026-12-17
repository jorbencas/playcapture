/* PlayCapture — service worker MV3
 * Detecta medios que reproduce el navegador (webRequest + content script)
 * y descarga el vídeo en reproducción a la carpeta de descargas.
 */

const SESSION_KEY = (tabId) => `tab:${tabId}`;
const MAX_ITEMS = 400;
const SEGMENT_MAX_BYTES = 5 * 1024 * 1024; // <5 MB sin extensión => chunk, no archivo
const YT_MIN_SEGS = 3; // mín. fragmentos videoplayback para ofrecer ensamblado
const YT_COOLDOWN_MS = 8000; // auto-descarga al pausar: una vez por ventana

const DEFAULT_SETTINGS = {
  filenamePrefix: "",
  subfolder: "",
  autoDownloadOnPause: false,
  preferredMaxHeight: 0
};

// requestId -> {url, tabId, kind, reqHeaders?, initiator?} (para cruzar cabeceras con la petición)
const reqMeta = new Map();

// auto-descargas por pestaña: tabId -> ts último auto-download
const autoDlAt = new Map();

// ───────────────────────── utilidades de estado ─────────────────────────

async function getSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...(await chrome.storage.sync.get(DEFAULT_SETTINGS)) };
  } catch (e) {
    return { ...DEFAULT_SETTINGS };
  }
}

async function getState(tabId) {
  const key = SESSION_KEY(tabId);
  const got = await chrome.storage.session.get(key);
  return got[key] || { items: [], playing: null, pageTitle: "", yt: {}, videos: [], updatedAt: 0 };
}

async function setState(tabId, state) {
  state.updatedAt = Date.now();
  await chrome.storage.session.set({ [SESSION_KEY(tabId)]: state });
}

/** Al cambiar de vídeo en la misma pestaña: vaciar streams del anterior. */
function purgeStreamsForVideoChange(state) {
  state.items = [];
  state.yt = {};
}

async function clearState(tabId) {
  await chrome.storage.session.remove(SESSION_KEY(tabId));
}

function classifyUrl(url) {
  const clean = url.split("?")[0].split("#")[0].toLowerCase();
  if (/\.m3u8$/.test(clean)) return "manifest";
  if (/\.mpd$/.test(clean)) return "manifest";
  if (/\.(mp4|m4v|webm|mkv|mov|flv|avi|ogv|3gp)$/.test(clean)) return "file";
  if (/\.(m4a|mp3|aac|ogg|oga|wav|opus|flac)$/.test(clean)) return "file";
  if (/\.(vtt|srt|ass|ssa|sub)$/.test(clean)) return "subtitle";
  if (/\.(ts|m4s|cmfv|cmfa|mp4a|aac\.url|key)$/.test(clean)) return "segment";
  return null;
}

function extFromUrl(url) {
  const clean = url.split("?")[0].split("#")[0];
  const m = clean.match(/\.([a-z0-9]{2,5})$/i);
  return m ? m[1].toLowerCase() : null;
}

function extFromContentType(ct) {
  if (!ct) return null;
  ct = ct.split(";")[0].trim().toLowerCase();
  const map = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/x-matroska": "mkv",
    "video/quicktime": "mov",
    "video/mp2t": "ts",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/aac": "aac",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "text/vtt": "vtt",
    "application/x-subrip": "srt",
    "application/vnd.apple.mpegurl": "m3u8",
    "application/x-mpegurl": "m3u8",
    "application/dash+xml": "mpd"
  };
  return map[ct] || null;
}

function sanitizeFilename(name) {
  return (name || "video")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150) || "video";
}

// ───────────────────────── YouTube / MSE chunks ─────────────────────────

function isYoutubeChunk(url, contentType, size) {
  if (!/googlevideo\.com\/videoplayback|\/youtube\.com\/api\/playback/.test(url)) {
    // también aplica a otros MSE genéricos con range=
    if (!/[?&]range=\d+-/.test(url)) return false;
    if (!contentType) return size > 0 && size < SEGMENT_MAX_BYTES;
    return /^video\/|^audio\//.test(contentType) && size < SEGMENT_MAX_BYTES;
  }
  return true;
}

/** URLs sin extensión que aún pueden ser media (para no perder reqMeta). */
function isPotentialMediaUrl(url) {
  if (/googlevideo\.com\/videoplayback|\/youtube\.com\/api\/playback/.test(url)) return true;
  if (/[?&]range=\d+-/.test(url)) return true;
  if (/\.(ts|m4s|cmfv|cmfa|mp4a|mp4v|webm|m4a|mp3)(\?|#|$)/i.test(url)) return true;
  if (/\/(init|segment|chunk|frag)[^/]*\.(mp4|ts|m4s|cmfv|cmfa)(\?|$)/i.test(url)) return true;
  return false;
}

function ytGroupKey(url) {
  try {
    const u = new URL(url);
    const keep = ["itag", "id", "mime", "mn", "ms", "mv", "mip", "mvi", "requiressl", "source", "ctier"];
    const parts = [];
    for (const k of keep) {
      const v = u.searchParams.get(k);
      if (v != null) parts.push(`${k}=${v}`);
    }
    // path de videoplayback solía llevar el id
    const pathId = (u.pathname.match(/\/([^/]+)\/videoplayback/) || [])[1] || "";
    return `${u.origin}|${pathId}|${parts.join("&")}`;
  } catch (e) {
    return url;
  }
}

function parseRangeParam(url) {
  try {
    const r = new URL(url).searchParams.get("range");
    if (!r) return null;
    const m = /^(\d+)-(\d*)$/.exec(r);
    if (!m) return null;
    return { start: parseInt(m[1], 10), end: m[2] ? parseInt(m[2], 10) : null };
  } catch (e) {
    return null;
  }
}

async function noteYtChunk(tabId, url, size, contentType, reqHeaders, initiator) {
  const state = await getState(tabId);
  if (!state.yt) state.yt = {};
  const key = ytGroupKey(url);
  if (!state.yt[key]) state.yt[key] = { segs: [], size: 0, contentType: "", ts: Date.now() };
  const g = state.yt[key];
  if (g.segs.some((s) => s.url === url)) return;
  // cabeceras de la petición original (Referer/Origin) → reenviar al re-descargar
  if (!g.headers && reqHeaders && Object.keys(reqHeaders).length) g.headers = reqHeaders;
  if (!g.initiator && initiator) g.initiator = initiator;
  const range = parseRangeParam(url);
  g.segs.push({ url, start: range ? range.start : g.segs.length, end: range ? range.end : null, size: size || 0 });
  g.segs.sort((a, b) => a.start - b.start);
  g.size += size || 0;
  if (contentType) g.contentType = contentType;
  g.ts = Date.now();

  // podar grupos viejos
  const keys = Object.keys(state.yt);
  if (keys.length > 8) {
    keys.sort((a, b) => state.yt[a].ts - state.yt[b].ts);
    for (let i = 0; i < keys.length - 8; i++) delete state.yt[keys[i]];
  }

  if (g.segs.length >= YT_MIN_SEGS) {
    const mseUrl = `mse://${encodeURIComponent(key)}`;
    const existing = state.items.find((i) => i.url === mseUrl);
    const ct = g.contentType || "";
    const isAudio = ct.startsWith("audio/") || /mime=audio/i.test(key);
    const item = {
      url: mseUrl,
      kind: "mse",
      ext: isAudio ? "m4a" : "",
      contentType: ct,
      size: g.size,
      name: "",
      track: isAudio ? "audio" : "video",
      segCount: g.segs.length,
      ts: Date.now()
    };
    if (existing) {
      Object.assign(existing, item);
    } else {
      state.items.push(item);
    }
  }
  await setState(tabId, state);
  await updateBadge(tabId);
}

function findRelatedAudioGroup(state, videoKey) {
  if (!state.yt) return null;
  const vGroup = state.yt[videoKey];
  if (!vGroup || !vGroup.segs || !vGroup.segs.length) return null;

  const videoCt = (vGroup.contentType || "").toLowerCase();
  if (videoCt.startsWith("audio/")) return null; // ya es audio

  let vId = null;
  let vHost = null;
  try {
    const u = new URL(vGroup.segs[0].url);
    vId = u.searchParams.get("id") || u.searchParams.get("video_id");
    vHost = u.origin;
  } catch (e) { /* ignore */ }

  let best = null;
  let bestScore = -1;
  for (const [k, g] of Object.entries(state.yt)) {
    if (k === videoKey) continue;
    if (!g.segs || !g.segs.length) continue;
    const ct = (g.contentType || "").toLowerCase();
    const isAudio =
      ct.startsWith("audio/") ||
      /mime=audio|audio%2F|audio\//i.test(k);
    if (!isAudio) continue;

    let score = 1;
    try {
      const u = new URL(g.segs[0].url);
      const id = u.searchParams.get("id") || u.searchParams.get("video_id");
      if (vId && id && id === vId) score += 10;
      if (vHost && u.origin === vHost) score += 2;
    } catch (e) { /* ignore */ }

    if (score > bestScore) {
      bestScore = score;
      best = g;
    }
  }
  if (best && bestScore >= 3) return best;
  if (best && (best.contentType || "").startsWith("audio/")) return best;
  return null;
}

// ───────────────────────── alto nivel de items ─────────────────────────

async function addItem(tabId, item) {
  if (tabId < 0) return;
  const state = await getState(tabId);
  const existing = state.items.find((i) => i.url === item.url);
  if (existing) {
    if (item.size && !existing.size) existing.size = item.size;
    if (item.contentType && !existing.contentType) existing.contentType = item.contentType;
    if (item.headers && !existing.headers) existing.headers = item.headers;
    if (item.initiator && !existing.initiator) existing.initiator = item.initiator;
    if (item.kind === "file" && existing.kind === "segment") existing.kind = "file";
    await setState(tabId, state);
    return;
  }
  state.items.push(item);
  if (state.items.length > MAX_ITEMS) {
    const idx = state.items.findIndex((i) => i.kind === "segment");
    state.items.splice(idx >= 0 ? idx : 0, 1);
  }
  await setState(tabId, state);
  await updateBadge(tabId);
}

async function updateBadge(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !tab.active) return;
  } catch (e) {
    return;
  }
  const state = await getState(tabId);
  const interesting = state.items.filter((i) => i.kind !== "segment").length;
  const live = state.playing && !state.playing.paused;
  const text = live
    ? "▶"
    : interesting > 0
      ? String(Math.min(interesting, 99))
      : "";
  chrome.action.setBadgeText({ tabId, text });
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#16a34a" });
}

// ───────────────────────── detección de red ─────────────────────────

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.type === "main_frame") {
      clearState(details.tabId);
      return;
    }
    const kind = classifyUrl(details.url);
    // También registrar URLs sin extensión que puedan ser chunks MSE/media:
    // si no, onHeadersReceived nunca llega a noteYtChunk / clasificación por CT.
    const potential = !kind && isPotentialMediaUrl(details.url);
    if (!kind && !potential) return;
    // Candidatos claros a chunk MSE (range=/googlevideo): NO pre-registrar como
    // segment/file; onHeadersReceived los mandará a noteYtChunk (agrupa en state.yt).
    const isMseCandidate =
      /googlevideo\.com\/videoplayback|\/youtube\.com\/api\/playback/.test(details.url) ||
      /[?&]range=\d+-/.test(details.url);
    reqMeta.set(details.requestId, {
      url: details.url,
      tabId: details.tabId,
      kind: isMseCandidate ? null : kind || null,
      initiator: details.initiator || details.originUrl || details.documentUrl || ""
    });
    if (kind && !isMseCandidate) {
      addItem(details.tabId, {
        url: details.url,
        kind,
        ext: extFromUrl(details.url),
        contentType: "",
        size: 0,
        initiator: details.initiator || details.originUrl || details.documentUrl || "",
        ts: Date.now()
      });
    }
  },
  { urls: ["<all_urls>"] }
);

// Cabeceras salientes (Referer/Origin/UA) → reenviar al re-descargar segmentos.
// Sin ellas el CDN responde 403 desde el contexto offscreen (Origin: chrome-extension://…).
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const meta = reqMeta.get(details.requestId);
    if (!meta) return;
    const headers = {};
    for (const h of details.requestHeaders || []) {
      const n = (h.name || "").toLowerCase();
      if (n === "referer" || n === "origin" || n === "user-agent" || n === "accept" || n === "accept-language") {
        // casing canónico para fetch()
        const canon =
          n === "referer" ? "Referer" :
          n === "origin" ? "Origin" :
          n === "user-agent" ? "User-Agent" :
          n === "accept" ? "Accept" : "Accept-Language";
        if (h.value) headers[canon] = h.value;
      }
    }
    if (Object.keys(headers).length) meta.reqHeaders = headers;
    if (!meta.initiator && details.initiator) meta.initiator = details.initiator;
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders", "extraHeaders"]
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const meta = reqMeta.get(details.requestId);
    reqMeta.delete(details.requestId);
    if (!meta || meta.tabId < 0) return;
    (async () => {
    let ct = "";
    let size = 0;
    let dispName = "";
    for (const h of details.responseHeaders || []) {
      const n = h.name.toLowerCase();
      if (n === "content-type") ct = h.value || "";
      if (n === "content-length") size = parseInt(h.value, 10) || 0;
      if (n === "content-disposition") {
        const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(h.value || "");
        if (m) {
          try { dispName = decodeURIComponent(m[1]); } catch (e) { dispName = m[1]; }
        }
      }
    }

    const ctBase = (ct.split(";")[0] || "").trim().toLowerCase();
    // kind puede ser null (URL sin extensión): hace falta para alcanzar
    // isYoutubeChunk / clasificación por Content-Type.
    let kind = meta.kind != null ? meta.kind : classifyUrl(meta.url);
    const ctExt = extFromContentType(ct);
    const reqHeaders = meta.reqHeaders || null;
    const initiator = meta.initiator || "";

    // Chunks MSE / YouTube: agrupar en state.yt aunque la URL tenga extensión
    // (.m4s/.ts → classifyUrl "segment"). Si no, solo hay items kind=segment,
    // pickDownloadItem devuelve null y el botón queda deshabilitado con
    // «Capturando… N/…» aunque haya cientos de fragmentos.
    if (isYoutubeChunk(meta.url, ctBase, size)) {
      // Quitar el item "segment"/"file" huérfano que pudo crear onBeforeRequest
      if (kind === "segment" || kind === "file") {
        try {
          const st = await getState(meta.tabId);
          const before = st.items.length;
          st.items = st.items.filter((i) => i.url !== meta.url);
          if (st.items.length !== before) await setState(meta.tabId, st);
        } catch (e) { /* ignore */ }
      }
      noteYtChunk(meta.tabId, meta.url, size, ctBase, reqHeaders, initiator);
      return;
    }

    // sin extensión útil: decidir por content-type y tamaño
    if (!kind && (ctBase.startsWith("video/") || ctBase.startsWith("audio/"))) {
      kind = size >= SEGMENT_MAX_BYTES || !size ? "file" : "segment";
      if (ctBase === "application/vnd.apple.mpegurl" || ctBase === "application/x-mpegurl") {
        kind = "manifest";
      }
      if (ctBase === "application/dash+xml") kind = "manifest";
    }
    if (!kind && (ctBase === "text/vtt" || ctBase === "application/x-subrip")) {
      kind = "subtitle";
    }
    // manifiestos servidos sin extensión (query / path raro)
    if (!kind && (ctBase === "application/vnd.apple.mpegurl" || ctBase === "application/x-mpegurl")) {
      kind = "manifest";
    }
    if (!kind && ctBase === "application/dash+xml") kind = "manifest";
    if (!kind) return;

    if (kind === "segment" && size >= SEGMENT_MAX_BYTES) kind = "file";

    addItem(meta.tabId, {
      url: meta.url,
      kind,
      ext: extFromUrl(meta.url) || ctExt || "",
      contentType: ct,
      size,
      name: dispName,
      headers: reqHeaders,
      initiator,
      ts: Date.now()
    });
    })().catch(() => {});
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

// ───────────────────────── mensajes ─────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  // Responder SIEMPRE en los tipos que prometen respuesta (evita
  // "Receiving end does not exist" si el async lanza fuera del try).
  if (msg && msg.type === "MEDIA_STATE") {
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null) return false;
    (async () => {
      try {
        const state = await getState(tabId);
        const incoming = msg.playing || null;
        const wasLive = state.playing && !state.playing.paused;
        if (incoming) {
          const cur = state.playing;
          const score = (p) => (p ? (p.paused ? 0 : 1) * (p.w * p.h + 1) : -1);
          const sameSrc = cur && incoming.src && incoming.src === cur.src;
          const srcChanged = !!(cur && cur.src && incoming.src && incoming.src !== cur.src);
          // Aceptar siempre cambio de src (vídeo nuevo en la misma pestaña),
          // o si no hay actual, o si mejora el score (o igual: playing gana a pausa).
          const shouldReplace =
            !cur ||
            sameSrc ||
            srcChanged ||
            (incoming.src && !cur.src) ||
            score(incoming) >= score(cur) ||
            (!incoming.paused && cur.paused);
          if (shouldReplace) {
            if (srcChanged) {
              purgeStreamsForVideoChange(state);
            }
            state.playing = incoming;
          }
        } else if (msg.reset) {
          state.playing = null;
        }
        // lista de <video> del frame (para "múltiples vídeos")
        if (Array.isArray(msg.videos)) {
          state.videos = msg.videos.slice(0, 20);
        }
        if (msg.pageTitle) state.pageTitle = msg.pageTitle;
        if (msg.pageUrl) state.pageUrl = msg.pageUrl;
        await setState(tabId, state);
        await updateBadge(tabId);

        const nowPlaying = state.playing;
        const justPaused = wasLive && nowPlaying && nowPlaying.paused && msg.reason === "pause";
        if (justPaused) {
          await maybeAutoDownload(tabId, state);
        }
        respond({ ok: true });
      } catch (e) {
        try { respond({ ok: false, error: String((e && e.message) || e) }); } catch (e2) { /* ignore */ }
      }
    })();
    return true;
  }

  // ⟳ del popup: pedir al content que reenvíe el estado real
  if (msg && msg.type === "RESYNC") {
    (async () => {
      try {
        const tabId = msg.tabId;
        let contentOk = false;
        let contentErr = "";
        if (tabId != null) {
          try {
            const res = await chrome.tabs.sendMessage(tabId, { type: "RESYNC" });
            contentOk = !!(res && res.ok);
            if (res && res.error) contentErr = res.error;
          } catch (e) {
            contentErr = String((e && e.message) || e);
          }
        }
        const state = tabId != null ? await getState(tabId) : null;
        const stale =
          !state ||
          !state.updatedAt ||
          Date.now() - state.updatedAt > 4000;
        respond({
          ok: true,
          contentOk,
          contentError: contentErr,
          stale,
          updatedAt: (state && state.updatedAt) || 0,
          hasVideo: !!(state && state.playing),
          itemCount: (state && state.items && state.items.length) || 0
        });
      } catch (e) {
        try {
          respond({ ok: false, error: String((e && e.message) || e) });
        } catch (e2) { /* ignore */ }
      }
    })();
    return true;
  }

  if (msg && msg.type === "GET_STATE") {
    (async () => {
      try {
        const state = await getState(msg.tabId);
        respond(state || { items: [], playing: null, pageTitle: "", yt: {}, videos: [], updatedAt: 0 });
      } catch (e) {
        try {
          respond({ items: [], playing: null, pageTitle: "", yt: {}, videos: [], updatedAt: 0, error: String(e) });
        } catch (e2) { /* ignore */ }
      }
    })();
    return true;
  }

  if (msg && msg.type === "GET_SETTINGS") {
    (async () => {
      try {
        respond(await getSettings());
      } catch (e) {
        try { respond({ ...DEFAULT_SETTINGS }); } catch (e2) { /* ignore */ }
      }
    })();
    return true;
  }

  if (msg && msg.type === "SUGGEST_FILENAME") {
    (async () => {
      try {
        const settings = await getSettings();
        const filename = await suggestFilename(
          msg.item || { url: "", kind: "file", ext: "" },
          msg.pageTitle || "",
          settings
        );
        respond({ ok: true, filename });
      } catch (e) {
        try {
          respond({ ok: false, error: String((e && e.message) || e), filename: "" });
        } catch (e2) { /* ignore */ }
      }
    })();
    return true;
  }

  if (msg && msg.type === "DOWNLOAD") {
    (async () => {
      // Job en session: si el popup se cierra, al reabrirlo retoma la descarga.
      const jobBase = {
        ts: Date.now(),
        audioOnly: msg.audioOnly || "",
        filenameHint: msg.filename || "",
        pageTitle: msg.pageTitle || ""
      };
      try {
        // progreso residual de una descarga anterior → barra del popup no arranca en 100%
        try {
          await chrome.storage.session.remove("pc_progress");
        } catch (e) { /* ignore */ }
        await chrome.storage.session.set({
          pc_dl_job: { ...jobBase, phase: "start" }
        });
        const result = await startDownload(
          msg.item,
          msg.pageTitle || "",
          msg.tabId,
          msg.quality || null,
          msg.filename || "",
          msg.audioOnly || ""
        );
        await chrome.storage.session.set({
          pc_dl_job: {
            ...jobBase,
            phase: "downloading",
            id: result.id,
            filename: result.filename || "",
            mode: result.mode || "",
            ts: Date.now()
          }
        });
        // vigilar fin → limpiar job (aunque el popup esté cerrado)
        if (result && result.id != null) {
          const clearJob = () => {
            chrome.storage.session.remove("pc_dl_job").catch(() => {});
            chrome.storage.session.remove("pc_progress").catch(() => {});
          };
          const listener = (delta) => {
            if (delta.id !== result.id || !delta.state) return;
            const st = delta.state.current;
            if (st === "complete" || st === "interrupted") {
              try { chrome.downloads.onChanged.removeListener(listener); } catch (e) { /* ignore */ }
              clearJob();
            }
          };
          try { chrome.downloads.onChanged.addListener(listener); } catch (e) { /* ignore */ }
        }
        try {
          respond({ ok: true, ...result });
        } catch (e) {
          // popup cerrado durante el ensamblaje: el job ya quedó escrito
        }
      } catch (e) {
        try {
          await chrome.storage.session.remove("pc_dl_job");
        } catch (e2) { /* ignore */ }
        try {
          respond({ ok: false, error: String((e && e.message) || e) });
        } catch (e2) { /* ignore */ }
      }
    })();
    return true;
  }

  if (msg && msg.type === "DOWNLOAD_STATUS") {
    (async () => {
      try {
        const found = await chrome.downloads.search({ id: msg.id });
        const d = found[0];
        respond({
          exists: !!d,
          state: d && d.state,
          bytes: d && d.bytesReceived,
          total: d && d.totalBytes
        });
      } catch (e) {
        try { respond({ exists: false }); } catch (e2) { /* ignore */ }
      }
    })();
    return true;
  }

  // Mensajes del motor offscreen: este listener NO los reclama (return false)
  // para que el documento offscreen pueda responder.
  return false;
});

async function maybeAutoDownload(tabId, state) {
  const settings = await getSettings();
  if (!settings.autoDownloadOnPause) return;
  const last = autoDlAt.get(tabId) || 0;
  if (Date.now() - last < YT_COOLDOWN_MS) return;
  autoDlAt.set(tabId, Date.now());

  const item = pickDownloadableItem(state);
  if (!item) return;
  try {
    // respeta la calidad preferida del usuario (0 = mejor)
    await startDownload(
      item,
      state.pageTitle || "",
      tabId,
      { maxHeight: settings.preferredMaxHeight || 0, ytKey: "" }
    );
  } catch (e) {
    console.warn("PlayCapture: auto-download falló", e);
  }
}

function pickDownloadableItem(state) {
  const playing = state.playing;
  if (playing && !playing.isBlob && !playing.isMse && playing.src && /^https?:/.test(playing.src)) {
    return {
      url: playing.src,
      kind: "file",
      ext: extFromUrl(playing.src) || "",
      contentType: "",
      size: 0,
      name: ""
    };
  }
  const streams = (state.items || []).filter((i) => i.kind === "manifest");
  if (streams.length) {
    return streams.slice().sort((a, b) => (b.size || 0) - (a.size || 0))[0];
  }
  const mses = (state.items || []).filter((i) => i.kind === "mse" && i.track !== "audio");
  if (mses.length) {
    return mses.slice().sort((a, b) => (b.segCount || 0) - (a.segCount || 0))[0];
  }
  const anyMse = (state.items || []).filter((i) => i.kind === "mse");
  if (anyMse.length) {
    return anyMse.slice().sort((a, b) => (b.segCount || 0) - (a.segCount || 0))[0];
  }
  return null;
}

// ───────────────────────── descarga ─────────────────────────

// DNR: fijar Referer/Origin en las peticiones del motor (fetch() no puede
// escribir cabeceras prohibidas; sin ellas el CDN responde 403).
const DNR_FETCH_RULE_ID = 90001;

function pageOriginOf(pageUrl) {
  try {
    return new URL(pageUrl).origin;
  } catch (e) {
    return "";
  }
}

async function applyFetchIdentity(headers, pageUrl, sampleUrls) {
  try {
    const dnr = chrome.declarativeNetRequest;
    if (!dnr || typeof dnr.updateSessionRules !== "function") return;
    const referer =
      (headers && headers.Referer) ||
      (pageUrl ? pageOriginOf(pageUrl) + "/" : "");
    const origin = (headers && headers.Origin) || pageOriginOf(pageUrl);
    const requestHeaders = [];
    if (referer) requestHeaders.push({ header: "Referer", operation: "set", value: referer });
    if (origin) requestHeaders.push({ header: "Origin", operation: "set", value: origin });
    if (!requestHeaders.length) return;

    const domains = [];
    for (const u of sampleUrls || []) {
      try {
        const h = new URL(u).hostname;
        if (h && domains.indexOf(h) < 0) domains.push(h);
        if (domains.length >= 20) break;
      } catch (e) { /* ignore */ }
    }
    // Sin dominios → regla amplia (solo durante la descarga). Con dominios
    // (MSE: todas las URLs las conocemos) se acota para no tocar otras pestañas.
    const condition = { resourceTypes: ["xmlhttprequest", "other", "media", "sub_frame"] };
    if (domains.length) condition.requestDomains = domains;

    await dnr.updateSessionRules({
      removeRuleIds: [DNR_FETCH_RULE_ID],
      addRules: [
        {
          id: DNR_FETCH_RULE_ID,
          priority: 1,
          action: { type: "modifyHeaders", requestHeaders },
          condition
        }
      ]
    });
  } catch (e) {
    console.warn("PlayCapture: no se pudieron fijar cabeceras DNR", e);
  }
}

async function clearFetchIdentity() {
  try {
    const dnr = chrome.declarativeNetRequest;
    if (!dnr || typeof dnr.updateSessionRules !== "function") return;
    await dnr.updateSessionRules({ removeRuleIds: [DNR_FETCH_RULE_ID] });
  } catch (e) { /* ignore */ }
}

async function state0PageUrl(tabId) {
  if (tabId == null || tabId < 0) return "";
  try {
    const st = await getState(tabId);
    return st.pageUrl || "";
  } catch (e) {
    return "";
  }
}

async function applyFilename(name, settings) {
  let out = sanitizeFilename(name);
  if (settings.filenamePrefix) {
    out = sanitizeFilename(settings.filenamePrefix + out);
  }
  if (settings.subfolder) {
    const folder = settings.subfolder.replace(/^\/+|\/+$/g, "");
    if (folder && !folder.includes("..")) {
      return `${folder}/${out}`;
    }
  }
  return out;
}

/** Limpia el título de pestaña para usarlo como nombre de archivo. */
function titleToStem(pageTitle) {
  if (!pageTitle) return "";
  let t = String(pageTitle).trim();
  // quitar marca del sitio al final: "… | HDFull", "… – HDFull", etc.
  t = t.split(/\s*[|•·]\s*/i)[0];
  t = t.replace(/\s+[-–—]\s+(hdfull|youtube|netflix|prime video|disney\+?|playcapture).*$/i, "");
  t = t.replace(/[<>:"/\\|?*\x00-\x1f]/g, " ");
  t = t.replace(/\s+/g, " ").trim();
  t = t.replace(/[.\s]+$/, "");
  if (t.length > 120) t = t.slice(0, 120).trim();
  return t;
}

async function suggestFilename(item, pageTitle, settings) {
  const ext =
    item.ext ||
    extFromUrl(item.url || "") ||
    extFromContentType(item.contentType) ||
    (item.kind === "subtitle" ? "vtt" : item.kind === "mse" ? "mp4" : "mp4");

  // 1) Título de la pestaña (lo que muestra el popup) — prioridad máxima
  let stem = titleToStem(pageTitle);

  // 2) nombre detectado en el item
  if (!stem && item.name) {
    stem = sanitizeFilename(String(item.name)).replace(/\.[a-z0-9]{2,5}$/i, "").trim();
  }

  // 3) último segmento de la URL si no es genérico
  if (!stem) {
    let raw = "";
    try {
      const u = new URL(item.url || "");
      raw = decodeURIComponent(u.pathname.split("/").pop() || "");
    } catch (e) { /* ignore */ }
    if (item.kind === "mse") raw = "";
    const urlStem = sanitizeFilename(raw.replace(/\.[a-z0-9]{2,5}$/i, ""));
    if (
      urlStem &&
      urlStem !== "video" &&
      !/^(index|master|playlist|chunk|segment|init|videoplayback|manifest)$/i.test(urlStem)
    ) {
      stem = urlStem;
    }
  }

  if (!stem) stem = "video";

  let base = `${stem}.${ext}`;
  // asegurar extensión
  if (!/\.[a-z0-9]{2,5}$/i.test(base)) {
    base = `${base}.${ext}`;
  }
  return applyFilename(base, settings);
}

async function startDownload(item, pageTitle, tabId, quality, filenameOverride, audioOnly) {
  const settings = await getSettings();
  let filename;
  const wantMp3 = audioOnly === "mp3" || audioOnly === true;
  if (filenameOverride && String(filenameOverride).trim()) {
    // nombre elegido por el usuario en el popup (sigue aplicando prefijo/subcarpeta)
    filename = await applyFilename(String(filenameOverride).trim(), settings);
    if (wantMp3) filename = filename.replace(/\.[a-z0-9]{2,5}$/i, "") + ".mp3";
  } else {
    filename = await suggestFilename(item, pageTitle, settings);
    if (wantMp3) filename = filename.replace(/\.[a-z0-9]{2,5}$/i, "") + ".mp3";
  }
  // calidad: si el popup no manda nada, usar la preferida (auto-download)
  const q =
    quality && typeof quality === "object"
      ? quality
      : { maxHeight: settings.preferredMaxHeight || 0, ytKey: "" };
  const maxHeight = parseInt(q.maxHeight, 10) || 0;
  const ytKeyPref = q.ytKey || "";
  const jobAudio = wantMp3 ? "mp3" : "";

  if (item.kind === "subtitle") {
    const id = await chrome.downloads.download({
      url: item.url,
      filename,
      saveAs: false
    });
    return { id, filename, mode: "subtítulo" };
  }

  if (item.kind === "file") {
    // Vídeo/audio directo → pasa por re-encode Telegram (FILE_ASSEMBLE)
    const looksVideo = /\.(mp4|m4v|webm|mkv|mov|ts|flv|avi|m3u8)$/i.test(item.url) ||
      /video\/|audio\/mp4|audio\/mpeg/i.test(item.contentType || "") ||
      !item.ext || /^(mp4|m4v|webm|mkv|mov|ts)$/i.test(item.ext || "");
    const isProbablyMedia = looksVideo && !/\.(zip|rar|7z|pdf|jpg|jpeg|png|gif|svg|css|js|json|xml|html?)$/i.test(item.url);
    if (isProbablyMedia) {
      try {
        await applyFetchIdentity(
          item.headers || null,
          item.initiator || (await state0PageUrl(tabId)) || "",
          [item.url]
        );
        return await downloadViaAssembler({
          type: "FILE_ASSEMBLE",
          url: item.url,
          filename,
          audioOnly: jobAudio,
          headers: item.headers || null,
          pageUrl: item.initiator || (await state0PageUrl(tabId)) || ""
        });
      } catch (e) {
        console.warn("PlayCapture: re-encode directo falló, descarga cruda", e);
        // fallback: descarga cruda
      } finally {
        await clearFetchIdentity();
      }
    }
    const id = await chrome.downloads.download({
      url: item.url,
      filename,
      saveAs: false
    });
    return { id, filename, mode: "directo" };
  }

  if (item.kind === "manifest") {
    const ext = (item.ext || extFromUrl(item.url) || "").toLowerCase();
    const pageUrl = item.initiator || (await state0PageUrl(tabId)) || "";
    const headers = item.headers || null;
    if (ext === "m3u8" || /m3u8/i.test(item.url)) {
      // segmentos HLS suelen estar en otro host que el manifiesto → regla amplia
      await applyFetchIdentity(headers, pageUrl, []);
      try {
        return await downloadViaAssembler({
          type: "HLS_ASSEMBLE",
          url: item.url,
          filename,
          maxHeight,
          audioOnly: jobAudio,
          headers,
          pageUrl
        });
      } finally {
        await clearFetchIdentity();
      }
    }
    if (ext === "mpd" || /\.mpd/i.test(item.url)) {
      await applyFetchIdentity(headers, pageUrl, []);
      try {
        return await downloadViaAssembler({
          type: "DASH_ASSEMBLE",
          url: item.url,
          filename,
          maxHeight,
          audioOnly: jobAudio,
          headers,
          pageUrl
        });
      } finally {
        await clearFetchIdentity();
      }
    }
    throw new Error("Tipo de manifiesto no soportado");
  }

  if (item.kind === "mse") {
    if (tabId == null) throw new Error("Pestaña desconocida para ensamblar MSE");
    const state = await getState(tabId);
    let key = decodeURIComponent(String(item.url).replace(/^mse:\/\//, ""));
    // calidad elegida en el popup: grupo MSE concreto
    if (ytKeyPref && state.yt && state.yt[ytKeyPref] && state.yt[ytKeyPref].segs) {
      key = ytKeyPref;
    } else if (maxHeight > 0 && state.yt) {
      const picked = pickYtGroupByHeight(state, maxHeight);
      if (picked) key = picked;
    }
    const group = state.yt && state.yt[key];
    if (!group || !group.segs || !group.segs.length) {
      throw new Error("Grupo MSE expirado; vuelve a reproducir unos segundos");
    }
    const job = {
      type: "MSE_ASSEMBLE",
      segs: group.segs,
      filename,
      audioOnly: jobAudio,
      headers: group.headers || null,
      pageUrl: group.initiator || state.pageUrl || ""
    };
    // si es vídeo, intentar traer también la pista de audio del mismo contenido
    const isAudioTrack =
      item.track === "audio" || (group.contentType || "").startsWith("audio/");
    if (!isAudioTrack) {
      const audio = findRelatedAudioGroup(state, key);
      if (audio && audio.segs && audio.segs.length) {
        job.audioSegs = audio.segs;
        job.audioMime = audio.contentType || "";
        job.audioHeaders = audio.headers || null;
      }
    }
    // MSE: conocemos todas las URLs → acotar la regla DNR a sus hosts
    const sample = [];
    const seenHosts = {};
    for (const s of group.segs) {
      try {
        const h = new URL(s.url).hostname;
        if (h && !seenHosts[h]) {
          seenHosts[h] = 1;
          sample.push(s.url);
        }
      } catch (e) { /* ignore */ }
      if (sample.length >= 20) break;
    }
    if (job.audioSegs) {
      for (const s of job.audioSegs) {
        try {
          const h = new URL(s.url).hostname;
          if (h && !seenHosts[h]) {
            seenHosts[h] = 1;
            sample.push(s.url);
          }
        } catch (e) { /* ignore */ }
        if (sample.length >= 20) break;
      }
    }
    await applyFetchIdentity(job.headers, job.pageUrl, sample);
    try {
      return await downloadViaAssembler(job);
    } finally {
      await clearFetchIdentity();
    }
  }

  throw new Error("Este elemento es un fragmento; descarga el manifiesto o el archivo completo");
}

const YT_ITAG_HEIGHTS = {
  16: 144, 18: 360, 22: 720,
  133: 240, 134: 360, 135: 480, 136: 720, 137: 1080, 138: 2160,
  160: 144, 264: 1440, 266: 2160, 298: 720, 299: 1080,
  242: 240, 243: 360, 244: 480, 247: 720, 248: 1080,
  271: 1440, 272: 2160, 302: 720, 303: 1080, 308: 1440,
  313: 2160, 315: 2160
};

function ytHeightOf(key, group) {
  const sample = (group.segs && group.segs[0] && group.segs[0].url) || key;
  const m = /[?&]itag=(\d+)/i.exec(sample) || /itag=(\d+)/i.exec(key);
  if (!m) return 0;
  return YT_ITAG_HEIGHTS[parseInt(m[1], 10)] || 0;
}

function pickYtGroupByHeight(state, maxHeight) {
  if (!state.yt || !maxHeight) return null;
  let bestKey = null;
  let bestH = 0;
  let bestSegs = 0;
  for (const [k, g] of Object.entries(state.yt)) {
    if (!g || !g.segs || !g.segs.length) continue;
    const ct = (g.contentType || "").toLowerCase();
    const sample = (g.segs[0] && g.segs[0].url) || k;
    if (ct.startsWith("audio/") || /mime=audio|audio%2F|audio\//i.test(sample)) continue;
    const h = ytHeightOf(k, g);
    if (h <= 0) continue;
    const fits = h <= maxHeight;
    const bestFits = bestH > 0 && bestH <= maxHeight;
    let better = false;
    if (fits && !bestFits) better = true;
    else if (fits === bestFits && h > 0) {
      if (fits) better = h > bestH || (h === bestH && g.segs.length > bestSegs);
      else better = h < bestH || (h === bestH && g.segs.length > bestSegs);
    }
    if (better || (!bestKey && fits)) {
      bestKey = k;
      bestH = h;
      bestSegs = g.segs.length;
    }
  }
  return bestKey;
}

// ───────────────────────── ensamblaje multi-navegador ─────────────────────────

function canDirectAssemble() {
  return (
    typeof globalThis.assembleHls === "function" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  );
}

function isConnectionError(e) {
  return /Receiving end does not exist|Could not establish connection|message port closed/i.test(
    String((e && e.message) || e)
  );
}

async function runAssembleDirect(job) {
  const map = {
    HLS_ASSEMBLE: globalThis.assembleHls,
    DASH_ASSEMBLE: globalThis.assembleDash,
    MSE_ASSEMBLE: globalThis.assembleMse,
    FILE_ASSEMBLE: globalThis.assembleFile
  };
  const fn = map[job.type];
  if (!fn) throw new Error(`Ensamblador no disponible: ${job.type}`);
  return fn(job);
}

async function ensureOffscreen() {
  if (!chrome.offscreen || typeof chrome.offscreen.createDocument !== "function") {
    throw new Error("chrome.offscreen no disponible");
  }
  try {
    if (typeof chrome.runtime.getContexts === "function") {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"]
      });
      if (contexts.length > 0) return;
    }
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "Ensamblar streams HLS/DASH/MSE en un blob descargable"
    });
  } catch (e) {
    if (!/already exists|Only a single offscreen/i.test(String(e && e.message))) {
      throw e;
    }
  }
}

async function pingOffscreen(timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await chrome.runtime.sendMessage({ target: "offscreen", type: "PING" });
      if (res && res.ok) return true;
      lastErr = new Error((res && res.error) || "PING sin ok");
    } catch (e) {
      lastErr = e;
      if (!isConnectionError(e)) return false;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw lastErr || new Error("Motor offscreen no respondió (PING)");
}

async function recreateOffscreen() {
  try {
    if (chrome.offscreen && typeof chrome.offscreen.closeDocument === "function") {
      await chrome.offscreen.closeDocument();
    }
  } catch (e) { /* no había */ }
  try {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "Ensamblar streams HLS/DASH/MSE en un blob descargable"
    });
  } catch (e) {
    if (!/already exists|Only a single offscreen/i.test(String(e && e.message))) {
      throw e;
    }
  }
}

async function sendToOffscreen(job, attempts = 6) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await chrome.runtime.sendMessage({ target: "offscreen", ...job });
      if (res && res.ok) return res;
      if (res && res.error) {
        // error de lógica del ensamblador (no de conexión): no reintentar
        if (!isConnectionError(new Error(res.error))) {
          throw new Error(res.error);
        }
        lastErr = new Error(res.error);
      } else {
        lastErr = new Error("Respuesta vacía del motor offscreen");
      }
    } catch (e) {
      if (!isConnectionError(e)) throw e;
      lastErr = e;
      if (i === Math.floor(attempts / 2)) {
        try {
          await recreateOffscreen();
          await pingOffscreen(3000);
        } catch (e2) { /* seguimos reintentando */ }
      }
    }
    await new Promise((r) => setTimeout(r, 150 * (i + 1)));
  }
  throw lastErr || new Error("Could not establish connection. Receiving end does not exist.");
}

async function waitForExtensionPage(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hits = await chrome.tabs.query({ url });
    if (hits.length) {
      const tab = hits[0];
      if (tab.status === "complete") return tab;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("El motor de ensamblaje no cargó a tiempo");
}

async function sendToEngineTab(job) {
  const url = chrome.runtime.getURL("offscreen.html");
  let created = false;
  let tab = null;
  try {
    const hits = await chrome.tabs.query({ url });
    tab = hits[0] || null;
    if (!tab) {
      tab = await chrome.tabs.create({ url, active: false });
      created = true;
    }
    tab = await waitForExtensionPage(url);
    // esperar a que la pestaña registre el listener
    let lastErr = null;
    let res = null;
    for (let i = 0; i < 8; i++) {
      try {
        res = await chrome.runtime.sendMessage({ target: "offscreen", ...job });
        if (res) break;
      } catch (e) {
        lastErr = e;
        if (!isConnectionError(e)) throw e;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!res) throw lastErr || new Error("Fallo al ensamblar el stream (motor)");
    if (!res.ok) throw new Error(res.error || "Fallo al ensamblar el stream (motor)");
    // NO cerrar la pestaña aquí: el blobUrl sigue vivo en ese documento
    // hasta que chrome.downloads lo consuma (downloadViaAssembler).
    if (created && tab && tab.id != null) {
      res._engineTabId = tab.id;
      res._engineTabCreated = true;
    }
    return res;
  } catch (e) {
    if (created && tab && tab.id != null) {
      try { await chrome.tabs.remove(tab.id); } catch (e2) { /* ignore */ }
    }
    throw e;
  }
}

async function runAssembly(job) {
  // 1) Directo: Firefox event page con assemble.js (createObjectURL OK)
  if (canDirectAssemble()) {
    try {
      return await runAssembleDirect(job);
    } catch (e) {
      // error de lógica del ensamblador (playlist inválida, etc.): no enmascarar
      if (!isConnectionError(e) && !/Ensamblador no disponible/i.test(String(e && e.message))) {
        // solo caer a offscreen/pestaña si el fallo es de contexto, no del job
        const msg = String((e && e.message) || e);
        if (!/createObjectURL|URL is not a function|blob/i.test(msg)) throw e;
      }
      console.warn("PlayCapture: ensamblaje directo falló, pruebo offscreen/pestaña", e);
    }
  }
  // 2) Chrome: documento offscreen (esperar PING antes del job)
  if (chrome.offscreen && typeof chrome.offscreen.createDocument === "function") {
    try {
      await ensureOffscreen();
      try {
        await pingOffscreen(4000);
      } catch (e) {
        await recreateOffscreen();
        await pingOffscreen(4000);
      }
      return await sendToOffscreen(job);
    } catch (e) {
      // Error de lógica del ensamblador (sendToOffscreen ya lo lanzó limpio):
      // NO intentar pestaña motor (enmascararía el error con timeout).
      if (!isConnectionError(e)) {
        const msg = String((e && e.message) || e);
        if (!/chrome\.offscreen|no disponible|PING|offscreen/i.test(msg)) throw e;
      }
      console.warn("PlayCapture: offscreen falló, pruebo pestaña motor", e);
    }
  }
  // 3) Firefox sin offscreen: pestaña oculta con offscreen.html
  return sendToEngineTab(job);
}

function revokeAssembled(res) {
  if (!res) return;
  const urls = [];
  if (res.blobUrl) urls.push(res.blobUrl);
  if (Array.isArray(res.files)) {
    for (const f of res.files) if (f && f.blobUrl) urls.push(f.blobUrl);
  }
  if (!urls.length) return;
  if (typeof globalThis.playCaptureRevoke === "function") {
    for (const u of urls) globalThis.playCaptureRevoke(u);
    return;
  }
  chrome.runtime.sendMessage({ target: "offscreen", type: "REVOKE", urls }).catch(() => {});
}

async function downloadViaAssembler(job) {
  const res = await runAssembly(job);
  if (!res || !res.ok) {
    throw new Error((res && res.error) || "Fallo al ensamblar el stream");
  }

  // Motor (offscreen/pestaña) ya hizo chrome.downloads.download de SUS blobs
  if (res.downloaded && res.id != null) {
    if (res._engineTabCreated && res._engineTabId != null) {
      await closeEngineTabWhenDone(res._engineTabId, res.id);
    }
    const extra = Array.isArray(res.files) && res.files.length > 1
      ? ` (+${res.files.length - 1} audio/extra)`
      : "";
    return {
      id: res.id,
      filename: res.filename,
      mode: (res.mode || "stream") + extra
    };
  }

  // Fallback: blob en el MISMO contexto del SW (Firefox event page directo)
  const toDownload = Array.isArray(res.files) && res.files.length
    ? res.files
    : [{ blobUrl: res.blobUrl, filename: res.filename }];

  let lastId = null;
  let lastFilename = toDownload[toDownload.length - 1].filename;
  try {
    for (const f of toDownload) {
      lastId = await chrome.downloads.download({
        url: f.blobUrl,
        filename: f.filename,
        saveAs: false
      });
      lastFilename = f.filename;
    }
  } finally {
    // pestaña motor: cerrar solo cuando la descarga termine (el blob vive allí)
    if (res._engineTabCreated && res._engineTabId != null) {
      if (lastId != null) {
        await closeEngineTabWhenDone(res._engineTabId, lastId);
      } else {
        try { await chrome.tabs.remove(res._engineTabId); } catch (e) { /* ignore */ }
      }
    }
  }

  const id = lastId;
  const listener = (delta) => {
    if (delta.id !== id || !delta.state) return;
    const st = delta.state.current;
    if (st === "complete" || st === "interrupted") {
      chrome.downloads.onChanged.removeListener(listener);
      revokeAssembled(res);
    }
  };
  chrome.downloads.onChanged.addListener(listener);

  const extra = Array.isArray(res.files) && res.files.length > 1
    ? ` (+${res.files.length - 1} audio/extra)`
    : "";
  return {
    id,
    filename: lastFilename,
    mode: (res.mode || "stream") + extra
  };
}

/** Cierra la pestaña motor cuando la descarga termine (blob = su documento). */
async function closeEngineTabWhenDone(tabId, downloadId) {
  if (tabId == null) return;
  const close = () => {
    try { chrome.tabs.remove(tabId); } catch (e) { /* ignore */ }
  };
  try {
    const listener = (delta) => {
      if (delta.id !== downloadId || !delta.state) return;
      const st = delta.state.current;
      if (st === "complete" || st === "interrupted") {
        try { chrome.downloads.onChanged.removeListener(listener); } catch (e) { /* ignore */ }
        close();
      }
    };
    chrome.downloads.onChanged.addListener(listener);
    // por si onChanged no llega: cierre de seguridad
    setTimeout(close, 5 * 60 * 1000);
  } catch (e) {
    close();
  }
}

// ───────────────────────── limpieza ─────────────────────────

// Menú contextual (clic derecho → descargar / MP3)
const MENU_DOWNLOAD = "pc-download-playing";
const MENU_AUDIO_MP3 = "pc-audio-mp3";

function setupContextMenus() {
  if (!chrome.contextMenus || typeof chrome.contextMenus.create !== "function") return;
  try {
    chrome.contextMenus.removeAll(() => {
      try {
        chrome.contextMenus.create({
          id: MENU_DOWNLOAD,
          title: "PlayCapture: descargar vídeo",
          contexts: ["page", "video", "audio", "link"]
        });
        chrome.contextMenus.create({
          id: MENU_AUDIO_MP3,
          title: "PlayCapture: extraer audio MP3",
          contexts: ["page", "video", "audio"]
        });
      } catch (e) { /* ya existe / contexto inválido */ }
    });
  } catch (e) { /* ignore */ }
}

function pickContextItem(state, info) {
  const urls = [info && info.srcUrl, info && info.linkUrl].filter(
    (u) => u && /^https?:/i.test(u)
  );
  for (const u of urls) {
    const kind = classifyUrl(u);
    if (kind === "file" || kind === "manifest" || kind === "subtitle") {
      return {
        url: u,
        kind,
        ext: extFromUrl(u) || "",
        contentType: "",
        size: 0,
        name: ""
      };
    }
  }
  const picked = state ? pickDownloadableItem(state) : null;
  if (picked) return picked;
  const u = urls[0];
  if (u) {
    return {
      url: u,
      kind: "file",
      ext: extFromUrl(u) || "",
      contentType: "",
      size: 0,
      name: ""
    };
  }
  return null;
}

if (chrome.runtime.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => setupContextMenus());
}
if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => setupContextMenus());
}
// crear también al cargar el SW (si onInstalled ya corrió, removeAll+create es idempotente)
setupContextMenus();

if (chrome.contextMenus && chrome.contextMenus.onClicked) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (!info || !tab || tab.id == null) return;
    const id = info.menuItemId;
    if (id !== MENU_DOWNLOAD && id !== MENU_AUDIO_MP3) return;
    const audioOnly = id === MENU_AUDIO_MP3 ? "mp3" : "";
    (async () => {
      try {
        const state = await getState(tab.id);
        const item = pickContextItem(state, info);
        if (!item) return;
        await startDownload(
          item,
          (state && state.pageTitle) || tab.title || "",
          tab.id,
          null,
          "",
          audioOnly
        );
      } catch (e) {
        console.warn("PlayCapture: menú contextual falló", e);
      }
    })();
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  clearState(tabId);
  autoDlAt.delete(tabId);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  await updateBadge(tabId);
});

chrome.runtime.onStartup.addListener(async () => {
  const all = await chrome.storage.session.get();
  const keep = {};
  const tabs = await chrome.tabs.query({});
  const ids = new Set(tabs.map((t) => t.id));
  for (const [k, v] of Object.entries(all)) {
    if (k.startsWith("tab:")) {
      const id = parseInt(k.slice(4), 10);
      if (ids.has(id)) keep[k] = v;
    }
  }
  await chrome.storage.session.clear();
  await chrome.storage.session.set(keep);
});
