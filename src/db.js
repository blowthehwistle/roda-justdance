const DB_NAME = 'HymnDanceDB';
const DB_VERSION = 1;

let db = null;

function openDB() {
  if (db) return Promise.resolve(db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = e => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('routines')) {
        d.createObjectStore('routines', { keyPath: 'id', autoIncrement: true });
      }
      if (!d.objectStoreNames.contains('audioFiles')) {
        d.createObjectStore('audioFiles', { keyPath: 'routineId' });
      }
    };
    req.onsuccess = e => { db = e.target.result; resolve(db); };
    req.onerror = e => reject(e.target.error);
  });
}

// 트랜잭션 참조를 보존해 onerror/onabort 를 모두 잡는 헬퍼
function txOp(storeNames, mode, fn) {
  const names = Array.isArray(storeNames) ? storeNames : [storeNames];
  return new Promise((resolve, reject) => {
    const trans = db.transaction(names, mode);
    trans.onerror = e => reject(e.target.error);
    trans.onabort  = () => reject(new Error('트랜잭션이 중단됐습니다 (저장 공간 부족?)'));
    fn(names.length === 1
      ? trans.objectStore(names[0])
      : names.reduce((o, n) => ({ ...o, [n]: trans.objectStore(n) }), {}),
      resolve, reject);
  });
}

// 포즈 메타데이터만 저장 (빠름) → id 반환
export async function saveRoutine(routineData) {
  await openDB();
  const routine = {
    name:       routineData.name,
    difficulty: routineData.difficulty || '중',
    year:       routineData.year || null,
    duration:   routineData.duration,
    frameCount: routineData.poses.length,
    poses:      routineData.poses,
    srcWidth:   routineData.srcWidth  || 640,
    srcHeight:  routineData.srcHeight || 480,
    createdAt:  new Date().toISOString(),
    audioReady: false, // 영상 저장 완료 여부
  };

  return txOp('routines', 'readwrite', (store, resolve) => {
    const req = store.add(routine);
    req.onsuccess = e => resolve(e.target.result);
  });
}

// 영상 blob 저장 (느림 — 백그라운드에서 호출)
export async function saveRoutineAudio(routineId, audioBlob) {
  await openDB();
  await txOp('audioFiles', 'readwrite', (store, resolve) => {
    const req = store.put({ routineId, blob: audioBlob });
    req.onsuccess = () => resolve();
  });
  // 완료 표시
  return txOp('routines', 'readwrite', (store, resolve) => {
    const getReq = store.get(routineId);
    getReq.onsuccess = e => {
      const r = e.target.result;
      if (r) { r.audioReady = true; store.put(r); }
      resolve();
    };
  });
}

export async function getRoutineList() {
  await openDB();
  return txOp('routines', 'readonly', (store, resolve) => {
    const req = store.getAll();
    req.onsuccess = e => {
      const list = (e.target.result || []).map(r => ({
        id:         r.id,
        name:       r.name,
        difficulty: r.difficulty || '중',
        year:       r.year || null,
        duration:   r.duration,
        frameCount: r.frameCount,
        createdAt:  r.createdAt,
        audioReady: r.audioReady ?? true, // 기존 루틴은 true로 간주
      }));
      resolve(list);
    };
  });
}

export async function getRoutine(id) {
  await openDB();
  return txOp('routines', 'readonly', (store, resolve) => {
    const req = store.get(id);
    req.onsuccess = e => resolve(e.target.result);
  });
}

export async function getAudio(routineId) {
  await openDB();
  return txOp('audioFiles', 'readonly', (store, resolve) => {
    const req = store.get(routineId);
    req.onsuccess = e => resolve(e.target.result ? e.target.result.blob : null);
  });
}

export async function updateRoutineDifficulty(id, difficulty) {
  await openDB();
  return txOp('routines', 'readwrite', (store, resolve, reject) => {
    const getReq = store.get(id);
    getReq.onsuccess = e => {
      const routine = e.target.result;
      if (!routine) { reject(new Error('루틴을 찾을 수 없습니다')); return; }
      routine.difficulty = difficulty;
      const putReq = store.put(routine);
      putReq.onsuccess = () => resolve();
    };
  });
}

export async function updateRoutineYear(id, year) {
  await openDB();
  return txOp('routines', 'readwrite', (store, resolve, reject) => {
    const getReq = store.get(id);
    getReq.onsuccess = e => {
      const routine = e.target.result;
      if (!routine) { reject(new Error('루틴을 찾을 수 없습니다')); return; }
      routine.year = year;
      const putReq = store.put(routine);
      putReq.onsuccess = () => resolve();
    };
  });
}

// 루틴별 포즈 데이터만 내보내기 (영상 제외 — 별도 다운로드)
export async function exportRoutinePoses(routineId) {
  await openDB();
  const r = await getRoutine(routineId);
  if (!r) throw new Error('루틴을 찾을 수 없습니다');
  const { id: _id, ...rest } = r;
  return { version: 2, routine: rest };
}

// 루틴 영상 blob 직접 반환 (URL.createObjectURL로 다운로드)
export async function getAudioBlob(routineId) {
  return getAudio(routineId);
}

// 포즈 JSON에서 루틴 복원 (영상 없이)
export async function importRoutineFromJson(data) {
  if (!data?.routine) throw new Error('올바른 루틴 파일이 아닙니다 (.rjd)');
  const r = data.routine;
  return saveRoutine({
    name: r.name, difficulty: r.difficulty, year: r.year,
    duration: r.duration, poses: r.poses,
    srcWidth: r.srcWidth, srcHeight: r.srcHeight,
  });
}

export async function deleteRoutine(id) {
  await openDB();
  await txOp('routines',   'readwrite', (store, resolve) => {
    const req = store.delete(id); req.onsuccess = () => resolve();
  });
  await txOp('audioFiles', 'readwrite', (store, resolve) => {
    const req = store.delete(id); req.onsuccess = () => resolve();
  });
}
