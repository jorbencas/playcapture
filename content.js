/* PlayCapture — content script
 * Rastrea los <video> de la página (incl. iframes) y reporta cuál se está
 * reproduciendo al service worker. Soporta varios <video> y cambio de src.
 */

(() => {
  let lastSent = 0;
  let pending = null;
  let pendingReason = "";
  let lastPrimarySrc = "";

  function videoInfo(v) {
    const src = v.currentSrc || v.src || "";
    // MediaSource suele ir por srcObject o blob: (no local/null/file)
    const isMse =
      !!v.srcObject ||
      (src.startsWith("blob:") && !/^blob:(null|file)/i.test(src));
    return {
      src,
      isBlob: src.startsWith("blob:") && !isMse,
      isMse,
      paused: v.paused,
      ended: !!v.ended,
      w: v.videoWidth || 0,
      h: v.videoHeight || 0,
      duration: isFinite(v.duration) ? v.duration : 0,
      currentTime: v.currentTime || 0,
      area: (v.videoWidth || 0) * (v.videoHeight || 0)
    };
  }

  // Recorre también shadow DOM abierto (p. ej. el reproductor de ok.ru monta
  // los <video> dentro de vk-video-player → div.shadow-root-container).
  function allVideos() {
    const out = [];
    const walk = (root, depth) => {
      if (!root || depth > 30 || !root.querySelectorAll) return;
      for (const v of root.querySelectorAll("video")) out.push(v);
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
      }
    };
    walk(document, 0);
    return out;
  }

  function pickPrimary() {
    const videos = allVideos();
    if (!videos.length) return null;
    const withSrc = videos.filter((v) => (v.currentSrc || v.src || v.srcObject));
    const pool = withSrc.length ? withSrc : videos;
    const playing = pool.filter((v) => !v.paused && !v.ended && v.readyState >= 2);
    const candidates = playing.length ? playing : pool;
    let best = candidates[0];
    let bestArea = -1;
    for (const v of candidates) {
      const area = (v.videoWidth || 320) * (v.videoHeight || 180);
      // priorizar: sonando > área
      const boost = !v.paused && !v.ended ? 1e12 : 0;
      const score = boost + area;
      if (score > bestArea) {
        bestArea = score;
        best = v;
      }
    }
    return best;
  }

  function send(reason) {
    lastSent = Date.now();
    const v = pickPrimary();
    const playing = v ? videoInfo(v) : null;
    const videos = allVideos().slice(0, 20).map(videoInfo);
    const primarySrc = playing ? playing.src : "";

    // cambio de vídeo primario o desapareció → limpiar en el SW
    const reset =
      (!v && lastPrimarySrc !== "") ||
      (v && lastPrimarySrc && primarySrc && primarySrc !== lastPrimarySrc);
    if (v) lastPrimarySrc = primarySrc;
    else lastPrimarySrc = "";

    // try/catch: al recargar la extensión sendMessage lanza síncrono
    // "Extension context invalidated" (el .catch no lo alcanza).
    try {
      chrome.runtime
        .sendMessage({
          type: "MEDIA_STATE",
          playing,
          videos,
          reset,
          reason: reason || "",
          pageTitle: document.title,
          pageUrl: location.href
        })
        .catch(() => {});
    } catch (e) {
      /* contexto invalidado tras recargar extensión */
    }
  }

  function scheduleSend(reason) {
    if (reason) pendingReason = reason;
    if (pending) return;
    const wait = Math.max(0, 350 - (Date.now() - lastSent));
    pending = setTimeout(() => {
      pending = null;
      const r = pendingReason || "";
      pendingReason = "";
      send(r);
    }, wait);
  }

  const events = [
    "play",
    "pause",
    "ended",
    "emptied",
    "loadstart",
    "loadeddata",
    "loadedmetadata",
    "seeking",
    "seeked",
    "durationchange",
    "resize",
    "waiting",
    "canplay"
  ];
  const watched = new WeakSet();
  function watch(v) {
    if (watched.has(v)) return;
    watched.add(v);
    for (const ev of events) {
      v.addEventListener(
        ev,
        () => scheduleSend(ev === "pause" ? "pause" : ""),
        { passive: true }
      );
    }
    v.addEventListener("timeupdate", () => scheduleSend(""), { passive: true });
    // src cambiado programáticamente
    try {
      v.addEventListener("loadstart", () => scheduleSend("loadstart"), { passive: true });
    } catch (e) { /* ignore */ }
  }

  allVideos().forEach(watch);

  const mo = new MutationObserver((muts) => {
    let changed = false;
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === "VIDEO") {
          watch(n);
          changed = true;
        } else if (n.querySelectorAll) {
          n.querySelectorAll("video").forEach(watch);
          if (n.querySelector("video")) changed = true;
        }
      }
      for (const n of m.removedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === "VIDEO" || (n.querySelectorAll && n.querySelector("video"))) {
          changed = true;
        }
      }
      // atributo src en <video>
      if (m.type === "attributes" && m.target && m.target.tagName === "VIDEO") {
        changed = true;
      }
    }
    if (changed) scheduleSend("dom");
  });
  const root = document.documentElement || document.body;
  if (root) {
    mo.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"]
    });
  }

  // latido: confirmar que el vídeo sigue avanzando (y refrescar si hay varios)
  setInterval(() => {
    // los <video> dentro de shadow DOM no llegan por MutationObserver
    allVideos().forEach(watch);
    const v = pickPrimary();
    if (v && !v.paused) scheduleSend();
    else if (v && v.currentSrc && v.currentSrc !== lastPrimarySrc) scheduleSend("src");
  }, 2000);

  // ⟳ del popup / re-sincronización
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (!msg || msg.type !== "RESYNC") return false;
    try {
      send("resync");
      const v = pickPrimary();
      respond({ ok: true, hasVideo: !!v, videos: allVideos().length });
    } catch (e) {
      try {
        respond({ ok: false, error: String((e && e.message) || e) });
      } catch (e2) { /* ignore */ }
    }
    return false;
  });

  scheduleSend("init");
})();
