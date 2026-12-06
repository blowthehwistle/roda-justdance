import { drawSkeleton, drawCharacter } from './PoseMath.js';

const BG_LEFT  = '#070710';
const BG_RIGHT = '#050508';

export default class GameRenderer {
  constructor(refCanvasEl, playerCanvasEl, p2CanvasEl = null) {
    this.refCanvas    = refCanvasEl;
    this.playerCanvas = playerCanvasEl;
    this.p2Canvas     = p2CanvasEl;
    this.rCtx  = refCanvasEl.getContext('2d');
    this.pCtx  = playerCanvasEl.getContext('2d');
    this.p2Ctx = p2CanvasEl ? p2CanvasEl.getContext('2d') : null;
  }

  _resize() {
    const rr = this.refCanvas.parentElement.getBoundingClientRect();
    const pr = this.playerCanvas.parentElement.getBoundingClientRect();
    this.refCanvas.width  = rr.width;
    this.refCanvas.height = rr.height;
    this.playerCanvas.width  = pr.width;
    this.playerCanvas.height = pr.height;
    if (this.p2Canvas) {
      const p2r = this.p2Canvas.parentElement.getBoundingClientRect();
      this.p2Canvas.width  = p2r.width;
      this.p2Canvas.height = p2r.height;
    }
  }

  // 비디오를 canvas에 그릴 때 세로(portrait) 스트림이면 90° CW 회전 + 미러
  _drawVideo(ctx, videoEl, w, h) {
    const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
    if (vh > vw) {
      // Portrait stream → 90° CW 회전해서 가로로 채움
      ctx.translate(w / 2, h / 2);
      ctx.rotate(Math.PI / 2);
      ctx.scale(-1, 1); // 전면 카메라 미러
      ctx.drawImage(videoEl, -h / 2, -w / 2, h, w);
    } else {
      ctx.scale(-1, 1);
      ctx.drawImage(videoEl, -w, 0, w, h);
    }
  }

  drawRef(kps, poseScore) {
    const c = this.refCanvas, ctx = this.rCtx;
    const w = c.width, h = c.height;

    const grad = ctx.createRadialGradient(w/2, h/2, 0, w/2, h/2, Math.max(w,h)/2);
    grad.addColorStop(0, '#150830');
    grad.addColorStop(1, BG_LEFT);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(124,77,255,0.06)';
    ctx.lineWidth = 1;
    for (let y = 0; y < h; y += 60) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }

    if (kps) {
      let color = '#00e5ff';
      if (poseScore !== null) {
        if      (poseScore >= 0.72) color = '#ffd700';
        else if (poseScore >= 0.45) color = '#00e676';
        else if (poseScore >= 0.25) color = '#00b0ff';
        else                        color = '#7c4dff';
      }
      ctx.shadowColor = color; ctx.shadowBlur = 16;
      drawSkeleton(ctx, kps, w, h, color, 4, 6);
      ctx.shadowBlur = 0;
    } else {
      ctx.fillStyle = 'rgba(124,77,255,0.3)';
      ctx.font = '14px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('동작 없음', w/2, h/2);
    }
  }

  // p1Kps: 1P skeleton (pink)
  // p2Kps: 2P skeleton (orange) — null in 1P mode
  drawPlayer(videoEl, p1Kps, isP1Detected, p2Kps = null, isP2Detected = false) {
    const c = this.playerCanvas, ctx = this.pCtx;
    const w = c.width, h = c.height;

    ctx.fillStyle = BG_RIGHT;
    ctx.fillRect(0, 0, w, h);

    if (videoEl?.readyState >= 2) {
      ctx.save();
      this._drawVideo(ctx, videoEl, w, h);
      ctx.restore();
      ctx.fillStyle = 'rgba(5,5,8,0.35)';
      ctx.fillRect(0, 0, w, h);
    }

    // P1 character — 핑크 캐릭터
    if (p1Kps) {
      const flipped = p1Kps.map(kp => ({ ...kp, x: w - kp.x }));
      ctx.shadowColor = '#ff4081'; ctx.shadowBlur = 14;
      drawCharacter(ctx, flipped, w, h, 'p1');
      ctx.shadowBlur = 0;
      if (p2Kps) {
        const cx = flipped.reduce((s, k) => s + (k.x || 0), 0) / flipped.length;
        ctx.fillStyle = '#ff4081'; ctx.font = 'bold 14px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('1P', cx, 22);
      }
    }

    // P2 character — 주황 캐릭터 (단일 카메라 모드)
    if (p2Kps) {
      const flipped2 = p2Kps.map(kp => ({ ...kp, x: w - kp.x }));
      ctx.shadowColor = '#ff9800'; ctx.shadowBlur = 14;
      drawCharacter(ctx, flipped2, w, h, 'p2');
      ctx.shadowBlur = 0;
      const cx2 = flipped2.reduce((s, k) => s + (k.x || 0), 0) / flipped2.length;
      ctx.fillStyle = '#ff9800'; ctx.font = 'bold 14px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('2P', cx2, 22);
    }

    if (!isP1Detected && !p2Kps) {
      ctx.fillStyle = 'rgba(255,23,68,0.6)';
      ctx.font = 'bold 14px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('카메라에 전신이 보이도록 서주세요', w/2, h - 20);
    } else if (p2Kps && !isP2Detected) {
      ctx.fillStyle = 'rgba(255,152,0,0.6)';
      ctx.font = 'bold 13px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('2P를 찾는 중...', w/2, h - 20);
    }
  }

  drawP2(videoEl, kps, isDetected) {
    if (!this.p2Canvas || !this.p2Ctx) return;
    const c = this.p2Canvas, ctx = this.p2Ctx;
    const w = c.width, h = c.height;

    ctx.fillStyle = '#0a0505';
    ctx.fillRect(0, 0, w, h);

    if (videoEl?.readyState >= 2) {
      ctx.save();
      this._drawVideo(ctx, videoEl, w, h);
      ctx.restore();
      ctx.fillStyle = 'rgba(10,5,5,0.35)';
      ctx.fillRect(0, 0, w, h);
    }

    if (kps) {
      const flipped = kps.map(kp => ({ ...kp, x: w - kp.x }));
      ctx.shadowColor = '#ff9800'; ctx.shadowBlur = 14;
      drawCharacter(ctx, flipped, w, h, 'p2');
      ctx.shadowBlur = 0;
    }

    if (!isDetected) {
      ctx.fillStyle = 'rgba(255,152,0,0.6)';
      ctx.font = 'bold 14px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('카메라에 보이도록 서주세요', w / 2, h - 20);
    }
  }

  resize() { this._resize(); }
  init()   { window.addEventListener('resize', () => this._resize()); }
}
