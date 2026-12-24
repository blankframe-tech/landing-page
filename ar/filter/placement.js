// Forehead card anchor math from MediaPipe FaceLandmarker landmarks (selfie mirrored + cover-cropped).

export const PLACEMENT_DEF = {
  offsetUp: 0.84,
  scale: 1.52,
  minCardRatio: 0.32,
  maxCardRatio: 0.64,
};

export function computeCoverCrop(srcW, srcH, dstW, dstH) {
  if (!srcW || !srcH || !dstW || !dstH) {
    return { sx: 0, sy: 0, sw: dstW || 1, sh: dstH || 1 };
  }
  const srcAspect = srcW / srcH;
  const dstAspect = dstW / dstH;
  if (srcAspect > dstAspect) {
    const sw = srcH * dstAspect;
    return { sx: (srcW - sw) / 2, sy: 0, sw, sh: srcH };
  }
  const sh = srcW / dstAspect;
  return { sx: 0, sy: (srcH - sh) / 2, sw: srcW, sh };
}

export function mapLandmark(pt, crop, srcW, srcH, dstW, dstH, mirror = true) {
  const px = pt.x * srcW;
  const py = pt.y * srcH;
  const nx = (px - crop.sx) / crop.sw;
  const ny = (py - crop.sy) / crop.sh;
  return {
    x: (mirror ? 1 - nx : nx) * dstW,
    y: ny * dstH,
    z: (pt.z * srcW / crop.sw) * dstW,
  };
}

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const mul = (a, k) => ({ x: a.x * k, y: a.y * k, z: a.z * k });
const unit = (a) => {
  const m = Math.hypot(a.x, a.y, a.z) || 1;
  return mul(a, 1 / m);
};

export function placeForeheadCard(landmarks, crop, srcW, srcH, dstW, dstH, opts = PLACEMENT_DEF) {
  const P = (i) => mapLandmark(landmarks[i], crop, srcW, srcH, dstW, dstH, true);
  const across = sub(P(454), P(234));
  const F = Math.hypot(across.x, across.y, across.z) || dstW * 0.35;
  const u = mul(across, 1 / F);
  const h = sub(P(152), P(10));
  const v = unit(sub(h, mul(u, dot(h, u))));

  const forehead = P(10);
  const cardW = Math.min(dstW * opts.maxCardRatio, Math.max(dstW * opts.minCardRatio, F * opts.scale));
  const rawX = forehead.x - v.x * F * opts.offsetUp;
  const rawY = forehead.y - v.y * F * opts.offsetUp;

  const padX = cardW * 0.52;
  const padTop = cardW * 0.52;
  const x = Math.min(dstW - padX, Math.max(padX, rawX));
  const y = Math.min(dstH * 0.72, Math.max(padTop, rawY));

  const rawRoll = Math.atan2(-u.y, -u.x);
  const roll = Math.max(-0.45, Math.min(0.45, rawRoll));

  return { x, y, cardW, roll, F };
}

export function getBlendshapeScore(categories, name) {
  if (!categories) return 0;
  for (let i = 0; i < categories.length; i++) {
    if (categories[i].categoryName === name) return categories[i].score || 0;
  }
  return 0;
}

export function estimateMouthOpenFallback(landmarks) {
  const upper = landmarks[13];
  const lower = landmarks[14];
  const forehead = landmarks[10];
  const chin = landmarks[152];
  if (!upper || !lower || !forehead || !chin) return 0;
  const faceH = Math.hypot(chin.x - forehead.x, chin.y - forehead.y) || 1;
  const lipGap = Math.hypot(lower.x - upper.x, lower.y - upper.y);
  return Math.min(1, (lipGap / faceH) * 5.2);
}
