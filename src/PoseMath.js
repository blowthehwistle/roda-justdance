// Pose math utilities: normalization, comparison, and skeleton drawing

// MoveNet keypoint indices
export const KP = {
  NOSE: 0, LEFT_EYE: 1, RIGHT_EYE: 2, LEFT_EAR: 3, RIGHT_EAR: 4,
  LEFT_SHOULDER: 5, RIGHT_SHOULDER: 6,
  LEFT_ELBOW: 7, RIGHT_ELBOW: 8,
  LEFT_WRIST: 9, RIGHT_WRIST: 10,
  LEFT_HIP: 11, RIGHT_HIP: 12,
  LEFT_KNEE: 13, RIGHT_KNEE: 14,
  LEFT_ANKLE: 15, RIGHT_ANKLE: 16,
};

const SKELETON_CONNECTIONS = [
  [KP.NOSE, KP.LEFT_EYE], [KP.NOSE, KP.RIGHT_EYE],
  [KP.LEFT_EYE, KP.LEFT_EAR], [KP.RIGHT_EYE, KP.RIGHT_EAR],
  [KP.LEFT_SHOULDER, KP.RIGHT_SHOULDER],
  [KP.LEFT_SHOULDER, KP.LEFT_ELBOW], [KP.LEFT_ELBOW, KP.LEFT_WRIST],
  [KP.RIGHT_SHOULDER, KP.RIGHT_ELBOW], [KP.RIGHT_ELBOW, KP.RIGHT_WRIST],
  [KP.LEFT_SHOULDER, KP.LEFT_HIP], [KP.RIGHT_SHOULDER, KP.RIGHT_HIP],
  [KP.LEFT_HIP, KP.RIGHT_HIP],
  [KP.LEFT_HIP, KP.LEFT_KNEE], [KP.LEFT_KNEE, KP.LEFT_ANKLE],
  [KP.RIGHT_HIP, KP.RIGHT_KNEE], [KP.RIGHT_KNEE, KP.RIGHT_ANKLE],
];

function vec2angle(ax, ay, bx, by) {
  const dot = ax * bx + ay * by;
  const mag = Math.sqrt(ax * ax + ay * ay) * Math.sqrt(bx * bx + by * by);
  if (mag < 1e-6) return 0;
  return Math.acos(Math.max(-1, Math.min(1, dot / mag))) * 180 / Math.PI;
}

// Extract limb direction vectors from raw keypoints.
// Only includes a limb if both its keypoints have sufficient confidence.
// Falls back to shoulder-span scale if hips are not visible.
function extractLimbs(kps) {
  if (!kps || kps.length < 17) return null;

  const ok = (i, threshold = 0.25) => {
    const kp = kps[i];
    return (kp && kp.score >= threshold) ? kp : null;
  };

  const lS = ok(KP.LEFT_SHOULDER);
  const rS = ok(KP.RIGHT_SHOULDER);
  if (!lS || !rS) return null; // 어깨가 없으면 아무것도 못함

  const lH = ok(KP.LEFT_HIP);
  const rH = ok(KP.RIGHT_HIP);
  const lW = ok(KP.LEFT_WRIST, 0.2);
  const rW = ok(KP.RIGHT_WRIST, 0.2);
  const lA = ok(KP.LEFT_ANKLE, 0.2);
  const rA = ok(KP.RIGHT_ANKLE, 0.2);

  // 스케일: 엉덩이 있으면 몸통 높이 기준, 없으면 어깨 너비 기준
  const shoulderSpan = Math.abs(rS.x - lS.x);
  let scale;
  if (lH && rH) {
    const torsoH = Math.abs((lS.y + rS.y) / 2 - (lH.y + rH.y) / 2);
    scale = Math.max(shoulderSpan, torsoH * 1.5, 20);
  } else {
    scale = Math.max(shoulderSpan, 20);
  }

  // vec2angle은 방향만 비교(크기 무관)하므로 scale 차이는 채점에 영향 없음
  const dir = (to, from) => ({ x: (to.x - from.x) / scale, y: (to.y - from.y) / scale });

  const limbs = {};
  if (lW) limbs.leftArm  = dir(lW, lS);
  if (rW) limbs.rightArm = dir(rW, rS);
  if (lH && lA) limbs.leftLeg  = dir(lA, lH);
  if (rH && rA) limbs.rightLeg = dir(rA, rH);
  if (lH && rH) {
    const sMid = { x: (lS.x + rS.x) / 2, y: (lS.y + rS.y) / 2 };
    const hMid = { x: (lH.x + rH.x) / 2, y: (lH.y + rH.y) / 2 };
    limbs.torso = dir(sMid, hMid);
  }
  return limbs;
}

// Compare two raw keypoint arrays, returns { score: 0-1, label, parts }
// 보이는 부위만 채점 — 상반신만 있어도 상반신 기준으로 점수 계산
export function comparePoses(refKps, playerKps) {
  const ref    = extractLimbs(refKps);
  const player = extractLimbs(playerKps);
  if (!ref || !player) return { score: 0, label: 'MISS', parts: {} };

  const parts = {};
  let total = 0, count = 0;

  for (const name of ['leftArm', 'rightArm', 'leftLeg', 'rightLeg', 'torso']) {
    const r = ref[name], p = player[name];
    if (!r || !p) continue; // 어느 한쪽이 안 보이면 해당 부위 스킵
    const angle = vec2angle(r.x, r.y, p.x, p.y);
    const s = Math.max(0, 1 - angle / 90);
    parts[name] = s;
    total += s;
    count++;
  }

  if (count === 0) return { score: 0, label: 'MISS', parts: {} };

  const score = total / count; // 보이는 부위만으로 평균
  const label = score >= 0.72 ? 'PERFECT' : score >= 0.45 ? 'GOOD' : score >= 0.25 ? 'OK' : 'MISS';
  return { score, label, parts };
}

// Normalize keypoints relative to torso (kept for external use)
export function normalizeKeypoints(kps) {
  if (!kps || kps.length < 17) return null;
  const lS = kps[KP.LEFT_SHOULDER], rS = kps[KP.RIGHT_SHOULDER];
  const lH = kps[KP.LEFT_HIP],      rH = kps[KP.RIGHT_HIP];
  if (!lS || !rS) return null;
  const haHips = lH && rH && lH.score >= 0.2 && rH.score >= 0.2;
  const cx = haHips ? (lS.x + rS.x + lH.x + rH.x) / 4 : (lS.x + rS.x) / 2;
  const cy = haHips ? (lS.y + rS.y + lH.y + rH.y) / 4 : (lS.y + rS.y) / 2;
  const scale = Math.max(Math.abs(rS.x - lS.x), 20);
  return kps.map(kp => ({ x: (kp.x - cx) / scale, y: (kp.y - cy) / scale, score: kp.score, name: kp.name }));
}

// Get reference pose at a given time via linear interpolation of frames
export function getPoseAtTime(posesArray, time) {
  if (!posesArray || posesArray.length === 0) return null;
  if (time <= posesArray[0].time) return posesArray[0].keypoints;
  if (time >= posesArray[posesArray.length - 1].time) return posesArray[posesArray.length - 1].keypoints;

  let lo = 0, hi = posesArray.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (posesArray[mid].time <= time) lo = mid; else hi = mid;
  }
  // Return closer frame (no interpolation needed for stick figure display)
  const t = time - posesArray[lo].time;
  const span = posesArray[hi].time - posesArray[lo].time;
  return t / span < 0.5 ? posesArray[lo].keypoints : posesArray[hi].keypoints;
}

// Draw a human-like avatar skeleton on a canvas context
// kps: keypoints already in canvas pixel coordinates
export function drawSkeleton(ctx, kps, w, h, color = '#00e5ff', lineWidth = 3, dotRadius = 5) {
  if (!kps) return;

  const get = i => {
    const kp = kps[i];
    return (kp && (kp.score || 0) >= 0.2) ? kp : null;
  };

  const lS = get(KP.LEFT_SHOULDER), rS = get(KP.RIGHT_SHOULDER);
  const span = (lS && rS) ? Math.hypot(rS.x - lS.x, rS.y - lS.y) : 80;
  const thick = Math.max(lineWidth * 3, span * 0.13);
  const jR    = thick * 0.55;

  ctx.save();
  ctx.lineCap  = 'round';
  ctx.lineJoin = 'round';

  // ── 1. Torso fill ──
  const lH = get(KP.LEFT_HIP), rH = get(KP.RIGHT_HIP);
  if (lS && rS && lH && rH) {
    ctx.beginPath();
    ctx.moveTo(lS.x, lS.y);
    ctx.lineTo(rS.x, rS.y);
    ctx.lineTo(rH.x, rH.y);
    ctx.lineTo(lH.x, lH.y);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.28;
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  // ── 2. Thick limb tubes ──
  ctx.strokeStyle = color;
  ctx.globalAlpha = 0.92;

  const segments = [
    [KP.LEFT_SHOULDER,  KP.LEFT_ELBOW,   thick],
    [KP.LEFT_ELBOW,     KP.LEFT_WRIST,   thick * 0.85],
    [KP.RIGHT_SHOULDER, KP.RIGHT_ELBOW,  thick],
    [KP.RIGHT_ELBOW,    KP.RIGHT_WRIST,  thick * 0.85],
    [KP.LEFT_SHOULDER,  KP.RIGHT_SHOULDER, thick * 1.2],
    [KP.LEFT_HIP,       KP.RIGHT_HIP,    thick * 1.2],
    [KP.LEFT_HIP,       KP.LEFT_KNEE,    thick * 1.15],
    [KP.LEFT_KNEE,      KP.LEFT_ANKLE,   thick],
    [KP.RIGHT_HIP,      KP.RIGHT_KNEE,   thick * 1.15],
    [KP.RIGHT_KNEE,     KP.RIGHT_ANKLE,  thick],
  ];

  for (const [ai, bi, lw] of segments) {
    const a = get(ai), b = get(bi);
    if (!a || !b) continue;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }

  // spine
  if (lS && rS && lH && rH) {
    const sx = (lS.x + rS.x) / 2, sy = (lS.y + rS.y) / 2;
    const hx = (lH.x + rH.x) / 2, hy = (lH.y + rH.y) / 2;
    ctx.lineWidth = thick * 0.7;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(hx, hy);
    ctx.stroke();
  }

  // ── 3. Highlight line (3D tube effect) ──
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.globalAlpha = 1;
  ctx.lineWidth = thick * 0.22;
  for (const [ai, bi] of segments) {
    const a = get(ai), b = get(bi);
    if (!a || !b) continue;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }

  // ── 4. Joint spheres ──
  ctx.globalAlpha = 1;
  const jointIdxs = [
    KP.LEFT_SHOULDER, KP.RIGHT_SHOULDER,
    KP.LEFT_ELBOW, KP.RIGHT_ELBOW,
    KP.LEFT_WRIST, KP.RIGHT_WRIST,
    KP.LEFT_HIP, KP.RIGHT_HIP,
    KP.LEFT_KNEE, KP.RIGHT_KNEE,
    KP.LEFT_ANKLE, KP.RIGHT_ANKLE,
  ];
  ctx.fillStyle = color;
  ctx.strokeStyle = 'rgba(255,255,255,0.55)';
  ctx.lineWidth = 1.5;
  for (const idx of jointIdxs) {
    const kp = get(idx);
    if (!kp) continue;
    ctx.beginPath();
    ctx.arc(kp.x, kp.y, jR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  // ── 5. Head ──
  const nose = get(KP.NOSE);
  const lEye = get(KP.LEFT_EYE), rEye = get(KP.RIGHT_EYE);
  if (nose) {
    const headR = span * 0.3;
    // main circle
    ctx.beginPath();
    ctx.arc(nose.x, nose.y, headR, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.88;
    ctx.fill();
    ctx.globalAlpha = 1;
    // outline
    ctx.beginPath();
    ctx.arc(nose.x, nose.y, headR, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.globalAlpha = 0.5;
    ctx.stroke();
    ctx.globalAlpha = 1;
    // glowing dot eyes
    const eyeR = headR * 0.13;
    const eyeSpan = headR * 0.42;
    const eyeY = nose.y - headR * 0.15;
    const lEP = lEye ? lEye : { x: nose.x - eyeSpan, y: eyeY };
    const rEP = rEye ? rEye : { x: nose.x + eyeSpan, y: eyeY };
    for (const ep of [lEP, rEP]) {
      ctx.shadowColor = 'white'; ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.arc(ep.x, ep.y, eyeR, 0, Math.PI * 2);
      ctx.fillStyle = 'white';
      ctx.globalAlpha = 0.95;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.shadowBlur = 0;
    }
    // sheen
    ctx.beginPath();
    ctx.arc(nose.x - headR * 0.28, nose.y - headR * 0.28, headR * 0.32, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    ctx.fill();
  }

  ctx.restore();
}

// ─────────────────────────────────────────────────────────────────
// Cartoon character avatar — used for P1 / P2 player rendering
// charType: 'p1' | 'p2'
// ─────────────────────────────────────────────────────────────────
export function drawCharacter(ctx, kps, w, h, charType = 'p1') {
  if (!kps) return;

  const CHARS = {
    p1: {
      body:    '#ff4081',
      body2:   '#f48fb1',
      joint:   '#ff80ab',
      iris:    '#c2185b',
      pupil:   '#4a148c',
      cheeks:  true,
      mouth:   'happy',
      outline: '#ad1457',
    },
    p2: {
      body:    '#ff9800',
      body2:   '#ffcc80',
      joint:   '#ffd54f',
      iris:    '#e65100',
      pupil:   '#3e2723',
      cheeks:  false,
      mouth:   'smirk',
      outline: '#e65100',
    },
  };

  const c = CHARS[charType] || CHARS.p1;

  const get = i => {
    const kp = kps[i];
    return (kp && (kp.score || 0) >= 0.2) ? kp : null;
  };

  const lS = get(KP.LEFT_SHOULDER), rS = get(KP.RIGHT_SHOULDER);
  const span  = (lS && rS) ? Math.hypot(rS.x - lS.x, rS.y - lS.y) : 80;
  const thick = Math.max(10, span * 0.13);
  const jR    = thick * 0.55;

  ctx.save();
  ctx.lineCap  = 'round';
  ctx.lineJoin = 'round';

  // ── Torso fill ──
  const lH = get(KP.LEFT_HIP), rH = get(KP.RIGHT_HIP);
  if (lS && rS && lH && rH) {
    ctx.beginPath();
    ctx.moveTo(lS.x, lS.y);
    ctx.lineTo(rS.x, rS.y);
    ctx.lineTo(rH.x, rH.y);
    ctx.lineTo(lH.x, lH.y);
    ctx.closePath();
    ctx.fillStyle = c.body;
    ctx.globalAlpha = 0.32;
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  // ── Thick limb tubes ──
  ctx.strokeStyle = c.body;
  ctx.globalAlpha = 0.95;

  const segments = [
    [KP.LEFT_SHOULDER,  KP.LEFT_ELBOW,   thick],
    [KP.LEFT_ELBOW,     KP.LEFT_WRIST,   thick * 0.85],
    [KP.RIGHT_SHOULDER, KP.RIGHT_ELBOW,  thick],
    [KP.RIGHT_ELBOW,    KP.RIGHT_WRIST,  thick * 0.85],
    [KP.LEFT_SHOULDER,  KP.RIGHT_SHOULDER, thick * 1.2],
    [KP.LEFT_HIP,       KP.RIGHT_HIP,    thick * 1.2],
    [KP.LEFT_HIP,       KP.LEFT_KNEE,    thick * 1.15],
    [KP.LEFT_KNEE,      KP.LEFT_ANKLE,   thick],
    [KP.RIGHT_HIP,      KP.RIGHT_KNEE,   thick * 1.15],
    [KP.RIGHT_KNEE,     KP.RIGHT_ANKLE,  thick],
  ];

  for (const [ai, bi, lw] of segments) {
    const a = get(ai), b = get(bi);
    if (!a || !b) continue;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }

  if (lS && rS && lH && rH) {
    const sx = (lS.x + rS.x) / 2, sy = (lS.y + rS.y) / 2;
    const hx = (lH.x + rH.x) / 2, hy = (lH.y + rH.y) / 2;
    ctx.lineWidth = thick * 0.7;
    ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(hx, hy); ctx.stroke();
  }

  // highlight
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.lineWidth = thick * 0.22;
  for (const [ai, bi] of segments) {
    const a = get(ai), b = get(bi);
    if (!a || !b) continue;
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  }

  ctx.globalAlpha = 1;

  // ── Joint spheres ──
  ctx.fillStyle = c.joint;
  ctx.strokeStyle = 'rgba(255,255,255,0.6)';
  ctx.lineWidth = 1.5;
  const jointIdxs = [
    KP.LEFT_SHOULDER, KP.RIGHT_SHOULDER,
    KP.LEFT_ELBOW, KP.RIGHT_ELBOW, KP.LEFT_WRIST, KP.RIGHT_WRIST,
    KP.LEFT_HIP, KP.RIGHT_HIP,
    KP.LEFT_KNEE, KP.RIGHT_KNEE, KP.LEFT_ANKLE, KP.RIGHT_ANKLE,
  ];
  for (const idx of jointIdxs) {
    const kp = get(idx);
    if (!kp) continue;
    ctx.beginPath();
    ctx.arc(kp.x, kp.y, jR, 0, Math.PI * 2);
    ctx.fill(); ctx.stroke();
  }

  // ── Cartoon Face ──
  const nose = get(KP.NOSE);
  const lEyeKp = get(KP.LEFT_EYE), rEyeKp = get(KP.RIGHT_EYE);

  if (nose) {
    const headR  = span * 0.32;
    const eyeR   = headR * 0.27;
    const eyeSpan = headR * 0.48;
    const eyeY   = nose.y - headR * 0.13;
    const lEP = lEyeKp || { x: nose.x - eyeSpan, y: eyeY };
    const rEP = rEyeKp || { x: nose.x + eyeSpan, y: eyeY };

    // head circle
    ctx.beginPath();
    ctx.arc(nose.x, nose.y, headR, 0, Math.PI * 2);
    ctx.fillStyle = c.body;
    ctx.globalAlpha = 0.88;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = c.outline;
    ctx.lineWidth = 2;
    ctx.stroke();

    // cheeks (P1 only)
    if (c.cheeks) {
      ctx.fillStyle = '#ff80ab';
      ctx.globalAlpha = 0.38;
      for (const [ex, ey] of [[lEP.x - eyeR * 0.5, eyeY + eyeR * 1.6], [rEP.x + eyeR * 0.5, eyeY + eyeR * 1.6]]) {
        ctx.beginPath();
        ctx.ellipse(ex, ey, eyeR * 0.9, eyeR * 0.5, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    // eyes
    for (const ep of [lEP, rEP]) {
      // white sclera
      ctx.beginPath();
      ctx.arc(ep.x, ep.y, eyeR, 0, Math.PI * 2);
      ctx.fillStyle = 'white';
      ctx.fill();
      // iris
      ctx.beginPath();
      ctx.arc(ep.x, ep.y + eyeR * 0.12, eyeR * 0.64, 0, Math.PI * 2);
      ctx.fillStyle = c.iris;
      ctx.fill();
      // pupil
      ctx.beginPath();
      ctx.arc(ep.x, ep.y + eyeR * 0.12, eyeR * 0.3, 0, Math.PI * 2);
      ctx.fillStyle = '#111';
      ctx.fill();
      // shine
      ctx.beginPath();
      ctx.arc(ep.x + eyeR * 0.25, ep.y - eyeR * 0.15, eyeR * 0.2, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.92)';
      ctx.fill();
      // outline
      ctx.beginPath();
      ctx.arc(ep.x, ep.y, eyeR, 0, Math.PI * 2);
      ctx.strokeStyle = c.outline;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // P2 sunglasses bar
    if (charType === 'p2') {
      const sx = lEP.x - eyeR * 1.1, sy = lEP.y - eyeR * 0.7;
      const sw = (rEP.x - lEP.x) + eyeR * 2.2, sh = eyeR * 1.4, sr = eyeR * 0.4;
      ctx.fillStyle = 'rgba(80,30,0,0.45)';
      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(sx, sy, sw, sh, sr);
      } else {
        ctx.rect(sx, sy, sw, sh);
      }
      ctx.fill();
    }

    // mouth
    const mY = nose.y + headR * 0.42;
    const mW = headR * 0.3;
    ctx.strokeStyle = c.outline;
    ctx.lineWidth = 2;
    ctx.beginPath();
    if (c.mouth === 'happy') {
      ctx.arc(nose.x, mY - mW * 0.4, mW, 0.15 * Math.PI, 0.85 * Math.PI);
    } else {
      ctx.moveTo(nose.x - mW * 0.9, mY + mW * 0.1);
      ctx.quadraticCurveTo(nose.x - mW * 0.1, mY + mW * 0.5, nose.x + mW * 0.9, mY - mW * 0.1);
    }
    ctx.stroke();

    // head sheen
    ctx.beginPath();
    ctx.arc(nose.x - headR * 0.26, nose.y - headR * 0.3, headR * 0.3, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.fill();
  }

  ctx.restore();
}

// Scale raw normalized keypoints back into canvas pixel coordinates
// kps: from PoseDetector.detect() (pixel coords of source image)
// srcW, srcH: source image dimensions
// dstW, dstH: target canvas dimensions
export function scaleKpsToCanvas(kps, srcW, srcH, dstW, dstH) {
  if (!kps) return null;
  const scaleX = dstW / srcW;
  const scaleY = dstH / srcH;
  return kps.map(kp => ({ ...kp, x: kp.x * scaleX, y: kp.y * scaleY }));
}
