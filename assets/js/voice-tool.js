(() => {
  const MAX_DURATION = 5.0;
  const MIN_DURATION = 0.1;
  const MAX_BYTES = 2 * 1024 * 1024;
  const ALLOWED_EXTS = new Set(["mp3", "m4a", "aac", "wav", "ogg", "opus", "flac"]);

  const MIME_BY_FMT = {
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    aac: "audio/aac",
    wav: "audio/wav",
    ogg: "audio/ogg",
    opus: "audio/opus",
    flac: "audio/flac",
  };

  // DOM elements
  const dropZone = document.getElementById("dropZone");
  const fileInput = document.getElementById("fileInput");
  const pickFileBtn = document.getElementById("pickFileBtn");
  const fileNameEl = document.getElementById("fileName");
  const fileMetaEl = document.getElementById("fileMeta");
  const fileStatusEl = document.getElementById("fileStatus");

  const waveFileNameEl = document.getElementById("waveFileName");
  const waveOrigDurEl = document.getElementById("waveOrigDur");
  const waveStage = document.getElementById("waveStage");
  const waveCanvas = document.getElementById("waveCanvas");
  const waveEmpty = document.getElementById("waveEmpty");
  const timelineEl = document.getElementById("timeline");

  const metricStartEl = document.getElementById("metricStart");
  const metricEndEl = document.getElementById("metricEnd");
  const metricLenEl = document.getElementById("metricLen");
  const metricSizeEl = document.getElementById("metricSize");

  const selectedFmtLabel = document.getElementById("selectedFmtLabel");
  const outFormatsEl = document.getElementById("outFormats");
  const previewBtn = document.getElementById("previewBtn");
  const previewBtnLabel = document.getElementById("previewBtnLabel");
  const previewHintEl = document.getElementById("previewHint");
  const specCheckEl = document.getElementById("specCheck");
  const specCheckText = document.getElementById("specCheckText");

  const exportSummaryEl = document.getElementById("exportSummary");
  const downloadBtn = document.getElementById("downloadBtn");
  const downloadBtnLabel = document.getElementById("downloadBtnLabel");
  const exportStatusEl = document.getElementById("exportStatus");

  // State
  let audioCtx = null;
  let ffmpegInstance = null;
  let ffmpegLoadPromise = null;

  let currentFile = null;       // File
  let currentBytes = null;      // Uint8Array
  let currentExt = "";          // e.g. "wav"
  let currentBaseName = "";     // without extension
  let audioBuffer = null;       // AudioBuffer
  let peaksDesktop = [];        // Float32Array normalized [0..1]
  let peaksMobile = [];
  let duration = 0;
  let startSec = 0;
  let endSec = 0;
  let outputFmt = "m4a";

  // Playback state
  let playingSource = null;
  let playStartedAtCtx = 0;
  let playStartOffset = 0;
  let playDuration = 0;
  let playRaf = 0;

  // Drag state
  let dragMode = null; // "left" | "right" | "move"
  let dragOriginX = 0;
  let dragOriginStart = 0;
  let dragOriginEnd = 0;

  let isBusy = false;

  function getExt(name) {
    const idx = name.lastIndexOf(".");
    if (idx < 0) return "";
    return name.slice(idx + 1).toLowerCase();
  }

  function getBaseName(name) {
    const idx = name.lastIndexOf(".");
    return idx > 0 ? name.slice(0, idx) : name;
  }

  function fmtTime(sec) {
    const clamped = Math.max(0, sec);
    const m = Math.floor(clamped / 60);
    const s = clamped - m * 60;
    const sStr = s < 10 ? "0" + s.toFixed(1) : s.toFixed(1);
    return m + ":" + sStr;
  }

  function fmtTick(sec) {
    const clamped = Math.max(0, Math.round(sec));
    const m = Math.floor(clamped / 60);
    const s = clamped % 60;
    return m + ":" + String(s).padStart(2, "0");
  }

  function fmtMB(bytes) {
    const mb = bytes / (1024 * 1024);
    if (mb < 0.01) return "0.01 MB";
    return mb.toFixed(2) + " MB";
  }

  function setStatus(text, type = "") {
    exportStatusEl.textContent = text;
    exportStatusEl.className = "export-status" + (type ? " " + type : "");
  }

  function ensureAudioCtx() {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audioCtx = new Ctx();
    }
    if (audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  async function ensureFFmpeg(onProgressText) {
    if (ffmpegInstance) return ffmpegInstance;
    if (ffmpegLoadPromise) return ffmpegLoadPromise;

    ffmpegLoadPromise = (async () => {
      if (!window.FFmpegWASM || !window.FFmpegWASM.FFmpeg) {
        throw new Error("轉檔引擎尚未載入，請重新整理頁面。");
      }
      if (onProgressText) onProgressText("正在載入本機轉檔引擎（首次約需數秒）…");
      const ffmpeg = new window.FFmpegWASM.FFmpeg();
      const coreURL = new URL("assets/ffmpeg/ffmpeg-core.js", window.location.href).href;
      const wasmURL = new URL("assets/ffmpeg/ffmpeg-core.wasm", window.location.href).href;
      await ffmpeg.load({ coreURL, wasmURL });
      ffmpegInstance = ffmpeg;
      return ffmpeg;
    })();

    try {
      return await ffmpegLoadPromise;
    } catch (err) {
      ffmpegLoadPromise = null;
      ffmpegInstance = null;
      throw err;
    }
  }

  function resetFFmpeg() {
    if (ffmpegInstance) {
      try { ffmpegInstance.terminate(); } catch {}
    }
    ffmpegInstance = null;
    ffmpegLoadPromise = null;
  }

  function computePeaks(buffer, barCount) {
    const chCount = buffer.numberOfChannels;
    const totalSamples = buffer.length;
    const step = Math.max(1, Math.floor(totalSamples / barCount));
    const channels = [];
    for (let c = 0; c < chCount; c++) {
      channels.push(buffer.getChannelData(c));
    }
    const peaks = new Float32Array(barCount);
    let maxVal = 0.001;
    for (let i = 0; i < barCount; i++) {
      const startIdx = i * step;
      const endIdx = Math.min(totalSamples, startIdx + step);
      let peak = 0;
      const stride = Math.max(1, Math.floor((endIdx - startIdx) / 256));
      for (let j = startIdx; j < endIdx; j += stride) {
        let sum = 0;
        for (let c = 0; c < chCount; c++) {
          sum += Math.abs(channels[c][j]);
        }
        const avg = sum / chCount;
        if (avg > peak) peak = avg;
      }
      peaks[i] = peak;
      if (peak > maxVal) maxVal = peak;
    }
    for (let i = 0; i < barCount; i++) {
      peaks[i] = Math.max(0.08, peaks[i] / maxVal);
    }
    return peaks;
  }

  function estimateBytes(durSec, fmt) {
    if (!durSec || durSec <= 0) return 0;
    const sr = audioBuffer ? audioBuffer.sampleRate : 44100;
    const ch = audioBuffer ? Math.min(2, audioBuffer.numberOfChannels) : 2;
    switch (fmt) {
      case "mp3": return Math.round(durSec * 16000 + 1024);
      case "m4a": return Math.round(durSec * 16000 + 2560);
      case "aac": return Math.round(durSec * 16000 + 1024);
      case "ogg": return Math.round(durSec * 14000 + 4096);
      case "opus": return Math.round(durSec * 12000 + 2048);
      case "wav": {
        const raw = Math.round(durSec * 44100 * ch * 2 + 44);
        return raw > MAX_BYTES ? Math.round(durSec * 22050 * 1 * 2 + 44) : raw;
      }
      case "flac": {
        const raw = Math.round(durSec * sr * ch * 2 * 0.55 + 8192);
        return raw > MAX_BYTES ? Math.round(durSec * 22050 * 1 * 2 * 0.55 + 8192) : raw;
      }
      default: return Math.round(durSec * 16000);
    }
  }

  function renderTimeline() {
    timelineEl.innerHTML = "";
    if (!duration) {
      const defaults = window.innerWidth <= 900 ? [0, 4, 8, 12] : [0, 2, 4, 6, 8, 10, 12];
      defaults.forEach((t) => {
        const sp = document.createElement("span");
        sp.style.left = ((t / 12) * 100) + "%";
        sp.textContent = fmtTick(t);
        timelineEl.appendChild(sp);
      });
      return;
    }
    const tickCount = window.innerWidth <= 900 ? 4 : 7;
    for (let i = 0; i < tickCount; i++) {
      const frac = i / (tickCount - 1);
      const t = frac * duration;
      const sp = document.createElement("span");
      sp.style.left = (frac * 100) + "%";
      sp.textContent = duration < 10 ? fmtTime(t) : fmtTick(t);
      timelineEl.appendChild(sp);
    }
  }

  function drawWaveform() {
    const rect = waveStage.getBoundingClientRect();
    const width = Math.max(200, Math.round(rect.width));
    const height = Math.max(100, Math.round(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    if (waveCanvas.width !== Math.round(width * dpr) || waveCanvas.height !== Math.round(height * dpr)) {
      waveCanvas.width = Math.round(width * dpr);
      waveCanvas.height = Math.round(height * dpr);
    }

    const ctx = waveCanvas.getContext("2d");
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const isMobile = width < 560;
    const peaks = audioBuffer ? (isMobile ? peaksMobile : peaksDesktop) : null;
    const barCount = peaks ? peaks.length : (isMobile ? 49 : 116);
    const bw = isMobile ? 3 : 4;

    // Subtle vertical grid lines
    ctx.strokeStyle = "rgba(237, 239, 242, 0.06)";
    ctx.lineWidth = 1;
    for (let i = 1; i < 6; i++) {
      const gx = (width * i) / 6;
      ctx.beginPath();
      ctx.moveTo(gx, 4);
      ctx.lineTo(gx, height - 4);
      ctx.stroke();
    }

    if (!audioBuffer || !duration) {
      // Placeholder muted wave bars when no file selected yet
      for (let i = 0; i < barCount; i++) {
        const t = (i + 0.5) / barCount;
        const x = t * width;
        const amp = 0.16 + 0.32 * Math.abs(Math.sin(i * 1.3 + 0.4) * Math.cos(i * 0.42));
        const bh = Math.max(5, amp * (height - 36));
        ctx.fillStyle = "rgba(85, 91, 101, 0.45)";
        drawRoundedRect(ctx, x - bw / 2, (height - bh) / 2, bw, bh, bw / 2);
        ctx.fill();
      }
      ctx.restore();
      return;
    }

    const startFrac = startSec / duration;
    const endFrac = endSec / duration;
    const x0 = Math.max(4, Math.min(width - 4, startFrac * width));
    const x1 = Math.max(x0 + 6, Math.min(width - 4, endFrac * width));

    // Selection highlight box
    ctx.fillStyle = "rgba(34, 197, 94, 0.10)";
    ctx.strokeStyle = "rgba(34, 197, 94, 0.70)";
    ctx.lineWidth = 1;
    drawRoundedRect(ctx, x0, 2, x1 - x0, height - 4, 4);
    ctx.fill();
    ctx.stroke();

    // Waveform bars
    for (let i = 0; i < barCount; i++) {
      const t = (i + 0.5) / barCount;
      const x = t * width;
      const amp = peaks[i];
      const bh = Math.max(5, amp * (height - 28));
      const inSelection = t >= startFrac && t <= endFrac;
      ctx.fillStyle = inSelection ? "#EDEFF2" : "#555B65";
      drawRoundedRect(ctx, x - bw / 2, (height - bh) / 2, bw, bh, bw / 2);
      ctx.fill();
    }

    // Playhead line if playing
    if (playingSource && audioCtx) {
      const elapsed = audioCtx.currentTime - playStartedAtCtx;
      if (elapsed >= 0 && elapsed <= playDuration) {
        const curSec = playStartOffset + elapsed;
        const px = (curSec / duration) * width;
        ctx.strokeStyle = "#4ADE80";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(px, 4);
        ctx.lineTo(px, height - 4);
        ctx.stroke();
      }
    }

    // Left & right green handles
    drawHandle(ctx, x0, height);
    drawHandle(ctx, x1, height);

    ctx.restore();
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  function drawHandle(ctx, x, height) {
    ctx.fillStyle = "#22C55E";
    drawRoundedRect(ctx, x - 4, 2, 8, height - 4, 4);
    ctx.fill();

    ctx.strokeStyle = "#06180B";
    ctx.lineWidth = 1.5;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(x, height / 2 - 9);
    ctx.lineTo(x, height / 2 + 9);
    ctx.stroke();
  }

  function updateUI() {
    selectedFmtLabel.textContent = "已選 " + outputFmt;
    outFormatsEl.querySelectorAll("button[data-fmt]").forEach((btn) => {
      const on = btn.dataset.fmt === outputFmt;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    });

    if (!audioBuffer || !duration) {
      metricStartEl.textContent = "0:00.0";
      metricEndEl.textContent = "0:00.0";
      metricLenEl.textContent = "—";
      metricLenEl.style.color = "";
      metricSizeEl.textContent = "—";
      previewBtn.disabled = true;
      downloadBtn.disabled = true;
      previewHintEl.textContent = "請先選擇音檔";
      exportSummaryEl.textContent = "尚未選擇音檔";
      specCheckEl.className = "passed";
      specCheckText.textContent = "匯入規格：5 秒以內、2 MB 以內";
      waveEmpty.style.display = "flex";
      drawWaveform();
      return;
    }

    waveEmpty.style.display = "none";
    const selDur = Math.max(0, endSec - startSec);
    const estBytes = estimateBytes(selDur, outputFmt);
    const durOk = selDur >= MIN_DURATION - 0.001 && selDur <= MAX_DURATION + 0.001;
    const sizeOk = estBytes <= MAX_BYTES;

    metricStartEl.textContent = fmtTime(startSec);
    metricEndEl.textContent = fmtTime(endSec);
    metricLenEl.textContent = selDur.toFixed(1) + " 秒";
    metricLenEl.style.color = durOk ? "#4ADE80" : "#F87171";
    metricSizeEl.textContent = fmtMB(estBytes);

    previewHintEl.textContent = "只播放選取的 " + selDur.toFixed(1) + " 秒";
    const outName = currentBaseName + "_裁切." + outputFmt;
    exportSummaryEl.textContent = outName + " ・ " + selDur.toFixed(1) + " 秒 ・ 約 " + fmtMB(estBytes);

    if (durOk && sizeOk) {
      specCheckEl.className = "passed";
      specCheckText.textContent = "符合規格：5 秒以內、2 MB 以內";
    } else if (!durOk) {
      specCheckEl.className = "passed err";
      specCheckText.textContent = "區間長度需介於 0.1 到 5.0 秒之間";
    } else {
      specCheckEl.className = "passed warn";
      specCheckText.textContent = "預估接近 2 MB 上限，下載時將自動微調取樣率以符合 2 MB 規格";
    }

    previewBtn.disabled = isBusy;
    downloadBtn.disabled = isBusy || !durOk;
    drawWaveform();
  }

  function stopPreview() {
    if (playingSource) {
      try { playingSource.stop(); } catch {}
      try { playingSource.disconnect(); } catch {}
      playingSource = null;
    }
    if (playRaf) {
      cancelAnimationFrame(playRaf);
      playRaf = 0;
    }
    previewBtnLabel.textContent = "播放試聽";
    drawWaveform();
  }

  function togglePreview() {
    if (!audioBuffer) return;
    if (playingSource) {
      stopPreview();
      return;
    }
    const ctx = ensureAudioCtx();
    const selDur = Math.max(MIN_DURATION, endSec - startSec);
    const src = ctx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(ctx.destination);
    playingSource = src;
    playStartOffset = startSec;
    playDuration = selDur;
    playStartedAtCtx = ctx.currentTime;
    previewBtnLabel.textContent = "停止試聽";

    src.onended = () => {
      if (playingSource === src) {
        stopPreview();
      }
    };
    src.start(0, startSec, selDur);

    const tick = () => {
      if (!playingSource) return;
      drawWaveform();
      playRaf = requestAnimationFrame(tick);
    };
    playRaf = requestAnimationFrame(tick);
  }

  async function decodeWithFFmpegFallback(bytes, ext) {
    const ffmpeg = await ensureFFmpeg((msg) => setStatus(msg));
    const inName = "decode_in." + (ext || "bin");
    const outName = "decode_out.wav";
    try {
      await ffmpeg.writeFile(inName, bytes.slice());
      const rc = await ffmpeg.exec(["-i", inName, "-vn", "-c:a", "pcm_s16le", "-ar", "44100", outName]);
      if (rc !== 0) {
        throw new Error("無法解碼這個音檔格式，請換一個檔案試試。");
      }
      const wavData = await ffmpeg.readFile(outName);
      const ctx = ensureAudioCtx();
      return await ctx.decodeAudioData(wavData.buffer.slice(wavData.byteOffset, wavData.byteOffset + wavData.byteLength));
    } finally {
      try { await ffmpeg.deleteFile(inName); } catch {}
      try { await ffmpeg.deleteFile(outName); } catch {}
    }
  }

  async function handleFile(file) {
    if (!file) return;
    stopPreview();

    const ext = getExt(file.name);
    if (!ALLOWED_EXTS.has(ext) && !(file.type && file.type.startsWith("audio/"))) {
      setStatus("不支援這個檔案格式。請選 mp3、m4a、aac、wav、ogg、opus 或 flac 音檔。", "err");
      return;
    }

    isBusy = true;
    setStatus("正在於瀏覽器本機解析音檔…");
    fileNameEl.textContent = file.name;
    fileMetaEl.textContent = "解析中…";
    fileStatusEl.textContent = "讀取中";
    updateUI();

    try {
      const arrBuf = await file.arrayBuffer();
      const bytes = new Uint8Array(arrBuf);
      const ctx = ensureAudioCtx();

      let decoded = null;
      try {
        decoded = await ctx.decodeAudioData(arrBuf.slice(0));
      } catch {
        // Fallback to client-side FFmpeg decoding (e.g. opus/flac/aac on browsers without native decoder)
        decoded = await decodeWithFFmpegFallback(bytes, ext || "bin");
      }

      if (!decoded || !decoded.duration || decoded.duration <= 0) {
        throw new Error("無法讀取這個音檔的長度，請換一個檔案試試。");
      }

      currentFile = file;
      currentBytes = bytes;
      currentExt = ALLOWED_EXTS.has(ext) ? ext : "wav";
      currentBaseName = getBaseName(file.name);
      audioBuffer = decoded;
      duration = decoded.duration;
      peaksDesktop = computePeaks(decoded, 116);
      peaksMobile = computePeaks(decoded, 49);

      // Default selection: up to 5.0 seconds from start (or centered if longer than 6s)
      if (duration <= MAX_DURATION) {
        startSec = 0;
        endSec = duration;
      } else {
        startSec = 0;
        endSec = MAX_DURATION;
      }

      fileNameEl.textContent = file.name;
      fileMetaEl.textContent = currentExt + " · " + duration.toFixed(1) + " 秒 · " + fmtMB(file.size);
      fileStatusEl.textContent = "已選取";
      waveFileNameEl.textContent = file.name;
      waveOrigDurEl.textContent = "原檔 " + duration.toFixed(1) + " 秒";

      renderTimeline();
      setStatus("音檔已在本機載入完成，可直接拖動綠色把手裁切並試聽。", "ok");
    } catch (err) {
      audioBuffer = null;
      duration = 0;
      fileMetaEl.textContent = "讀取失敗";
      fileStatusEl.textContent = "失敗";
      setStatus(err && err.message ? err.message : "無法讀取這個音檔，請換一個檔案試試。", "err");
    } finally {
      isBusy = false;
      updateUI();
    }
  }

  function setSelection(newStart, newEnd) {
    if (!duration) return;
    let s = Math.max(0, Math.min(duration, newStart));
    let e = Math.max(0, Math.min(duration, newEnd));
    if (e < s) [s, e] = [e, s];
    if (e - s > MAX_DURATION) {
      e = Math.min(duration, s + MAX_DURATION);
    }
    if (e - s < Math.min(MIN_DURATION, duration)) {
      e = Math.min(duration, s + Math.min(MIN_DURATION, duration));
      if (e - s < Math.min(MIN_DURATION, duration)) {
        s = Math.max(0, e - Math.min(MIN_DURATION, duration));
      }
    }
    startSec = s;
    endSec = e;
    stopPreview();
    updateUI();
  }

  // Pointer interaction on waveform
  function xToSec(clientX) {
    const rect = waveStage.getBoundingClientRect();
    const rel = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return rel * duration;
  }

  waveStage.addEventListener("pointerdown", (e) => {
    if (!audioBuffer || !duration) return;
    const rect = waveStage.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const x0 = (startSec / duration) * rect.width;
    const x1 = (endSec / duration) * rect.width;
    const hitRadius = 18;

    const distLeft = Math.abs(px - x0);
    const distRight = Math.abs(px - x1);

    if (distLeft <= hitRadius && distLeft <= distRight) {
      dragMode = "left";
    } else if (distRight <= hitRadius) {
      dragMode = "right";
    } else if (px > x0 && px < x1) {
      dragMode = "move";
    } else {
      // Clicked outside: move selection center near click
      const clickSec = xToSec(e.clientX);
      const len = Math.min(MAX_DURATION, endSec - startSec || Math.min(MAX_DURATION, duration));
      let s = clickSec - len / 2;
      if (s < 0) s = 0;
      if (s + len > duration) s = Math.max(0, duration - len);
      setSelection(s, Math.min(duration, s + len));
      dragMode = "move";
    }

    dragOriginX = e.clientX;
    dragOriginStart = startSec;
    dragOriginEnd = endSec;
    stopPreview();
    try { waveStage.setPointerCapture(e.pointerId); } catch {}
  });

  waveStage.addEventListener("pointermove", (e) => {
    if (!dragMode || !audioBuffer || !duration) return;
    const rect = waveStage.getBoundingClientRect();
    const deltaSec = ((e.clientX - dragOriginX) / rect.width) * duration;
    const minLen = Math.min(MIN_DURATION, duration);

    if (dragMode === "left") {
      let s = Math.max(0, Math.min(dragOriginEnd - minLen, dragOriginStart + deltaSec));
      let en = dragOriginEnd;
      if (en - s > MAX_DURATION) {
        en = s + MAX_DURATION;
      }
      startSec = s;
      endSec = en;
    } else if (dragMode === "right") {
      let en = Math.min(duration, Math.max(dragOriginStart + minLen, dragOriginEnd + deltaSec));
      let s = dragOriginStart;
      if (en - s > MAX_DURATION) {
        s = en - MAX_DURATION;
      }
      startSec = s;
      endSec = en;
    } else if (dragMode === "move") {
      const len = dragOriginEnd - dragOriginStart;
      let s = dragOriginStart + deltaSec;
      if (s < 0) s = 0;
      if (s + len > duration) s = Math.max(0, duration - len);
      startSec = s;
      endSec = Math.min(duration, s + len);
    }

    updateUI();
  });

  function endDrag(e) {
    if (!dragMode) return;
    dragMode = null;
    try { waveStage.releasePointerCapture(e.pointerId); } catch {}
  }
  waveStage.addEventListener("pointerup", endDrag);
  waveStage.addEventListener("pointercancel", endDrag);

  // Build FFmpeg args for each of the 7 formats
  function buildEncodeArgs(inName, outName, fmt, ssStr, durStr, compact) {
    const base = ["-i", inName, "-ss", ssStr, "-t", durStr, "-vn"];
    switch (fmt) {
      case "mp3":
        return [...base, "-c:a", "libmp3lame", "-b:a", compact ? "96k" : "128k", outName];
      case "m4a":
        return [...base, "-c:a", "aac", "-b:a", compact ? "96k" : "128k", "-movflags", "+faststart", outName];
      case "aac":
        return [...base, "-c:a", "aac", "-b:a", compact ? "96k" : "128k", "-f", "adts", outName];
      case "wav":
        return compact
          ? [...base, "-c:a", "pcm_s16le", "-ar", "22050", "-ac", "1", outName]
          : [...base, "-c:a", "pcm_s16le", "-ar", "44100", outName];
      case "ogg":
        return [...base, "-c:a", "libvorbis", "-q:a", compact ? "3" : "4", outName];
      case "opus":
        return [...base, "-c:a", "libopus", "-ac", "1", "-ar", "48000", "-b:a", compact ? "64k" : "96k", outName];
      case "flac":
        return compact
          ? [...base, "-c:a", "flac", "-ar", "22050", "-ac", "1", outName]
          : [...base, "-c:a", "flac", outName];
      default:
        throw new Error("不支援的輸出格式：" + fmt);
    }
  }

  async function runExport() {
    if (!currentBytes || !audioBuffer || isBusy) return;
    stopPreview();

    const selDur = Math.min(MAX_DURATION, Math.max(MIN_DURATION, endSec - startSec));
    const ssStr = startSec.toFixed(3);
    const durStr = selDur.toFixed(3);
    const fmt = outputFmt;
    const inName = "input." + (currentExt || "bin");
    const outName = "output." + fmt;
    const downloadFileName = currentBaseName + "_裁切." + fmt;

    isBusy = true;
    downloadBtn.disabled = true;
    previewBtn.disabled = true;
    downloadBtnLabel.textContent = "轉檔處理中…";
    setStatus("準備於瀏覽器本機裁切並轉檔…");

    try {
      const ffmpeg = await ensureFFmpeg((msg) => setStatus(msg));
      setStatus("正在裁切並轉換為 " + fmt.toUpperCase() + "…");

      await ffmpeg.writeFile(inName, currentBytes.slice());

      let args = buildEncodeArgs(inName, outName, fmt, ssStr, durStr, false);
      let rc = await ffmpeg.exec(args);
      if (rc !== 0) {
        throw new Error("轉檔失敗（代碼 " + rc + "），請嘗試其他格式或重新選擇音檔。");
      }

      let outData = await ffmpeg.readFile(outName);
      if (outData.length > MAX_BYTES) {
        // Automatically retry with compact profile so output stays <= 2 MB
        setStatus("檔案略大於 2 MB，自動調整取樣率以符合 BAIZE 2 MB 規格…");
        try { await ffmpeg.deleteFile(outName); } catch {}
        args = buildEncodeArgs(inName, outName, fmt, ssStr, durStr, true);
        rc = await ffmpeg.exec(args);
        if (rc !== 0) {
          throw new Error("壓縮調整失敗，請改選 m4a 或 mp3 格式。");
        }
        outData = await ffmpeg.readFile(outName);
      }

      // Cleanup virtual FS
      try { await ffmpeg.deleteFile(inName); } catch {}
      try { await ffmpeg.deleteFile(outName); } catch {}

      if (outData.length > MAX_BYTES) {
        throw new Error("輸出檔案仍超過 2 MB，請縮短裁切長度或改選 m4a / mp3 格式。");
      }

      const blob = new Blob([outData], { type: MIME_BY_FMT[fmt] || "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = downloadFileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);

      setStatus(
        "已完成並開始下載：" + downloadFileName + "（" + selDur.toFixed(1) + " 秒・" + fmtMB(outData.length) + "，100% 本機處理未上傳）",
        "ok"
      );
    } catch (err) {
      resetFFmpeg();
      setStatus(err && err.message ? err.message : "轉檔發生錯誤，請再試一次。", "err");
    } finally {
      isBusy = false;
      downloadBtnLabel.textContent = "下載音檔";
      updateUI();
    }
  }

  // Event bindings
  pickFileBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleFile(file);
    fileInput.value = "";
  });

  ["dragenter", "dragover"].forEach((ev) => {
    dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.add("dragover");
    });
  });
  ["dragleave", "drop"].forEach((ev) => {
    dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove("dragover");
    });
  });
  dropZone.addEventListener("drop", (e) => {
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleFile(file);
  });

  outFormatsEl.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-fmt]");
    if (!btn || isBusy) return;
    outputFmt = btn.dataset.fmt;
    updateUI();
  });

  previewBtn.addEventListener("click", togglePreview);
  downloadBtn.addEventListener("click", runExport);

  window.addEventListener("resize", () => {
    renderTimeline();
    drawWaveform();
  });

  // Expose state helpers for automated verification
  window.__baizeTool = {
    getState: () => ({
      loaded: Boolean(audioBuffer),
      duration,
      startSec,
      endSec,
      outputFmt,
      isBusy,
    }),
    setSelection,
  };

  renderTimeline();
  updateUI();
})();
