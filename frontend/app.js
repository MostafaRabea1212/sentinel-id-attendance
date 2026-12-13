/* Sentinel ID — Dark Biometric Command Deck (4s Stillness Auto-Scan + Google Sheets) */

const appState = {
  stream: null,
  camOnline: false,
  selectedDeviceId: "",
  flipped: true,
  busy: false,
  autoScan: true,
  holdSeconds: 4,
  stillStartTime: 0,
  lastBox: null,
  autoCooldownUntil: 0,
  probeTimer: null,
  probeBusy: false,
  holdUntil: 0,
  draggingThreshold: false,
  draggingHold: false,
  groups: ["المجموعة 1", "المجموعة 2", "المجموعة 3"],
};

const dom = {
  video: document.getElementById("videoFeed"),
  canvas: document.getElementById("hudCanvas"),
  cameraSelect: document.getElementById("cameraSelect"),
  scanLaser: document.getElementById("scanLaser"),
  tagFaceLock: document.getElementById("tagFaceLock"),
  tagSessionHud: document.getElementById("tagSessionHud"),
  liveIndicator: document.getElementById("liveIndicator"),
  liveIndicatorText: document.getElementById("liveIndicatorText"),
  hudFallback: document.getElementById("hudFallback"),
  hudFallbackMsg: document.getElementById("hudFallbackMsg"),
  btnReconnectCam: document.getElementById("btnReconnectCam"),
  fallbackIdentifyFile: document.getElementById("fallbackIdentifyFile"),
  btnFlipFeed: document.getElementById("btnFlipFeed"),
  toggleAutoScan: document.getElementById("toggleAutoScan"),
  autoScanLabel: document.getElementById("autoScanLabel"),

  hudGroupSelect: document.getElementById("hudGroupSelect"),
  hudLectureSelect: document.getElementById("hudLectureSelect"),
  btnHudSheetPill: document.getElementById("btnHudSheetPill"),
  hudSheetLabel: document.getElementById("hudSheetLabel"),

  hudHoldMeter: document.getElementById("hudHoldMeter"),
  hmLabel: document.getElementById("hmLabel"),
  hmTime: document.getElementById("hmTime"),
  hmFill: document.getElementById("hmFill"),

  btnOpenEnroll: document.getElementById("btnOpenEnroll"),
  btnRunIdentify: document.getElementById("btnRunIdentify"),
  enrollPanel: document.getElementById("enrollPanel"),
  btnCloseEnroll: document.getElementById("btnCloseEnroll"),
  enrollForm: document.getElementById("enrollForm"),
  enrollName: document.getElementById("enrollName"),
  enrollCode: document.getElementById("enrollCode"),
  btnCaptureSubmit: document.getElementById("btnCaptureSubmit"),
  enrollUploadFile: document.getElementById("enrollUploadFile"),
  verdictStrip: document.getElementById("verdictStrip"),

  railCountVault: document.getElementById("railCountVault"),
  railCountLedger: document.getElementById("railCountLedger"),
  railHold: document.getElementById("railHold"),
  railSheetState: document.getElementById("railSheetState"),

  vaultGrid: document.getElementById("vaultGrid"),
  btnVaultAddNew: document.getElementById("btnVaultAddNew"),

  ledgerGroupFilter: document.getElementById("ledgerGroupFilter"),
  ledgerSearch: document.getElementById("ledgerSearch"),
  ledgerTbody: document.getElementById("ledgerTbody"),
  btnSyncLedgerSheet: document.getElementById("btnSyncLedgerSheet"),
  btnWipeLedger: document.getElementById("btnWipeLedger"),

  inputSheetUrl: document.getElementById("inputSheetUrl"),
  btnTestSheet: document.getElementById("btnTestSheet"),
  btnCopyScript: document.getElementById("btnCopyScript"),
  sheetDiagMsg: document.getElementById("sheetDiagMsg"),
  inGroup1: document.getElementById("inGroup1"),
  inGroup2: document.getElementById("inGroup2"),
  inGroup3: document.getElementById("inGroup3"),
  btnSaveGroups: document.getElementById("btnSaveGroups"),
  rangeHold: document.getElementById("rangeHold"),
  lblHold: document.getElementById("lblHold"),
  rangeThreshold: document.getElementById("rangeThreshold"),
  lblThreshold: document.getElementById("lblThreshold"),
  hudToast: document.getElementById("hudToast"),
};

const snapCanvas = document.createElement("canvas");
const snapCtx = snapCanvas.getContext("2d");

let toastHandle = null;
function toast(msg, type = "info") {
  dom.hudToast.textContent = msg;
  dom.hudToast.className = `hud-toast ${type}`;
  clearTimeout(toastHandle);
  toastHandle = setTimeout(() => dom.hudToast.classList.add("hidden"), 4000);
}

async function api(path, opts = {}) {
  let resp;
  try {
    resp = await fetch(path, opts);
  } catch (err) {
    console.error("Network error:", err);
    throw new Error("تعذر الاتصال بالخادم — تأكد أن server.py يعمل");
  }
  let data = {};
  try {
    data = await resp.json();
  } catch (_) {}
  if (!resp.ok) {
    throw new Error(data?.detail || `خطأ في الخادم (${resp.status})`);
  }
  return data;
}

// ---------------- Navigation Rail Switching ----------------
function switchView(name) {
  document.querySelectorAll(".rail-item").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));
  if (name !== "scanner") resetStillness();
  if (name === "vault") loadVault();
  if (name === "ledger") loadLedger();
  if (name === "settings") loadStatus();
}

document.querySelectorAll(".rail-item").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.view));
});

dom.btnHudSheetPill.addEventListener("click", () => {
  switchView("settings");
  dom.inputSheetUrl.focus();
});

dom.btnVaultAddNew.addEventListener("click", () => {
  switchView("scanner");
  resetStillness();
  dom.enrollPanel.classList.remove("hidden");
  dom.enrollName.focus();
});

// ---------------- Robust Optical Camera Feed ----------------
function mapCameraError(err) {
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "تم رفض صلاحية الكاميرا. اضغط على أيقونة الكاميرا أو القفل في شريط العنوان واسمح بالوصول ثم أعد المحاولة.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "لم يتم العثور على كاميرا متصلة أو متوافقة في هذا الجهاز.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "الكاميرا قيد الاستخدام حالياً في تطبيق أو تبويب آخر (مثل المشروع الآخر). أغلق التبويب الآخر ثم أعد المحاولة.";
  }
  return `${name || "CameraError"}: ${err?.message || "تعذر تشغيل الكاميرا"}`;
}

function resetStillness() {
  appState.stillStartTime = 0;
  appState.lastBox = null;
  dom.hudHoldMeter.classList.add("hidden");
  dom.hmFill.style.width = "0%";
}

function stopCamera() {
  if (appState.probeTimer) {
    clearTimeout(appState.probeTimer);
    appState.probeTimer = null;
  }
  resetStillness();
  appState.camOnline = false;
  if (appState.stream) {
    appState.stream.getTracks().forEach((t) => t.stop());
    appState.stream = null;
  }
  dom.video.srcObject = null;
}

function waitForMetadata(video, timeoutMs = 5000) {
  if (video.readyState >= 1 && video.videoWidth > 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("انتهت مهلة تهيئة بث الكاميرا."));
    }, timeoutMs);
    function onMeta() {
      if (video.videoWidth > 0) {
        cleanup();
        resolve();
      }
    }
    function cleanup() {
      clearTimeout(timer);
      video.removeEventListener("loadedmetadata", onMeta);
      video.removeEventListener("loadeddata", onMeta);
    }
    video.addEventListener("loadedmetadata", onMeta);
    video.addEventListener("loadeddata", onMeta);
  });
}

async function populateCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter((d) => d.kind === "videoinput");
    if (cams.length <= 1) {
      dom.cameraSelect.classList.add("hidden");
      return;
    }
    dom.cameraSelect.innerHTML = cams
      .map((c, idx) => `<option value="${esc(c.deviceId)}">${esc(c.label || `كاميرا ${idx + 1}`)}</option>`)
      .join("");
    if (appState.selectedDeviceId) dom.cameraSelect.value = appState.selectedDeviceId;
    dom.cameraSelect.classList.remove("hidden");
  } catch (_) {}
}

async function initCamera(deviceId = appState.selectedDeviceId) {
  stopCamera();
  dom.hudFallback.classList.add("hidden");
  dom.liveIndicator.className = "live-indicator";
  dom.liveIndicatorText.textContent = "جاري الاتصال بالعدسة...";

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setCameraOffline(new Error("المتصفح الحالي لا يدعم تشغيل الكاميرا."));
    return;
  }

  const permHintTimer = setTimeout(() => {
    if (!appState.camOnline) dom.liveIndicatorText.textContent = "بانتظار السماح بالكاميرا من المتصفح...";
  }, 3000);

  const primaryVideo = deviceId
    ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
    : { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" };

  try {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: primaryVideo, audio: false });
    } catch (firstErr) {
      if (!["OverconstrainedError", "NotReadableError", "AbortError"].includes(firstErr?.name)) {
        throw firstErr;
      }
      stream = await navigator.mediaDevices.getUserMedia({
        video: deviceId ? { deviceId: { exact: deviceId } } : true,
        audio: false,
      });
    }

    appState.stream = stream;
    const settings = stream.getVideoTracks()[0]?.getSettings?.();
    if (settings?.deviceId) appState.selectedDeviceId = settings.deviceId;

    dom.video.srcObject = stream;
    await waitForMetadata(dom.video, 5000);
    dom.video.play().catch(console.warn);

    if (dom.video.videoWidth <= 0) throw new Error("تعذر قراءة أبعاد الفيديو.");

    appState.camOnline = true;
    dom.liveIndicator.className = "live-indicator online";
    dom.liveIndicatorText.textContent = "البث المباشر نشط";
    populateCameras();
    scheduleProbe(150);
  } catch (err) {
    console.error("Camera error:", err);
    setCameraOffline(err);
  } finally {
    clearTimeout(permHintTimer);
  }
}

function setCameraOffline(err) {
  stopCamera();
  dom.liveIndicator.className = "live-indicator offline";
  dom.liveIndicatorText.textContent = "لا يوجد اتصال";
  dom.hudFallbackMsg.textContent = mapCameraError(err);
  dom.hudFallback.classList.remove("hidden");
  dom.tagFaceLock.classList.remove("locked");
  dom.tagFaceLock.textContent = "OPTICAL: OFFLINE";
}

function captureSnapshot(maxW = 640, quality = 0.88) {
  if (!appState.camOnline || !dom.video.videoWidth) return null;
  const vw = dom.video.videoWidth;
  const vh = dom.video.videoHeight;
  const ratio = Math.min(1, maxW / vw);
  const w = Math.round(vw * ratio);
  const h = Math.round(vh * ratio);
  snapCanvas.width = w;
  snapCanvas.height = h;
  snapCtx.drawImage(dom.video, 0, 0, w, h);
  return snapCanvas.toDataURL("image/jpeg", quality);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") stopCamera();
  else if (document.visibilityState === "visible" && !appState.busy) initCamera();
});
window.addEventListener("pagehide", stopCamera);

dom.cameraSelect.addEventListener("change", () => {
  appState.selectedDeviceId = dom.cameraSelect.value;
  initCamera(appState.selectedDeviceId);
});

// ---------------- Live HUD Reticle + 4-Second Stillness Lock ----------------
function scheduleProbe(ms = 260) {
  if (appState.probeTimer) clearTimeout(appState.probeTimer);
  if (!appState.camOnline) return;
  appState.probeTimer = setTimeout(runProbeTick, ms);
}

async function runProbeTick() {
  if (!appState.camOnline || document.visibilityState === "hidden") return;
  const scannerActive = document.getElementById("view-scanner")?.classList.contains("active");
  if (!scannerActive || appState.busy || appState.probeBusy) {
    scheduleProbe(260);
    return;
  }

  const img = captureSnapshot(640, 0.7);
  if (!img) {
    scheduleProbe(260);
    return;
  }

  appState.probeBusy = true;
  let triggerAuto = false;

  try {
    const data = await api("/api/detect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image: img }),
    });
    const faces = data.faces || [];
    if (Date.now() >= appState.holdUntil) {
      drawHudReticles(faces.map((b) => ({ box: b, known: null })), data.width, data.height);
    }

    if (faces.length > 0) {
      dom.tagFaceLock.classList.add("locked");
      dom.tagFaceLock.textContent = `LOCK: ${faces.length} FACE${faces.length > 1 ? "S" : ""}`;

      const enrollOpen = !dom.enrollPanel.classList.contains("hidden");
      const cooling = Date.now() < appState.autoCooldownUntil;

      if (appState.autoScan && !enrollOpen && !cooling) {
        triggerAuto = updateStillness(faces[0]);
      } else {
        resetStillness();
      }
    } else {
      dom.tagFaceLock.classList.remove("locked");
      dom.tagFaceLock.textContent = "LOCK: SEARCHING";
      resetStillness();
    }
  } catch (_) {
  } finally {
    appState.probeBusy = false;
  }

  if (triggerAuto) {
    await runIdentify(true);
  }
  scheduleProbe(260);
}

function updateStillness(box) {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const now = Date.now();
  const targetMs = appState.holdSeconds * 1000;

  if (!appState.lastBox || !appState.stillStartTime) {
    appState.lastBox = { cx, cy, w: box.w };
    appState.stillStartTime = now;
  } else {
    const shift = Math.hypot(cx - appState.lastBox.cx, cy - appState.lastBox.cy);
    const dw = Math.abs(box.w - appState.lastBox.w);
    const tol = Math.max(24, box.w * 0.24);
    if (shift > tol || dw > tol) {
      appState.stillStartTime = now;
      appState.lastBox = { cx, cy, w: box.w };
    } else {
      appState.lastBox = {
        cx: appState.lastBox.cx * 0.8 + cx * 0.2,
        cy: appState.lastBox.cy * 0.8 + cy * 0.2,
        w: appState.lastBox.w * 0.8 + box.w * 0.2,
      };
    }
  }

  const elapsed = now - appState.stillStartTime;
  const pct = Math.min(100, (elapsed / targetMs) * 100);
  const rem = Math.max(0, (targetMs - elapsed) / 1000);

  dom.hudHoldMeter.classList.remove("hidden");
  dom.hmFill.style.width = `${pct.toFixed(1)}%`;
  dom.hmTime.textContent = `${rem.toFixed(1)}s`;
  dom.hmLabel.textContent = rem > 0.2 ? "اثبت أمام العدسة للفحص التلقائي..." : "جاري التحقق من الهوية...";

  if (elapsed >= targetMs) {
    resetStillness();
    appState.autoCooldownUntil = now + 5500;
    return true;
  }
  return false;
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawHudReticles(items, srcW, srcH) {
  const canvas = dom.canvas;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  canvas.width = Math.round(rect.width);
  canvas.height = Math.round(rect.height);
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const scale = Math.max(canvas.width / srcW, canvas.height / srcH);
  const ox = (canvas.width - srcW * scale) / 2;
  const oy = (canvas.height - srcH * scale) / 2;

  items.forEach((it) => {
    const b = it.box;
    const x = b.x * scale + ox;
    const y = b.y * scale + oy;
    const w = b.w * scale;
    const h = b.h * scale;
    const accent = it.known === true ? "#10B981" : it.known === false ? "#F43F5E" : "#22D3EE";

    const len = Math.max(16, Math.min(w, h) * 0.22);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    ctx.moveTo(x, y + len); ctx.lineTo(x, y); ctx.lineTo(x + len, y);
    ctx.moveTo(x + w - len, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + len);
    ctx.moveTo(x, y + h - len); ctx.lineTo(x, y + h); ctx.lineTo(x + len, y + h);
    ctx.moveTo(x + w - len, y + h); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w, y + h - len);
    ctx.stroke();

    if (it.name) {
      ctx.save();
      if (appState.flipped) {
        ctx.translate(x + w / 2, y - 10);
        ctx.scale(-1, 1);
        drawHudLabel(ctx, it.name, 0, 0, accent);
      } else {
        drawHudLabel(ctx, it.name, x + w / 2, y - 10, accent);
      }
      ctx.restore();
    }
  });
}

function drawHudLabel(ctx, text, cx, bottomY, accent) {
  ctx.font = '700 14px "IBM Plex Sans Arabic", sans-serif';
  const bw = ctx.measureText(text).width + 24;
  const bh = 28;
  const bx = cx - bw / 2;
  const by = Math.max(8, bottomY - bh);

  ctx.fillStyle = "rgba(7, 11, 20, 0.88)";
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.6;
  roundRectPath(ctx, bx, by, bw, bh, 6);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = "#F8FAFC";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, cx, by + bh / 2 + 1);
}

// ---------------- Button 1: 1-Click Instant Enroll ----------------
dom.btnOpenEnroll.addEventListener("click", () => {
  resetStillness();
  dom.enrollPanel.classList.remove("hidden");
  dom.enrollName.focus();
});

dom.btnCloseEnroll.addEventListener("click", () => {
  dom.enrollPanel.classList.add("hidden");
});

dom.enrollForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const name = dom.enrollName.value.trim();
  const code = dom.enrollCode.value.trim();
  if (!name) {
    toast("يرجى إدخال اسم الشخص أولاً", "err");
    dom.enrollName.focus();
    return;
  }
  if (!appState.camOnline) {
    toast("الكاميرا غير متصلة — يمكنك التسجيل من صورة محفوظة بالجهاز", "err");
    return;
  }
  const image = captureSnapshot(640, 0.9);
  if (!image) return;

  appState.busy = true;
  dom.btnCaptureSubmit.disabled = true;
  dom.scanLaser.classList.remove("hidden");

  try {
    const result = await api("/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, code, image }),
    });
    dom.enrollName.value = "";
    dom.enrollCode.value = "";
    dom.enrollPanel.classList.add("hidden");
    appState.autoCooldownUntil = Date.now() + 2500;
    toast(`تم تسجيل «${result.person.name}» بنجاح`, "ok");
    await syncAll();
  } catch (err) {
    toast(err.message || "خطأ أثناء التسجيل", "err");
  } finally {
    appState.busy = false;
    dom.scanLaser.classList.add("hidden");
    dom.btnCaptureSubmit.disabled = false;
  }
});

dom.enrollUploadFile.addEventListener("change", async (ev) => {
  const file = ev.target.files?.[0];
  ev.target.value = "";
  if (!file) return;
  const name = dom.enrollName.value.trim();
  const code = dom.enrollCode.value.trim();
  if (!name) {
    toast("اكتب الاسم الكامل أولاً ثم اختر الصورة", "err");
    dom.enrollName.focus();
    return;
  }

  const fd = new FormData();
  fd.append("name", name);
  fd.append("code", code);
  fd.append("file", file);
  try {
    const data = await api("/api/register-file", { method: "POST", body: fd });
    dom.enrollName.value = "";
    dom.enrollCode.value = "";
    dom.enrollPanel.classList.add("hidden");
    toast(`تم تسجيل «${data.person.name}» من الصورة بنجاح`, "ok");
    await syncAll();
  } catch (err) {
    toast(err.message, "err");
  }
});

// ---------------- Button 2 & 4s Auto-Scan: Identify ----------------
async function runIdentify(isAuto = false) {
  if (!appState.camOnline) {
    if (!isAuto) dom.fallbackIdentifyFile.click();
    return;
  }
  const image = captureSnapshot(640, 0.9);
  if (!image) return;

  appState.busy = true;
  dom.btnRunIdentify.disabled = true;
  dom.scanLaser.classList.remove("hidden");

  try {
    const data = await api("/api/recognize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        image,
        group: dom.hudGroupSelect.value,
        lecture: dom.hudLectureSelect.value,
      }),
    });
    renderVerdictStrip(data);
    if (data.faces?.length) {
      appState.holdUntil = Date.now() + 4500;
      drawHudReticles(data.faces, data.width, data.height);
    }
    await loadStatus();
  } catch (err) {
    if (!isAuto) toast(err.message || "حدث خطأ أثناء الفحص", "err");
  } finally {
    appState.busy = false;
    dom.btnRunIdentify.disabled = false;
    setTimeout(() => dom.scanLaser.classList.add("hidden"), 220);
  }
}

dom.btnRunIdentify.addEventListener("click", () => {
  resetStillness();
  runIdentify(false);
});

dom.fallbackIdentifyFile.addEventListener("change", async (ev) => {
  const file = ev.target.files?.[0];
  ev.target.value = "";
  if (!file) return;
  const fd = new FormData();
  fd.append("group", dom.hudGroupSelect.value);
  fd.append("lecture", dom.hudLectureSelect.value);
  fd.append("file", file);
  try {
    const data = await api("/api/recognize-file", { method: "POST", body: fd });
    renderVerdictStrip(data);
    await loadStatus();
  } catch (err) {
    toast(err.message, "err");
  }
});

dom.toggleAutoScan.addEventListener("change", () => {
  appState.autoScan = dom.toggleAutoScan.checked;
  if (!appState.autoScan) resetStillness();
  toast(appState.autoScan ? `تم تفعيل التعرف التلقائي بعد ${appState.holdSeconds} ثوانٍ` : "تم إيقاف التعرف التلقائي", "info");
});

function portraitHtml(photoUrl, name, cls = "vault-portrait", fallbackCls = "") {
  const initial = (name || "?").trim().charAt(0) || "؟";
  if (!photoUrl) return `<div class="avatar-fallback ${fallbackCls}">${esc(initial)}</div>`;
  return `<img class="${cls}" src="${photoUrl}?t=${Date.now()}" alt="${esc(name)}" data-initial="${esc(initial)}" data-fbcls="${fallbackCls}" />`;
}

function wirePortraitFallbacks(root) {
  root.querySelectorAll("img[data-initial]").forEach((img) => {
    img.addEventListener("error", () => {
      const div = document.createElement("div");
      div.className = `avatar-fallback ${img.dataset.fbcls || ""}`.trim();
      div.textContent = img.dataset.initial || "؟";
      img.replaceWith(div);
    });
  });
}

function renderVerdictStrip(data) {
  const box = dom.verdictStrip;
  box.classList.remove("hidden", "verified", "rejected");

  if (data.status === "no_face" || data.status === "empty_db") {
    box.classList.add("rejected");
    box.innerHTML = `
      <div class="verdict-left">
        <div>
          <span class="v-tag">${data.status === "empty_db" ? "VAULT EMPTY" : "NO TARGET"}</span>
          <div class="v-title">${esc(data.message)}</div>
        </div>
      </div>
      ${
        data.status === "empty_db"
          ? `<button class="btn-cyan" id="shortcutEnroll" type="button">تسجيل أول وجه الآن</button>`
          : ""
      }
    `;
    document.getElementById("shortcutEnroll")?.addEventListener("click", () => {
      resetStillness();
      dom.enrollPanel.classList.remove("hidden");
      dom.enrollName.focus();
    });
    return;
  }

  const top = data.faces[0];

  if (top.known) {
    box.classList.add("verified");
    const att = top.attendance;
    const attNote =
      att?.status === "recorded"
        ? `حضر في ${esc(att.group)} · ${esc(att.lecture)} (${att.time})`
        : att?.status === "already_recorded"
        ? `مسجل مسبقاً في ${esc(att.group)} · ${esc(att.lecture)} (${att.time})`
        : "";

    let sheetTag = "";
    if (att?.sheet?.configured) {
      sheetTag = att.sheet.synced
        ? `<div class="sheet-pill-tag">GOOGLE SHEET SYNCED ✓</div>`
        : `<div class="sheet-pill-tag local">حفظ محلي (${esc(att.sheet.error || "تعذر الشيت")})</div>`;
    } else {
      sheetTag = `<div class="sheet-pill-tag local">حفظ محلي · اربط Google Sheet من الإعدادات</div>`;
    }

    box.innerHTML = `
      <div class="verdict-left">
        ${portraitHtml(top.photo_url, top.name, "v-portrait", "sm")}
        <div>
          <span class="v-tag">IDENTITY VERIFIED · SFACE</span>
          <div class="v-title">${esc(top.name)}</div>
          <div class="v-meta">${top.code ? `كود ${esc(top.code)} · ` : ""}${attNote}</div>
          ${sheetTag}
        </div>
      </div>
      <div class="v-gauge-col">
        <div class="gauge-labels">
          <span>تطابق <code>${top.confidence}%</code></span>
          <span>score = <code>${top.score}</code> ≥ <code>${data.threshold}</code></span>
        </div>
        <div class="gauge-bar">
          <div class="gauge-fill" style="width:${top.confidence}%; background: linear-gradient(90deg, #06B6D4, #10B981)"></div>
        </div>
      </div>
    `;
    wirePortraitFallbacks(box);
  } else {
    box.classList.add("rejected");
    box.innerHTML = `
      <div class="verdict-left">
        <div>
          <span class="v-tag">UNKNOWN IDENTITY · REJECTED</span>
          <div class="v-title">شخص غير مسجل</div>
          <div class="v-meta">درجة التشابه <code>${top.score}</code> أقل من عتبة القبول <code>${data.threshold}</code></div>
        </div>
      </div>
      <button class="btn-cyan" id="shortcutEnroll" type="button">+ تسجيل هذا الشخص الآن</button>
    `;
    document.getElementById("shortcutEnroll")?.addEventListener("click", () => {
      resetStillness();
      dom.enrollPanel.classList.remove("hidden");
      dom.enrollName.focus();
    });
  }
}

// ---------------- Data Sync ----------------
async function syncAll() {
  await Promise.all([loadStatus(), loadVault(), loadLedger()]);
}

function updateGroupSelects(groups, activeGroup) {
  appState.groups = groups;
  const opts = groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join("");
  dom.hudGroupSelect.innerHTML = opts;
  dom.hudGroupSelect.value = groups.includes(activeGroup) ? activeGroup : groups[0];

  const prev = dom.ledgerGroupFilter.value;
  dom.ledgerGroupFilter.innerHTML = `<option value="">كل المجموعات</option>${opts}`;
  if (groups.includes(prev)) dom.ledgerGroupFilter.value = prev;

  dom.inGroup1.value = groups[0] || "المجموعة 1";
  dom.inGroup2.value = groups[1] || "المجموعة 2";
  dom.inGroup3.value = groups[2] || "المجموعة 3";
}

function updateSessionTag() {
  dom.tagSessionHud.textContent = `${dom.hudGroupSelect.value} · ${dom.hudLectureSelect.value}`;
}

async function loadVault() {
  try {
    const data = await api("/api/people");
    const list = data.people || [];
    dom.railCountVault.textContent = list.length;

    if (!list.length) {
      dom.vaultGrid.innerHTML = `
        <div class="empty-panel">
          <h3>الخزنة فارغة حالياً</h3>
          <p>انتقل إلى الماسح المباشر واضغط على «تسجيل وجه جديد» لحفظ أول هوية.</p>
        </div>
      `;
      return;
    }

    dom.vaultGrid.innerHTML = list
      .map(
        (p) => `
        <article class="vault-card">
          <div class="vault-media">
            ${portraitHtml(p.photo_url, p.name, "vault-portrait")}
            <div class="vault-info">
              <strong>${esc(p.name)}</strong>
              <span>${p.code ? `كود: ${esc(p.code)}` : "بدون كود"}</span>
              <span><code>${p.samples}</code> صورة مسجلة</span>
            </div>
          </div>
          <div class="vault-foot">
            <span>${esc(p.created_at)}</span>
            <button class="btn-danger-outline btn-del-profile" data-id="${p.id}" data-name="${esc(p.name)}" type="button">حذف</button>
          </div>
        </article>
      `
      )
      .join("");
    wirePortraitFallbacks(dom.vaultGrid);

    dom.vaultGrid.querySelectorAll(".btn-del-profile").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!confirm(`هل تريد حذف هوية «${btn.dataset.name}» نهائياً؟`)) return;
        try {
          await api(`/api/people/${btn.dataset.id}`, { method: "DELETE" });
          toast(`تم حذف «${btn.dataset.name}»`, "info");
          await syncAll();
        } catch (err) {
          toast(err.message, "err");
        }
      });
    });
  } catch (err) {
    console.error(err);
  }
}

async function loadLedger() {
  try {
    const q = dom.ledgerSearch.value || "";
    const g = dom.ledgerGroupFilter.value || "";
    const data = await api(`/api/attendance?q=${encodeURIComponent(q)}&group=${encodeURIComponent(g)}`);
    const rows = data.records || [];
    dom.railCountLedger.textContent = data.today_count ?? rows.length;

    if (!rows.length) {
      dom.ledgerTbody.innerHTML = `<tr><td colspan="8" class="empty-cell">لا توجد سجلات حضور مطابقة.</td></tr>`;
      return;
    }

    dom.ledgerTbody.innerHTML = rows
      .map(
        (row) => `
        <tr>
          <td><strong>${esc(row.name)}</strong></td>
          <td><code>${esc(row.code || "—")}</code></td>
          <td>${esc(row.group)}</td>
          <td>${esc(row.lecture)}</td>
          <td><code>${esc(row.date)}</code></td>
          <td><code>${esc(row.time)}</code></td>
          <td><code style="color:#34D399">${esc(row.confidence)}</code></td>
          <td><code>${row.sheet_synced === "نعم" ? "✓ متصل" : "محلي"}</code></td>
        </tr>
      `
      )
      .join("");
  } catch (err) {
    console.error(err);
  }
}

async function loadStatus() {
  try {
    const st = await api("/api/status");
    dom.railCountVault.textContent = st.people;
    dom.railCountLedger.textContent = st.attendance_today;

    appState.holdSeconds = st.hold_seconds || 4;
    dom.railHold.textContent = `${appState.holdSeconds}s`;
    dom.autoScanLabel.textContent = `ثبات تلقائي (${appState.holdSeconds} ث)`;

    updateGroupSelects(st.groups || appState.groups, st.current_group);
    if (st.current_lecture) dom.hudLectureSelect.value = st.current_lecture;
    updateSessionTag();

    if (st.google_sheet_connected) {
      dom.btnHudSheetPill.classList.add("connected");
      dom.hudSheetLabel.textContent = "Google Sheet متصل ✓";
      dom.railSheetState.textContent = "ON";
    } else {
      dom.btnHudSheetPill.classList.remove("connected");
      dom.hudSheetLabel.textContent = "ربط Google Sheet";
      dom.railSheetState.textContent = "OFF";
    }

    if (document.activeElement !== dom.inputSheetUrl && !dom.inputSheetUrl.value.trim() && st.google_sheet_url) {
      dom.inputSheetUrl.value = st.google_sheet_url;
    }
    if (!appState.draggingThreshold) {
      dom.rangeThreshold.value = st.threshold;
      dom.lblThreshold.textContent = Number(st.threshold).toFixed(2);
    }
    if (!appState.draggingHold) {
      dom.rangeHold.value = appState.holdSeconds;
      dom.lblHold.textContent = `${appState.holdSeconds}s`;
    }
  } catch (err) {
    console.error(err);
  }
}

// ---------------- Event Wiring ----------------
dom.hudGroupSelect.addEventListener("change", async () => {
  updateSessionTag();
  await api("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ current_group: dom.hudGroupSelect.value }),
  }).catch(console.error);
});

dom.hudLectureSelect.addEventListener("change", async () => {
  updateSessionTag();
  await api("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ current_lecture: dom.hudLectureSelect.value }),
  }).catch(console.error);
});

dom.btnTestSheet.addEventListener("click", async () => {
  const url = dom.inputSheetUrl.value.trim();
  if (!url) {
    toast("الصق رابط Web App من Google Apps Script أولاً", "err");
    return;
  }
  dom.btnTestSheet.disabled = true;
  dom.sheetDiagMsg.textContent = "جاري اختبار الاتصال بـ Google Sheets...";
  try {
    const res = await api("/api/sheets/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (res.url) dom.inputSheetUrl.value = res.url;
    dom.sheetDiagMsg.textContent = `متصل بنجاح بالملف: ${res.spreadsheet}`;
    toast(`تم ربط Google Sheet (${res.spreadsheet}) بنجاح`, "ok");
    await loadStatus();
  } catch (err) {
    dom.sheetDiagMsg.textContent = err.message;
    toast(err.message, "err");
  } finally {
    dom.btnTestSheet.disabled = false;
  }
});

dom.btnCopyScript.addEventListener("click", async () => {
  try {
    const data = await api("/api/sheets/script");
    await navigator.clipboard.writeText(data.script);
    toast("تم نسخ كود Google Apps Script — الصقه في Extensions > Apps Script", "ok");
  } catch (_) {
    toast("افتح ملف google_sheets_script.gs داخل مجلد المشروع وانسخه", "err");
  }
});

dom.btnSyncLedgerSheet.addEventListener("click", async () => {
  dom.btnSyncLedgerSheet.disabled = true;
  try {
    const res = await api("/api/sheets/sync-all", { method: "POST" });
    toast(`تمت المزامنة مع Google Sheet (أضيف ${res.added ?? 0} سجل)`, "ok");
    await loadLedger();
  } catch (err) {
    toast(err.message, "err");
  } finally {
    dom.btnSyncLedgerSheet.disabled = false;
  }
});

dom.btnSaveGroups.addEventListener("click", async () => {
  const groups = [dom.inGroup1.value.trim(), dom.inGroup2.value.trim(), dom.inGroup3.value.trim()].filter(Boolean);
  if (!groups.length) return;
  try {
    await api("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groups }),
    });
    toast("تم حفظ أسماء المجموعات بنجاح", "ok");
    await loadStatus();
  } catch (err) {
    toast(err.message, "err");
  }
});

dom.btnFlipFeed.addEventListener("click", () => {
  appState.flipped = !appState.flipped;
  dom.video.classList.toggle("flipped", appState.flipped);
  dom.canvas.classList.toggle("flipped", appState.flipped);
});

dom.btnReconnectCam.addEventListener("click", () => initCamera());

dom.ledgerSearch.addEventListener("input", loadLedger);
dom.ledgerGroupFilter.addEventListener("change", loadLedger);

dom.btnWipeLedger.addEventListener("click", async () => {
  if (!confirm("هل تريد مسح سجل الحضور بالكامل؟")) return;
  try {
    await api("/api/attendance", { method: "DELETE" });
    toast("تم مسح سجل الحضور", "info");
    await syncAll();
  } catch (err) {
    toast(err.message, "err");
  }
});

dom.rangeHold.addEventListener("pointerdown", () => { appState.draggingHold = true; });
dom.rangeHold.addEventListener("input", () => {
  appState.draggingHold = true;
  dom.lblHold.textContent = `${dom.rangeHold.value}s`;
});
dom.rangeHold.addEventListener("change", async () => {
  appState.draggingHold = false;
  try {
    await api("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hold_seconds: parseInt(dom.rangeHold.value, 10) }),
    });
    await loadStatus();
  } catch (err) {
    toast(err.message, "err");
  }
});

dom.rangeThreshold.addEventListener("pointerdown", () => { appState.draggingThreshold = true; });
dom.rangeThreshold.addEventListener("input", () => {
  appState.draggingThreshold = true;
  dom.lblThreshold.textContent = Number(dom.rangeThreshold.value).toFixed(2);
});
dom.rangeThreshold.addEventListener("change", async () => {
  appState.draggingThreshold = false;
  try {
    await api("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threshold: parseFloat(dom.rangeThreshold.value) }),
    });
    await loadStatus();
  } catch (err) {
    toast(err.message, "err");
  }
});

function esc(str) {
  return String(str || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

syncAll();
initCamera();
