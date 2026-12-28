import {
  loadSettings, saveSettings,
  loadPeqStore, savePeqStore, createFlatPeqProfile,
  loadRadioPrefs, saveRadioPrefs, regenerateSlug
} from './storage.js';
import { parseAudioMetadata, extractDominantColorFromImage, parseLrc } from './metadata.js';
import { WebAudioDspEngine, parseEqualizerApoText, exportEqualizerApoText } from './audio-engine.js';
import {
  LiveRadioClient, matchOfflineTrack, extractYouTubeVideoId, extractSlugFromInput
} from './live-radio.js';

const $ = (id) => document.getElementById(id);
const AUDIO_EXTS = /\.(flac|wav|mp3|m4a|aac|ogg|opus|webm)$/i;

// ==================== STATE ====================
let settings = loadSettings();
let peqStore = loadPeqStore();
let radioPrefs = loadRadioPrefs();
let selectedBandIdx = 0;

const dsp = new WebAudioDspEngine();
dsp.setVolume(settings.volume);
dsp.setPeqEnabled(settings.peqEnabled);
dsp.setPeqProfile(getActivePeqProfile());

let tracks = [];
let lrcByStem = new Map();
let currentIndex = -1;
let shuffleOn = false;
let repeatMode = 0; // 0=off, 1=all, 2=one
let isSeeking = false;
let activeTab = 0;
let baseAlbumHsl = { h: 205, s: 72, l: 64 };
let activeVisMode = 'spectrum';
let deferredPwaPrompt = null;

// Optional YouTube IFrame API fallback player (used ONLY when listening to a YouTube host without local file)
let ytPlayer = null;
let ytApiLoading = false;
let ytPendingSync = null;
let lastSyncedRadioSig = '';

function getActivePeqProfile() {
  return peqStore.profiles.find((p) => p.id === peqStore.activeId) || peqStore.profiles[0];
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove('show'), 2600);
}

function fmtTime(ms) {
  const s = Math.max(0, Math.floor((ms || 0) / 1000));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ==================== THEME ENGINE ====================
function applyTheme() {
  document.body.classList.toggle('theme-light', settings.themeMode === 'light');
  document.body.classList.toggle('mode-solid', !settings.crystalGlass);

  const src = settings.dynamicAlbumColor ? baseAlbumHsl : { h: 205, s: 72, l: 64 };
  const h = (src.h + (settings.hueShiftDeg || 0) + 360) % 360;
  let s = src.s;
  let l = settings.themeMode === 'light' ? 44 : 66;
  if (settings.colorIntensity === 'soft') s = Math.min(s, 44);
  else if (settings.colorIntensity === 'bright') { s = Math.max(s, 84); l = settings.themeMode === 'light' ? 48 : 70; }
  else if (settings.colorIntensity === 'bold') { s = Math.max(s, 92); l = settings.themeMode === 'light' ? 40 : 62; }

  document.documentElement.style.setProperty('--accent-h', String(Math.round(h)));
  document.documentElement.style.setProperty('--accent-s', `${Math.round(s)}%`);
  document.documentElement.style.setProperty('--accent-l', `${Math.round(l)}%`);

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', settings.themeMode === 'light' ? '#f2f5fa' : '#0a0c10');

  document.querySelectorAll('[data-theme]').forEach((b) => b.classList.toggle('active', b.dataset.theme === settings.themeMode));
  document.querySelectorAll('[data-intensity]').forEach((b) => b.classList.toggle('active', b.dataset.intensity === settings.colorIntensity));
  $('chkCrystalGlass').checked = settings.crystalGlass;
  $('chkDynamicColor').checked = settings.dynamicAlbumColor;
  $('hueSlider').value = settings.hueShiftDeg;
  $('hueVal').textContent = `${settings.hueShiftDeg}°`;
  $('profileNameInput').value = settings.userName || '';
  $('relayUrlInput').value = radioPrefs.relayBaseUrl || 'https://ntfy.sh';
  drawPeqGraph();
}

// ==================== TABS ====================
const PAGE_IDS = ['page-library', 'page-radio', 'page-peq', 'page-visualizer', 'page-settings'];

function switchTab(idx) {
  activeTab = Math.max(0, Math.min(4, idx));
  $('tabPill').style.transform = `translateX(${activeTab * 100}%)`;
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.tab) === activeTab));
  PAGE_IDS.forEach((pid, i) => $(pid).classList.toggle('active', i === activeTab));
  if (activeTab === 2) drawPeqGraph();
}

document.querySelectorAll('.tab-btn').forEach((b) => {
  b.addEventListener('click', () => switchTab(Number(b.dataset.tab)));
});

// ==================== LIBRARY IMPORT & RENDER ====================
async function ingestFiles(fileList) {
  const arr = Array.from(fileList || []);
  if (arr.length === 0) return;

  // First ingest any .lrc files so lyrics pair automatically
  for (const f of arr) {
    if (/\.lrc$/i.test(f.name)) {
      const stem = f.name.replace(/\.[^/.]+$/, '').toLowerCase();
      try {
        const text = await f.text();
        const parsed = parseLrc(text);
        if (parsed.length > 0) lrcByStem.set(stem, parsed);
      } catch {}
    }
  }

  const audioFiles = arr.filter((f) => AUDIO_EXTS.test(f.name));
  if (audioFiles.length === 0) {
    showToast('Không tìm thấy tệp âm thanh hỗ trợ (FLAC/WAV/MP3/M4A/OGG).');
    return;
  }

  showToast(`Đang nạp ${audioFiles.length} bài hát...`);
  for (const f of audioFiles) {
    const meta = await parseAudioMetadata(f);
    const stem = f.name.replace(/\.[^/.]+$/, '').toLowerCase();
    const url = URL.createObjectURL(f);
    tracks.push({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      file: f,
      url,
      title: meta.title,
      artist: meta.artist,
      album: meta.album,
      trackNumber: meta.trackNumber,
      discNumber: meta.discNumber,
      codec: meta.codec,
      sampleRate: meta.sampleRate,
      bitDepth: meta.bitDepth,
      coverUrl: meta.coverUrl,
      durationMs: 0,
      lyrics: lrcByStem.get(stem) || null
    });
  }

  tracks.sort((a, b) =>
    a.album.localeCompare(b.album) ||
    (a.discNumber - b.discNumber) ||
    (a.trackNumber - b.trackNumber) ||
    a.title.localeCompare(b.title)
  );
  renderLibrary();
  showToast(`Đã nạp xong ${tracks.length} bài!`);
}

async function scanDirectoryHandle(dirHandle, out = []) {
  for await (const entry of dirHandle.values()) {
    if (entry.kind === 'file') {
      if (AUDIO_EXTS.test(entry.name) || /\.lrc$/i.test(entry.name)) {
        out.push(await entry.getFile());
      }
    } else if (entry.kind === 'directory') {
      await scanDirectoryHandle(entry, out);
    }
  }
  return out;
}

$('btnOpenFiles').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => {
  ingestFiles(e.target.files);
  e.target.value = '';
});

$('btnOpenFolder').addEventListener('click', async () => {
  if ('showDirectoryPicker' in window) {
    try {
      const handle = await window.showDirectoryPicker({ mode: 'read' });
      const files = await scanDirectoryHandle(handle);
      await ingestFiles(files);
    } catch {}
  } else {
    // Fallback for Safari/iOS/Firefox
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.multiple = true;
    inp.webkitdirectory = true;
    inp.onchange = () => ingestFiles(inp.files);
    inp.click();
  }
});

// Drag & drop anywhere on page
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  $('dropHighlight').classList.add('show');
});
window.addEventListener('dragleave', (e) => {
  if (e.target === document || e.clientX <= 0 || e.clientY <= 0) {
    $('dropHighlight').classList.remove('show');
  }
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  $('dropHighlight').classList.remove('show');
  const files = e.dataTransfer?.files;
  if (files && files.length > 0) await ingestFiles(files);
});

$('librarySearch').addEventListener('input', () => renderLibrary());
$('btnShuffleAll').addEventListener('click', () => {
  if (!tracks.length) return;
  shuffleOn = true;
  $('npShuffle').classList.toggle('primary', shuffleOn);
  playTrackAt(Math.floor(Math.random() * tracks.length));
});
$('btnClearLibrary').addEventListener('click', () => {
  for (const t of tracks) {
    try { URL.revokeObjectURL(t.url); } catch {}
    if (t.coverUrl) try { URL.revokeObjectURL(t.coverUrl); } catch {}
  }
  tracks = [];
  currentIndex = -1;
  dsp.audio.pause();
  $('miniPlayer').style.display = 'none';
  renderLibrary();
});

function renderLibrary() {
  const q = ($('librarySearch').value || '').trim().toLowerCase();
  $('headerSub').textContent = radio.state.isConnected
    ? `ON AIR • ${radio.state.slug} (${radio.state.listenerCount})`
    : `Web PWA • ${tracks.length} bài cục bộ`;

  $('libraryEmpty').style.display = tracks.length === 0 ? 'block' : 'none';
  const list = $('trackList');
  list.innerHTML = '';

  const filtered = tracks
    .map((t, idx) => ({ t, idx }))
    .filter(({ t }) => !q || t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q) || t.album.toLowerCase().includes(q));

  for (const { t, idx } of filtered) {
    const row = document.createElement('div');
    row.className = 'track-row' + (idx === currentIndex ? ' playing' : '');
    const tech = [t.codec, t.sampleRate ? `${(t.sampleRate / 1000).toFixed(1)}kHz` : '', t.bitDepth ? `${t.bitDepth}b` : ''].filter(Boolean).join(' • ');
    row.innerHTML = `
      ${t.coverUrl ? `<img class="track-art" src="${t.coverUrl}" alt="" />` : `<div class="track-art">${escapeHtml(t.codec.slice(0, 3))}</div>`}
      <div class="track-meta">
        <div class="track-title">${escapeHtml(t.title)}</div>
        <div class="track-sub">${escapeHtml(t.artist)} • ${escapeHtml(t.album)}${tech ? ' • ' + escapeHtml(tech) : ''}</div>
      </div>
      <div class="track-dur">${t.durationMs ? fmtTime(t.durationMs) : ''}</div>
    `;
    row.addEventListener('click', () => playTrackAt(idx));
    list.appendChild(row);
  }
}

// ==================== PLAYBACK ENGINE ====================
async function playTrackAt(idx, startPosSec = 0, autoPlay = true) {
  if (idx < 0 || idx >= tracks.length) return;
  stopYouTubeFallback();
  currentIndex = idx;
  const tr = tracks[idx];
  dsp.ensureContext();
  dsp.audio.src = tr.url;
  dsp.audio.currentTime = Math.max(0, startPosSec || 0);

  if (autoPlay) {
    try { await dsp.audio.play(); } catch {}
  } else {
    dsp.audio.pause();
  }

  updateNowPlayingUi();
  renderLibrary();

  // Extract album color for Dynamic Theme
  baseAlbumHsl = await extractDominantColorFromImage(tr.coverUrl);
  applyTheme();

  // Broadcast to Live Radio if Host
  if (radio.state.isConnected && radio.state.isHost) {
    radio.broadcastHostState(buildCurrentHostPayload());
  }

  // Media Session API (Windows/Mac/iOS/Android lockscreen controls!)
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: tr.title,
      artist: tr.artist,
      album: tr.album,
      artwork: tr.coverUrl ? [{ src: tr.coverUrl, sizes: '512x512' }] : []
    });
    navigator.mediaSession.setActionHandler('play', () => togglePlayPause());
    navigator.mediaSession.setActionHandler('pause', () => togglePlayPause());
    navigator.mediaSession.setActionHandler('previoustrack', () => skipPrev());
    navigator.mediaSession.setActionHandler('nexttrack', () => skipNext());
  }
}

function buildCurrentHostPayload() {
  const tr = tracks[currentIndex];
  if (!tr) return null;
  return {
    title: tr.title,
    artist: tr.artist,
    album: tr.album,
    durationMs: Math.round((dsp.audio.duration || tr.durationMs / 1000 || 0) * 1000),
    positionMs: Math.round((dsp.audio.currentTime || 0) * 1000),
    isPlaying: !dsp.audio.paused,
    source: 'offline',
    sourceId: '',
    trackUrl: '',
    thumbnailUrl: ''
  };
}

function togglePlayPause() {
  if (currentIndex < 0) {
    if (tracks.length > 0) playTrackAt(0);
    return;
  }
  dsp.ensureContext();
  if (dsp.audio.paused) {
    dsp.audio.play().catch(() => {});
  } else {
    dsp.audio.pause();
  }
}

function skipNext() {
  if (!tracks.length) return;
  if (shuffleOn && tracks.length > 1) {
    let nxt = currentIndex;
    while (nxt === currentIndex) nxt = Math.floor(Math.random() * tracks.length);
    playTrackAt(nxt);
    return;
  }
  const nxt = currentIndex + 1;
  if (nxt < tracks.length) playTrackAt(nxt);
  else if (repeatMode === 1) playTrackAt(0);
}

function skipPrev() {
  if (!tracks.length) return;
  if (dsp.audio.currentTime > 3.5) {
    dsp.audio.currentTime = 0;
    return;
  }
  const prev = currentIndex - 1;
  playTrackAt(prev >= 0 ? prev : tracks.length - 1);
}

function updateNowPlayingUi() {
  const tr = tracks[currentIndex];
  if (!tr) return;
  $('miniPlayer').style.display = 'flex';
  const playGlyph = dsp.audio.paused ? '▶' : '⏸';
  $('miniPlay').textContent = playGlyph;
  $('npPlay').textContent = playGlyph;
  $('miniTitle').textContent = tr.title;
  $('miniSub').textContent = `${tr.artist} • ${tr.codec}`;
  $('npTitle').textContent = tr.title;
  $('npArtist').textContent = tr.artist;
  $('npAlbum').textContent = tr.album;

  const setArt = (el, sizeText) => {
    if (tr.coverUrl) {
      el.innerHTML = `<img src="${tr.coverUrl}" style="width:100%;height:100%;object-fit:cover;border-radius:inherit" />`;
    } else {
      el.textContent = sizeText;
    }
  };
  setArt($('miniArt'), '♪');
  setArt($('npArt'), '♪');
}

dsp.audio.addEventListener('loadedmetadata', () => {
  const tr = tracks[currentIndex];
  if (tr && Number.isFinite(dsp.audio.duration)) {
    tr.durationMs = Math.round(dsp.audio.duration * 1000);
    $('npTotal').textContent = fmtTime(tr.durationMs);
    renderLibrary();
    if (radio.state.isConnected && radio.state.isHost) {
      radio.broadcastHostState(buildCurrentHostPayload());
    }
  }
});

dsp.audio.addEventListener('play', () => {
  updateNowPlayingUi();
  if (radio.state.isConnected && radio.state.isHost) radio.broadcastHostState(buildCurrentHostPayload());
});
dsp.audio.addEventListener('pause', () => {
  updateNowPlayingUi();
  if (radio.state.isConnected && radio.state.isHost) radio.broadcastHostState(buildCurrentHostPayload());
});
dsp.audio.addEventListener('ended', () => {
  if (repeatMode === 2) playTrackAt(currentIndex, 0, true);
  else skipNext();
});

dsp.audio.addEventListener('timeupdate', () => {
  if (isSeeking) return;
  const dur = dsp.audio.duration || 0;
  const cur = dsp.audio.currentTime || 0;
  $('npElapsed').textContent = fmtTime(cur * 1000);
  if (dur > 0) {
    $('npTotal').textContent = fmtTime(dur * 1000);
    $('npSeek').value = Math.round((cur / dur) * 1000);
  }
  const tr = tracks[currentIndex];
  if (tr?.lyrics?.length) {
    const curMs = cur * 1000 + 150;
    let activeLine = tr.lyrics[0].text;
    for (const l of tr.lyrics) {
      if (l.timeMs <= curMs) activeLine = l.text;
      else break;
    }
    $('npLyricsPill').textContent = activeLine;
  } else if (tr) {
    $('npLyricsPill').textContent = `${tr.codec}${tr.sampleRate ? ` • ${(tr.sampleRate / 1000).toFixed(1)} kHz` : ''}${tr.bitDepth ? ` / ${tr.bitDepth}-bit` : ''}`;
  }
});

// Mini-player & Now Playing controls
$('miniPlayer').addEventListener('click', (e) => {
  if (e.target.closest('button')) return;
  $('npOverlay').classList.add('open');
});
$('npCollapse').addEventListener('click', () => $('npOverlay').classList.remove('open'));
$('npOpenPeq').addEventListener('click', () => {
  $('npOverlay').classList.remove('open');
  switchTab(2);
});
$('miniPlay').addEventListener('click', (e) => { e.stopPropagation(); togglePlayPause(); });
$('miniPrev').addEventListener('click', (e) => { e.stopPropagation(); skipPrev(); });
$('miniNext').addEventListener('click', (e) => { e.stopPropagation(); skipNext(); });
$('npPlay').addEventListener('click', togglePlayPause);
$('npPrev').addEventListener('click', skipPrev);
$('npNext').addEventListener('click', skipNext);

$('npShuffle').addEventListener('click', () => {
  shuffleOn = !shuffleOn;
  $('npShuffle').classList.toggle('primary', shuffleOn);
});
$('npRepeat').addEventListener('click', () => {
  repeatMode = (repeatMode + 1) % 3;
  $('npRepeat').textContent = repeatMode === 2 ? '🔂' : '🔁';
  $('npRepeat').classList.toggle('primary', repeatMode > 0);
});

$('npSeek').addEventListener('input', () => { isSeeking = true; });
$('npSeek').addEventListener('change', (e) => {
  const dur = dsp.audio.duration || 0;
  if (dur > 0) {
    dsp.audio.currentTime = (Number(e.target.value) / 1000) * dur;
    if (radio.state.isConnected && radio.state.isHost) radio.broadcastHostState(buildCurrentHostPayload());
  }
  isSeeking = false;
});

function setVolumeUi(pct) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  settings.volume = clamped / 100;
  dsp.setVolume(settings.volume);
  $('volSlider').value = clamped;
  $('volPct').textContent = `${clamped}%`;
  saveSettings(settings);
}
$('volSlider').addEventListener('input', (e) => setVolumeUi(Number(e.target.value)));
$('volMinus').addEventListener('click', () => setVolumeUi(settings.volume * 100 - 5));
$('volPlus').addEventListener('click', () => setVolumeUi(settings.volume * 100 + 5));
setVolumeUi(settings.volume * 100);

// ==================== PEQ 10-BAND UI ====================
function freqToSlider(f) {
  return Math.round(((Math.log10(Math.max(20, Math.min(20000, f))) - Math.log10(20)) / (Math.log10(20000) - Math.log10(20))) * 1000);
}
function sliderToFreq(v) {
  return Math.round(Math.pow(10, Math.log10(20) + (v / 1000) * (Math.log10(20000) - Math.log10(20))));
}

function renderPeqUi() {
  const prof = getActivePeqProfile();
  $('chkPeqEnabled').checked = settings.peqEnabled;
  $('peqProfileLabel').textContent = prof.name;
  $('preampSlider').value = prof.preampDb;
  $('preampVal').textContent = `${prof.preampDb.toFixed(1)} dB`;

  const grid = $('peqBandsGrid');
  grid.innerHTML = '';
  prof.bands.forEach((b, idx) => {
    const btn = document.createElement('button');
    btn.className = 'band-chip' + (idx === selectedBandIdx ? ' selected' : '') + (!b.enabled ? ' disabled' : '');
    const fLabel = b.freq >= 1000 ? `${(b.freq / 1000).toFixed(1)}k` : `${Math.round(b.freq)}Hz`;
    btn.innerHTML = `<span>B${idx + 1}·${b.type}</span><span class="muted" style="font-size:10px">${fLabel}</span>`;
    btn.addEventListener('click', () => {
      selectedBandIdx = idx;
      renderPeqUi();
    });
    grid.appendChild(btn);
  });

  const sb = prof.bands[selectedBandIdx] || prof.bands[0];
  $('bandEditorTitle').textContent = `Band ${selectedBandIdx + 1} Parameters`;
  $('chkBandEnabled').checked = !!sb.enabled;
  document.querySelectorAll('[data-ftype]').forEach((b) => b.classList.toggle('active', b.dataset.ftype === sb.type));
  $('bandFreqSlider').value = freqToSlider(sb.freq);
  $('bandFreqVal').textContent = sb.freq >= 1000 ? `${(sb.freq / 1000).toFixed(2)} kHz` : `${Math.round(sb.freq)} Hz`;
  $('bandGainSlider').value = sb.gain;
  $('bandGainVal').textContent = `${sb.gain >= 0 ? '+' : ''}${sb.gain.toFixed(1)} dB`;
  $('bandQSlider').value = sb.q;
  $('bandQVal').textContent = sb.q.toFixed(2);

  dsp.setPeqProfile(prof);
  savePeqStore(peqStore);
  drawPeqGraph();
}

function drawPeqGraph() {
  const canvas = $('peqCanvas');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(240, Math.round(rect.width || 320));
  const h = Math.max(140, Math.round(rect.height || 175));
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const padL = 28, padR = 10, padT = 12, padB = 20;
  const gw = w - padL - padR, gh = h - padT - padB;
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--primary').trim() || '#38bdf8';

  // Grid lines
  ctx.strokeStyle = 'rgba(255,255,255,0.09)';
  ctx.lineWidth = 1;
  ctx.fillStyle = 'rgba(255,255,255,0.45)';
  ctx.font = '10px system-ui';
  for (const db of [12, 6, 0, -6, -12]) {
    const y = padT + ((15 - db) / 30) * gh;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillText(`${db}`, 4, y + 3);
  }
  for (const f of [30, 100, 300, 1000, 3000, 10000]) {
    const x = padL + ((Math.log10(f) - Math.log10(20)) / (Math.log10(20000) - Math.log10(20))) * gw;
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, h - padB); ctx.stroke();
    ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x - 8, h - 5);
  }

  // Response curve
  const prof = getActivePeqProfile();
  const nPts = 140;
  const freqs = new Float32Array(nPts);
  for (let i = 0; i < nPts; i++) {
    freqs[i] = Math.pow(10, Math.log10(20) + (i / (nPts - 1)) * (Math.log10(20000) - Math.log10(20)));
  }
  const resp = dsp.computeResponseCurve(prof, freqs);

  ctx.beginPath();
  for (let i = 0; i < nPts; i++) {
    const x = padL + (i / (nPts - 1)) * gw;
    const clampedDb = Math.max(-15, Math.min(15, resp[i]));
    const y = padT + ((15 - clampedDb) / 30) * gh;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = settings.peqEnabled ? accent : 'rgba(255,255,255,0.3)';
  ctx.lineWidth = 2.4;
  ctx.stroke();

  // Band control dots
  prof.bands.forEach((b, idx) => {
    const x = padL + ((Math.log10(Math.max(20, b.freq)) - Math.log10(20)) / (Math.log10(20000) - Math.log10(20))) * gw;
    const y = padT + ((15 - Math.max(-15, Math.min(15, b.gain + (prof.preampDb || 0)))) / 30) * gh;
    ctx.beginPath();
    ctx.arc(x, y, idx === selectedBandIdx ? 6 : 3.5, 0, Math.PI * 2);
    ctx.fillStyle = idx === selectedBandIdx ? '#fff' : (b.enabled ? accent : 'rgba(255,255,255,0.25)');
    ctx.fill();
  });
}

$('chkPeqEnabled').addEventListener('change', (e) => {
  settings.peqEnabled = e.target.checked;
  dsp.setPeqEnabled(settings.peqEnabled);
  saveSettings(settings);
  drawPeqGraph();
});
$('preampSlider').addEventListener('input', (e) => {
  getActivePeqProfile().preampDb = parseFloat(e.target.value);
  renderPeqUi();
});
$('chkBandEnabled').addEventListener('change', (e) => {
  getActivePeqProfile().bands[selectedBandIdx].enabled = e.target.checked;
  renderPeqUi();
});
document.querySelectorAll('[data-ftype]').forEach((b) => {
  b.addEventListener('click', () => {
    getActivePeqProfile().bands[selectedBandIdx].type = b.dataset.ftype;
    renderPeqUi();
  });
});
$('bandFreqSlider').addEventListener('input', (e) => {
  getActivePeqProfile().bands[selectedBandIdx].freq = sliderToFreq(Number(e.target.value));
  renderPeqUi();
});
$('bandGainSlider').addEventListener('input', (e) => {
  getActivePeqProfile().bands[selectedBandIdx].gain = parseFloat(e.target.value);
  renderPeqUi();
});
$('bandQSlider').addEventListener('input', (e) => {
  getActivePeqProfile().bands[selectedBandIdx].q = parseFloat(e.target.value);
  renderPeqUi();
});
$('btnResetPeq').addEventListener('click', () => {
  const flat = createFlatPeqProfile();
  peqStore.profiles[0] = flat;
  peqStore.activeId = flat.id;
  renderPeqUi();
  showToast('Đã đặt lại PEQ về Flat Reference.');
});
$('btnImportApo').addEventListener('click', () => $('apoFileInput').click());
$('apoFileInput').addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  const parsed = parseEqualizerApoText(await f.text(), f.name.replace(/\.txt$/i, ''));
  if (!parsed) {
    showToast('File không đúng định dạng Equalizer APO.');
    return;
  }
  peqStore.profiles.push(parsed);
  peqStore.activeId = parsed.id;
  selectedBandIdx = 0;
  renderPeqUi();
  showToast(`Đã nhập AutoEQ '${parsed.name}' (${parsed.bands.length} bands)!`);
  e.target.value = '';
});
$('btnExportApo').addEventListener('click', () => {
  const prof = getActivePeqProfile();
  const blob = new Blob([exportEqualizerApoText(prof)], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${prof.name.replace(/[^a-z0-9_-]/gi, '_')}_APO.txt`;
  a.click();
});

// ==================== REALTIME VISUALIZER LOOP ====================
document.querySelectorAll('[data-vis]').forEach((b) => {
  b.addEventListener('click', () => {
    activeVisMode = b.dataset.vis;
    document.querySelectorAll('[data-vis]').forEach((x) => x.classList.toggle('active', x.dataset.vis === activeVisMode));
  });
});

let vuSmoothL = 0, vuSmoothR = 0;
function visLoop() {
  requestAnimationFrame(visLoop);
  if (activeTab !== 3) return;
  const canvas = $('visCanvas');
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(240, Math.round(rect.width || 320));
  const h = Math.max(180, Math.round(rect.height || 220));
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const frame = dsp.getVisualizerFrame();
  $('visSrBadge').textContent = `${(frame.sampleRate / 1000).toFixed(1)} kHz`;
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--primary').trim() || '#38bdf8';

  if (activeVisMode === 'spectrum') {
    ctx.fillStyle = '#06080d';
    ctx.fillRect(0, 0, w, h);
    const bars = 48;
    const gap = 3;
    const bw = (w - 20 - gap * (bars - 1)) / bars;
    const bins = frame.bins;
    for (let i = 0; i < bars; i++) {
      let val = 0;
      if (bins) {
        const logIdx = Math.floor(Math.pow(bins.length * 0.72, i / bars));
        val = (bins[Math.min(bins.length - 1, logIdx)] || 0) / 255;
      }
      const bh = Math.max(3, val * (h - 28));
      const x = 10 + i * (bw + gap);
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.35 + val * 0.65;
      ctx.beginPath();
      ctx.roundRect(x, h - 14 - bh, bw, bh, 3);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  } else if (activeVisMode === 'vu') {
    ctx.fillStyle = '#06080d';
    ctx.fillRect(0, 0, w, h);
    const dbL = frame.rmsL > 1e-5 ? 20 * Math.log10(frame.rmsL) : -60;
    const dbR = frame.rmsR > 1e-5 ? 20 * Math.log10(frame.rmsR) : -60;
    const nL = Math.max(0, Math.min(1, (dbL + 42) / 42));
    const nR = Math.max(0, Math.min(1, (dbR + 42) / 42));
    vuSmoothL += (nL - vuSmoothL) * 0.22;
    vuSmoothR += (nR - vuSmoothR) * 0.22;

    const drawDial = (cx, label, val) => {
      const cy = h * 0.78;
      const rad = Math.min(w * 0.22, h * 0.56);
      ctx.strokeStyle = 'rgba(255,255,255,0.18)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(cx, cy, rad, Math.PI * 1.15, Math.PI * 1.85);
      ctx.stroke();

      ctx.strokeStyle = '#f87171';
      ctx.beginPath();
      ctx.arc(cx, cy, rad, Math.PI * 1.68, Math.PI * 1.85);
      ctx.stroke();

      const ang = Math.PI * (1.15 + val * 0.70);
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(ang) * (rad - 6), cy + Math.sin(ang) * (rad - 6));
      ctx.stroke();

      ctx.fillStyle = '#fff';
      ctx.font = 'bold 12px system-ui';
      ctx.fillText(label, cx - 8, cy - rad * 0.35);
    };
    drawDial(w * 0.27, 'L', vuSmoothL);
    drawDial(w * 0.73, 'R', vuSmoothR);
  } else {
    // Rolling Spectrogram
    ctx.drawImage(canvas, 2 * dpr, 0, (w - 2) * dpr, h * dpr, 0, 0, w - 2, h);
    const bins = frame.bins;
    for (let y = 0; y < h; y += 2) {
      const norm = 1 - y / h;
      const bIdx = bins ? Math.min(bins.length - 1, Math.floor(Math.pow(bins.length * 0.65, norm))) : 0;
      const v = bins ? (bins[bIdx] || 0) / 255 : 0;
      const hue = 250 - v * 210;
      ctx.fillStyle = `hsl(${hue}, 90%, ${Math.round(v * 58)}%)`;
      ctx.fillRect(w - 2, y, 2, 2);
    }
  }
}
requestAnimationFrame(visLoop);

// ==================== YOUTUBE IFRAME FALLBACK FOR LIVE RADIO ====================
function ensureYouTubeApiLoaded(onReady) {
  if (window.YT && window.YT.Player) {
    onReady();
    return;
  }
  window.onYouTubeIframeAPIReady = () => onReady();
  if (!ytApiLoading) {
    ytApiLoading = true;
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(s);
  }
}

function stopYouTubeFallback() {
  $('ytEmbedBox').classList.remove('visible');
  try { ytPlayer?.pauseVideo?.(); } catch {}
}

function syncYouTubeFallback(videoId, targetSec, shouldPlay) {
  dsp.audio.pause();
  $('ytEmbedBox').classList.add('visible');
  ytPendingSync = { videoId, targetSec, shouldPlay };

  ensureYouTubeApiLoaded(() => {
    const apply = () => {
      const p = ytPendingSync;
      if (!p || !ytPlayer) return;
      try {
        const curId = ytPlayer.getVideoData?.()?.video_id;
        if (curId !== p.videoId) {
          ytPlayer.loadVideoById({ videoId: p.videoId, startSeconds: Math.max(0, p.targetSec) });
          if (!p.shouldPlay) setTimeout(() => ytPlayer?.pauseVideo?.(), 700);
        } else {
          ytPlayer.seekTo(Math.max(0, p.targetSec), true);
          if (p.shouldPlay) ytPlayer.playVideo();
          else ytPlayer.pauseVideo();
        }
      } catch {}
    };

    if (!ytPlayer) {
      ytPlayer = new window.YT.Player('ytPlayerMount', {
        width: '100%',
        height: '100%',
        videoId,
        playerVars: { autoplay: shouldPlay ? 1 : 0, playsinline: 1, rel: 0, start: Math.floor(Math.max(0, targetSec)) },
        events: { onReady: apply }
      });
    } else {
      apply();
    }
  });
}

// ==================== LIVE RADIO CLIENT (100% COMPATIBLE WITH ANDROID) ====================
const radio = new LiveRadioClient({
  getHostPlaybackPayload: () => buildCurrentHostPayload(),
  onToast: (m) => showToast(m),
  onStateChange: (st) => renderRadioUi(st),
  onRemotePlayback: (payload, isReplay) => {
    renderRadioUi(radio.state);
    if (!isReplay && radio.state.autoFollow && lastSyncedRadioSig) {
      syncListenerWithPayload(payload);
    }
  }
});

function syncListenerWithPayload(payload) {
  if (!payload || !payload.title) return;
  const sig = `${payload.title}|${payload.artist}|${payload.sourceId}`;
  const targetSec = radio.computeTargetPosMs(payload) / 1000;

  // 1. Try matching local offline files loaded in browser FIRST (keeps 100% Web Audio PEQ & Visualizers!)
  const matched = matchOfflineTrack(payload, tracks);
  if (matched) {
    const idx = tracks.findIndex((t) => t.id === matched.id);
    lastSyncedRadioSig = sig;
    if (idx === currentIndex) {
      dsp.audio.currentTime = targetSec;
      if (payload.isPlaying) dsp.audio.play().catch(() => {});
      else dsp.audio.pause();
    } else {
      playTrackAt(idx, targetSec, payload.isPlaying);
    }
    showToast(`Đã đồng bộ file cục bộ: ${matched.title}`);
    return;
  }

  // 2. If Host is playing YouTube, sync via YouTube IFrame API automatically!
  const ytId = extractYouTubeVideoId(payload.sourceId, payload.trackUrl);
  if (ytId) {
    lastSyncedRadioSig = sig;
    syncYouTubeFallback(ytId, targetSec, payload.isPlaying);
    showToast(`Đã Sync YouTube: ${payload.title}`);
    return;
  }

  showToast(`Chưa có file '${payload.title}' trên máy này — thả file vào Thư viện hoặc bảo chủ đài bật nguồn YouTube.`);
}

function renderRadioUi(st) {
  $('myRadioLinkText').textContent = `${radio.getShareableWebLink(radioPrefs.mySlug)}  (${radioPrefs.mySlug})`;
  $('radioIdleBox').style.display = st.isConnected ? 'none' : 'flex';
  $('radioLiveBox').style.display = st.isConnected ? 'flex' : 'none';
  $('headerSub').textContent = st.isConnected
    ? `ON AIR • ${st.slug} (${st.listenerCount} người)`
    : `Web PWA • ${tracks.length} bài cục bộ`;

  if (!st.isConnected) return;

  $('radioRoleLabel').textContent = st.isHost ? `ĐANG PHÁT ĐÀI (HOST) • ${st.slug}` : `ĐANG NGHE ĐÀI • ${st.slug}`;
  $('radioPeersBadge').textContent = `${st.listenerCount} người`;
  $('activeRadioLinkText').textContent = `${radio.getShareableWebLink(st.slug)} • ΔClock ${st.clockOffsetMs}ms`;
  $('remoteSyncCard').style.display = st.isHost ? 'none' : 'block';
  $('chkAutoFollow').checked = st.autoFollow;
  $('offsetDisplay').textContent = `${st.manualOffsetMs >= 0 ? '+' : ''}${(st.manualOffsetMs / 1000).toFixed(1)}s`;

  if (!st.isHost) {
    const rem = st.remoteState;
    if (rem && rem.title) {
      const livePos = radio.computeTargetPosMs(rem);
      $('remoteTrackTitle').textContent = rem.title;
      $('remoteTrackMeta').textContent = `${rem.artist || 'Unknown'} • ${rem.isPlaying ? 'Đang phát' : 'Tạm dừng'} • ${fmtTime(livePos)} / ${fmtTime(rem.durationMs)}`;
      $('remoteSourceBadge').textContent = (rem.source || 'offline').toUpperCase();
      const matched = matchOfflineTrack(rem, tracks);
      const ytId = extractYouTubeVideoId(rem.sourceId, rem.trackUrl);
      $('btnSyncNow').textContent = matched
        ? '🎧 Nghe cùng nhau (File cục bộ + PEQ)'
        : ytId ? '▶ Sync trên YouTube' : '🔄 Kiểm tra & Sync';
    } else {
      $('remoteTrackTitle').textContent = 'Chủ đài chưa bật bài nào';
      $('remoteTrackMeta').textContent = 'Khi máy Android hoặc Web Host phát nhạc sẽ hiện ngay tại đây';
      $('remoteSourceBadge').textContent = 'WAIT';
    }
  }

  // Pass the Aux
  $('auxTitle').textContent = `🎶 Pass the Aux (${st.auxQueue.length})`;
  const auxEl = $('auxList');
  auxEl.innerHTML = st.auxQueue.length === 0
    ? '<div class="muted">Chưa có bài trong hàng đợi chung.</div>'
    : '';
  for (const item of st.auxQueue) {
    const div = document.createElement('div');
    div.className = 'track-row';
    div.innerHTML = `
      <div class="track-meta">
        <div class="track-title">${escapeHtml(item.title)}</div>
        <div class="track-sub">${escapeHtml(item.artist)} • bởi ${escapeHtml(item.addedBy || 'Bạn')}</div>
      </div>
      <button class="btn sm primary">▶</button>
    `;
    div.querySelector('button').addEventListener('click', () => {
      radio.popAuxItem(item.id);
      syncListenerWithPayload({ ...item, positionMs: 0, isPlaying: true, updatedAtServerMs: radio.estimatedServerNowMs() });
    });
    auxEl.appendChild(div);
  }

  // Shared PEQ cards (works seamlessly with Android's SharedPeqCard!)
  const peqEl = $('sharedPeqList');
  peqEl.innerHTML = '';
  for (const card of [...st.peqCards].reverse()) {
    const div = document.createElement('div');
    div.className = 'glass-card highlighted row-between';
    div.style.padding = '9px 11px';
    div.innerHTML = `
      <div class="track-meta">
        <div class="track-title">🎚️ ${escapeHtml(card.profileName)} (${escapeHtml(card.senderName)})</div>
        <div class="track-sub">${card.bands?.length || 0} bands • Preamp ${(card.preampDb || 0).toFixed(1)} dB</div>
      </div>
      <button class="btn sm primary">Áp dụng</button>
    `;
    div.querySelector('button').addEventListener('click', () => {
      const converted = {
        id: `shared_${Date.now()}`,
        name: `${card.profileName} (${card.senderName})`,
        preampDb: card.preampDb || 0,
        bands: (card.bands || []).slice(0, 10).map((b) => ({
          enabled: b.en !== false,
          type: b.t || 'PK',
          freq: b.f || 1000,
          gain: b.g || 0,
          q: b.q || 1.0
        }))
      };
      while (converted.bands.length < 10) {
        converted.bands.push({ enabled: false, type: 'PK', freq: 1000, gain: 0, q: 1.0 });
      }
      peqStore.profiles.push(converted);
      peqStore.activeId = converted.id;
      settings.peqEnabled = true;
      dsp.setPeqEnabled(true);
      saveSettings(settings);
      renderPeqUi();
      showToast(`Đã áp dụng PEQ '${converted.name}'!`);
    });
    peqEl.appendChild(div);
  }

  // Moment Notes
  const notesEl = $('notesList');
  notesEl.innerHTML = '';
  for (const n of [...st.notes].reverse().slice(0, 10)) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;align-items:flex-start;font-size:12.5px';
    row.innerHTML = `<span class="badge">${fmtTime(n.positionMs)}</span><div><strong>${escapeHtml(n.senderName)}:</strong> ${escapeHtml(n.text)}</div>`;
    notesEl.appendChild(row);
  }
}

// Tick remote position display every 1s when listening
setInterval(() => {
  if (radio.state.isConnected && !radio.state.isHost && radio.state.remoteState?.isPlaying) {
    renderRadioUi(radio.state);
  }
}, 1000);

$('btnRegenSlug').addEventListener('click', () => {
  radioPrefs = regenerateSlug();
  renderRadioUi(radio.state);
  showToast(`Đã đổi mã đài mới: ${radioPrefs.mySlug}`);
});
$('btnCopyRadio').addEventListener('click', () => {
  navigator.clipboard?.writeText(radio.getShareableWebLink(radioPrefs.mySlug));
  showToast('Đã sao chép Link Web!');
});
$('btnCopyCode').addEventListener('click', () => {
  navigator.clipboard?.writeText(radioPrefs.mySlug);
  showToast(`Đã sao chép mã: ${radioPrefs.mySlug}`);
});
$('btnCopyActiveLink').addEventListener('click', () => {
  navigator.clipboard?.writeText(radio.getShareableWebLink(radio.state.slug));
  showToast('Đã sao chép Link Web!');
});
$('btnCopyActiveCode').addEventListener('click', () => {
  navigator.clipboard?.writeText(radio.state.slug);
  showToast(`Đã sao chép mã đài '${radio.state.slug}' cho Android!`);
});
$('btnPasteSlug').addEventListener('click', async () => {
  try {
    const txt = await navigator.clipboard.readText();
    if (txt) $('joinSlugInput').value = txt.trim();
  } catch { showToast('Hãy dán thủ công vào ô nhập.'); }
});
$('btnHostRadio').addEventListener('click', () => {
  radio.connect(radioPrefs.mySlug, true, radioPrefs.relayBaseUrl, settings.userName);
});
$('btnJoinRadio').addEventListener('click', () => {
  const slug = extractSlugFromInput($('joinSlugInput').value);
  radio.connect(slug, false, radioPrefs.relayBaseUrl, settings.userName);
});
$('btnStopRadio').addEventListener('click', () => {
  stopYouTubeFallback();
  lastSyncedRadioSig = '';
  radio.disconnect();
});
$('btnSyncNow').addEventListener('click', () => {
  if (radio.state.remoteState) syncListenerWithPayload(radio.state.remoteState);
});
$('btnOffsetMinus').addEventListener('click', () => {
  radio.nudgeOffset(-500);
  if (currentIndex >= 0) dsp.audio.currentTime = Math.max(0, dsp.audio.currentTime - 0.5);
  else if (ytPlayer?.getCurrentTime) ytPlayer.seekTo(Math.max(0, ytPlayer.getCurrentTime() - 0.5), true);
});
$('btnOffsetPlus').addEventListener('click', () => {
  radio.nudgeOffset(500);
  if (currentIndex >= 0) dsp.audio.currentTime = dsp.audio.currentTime + 0.5;
  else if (ytPlayer?.getCurrentTime) ytPlayer.seekTo(ytPlayer.getCurrentTime() + 0.5, true);
});
$('chkAutoFollow').addEventListener('change', (e) => radio.setAutoFollow(e.target.checked));
$('btnAddCurrentAux').addEventListener('click', () => {
  const tr = tracks[currentIndex];
  if (!tr) { showToast('Hãy mở 1 bài hát trước.'); return; }
  radio.sendAuxItem({
    id: `${Date.now()}_${tr.id}`,
    title: tr.title,
    artist: tr.artist,
    durationMs: tr.durationMs || Math.round((dsp.audio.duration || 0) * 1000),
    source: 'offline',
    sourceId: '',
    trackUrl: '',
    thumbnailUrl: '',
    addedBy: settings.userName || 'Web'
  });
  showToast(`Đã thả '${tr.title}' vào Pass the Aux!`);
});
$('btnSendNote').addEventListener('click', () => {
  const txt = $('noteInput').value;
  if (!txt.trim()) return;
  const tr = tracks[currentIndex];
  const posMs = currentIndex >= 0 ? dsp.audio.currentTime * 1000 : (ytPlayer?.getCurrentTime ? ytPlayer.getCurrentTime() * 1000 : 0);
  radio.sendNote(settings.userName || 'Web', txt, posMs, tr?.title || radio.state.remoteState?.title || '');
  $('noteInput').value = '';
});
$('btnSharePeq').addEventListener('click', () => {
  const tr = tracks[currentIndex];
  radio.sharePeq(settings.userName || 'Web', tr?.title || '', tr?.artist || '', getActivePeqProfile());
});

// ==================== SETTINGS CONTROLS ====================
document.querySelectorAll('[data-theme]').forEach((b) => {
  b.addEventListener('click', () => {
    settings.themeMode = b.dataset.theme;
    saveSettings(settings);
    applyTheme();
  });
});
$('chkCrystalGlass').addEventListener('change', (e) => {
  settings.crystalGlass = e.target.checked;
  saveSettings(settings);
  applyTheme();
});
$('chkDynamicColor').addEventListener('change', (e) => {
  settings.dynamicAlbumColor = e.target.checked;
  saveSettings(settings);
  applyTheme();
});
document.querySelectorAll('[data-intensity]').forEach((b) => {
  b.addEventListener('click', () => {
    settings.colorIntensity = b.dataset.intensity;
    saveSettings(settings);
    applyTheme();
  });
});
$('hueSlider').addEventListener('input', (e) => {
  settings.hueShiftDeg = Number(e.target.value);
  saveSettings(settings);
  applyTheme();
});
$('btnSaveSettings').addEventListener('click', () => {
  settings.userName = ($('profileNameInput').value || 'Tshusui').trim();
  const rUrl = ($('relayUrlInput').value || 'https://ntfy.sh').trim().replace(/\/+$/, '');
  if (rUrl.startsWith('http://') || rUrl.startsWith('https://')) {
    radioPrefs.relayBaseUrl = rUrl;
    saveRadioPrefs(radioPrefs);
  }
  saveSettings(settings);
  renderRadioUi(radio.state);
  showToast('Đã lưu cài đặt!');
});

// ==================== PWA INSTALL & DEEP LINK BOOT ====================
if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPwaPrompt = e;
  $('btnInstallPwa').style.display = 'inline-flex';
});
$('btnInstallPwa').addEventListener('click', async () => {
  if (!deferredPwaPrompt) return;
  deferredPwaPrompt.prompt();
  await deferredPwaPrompt.userChoice;
  deferredPwaPrompt = null;
  $('btnInstallPwa').style.display = 'none';
});

// Initial render + Auto-join if opened with ?live=<slug>
applyTheme();
renderPeqUi();
renderLibrary();
renderRadioUi(radio.state);

const urlLiveSlug = new URLSearchParams(window.location.search).get('live');
if (urlLiveSlug) {
  switchTab(1);
  $('joinSlugInput').value = urlLiveSlug;
  radio.connect(urlLiveSlug, false, radioPrefs.relayBaseUrl, settings.userName);
}
