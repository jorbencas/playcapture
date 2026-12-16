/* PlayCapture — página de opciones */

const DEFAULTS = {
  filenamePrefix: "",
  subfolder: "",
  autoDownloadOnPause: false
};

const $ = (id) => document.getElementById(id);

async function load() {
  const got = await chrome.storage.sync.get(DEFAULTS);
  $("filenamePrefix").value = got.filenamePrefix || "";
  $("subfolder").value = got.subfolder || "";
  $("autoDownloadOnPause").checked = !!got.autoDownloadOnPause;
}

async function save(e) {
  e.preventDefault();
  const subfolder = $("subfolder").value
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p && p !== "." && p !== ".." && !/[<>:"|?*]/.test(p))
    .join("/");

  const settings = {
    filenamePrefix: $("filenamePrefix").value.trim().slice(0, 60),
    subfolder,
    autoDownloadOnPause: $("autoDownloadOnPause").checked
  };
  await chrome.storage.sync.set(settings);

  const saved = $("saved");
  saved.classList.remove("hidden");
  setTimeout(() => saved.classList.add("hidden"), 1800);
}

function reset() {
  $("filenamePrefix").value = DEFAULTS.filenamePrefix;
  $("subfolder").value = DEFAULTS.subfolder;
  $("autoDownloadOnPause").checked = DEFAULTS.autoDownloadOnPause;
}

$("form").addEventListener("submit", save);
$("btn-reset").addEventListener("click", reset);
load();
