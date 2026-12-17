/* PlayCapture — popup */

const $ = (id) => document.getElementById(id);

let activeTabId = null;
let state = null;
let showAll = false;
let pollTimer = null;      // progreso de descarga
let stateTimer = null;     // polling de estado (popup abierto)
// Preferencia de calidad: maxHeight (0 = mejor) o ytKey (grupo MSE concreto)
let qualityPref = { maxHeight: 0, ytKey: "" };
let qualityToken = 0;
let dlActive = false;      // hay descarga en curso (no pisar su UI)
let ready = false;         // vídeo listo para descargar (acelera/slow polling)
let dlHideTimer = null;    // setTimeout que vuelve a listez tras ✓ Completado
let downloadStartTs = 0;   // token: ignora pc_progress anterior a esta descarga
let dlGen = 0;             // generación de descarga: progTimer no pisa trackProgress
let engineSubBase = "";    // sub base durante ensamblado (filename / mp3)

/** Borra progreso residual del motor para que la barra no arranque en 100%. */
async function clearEngineProgress() {
  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.session && chrome.storage.session.remove) {
      await chrome.storage.session.remove("pc_progress");
    }
  } catch (e) { /* ignore */ }
}

// itag YouTube → altura (parcial; lo que no aparece se muestra como "itag N")
const YT_ITAG_HEIGHTS = {
  16: 144, 18: 360, 22: 720,
  133: 240, 134: 360, 135: 480, 136: 720, 137: 1080, 138: 2160,
  160: 144, 264: 1440, 266: 2160, 298: 720, 299: 1080,
  242: 240, 243: 360, 244: 480, 247: 720, 248: 1080,
  271: 1440, 272: 2160, 302: 720, 303: 1080, 308: 1440,
  313: 2160, 315: 2160, 597: 1080, 598: 720, 599: 1080
};

const MSE_MIN_SEGS = 3;
const POLL_FAST_MS = 800;   // mientras se detecta / no listo
const POLL_SLOW_MS = 2500;  // listo o descargando

async function init() {
  try {
    const ver = chrome.runtime.getManifest && chrome.runtime.getManifest().version;
    if (ver && $("ext-version")) $("ext-version").textContent = `v${ver}`;
  } catch (e) { /* ignore */ }

  wireUi();
  await loadQualityPref();

  // Barra de escaneo visible desde el primer frame
  setScan("Buscando vídeo en la pestaña…", null);

  try {
    await resolveActiveTab();
  } catch (e) { /* ignore */ }

  // Forzar RESYNC al content en la apertura (reduce la espera de 2,5 s)
  await forceResync();
  await loadState();
  restartStatePoll();
  // Si el popup se cerró con una descarga en curso, retomarla (pc_dl_job)
  await resumeDownloadIfNeeded();

  window.addEventListener("unload", () => {
    if (stateTimer) clearInterval(stateTimer);
    if (pollTimer) clearInterval(pollTimer);
    if (resumeTimer) clearInterval(resumeTimer);
  });
}

let resumeTimer = null;

/** Retoma la descarga si el SW dejó pc_dl_job en session (popup reabierto). */
async function resumeDownloadIfNeeded() {
  if (dlActive) return;
  let job = null;
  try {
    const got = await chrome.storage.session.get(["pc_dl_job", "pc_progress"]);
    job = got && got.pc_dl_job;
    if (!job) return;

    // Fina: job residual sin descarga viva → limpiar
    if (job.phase === "downloading" && job.id != null) {
      let st = null;
      try {
        st = await sendBg({ type: "DOWNLOAD_STATUS", id: job.id }, 1);
      } catch (e) { st = null; }
      if (!st || !st.exists) {
        try { await chrome.storage.session.remove("pc_dl_job"); } catch (e) { /* ignore */ }
        return;
      }
      if (st.state === "complete") {
        finishDlOk(
          job.mode ? `Descargando (${job.mode}): ${job.filename || ""}` : "",
          job.filename || "",
          job.mode || ""
        );
        try { await chrome.storage.session.remove("pc_dl_job"); } catch (e) { /* ignore */ }
        return;
      }
      if (st.state === "interrupted") {
        try { await chrome.storage.session.remove("pc_dl_job"); } catch (e) { /* ignore */ }
        return;
      }
    }

    dlActive = true;
    downloadStartTs = job.ts || Date.now();
    if (dlHideTimer) {
      clearTimeout(dlHideTimer);
      dlHideTimer = null;
    }

    if (job.phase === "downloading" && job.id != null) {
      setDlBar({
        show: true,
        mode: "is-active",
        label: `Descargando · ${job.mode || ""}`,
        pct: null,
        sub: job.filename || "",
        indeterminate: true
      });
      applyReadiness();
      restartStatePoll();
      trackProgress(
        job.id,
        job.mode ? `Descargando (${job.mode}): ${job.filename || ""}` : "",
        job.filename || "",
        job.mode || ""
      );
      return;
    }

    // phase === "start": aún ensamblando → seguir progreso y esperar id
    engineSubBase = job.audioOnly === "mp3"
      ? "Extrayendo audio → MP3"
      : (job.filename || "");
    setDlBar({
      show: true,
      mode: "is-active",
      label: "Ensamblando stream…",
      pct: 0,
      sub: engineSubBase,
      indeterminate: true
    });
    applyReadiness();
    restartStatePoll();
    if (resumeTimer) clearInterval(resumeTimer);
    resumeTimer = setInterval(async () => {
      if (!dlActive) {
        if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = null; }
        return;
      }
      try {
        const got = await chrome.storage.session.get(["pc_dl_job", "pc_progress"]);
        const j = got && got.pc_dl_job;
        const p = got && got.pc_progress;
        if (p && (p.ts || 0) >= downloadStartTs) {
          setDlBar({
            show: true,
            mode: "is-active",
            label: p.phase || "Ensamblando stream…",
            pct: p.pct == null ? null : p.pct,
            sub: engineSubBase,
            indeterminate: p.pct == null
          });
        }
        if (j && j.phase === "downloading" && j.id != null) {
          if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = null; }
          downloadStartTs = j.ts || downloadStartTs;
          setDlBar({
            show: true,
            mode: "is-active",
            label: `Descargando · ${j.mode || ""}`,
            pct: null,
            sub: j.filename || "",
            indeterminate: true
          });
          trackProgress(
            j.id,
            j.mode ? `Descargando (${j.mode}): ${j.filename || ""}` : "",
            j.filename || "",
            j.mode || ""
          );
          return;
        }
        if (!j) {
          // job borrado sin llegar a downloading → ensamblaje falló o ya no aplica
          if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = null; }
          dlActive = false;
          setDlBar({ show: false });
          applyReadiness();
        }
      } catch (e) { /* ignore */ }
    }, 600);
  } catch (e) {
    /* ignore */
  }
}

function restartStatePoll() {
  if (stateTimer) clearInterval(stateTimer);
  const ms = dlActive || ready ? POLL_SLOW_MS : POLL_FAST_MS;
  stateTimer = setInterval(async () => {
    if (document.hidden) return;
    // no pisar el status de una descarga en curso
    const st = $("status");
    if (
      dlActive &&
      st &&
      st.dataset.source === "download" &&
      !st.classList.contains("hidden")
    ) {
      return;
    }
    // también no pisar errores de descarga visibles
    if (dlActive && st && st.classList.contains("error") && !st.classList.contains("hidden")) {
      return;
    }
    try {
      await loadState();
    } catch (e) { /* ignore */ }
    // reprogramar si cambió listez/descarga
    const want = (dlActive || ready) ? POLL_SLOW_MS : POLL_FAST_MS;
    if (stateTimer && want !== ms) restartStatePoll();
  }, ms);
}

async function forceResync() {
  if (activeTabId == null) return null;
  try {
    return await chrome.tabs.sendMessage(activeTabId, { type: "RESYNC" });
  } catch (e) {
    return { ok: false, contentError: String((e && e.message) || e) };
  }
}

async function loadQualityPref() {
  try {
    const got = await chrome.storage.sync.get({ preferredMaxHeight: 0 });
    const h = parseInt(got.preferredMaxHeight, 10) || 0;
    qualityPref = { maxHeight: h > 0 ? h : 0, ytKey: "" };
  } catch (e) {
    qualityPref = { maxHeight: 0, ytKey: "" };
  }
}

async function saveQualityPref(maxHeight) {
  try {
    await chrome.storage.sync.set({ preferredMaxHeight: maxHeight > 0 ? maxHeight : 0 });
  } catch (e) { /* ignore */ }
}

// ───────────────────────── barra única (prioridad: dl > ready > scan) ─────────────────────────

/** Último estado pintado en #main-bar por capa. */
let dlBarState = null;   // descarga en curso o ✓ Completado / error
let scanState = {
  mode: "is-wait",
  label: "Buscando vídeo en la pestaña…",
  pct: null,
  sub: "",
  indeterminate: true
};
let readyBarState = null; // listez del vídeo (computeReadiness)

function paintMainBar(st) {
  const bar = $("main-bar");
  const fill = $("main-fill");
  const lab = $("main-label");
  const pctEl = $("main-pct");
  const subEl = $("main-sub");
  if (!bar || !fill || !st) return;

  bar.classList.remove("hidden", "is-ready", "is-wait", "is-error", "is-active", "is-done");
  if (st.mode) bar.classList.add(st.mode);
  if (lab && st.label != null) lab.textContent = st.label;
  if (pctEl) {
    pctEl.textContent =
      st.pct == null ? "" : (st.pct >= 0 && st.pct <= 100 ? `${Math.round(st.pct)}%` : "");
  }
  if (subEl && st.sub != null) subEl.textContent = st.sub;

  if (st.indeterminate) {
    fill.classList.add("indeterminate");
    fill.style.width = "";
  } else {
    fill.classList.remove("indeterminate");
    const p = st.pct == null ? 0 : Math.max(0, Math.min(100, st.pct));
    fill.style.width = `${p}%`;
  }
}

/**
 * Pinta la barra según prioridad:
 * 1) descarga (dlBarState) — no se pisa con listez ni scan
 * 2) listez (readyBarState) si la tarjeta está visible
 * 3) detección / idle (scanState)
 */
function refreshMainBar() {
  if (dlBarState) {
    paintMainBar(dlBarState);
    return;
  }
  const videoRow = $("video-row");
  const videoVisible = !!(videoRow && !videoRow.classList.contains("hidden"));
  if (videoVisible && readyBarState) {
    paintMainBar(readyBarState);
    return;
  }
  paintMainBar(scanState);
}

function setScan(label, pct, opts) {
  scanState = {
    mode: (opts && opts.mode) || "is-wait",
    label,
    pct: pct == null ? null : pct,
    sub: (opts && opts.sub) || "",
    indeterminate: pct == null
  };
  // force (p. ej. «Sin pestaña») pinta ya, salvo que la descarga mande
  if (opts && opts.force && !dlBarState) {
    paintMainBar(scanState);
    return;
  }
  refreshMainBar();
}

function hideScan() {
  refreshMainBar();
}

function setReadyBar(info) {
  if (!info) {
    readyBarState = null;
    refreshMainBar();
    return;
  }
  readyBarState = {
    mode: info.mode || "is-wait",
    label: info.label,
    pct: info.pct == null ? null : info.pct,
    sub: info.sub || "",
    indeterminate: !!info.indeterminate
  };
  refreshMainBar();
}

function setDlBar(info) {
  if (!info || !info.show) {
    dlBarState = null;
    refreshMainBar();
    return;
  }
  dlBarState = {
    mode: info.mode || "is-active",
    label: info.label,
    pct: info.pct == null ? null : info.pct,
    sub: info.sub || "",
    indeterminate: !!info.indeterminate
  };
  paintMainBar(dlBarState);
}

/**
 * Calcula listez del vídeo detectado para la barra + botón.
 * Honestidad: en MSE (sin manifiesto) "Listo" solo cuando la reproducción
 * ha llegado al final — así todos los fragmentos están capturados.
 * Manifiesto/directo sí están listos al detectarse (la descarga trae todo de red).
 */
/** Mejor grupo MSE de vídeo (no audio) con más fragmentos. */
function bestYtVideoGroup(st) {
  const yt = (st && st.yt) || {};
  let bestKey = null;
  let bestSegs = 0;
  let bestSize = 0;
  let bestCt = "";
  for (const [k, g] of Object.entries(yt)) {
    if (!g || !g.segs || !g.segs.length) continue;
    const ct = (g.contentType || "").toLowerCase();
    const sample = (g.segs[0] && g.segs[0].url) || k;
    const isAudio = ct.startsWith("audio/") || /mime=audio|audio%2F|audio\//i.test(sample);
    if (isAudio) continue;
    if (g.segs.length > bestSegs || (g.segs.length === bestSegs && (g.size || 0) > bestSize)) {
      bestKey = k;
      bestSegs = g.segs.length;
      bestSize = g.size || 0;
      bestCt = ct;
    }
  }
  return bestKey ? { key: bestKey, segs: bestSegs, size: bestSize, contentType: bestCt, group: yt[bestKey] } : null;
}

/**
 * Única fuente de verdad para «¿hay algo que enviar?».
 * Debe coincidir con runDownloadWithMode: si esto devuelve null, el botón no se abre.
 */
function pickDownloadItem(st, quality, mode) {
  const playing = st && st.playing;
  if (
    playing &&
    !playing.isBlob &&
    !playing.isMse &&
    playing.src &&
    /^https?:/.test(playing.src)
  ) {
    return {
      url: playing.src,
      kind: "file",
      ext: extOf(playing.src),
      contentType: "",
      size: 0,
      name: ""
    };
  }

  const streams = ((st && st.items) || []).filter((i) => i.kind === "manifest");
  if (streams.length) {
    return streams
      .slice()
      .sort((a, b) => streamRank(b) - streamRank(a) || (b.size || 0) - (a.size || 0))[0];
  }

  const mses = ((st && st.items) || []).filter((i) => i.kind === "mse");
  const videoMse = mses.filter((i) => i.track !== "audio");
  const ytBest = bestYtVideoGroup(st);
  const qualityKey = quality && quality.ytKey;

  // Preferir grupo de calidad si existe y tiene fragmentos
  if (qualityKey && st.yt && st.yt[qualityKey] && st.yt[qualityKey].segs && st.yt[qualityKey].segs.length) {
    const g = st.yt[qualityKey];
    return {
      url: `mse://${encodeURIComponent(qualityKey)}`,
      kind: "mse",
      ext: (g.contentType || "").startsWith("audio/") ? "m4a" : "",
      contentType: g.contentType || "",
      size: g.size || 0,
      name: "",
      track: "video",
      segCount: g.segs.length
    };
  }

  if (videoMse.length) {
    return videoMse.slice().sort((a, b) => (b.segCount || 0) - (a.segCount || 0))[0];
  }
  if (ytBest && ytBest.segs >= MSE_MIN_SEGS) {
    return {
      url: `mse://${encodeURIComponent(ytBest.key)}`,
      kind: "mse",
      ext: "",
      contentType: ytBest.contentType || "",
      size: ytBest.size || 0,
      name: "",
      track: "video",
      segCount: ytBest.segs
    };
  }
  if (mses.length) {
    return mses.slice().sort((a, b) => (b.segCount || 0) - (a.segCount || 0))[0];
  }

  const files = ((st && st.items) || []).filter((i) => i.kind === "file");
  if (files.length && mode === "mp3") {
    return files.slice().sort((a, b) => (b.size || 0) - (a.size || 0))[0];
  }
  return null;
}

/** Diagnóstico cuando no hay item descargable (para el mensaje de error). */
function diagnoseNoItem(st) {
  const playing = st && st.playing;
  if (!playing) return "no hay vídeo en reproducción";
  const items = (st && st.items) || [];
  const manifests = items.filter((i) => i.kind === "manifest").length;
  const mses = items.filter((i) => i.kind === "mse").length;
  const segs = items.filter((i) => i.kind === "segment").length;
  const yt = ytFragmentStats();
  const ytBest = bestYtVideoGroup(st);
  if (manifests) return "manifiesto detectado pero no seleccionable";
  if (mses || (ytBest && ytBest.segs > 0)) {
    return `fragmentos MSE insuficientes (mín. ${MSE_MIN_SEGS})`;
  }
  if (yt.segs > 0 && !ytBest) return "solo pistas de audio capturadas";
  if (segs > 0) return "solo fragmentos sueltos (sin manifiesto ni grupo MSE)";
  if (playing.isMse || playing.isBlob) return "stream MSE aún sin fragmentos";
  return "sin manifiesto ni fragmentos";
}

function computeReadiness() {
  const st = state || { items: [], playing: null, yt: {} };
  const playing = st.playing;
  const streams = (st.items || []).filter((i) => i.kind === "manifest" || i.kind === "mse");
  const manifests = (st.items || []).filter((i) => i.kind === "manifest");
  const yt = ytFragmentStats();
  const segItems = (st.items || []).filter((i) => i.kind === "segment").length;
  const totalSegs = yt.segs + segItems;
  const mseStreamSegs = streams
    .filter((i) => i.kind === "mse")
    .reduce((n, i) => n + (i.segCount || 0), 0);
  const ytBest = bestYtVideoGroup(st);

  const canDirect =
    !!playing &&
    !playing.isBlob &&
    !playing.isMse &&
    !!playing.src &&
    /^https?:/.test(playing.src);

  // Solo fuentes que pickDownloadItem puede enviar de verdad
  // (antes yt.segs/segItems abrían el gate y luego fallaba «No hay manifiesto…»)
  const hasMinSegs =
    mseStreamSegs >= 1 ||
    (ytBest && ytBest.segs >= MSE_MIN_SEGS) ||
    (yt.videoSegs >= MSE_MIN_SEGS && ytBest && ytBest.segs >= 1);

  const dur = (playing && playing.duration) || 0;
  const cur = (playing && playing.currentTime) || 0;
  const ended = !!(playing && playing.ended);
  // Solo ended = reproducción completada. Cerca del final NO es listo:
  // faltan fragmentos (3–5 s) y descargar antes produce una espera larga/engañosa.
  const playbackDone = ended;
  const playbackPct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : null;
  const isMseSource = !!playing && (playing.isMse || playing.isBlob);

  if (canDirect) {
    return {
      ready: true,
      label: "Listo para descargar",
      pct: 100,
      sub: "",
      mode: "is-ready",
      indeterminate: false,
      canDownload: true,
      source: "Directo",
      hint: ""
    };
  }

  // Manifiesto (HLS/DASH): la descarga trae todos los segmentos de red.
  if (manifests.length > 0) {
    const ext = (manifests[0].ext || "").toUpperCase() || "STREAM";
    return {
      ready: true,
      label: "Listo para descargar",
      pct: 100,
      sub: "",
      mode: "is-ready",
      indeterminate: false,
      canDownload: true,
      source: ext === "M3U8" || ext === "M3U" ? "HLS" : ext === "MPD" ? "DASH" : ext,
      hint: ""
    };
  }

  // MSE / blobs:
  // - fragmentos suficientes → descarga habilitada (ámbar; no exige ended)
  // - reproducción completada → verde «Listo»
  // - aún faltan → ámbar de espera (barra y botón con el mismo mensaje)
  if (isMseSource || (!manifests.length && (hasMinSegs || totalSegs > 0))) {
    const segs = mseStreamSegs || (ytBest ? ytBest.segs : totalSegs);
    const source = "MSE";
    const canPick = !!pickDownloadItem(st, { ytKey: "" }, "");

    if (playbackDone && (hasMinSegs || (ytBest && ytBest.segs > 0))) {
      return {
        ready: true,
        label: "Listo para descargar",
        pct: 100,
        sub: "",
        mode: "is-ready",
        indeterminate: false,
        canDownload: canPick,
        source,
        hint: canPick ? "" : "No se pudo preparar el ensamblaje; pulsa ⟳."
      };
    }

    if (playbackDone && !hasMinSegs && totalSegs === 0) {
      return {
        ready: false,
        label: "Sin fragmentos",
        pct: 0,
        sub: "Vuelve a reproducir y pulsa ⟳.",
        mode: "is-wait",
        indeterminate: false,
        canDownload: false,
        source,
        waitLabel: "Esperando detección…",
        hint: ""
      };
    }

    // Ámbar: con mínimo de fragmentos ya se puede descargar
    if (hasMinSegs && canPick) {
      return {
        ready: false,
        label: "Ya puedes descargar",
        pct: playbackPct,
        sub:
          dur > 0 && playbackPct != null
            ? `${segs} fragmentos · quedan ${fmtDur(Math.max(0, dur - cur))}`
            : `${segs} fragmentos listos`,
        mode: "is-wait",
        indeterminate: playbackPct == null,
        canDownload: true,
        source,
        hint: ""
      };
    }

    const waitLabel = "Esperando más fragmentos…";
    const waitMsg = `Capturando… ${segs}/${Math.max(segs + 1, MSE_MIN_SEGS)}`;

    if (dur > 0 && playbackPct != null) {
      const remain = Math.max(0, dur - cur);
      return {
        ready: false,
        label: waitMsg,
        pct: playbackPct,
        sub: `Quedan ${fmtDur(remain)}`,
        mode: "is-wait",
        indeterminate: false,
        canDownload: false,
        source,
        waitLabel,
        hint: ""
      };
    }

    if (totalSegs > 0 || mseStreamSegs > 0 || (ytBest && ytBest.segs > 0)) {
      return {
        ready: false,
        label: waitMsg,
        pct: null,
        sub: "Sigue reproduciendo…",
        mode: "is-wait",
        indeterminate: true,
        canDownload: false,
        source,
        waitLabel,
        hint: ""
      };
    }

    return {
      ready: false,
      label: "Buscando fragmentos…",
      pct: null,
      sub: "Reproduce unos segundos.",
      mode: "is-wait",
      indeterminate: true,
      canDownload: false,
      source,
      waitLabel: "Esperando detección…",
      hint: ""
    };
  }

  if (playing && !playing.isMse && !playing.isBlob && !playing.src) {
    return {
      ready: false,
      label: "Esperando fuente del vídeo…",
      pct: null,
      sub: "",
      mode: "is-wait",
      indeterminate: true,
      canDownload: false,
      waitLabel: "Esperando detección…",
      hint: ""
    };
  }

  return {
    ready: false,
    label: "Buscando reproducción…",
    pct: null,
    sub: "",
    mode: "is-wait",
    indeterminate: true,
    canDownload: false,
    waitLabel: "Esperando detección…",
    hint: ""
  };
}

function applyReadiness() {
  const info = computeReadiness();
  ready = !!info.ready;

  const panel = $("main-bar");
  const videoRow = $("video-row");
  const videoVisible = !!(videoRow && !videoRow.classList.contains("hidden"));
  if (panel) {
    panel.classList.toggle("ready-ok", ready);
    panel.classList.toggle("ready-wait", !ready && videoVisible);
  }

  // Barra única: la capa descarga (dlBarState) manda; si no, listez o scan.
  // setReadyBar(null) solo limpia la capa ready (no oculta la barra entera).
  if (dlActive || dlBarState) {
    setReadyBar(null);
    if (dlBarState) paintMainBar(dlBarState);
  } else {
    setReadyBar(info);
  }

  const btn = $("btn-download-playing");
  if (btn) {
    btn.disabled = !info.canDownload || dlActive;
    btn.classList.toggle("ready", info.canDownload && !dlActive);
    btn.classList.toggle("waiting", !info.canDownload && !dlActive);
    if (dlActive) {
      btn.textContent = "Descargando…";
    } else if (info.canDownload) {
      btn.textContent = "Descargar este vídeo";
    } else {
      btn.textContent = info.waitLabel || "Esperando detección…";
    }
  }
  const audioBtn = $("btn-audio-mp3");
  if (audioBtn) {
    // Mismo criterio que el vídeo: sin listez no se lanza nada (evita trampa)
    audioBtn.disabled = !info.canDownload || dlActive;
  }

  // Chip de tipo de fuente (HLS/DASH/MSE/Directo) en la fila del vídeo
  const chip = $("source-chip");
  if (chip) {
    if (info.source) {
      chip.textContent = info.source;
      chip.classList.remove("hidden");
      chip.dataset.source = info.source;
    } else {
      chip.classList.add("hidden");
      chip.textContent = "";
      delete chip.dataset.source;
    }
  }

  refreshMainBar();
  return info;
}

function wireUi() {
  const refresh = $("btn-refresh");
  if (refresh && !refresh.dataset.wired) {
    refresh.dataset.wired = "1";
    refresh.addEventListener("click", onRefresh);
  }
  const dl = $("btn-download-playing");
  if (dl && !dl.dataset.wired) {
    dl.dataset.wired = "1";
    dl.addEventListener("click", downloadPlaying);
  }
  const toggle = $("toggle-all");
  if (toggle && !toggle.dataset.wired) {
    toggle.dataset.wired = "1";
    toggle.addEventListener("change", (e) => {
      showAll = e.target.checked;
      renderFiles();
    });
  }
  const folder = $("btn-open-downloads");
  if (folder && !folder.dataset.wired) {
    folder.dataset.wired = "1";
    folder.addEventListener("click", () => {
      try {
        chrome.downloads.showDefaultFolder();
      } catch (e) {
        setStatus(`Error al abrir carpeta: ${e.message || e}`, "error");
      }
    });
  }
  const opts = $("btn-options");
  if (opts && !opts.dataset.wired) {
    opts.dataset.wired = "1";
    opts.addEventListener("click", () => {
      try {
        chrome.runtime.openOptionsPage();
      } catch (e) {
        setStatus(`Error al abrir opciones: ${e.message || e}`, "error");
      }
    });
  }
  const qsel = $("quality-select");
  if (qsel && !qsel.dataset.wired) {
    qsel.dataset.wired = "1";
    qsel.addEventListener("change", onQualityChange);
  }
  const rename = $("btn-rename");
  if (rename && !rename.dataset.wired) {
    rename.dataset.wired = "1";
    rename.addEventListener("click", onToggleRename);
  }
  const errToggle = $("error-details-toggle");
  if (errToggle && !errToggle.dataset.wired) {
    errToggle.dataset.wired = "1";
    errToggle.addEventListener("click", () => {
      const detail = $("error-detail");
      if (!detail) return;
      const open = detail.classList.toggle("hidden");
      errToggle.textContent = open ? "Ver detalles" : "Ocultar detalles";
    });
  }
  const audioBtn = $("btn-audio-mp3");
  if (audioBtn && !audioBtn.dataset.wired) {
    audioBtn.dataset.wired = "1";
    audioBtn.addEventListener("click", downloadAudioMp3);
  }
  const finput = $("filename-input");
  if (finput && !finput.dataset.wired) {
    finput.dataset.wired = "1";
    finput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        downloadPlaying();
      } else if (e.key === "Escape") {
        hideRename();
      }
    });
  }
}

async function downloadAudioMp3() {
  const status = $("status");
  const playing = state && state.playing;
  if (!playing && !(state && state.items && state.items.length)) {
    if (status) {
      status.classList.remove("hidden", "ok");
      status.classList.add("error");
      status.dataset.source = "download";
      status.textContent = "No hay contenido del que extraer audio.";
    }
    return;
  }
  try {
    await runDownloadWithMode("mp3");
  } catch (e) {
    if (status) {
      status.classList.remove("hidden", "ok");
      status.classList.add("error");
      status.dataset.source = "download";
      status.textContent = `Error: ${e && e.message ? e.message : e}`;
    }
  }
}

function renameRowVisible() {
  const row = $("rename-row");
  return !!(row && !row.classList.contains("hidden"));
}

function hideRename() {
  const row = $("rename-row");
  const btn = $("btn-rename");
  if (row) row.classList.add("hidden");
  if (btn) btn.classList.remove("active");
}

async function onToggleRename() {
  const row = $("rename-row");
  const btn = $("btn-rename");
  const input = $("filename-input");
  if (!row || !input) return;

  if (renameRowVisible()) {
    hideRename();
    return;
  }
  row.classList.remove("hidden");
  if (btn) btn.classList.add("active");

  if (!input.value.trim()) {
    try {
      const item = peekDownloadItem();
      if (item) {
        const res = await sendBg({
          type: "SUGGEST_FILENAME",
          item,
          tabId: activeTabId,
          pageTitle: (state && state.pageTitle) || $("page-title").textContent || ""
        }, 2);
        if (res && res.filename) input.value = res.filename;
      }
    } catch (e) { /* sin sugerencia */ }
  }
  input.focus();
  input.select();
}

/** Item que descargaría "Descargar este vídeo" (sin lanzar la descarga). */
function peekDownloadItem() {
  if (!state) return null;
  const playing = state.playing;
  const streams = (state.items || []).filter((i) => i.kind === "manifest");
  const mses = (state.items || []).filter((i) => i.kind === "mse");
  const videoMse = mses.filter((i) => i.track !== "audio");
  if (playing && !playing.isBlob && !playing.isMse && playing.src && /^https?:/.test(playing.src)) {
    return {
      url: playing.src,
      kind: "file",
      ext: extOf(playing.src),
      contentType: "",
      size: 0,
      name: ""
    };
  }
  if (streams.length) {
    return streams
      .slice()
      .sort((a, b) => streamRank(b) - streamRank(a) || (b.size || 0) - (a.size || 0))[0];
  }
  if (videoMse.length) {
    return videoMse.slice().sort((a, b) => (b.segCount || 0) - (a.segCount || 0))[0];
  }
  if (mses.length) {
    return mses.slice().sort((a, b) => (b.segCount || 0) - (a.segCount || 0))[0];
  }
  return null;
}

function filenameOverride() {
  if (!renameRowVisible()) return "";
  const input = $("filename-input");
  const v = input ? String(input.value || "").trim() : "";
  return v;
}

async function onQualityChange(e) {
  const v = (e && e.target && e.target.value) || "auto";
  if (v === "auto") {
    qualityPref = { maxHeight: 0, ytKey: "" };
    await saveQualityPref(0);
    return;
  }
  if (v.startsWith("yt:")) {
    qualityPref = { maxHeight: 0, ytKey: v.slice(3) };
    return;
  }
  const h = parseInt(v, 10) || 0;
  qualityPref = { maxHeight: h, ytKey: "" };
  await saveQualityPref(h);
}

function currentQualityPayload() {
  const sel = $("quality-select");
  if (sel && !sel.classList.contains("hidden") && sel.value) {
    const v = sel.value;
    if (v === "auto") return { maxHeight: 0, ytKey: "" };
    if (v.startsWith("yt:")) return { maxHeight: 0, ytKey: v.slice(3) };
    const h = parseInt(v, 10);
    if (h > 0) return { maxHeight: h, ytKey: "" };
  }
  if (qualityPref.maxHeight > 0 || qualityPref.ytKey) {
    return { maxHeight: qualityPref.maxHeight || 0, ytKey: qualityPref.ytKey || "" };
  }
  return { maxHeight: 0, ytKey: "" };
}

async function resolveActiveTab() {
  let tab = null;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = tabs && tabs[0];
  } catch (e) {
    tab = null;
  }
  if (!tab || tab.id == null) {
    if (activeTabId != null) return { id: activeTabId };
    if ($("page-title")) $("page-title").textContent = "Sin pestaña activa";
    return null;
  }
  activeTabId = tab.id;
  if ($("page-title")) $("page-title").textContent = tab.title || tab.url || "…";
  return tab;
}

function setStatus(text, kind) {
  const status = $("status");
  // Errores → caja roja del panel (mensaje llano + detalle crudo)
  if (kind === "error") {
    showErrorBox(text);
    if (status) {
      status.classList.add("hidden");
      status.textContent = "";
      delete status.dataset.source;
    }
    return;
  }
  clearErrorBox();
  if (!status) return;
  status.classList.remove("hidden", "ok", "error");
  if (kind) status.classList.add(kind);
  status.textContent = text;
  status.dataset.source = "ui";
  delete status.dataset.modeShown;
}

/** Caja de error dentro del panel: título llano + «Ver detalles» con el crudo. */
function showErrorBox(raw) {
  const box = $("error-box");
  const title = $("error-title");
  const detail = $("error-detail");
  if (!box) return;
  box.classList.remove("hidden");
  if (title) title.textContent = friendlyError(raw);
  if (detail) detail.textContent = raw == null ? "" : String(raw);
}

function clearErrorBox() {
  const box = $("error-box");
  const detail = $("error-detail");
  if (box) box.classList.add("hidden");
  if (detail) {
    detail.textContent = "";
    detail.classList.add("hidden");
  }
}

/** Traduce errores técnicos a lenguaje llano (el crudo va en «Ver detalles»). */
function friendlyError(raw) {
  const s = raw == null ? "" : String(raw);
  if (!s) return "Algo ha fallado";
  if (/Master playlist sin variantes|manifest/i.test(s)) {
    return "No se pudo leer la lista de calidades del vídeo.";
  }
  if (/No hay manifiesto|pickDownloadItem|Cannot read properties of null/i.test(s)) {
    return "Aún no hay nada listo para descargar. Reproduce unos segundos y pulsa ⟳.";
  }
  if (/timeout|Timeout|tiempo agotado/i.test(s)) {
    return "Tardó demasiado. Pulsa ⟳ para reintentar.";
  }
  if (/fetch|network|Failed to fetch|net::/i.test(s)) {
    return "Error de red al bajar el vídeo. Comprueba tu conexión y reintenta.";
  }
  if (/ffmpeg|assemble|ensambl/i.test(s)) {
    return "No se pudo montar el archivo final. Pulsa ⟳ para reintentar.";
  }
  if (/Demasiados segmentos fallidos|Demasiados fragmentos fallidos/i.test(s)) {
    return "No se pudieron bajar bastantes fragmentos. Comprueba la conexión y reintenta con ⟳.";
  }
  return "No se pudo completar la operación.";
}

async function onRefresh() {
  const btn = $("btn-refresh");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "…";
  }
  setStatus("Actualizando…", null);
  setScan("Resincronizando con la página…", null, { force: true });
  try {
    await resolveActiveTab();
    const resync = await forceResync();
    const ok = await loadState();
    if (!ok) return;

    if (resync && resync.ok && resync.contentOk === false) {
      const why = resync.contentError || "sin content script";
      setStatus(
        `⚠ Estado leído, pero la página no responde (${why}). Recarga la pestaña F5.`,
        "error"
      );
      return;
    }

    const bits = [];
    if (resync && typeof resync.itemCount === "number") {
      bits.push(`${resync.itemCount} medios`);
    }
    if (state && state.playing) bits.push("vídeo actualizado");
    if (resync && resync.stale) bits.push("sin eventos recientes — reproduce unos s");
    setStatus(bits.length ? `✓ Actualizado · ${bits.join(" · ")}` : "✓ Actualizado", "ok");
    setTimeout(() => {
      const s = $("status");
      if (s && /^✓ Actualizado/.test(s.textContent || "")) s.classList.add("hidden");
    }, 1600);
  } catch (e) {
    setStatus(`Error al actualizar: ${e.message || e}`, "error");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "⟳";
    }
    restartStatePoll();
  }
}

async function sendBg(msg, retries = 2) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (e) {
      lastErr = e;
      const msgStr = String((e && e.message) || e);
      if (!/Receiving end does not exist|Could not establish connection|message port closed/i.test(msgStr)) {
        throw e;
      }
      await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
  }
  throw lastErr || new Error("Could not establish connection. Receiving end does not exist.");
}

async function loadState() {
  if (activeTabId == null) {
    try {
      await resolveActiveTab();
    } catch (e) { /* ignore */ }
  }
  if (activeTabId == null) {
    state = { items: [], playing: null, pageTitle: "", videos: [], yt: {} };
    render();
    setStatus("Sin pestaña activa", "error");
    setScan("Sin pestaña activa", null, { force: true, mode: "is-error" });
    return false;
  }

  let got;
  try {
    got = await sendBg({ type: "GET_STATE", tabId: activeTabId });
  } catch (e) {
    state = { items: [], playing: null, pageTitle: "", videos: [], yt: {} };
    setStatus(
      `Sin conexión con la extensión: ${e.message || e}. Recarga ↻ la extensión.`,
      "error"
    );
    render();
    return false;
  }

  state = got || { items: [], playing: null, pageTitle: "", videos: [], yt: {} };
  if (state.error) {
    setStatus(`Error de estado: ${state.error}`, "error");
    render();
    return false;
  }
  if (state.pageTitle) {
    const pt = $("page-title");
    if (pt) pt.textContent = state.pageTitle;
  }
  const status = $("status");
  const fromDownload = status && (status.dataset.source === "download" || status.dataset.modeShown);
  if (status && !fromDownload && status.classList.contains("error") && !state.error) {
    if (/Sin conexión|Error de estado|Error al actualizar|Actualizando|no responde|Sin pestaña/.test(status.textContent || "")) {
      status.classList.add("hidden");
      status.classList.remove("error");
    }
  }
  render();
  return true;
}

function fmtSize(n) {
  if (!n || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtDur(s) {
  if (!s || !isFinite(s)) return "";
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, "0")}`;
}

function shortUrl(url, max = 64) {
  try {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    const short = path.length > 40 ? "…" + path.slice(-40) : path;
    return u.hostname + short;
  } catch (e) {
    return url.length > max ? "…" + url.slice(-max) : url;
  }
}

function baseName(url) {
  try {
    const u = new URL(url);
    return decodeURIComponent(u.pathname.split("/").pop() || u.hostname);
  } catch (e) {
    return url;
  }
}

function render() {
  renderPlaying();
  renderStreams();
  renderSubs();
  renderFiles();
  applyReadiness();
  populateQuality().catch(() => { /* silencioso */ });
}

function ytFragmentStats() {
  const yt = (state && state.yt) || {};
  let groups = 0;
  let segs = 0;
  let videoSegs = 0;
  for (const g of Object.values(yt)) {
    if (!g || !g.segs || !g.segs.length) continue;
    groups++;
    segs += g.segs.length;
    const ct = (g.contentType || "").toLowerCase();
    const sample = (g.segs[0] && g.segs[0].url) || "";
    const isAudio = ct.startsWith("audio/") || /mime=audio|audio%2F/i.test(sample);
    if (!isAudio) videoSegs += g.segs.length;
  }
  return { groups, segs, videoSegs };
}

function renderPlaying() {
  const videoRow = $("video-row");
  const idle = $("idle-section");
  const playing = state.playing;

  if (!playing || (!playing.src && !playing.isBlob && !playing.isMse)) {
    const anyMedia =
      (state.items || []).some((i) => i.kind === "manifest" || i.kind === "mse") ||
      ytFragmentStats().segs > 0;
    if (!anyMedia) {
      if (videoRow) videoRow.classList.add("hidden");
      idle.classList.remove("hidden");
      setReadyBar(null);
      const idleLab = $("idle-label");
      if (idleLab) idleLab.textContent = "Buscando reproducción…";
      setScan("Buscando reproducción…", null, {
        sub: "Reproduce el vídeo y espera 2–5 s."
      });
      return;
    }
    idle.classList.add("hidden");
    if (videoRow) videoRow.classList.remove("hidden");
    const badge = $("playing-badge");
    if (badge) {
      badge.textContent = "Streams detectados";
      badge.classList.remove("playing");
    }
    const meta = $("playing-meta");
    if (meta) meta.textContent = "";
    return;
  }
  idle.classList.add("hidden");
  if (videoRow) videoRow.classList.remove("hidden");

  const badge = $("playing-badge");
  if (badge) {
    if (playing.paused) {
      badge.textContent = "En pausa";
      badge.classList.remove("playing");
    } else {
      badge.textContent = "▶ Reproduciendo";
      badge.classList.add("playing");
    }
  }

  // Solo lo esencial en una línea: resolución · duración
  const meta = [];
  if (playing.w && playing.h) meta.push(`${playing.w}×${playing.h}`);
  if (playing.duration) meta.push(fmtDur(playing.duration));
  const metaEl = $("playing-meta");
  if (metaEl) metaEl.textContent = meta.join(" · ");
}

function renderVideosBadge() {
  const vids = (state && state.videos) || [];
  if (vids.length <= 1) return;
}

function streamRank(item) {
  const ext = (item.ext || "").toLowerCase();
  if (ext === "mpd") return 4;
  if (ext === "m3u8" || ext === "m3u") return 3;
  if (item.kind === "mse" && item.track !== "audio") return 2;
  if (item.kind === "manifest") return 1;
  return 0;
}

function heightFromResolution(res) {
  if (!res) return 0;
  const m = /(\d+)\s*x\s*(\d+)/i.exec(String(res));
  return m ? parseInt(m[2], 10) || 0 : 0;
}

function parseManifestHeights(text, type) {
  const heights = new Set();
  if (type === "hls") {
    if (!/#EXT-X-STREAM-INF/.test(text)) return [];
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
      const h = heightFromResolution((/RESOLUTION=([^,\s]+)/i.exec(line) || [])[1]);
      if (h > 0) heights.add(h);
    }
  } else {
    const re = /\bheight\s*=\s*["']?(\d+)/gi;
    let m;
    while ((m = re.exec(text))) {
      const h = parseInt(m[1], 10);
      if (h > 0 && h < 4320) heights.add(h);
    }
  }
  return Array.from(heights).sort((a, b) => b - a);
}

async function fetchManifestHeights(url, type) {
  const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 4000) : null;
  try {
    const res = await fetch(url, ctl ? { signal: ctl.signal } : undefined);
    if (!res.ok) return [];
    const text = await res.text();
    return parseManifestHeights(text, type);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function mseQualityOptions() {
  const opts = [];
  if (!state || !state.yt) return opts;
  for (const [key, g] of Object.entries(state.yt)) {
    if (!g || !g.segs || !g.segs.length) continue;
    const ct = (g.contentType || "").toLowerCase();
    const sample = (g.segs[0] && g.segs[0].url) || key;
    const isAudio =
      ct.startsWith("audio/") || /mime=audio|audio%2F|audio\//i.test(sample);
    if (isAudio) continue;
    const itagM = /[?&]itag=(\d+)/i.exec(sample) || /itag=(\d+)/i.exec(key);
    const itag = itagM ? itagM[1] : "";
    const h = itag ? YT_ITAG_HEIGHTS[parseInt(itag, 10)] || 0 : 0;
    opts.push({
      height: h,
      label: h ? `${h}p` : itag ? `itag ${itag}` : `frag. ${g.segs.length}`,
      ytKey: key,
      segs: g.segs.length,
      size: g.size || 0
    });
  }
  const byH = new Map();
  for (const o of opts) {
    const k = o.height > 0 ? `h${o.height}` : o.ytKey;
    const prev = byH.get(k);
    if (!prev || o.segs > prev.segs) byH.set(k, o);
  }
  return Array.from(byH.values()).sort(
    (a, b) => (b.height || 0) - (a.height || 0) || b.segs - a.segs
  );
}

async function populateQuality() {
  const select = $("quality-select");
  const row = $("quality-row");
  if (!select || !row) return;
  if (!state) {
    row.classList.add("hidden");
    return;
  }

  const token = ++qualityToken;
  const streams = (state.items || []).filter((i) => i.kind === "manifest");
  const videoMse = (state.items || []).filter(
    (i) => i.kind === "mse" && i.track !== "audio"
  );

  let options = [];

  if (streams.length) {
    const best = streams
      .slice()
      .sort((a, b) => streamRank(b) - streamRank(a) || (b.size || 0) - (a.size || 0))[0];
    const ext = (best.ext || "").toLowerCase();
    try {
      if (ext === "m3u8" || /m3u8/i.test(best.url)) {
        const heights = await fetchManifestHeights(best.url, "hls");
        options = heights.map((h) => ({ value: String(h), label: `${h}p` }));
      } else if (ext === "mpd" || /\.mpd/i.test(best.url)) {
        const heights = await fetchManifestHeights(best.url, "dash");
        options = heights.map((h) => ({ value: String(h), label: `${h}p` }));
      }
    } catch (e) {
      options = [];
    }
  } else if (videoMse.length) {
    options = mseQualityOptions().map((o) => ({
      value: o.ytKey ? `yt:${o.ytKey}` : String(o.height || 0),
      label: o.label
    }));
  }

  if (token !== qualityToken) return;

  if (!options.length) {
    row.classList.add("hidden");
    select.innerHTML = "";
    return;
  }

  const prev =
    select.value ||
    (qualityPref.ytKey
      ? `yt:${qualityPref.ytKey}`
      : qualityPref.maxHeight > 0
        ? String(qualityPref.maxHeight)
        : "auto");

  row.classList.remove("hidden");
  select.innerHTML = "";
  const auto = document.createElement("option");
  auto.value = "auto";
  auto.textContent = "Automática (mejor)";
  select.appendChild(auto);
  for (const o of options) {
    const el = document.createElement("option");
    el.value = o.value;
    el.textContent = o.label;
    select.appendChild(el);
  }
  const values = Array.from(select.options).map((x) => x.value);
  select.value = values.includes(prev) ? prev : "auto";
}

async function downloadPlaying() {
  try {
    await runDownloadWithMode("");
  } catch (e) {
    const status = $("status");
    if (!status) return;
    status.classList.remove("hidden", "ok");
    status.classList.add("error");
    status.dataset.source = "download";
    status.textContent = `Error: ${e && e.message ? e.message : e}`;
    setDlBar({ show: true, mode: "is-error", label: "Error en la descarga", pct: 0, sub: String(e && e.message || e) });
  }
}

/** mode: "" = vídeo completo; "mp3" = solo audio. Única puerta de descarga. */
async function runDownloadWithMode(mode) {
  const status = $("status");
  const fail = (msg) => {
    if (!status) return;
    status.classList.remove("hidden", "ok");
    status.classList.add("error");
    status.dataset.source = "download";
    status.textContent = msg;
    setDlBar({ show: true, mode: "is-error", label: "No se pudo iniciar", pct: 0, sub: msg });
  };

  // Semáforo: única barrera. Listez fresco en el momento del click.
  const gate = computeReadiness();
  if (!gate.canDownload || dlActive) {
    fail(gate.waitLabel || "El vídeo aún no está listo. Reproduce hasta el final.");
    return;
  }

  const st = state || { items: [], playing: null, yt: {}, pageTitle: "" };
  const playing = st.playing;
  const quality0 = currentQualityPayload();
  const item0 = pickDownloadItem(st, quality0, mode || "");
  // Sin reproducción solo aceptamos streams ya capturados (MSE/manifiesto),
  // no un file directo (ese sí requiere <video> vivo).
  if (!playing && mode !== "mp3") {
    if (!item0 || item0.kind === "file") {
      fail("No hay un vídeo en reproducción. Reproduce unos segundos y vuelve a intentarlo.");
      return;
    }
  }
  if (!playing && mode === "mp3") {
    const anyStream = (st.items || []).some(
      (i) => i.kind === "manifest" || i.kind === "mse" || i.kind === "file"
    ) || !!(st.yt && Object.values(st.yt).some((g) => g && g.segs && g.segs.length));
    if (!anyStream && !(item0 && item0.kind !== "file")) {
      fail("No hay contenido del que extraer audio. Reproduce unos segundos y pulsa ⟳.");
      return;
    }
  }

  const quality = quality0;
  const item = item0;
  if (!item) {
    fail(
      `No listo: ${diagnoseNoItem(st)}. Reproduce 3–5 s, pulsa ⟳ y prueba de nuevo.`
    );
    return;
  }
  await runDownload(item, quality, { audioOnly: mode || "" });
}

function extOf(url) {
  try {
    const clean = new URL(url).pathname;
    const m = clean.match(/\.([a-z0-9]{2,5})$/i);
    return m ? m[1].toLowerCase() : "";
  } catch (e) {
    return "";
  }
}

function renderStreams() {
  let streams = (state.items || []).filter((i) => i.kind === "manifest" || i.kind === "mse");
  if (!streams.some((i) => i.kind === "mse") && state.yt) {
    for (const [key, g] of Object.entries(state.yt)) {
      if (!g || !g.segs || g.segs.length < MSE_MIN_SEGS) continue;
      const ct = (g.contentType || "").toLowerCase();
      const sample = (g.segs[0] && g.segs[0].url) || key;
      const isAudio = ct.startsWith("audio/") || /mime=audio|audio%2F|audio\//i.test(sample);
      streams = streams.concat([
        {
          url: `mse://${encodeURIComponent(key)}`,
          kind: "mse",
          ext: isAudio ? "m4a" : "",
          contentType: g.contentType || "",
          size: g.size || 0,
          name: "",
          track: isAudio ? "audio" : "video",
          segCount: g.segs.length,
          ts: g.ts || 0
        }
      ]);
    }
  }
  const section = $("streams-section");
  if (!streams.length) {
    section.classList.add("hidden");
    return;
  }
  section.classList.remove("hidden");
  $("streams-count").textContent = String(streams.length);
  const ul = $("streams-list");
  ul.innerHTML = "";
  const sorted = streams
    .slice()
    .sort((a, b) => streamRank(b) - streamRank(a) || (b.size || 0) - (a.size || 0));
  for (const item of sorted) {
    ul.appendChild(rowFor(item, item.kind === "mse" ? "mse" : true));
  }
}

function renderSubs() {
  const subs = (state.items || []).filter((i) => i.kind === "subtitle");
  const section = $("subs-section");
  if (!subs.length) {
    section.classList.add("hidden");
    return;
  }
  section.classList.remove("hidden");
  $("subs-count").textContent = String(subs.length);
  const ul = $("subs-list");
  ul.innerHTML = "";
  for (const item of subs.slice(0, 30)) {
    ul.appendChild(rowFor(item, "sub"));
  }
}

function renderFiles() {
  let files = (state.items || []).filter((i) => i.kind === "file");
  if (!showAll) {
    files = files.filter((i) => i.size >= 5 * 1024 * 1024 || /\.(mp4|m4v|webm|mkv|mov|m4a|mp3)$/i.test(i.url));
  } else {
    const segs = (state.items || []).filter((i) => i.kind === "segment");
    files = files.concat(segs);
  }
  const section = $("files-section");
  if (!files.length) {
    section.classList.add("hidden");
    return;
  }
  section.classList.remove("hidden");
  $("files-count").textContent = String(files.length);
  const ul = $("files-list");
  ul.innerHTML = "";
  for (const item of files.slice(0, showAll ? 100 : 30)) {
    ul.appendChild(rowFor(item, false));
  }
}

function rowFor(item, kind) {
  const li = document.createElement("li");

  const info = document.createElement("div");
  info.className = "info";

  const name = document.createElement("div");
  name.className = "name";
  name.textContent = item.name || baseName(item.url);
  name.title = item.url;

  const meta = document.createElement("div");
  meta.className = "meta";
  const bits = [];
  if (kind === "mse") {
    const track = item.track === "audio" ? "audio" : "mse";
    bits.push(`${track} · ${item.segCount || "?"} frag.`);
  } else if (kind === "sub") {
    bits.push((item.ext || "vtt").toUpperCase());
  } else if (kind === true || kind === "stream") {
    bits.push((item.ext || "stream").toUpperCase());
  } else {
    bits.push(item.ext || item.contentType || "archivo");
  }
  if (item.size) bits.push(fmtSize(item.size));
  meta.textContent = bits.join(" · ");

  info.appendChild(name);
  info.appendChild(meta);

  const isStream = kind === true || kind === "mse";
  const badge = document.createElement("span");
  const isAudioMse = kind === "mse" && item.track === "audio";
  const badgeCls = isAudioMse ? "seg" : kind === "mse" ? "stream" : kind === "sub" ? "seg" : isStream ? "stream" : item.kind === "segment" ? "seg" : "file";
  badge.className = `badge ${badgeCls}`;
  badge.textContent =
    isAudioMse ? "audio" :
    kind === "mse" ? "mse" :
    kind === "sub" ? "sub" :
    isStream ? "stream" :
    item.kind === "segment" ? "seg" : "archivo";

  const btn = document.createElement("button");
  btn.className = "btn small";
  btn.textContent = "Descargar";
  btn.addEventListener("click", () => {
    runDownload(item, currentQualityPayload()).catch((e) => {
      const status = $("status");
      if (!status) return;
      status.classList.remove("hidden", "ok");
      status.classList.add("error");
      status.dataset.source = "download";
      status.textContent = `Error: ${e && e.message ? e.message : e}`;
    });
  });

  li.appendChild(badge);
  li.appendChild(info);
  li.appendChild(btn);
  return li;
}

async function runDownload(item, quality, extra) {
  // El progreso vive SOLO en la barra única (#main-bar); #status = errores/toast.
  const status = $("status");
  if (status) {
    status.classList.add("hidden");
    status.dataset.source = "download";
    delete status.dataset.modeShown;
  }

  dlActive = true;
  downloadStartTs = Date.now();
  dlGen += 1;
  const myGen = dlGen;
  if (dlHideTimer) {
    clearTimeout(dlHideTimer);
    dlHideTimer = null;
  }
  clearEngineProgress();
  const fname0 = filenameOverride();
  const audioOnly0 = (extra && extra.audioOnly) || "";
  engineSubBase = audioOnly0 === "mp3"
    ? "Extrayendo audio → MP3"
    : (fname0 || (item && item.name) || "");
  setDlBar({
    show: true,
    mode: "is-active",
    label: "Preparando descarga…",
    pct: 0,
    sub: engineSubBase || "Ensamblando stream…",
    indeterminate: false
  });
  applyReadiness();
  restartStatePoll();

  const q = quality || currentQualityPayload();
  const fname = fname0;
  const audioOnly = audioOnly0;
  const pageTitle = (state && state.pageTitle) || ($("page-title") && $("page-title").textContent) || "";
  let res;
  // progreso del motor (storage.session) mientras ensambla
  let enginePhase = true;
  const progTimer = setInterval(async () => {
    if (!dlActive || myGen !== dlGen || !enginePhase) { clearInterval(progTimer); return; }
    try {
      const got = await chrome.storage.session.get("pc_progress");
      const p = got && got.pc_progress;
      // Tras DOWNLOAD responde, trackProgress manda la barra (pollTimer).
      if (!enginePhase || myGen !== dlGen || pollTimer) { clearInterval(progTimer); return; }
      if (p && (p.ts || 0) >= downloadStartTs) {
        setDlBar({
          show: true,
          mode: "is-active",
          label: p.phase || "Ensamblando…",
          pct: p.pct == null ? null : p.pct,
          sub: engineSubBase || "",
          indeterminate: p.pct == null
        });
      }
    } catch (e) { /* ignore */ }
  }, 400);
  try {
    res = await sendBg({
      type: "DOWNLOAD",
      item,
      quality: q,
      filename: fname || undefined,
      audioOnly,
      tabId: activeTabId,
      pageTitle
    }, 3);
  } catch (e) {
    enginePhase = false;
    clearInterval(progTimer);
    dlActive = false;
    try {
      if (chrome && chrome.storage && chrome.storage.session) {
        chrome.storage.session.remove("pc_dl_job").catch(() => {});
      }
    } catch (e2) { /* ignore */ }
    if (status) {
      status.classList.remove("hidden");
      status.classList.add("error");
      status.textContent = `Error: ${e.message || e}`;
    }
    setDlBar({ show: true, mode: "is-error", label: "Error al enviar", pct: 0, sub: String(e.message || e) });
    applyReadiness();
    return;
  }
  enginePhase = false;
  clearInterval(progTimer);

  if (!res || !res.ok) {
    dlActive = false;
    try {
      if (chrome && chrome.storage && chrome.storage.session) {
        chrome.storage.session.remove("pc_dl_job").catch(() => {});
      }
    } catch (e) { /* ignore */ }
    const err = (res && res.error) || "descarga fallida";
    if (status) {
      status.classList.remove("hidden");
      status.classList.add("error");
      status.textContent = `Error: ${err}`;
      if (/Sin representaciones|MPD inválido|SegmentTemplate|SegmentList/i.test(err)) {
        status.textContent +=
          " — El manifiesto DASH no es compatible. Pulsa ⟳ tras reproducir unos s o prueba el stream de la lista.";
      } else if (/Receiving end|connection/i.test(err)) {
        status.textContent += " — Recarga ↻ la extensión (v1.3.1+).";
      }
    }
    setDlBar({ show: true, mode: "is-error", label: "Descarga fallida", pct: 0, sub: err });
    applyReadiness();
    return;
  }

  hideRename();
  const fin = $("filename-input");
  if (fin) fin.value = "";

  setDlBar({
    show: true,
    mode: "is-active",
    label: `Descargando · ${res.mode}`,
    pct: null,
    sub: res.filename,
    indeterminate: true
  });
  trackProgress(res.id, `Descargando (${res.mode}): ${res.filename}`, res.filename, res.mode);
}

function trackProgress(id, modeLine, filename, mode) {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    let st;
    try {
      st = await sendBg({ type: "DOWNLOAD_STATUS", id }, 1);
    } catch (e) {
      clearInterval(pollTimer);
      return;
    }
    if (!st || !st.exists) {
      clearInterval(pollTimer);
      // sin registro: asumir completado (blob ya entregado a downloads)
      finishDlOk(modeLine, filename, mode);
      return;
    }
    if (st.state === "in_progress") {
      dlActive = true;
      // progreso SOLO en la barra única (status no se duplica)
      const hasTotal = st.total > 0;
      const pct = hasTotal ? Math.min(100, (st.bytes / st.total) * 100) : null;
      const prog = hasTotal
        ? `${fmtSize(st.bytes)} / ${fmtSize(st.total)}`
        : fmtSize(st.bytes);
      setDlBar({
        show: true,
        mode: "is-active",
        label: pct != null ? `Descargando · ${Math.round(pct)}%` : "Descargando…",
        pct,
        sub: `${prog}${filename ? " · " + filename : ""}`,
        indeterminate: pct == null
      });
    } else if (st.state === "complete") {
      clearInterval(pollTimer);
      finishDlOk(modeLine, filename, mode);
    } else if (st.state === "interrupted") {
      clearInterval(pollTimer);
      dlActive = false;
      try {
        if (chrome && chrome.storage && chrome.storage.session) {
          chrome.storage.session.remove("pc_dl_job").catch(() => {});
        }
      } catch (e) { /* ignore */ }
      const status = $("status");
      if (status) {
        status.classList.remove("hidden");
        status.classList.add("error");
        status.textContent = "✗ Descarga interrumpida";
      }
      setDlBar({ show: true, mode: "is-error", label: "✗ Interrumpida", pct: 100, sub: filename || "" });
      applyReadiness();
      restartStatePoll();
    }
  }, 400);
}

function finishDlOk(modeLine, filename, mode) {
  dlActive = false;
  clearEngineProgress();
  // job residual: el SW suele limpiarlo al complete; no dejarlo colgado
  try {
    if (chrome && chrome.storage && chrome.storage.session) {
      chrome.storage.session.remove("pc_dl_job").catch(() => {});
    }
  } catch (e) { /* ignore */ }
  if (resumeTimer) {
    clearInterval(resumeTimer);
    resumeTimer = null;
  }
  // resultado solo en la barra; status = toast breve si hay modeLine
  const status = $("status");
  if (status && modeLine) {
    status.classList.remove("hidden", "error");
    status.classList.add("ok");
    status.textContent = `✓ ${modeLine}`;
    setTimeout(() => {
      status.classList.add("hidden");
      status.dataset.source = "ui";
      delete status.dataset.modeShown;
    }, 4000);
  }
  setDlBar({
    show: true,
    mode: "is-done",
    label: "✓ Completado",
    pct: 100,
    sub: filename || ""
  });
  if (dlHideTimer) clearTimeout(dlHideTimer);
  dlHideTimer = setTimeout(() => {
    dlHideTimer = null;
    setDlBar({ show: false });
    applyReadiness();
  }, 4000);
  // dlActive=false pero la barra sigue en is-done → refreshMainBar no pinta listez aún
  applyReadiness();
  restartStatePoll();
}

init();
