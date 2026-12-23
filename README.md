# PlayCapture

[![Chrome](https://img.shields.io/badge/Chrome-116%2B-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions)
[![Firefox](https://img.shields.io/badge/Firefox-115%2B-FF7139?style=for-the-badge&logo=firefoxbrowser&logoColor=white)](https://developer.mozilla.org/docs/Mozilla/Add-ons/WebExtensions)
[![Edge](https://img.shields.io/badge/Edge-116%2B-0078D4?style=for-the-badge&logo=microsoftedge&logoColor=white)](https://developer.microsoft.com/en-us/microsoft-edge/extensions/)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-1A73E8?style=for-the-badge&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/develop/concepts/manifest-v3)
[![Version](https://img.shields.io/badge/version-1.4.16-blue?style=for-the-badge)](https://github.com/jorbencas/playcapture)
[![License](https://img.shields.io/badge/license-MIT-green?style=for-the-badge)](LICENSE)
[![Repo](https://img.shields.io/badge/GitHub-jorbencas%2Fplaycapture-181717?style=for-the-badge&logo=github&logoColor=white)](https://github.com/jorbencas/playcapture)

Extensión de navegador (Chrome/Edge, Manifest V3) que detecta **el vídeo que se está reproduciendo** en cualquier web y lo descarga con un clic en la carpeta de descargas del navegador. Estilo Video DownloadHelper: sin selectores por sitio, sin claves de API, sin dependencias externas.

---

## Instalación

### Requisitos

- **Chrome/Edge** 116+ o **Firefox** 115+ (MV3).
- No hace falta Python, Docker ni cuenta de ningún sitio.

### Chrome / Edge (modo desarrollador)

1. Clona o descarga este repo y localiza la carpeta que contiene `manifest.json` (la raíz del repo).
2. Abre `chrome://extensions` (Edge: `edge://extensions`).
3. Activa **Modo de desarrollador**.
4. Pulsa **Cargar descomprimida** y selecciona esa carpeta.
5. Comprueba que aparece la tarjeta **PlayCapture** sin errores.
6. *(Opcional)* Fija el icono en la barra de herramientas para acceso rápido.

> Al modificar el código, recarga ↻ la extensión desde `chrome://extensions`.

### Firefox (complemento temporal)

Firefox exige otro `manifest.json` (sin permiso `offscreen`, con `scripts` en background e ID de Gecko). No edites el de Chrome: usa una **copia**.

```bash
# desde la raíz del repo (WSL o terminal)
rm -rf /tmp/playcapture-ff
mkdir -p /tmp/playcapture-ff
cp -r . /tmp/playcapture-ff/
cp /tmp/playcapture-ff/manifest.firefox.json /tmp/playcapture-ff/manifest.json
```

1. Abre `about:debugging#/runtime/this-firefox`.
2. Pulsa **Cargar complemento temporal…**.
3. Selecciona `/tmp/playcapture-ff/manifest.json`.
4. Fija el icono en la barra si quieres.

> El complemento temporal se elimina al cerrar Firefox. Para desarrollo diario, repite el `cp` y recarga desde `about:debugging`.

**En Firefox**, el ensamblaje de streams HLS/DASH/MSE se hace en el *event page* (o en una pestaña oculta de respaldo), ya que no existe `chrome.offscreen`.

---

## Uso

### Flujo básico

1. Abre la web y **reproduce el vídeo** ▶ (espera 1–2 s a que arranque).
2. Haz clic en el icono de **PlayCapture**.
3. En la tarjeta **▶ Reproduciendo**, pulsa **Descargar este vídeo**.
4. Sigue el progreso en el popup; al terminar, el archivo está en tu carpeta de descargas normal.

### Casos especiales

#### Streams HLS/DASH (Vimeo, deportes, cine…)

Reproduce **3–5 segundos** para que se solicite el manifiesto (`.m3u8`/`.mpd`). Si el vídeo se ensambla en memoria (MSE), la tarjeta principal mostrará `stream detectado: …`. El botón **Descargar este vídeo** ensambla entonces todos los segmentos en un único archivo. Usa el desplegable **Calidad** para elegir altura (p. ej. 720p); **Automática (mejor)** toma la más alta del master. El modo usado aparece en el estado: p. ej. `hls (84 segmentos, 1920×1080)`.

#### YouTube y otros MSE sin manifiesto

Reproduce **unos segundos** para que se emitan los fragmentos `videoplayback` (o equivalentes). La extensión los agrupa (init + segmentos) y ofrece la fila **mse** en **Streams detectados**; al descargar, se concatenan en un `.mp4`.

#### Vídeo en iframe

Funciona igual: el *content script* corre en **todos los frames**, incluidos iframes de otros dominios.

#### Varias fuentes en la página

Sin reproducir nada (o en pausa), revisa **Streams detectados**, **Subtítulos** y **Archivos en la página**. El checkbox **mostrar todo** añade segmentos (`.ts`, chunks); por defecto está apagado.

### Opciones

Clic derecho en el icono → **Opciones** (o desde el pie del popup → **Opciones**):

| Opción | Efecto |
|---|---|
| **Prefijo de nombre** | Se antepondrá a cada archivo descargado. |
| **Subcarpeta en Descargas** | Subdirectorio relativo (p. ej. `PlayCapture`). Vacío = raíz. |
| **Descargar al pausar** | Al pausar el vídeo en reproducción, inicia la descarga una sola vez (cooldown 8 s). |

Los ajustes se guardan en `chrome.storage.sync` (se sincronizan con tu perfil de Chrome).

### Interfaz

#### Popup

| Zona | Función |
|---|---|
| Cabecera + ⟳ | Título de la pestaña; **⟳** recarga el estado detectado. |
| **Barra única** | Cambia de estado: detección (ámbar) → **Listo para descargar** (verde) → progreso de descarga (azul) → **✓ Completado** (verde 4 s) → vuelve a Listo. |
| **▶ Reproduciendo** | Vídeo actual. Desplegable **Calidad**, **♪** extrae solo audio → MP3, **✎** renombrar, **Descargar este vídeo**. |
| **Streams detectados** | Manifiestos `.m3u8`/`.mpd` y grupos **mse**; **Descargar** ensambla. |
| **Subtítulos** | `.vtt`/`.srt` detectados; descarga directa. |
| **Archivos en la página** | MP4/WebM/audio ≥ 5 MB; **Descargar** va directo a la URL con cookies del sitio. |
| Pie | **Abrir carpeta de descargas** · **Opciones**. |

#### Menú contextual (clic derecho)

| Acción | Efecto |
|---|---|
| **PlayCapture: descargar vídeo** | Descarga el medio de la pestaña (o la URL bajo el cursor si es `.mp4`/`.m3u8`/…). |
| **PlayCapture: extraer audio MP3** | Igual, pero solo audio → `.mp3`. |

#### Badge del icono

| Marca | Significado |
|---|---|
| **▶** | Hay un vídeo reproduciéndose en la pestaña. |
| **Número** | Medios descargables detectados (sin contar segmentos). |
| *(vacío)* | Nada detectado todavía. |

---

## Comportamiento interno

1. **Detección de red** — `chrome.webRequest` clasifica cada petición de la pestaña por extensión (`.m3u8`, `.mpd`, `.mp4`, `.vtt`, `.ts`…) o, si no la tiene, por `Content-Type` y `Content-Length`. También registra peticiones **sin extensión** en la URL (CDN con query, p. ej. `/?…&ct=6`) para decidir por CT; las lecturas por `bytes=` de un archivo mayor no crean ítems basura. Los chunks MSE/YouTube se agrupan por `itag`/id. El estado se guarda en `chrome.storage.session` por pestaña y se limpia al navegar o cerrarla.
2. **Vídeo en reproducción** — `content.js` rastrea los `<video>` (todos los frames, **incluido shadow DOM abierto** de reproductores embebidos) y envía al *service worker* cuál reproduce, su tamaño en píxeles y el motivo de pausa.
3. **Descarga directa** — `chrome.downloads.download(url)`: el navegador usa sus cookies de ese dominio; el nombre aplica prefijo y subcarpeta de Opciones.
4. **Descarga de streams** — el *service worker* MV3 de Chrome no puede crear `URL.createObjectURL`, y el documento **offscreen** solo expone `chrome.runtime` (sin `downloads`/`storage`). Por eso el ensamblaje corre en una **pestaña motor oculta** con `offscreen.html` (mismo origen, APIs completas): arma el `Blob`, llama a `chrome.downloads.download` en su propio contexto y la pestaña se cierra al completar. En **Firefox** se usa el *event page* con `assemble.js`, o una pestaña oculta de respaldo:
   - **HLS**: variante del master según **Calidad** (o la más alta con audio) → segmentos (`#EXT-X-MAP`, `#EXT-X-BYTERANGE`, AES-128, discontinuidades) → TS o fMP4. Si la variante no incluye audio y hay `#EXT-X-MEDIA:TYPE=AUDIO`, se descarga la pista de audio y se **muxea**.
   - **DASH**: se eligen **mejor vídeo** (≤ altura elegida) **+ mejor audio** (adaptationSets distintos) y se **muxean**.
   - **MSE**: fragmentos ordenados por rango `bytes=`. Si hay grupo de audio relacionado (mismo `id` en YouTube), se **muxea**.
   - **Mux**: un solo MP4 con ffmpeg.wasm. **Por defecto re-encode a Telegram** (`libx264` CRF 21 + `aac` 160k, yuv420p, `+faststart`) aunque tarde más. Fallback `-c copy` solo si el encoder no está en el core; si falla del todo, pistas por separado.
   - Al terminar se revocan los blobs para liberar memoria.

---

## Limitaciones

| Área | Límite |
|---|---|
| **DRM** | Widevine / FairPlay / PlayReady no soportados (imposible para cualquier extensión). |
| **Directos en vivo** | HLS sin `#EXT-X-ENDLIST` y DASH `type=dynamic`: solo lo ya disponible, no captura continua. |
| **Cifrado HLS** | Solo AES-128; `SAMPLE-AES` y métodos propietarios → error. |
| **Pistas** | Si el audio va separado (DASH/HLS/MSE), se mezcla en el **mismo MP4**. **Re-encode H.264+AAC** (Telegram-ready) por defecto; fallback copy. Si falla, 2 archivos. |
| **Navegadores** | Chrome/Edge y Firefox 115+ (con `manifest.firefox.json`). Safari no soportado. |
| **Alcance** | Detecta y descarga; no reproduce, no quita anuncios. |

---

## Solución de problemas

| Síntoma | Qué probar |
|---|---|
| *No se está reproduciendo ningún vídeo* | Dale a ▶ y espera 2 s; pulsa ⟳. |
| *Nombre raro en la descarga* | Por defecto usa el **título de la pestaña** (lo del popup). Puedes cambiar prefijo/subcarpeta en Opciones. |
| *Descargar este vídeo* desactivado con *stream en memoria* | Reproduce 5–10 s y pulsa ⟳ (suelen faltar fragmentos o manifiesto). |
| *HTTP 403/404 al obtener…* | Enlace firmado caducado: vuelve a reproducir y descarga enseguida. Si es 403 masivo, reintenta (v1.4.15 fija Referer/Origin con DNR). |
| *Could not establish connection…* | Recarga ↻ la extensión y comprueba **v1.4.16+** en el popup. El motor se carga con `engine-init.js` (el CSP de MV3 bloquea scripts inline). |
| *El botón no hace nada / error parpadea* | Recarga la pestaña **F5** y la extensión ↻. El polling no borra errores/progreso de descarga; si sigue, mira la consola del SW (`chrome://extensions` → Service Worker). |
| *Popup cerrado a mitad de descarga* | Vuelve a abrir el popup: retoma la barra (`pc_dl_job`). Si no, F5 + ↻. |
| *Sin representaciones en el MPD* | Reproduce 3–5 s, pulsa ⟳; prueba otro stream de la lista. El parser busca Representation en cualquier anidado/periodo. |
| *mux ffmpeg.wasm falló* | Primera carga del core (~31 MB) puede tardar; si `libx264` falla, reintenta (hay fallback a `-c copy`). Si sigue, 2 archivos por separado. |
| *Demasiados segmentos fallidos* | CDN inestable o URLs de corta vida; reintenta. |
| *Grupo MSE expirado* | Vuelve a reproducir unos segundos y descarga de nuevo. |
| *Vídeo sin manifiesto en la URL* | Reproduce 2–4 s: el manifiesto se captura por `Content-Type` aunque la URL no tenga `.mpd`/`.m3u8` (CDN con query `?ct=…` o similar). Si el `<video>` va en shadow DOM (reproductores embebidos), también se detecta; si no aparece, ⟳ y vuelve a reproducir. |
| La extensión no aparece en `chrome://extensions` | Elige la carpeta que **contiene** `manifest.json`, no un nivel superior. |
| Los cambios no se aplican | Recarga ↻ la extensión en `chrome://extensions`. |
| Badge siempre vacío | Prueba en una web `https` normal; Plex local o `file://` pueden no exponer tráfico. |

---

## Estructura

```
playcapture/
├── manifest.json           Chrome/Edge MV3 (service worker)
├── manifest.firefox.json   Firefox MV3 (scripts + gecko id; copiar a manifest.json)
├── background.js           service worker / event page: detección + descargas
├── content.js              rastreo de <video> (frames + shadow DOM)
├── assemble.js             ensamblaje HLS/DASH/MSE → blob + mux ffmpeg.wasm
├── engine-init.js          marca __PC_ENGINE__ (CSP MV3 prohíbe inline)
├── ffmpeg/                 ffmpeg.wasm core (ESM, local; ~31 MB)
├── lib/ffmpeg/             wrapper @ffmpeg/ffmpeg (ESM)
├── offscreen.html          motor de ensamblaje (pestaña oculta Chrome/Edge / FF)
├── popup/                  interfaz (HTML / CSS / JS)
├── options/                página de opciones
├── icons/                  PNG 16 · 48 · 128
├── README.md               este archivo
├── TODO.md                 roadmap
└── LICENSE                 MIT
```

> **Licencia del core**: `ffmpeg/` incluye FFmpeg compilado a WebAssembly (GPL-2.0-or-later, ver `ffmpeg/package.json`). El resto de la extensión es MIT (`LICENSE`).

---

## Privacidad

Todo el procesamiento es **local**: sin servidores ni analítica. Solo se lee el tráfico de red y el DOM de las pestañas para detectar medios; las descargas las gestiona el propio navegador.

---

## Licencia

MIT — ver `LICENSE`.
