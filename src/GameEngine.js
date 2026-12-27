import { comparePoses, getPoseAtTime, scaleKpsToCanvas } from './PoseMath.js';

const EVAL_INTERVAL = 600;
const EVAL_GRACE_SEC = 2.0; // 시작 후 이 시간 동안은 점수 계산 안 함
const PLAYER_BUFFER_SEC = 0.8;
const SMOOTH_ALPHA = 0.45; // EMA: 높을수록 반응 빠름 (0.28→0.45)

function smoothKps(prev, next) {
  if (!prev || !next) return next;
  return next.map((kp, i) => {
    const p = prev[i];
    if (!p) return kp;
    return { ...kp,
      x: p.x * (1 - SMOOTH_ALPHA) + kp.x * SMOOTH_ALPHA,
      y: p.y * (1 - SMOOTH_ALPHA) + kp.y * SMOOTH_ALPHA,
    };
  });
}

const DIFFICULTY_CONFIG = {
  '하': { perfect: 0.70, great: 0.50, good: 0.30, label: '하 · 쉬움' },
  '중': { perfect: 0.80, great: 0.62, good: 0.42, label: '중 · 보통' },
  '상': { perfect: 0.88, great: 0.72, good: 0.52, label: '상 · 어려움' },
};

function makePlayerState() {
  return {
    totalScore: 0,
    scoreCount: 0,
    combo: 0,
    maxCombo: 0,
    lastFeedback: null,
    feedbackTimestamp: 0,
    partScores: { leftArm: [], rightArm: [], leftLeg: [], rightLeg: [], torso: [] },
    buffer: [],
    currentKps: null,
    currentScore: null,
  };
}

export const State = { IDLE: 'IDLE', PLAYING: 'PLAYING', FINISHED: 'FINISHED' };

export default class GameEngine {
  constructor(poseDetector) {
    this.poseDetector = poseDetector;
    this.state = State.IDLE;
    this.routine = null;
    this.audioEl = null;
    this.playerVideoEl = null;
    this.p2VideoEl = null;
    this.difficulty = '중';
    this.mode = '1p'; // '1p' | '2p'

    this.p1 = makePlayerState();
    this.p2 = makePlayerState();
    this.currentRefKps = null;
    this.lastEvalTime = -EVAL_INTERVAL;

    this._rafId = null;
    this._webcamStream = null;
  }

  // shortcut getters for 1P back-compat
  get currentPlayerKps()    { return this.p1.currentKps; }
  get currentScore()        { return this.p1.currentScore; }
  get combo()               { return this.p1.combo; }
  get lastFeedback()        { return this.p1.lastFeedback; }
  get feedbackTimestamp()   { return this.p1.feedbackTimestamp; }

  async load(routine, audioBlob) {
    this.routine = routine;
    this.audioEl = document.getElementById('game-audio');
    // 이전 곡 오디오가 남아 재생되지 않도록 항상 먼저 비움
    this.audioEl.pause();
    if (this._audioUrl) { URL.revokeObjectURL(this._audioUrl); this._audioUrl = null; }
    this.audioEl.removeAttribute('src');
    this.audioEl.load();
    if (audioBlob) {
      this._audioUrl = URL.createObjectURL(audioBlob);
      this.audioEl.src = this._audioUrl;
      await new Promise(r => { this.audioEl.oncanplaythrough = r; this.audioEl.onerror = r; this.audioEl.load(); });
    }
  }

  // deviceId: 특정 카메라 지정 (undefined = 기본 카메라)
  async _startCam(constraints, videoElId, streamKey) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this[streamKey] = stream;
      const el = document.getElementById(videoElId);
      el.srcObject = stream;
      await el.play();
      // 첫 프레임이 올 때까지 대기 (최대 3초)
      if (el.readyState < 2) {
        await Promise.race([
          new Promise(r => { el.onloadeddata = r; }),
          new Promise(r => setTimeout(r, 3000)),
        ]);
      }
      return el;
    } catch { return null; }
  }

  async startWebcam(deviceId) {
    const constraints = { video: deviceId
      ? { deviceId: { exact: deviceId }, width: 640, height: 480 }
      : { facingMode: 'user', width: 640, height: 480 },
      audio: false };
    this.playerVideoEl = await this._startCam(constraints, 'player-video', '_webcamStream');
    return !!this.playerVideoEl;
  }

  async startWebcamP2(deviceId) {
    const constraints = { video: deviceId
      ? { deviceId: { exact: deviceId }, width: 640, height: 480 }
      : { facingMode: 'user', width: 640, height: 480 },
      audio: false };
    this.p2VideoEl = await this._startCam(constraints, 'player-video-2', '_webcamStream2');
    // P2 전용 detector 준비 (P1과 동시 호출 충돌 방지)
    if (this.p2VideoEl) await this.poseDetector.initDetector2();
    return !!this.p2VideoEl;
  }

  stopWebcam() {
    if (this._webcamStream) {
      this._webcamStream.getTracks().forEach(t => t.stop());
      this._webcamStream = null;
    }
    if (this._webcamStream2) {
      this._webcamStream2.getTracks().forEach(t => t.stop());
      this._webcamStream2 = null;
      this.p2VideoEl = null;
    }
  }

  reset() {
    this.p1 = makePlayerState();
    this.p2 = makePlayerState();
    this.lastEvalTime = -EVAL_INTERVAL;
  }

  _getBestFromBuffer(state, refKps) {
    const candidates = state.buffer.length > 0 ? state.buffer : [{ kps: state.currentKps }];
    let best = { score: 0, parts: {} };
    for (const e of candidates) {
      const r = comparePoses(refKps, e.kps);
      if (r.score > best.score) best = r;
    }
    return best;
  }

  _applyScore(state, best, cfg) {
    const raw = best.score;
    const label = raw >= cfg.perfect ? 'PERFECT'
                : raw >= cfg.great   ? 'GREAT'
                : raw >= cfg.good    ? 'GOOD'
                : 'MISS';
    state.totalScore += raw;
    state.scoreCount++;
    state.currentScore = raw;
    state.lastFeedback = label;
    state.feedbackTimestamp = Date.now();
    if (label !== 'MISS') { state.combo++; state.maxCombo = Math.max(state.maxCombo, state.combo); }
    else { state.combo = 0; }
    for (const [k, v] of Object.entries(best.parts)) {
      if (state.partScores[k]) state.partScores[k].push(v);
    }
    return label;
  }

  start(onFrame, onFinished, difficulty = '중', mode = '1p') {
    this.difficulty = difficulty;
    this.mode = mode;
    if (!this.routine || !this.audioEl) return;
    this.reset();
    this.state = State.PLAYING;
    this.audioEl.play();

    const loop = async () => {
      if (this.state !== State.PLAYING) return;
      const currentTime = this.audioEl.currentTime;
      this.currentRefKps = getPoseAtTime(this.routine.poses, currentTime);

      const vw = this.playerVideoEl?.videoWidth  || 640;
      const vh = this.playerVideoEl?.videoHeight || 480;

      const updateBuffer = (state, kps, videoEl) => {
        if (!kps) return;
        const sw = videoEl?.videoWidth || 640, sh = videoEl?.videoHeight || 480;
        const raw = scaleKpsToCanvas(kps, sw, sh, 640, 480);
        state.currentKps = smoothKps(state.currentKps, raw);
        state.buffer.push({ time: currentTime, kps: state.currentKps });
        state.buffer = state.buffer.filter(e => currentTime - e.time <= PLAYER_BUFFER_SEC);
      };

      if (this.playerVideoEl?.readyState >= 2) {
        if (this.mode === '2p' && this.p2VideoEl) {
          // 듀얼 카메라: 각자 별도 detector (동시 호출 시 내부 state 충돌 방지)
          const r1 = await this.poseDetector.detect(this.playerVideoEl);
          const r2 = this.p2VideoEl.readyState >= 2
            ? await this.poseDetector.detectP2(this.p2VideoEl) : null;
          updateBuffer(this.p1, r1, this.playerVideoEl);
          updateBuffer(this.p2, r2, this.p2VideoEl);
        } else if (this.mode === '2p') {
          // 단일 카메라 폴백: MULTIPOSE
          const [r1, r2] = await this.poseDetector.detectMulti(this.playerVideoEl);
          updateBuffer(this.p1, r1, this.playerVideoEl);
          updateBuffer(this.p2, r2, this.playerVideoEl);
        } else {
          const raw = await this.poseDetector.detect(this.playerVideoEl);
          updateBuffer(this.p1, raw, this.playerVideoEl);
        }
      }

      const elapsed = currentTime * 1000 - this.lastEvalTime;
      if (elapsed >= EVAL_INTERVAL && currentTime >= EVAL_GRACE_SEC) {
        const cfg = DIFFICULTY_CONFIG[this.difficulty] || DIFFICULTY_CONFIG['중'];
        this._applyScore(this.p1, this._getBestFromBuffer(this.p1, this.currentRefKps), cfg);
        if (this.mode === '2p') {
          this._applyScore(this.p2, this._getBestFromBuffer(this.p2, this.currentRefKps), cfg);
        }
        this.lastEvalTime = currentTime * 1000;
      }

      if (this.audioEl.ended || currentTime >= (this.routine.duration - 0.3)) {
        this.state = State.FINISHED;
        onFinished?.(this.getFinalResults());
        return;
      }

      onFrame?.({
        currentTime,
        duration: this.routine.duration,
        refKps: this.currentRefKps,
        playerKps: this.p1.currentKps,
        p2Kps:     this.p2.currentKps,
        score:   this._displayScore(this.p1),
        p2Score: this._displayScore(this.p2),
        combo:   this.p1.combo,
        p2Combo: this.p2.combo,
        lastFeedback:   this.p1.lastFeedback,
        p1FeedbackTs:   this.p1.feedbackTimestamp,
        p2LastFeedback: this.p2.lastFeedback,
        p2FeedbackTs:   this.p2.feedbackTimestamp,
      });

      this._rafId = requestAnimationFrame(loop);
    };

    this._rafId = requestAnimationFrame(loop);
  }

  stop() {
    this.state = State.IDLE;
    if (this._rafId) cancelAnimationFrame(this._rafId);
    if (this.audioEl) { this.audioEl.pause(); this.audioEl.currentTime = 0; }
  }

  _displayScore(state) {
    if (state.scoreCount === 0) return 0;
    return Math.round((state.totalScore / state.scoreCount) * 100 * 100);
  }

  getDisplayScore() { return this._displayScore(this.p1); }

  getFinalResults() {
    const cfg = DIFFICULTY_CONFIG[this.difficulty] || DIFFICULTY_CONFIG['중'];
    const stars = s => s >= cfg.perfect ? 3 : s >= cfg.great ? 2 : s >= cfg.good ? 1 : 0;
    const avg1 = this.p1.scoreCount > 0 ? this.p1.totalScore / this.p1.scoreCount : 0;
    const avg2 = this.p2.scoreCount > 0 ? this.p2.totalScore / this.p2.scoreCount : 0;
    const partAvg = ps => {
      const out = {};
      for (const [k, arr] of Object.entries(ps)) {
        out[k] = arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
      }
      return out;
    };
    return {
      mode: this.mode,
      finalScore: this._displayScore(this.p1),
      p2FinalScore: this._displayScore(this.p2),
      stars: stars(avg1),
      p2Stars: stars(avg2),
      maxCombo:   this.p1.maxCombo,
      p2MaxCombo: this.p2.maxCombo,
      partAvgs:   partAvg(this.p1.partScores),
      p2PartAvgs: partAvg(this.p2.partScores),
      routineName: this.routine.name,
      difficulty: this.difficulty,
      difficultyLabel: cfg.label,
    };
  }
}
