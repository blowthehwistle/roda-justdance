export default class PoseDetector {
  constructor() {
    this.detector = null;
    this.detector2 = null; // P2 전용 — 동시 호출 충돌 방지
    this.detectorMulti = null;
    this.ready = false;
  }

  async _createSingle() {
    return poseDetection.createDetector(
      poseDetection.SupportedModels.MoveNet,
      { modelType: poseDetection.movenet.modelType.SINGLEPOSE_LIGHTNING, enableSmoothing: true }
    );
  }

  async init(onProgress) {
    try {
      await tf.setBackend('webgl');
      await tf.ready();
      onProgress?.(0.4);
      this.detector = await this._createSingle();
      onProgress?.(1.0);
      this.ready = true;
    } catch {
      await tf.setBackend('wasm');
      await tf.ready();
      this.detector = await poseDetection.createDetector(
        poseDetection.SupportedModels.MoveNet,
        { modelType: poseDetection.movenet.modelType.SINGLEPOSE_LIGHTNING }
      );
      onProgress?.(1.0);
      this.ready = true;
    }
  }

  // P2 전용 detector 지연 초기화 (2P 듀얼캠 모드에서만 사용)
  async initDetector2() {
    if (this.detector2) return;
    this.detector2 = await this._createSingle();
  }

  // MULTIPOSE 모델 지연 로드 (단일 카메라 2인 모드)
  async initMulti() {
    if (this.detectorMulti) return;
    this.detectorMulti = await poseDetection.createDetector(
      poseDetection.SupportedModels.MoveNet,
      { modelType: poseDetection.movenet.modelType.MULTIPOSE_LIGHTNING, enableSmoothing: true }
    );
  }

  async detect(source) {
    if (!this.detector) return null;
    try {
      const poses = await this.detector.estimatePoses(source, { flipHorizontal: false });
      return poses?.[0]?.keypoints ?? null;
    } catch { return null; }
  }

  async detectP2(source) {
    if (!this.detector2) return null;
    try {
      const poses = await this.detector2.estimatePoses(source, { flipHorizontal: false });
      return poses?.[0]?.keypoints ?? null;
    } catch { return null; }
  }

  // 두 사람 감지, x좌표 기준 정렬 → [P1(왼쪽), P2(오른쪽)]
  async detectMulti(source) {
    if (!this.detectorMulti) return [null, null];
    try {
      const poses = await this.detectorMulti.estimatePoses(source, { flipHorizontal: false, maxPoses: 2 });
      if (!poses || poses.length === 0) return [null, null];
      const cx = kps => {
        const lh = kps[11], rh = kps[12], ls = kps[5], rs = kps[6];
        if (lh && rh) return (lh.x + rh.x) / 2;
        if (ls && rs) return (ls.x + rs.x) / 2;
        return kps[0]?.x ?? 0;
      };
      const sorted = [...poses].sort((a, b) => cx(a.keypoints) - cx(b.keypoints));
      return [sorted[0]?.keypoints ?? null, sorted[1]?.keypoints ?? null];
    } catch { return [null, null]; }
  }
}
