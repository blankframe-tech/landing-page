import {
  PLACEMENT_DEF,
  computeCoverCrop,
  estimateMouthOpenFallback,
  getBlendshapeScore,
  placeForeheadCard,
} from "./placement.js";

const $ = (id) => document.getElementById(id);

const MP_BASE = "./vendor/mediapipe/0.10.21/";
const MP_WASM = `${MP_BASE}wasm`;
const MP_MODEL = `${MP_BASE}face_landmarker.task`;

// Theme toggle (syncs with BlankFrame tokens.css)
(function initTheme() {
  const root = document.documentElement;
  const buttons = document.querySelectorAll("[data-set-theme]");
  function apply(theme) {
    theme ? root.setAttribute("data-theme", theme) : root.removeAttribute("data-theme");
    buttons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.setTheme === theme)));
    try {
      theme ? localStorage.setItem("bf-theme", theme) : localStorage.removeItem("bf-theme");
    } catch {}
  }
  let saved = "";
  try { saved = localStorage.getItem("bf-theme") || ""; } catch {}
  apply(saved);
  buttons.forEach((b) => b.addEventListener("click", () => apply(b.dataset.setTheme)));
  $("year").textContent = String(new Date().getFullYear());
})();

// Service worker caches only self-hosted MediaPipe assets under vendor/mediapipe/0.10.21/
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

// In-app browser escape banner (FB / IG / Messenger often block getUserMedia)
(function initInAppBanner() {
  if (/FBAN|FBAV|FB_IAB|Instagram|Messenger/i.test(navigator.userAgent)) {
    $("inapp").hidden = false;
    if (/Android/i.test(navigator.userAgent)) {
      const openChrome = $("open-chrome");
      openChrome.hidden = false;
      openChrome.href = `intent://${location.host}${location.pathname}${location.search}#Intent;scheme=https;package=com.android.chrome;end`;
    } else {
      $("ios-hint").hidden = false;
    }
  }
  $("copy-link").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      setStatus("Link copied — open it in Chrome or Safari.");
    } catch {
      window.prompt("Copy this link:", location.href);
    }
  });
})();

const cv = $("stage");
const ctx = cv.getContext("2d");
const vid = $("cam");

const state = {
  packId: new URLSearchParams(location.search).get("pack") || "bd-soul-bike",
  pack: null,
  headerImg: null,
  cardImgs: new Map(),
  mode: "gate", // "gate" | "camera" | "demo"
  faceLandmarker: null,
  spinState: "idle", // "idle" | "spinning" | "locked"
  spinStartAt: 0,
  spinLastTickAt: 0,
  spinStep: 0,
  spinInterval: 55,
  targetIndex: 0,
  currentIndex: 0,
  revealAt: 0,
  cooldownUntil: 0,
  mouthWasOpen: false,
  blinkWasClosed: false,
  smooth: null,
  tune: { ...PLACEMENT_DEF },
  audioCtx: null,
  sfx: { tick: null, reveal: null },
  recorder: null,
  recordTimer: null,
  firstFaceMs: 0,
  fpsCount: 0,
  fpsWindowStart: 0,
  lastVideoTime: -1,
};

try {
  const savedTune = JSON.parse(localStorage.getItem("bf-ar-tune-v1") || "{}");
  if (typeof savedTune.offsetUp === "number") state.tune.offsetUp = savedTune.offsetUp;
  if (typeof savedTune.scale === "number") state.tune.scale = savedTune.scale;
} catch {}

$("tune-offset").value = String(state.tune.offsetUp);
$("tune-scale").value = String(state.tune.scale);

function saveTune() {
  try {
    localStorage.setItem("bf-ar-tune-v1", JSON.stringify({
      offsetUp: state.tune.offsetUp,
      scale: state.tune.scale,
    }));
  } catch {}
}

$("tune-offset").addEventListener("input", (e) => {
  state.tune.offsetUp = parseFloat(e.target.value);
  saveTune();
});
$("tune-scale").addEventListener("input", (e) => {
  state.tune.scale = parseFloat(e.target.value);
  saveTune();
});
$("tune-reset").addEventListener("click", () => {
  state.tune = { ...PLACEMENT_DEF };
  $("tune-offset").value = String(state.tune.offsetUp);
  $("tune-scale").value = String(state.tune.scale);
  saveTune();
});

function setStatus(text) {
  $("status-text").textContent = text;
}

function loadImg(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function unlockAudio() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  if (!state.audioCtx) state.audioCtx = new AudioCtx();
  if (state.audioCtx.state === "suspended") {
    state.audioCtx.resume().catch(() => {});
  }
}

async function preloadAudio(packBase) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  const tmpCtx = state.audioCtx || new AudioCtx();
  state.audioCtx = tmpCtx;
  for (const [key, file] of [["tick", "sfx/tick.wav"], ["reveal", "sfx/reveal.wav"]]) {
    try {
      const res = await fetch(`${packBase}/${file}`);
      if (!res.ok) continue;
      const arr = await res.arrayBuffer();
      state.sfx[key] = await tmpCtx.decodeAudioData(arr);
    } catch {}
  }
}

function playSfx(kind) {
  if (!$("trig-sound").checked || !state.audioCtx) return;
  const ac = state.audioCtx;
  if (ac.state === "suspended") ac.resume().catch(() => {});
  const buf = state.sfx[kind];
  if (buf) {
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(ac.destination);
    src.start();
    return;
  }
  // Synthesized fallback if WAV wasn't decoded yet
  const osc = ac.createOscillator();
  const gain = ac.createGain();
  const now = ac.currentTime;
  osc.frequency.setValueAtTime(kind === "reveal" ? 880 : 720, now);
  gain.gain.setValueAtTime(0.12, now);
  gain.gain.exponentialRampToValueAtTime(0.001, now + (kind === "reveal" ? 0.28 : 0.04));
  osc.connect(gain);
  gain.connect(ac.destination);
  osc.start(now);
  osc.stop(now + (kind === "reveal" ? 0.3 : 0.05));
}

async function loadPack(packId) {
  let packs = [];
  try {
    const idxRes = await fetch("./packs/index.json");
    if (idxRes.ok) packs = await idxRes.json();
  } catch {}

  const validId = packs.some((p) => p.id === packId) ? packId : (packs[0]?.id || "bd-soul-bike");
  state.packId = validId;
  const packBase = `./packs/${validId}`;
  const res = await fetch(`${packBase}/manifest.json`);
  if (!res.ok) throw new Error(`Failed to load pack ${validId}`);
  const pack = await res.json();
  state.pack = pack;

  if (packs.length > 1) {
    const sel = $("pack-select");
    sel.hidden = false;
    sel.replaceChildren(...packs.map((p) => {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.shortTitle || p.title;
      opt.selected = p.id === validId;
      return opt;
    }));
    sel.onchange = () => {
      const url = new URL(location.href);
      url.searchParams.set("pack", sel.value);
      location.href = url.toString();
    };
  }

  $("pack-brand").textContent = `${pack.brand || "BlankFrame"} · WebAR`;
  $("pack-sub").textContent = pack.subtitle;
  $("bike-count").textContent = String(pack.items.length);

  // Preload header + all card PNGs cleanly
  const [headerImg, ...loadedCards] = await Promise.all([
    loadImg(`${packBase}/${pack.headerAsset}`),
    ...pack.items.map((item) => loadImg(`${packBase}/${item.file}`).then((img) => [item.id, img])),
  ]);
  state.headerImg = headerImg;
  state.cardImgs = new Map(loadedCards);

  populateGarageAndCredits(pack, packBase);
  preloadAudio(packBase);
}

function populateGarageAndCredits(pack, packBase) {
  const grid = $("garage-grid");
  const attrList = $("attr-list");
  grid.replaceChildren();
  attrList.replaceChildren();

  for (let i = 0; i < pack.items.length; i++) {
    const item = pack.items[i];
    const li = document.createElement("li");
    li.className = "garage-item";

    const img = document.createElement("img");
    img.src = `${packBase}/${item.file}`;
    img.alt = item.name;
    img.loading = "lazy";
    img.width = 256;
    img.height = 256;

    const h3 = document.createElement("h3");
    h3.textContent = item.name;

    const p = document.createElement("p");
    p.textContent = item.roast;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Wear This Card";
    btn.addEventListener("click", () => {
      $("garage-dialog").close();
      if (state.mode === "gate") startDemoMode();
      lockOntoIndex(i);
    });

    li.append(img, h3, p, btn);
    grid.append(li);

    if (item.imageAttribution) {
      const aLi = document.createElement("li");
      const aLink = document.createElement("a");
      aLink.href = item.imageAttribution.sourcePage;
      aLink.target = "_blank";
      aLink.rel = "noopener";
      aLink.textContent = `${item.name} photo`;
      aLi.append(
        aLink,
        ` by ${item.imageAttribution.author} (${item.imageAttribution.license})`
      );
      attrList.append(aLi);
    }
  }
}

function updateResultPanel(item) {
  const packBase = `./packs/${state.packId}`;
  $("result-empty").hidden = true;
  $("result-body").hidden = false;
  $("res-img").src = `${packBase}/${item.file}`;
  $("res-img").alt = item.name;
  $("res-badge").textContent = item.badge;
  $("res-name").textContent = item.name;
  $("res-specs").textContent = item.metaLabel || "";
  $("res-roast").textContent = item.roast;

  const suggestBtn = $("res-suggest");
  if (item.suggestBikeId) {
    suggestBtn.href = `https://suggest.bike/bikes/${item.suggestBikeId}/`;
    suggestBtn.hidden = false;
  } else {
    suggestBtn.hidden = true;
  }
}

function startSpin(source = "tap") {
  if (!state.pack || state.mode === "gate") return;
  if (state.spinState === "spinning") return;
  unlockAudio();

  const count = state.pack.items.length;
  let nextTarget = Math.floor(Math.random() * count);
  if (count > 1 && nextTarget === state.targetIndex) {
    nextTarget = (nextTarget + 1 + Math.floor(Math.random() * (count - 1))) % count;
  }

  state.spinState = "spinning";
  state.spinStartAt = performance.now();
  state.spinLastTickAt = state.spinStartAt;
  state.spinInterval = 52;
  state.spinStep = 0;
  state.targetIndex = nextTarget;
  state.currentIndex = (nextTarget + 7) % count;

  $("btn-spin").disabled = true;
  setStatus(`Spinning (${source})...`);
  playSfx("tick");
}

function lockOntoIndex(index) {
  if (!state.pack) return;
  state.spinState = "locked";
  state.targetIndex = index;
  state.currentIndex = index;
  state.revealAt = performance.now();
  state.cooldownUntil = state.revealAt + 1200;

  const item = state.pack.items[index];
  $("btn-spin").disabled = false;
  setStatus(`You got: ${item.name}!`);
  updateResultPanel(item);
  playSfx("reveal");
}

function stepSpin(now) {
  if (state.spinState !== "spinning" || !state.pack) return;
  const duration = state.pack.spin?.durationMs || 2600;
  const elapsed = now - state.spinStartAt;
  const progress = Math.min(1, elapsed / duration);

  if (progress >= 1) {
    lockOntoIndex(state.targetIndex);
    return;
  }

  // Decelerate tick interval from 52ms -> 240ms smoothly
  const interval = 52 + Math.pow(progress, 2.2) * 195;
  if (now - state.spinLastTickAt >= interval) {
    state.spinLastTickAt = now;
    state.spinStep++;
    const count = state.pack.items.length;
    if (progress > 0.88) {
      state.currentIndex = (state.targetIndex - 1 + count) % count;
    } else {
      state.currentIndex = (state.currentIndex + 1) % count;
    }
    playSfx("tick");
  }
}

function emaSmooth(target) {
  const a = 0.34;
  if (!state.smooth) {
    state.smooth = { ...target };
    return state.smooth;
  }
  state.smooth = {
    x: state.smooth.x + a * (target.x - state.smooth.x),
    y: state.smooth.y + a * (target.y - state.smooth.y),
    cardW: state.smooth.cardW + a * (target.cardW - state.smooth.cardW),
    roll: state.smooth.roll + 0.28 * (target.roll - state.smooth.roll),
  };
  return state.smooth;
}

function drawRoundedShadowImage(img, cx, cy, w, h, roll, opts = {}) {
  if (!img) return;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(roll);
  if (opts.scale && opts.scale !== 1) ctx.scale(opts.scale, opts.scale);

  ctx.shadowColor = opts.glowColor || "rgba(0, 0, 0, 0.52)";
  ctx.shadowBlur = opts.glowBlur || 24;
  ctx.shadowOffsetY = 10;
  ctx.drawImage(img, -w / 2, -h / 2, w, h);
  ctx.restore();
}

function drawCardAtAnchor(anchor, now) {
  if (!state.pack) return;

  if (state.spinState === "idle") {
    const bob = Math.sin(now * 0.004) * 5;
    const hw = anchor.cardW * 1.06;
    const hh = state.headerImg
      ? hw * (state.headerImg.naturalHeight / state.headerImg.naturalWidth)
      : hw * 0.35;
    drawRoundedShadowImage(state.headerImg, anchor.x, anchor.y + bob, hw, hh, anchor.roll);
    return;
  }

  const item = state.pack.items[state.currentIndex];
  const img = state.cardImgs.get(item.id);
  let pop = 1;
  let glowColor = "rgba(0, 0, 0, 0.55)";
  let glowBlur = 24;

  if (state.spinState === "locked") {
    const dt = Math.min(1, (now - state.revealAt) / 360);
    // Quick elastic settle on reveal
    pop = dt < 1 ? 1 + Math.sin(dt * Math.PI) * 0.12 : 1;
    glowColor = item.accent || "#F97316";
    glowBlur = 32;
  }

  drawRoundedShadowImage(img, anchor.x, anchor.y, anchor.cardW, anchor.cardW, anchor.roll, {
    scale: pop,
    glowColor,
    glowBlur,
  });
}

function drawDemoBackdrop(now) {
  const W = cv.width;
  const H = cv.height;
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, "#121C33");
  grad.addColorStop(0.55, "#0B1120");
  grad.addColorStop(1, "#060911");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  // Subtle studio grid
  ctx.strokeStyle = "rgba(148, 163, 184, 0.08)";
  ctx.lineWidth = 1;
  for (let x = 60; x < W; x += 60) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
  }
  for (let y = 60; y < H; y += 60) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }

  // Stylized rider silhouette so the forehead card anchor reads visually
  const swayX = Math.sin(now * 0.0014) * 10;
  const swayY = Math.cos(now * 0.002) * 5;
  const cx = W / 2 + swayX;
  const headY = H * 0.63 + swayY;

  ctx.save();
  ctx.fillStyle = "#1E293B";
  ctx.strokeStyle = "rgba(248, 250, 252, 0.16)";
  ctx.lineWidth = 2;
  // Shoulders
  ctx.beginPath();
  ctx.ellipse(cx, headY + 215, 190, 115, 0, Math.PI, 0, false);
  ctx.lineTo(cx + 190, H);
  ctx.lineTo(cx - 190, H);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Head / Helmet silhouette
  ctx.beginPath();
  ctx.ellipse(cx, headY, 88, 108, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Visor line
  ctx.strokeStyle = "rgba(56, 189, 248, 0.45)";
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(cx, headY - 8, 62, Math.PI * 1.12, Math.PI * 1.88);
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = "rgba(203, 213, 225, 0.72)";
  ctx.font = "600 16px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("STUDIO DEMO MODE · TAP TO SPIN", W / 2, 34);

  return {
    x: cx,
    y: H * 0.30 + swayY,
    cardW: 368,
    roll: Math.sin(now * 0.0014) * 0.03,
  };
}

function drawWatermark() {
  ctx.save();
  ctx.fillStyle = "rgba(248, 250, 252, 0.72)";
  ctx.font = "600 15px Inter, system-ui, sans-serif";
  ctx.textAlign = "right";
  ctx.shadowColor = "rgba(0,0,0,0.8)";
  ctx.shadowBlur = 6;
  ctx.fillText("blankframe.tech/ar/filter", cv.width - 18, cv.height - 16);
  ctx.restore();
}

function updateMeters(mouthScore, blinkScore) {
  const mPct = Math.round(mouthScore * 100);
  const bPct = Math.round(blinkScore * 100);
  $("meter-mouth").style.setProperty("--val", `${mPct}%`);
  $("val-mouth").textContent = `${mPct}%`;
  $("meter-blink").style.setProperty("--val", `${bPct}%`);
  $("val-blink").textContent = `${bPct}%`;
}

function handleBlendshapes(landmarks, blendshapes, now) {
  const cats = blendshapes?.[0]?.categories;
  const mouthScore = cats ? getBlendshapeScore(cats, "jawOpen") : estimateMouthOpenFallback(landmarks);
  const blinkScore = cats
    ? Math.max(getBlendshapeScore(cats, "eyeBlinkLeft"), getBlendshapeScore(cats, "eyeBlinkRight"))
    : 0;
  updateMeters(mouthScore, blinkScore);

  if (state.spinState === "spinning" || now < state.cooldownUntil) {
    state.mouthWasOpen = mouthScore > 0.35;
    state.blinkWasClosed = blinkScore > 0.45;
    return;
  }

  const mouthThreshold = state.pack?.triggers?.mouthOpen?.threshold ?? 0.42;
  const blinkThreshold = state.pack?.triggers?.blink?.threshold ?? 0.55;

  if ($("trig-mouth").checked) {
    if (mouthScore >= mouthThreshold && !state.mouthWasOpen) {
      state.mouthWasOpen = true;
      startSpin("mouth open");
      return;
    }
    if (mouthScore < mouthThreshold * 0.65) state.mouthWasOpen = false;
  }

  if ($("trig-blink").checked) {
    if (blinkScore >= blinkThreshold && !state.blinkWasClosed) {
      state.blinkWasClosed = true;
      startSpin("blink");
      return;
    }
    if (blinkScore < blinkThreshold * 0.55) state.blinkWasClosed = false;
  }
}

function startRenderLoop() {
  const tStart = performance.now();
  state.fpsWindowStart = tStart;
  state.fpsCount = 0;

  function tick(now) {
    stepSpin(now);

    if (state.mode === "demo") {
      const anchor = drawDemoBackdrop(now);
      drawCardAtAnchor(anchor, now);
      drawWatermark();
      $("perf-text").textContent = "Demo mode";
    } else if (state.mode === "camera" && vid.readyState >= 2) {
      const vw = vid.videoWidth || 640;
      const vh = vid.videoHeight || 480;
      const crop = computeCoverCrop(vw, vh, cv.width, cv.height);

      // Draw mirrored selfie video without stretching
      ctx.save();
      ctx.scale(-1, 1);
      ctx.drawImage(vid, crop.sx, crop.sy, crop.sw, crop.sh, -cv.width, 0, cv.width, cv.height);
      ctx.restore();

      if (state.faceLandmarker && vid.currentTime !== state.lastVideoTime) {
        state.lastVideoTime = vid.currentTime;
        const result = state.faceLandmarker.detectForVideo(vid, now);
        const lm = result.faceLandmarks?.[0];
        if (lm) {
          if (!state.firstFaceMs) {
            state.firstFaceMs = now - tStart;
            setStatus("Face locked — open mouth, blink, or tap to spin!");
          }
          const raw = placeForeheadCard(lm, crop, vw, vh, cv.width, cv.height, state.tune);
          state.lastAnchor = emaSmooth(raw);
          handleBlendshapes(lm, result.faceBlendshapes, now);
        } else {
          state.smooth = null;
          state.lastAnchor = null;
          updateMeters(0, 0);
        }
      }

      if (state.lastAnchor) {
        drawCardAtAnchor(state.lastAnchor, now);
      } else {
        // Fallback floating prompt while waiting for face detection
        drawCardAtAnchor({ x: cv.width / 2, y: cv.height * 0.23, cardW: 320, roll: 0 }, now);
      }
      drawWatermark();

      state.fpsCount++;
      if (now - state.fpsWindowStart >= 1000) {
        const fps = Math.round((state.fpsCount * 1000) / (now - state.fpsWindowStart));
        $("perf-text").textContent = `${fps} fps`;
        state.fpsCount = 0;
        state.fpsWindowStart = now;
      }
    }

    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
}

function enableStageControls() {
  $("gate").hidden = true;
  $("btn-spin").disabled = false;
  $("btn-snap").disabled = false;
  $("btn-record").disabled = !("MediaRecorder" in window && typeof cv.captureStream === "function");
}

function startDemoMode() {
  unlockAudio();
  const alreadyRunning = state.mode !== "gate";
  state.mode = "demo";
  enableStageControls();
  setStatus("Studio demo ready — tap Spin Oracle or tap the stage!");
  if (!alreadyRunning) startRenderLoop();
}

async function startCameraMode() {
  unlockAudio();
  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus("Camera requires HTTPS or a supported browser. Switching to Demo Mode.");
    return startDemoMode();
  }
  const alreadyRunning = state.mode !== "gate";
  setStatus("Starting front camera...");
  try {
    vid.srcObject = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 720 }, height: { ideal: 960 } },
      audio: false,
    });
    await vid.play();
  } catch (err) {
    const msg = err.name === "NotAllowedError"
      ? "Camera permission denied — allow access or use Demo Mode."
      : `Could not open camera (${err.name}).`;
    setStatus(msg);
    return;
  }

  setStatus("Loading on-device face model...");
  try {
    const { FaceLandmarker, FilesetResolver } = await import(`${MP_BASE}vision_bundle.mjs`);
    const resolver = await FilesetResolver.forVisionTasks(MP_WASM);
    state.faceLandmarker = await FaceLandmarker.createFromOptions(resolver, {
      baseOptions: { modelAssetPath: MP_MODEL },
      runningMode: "VIDEO",
      numFaces: 1,
      outputFaceBlendshapes: true,
    });
  } catch (err) {
    setStatus(`Face model failed to load (${err.message}). Using Demo Mode.`);
    return startDemoMode();
  }

  state.mode = "camera";
  enableStageControls();
  setStatus("Look at the camera — open mouth or tap to spin!");
  if (!alreadyRunning) startRenderLoop();
}

async function savePhoto() {
  cv.toBlob(async (blob) => {
    if (!blob) return;
    const filename = `${state.packId}-soul-bike.png`;
    const file = new File([blob], filename, { type: "image/png" });
    try {
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: state.pack?.title || "BD Soul Bike" });
        return;
      }
    } catch (e) {
      if (e.name === "AbortError") return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus("Saved PNG snapshot.");
  }, "image/png");
}

function toggleClipRecording() {
  const btn = $("btn-record");
  if (state.recorder && state.recorder.state === "recording") {
    clearTimeout(state.recordTimer);
    state.recorder.stop();
    return;
  }

  const stream = cv.captureStream(30);
  const mimeTypes = ["video/mp4", "video/webm;codecs=vp9", "video/webm"];
  const mimeType = mimeTypes.find((m) => MediaRecorder.isTypeSupported(m)) || "";
  const chunks = [];

  const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  state.recorder = rec;
  rec.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
  rec.onstop = async () => {
    btn.classList.remove("recording");
    btn.textContent = "Record 5s Clip";
    const type = rec.mimeType || "video/webm";
    const ext = type.includes("mp4") ? "mp4" : "webm";
    const blob = new Blob(chunks, { type });
    const filename = `${state.packId}-clip.${ext}`;
    const file = new File([blob], filename, { type });
    try {
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: state.pack?.title || "BD Soul Bike" });
        return;
      }
    } catch (e) {
      if (e.name === "AbortError") return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    setStatus(`Saved ${ext.toUpperCase()} clip.`);
  };

  rec.start(200);
  btn.classList.add("recording");
  btn.textContent = "Stop Recording";
  if (state.spinState !== "spinning") startSpin("record");
  state.recordTimer = setTimeout(() => {
    if (rec.state === "recording") rec.stop();
  }, 4800);
}

// Wire controls
$("btn-start-cam").addEventListener("click", startCameraMode);
$("btn-demo-mode").addEventListener("click", startDemoMode);
$("btn-spin").addEventListener("click", () => startSpin("button"));
$("btn-respin").addEventListener("click", () => startSpin("button"));
$("btn-snap").addEventListener("click", savePhoto);
$("btn-record").addEventListener("click", toggleClipRecording);
cv.addEventListener("click", () => {
  if (state.mode !== "gate") startSpin("tap");
});
window.addEventListener("keydown", (e) => {
  if (e.code === "Space" && state.mode !== "gate" && document.activeElement?.tagName !== "BUTTON") {
    e.preventDefault();
    startSpin("space");
  }
});

$("open-garage").addEventListener("click", () => $("garage-dialog").showModal());
$("open-privacy").addEventListener("click", () => $("privacy-dialog").showModal());

loadPack(state.packId).catch((err) => {
  setStatus(`Could not load filter pack: ${err.message}`);
});
