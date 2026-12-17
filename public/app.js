const state = {
  items: [],
  activeId: null,
  currentImageObj: null,
  currentImageSrc: null,
  draggingRoi: false,
  dragStart: null,
  activeView: 'full',
  zoomLevel: 1,
  panX: 0,
  panY: 0,
  panning: false,
  panStart: null,
  previewAbortCtrl: null
};

const els = {
  dropzone: document.getElementById('dropzone'),
  fileInput: document.getElementById('fileInput'),
  browseUploadBtn: document.getElementById('browseUploadBtn'),
  nativePickBtn: document.getElementById('nativePickBtn'),
  localPathInput: document.getElementById('localPathInput'),
  loadPathBtn: document.getElementById('loadPathBtn'),
  queueFilesWrap: document.getElementById('queueFilesWrap'),
  fileCount: document.getElementById('fileCount'),
  fileList: document.getElementById('fileList'),
  clearQueueBtn: document.getElementById('clearQueueBtn'),

  tabBtns: Array.from(document.querySelectorAll('.tab-btn')),
  viewFull: document.getElementById('viewFull'),
  viewLoupe: document.getElementById('viewLoupe'),
  viewRoi: document.getElementById('viewRoi'),

  mediaMetaText: document.getElementById('mediaMetaText'),
  videoScrubberWrap: document.getElementById('videoScrubberWrap'),
  tsSlider: document.getElementById('tsSlider'),
  tsLabel: document.getElementById('tsLabel'),

  emptyFull: document.getElementById('emptyFull'),
  fullSplitStage: document.getElementById('fullSplitStage'),
  fullBeforeImg: document.getElementById('fullBeforeImg'),
  fullAfterImg: document.getElementById('fullAfterImg'),
  fullBeforeClip: document.getElementById('fullBeforeClip'),
  fullSplitLine: document.getElementById('fullSplitLine'),
  fullBeforeTag: document.getElementById('fullBeforeTag'),
  fullAfterTag: document.getElementById('fullAfterTag'),
  fullSplitSlider: document.getElementById('fullSplitSlider'),
  fullSplitRightLabel: document.getElementById('fullSplitRightLabel'),
  zoomBtns: Array.from(document.querySelectorAll('.zoom-btn')),

  emptyLoupe: document.getElementById('emptyLoupe'),
  loupeBefore: document.getElementById('loupeBefore'),
  loupeAfter: document.getElementById('loupeAfter'),
  loupeBeforeClip: document.getElementById('loupeBeforeClip'),
  loupeDivider: document.getElementById('loupeDivider'),
  splitSlider: document.getElementById('splitSlider'),

  fullCanvas: document.getElementById('fullCanvas'),
  emptyStage: document.getElementById('emptyStage'),

  detectBadge: document.getElementById('detectBadge'),
  modeSelect: document.getElementById('modeSelect'),
  coordX: document.getElementById('coordX'),
  coordY: document.getElementById('coordY'),
  coordW: document.getElementById('coordW'),
  coordH: document.getElementById('coordH'),
  gainSlider: document.getElementById('gainSlider'),
  gainVal: document.getElementById('gainVal'),
  deRingCheck: document.getElementById('deRingCheck'),
  forceCheck: document.getElementById('forceCheck'),

  autoEnhanceCheck: document.getElementById('autoEnhanceCheck'),
  enhanceBadge: document.getElementById('enhanceBadge'),
  enhanceStrengthSelect: document.getElementById('enhanceStrengthSelect'),
  upscaleWrap: document.getElementById('upscaleWrap'),
  upscaleSelect: document.getElementById('upscaleSelect'),

  bgRemoveWrap: document.getElementById('bgRemoveWrap'),
  removeBgCheck: document.getElementById('removeBgCheck'),
  outputExtBadge: document.getElementById('outputExtBadge'),
  imageQualityWrap: document.getElementById('imageQualityWrap'),
  imageQualitySelect: document.getElementById('imageQualitySelect'),
  videoPresetWrap: document.getElementById('videoPresetWrap'),
  videoPresetSelect: document.getElementById('videoPresetSelect'),
  videoTimeRangesWrap: document.getElementById('videoTimeRangesWrap'),
  timeRangesInput: document.getElementById('timeRangesInput'),

  refreshPreviewBtn: document.getElementById('refreshPreviewBtn'),
  processBtn: document.getElementById('processBtn'),
  processAllBtn: document.getElementById('processAllBtn'),
  downloadAllBtn: document.getElementById('downloadAllBtn'),
  clearCompletedBtn: document.getElementById('clearCompletedBtn'),
  completedCountPill: document.getElementById('completedCountPill'),
  jobsList: document.getElementById('jobsList')
};

const completedJobs = new Map();

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  return `${v.toFixed(u === 0 ? 0 : 1)} ${units[u]}`;
}

function formatDuration(sec) {
  if (!sec) return '0:00';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

// View Tabs
els.tabBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    state.activeView = btn.dataset.view;
    els.tabBtns.forEach((b) => b.classList.toggle('active', b === btn));
    els.viewFull.classList.toggle('hidden', state.activeView !== 'full');
    els.viewLoupe.classList.toggle('hidden', state.activeView !== 'loupe');
    els.viewRoi.classList.toggle('hidden', state.activeView !== 'roi');
    if (state.activeView === 'roi') drawFullCanvas();
  });
});

// Upload & File Picker
els.browseUploadBtn.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', (e) => handleFiles(Array.from(e.target.files || [])));

els.dropzone.addEventListener('dragover', (e) => { e.preventDefault(); els.dropzone.classList.add('dragover'); });
els.dropzone.addEventListener('dragleave', () => els.dropzone.classList.remove('dragover'));
els.dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  els.dropzone.classList.remove('dragover');
  handleFiles(Array.from(e.dataTransfer?.files || []));
});

els.nativePickBtn.addEventListener('click', async () => {
  const res = await fetch('/api/pick-file', { method: 'POST' });
  const data = await res.json();
  if (data.error) return alert(data.error);
  if (data.cancelled) return;
  await addAndInspect({ filePath: data.filePath, displayName: data.originalName, sizeBytes: data.sizeBytes });
});

els.loadPathBtn.addEventListener('click', async () => {
  const filePath = els.localPathInput.value.trim();
  if (filePath) await addAndInspect({ filePath });
});

els.clearQueueBtn.addEventListener('click', () => {
  state.items = [];
  state.activeId = null;
  renderFileList();
  els.processBtn.disabled = true;
  els.refreshPreviewBtn.disabled = true;
  els.emptyFull.classList.remove('hidden');
  els.fullAfterImg.classList.add('hidden');
  els.fullBeforeClip.classList.add('hidden');
  els.fullSplitLine.classList.add('hidden');
  els.fullBeforeTag.classList.add('hidden');
  els.fullAfterTag.classList.add('hidden');
});

async function handleFiles(files) {
  if (!files || files.length === 0) return;
  const total = files.length;
  const hadActive = Boolean(state.activeId);
  let completed = 0;

  const processOne = async (file, idx) => {
    els.detectBadge.textContent = `Uploading & Analyzing (${completed}/${total})...`;
    const res = await fetch(`/api/upload-raw?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      body: file
    });
    const uploaded = await res.json();
    if (uploaded.error) {
      alert(uploaded.error);
      completed++;
      return;
    }
    const wantPreview = !hadActive && idx === 0;
    await addAndInspect({
      uploadName: uploaded.uploadName,
      filePath: uploaded.filePath,
      displayName: uploaded.originalName,
      sizeBytes: uploaded.sizeBytes,
      skipPreview: !wantPreview
    }, { activate: wantPreview });
    completed++;
    if (total > 1 && completed < total) {
      els.detectBadge.textContent = `Analyzed ${completed}/${total}...`;
    }
  };

  // Run upload + analysis in parallel (up to 4 workers) and defer background 3x preview rendering until clicked
  const workerCount = Math.min(4, total);
  let cursor = 0;
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < total) {
      const idx = cursor++;
      await processOne(files[idx], idx);
    }
  }));

  if (!state.activeId && state.items.length > 0) {
    setActiveItem(state.items[0].id);
  }
}

async function addAndInspect(source, opts = {}) {
  const activate = opts.activate !== false;
  if (activate) {
    els.detectBadge.textContent = 'Analyzing...';
    els.detectBadge.className = 'status-pill';
  }
  const res = await fetch('/api/inspect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(source)
  });
  const data = await res.json();
  if (data.error) {
    if (activate) els.detectBadge.textContent = 'Error';
    return alert(data.error);
  }

  const item = {
    id: `${Date.now()}_${Math.random().toString(16).slice(2, 7)}`,
    filePath: data.filePath,
    uploadName: source.uploadName || null,
    displayName: data.displayName,
    mediaType: data.mediaType,
    sizeBytes: data.sizeBytes,
    inspectData: data
  };
  state.items.push(item);
  if (activate) {
    setActiveItem(item.id);
  } else {
    renderFileList();
  }
}

function renderFileList() {
  els.fileCount.textContent = String(state.items.length);
  els.queueFilesWrap.classList.toggle('hidden', state.items.length === 0);
  els.processAllBtn.classList.toggle('hidden', state.items.length < 2);
  els.fileList.innerHTML = '';

  for (const item of state.items) {
    const li = document.createElement('li');
    li.className = `file-item ${item.id === state.activeId ? 'active' : ''}`;
    li.innerHTML = `<span>${item.mediaType === 'video' ? '🎬' : '🖼️'} ${escapeHtml(item.displayName)}</span><span class="muted">${formatBytes(item.sizeBytes)}</span>`;
    li.addEventListener('click', () => setActiveItem(item.id));
    els.fileList.appendChild(li);
  }
}

function updateOutputBadge(item) {
  if (!item) {
    els.outputExtBadge.textContent = 'Output: AUTO';
    return;
  }
  if (item.mediaType === 'video') {
    els.outputExtBadge.textContent = 'Output: Video';
    return;
  }
  if (els.removeBgCheck.checked) {
    els.outputExtBadge.textContent = 'Output: .PNG (Transparent)';
    els.outputExtBadge.className = 'status-pill ok';
    return;
  }
  const qm = els.imageQualitySelect.value;
  const fmt = String(item.inspectData.analysis?.format || '').toLowerCase();
  if (qm === 'jpeg' || (qm === 'auto' && (fmt === 'webp' || fmt === 'jpeg' || fmt === 'jpg'))) {
    els.outputExtBadge.textContent = fmt === 'webp' ? 'WebP → .JPG' : 'Output: .JPG (Q100)';
    els.outputExtBadge.className = 'status-pill blue';
  } else {
    els.outputExtBadge.textContent = 'Output: .PNG (Lossless)';
    els.outputExtBadge.className = 'status-pill ok';
  }
}

function setActiveItem(id) {
  state.activeId = id;
  renderFileList();
  const item = state.items.find((x) => x.id === id);
  if (!item) return;

  const d = item.inspectData;
  const isVideo = d.mediaType === 'video';
  els.imageQualityWrap.classList.toggle('hidden', isVideo);
  els.bgRemoveWrap.classList.toggle('hidden', isVideo);
  els.upscaleWrap.classList.toggle('hidden', isVideo);
  els.videoPresetWrap.classList.toggle('hidden', !isVideo);
  els.videoTimeRangesWrap.classList.toggle('hidden', !isVideo);
  els.videoScrubberWrap.classList.toggle('hidden', !isVideo);

  els.refreshPreviewBtn.disabled = false;
  els.processBtn.disabled = false;

  if (isVideo) {
    const p = d.probe;
    els.mediaMetaText.textContent = `${p.width}×${p.height} • ${p.fps} fps • ${formatDuration(p.duration)} • ${p.codec.toUpperCase()}`;
    els.tsSlider.max = String(Math.max(0.5, p.duration - 0.1));
    const initTs = Math.min(p.duration * 0.25, Math.max(0, p.duration - 0.5));
    els.tsSlider.value = initTs.toFixed(1);
    els.tsLabel.textContent = `${Number(els.tsSlider.value).toFixed(1)}s`;
  } else {
    const a = d.analysis;
    els.mediaMetaText.textContent = `${a.width}×${a.height} • ${String(a.format).toUpperCase()} • ${formatBytes(d.sizeBytes)}`;
  }

  const det = isVideo ? d.analysis : d.analysis.detection;
  const reg = isVideo ? d.analysis.region : det.config;
  if (reg) {
    els.coordX.value = reg.x;
    els.coordY.value = reg.y;
    els.coordW.value = reg.width;
    els.coordH.value = reg.height;
    const g = reg.alphaGain || d.analysis.alphaGain || 1.0;
    els.gainSlider.value = Number(g).toFixed(2);
    els.gainVal.textContent = Number(g).toFixed(2);
  }

  if (det.detected) {
    const wmCount = det.count || (det.regions?.length || 1);
    let label = wmCount > 1
      ? `${wmCount} Watermarks (${Math.round(det.confidence * 100)}%)`
      : `Watermark (${Math.round(det.confidence * 100)}%)`;
    if (isVideo && d.analysis.kind === 'temporal-extracted') label = `Temporal Matte (${Math.round(det.confidence * 100)}%)`;
    else if (isVideo && d.analysis.recommendedMode === 'sparkle-inpaint') {
      label = wmCount > 1
        ? `${wmCount} Video Sparkles (${Math.round(det.confidence * 100)}%)`
        : `Video Sparkle Clean (${Math.round(det.confidence * 100)}%)`;
    }
    els.detectBadge.textContent = label;
    els.detectBadge.className = 'status-pill ok';
  } else {
    els.detectBadge.textContent = `Low Conf (${Math.round((det.confidence || 0) * 100)}%)`;
    els.detectBadge.className = 'status-pill warn';
  }

  updateOutputBadge(item);
  if (d.preview) {
    applyPreviewToStage(d, d.preview);
    // If controls differ from default /api/inspect (e.g. BG remove checked or upscale != 3), immediately refresh
    if (!isVideo && (els.removeBgCheck.checked || !els.autoEnhanceCheck.checked || els.enhanceStrengthSelect.value !== 'balanced' || els.upscaleSelect.value !== '3')) {
      refreshPreview();
    }
  } else {
    refreshPreview();
  }
}

function applyPreviewToStage(inspectData, preview) {
  if (preview.beforeDataUrl && preview.afterDataUrl) {
    els.emptyLoupe.classList.add('hidden');
    els.loupeBefore.src = preview.beforeDataUrl;
    els.loupeAfter.src = preview.afterDataUrl;
    els.loupeBefore.classList.remove('hidden');
    els.loupeAfter.classList.remove('hidden');
    els.loupeBeforeClip.classList.remove('hidden');
    els.loupeDivider.classList.remove('hidden');
  }

  const fullBefore = preview.fullBeforeDataUrl || preview.frameDataUrl || `/api/media?filePath=${encodeURIComponent(inspectData.filePath)}`;
  const fullAfter = preview.fullAfterDataUrl || preview.frameDataUrl || fullBefore;

  if (inspectData.mediaType === 'image' && preview.outputWidth && preview.outputHeight) {
    const a = inspectData.analysis;
    const sf = preview.scaleFactor || 1;
    const resText = sf > 1
      ? `${a.width}×${a.height} → ${preview.outputWidth}×${preview.outputHeight} (${sf}×)`
      : `${a.width}×${a.height}`;
    els.mediaMetaText.textContent = `${resText} • ${String(a.format).toUpperCase()} • ${formatBytes(inspectData.sizeBytes)}`;
    els.fullSplitRightLabel.textContent = sf > 1
      ? `After (${sf}× • ${preview.outputWidth}×${preview.outputHeight}) →`
      : 'After (1× Original Size) →';
    els.fullAfterTag.textContent = sf === 3
      ? `3× Ultra HD (${preview.outputWidth}×${preview.outputHeight})`
      : sf === 2
        ? `2× HD (${preview.outputWidth}×${preview.outputHeight})`
        : `1× (${preview.outputWidth}×${preview.outputHeight})`;
  } else {
    if (inspectData.mediaType === 'video') {
      const p = inspectData.probe;
      els.mediaMetaText.textContent = `${p.width}×${p.height} • ${p.fps} fps • ${formatDuration(p.duration)} • ${p.codec.toUpperCase()}`;
    } else {
      const a = inspectData.analysis;
      els.mediaMetaText.textContent = `${a.width}×${a.height} • ${String(a.format).toUpperCase()} • ${formatBytes(inspectData.sizeBytes)}`;
    }
    els.fullSplitRightLabel.textContent = 'After (Enhanced & Cleaned) →';
    els.fullAfterTag.textContent = 'Enhanced & Cleaned';
  }

  els.emptyFull.classList.add('hidden');
  els.fullBeforeImg.src = fullBefore;
  els.fullAfterImg.src = fullAfter;
  els.fullAfterImg.classList.remove('hidden');
  els.fullBeforeClip.classList.remove('hidden');
  els.fullSplitLine.classList.remove('hidden');
  els.fullBeforeTag.classList.remove('hidden');
  els.fullAfterTag.classList.remove('hidden');
  updateFullZoomTransform();

  const targetSrc = (inspectData.mediaType === 'video' && preview.frameDataUrl)
    ? preview.frameDataUrl
    : `/api/media?filePath=${encodeURIComponent(inspectData.filePath)}`;

  if (state.currentImageSrc === targetSrc && state.currentImageObj) {
    drawFullCanvas();
    return;
  }

  const img = new Image();
  img.onload = () => {
    state.currentImageObj = img;
    state.currentImageSrc = targetSrc;
    els.emptyStage.classList.add('hidden');
    drawFullCanvas();
  };
  img.src = targetSrc;
}

function drawFullCanvas() {
  const img = state.currentImageObj;
  if (!img) return;
  const canvas = els.fullCanvas;
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);

  const x = Number(els.coordX.value) || 0;
  const y = Number(els.coordY.value) || 0;
  const w = Number(els.coordW.value) || 48;
  const h = Number(els.coordH.value) || 48;

  ctx.save();
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = Math.max(2, Math.round(canvas.width / 420));
  ctx.setLineDash([8, 4]);
  const activeItem = state.items.find((it) => it.id === state.activeId);
  const detRegions = activeItem
    ? (activeItem.mediaType === 'video' ? activeItem.inspectData.analysis?.regions : activeItem.inspectData.analysis?.detection?.detections)
    : null;
  if (els.modeSelect.value === 'auto' && Array.isArray(detRegions) && detRegions.length > 1) {
    for (const r of detRegions) {
      ctx.strokeRect(r.x, r.y, r.width, r.height);
      ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.fillRect(r.x, r.y, r.width, r.height);
    }
  } else {
    ctx.strokeRect(x, y, w, h);
    ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
    ctx.fillRect(x, y, w, h);
  }
  ctx.restore();
}

// ROI Canvas Drag
els.fullCanvas.addEventListener('mousedown', (e) => {
  if (!state.currentImageObj) return;
  const rect = els.fullCanvas.getBoundingClientRect();
  const scaleX = els.fullCanvas.width / rect.width;
  const scaleY = els.fullCanvas.height / rect.height;
  state.draggingRoi = true;
  state.dragStart = {
    cx: Math.round((e.clientX - rect.left) * scaleX),
    cy: Math.round((e.clientY - rect.top) * scaleY)
  };
});

window.addEventListener('mousemove', (e) => {
  if (!state.draggingRoi || !state.dragStart) return;
  const rect = els.fullCanvas.getBoundingClientRect();
  const scaleX = els.fullCanvas.width / rect.width;
  const scaleY = els.fullCanvas.height / rect.height;
  const cx = Math.max(0, Math.min(els.fullCanvas.width, Math.round((e.clientX - rect.left) * scaleX)));
  const cy = Math.max(0, Math.min(els.fullCanvas.height, Math.round((e.clientY - rect.top) * scaleY)));
  const dx = Math.abs(cx - state.dragStart.cx);
  const dy = Math.abs(cy - state.dragStart.cy);
  if (dx > 8 && dy > 8) {
    els.coordX.value = Math.min(state.dragStart.cx, cx);
    els.coordY.value = Math.min(state.dragStart.cy, cy);
    els.coordW.value = dx;
    els.coordH.value = dy;
    drawFullCanvas();
  }
});

window.addEventListener('mouseup', () => {
  if (state.draggingRoi) {
    state.draggingRoi = false;
    state.dragStart = null;
    refreshPreview();
  }
});

function updateFullZoomTransform() {
  const z = state.zoomLevel || 1;
  const tx = z > 1 ? state.panX : 0;
  const ty = z > 1 ? state.panY : 0;
  const transform = z > 1 ? `translate(${tx}px, ${ty}px) scale(${z})` : '';
  els.fullBeforeImg.style.transform = transform;
  els.fullAfterImg.style.transform = transform;
  els.fullBeforeImg.style.transformOrigin = 'center center';
  els.fullAfterImg.style.transformOrigin = 'center center';
  els.fullSplitStage.style.cursor = z > 1 ? (state.panning ? 'grabbing' : 'grab') : 'default';
}

// Interactive Zoom (Fit / 2x / 4x Detail) + Drag Pan on Full Frame Compare
els.zoomBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    state.zoomLevel = Number(btn.dataset.zoom || 1);
    if (state.zoomLevel === 1) { state.panX = 0; state.panY = 0; }
    els.zoomBtns.forEach((b) => b.classList.toggle('active', b === btn));
    updateFullZoomTransform();
  });
});

els.fullSplitStage.addEventListener('mousedown', (e) => {
  if (state.zoomLevel <= 1) return;
  state.panning = true;
  state.panStart = { x: e.clientX - state.panX, y: e.clientY - state.panY };
  updateFullZoomTransform();
});
window.addEventListener('mousemove', (e) => {
  if (!state.panning || !state.panStart) return;
  state.panX = e.clientX - state.panStart.x;
  state.panY = e.clientY - state.panStart.y;
  updateFullZoomTransform();
});
window.addEventListener('mouseup', () => {
  if (state.panning) {
    state.panning = false;
    state.panStart = null;
    updateFullZoomTransform();
  }
});

// Split Sliders
els.fullSplitSlider.addEventListener('input', () => {
  const pct = Number(els.fullSplitSlider.value);
  els.fullBeforeClip.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
  els.fullSplitLine.style.left = `${pct}%`;
});

els.splitSlider.addEventListener('input', () => {
  const pct = Number(els.splitSlider.value);
  els.loupeBeforeClip.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
  els.loupeDivider.style.left = `${pct}%`;
});

// Controls Reactivity
els.gainSlider.addEventListener('input', () => { els.gainVal.textContent = Number(els.gainSlider.value).toFixed(2); });
els.gainSlider.addEventListener('change', refreshPreview);
els.autoEnhanceCheck.addEventListener('change', () => {
  const on = els.autoEnhanceCheck.checked;
  els.enhanceBadge.textContent = on ? 'Auto ON' : 'OFF';
  els.enhanceBadge.className = on ? 'status-pill ok' : 'status-pill warn';
  els.enhanceStrengthSelect.disabled = !on;
  refreshPreview();
});
els.removeBgCheck.addEventListener('change', () => {
  const item = state.items.find((x) => x.id === state.activeId);
  updateOutputBadge(item);
  refreshPreview();
});
els.imageQualitySelect.addEventListener('change', () => {
  const item = state.items.find((x) => x.id === state.activeId);
  updateOutputBadge(item);
});

[
  els.coordX, els.coordY, els.coordW, els.coordH,
  els.modeSelect, els.deRingCheck, els.enhanceStrengthSelect, els.upscaleSelect
].forEach((el) => {
  el.addEventListener('change', () => { drawFullCanvas(); refreshPreview(); });
});

els.tsSlider.addEventListener('input', () => { els.tsLabel.textContent = `${Number(els.tsSlider.value).toFixed(1)}s`; });
els.tsSlider.addEventListener('change', refreshPreview);
els.refreshPreviewBtn.addEventListener('click', refreshPreview);

function isCustomModified(item, x, y, w, h) {
  const det = item.mediaType === 'video' ? item.inspectData.analysis : item.inspectData.analysis.detection;
  const reg = item.mediaType === 'video' ? det.region : det.config;
  if (!reg) return true;
  return reg.x !== x || reg.y !== y || reg.width !== w || reg.height !== h;
}

function parseTimeRanges(str) {
  if (!str || !str.trim()) return [];
  return str.split(',').map((part) => {
    const [s, e] = part.trim().split('-').map(Number);
    return { startSec: s, endSec: e };
  }).filter((r) => Number.isFinite(r.startSec) && Number.isFinite(r.endSec) && r.endSec > r.startSec);
}

function collectOptions(item, isBatch = false) {
  const mode = isBatch ? 'auto' : els.modeSelect.value;
  const x = Number(els.coordX.value);
  const y = Number(els.coordY.value);
  const width = Number(els.coordW.value);
  const height = Number(els.coordH.value);
  const recommended = item.inspectData.analysis?.recommendedMode || 'reverse-alpha';
  const resolvedMode = mode === 'auto'
    ? (!isBatch && isCustomModified(item, x, y, width, height) ? recommended : 'auto')
    : mode;

  const opts = {
    mode: resolvedMode,
    x: isBatch ? undefined : x,
    y: isBatch ? undefined : y,
    width: isBatch ? undefined : width,
    height: isBatch ? undefined : height,
    logoSize: isBatch ? undefined : width,
    alphaGain: (isBatch || resolvedMode === 'auto') ? undefined : Number(els.gainSlider.value),
    deRing: els.deRingCheck.checked ? true : undefined,
    force: els.forceCheck.checked,
    autoEnhance: els.autoEnhanceCheck.checked,
    enhanceStrength: els.autoEnhanceCheck.checked ? els.enhanceStrengthSelect.value : 'off',
    upscale: item.mediaType === 'image' ? Number(els.upscaleSelect.value) : 1,
    removeBackground: item.mediaType === 'image' && els.removeBgCheck.checked,
    qualityMode: els.imageQualitySelect.value,
    qualityPreset: els.videoPresetSelect.value
  };

  if (item.mediaType === 'video') {
    const tr = parseTimeRanges(els.timeRangesInput.value);
    if (tr.length > 0) opts.timeRanges = tr;
  }
  return opts;
}

async function refreshPreview() {
  const item = state.items.find((x) => x.id === state.activeId);
  if (!item) return;

  if (state.previewAbortCtrl) {
    state.previewAbortCtrl.abort();
  }
  const ctrl = new AbortController();
  state.previewAbortCtrl = ctrl;

  const prevMeta = els.mediaMetaText.textContent;
  els.mediaMetaText.textContent = 'Updating preview...';

  try {
    const options = collectOptions(item, false);
    if (els.modeSelect.value === 'auto' && item.inspectData.analysis?.kind === 'temporal-extracted') {
      options.useExtracted = true;
    } else if (els.modeSelect.value !== 'auto') {
      options.useExtracted = false;
    }

    const res = await fetch('/api/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        filePath: item.filePath,
        timestampSec: Number(els.tsSlider.value || 0),
        options
      })
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(data.error || `Preview failed (${res.status})`);
    }
    if (data.preview) {
      item.inspectData.preview = data.preview;
      applyPreviewToStage(item.inspectData, data.preview);
    } else {
      els.mediaMetaText.textContent = prevMeta;
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error('Preview error:', err);
    els.mediaMetaText.textContent = `Preview error: ${err.message}`;
  } finally {
    if (state.previewAbortCtrl === ctrl) {
      state.previewAbortCtrl = null;
    }
  }
}

els.processBtn.addEventListener('click', () => {
  const item = state.items.find((x) => x.id === state.activeId);
  if (item) startProcessingItem(item, collectOptions(item, false));
});

els.processAllBtn.addEventListener('click', () => {
  for (const item of state.items) {
    startProcessingItem(item, collectOptions(item, true));
  }
});

async function startProcessingItem(item, options) {
  const res = await fetch('/api/process', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filePath: item.filePath, options })
  });
  const data = await res.json();
  if (data.error) return alert(data.error);
  createJobCard(data.jobId, item.displayName, item.mediaType);
  subscribeJobEvents(data.jobId);
}

function updateDownloadAllState() {
  const count = completedJobs.size;
  els.downloadAllBtn.disabled = count === 0;
  els.downloadAllBtn.textContent = count > 1 ? `Download All (${count} ZIP)` : `Download All (${count})`;
  els.completedCountPill.textContent = `${count} Ready`;
  els.completedCountPill.className = count > 0 ? 'status-pill ok' : 'status-pill';
}

els.downloadAllBtn.addEventListener('click', () => {
  const ids = Array.from(completedJobs.keys());
  if (ids.length === 0) return;
  const a = document.createElement('a');
  a.href = `/api/download-all?ids=${encodeURIComponent(ids.join(','))}`;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
});

els.clearCompletedBtn.addEventListener('click', () => {
  completedJobs.clear();
  els.jobsList.innerHTML = '<div class="empty-jobs">No active or completed jobs yet.</div>';
  updateDownloadAllState();
});

function createJobCard(jobId, name, mediaType) {
  const empty = els.jobsList.querySelector('.empty-jobs');
  if (empty) empty.remove();
  const div = document.createElement('div');
  div.className = 'job-card';
  div.id = `job-${jobId}`;
  div.innerHTML = `
    <div class="job-top">
      <span class="job-name">${mediaType === 'video' ? '🎬' : '🖼️'} ${escapeHtml(name)}</span>
      <span class="status-pill" id="job-status-${jobId}">queued</span>
    </div>
    <div class="progress-track"><div class="progress-fill" id="job-bar-${jobId}"></div></div>
    <div class="job-meta" id="job-meta-${jobId}">Starting...</div>
    <div class="job-actions" id="job-actions-${jobId}">
      <button type="button" class="btn btn-xs btn-danger" data-cancel="${jobId}">Cancel</button>
    </div>
  `;
  div.querySelector(`[data-cancel="${jobId}"]`).addEventListener('click', async () => {
    await fetch(`/api/jobs/${jobId}/cancel`, { method: 'POST' });
  });
  els.jobsList.prepend(div);
}

function subscribeJobEvents(jobId) {
  const es = new EventSource(`/api/jobs/${jobId}/events`);
  es.onmessage = (ev) => {
    const payload = JSON.parse(ev.data);
    const job = payload.job;
    const statusEl = document.getElementById(`job-status-${jobId}`);
    const barEl = document.getElementById(`job-bar-${jobId}`);
    const metaEl = document.getElementById(`job-meta-${jobId}`);
    const actionsEl = document.getElementById(`job-actions-${jobId}`);
    if (!statusEl) return;

    const p = job.progress || {};
    statusEl.textContent = job.status;
    barEl.style.width = `${p.percent || 0}%`;

    if (job.status === 'running') {
      const parts = [p.message || 'Processing...'];
      if (p.fps) parts.push(`${p.fps} fps`);
      if (p.speed) parts.push(`${p.speed}`);
      if (p.etaSec != null) parts.push(`ETA ${p.etaSec}s`);
      metaEl.textContent = parts.join(' • ');
    } else if (job.status === 'completed' && job.result) {
      statusEl.className = 'status-pill ok';
      barEl.style.width = '100%';
      const r = job.result;
      if (job.meta.mediaType === 'image') {
        const tags = [
          `${String(r.inputFormat || '').toUpperCase()} → .${r.targetFormat.toUpperCase()}`,
          `${r.width}×${r.height}`,
          formatBytes(r.outputBytes)
        ];
        if (r.enhanced) tags.push('Auto Enhanced');
        if (r.bgRemovalInfo?.applied) tags.push('BG Removed (PNG)');
        metaEl.textContent = tags.join(' • ');
      } else {
        const tags = [
          `Done in ${r.stats.elapsedSec}s`,
          formatBytes(r.outputBytes),
          r.enhanced ? 'Auto Enhanced (EQ+CAS)' : 'Outside-ROI Bit-Exact',
          'Audio Copied'
        ];
        metaEl.textContent = tags.join(' • ');
      }
      actionsEl.innerHTML = `
        <a class="btn btn-xs btn-primary" href="${r.downloadUrl}" download="${escapeHtml(r.outputFilename)}">Download Clean File</a>
        <button type="button" class="btn btn-xs btn-secondary" data-reveal="${jobId}">Show in Finder</button>
      `;
      actionsEl.querySelector(`[data-reveal="${jobId}"]`).addEventListener('click', () => {
        fetch('/api/reveal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobId })
        });
      });
      completedJobs.set(jobId, r);
      updateDownloadAllState();
      es.close();
    } else if (job.status === 'failed' || job.status === 'cancelled') {
      statusEl.className = 'status-pill warn';
      metaEl.textContent = job.error || 'Cancelled';
      actionsEl.innerHTML = '';
      es.close();
    }
  };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
