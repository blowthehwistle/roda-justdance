import PoseDetector from './PoseDetector.js';
import GameEngine from './GameEngine.js';
import GameRenderer from './GameRenderer.js';
import { scaleKpsToCanvas } from './PoseMath.js';
import { saveRoutine, saveRoutineAudio, getRoutineList, getRoutine, getAudio, deleteRoutine, updateRoutineDifficulty, updateRoutineYear, exportRoutinePoses, importRoutineFromJson } from './db.js';
import { createZip, readZip } from './zipUtils.js';
import { extractAudioTrack, blobToBase64, base64ToBlob } from './audioUtils.js';

// 연도별 곡 목록 (이름으로 연도 자동 추정용)
const YEAR_SONGS = {
  2024: ['여름여름해', '기쁜소리로 함께 외쳐라', '꽃봉오리'],
  2025: ['Airplane', '그분께로 한걸음씩', '세상의 빛'],
  2026: ['풍선', '축제', 'Ya!'],
};
const normName = s => String(s).toLowerCase().replace(/\s+/g, '');
function routineYear(r) {
  if (r.year) return r.year;
  const n = normName(r.name);
  for (const [y, songs] of Object.entries(YEAR_SONGS)) {
    if (songs.some(s => n.includes(normName(s)))) return Number(y);
  }
  return null; // 미지정 → 모든 범위에 포함
}
const inYears = (r, years) => { const y = routineYear(r); return y === null || years.includes(y); };

const $ = id => document.getElementById(id);
const formatTime = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// ===================================================
// Video pose extraction helper
// ===================================================
async function extractPosesFromVideo(videoFile, poseDetector, onProgress) {
  const video = document.createElement('video');
  video.muted = true;
  video.src = URL.createObjectURL(videoFile);

  await new Promise((res, rej) => {
    video.onloadedmetadata = res;
    video.onerror = rej;
  });

  const duration = video.duration;
  const FPS = 8;
  const totalFrames = Math.max(1, Math.floor(duration * FPS));
  const frameInterval = duration / totalFrames;

  const canvas = document.createElement('canvas');
  const scale = Math.min(640 / video.videoWidth, 640 / video.videoHeight, 1);
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const ctx = canvas.getContext('2d');

  const displayCanvas = $('process-canvas');
  const dCtx = displayCanvas.getContext('2d');

  const poses = [];

  for (let i = 0; i < totalFrames; i++) {
    const t = i * frameInterval;
    video.currentTime = t;
    await new Promise(r => video.addEventListener('seeked', r, { once: true }));

    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    dCtx.clearRect(0, 0, displayCanvas.width, displayCanvas.height);
    dCtx.drawImage(canvas, 0, 0, displayCanvas.width, displayCanvas.height);

    const kps = await poseDetector.detect(canvas);
    poses.push({
      time: t,
      keypoints: kps ? kps.map(kp => ({ x: kp.x, y: kp.y, score: kp.score, name: kp.name })) : null,
    });

    onProgress(i + 1, totalFrames);
  }

  URL.revokeObjectURL(video.src);
  return { poses, duration, srcWidth: canvas.width, srcHeight: canvas.height };
}

// ===================================================
// App
// ===================================================
class App {
  constructor() {
    this.poseDetector = new PoseDetector();
    this.engine = null;
    this.renderer = null;

    // Editor state
    this.editorVideoFile = null;
    this.editorProcessed = null;
    this.editorDifficulty = null;
    this.currentStep = 'info';

    // Active routine for game
    this.activeRoutineId = null;
    this.activeDifficulty = '중';
    this.activeYears = [2024, 2025, 2026];
    this.editorYear = null;
    this.gameMode = '1p'; // '1p' | '2p'
    this._lastP1FeedbackTs = 0;
    this._lastP2FeedbackTs = 0;
  }

  async init() {
    $('loading-fill').style.width = '20%';
    $('loading-msg').textContent = 'AI 모델 불러오는 중... (첫 실행시 시간이 걸립니다)';
    await this.poseDetector.init(p => {
      $('loading-fill').style.width = `${20 + p * 70}%`;
    });
    $('loading-fill').style.width = '100%';
    await new Promise(r => setTimeout(r, 300));

    this.setupEditor();
    this.setupGame();
    this.setupHome();

    this.showScreen('home');
    await this.refreshHomeScreen();
  }

  showScreen(name) {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    $(`screen-${name}`).classList.add('active');
  }

  // ===== HOME =====
  setupHome() {
    $('btn-add-routine').addEventListener('click', () => {
      this.resetEditor();
      this.showScreen('editor');
    });
    $('btn-home').addEventListener('click', () => {
      this.engine?.stop();
      this.engine?.stopWebcam();
      this.showScreen('home');
      this.refreshHomeScreen();
    });

    // 루틴 관리 모달
    $('btn-open-routines').addEventListener('click', () => {
      $('modal-routines').classList.remove('hidden');
      this.refreshHomeScreen();
    });
    $('btn-close-routines').addEventListener('click', () => {
      $('modal-routines').classList.add('hidden');
    });
    $('modal-routines').addEventListener('click', e => {
      if (e.target === $('modal-routines')) $('modal-routines').classList.add('hidden');
    });

    // 내보내기: 루틴별 포즈+오디오를 .rjd 하나에 (오디오 base64, ~15MB — OOM 없음)
    $('btn-export-routines').addEventListener('click', async () => {
      const list = await getRoutineList();
      if (list.length === 0) { alert('내보낼 루틴이 없습니다.'); return; }
      $('btn-export-routines').textContent = '📤 내보내는 중...';
      $('btn-export-routines').setAttribute('disabled', '');
      try {
        const zipFiles = [];
        const usedNames = new Set();
        for (let i = 0; i < list.length; i++) {
          const r = list[i];
          this._showToast(`내보내기 ${i + 1}/${list.length}: ${r.name} (오디오 인코딩 중...)`);

          const posesData  = await exportRoutinePoses(r.id);
          posesData.routine.year = routineYear(r) || posesData.routine.year || null;
          posesData.routine.difficulty = r.difficulty || '중';
          let   audioBlob  = await getAudio(r.id);
          if (audioBlob) {
            // 30MB 초과 = 아직 원본 영상 — 오디오만 먼저 추출
            if (audioBlob.size > 30 * 1024 * 1024) {
              this._showToast(`내보내기 ${i + 1}/${list.length}: ${r.name} — 오디오 추출 중...`, 300000);
              try {
                const extracted = await extractAudioTrack(audioBlob, (cur, dur) => {
                  if (dur > 0) this._showToast(`${r.name} 오디오 추출 중... ${Math.floor(cur)}/${Math.floor(dur)}초`, 300000);
                });
                if (extracted) audioBlob = extracted;
              } catch { /* 추출 실패 시 오디오 없이 내보냄 */ audioBlob = null; }
            }
            if (audioBlob) {
              this._showToast(`내보내기 ${i + 1}/${list.length}: ${r.name} — 인코딩 중...`);
              posesData.audioBase64 = await blobToBase64(audioBlob);
              posesData.version = 3;
            }
          }
          const jsonBlob = new Blob([JSON.stringify(posesData)], { type: 'application/json' });
          let fname = `${r.name.replace(/[\\/:*?"<>|]/g, '_')}.rjd`;
          for (let k = 2; usedNames.has(fname); k++) fname = `${r.name.replace(/[\\/:*?"<>|]/g, '_')} (${k}).rjd`;
          usedNames.add(fname);
          zipFiles.push({ name: fname, blob: jsonBlob });
        }
        this._showToast('ZIP 만드는 중...', 60000);
        const zipBlob = await createZip(zipFiles);
        this._download(zipBlob, `루틴_${new Date().toISOString().slice(0, 10)}.zip`);
        this._showToast(`✓ ${list.length}개 루틴을 ZIP 하나로 내보냈습니다!`, 4000);
      } catch (err) {
        alert('내보내기 오류: ' + err.message);
      } finally {
        $('btn-export-routines').textContent = '📤 내보내기';
        $('btn-export-routines').removeAttribute('disabled');
      }
    });

    // 가져오기: .rjd 파일 선택 → 루틴+오디오 복원
    $('btn-import-routines').addEventListener('click', () => {
      $('input-import-file').click();
    });
    $('btn-home-import').addEventListener('click', () => $('input-import-file').click());
    $('input-import-file').addEventListener('change', async e => {
      let files = Array.from(e.target.files);
      if (!files.length) return;
      e.target.value = '';
      try {
        const expanded = [];
        for (const f of files) {
          if (/\.zip$/i.test(f.name)) {
            for (const z of await readZip(f)) {
              if (/\.(rjd|json)$/i.test(z.name)) expanded.push(new File([z.blob], z.name.split('/').pop()));
            }
          } else expanded.push(f);
        }
        files = expanded;
      } catch (err) { alert('ZIP 읽기 오류: ' + err.message); return; }
      $('btn-import-routines').textContent = '📥 가져오는 중...';
      $('btn-import-routines').setAttribute('disabled', '');
      try {
        const key = n => normName(n);
        const existing = new Map();           // 정규화된 이름 → 루틴 배열
        for (const r of await getRoutineList()) {
          const k = key(r.name);
          if (!existing.has(k)) existing.set(k, []);
          existing.get(k).push(r);
        }
        let removedDup = 0;
        let count = 0, skipped = 0;
        const failed = [];
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          this._showToast(`가져오기 ${i + 1}/${files.length}: ${file.name}`, 60000);
          try {
            const data = JSON.parse(await file.text());
            const rt = data?.routine;
            if (rt) rt.year = routineYear(rt);   // 파일에 연도 있으면 그대로, 없으면 제목으로 추정
            const group = rt?.name ? existing.get(key(rt.name)) : null;
            if (group && group.length) {
              // 같은 곡이 이미 있음: 하나만 남기고(오디오 있는 것 우선) 나머지 중복 삭제, 연도·난이도는 파일 값으로
              group.sort((x, y) => (y.audioReady === true) - (x.audioReady === true));
              const [keep, ...extra] = group;
              for (const x of extra) { await deleteRoutine(x.id); removedDup++; }
              existing.set(key(rt.name), [keep]);
              if (rt.year && keep.year !== rt.year) await updateRoutineYear(keep.id, rt.year);
              if (rt.difficulty && keep.difficulty !== rt.difficulty) await updateRoutineDifficulty(keep.id, rt.difficulty);
              skipped++; continue;
            }
            const newId = await importRoutineFromJson(data);
            if (rt?.name) existing.set(key(rt.name), [{ id: newId, ...rt, audioReady: !!data.audioBase64 }]);
            if (data.audioBase64) {
              const audioBlob = await base64ToBlob(data.audioBase64);
              await saveRoutineAudio(newId, audioBlob);
            }
            count++;
          } catch (err) {
            failed.push(file.name);
          }
        }
        await this.refreshHomeScreen();
        let msg = `✓ ${count}개 루틴 가져오기 완료!`;
        if (removedDup) msg += ` · 중복 ${removedDup}개 정리`;
        if (skipped) msg += ` (이미 있는 ${skipped}개는 연도·난이도만 갱신)`;
        if (failed.length) msg += ` · 실패: ${failed.join(', ')}`;
        this._showToast(msg, 8000);
      } catch (err) {
        alert('가져오기 오류: ' + err.message);
      } finally {
        $('btn-import-routines').textContent = '📥 가져오기';
        $('btn-import-routines').removeAttribute('disabled');
      }
    });

    // 모드 토글
    document.querySelectorAll('.mode-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.mode-btn').forEach(b => b.classList.remove('mode-active'));
        btn.classList.add('mode-active');
        this.gameMode = btn.dataset.mode;
      });
    });

    // 연도 범위 선택 → 난이도 단계
    document.querySelectorAll('.hdc-year').forEach(btn => {
      btn.addEventListener('click', () => {
        this.activeYears = btn.dataset.years.split(',').map(Number);
        $('home-year-label').textContent = this.activeYears.map(y => String(y).slice(2)).join('+');
        $('home-step-year').classList.add('hidden');
        $('home-step-diff').classList.remove('hidden');
        this.refreshHomeScreen();
      });
    });
    $('btn-year-back').addEventListener('click', () => this.showYearStep());

    // 난이도 카드 클릭 → 슬롯 화면으로
    document.querySelectorAll('.hdc:not(.hdc-year)').forEach(btn => {
      btn.addEventListener('click', () => {
        this.showDifficultyScreen(btn.dataset.diff);
      });
    });
  }

  showYearStep() {
    $('home-step-diff').classList.add('hidden');
    $('home-step-year').classList.remove('hidden');
  }

  _download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a   = document.createElement('a');
    a.href = url; a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  _showToast(msg, duration = 4000) {
    let el = document.getElementById('app-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'app-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = 'app-toast show';
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => el.classList.remove('show'), duration);
  }

  async refreshHomeScreen() {
    const routines = await getRoutineList();
    // 연도 미지정 루틴은 곡 제목으로 자동 분류해 저장
    for (const r of routines) {
      if (!r.year) {
        const y = routineYear(r);
        if (y) { r.year = y; await updateRoutineYear(r.id, y); }
      }
    }

    // 난이도별 카운트 업데이트
    for (const key of ['2026', '2025,2026', '2024,2025,2026']) {
      const ys = key.split(',').map(Number);
      $(`home-ycount-${key}`).textContent = `${routines.filter(r => inYears(r, ys)).length}곡`;
    }
    const counts = { '하': 0, '중': 0, '상': 0 };
    for (const r of routines.filter(r => inYears(r, this.activeYears))) {
      const d = r.difficulty || '중';
      if (counts[d] !== undefined) counts[d]++;
    }
    $('home-count-하').textContent = `${counts['하']}개`;
    $('home-count-중').textContent = `${counts['중']}개`;
    $('home-count-상').textContent = `${counts['상']}개`;

    // 루틴 관리 목록 업데이트
    const container = $('routine-list');
    if (routines.length === 0) {
      container.innerHTML = `<div class="no-routines"><p>등록된 루틴이 없습니다</p></div>`;
      return;
    }
    const DIFF_CYCLE = { '하': '중', '중': '상', '상': '하' };
    const DIFF_STYLE = { '하': 'easy', '중': 'mid', '상': 'hard' };
    const DIFF_LABEL = { '하': '😊 하', '중': '🎵 중', '상': '🔥 상' };

    container.innerHTML = '';
    for (const r of routines.reverse()) {
      const diff = r.difficulty || '중';
      const card = document.createElement('div');
      card.className = 'routine-card';
      const noAudio = r.audioReady === false;
      card.innerHTML = `
        <div class="routine-icon">${noAudio ? '⚠️' : '✝'}</div>
        <div class="routine-info">
          <div class="routine-name">${r.name}${noAudio ? ' <span class="no-audio-badge">영상 없음</span>' : ''}</div>
          <div class="routine-meta">${formatTime(r.duration)} · ${new Date(r.createdAt).toLocaleDateString('ko-KR')}</div>
        </div>
        <div class="routine-actions">
          ${noAudio ? `<button class="btn btn-link-video btn-sm" data-link="${r.id}">📎 영상 연결</button>` : ''}
          <button class="btn btn-sm year-edit-btn" data-yid="${r.id}" data-year="${routineYear(r) || ''}" title="클릭해서 연도 변경">${routineYear(r) || '연도?'}</button>
          <button class="btn btn-sm diff-edit-btn diff-edit-${DIFF_STYLE[diff]}"
            data-id="${r.id}" data-diff="${diff}" title="클릭해서 난이도 변경">
            ${DIFF_LABEL[diff]}
          </button>
          <button class="btn btn-test btn-sm" data-test="${r.id}" data-diff="${diff}">▶ 테스트</button>
          <button class="btn btn-danger btn-sm" data-del="${r.id}">삭제</button>
        </div>`;
      container.appendChild(card);
    }
    container.querySelectorAll('[data-link]').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        const id = parseInt(btn.dataset.link);
        const input = document.createElement('input');
        input.type = 'file'; input.accept = 'video/*';
        input.onchange = async () => {
          const file = input.files[0];
          if (!file) return;
          btn.textContent = '추출 중...';
          btn.setAttribute('disabled', '');
          this._showToast('오디오 추출 중... (곡 길이만큼 소요)', 300000);
          try {
            const audioBlob = await extractAudioTrack(file, (cur, dur) => {
              if (dur > 0) this._showToast(`오디오 추출 중... ${Math.floor(cur)}/${Math.floor(dur)}초`, 300000);
            });
            await saveRoutineAudio(id, audioBlob || file);
            this._showToast('✓ 오디오 연결 완료!', 3000);
          } catch (err) {
            this._showToast(`⚠ 오류: ${err.message}`, 4000);
          }
          await this.refreshHomeScreen();
        };
        input.click();
      });
    });

    container.querySelectorAll('.year-edit-btn').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        const cur = Number(btn.dataset.year) || 0;
        const next = cur === 2024 ? 2025 : cur === 2025 ? 2026 : 2024;
        await updateRoutineYear(parseInt(btn.dataset.yid), next);
        btn.dataset.year = next;
        btn.textContent = next;
        await this.refreshHomeScreen();
      });
    });

    container.querySelectorAll('.diff-edit-btn').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        const id   = parseInt(btn.dataset.id);
        const next = DIFF_CYCLE[btn.dataset.diff];
        await updateRoutineDifficulty(id, next);
        btn.dataset.diff = next;
        btn.className = `btn btn-sm diff-edit-btn diff-edit-${DIFF_STYLE[next]}`;
        btn.textContent = DIFF_LABEL[next];
        // 테스트 버튼 data-diff도 갱신
        const testBtn = btn.closest('.routine-actions').querySelector('[data-test]');
        if (testBtn) testBtn.dataset.diff = next;
        // 홈 카운트 갱신
        await this.refreshHomeScreen();
      });
    });

    container.querySelectorAll('[data-test]').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        $('modal-routines').classList.add('hidden');
        this.gameMode = '1p';
        this._p1CamId = undefined;
        this._p2CamId = undefined;
        await this.startGame(parseInt(btn.dataset.test), btn.dataset.diff);
      });
    });

    container.querySelectorAll('[data-del]').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        if (confirm('이 루틴을 삭제할까요?')) {
          await deleteRoutine(parseInt(btn.dataset.del));
          await this.refreshHomeScreen();
        }
      });
    });
  }

  // ===== EDITOR =====
  resetEditor() {
    this.editorVideoFile = null;
    this.editorProcessed = null;
    this.editorDifficulty = null;
    this.editorYear = null;
    this._yearManual = false;
    document.querySelectorAll('.editor-year-btn').forEach(b => b.classList.remove('selected'));
    $('input-routine-name').value = '';
    $('video-preview-wrap').classList.add('hidden');
    $('drop-video').classList.remove('hidden');
    $('btn-step-to-video').setAttribute('disabled', '');
    $('btn-step-to-process').setAttribute('disabled', '');
    $('btn-start-process').textContent = '분석 시작';
    $('btn-start-process').removeAttribute('disabled');
    $('process-fill').style.width = '0%';
    $('process-msg').textContent = '준비 중...';
    // 에디터 난이도 버튼 초기화
    document.querySelectorAll('.editor-diff-btn:not(.editor-year-btn)').forEach(b => b.classList.remove('selected'));
    this.showEditorStep('info');
  }

  showEditorStep(step) {
    document.querySelectorAll('.editor-step').forEach(s => s.classList.remove('active'));
    $(`step-${step}`).classList.add('active');
    this.currentStep = step;
  }

  _checkInfoReady() {
    const hasName = $('input-routine-name').value.trim().length > 0;
    const hasDiff = this.editorDifficulty !== null;
    if (hasName && hasDiff) {
      $('btn-step-to-video').removeAttribute('disabled');
    } else {
      $('btn-step-to-video').setAttribute('disabled', '');
    }
  }

  setupEditor() {
    $('btn-editor-back').addEventListener('click', () => {
      if (this.currentStep === 'info') {
        this.showScreen('home');
      } else {
        const steps = ['info', 'video', 'process', 'done'];
        const idx = steps.indexOf(this.currentStep);
        if (idx > 0) this.showEditorStep(steps[idx - 1]);
      }
    });

    // 이름 입력 시 다음 버튼 활성화 체크
    $('input-routine-name').addEventListener('input', () => {
      this._checkInfoReady();
      if (!this._yearManual) {
        const y = routineYear({ name: $('input-routine-name').value });
        this.editorYear = y;
        document.querySelectorAll('.editor-year-btn').forEach(b =>
          b.classList.toggle('selected', Number(b.dataset.eyear) === y));
      }
    });

    // 에디터 난이도 버튼
    document.querySelectorAll('.editor-diff-btn:not(.editor-year-btn)').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.editor-diff-btn:not(.editor-year-btn)').forEach(b => b.classList.remove('selected'));
        btn.classList.add('selected');
        this.editorDifficulty = btn.dataset.ediff;
        this._checkInfoReady();
      });
    });

    document.querySelectorAll('.editor-year-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.editor-year-btn').forEach(b => b.classList.remove('selected'));
        btn.classList.add('selected');
        this._yearManual = true;
        this.editorYear = Number(btn.dataset.eyear);
      });
    });

    $('btn-step-to-video').addEventListener('click', () => {
      if (!$('input-routine-name').value.trim()) { alert('루틴 이름을 입력해주세요.'); return; }
      if (!this.editorDifficulty) { alert('난이도를 선택해주세요.'); return; }
      this.showEditorStep('video');
    });

    $('btn-step-to-process').addEventListener('click', () => this.showEditorStep('process'));

    this.setupDropZone('drop-video', 'input-video', async file => {
      if (!file.type.startsWith('video/')) { alert('영상 파일을 선택해주세요.'); return; }
      this.editorVideoFile = file;
      const url = URL.createObjectURL(file);
      $('preview-video').src = url;
      $('video-info').textContent = `${file.name} (${(file.size / 1024 / 1024).toFixed(1)} MB)`;
      $('video-preview-wrap').classList.remove('hidden');
      $('drop-video').classList.add('hidden');
      $('btn-step-to-process').removeAttribute('disabled');
    });

    $('btn-start-process').addEventListener('click', async () => {
      if (!this.editorVideoFile) { alert('영상 파일을 먼저 선택해주세요.'); return; }
      $('btn-start-process').setAttribute('disabled', '');
      $('btn-start-process').textContent = '분석 중...';
      $('process-msg').textContent = '분석을 시작합니다...';

      try {
        this.editorProcessed = await extractPosesFromVideo(
          this.editorVideoFile, this.poseDetector,
          (done, total) => {
            const pct = Math.round((done / total) * 100);
            $('process-fill').style.width = `${pct}%`;
            $('process-msg').textContent = `${done} / ${total} 프레임 분석 완료 (${pct}%)`;
          }
        );
        $('process-msg').textContent = '분석 완료!';
        $('process-fill').style.width = '100%';
        this.showEditorStep('done');
        const diffEmoji = { '하': '😊', '중': '🎵', '상': '🔥' }[this.editorDifficulty] || '';
        $('done-summary').textContent =
          `"${$('input-routine-name').value.trim()}" ${diffEmoji} ${this.editorDifficulty} · ${formatTime(this.editorProcessed.duration)} / ${this.editorProcessed.poses.length}개 프레임`;
      } catch (err) {
        alert('분석 중 오류가 발생했습니다: ' + err.message);
        $('btn-start-process').removeAttribute('disabled');
        $('btn-start-process').textContent = '다시 시도';
      }
    });

    $('btn-save-routine').addEventListener('click', async () => {
      $('btn-save-routine').setAttribute('disabled', '');
      $('btn-save-routine').textContent = '저장 중...';
      try {
        // 1. 포즈 데이터만 먼저 저장 (빠름 — 보통 1초 이내)
        const id = await saveRoutine({
          name:      $('input-routine-name').value.trim(),
          difficulty: this.editorDifficulty || '중',
          year:      this.editorYear,
          duration:  this.editorProcessed.duration,
          srcWidth:  this.editorProcessed.srcWidth,
          srcHeight: this.editorProcessed.srcHeight,
          poses:     this.editorProcessed.poses,
        });

        // 2. 홈으로 즉시 이동
        this.showScreen('home');
        await this.refreshHomeScreen();

        // 3. 오디오 트랙만 추출해서 저장 (백그라운드, 메모리 안전)
        if (this.editorVideoFile) {
          const vidFile = this.editorVideoFile;
          this._showToast('오디오 추출 중... (곡 길이만큼 소요)', 120000);
          extractAudioTrack(vidFile, (cur, dur) => {
            if (dur > 0) this._showToast(`오디오 추출 중... ${Math.floor(cur)}/${Math.floor(dur)}초`, 120000);
          }).then(async audioBlob => {
            if (audioBlob) {
              await saveRoutineAudio(id, audioBlob);
              this._showToast('✓ 오디오 저장 완료!', 3000);
            } else {
              this._showToast('⚠ 오디오 없음 (영상에 소리가 없을 수 있어요)', 4000);
            }
          }).catch(err => {
            this._showToast(`⚠ 오디오 저장 실패: ${err.message}`, 4000);
          });
        }
      } catch (err) {
        alert('저장 중 오류: ' + err.message);
        $('btn-save-routine').removeAttribute('disabled');
        $('btn-save-routine').textContent = '저장하고 홈으로';
      }
    });
  }

  setupDropZone(dropId, inputId, onFile) {
    const zone = $(dropId);
    const input = $(inputId);
    zone.addEventListener('click', () => input.click());
    input.addEventListener('change', e => { if (e.target.files[0]) onFile(e.target.files[0]); });
    zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('drag-over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
    zone.addEventListener('drop', e => {
      e.preventDefault();
      zone.classList.remove('drag-over');
      if (e.dataTransfer.files[0]) onFile(e.dataTransfer.files[0]);
    });
  }

  // ===== GAME =====
  setupGame() {
    this.renderer = new GameRenderer($('canvas-ref'), $('canvas-player'), $('canvas-p2'));
    this.renderer.init();

    $('btn-game-quit').addEventListener('click', () => {
      this.engine?.stop();
      this.engine?.stopWebcam();
      this.showScreen('home');
      this.refreshHomeScreen();
    });

    $('btn-retry').addEventListener('click', () => {
      this.showScreen('home');
      this.refreshHomeScreen();
    });
  }

  // ===== DIFFICULTY / SLOT =====
  // difficulty: '하' | '중' | '상'
  async showDifficultyScreen(difficulty) {
    // 더블탭 등으로 슬롯이 겹쳐 실행되면 화면에 뽑힌 곡과 실제 곡이 달라질 수 있어 막는다
    if (this._slotBusy) return;
    this._slotBusy = true;
    try {
      await this._runSlot(difficulty);
    } finally {
      this._slotBusy = false;
    }
  }

  async _runSlot(difficulty) {
    const routines = await getRoutineList();
    const matching = routines.filter(r => (r.difficulty || '중') === difficulty && inYears(r, this.activeYears));

    if (matching.length === 0) {
      alert(`${difficulty === '하' ? '😊 하(쉬움)' : difficulty === '상' ? '🔥 상(어려움)' : '🎵 중(보통)'} 난이도 루틴이 없습니다.\n먼저 루틴을 추가해주세요!`);
      return;
    }

    this.activeDifficulty = difficulty;

    // 슬롯 화면 초기화
    const viewport = $('slot-viewport');
    const badge = $('slot-diff-badge');
    viewport.className = 'slot-viewport';
    $('slot-reel').innerHTML = '';
    $('slot-status').textContent = '';

    const BADGE_CLASS = { '하': 'badge-easy', '중': 'badge-mid', '상': 'badge-hard' };
    const BADGE_LABEL = { '하': '😊 하 · 쉬움', '중': '🎵 중 · 보통', '상': '🔥 상 · 어려움' };
    badge.className = `slot-diff-badge ${BADGE_CLASS[difficulty]}`;
    badge.textContent = BADGE_LABEL[difficulty];

    this.showScreen('difficulty');

    // 랜덤으로 루틴 하나 선택
    const chosenIdx = Math.floor(Math.random() * matching.length);
    const chosen = matching[chosenIdx];

    // 슬롯 애니메이션 실행
    await this.playSlotAnimation(matching.map(r => r.name), chosen.name, difficulty);

    this.activeRoutineId = chosen.id;
    this._pendingDifficulty = difficulty;
    this._chosenName = chosen.name;

    if (this.gameMode === '2p') {
      await this.showCameraSelect();
    } else {
      await this.startGame(chosen.id, difficulty);
    }
  }

  // routineNames: string[]  chosenName: string  difficulty: '하'|'중'|'상'
  playSlotAnimation(routineNames, chosenName, difficulty) {
    return new Promise(resolve => {
      const reel     = $('slot-reel');
      const viewport = $('slot-viewport');
      const status   = $('slot-status');
      const ITEM_H   = 80; // px — must match CSS .slot-item height

      // 릴 구성: 여러 번 반복 후 마지막에 chosenName이 오도록
      const REPEATS = Math.max(4, Math.ceil(16 / routineNames.length));
      const items   = [];
      for (let i = 0; i < REPEATS; i++) {
        for (const name of routineNames) items.push(name);
      }
      items.push(chosenName); // 마지막 = 확정 항목

      // DOM 생성
      reel.innerHTML = '';
      for (const name of items) {
        const el = document.createElement('div');
        el.className = 'slot-item routine-name';
        el.textContent = name;
        reel.appendChild(el);
      }

      // viewport 높이 = ITEM_H × 3 = 240px → 중앙 slot = 1번째 (top=ITEM_H)
      // 선택 항목(last)이 center에 오려면:
      //   center_Y = -(targetIdx × ITEM_H) + ITEM_H
      const targetIdx = items.length - 1;
      const startY    = ITEM_H;
      const targetY   = -(targetIdx * ITEM_H) + ITEM_H;

      reel.style.transform = `translateY(${startY}px)`;

      const DURATION = 3200; // ms
      let startTime = null;

      function easeOut(t) {
        return 1 - Math.pow(1 - t, 4);
      }

      function animate(ts) {
        if (!startTime) startTime = ts;
        const elapsed  = ts - startTime;
        const progress = Math.min(elapsed / DURATION, 1);
        const eased    = easeOut(progress);
        reel.style.transform = `translateY(${startY + (targetY - startY) * eased}px)`;

        if (progress < 1) {
          requestAnimationFrame(animate);
          return;
        }

        // 멈춤: 뷰포트 색상 전환 + 충격 애니메이션
        const LOCK_CLS = { '하': 'locked-easy', '중': 'locked-mid', '상': 'locked-hard' };
        viewport.classList.add(LOCK_CLS[difficulty], 'locked');
        status.textContent = `✓ ${chosenName}`;
        setTimeout(resolve, 900);
      }

      requestAnimationFrame(animate);
    });
  }

  async showCameraSelect() {
    // 카메라 권한 먼저 얻기 (라벨 표시를 위해)
    try {
      const tmp = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      tmp.getTracks().forEach(t => t.stop());
    } catch {
      alert('카메라 권한이 필요합니다.');
      return;
    }

    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter(d => d.kind === 'videoinput');

    if (cams.length < 2) {
      alert(`카메라가 ${cams.length}개만 감지됐습니다.\n\n💡 2인 모드는 카메라 2개가 필요해요:\n• PC: 웹캠 2개 연결\n• Mac: iPhone을 연결하면 Continuity Camera로 인식\n• 갤럭시/아이폰: 전면·후면 동시 사용 불가 (한 기기로는 1인 모드만 가능)\n\n지금은 카메라 1개로 두 사람이 같이 서는 방식으로 진행합니다.`);
      this._p1CamId = undefined;
      this._p2CamId = undefined;
      await this.startGame(this.activeRoutineId, this._pendingDifficulty);
      return;
    }

    // 드롭다운 채우기
    ['select-cam-p1', 'select-cam-p2'].forEach((selId, pi) => {
      const sel = $(selId);
      sel.innerHTML = '';
      cams.forEach((cam, i) => {
        const opt = document.createElement('option');
        opt.value = cam.deviceId;
        opt.textContent = cam.label || `카메라 ${i + 1}`;
        sel.appendChild(opt);
      });
      // 기본: P1=첫번째, P2=두번째
      sel.value = cams[pi < cams.length ? pi : 0].deviceId;
    });

    this.showScreen('camera-select');

    const confirmed = await new Promise(resolve => {
      const onConfirm = () => {
        cleanup();
        this._p1CamId = $('select-cam-p1').value;
        this._p2CamId = $('select-cam-p2').value;
        resolve(true);
      };
      const onBack = () => { cleanup(); this.showScreen('home'); resolve(false); };
      const cleanup = () => {
        $('btn-cam-confirm').removeEventListener('click', onConfirm);
        $('btn-cam-back').removeEventListener('click', onBack);
      };
      $('btn-cam-confirm').addEventListener('click', onConfirm);
      $('btn-cam-back').addEventListener('click', onBack);
    });

    if (confirmed && this._p1CamId) {
      await this.startGame(this.activeRoutineId, this._pendingDifficulty);
    }
  }

  async startGame(routineId, difficulty = '중') {
    this.activeRoutineId = routineId;
    this.activeDifficulty = difficulty;

    const routine = await getRoutine(routineId);
    const audioBlob = await getAudio(routineId);
    if (!routine) { alert('루틴을 불러오지 못했습니다.'); this.showScreen('home'); return; }

    if (!this.engine) {
      this.engine = new GameEngine(this.poseDetector);
    }
    this.engine.stop();
    this.engine.reset(); // 점수/콤보 명시적 초기화

    // 2P 모드 준비
    const is2P = this.gameMode === '2p';
    const dualCam = is2P && this._p1CamId && this._p2CamId && this._p1CamId !== this._p2CamId;

    if (is2P && !dualCam) {
      // 단일 카메라 폴백: MULTIPOSE 로드
      $('countdown-song-name').textContent = '2인 모드 준비 중...';
      this.showScreen('countdown');
      $('countdown-display').textContent = '⏳';
      await this.poseDetector.initMulti();
    }

    // 게임 레이아웃 전환
    const gameMain = $('game-main');
    const hudTop = document.querySelector('.game-hud-top');
    $('panel-p2').classList.toggle('hidden', !is2P);
    $('label-p1').textContent = is2P ? '1P' : '나의 동작';
    if (is2P) {
      gameMain.classList.add('mode-2p');
      hudTop.classList.add('mode-2p');
      // diff badge → hud-center (song 아래에 배치)
      $('hud-center').appendChild($('game-diff-badge'));
    } else {
      gameMain.classList.remove('mode-2p');
      hudTop.classList.remove('mode-2p');
      // diff badge → hud-right 복원
      $('hud-right').prepend($('game-diff-badge'));
    }

    await this.engine.load(routine, audioBlob);
    const webcamOk = await this.engine.startWebcam(dualCam ? this._p1CamId : undefined);
    if (!webcamOk) {
      alert('1P 카메라를 사용할 수 없습니다.');
    }
    if (is2P) {
      const p2Ok = await this.engine.startWebcamP2(dualCam ? this._p2CamId : undefined);
      if (!p2Ok && dualCam) alert('2P 카메라를 사용할 수 없습니다.');
    }

    // HUD 모드 전환
    $('p1-hud').classList.toggle('hidden', !is2P);
    $('p2-hud').classList.toggle('hidden', !is2P);
    $('score-1p').classList.toggle('hidden', is2P);
    $('game-combo').classList.toggle('hidden', is2P || true);
    $('feedback-p2-overlay').classList.toggle('hidden', !is2P);

    $('countdown-song-name').textContent = routine.name;
    this.showScreen('countdown');

    for (const n of [5, 4, 3, 2, 1, 'GO!']) {
      $('countdown-display').textContent = n;
      $('countdown-display').style.animation = 'none';
      void $('countdown-display').offsetWidth;
      $('countdown-display').style.animation = 'pop 0.4s ease-out';
      await new Promise(r => setTimeout(r, 900));
    }

    this.showScreen('game');
    await new Promise(r => requestAnimationFrame(r));
    this.renderer.p2Canvas = $('canvas-p2'); // 매번 최신 참조
    this.renderer.p2Ctx = $('canvas-p2').getContext('2d');
    this.renderer.resize();
    $('game-song-name').textContent = routine.name;
    $('game-score').textContent = '0';
    $('game-p1-score').textContent = '0';
    $('game-p2-score').textContent = '0';
    $('time-total').textContent = formatTime(routine.duration);
    $('feedback-overlay').className = 'feedback-overlay';
    $('feedback-overlay').textContent = '';
    $('feedback-p2-overlay').className = `feedback-overlay feedback-p2${is2P ? '' : ' hidden'}`;
    $('feedback-p2-overlay').textContent = '';
    this._lastP1FeedbackTs = 0;
    this._lastP2FeedbackTs = 0;

    const badge = $('game-diff-badge');
    badge.textContent = difficulty;
    badge.className = `diff-badge ${difficulty === '하' ? 'easy' : difficulty === '상' ? 'hard' : 'mid'}`;

    this.engine.start(
      (frame) => this.onGameFrame(frame, routine),
      (results) => this.onGameFinished(results),
      difficulty,
      this.gameMode,
    );
  }

  onGameFrame(frame, routine) {
    const {
      currentTime, duration, refKps, playerKps, p2Kps,
      score, p2Score, combo, p2Combo,
      lastFeedback, p1FeedbackTs, p2LastFeedback, p2FeedbackTs,
    } = frame;

    const refCanvas = $('canvas-ref');
    const scaledRefKps = refKps
      ? scaleKpsToCanvas(refKps, routine.srcWidth || 640, routine.srcHeight || 480, refCanvas.width, refCanvas.height)
      : null;

    const playerCanvas = $('canvas-player');
    const scaledP1Kps = playerKps
      ? scaleKpsToCanvas(playerKps, 640, 480, playerCanvas.width, playerCanvas.height) : null;
    const scaledP2Kps = p2Kps
      ? scaleKpsToCanvas(p2Kps, 640, 480, playerCanvas.width, playerCanvas.height) : null;

    this.renderer.drawRef(scaledRefKps, this.engine.p1.currentScore);

    const dualCam = this.gameMode === '2p' && this.engine.p2VideoEl;
    if (dualCam) {
      // 듀얼 카메라: P1/P2 각자 캔버스에 렌더링
      this.renderer.drawPlayer(this.engine.playerVideoEl, scaledP1Kps, !!scaledP1Kps);
      const p2Canvas = $('canvas-p2');
      const scaledP2ForCanvas = this.engine.p2.currentKps
        ? scaleKpsToCanvas(this.engine.p2.currentKps, 640, 480, p2Canvas.width, p2Canvas.height) : null;
      this.renderer.drawP2(this.engine.p2VideoEl, scaledP2ForCanvas, !!scaledP2ForCanvas);
    } else {
      // 단일 카메라 or 1P: player 캔버스에 둘 다
      this.renderer.drawPlayer(this.engine.playerVideoEl, scaledP1Kps, !!scaledP1Kps, scaledP2Kps, !!scaledP2Kps);
    }

    // 점수 HUD
    const is2P = this.gameMode === '2p';
    if (is2P) {
      $('game-p1-score').textContent = score.toLocaleString();
      $('game-p2-score').textContent = p2Score.toLocaleString();
      if (combo >= 2) { $('game-p1-combo').textContent = `x${combo}`; $('game-p1-combo').classList.remove('hidden'); }
      else              $('game-p1-combo').classList.add('hidden');
      if (p2Combo >= 2) { $('game-p2-combo').textContent = `x${p2Combo}`; $('game-p2-combo').classList.remove('hidden'); }
      else               $('game-p2-combo').classList.add('hidden');
    } else {
      $('game-score').textContent = score.toLocaleString();
      if (combo >= 2) { $('game-combo').textContent = `x${combo}`; $('game-combo').classList.remove('hidden'); }
      else              $('game-combo').classList.add('hidden');
    }

    const pct = duration > 0 ? (currentTime / duration) * 100 : 0;
    $('game-progress-fill').style.width = `${Math.min(pct, 100)}%`;
    $('time-current').textContent = formatTime(currentTime);

    // 피드백 오버레이: eval 타임스탬프가 바뀔 때만 애니메이션 시작
    const LABELS = { PERFECT: '✦ PERFECT ✦', GREAT: '♪ GREAT!', GOOD: 'GOOD', MISS: 'MISS' };
    const applyFeedback = (elId, feedback, ts, tsKey) => {
      if (!feedback || ts === 0) return;
      if (this[tsKey] === ts) return; // 이미 이 eval을 처리함
      this[tsKey] = ts;
      const el = $(elId);
      el.textContent = LABELS[feedback] || feedback;
      // 애니메이션 재시작 (reflow 트릭)
      const base = elId === 'feedback-p2-overlay' ? 'feedback-overlay feedback-p2' : 'feedback-overlay';
      el.className = base;
      void el.offsetWidth;
      el.className = `${base} ${feedback.toLowerCase()} feedback-anim`;
    };
    applyFeedback('feedback-overlay', lastFeedback, p1FeedbackTs, '_lastP1FeedbackTs');
    if (is2P) applyFeedback('feedback-p2-overlay', p2LastFeedback, p2FeedbackTs, '_lastP2FeedbackTs');
  }

  onGameFinished(results) {
    this.engine.stopWebcam();
    this.showScreen('results');

    $('results-song-name').textContent = `${results.routineName}  ·  ${results.difficultyLabel || ''}`;

    const STARS = ['☆☆☆', '★☆☆', '★★☆', '★★★'];
    const STAR_COLORS = ['#555', '#ff4081', '#00b0ff', '#ffd700'];

    if (results.mode === '2p') {
      $('results-1p').classList.add('hidden');
      $('results-2p').classList.remove('hidden');

      const renderPlayer = (prefix, score, stars, maxCombo) => {
        $(prefix + '-stars').textContent = STARS[stars] || STARS[0];
        $(prefix + '-stars').style.color = STAR_COLORS[stars] || '#555';
        $(prefix + '-score').textContent = score.toLocaleString();
        $(prefix + '-combo').textContent = `최대 콤보 ${maxCombo}회`;
      };
      renderPlayer('r2p-p1', results.finalScore,   results.stars,   results.maxCombo);
      renderPlayer('r2p-p2', results.p2FinalScore, results.p2Stars, results.p2MaxCombo);

      // 승자 강조
      const p1Wins = results.finalScore >= results.p2FinalScore;
      document.querySelector('.r2p-p1').classList.toggle('winner', p1Wins);
      document.querySelector('.r2p-p2').classList.toggle('winner', !p1Wins);
      $('r2p-vs').textContent = results.finalScore === results.p2FinalScore ? 'DRAW' : 'VS';
    } else {
      $('results-1p').classList.remove('hidden');
      $('results-2p').classList.add('hidden');

      $('results-score').textContent = results.finalScore.toLocaleString();
      $('results-stars').textContent = STARS[results.stars] || STARS[0];
      $('results-stars').style.color = STAR_COLORS[results.stars] || '#555';

      const partNames = { leftArm: '왼팔', rightArm: '오른팔', leftLeg: '왼다리', rightLeg: '오른다리', torso: '상체' };
      const lines = Object.entries(results.partAvgs)
        .map(([k, v]) => `${partNames[k]}: ${Math.round(v * 100)}%`).join(' &nbsp;|&nbsp; ');
      $('results-breakdown').innerHTML = `최대 콤보 ${results.maxCombo}회<br>${lines}`;
    }
  }
}

// ===== Entry =====
const app = new App();
app.init().catch(err => {
  console.error(err);
  alert('초기화 중 오류가 발생했습니다: ' + err.message);
});
