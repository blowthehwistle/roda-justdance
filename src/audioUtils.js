// 영상 blob에서 오디오 트랙만 추출 (MediaRecorder, 실시간이지만 메모리 안전)
export function extractAudioTrack(videoBlob, onProgress) {
  return new Promise((resolve, reject) => {
    const url   = URL.createObjectURL(videoBlob);
    const video = document.createElement('video');
    video.src   = url;
    video.muted = true; // 소리 없이 재생 (추출용)
    video.preload = 'auto';

    video.onloadedmetadata = () => {
      let stream;
      try { stream = video.captureStream(); }
      catch { URL.revokeObjectURL(url); resolve(null); return; }

      const audioTracks = stream.getAudioTracks();
      if (!audioTracks.length) { URL.revokeObjectURL(url); resolve(null); return; }

      const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4']
        .find(t => MediaRecorder.isTypeSupported(t)) || '';

      const recorder = new MediaRecorder(new MediaStream(audioTracks), mimeType ? { mimeType } : {});
      const chunks   = [];

      recorder.ondataavailable = e => { if (e.data.size > 0) chunks.push(e.data); };
      recorder.onstop = () => {
        URL.revokeObjectURL(url);
        resolve(new Blob(chunks, { type: recorder.mimeType }));
      };
      recorder.onerror = e => { URL.revokeObjectURL(url); reject(e.error); };

      recorder.start(500);
      video.play().catch(reject);

      video.ontimeupdate = () => onProgress?.(video.currentTime, video.duration);
      video.onended      = () => { recorder.stop(); };
      video.onerror      = () => { recorder.stop(); reject(new Error('영상 재생 오류')); };
    };

    video.onerror = () => { URL.revokeObjectURL(url); reject(new Error('영상 로드 오류')); };
  });
}

// Blob → base64 문자열
export function blobToBase64(blob) {
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onload  = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
}

// base64 문자열 → Blob
export async function base64ToBlob(dataUrl) {
  const res  = await fetch(dataUrl);
  return res.blob();
}
