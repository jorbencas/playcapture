# TODO — PlayCapture

## Hecho
- [x] Eliminar legado HDFull (Python, Docker, menús, `.env`)
- [x] Extensión MV3: detección `webRequest` + `<video>` en reproducción
- [x] Descarga directa con `chrome.downloads`
- [x] Ensamblaje HLS (master/media, TS + fMP4, BYTERANGE, AES-128, discontinuidades)
- [x] Ensamblaje DASH (SegmentList, SegmentTemplate `$Number$`/`$Time$`/timeline, PTO, archivo único)
- [x] Popup priorizando el vídeo en reproducción
- [x] Opciones: prefijo de nombre, subcarpeta, auto-descarga al pausar
- [x] YouTube/MSE: agrupar `videoplayback` (init + fragmentos) y ensamblar
- [x] Subtítulos `.vtt`/`.srt`: detección + descarga
- [x] Firefox 115+: `manifest.firefox.json`, ensamblaje sin `offscreen`
- [x] Fix «Receiving end does not exist»: PING al offscreen + reintentos + recreate
- [x] Audio separado: DASH (adaptationSet audio), HLS (`EXT-X-MEDIA`), MSE (itag audio YouTube)
- [x] Mux audio+vídeo a **1 solo MP4** con ffmpeg.wasm (`-c copy`, estilo aula-downloader)
- [x] Normalización **Telegram**: MP4 + H.264 + AAC + yuv420p + faststart. **Por defecto siempre re-encode** (`libx264`/`aac`, CRF 21); fallback `-c copy` solo si falla el encoder
- [x] Nombre por defecto = **título de la pestaña** (popup), no el slug de la URL
- [x] **Selector de calidad** en el popup (HLS/DASH alturas, MSE/itag); `maxHeight` hasta el motor; preferencia en `storage.sync`
- [x] **Renombrar antes de descargar** (✎ en el popup → override de nombre)
- [x] **Extraer solo audio → MP3** (♪ en el popup; ffmpeg `libmp3lame` 192k; fallback `.m4a` copy)
- [x] **Menú contextual** (clic derecho → descargar vídeo / extraer MP3)
- [x] **Fix detección MSE**: `reqMeta` se registra sin extensión; `noteYtChunk` alcanzable; umbral 3 segs
- [x] **Fix ⟳**: `RESYNC` al content + `loadState` devuelve éxito/fallo (no pinta ✓ en error)
- [x] **Varios vídeos / cambio de src**: content envía lista + `reset`; SW purga streams al cambiar src; acepta src nuevo
- [x] **Hint MSE real**: usa `state.yt` + segmentos; muestra nº de fragmentos; polling del popup 2,5 s
- [x] **Fix descarga (v1.4.5)**: polling no borra errores/progreso; `state` null-safe; pestaña motor no se cierra antes del `chrome.downloads`; timeout de carga ffmpeg.wasm (fallback a crudo)
- [x] **Fix runAssembly**: errores de lógica del motor ya no se enmascaran con timeout de pestaña
- [x] **UX barras de progreso (v1.4.6)**: barra de detección al abrir (indeterminate → %), barra de listez del vídeo (fragmentos 0/3 → listo), barra de descarga real (bytes/total + %); RESYNC al abrir; polling 800 ms hasta listo / 2,5 s después; botón cambia "Esperando detección…" → "Descargar este vídeo"
- [x] **Fix blob cross-context (v1.4.6)**: quien crea el blob (offscreen/pestaña) llama `chrome.downloads.download` en SU contexto; pestaña engine se cierra al completar (no al iniciar); progreso de ensamblaje en `storage.session` → barra del popup
- [x] **Fix barras v1.4.7**: ready-bar oculta mientras el ✓ de Completado siga en #dl-bar (sin doble barra); sin tope de 8s en `pc_progress` (re-encode no congela la barra); `pc_dl_job` en session → popup reabierto retoma la descarga; `ready-bar` arranca `hidden`; README con badges y sin referencias a hdfull-downloader
- [x] **Barra única v1.4.8**: una sola `#main-bar` con prioridad dl > listez > detección (sin scan/ready/dl separadas); estados: esperando → Listo (verde) → descargando (azul, % real) → ✓ Completado → vuelve a Listo
- [x] **MSE ámbar unificado v1.4.9**: con ≥ `MSE_MIN_SEGS` fragmentos el botón se habilita sin esperar `ended`; barra sigue ámbar («N fragmentos listos · descarga disponible»); botón/hint unificados (`Esperando más fragmentos…` / `waitMsg` compartido); verde «Listo» solo con reproducción completada
- [x] **v1.4.10**: reintentos de segmentos HLS/DASH/MSE (`fetchBytesRetry`, backoff, sin reintentar 4xx permanentes); gate alineado con `pickDownloadItem` (el botón no se abre si no hay item); chip de fuente HLS/DASH/MSE/Directo; leyenda ámbar/verde/azul; error diagnóstico (`diagnoseNoItem`)
- [x] **Panel unificado v1.4.11**: barra + chip de fuente + botones (Descargar/♪/✎) + caja de error en un solo panel; sin leyenda de colores; botón siempre visible (deshabilitado hasta mínimo de fragmentos); errores en rojo con «Ver detalles» (mensaje llano + crudo)
- [x] **Ficha vídeo en el panel v1.4.12**: badge + resolución/duración + chip + línea en llano («43 fragmentos capturados») + calidad dentro de `#main-bar`; se elimina `#playing-section` como caja aparte
- [x] **Compacta + umbral fallos v1.4.13**: sin línea `#playing-src` ni hint (info en label/sub); textos más cortos; umbral «Demasiados segmentos fallidos» de 10% → 25% (mín. 8; MSE mín. 12) para tolerar URLs caducadas tras `fetchBytesRetry`
- [x] **Umbral fallos v1.4.14**: HLS/DASH 40% (mín. 25), MSE 45% (mín. 50) — 180/719 ya no aborta; mejor archivo parcial que error
- [x] **Fix 403 v1.4.15**: capturar Referer/Origin/User-Agent con `onBeforeSendHeaders` y reenviarlos al re-descargar segmentos (MSE/HLS/DASH/file); `pageUrl` desde content como fallback; reintento 403 sin header `Range`; **DNR session rule** fija Referer/Origin durante el ensamblaje (fetch no puede escribir cabeceras prohibidas)

## Siguiente
- [ ] HLS: cue sheets / ffmpeg opcional para discontinuidades en fMP4
- [ ] Historial de descargas en el popup
- [ ] Blacklist de dominios
- [ ] Lista visual de múltiples <video> en el popup (elegir cuál descargar)
- [ ] Tests manuales: Chrome, Firefox, Dailymotion, Vimeo, JW/Video.js, Plex, YouTube
- [ ] Evaluar tamaño del paquete (core ~31 MB) si se publica en tienda

## Fuera de alcance
- DRM (Widevine/FairPlay/PlayReady)
- Directos en vivo continuos (HLS sin ENDLIST / DASH dynamic)
