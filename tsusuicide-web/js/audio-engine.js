export class WebAudioDspEngine {
  constructor() {
    this.audio = new Audio();
    this.audio.crossOrigin = 'anonymous';
    this.audio.preload = 'metadata';

    this.ctx = null;
    this.source = null;
    this.preampGain = null;
    this.masterGain = null;
    this.filters = [];
    this.splitter = null;
    this.analyserL = null;
    this.analyserR = null;
    this.analyserMix = null;

    this.peqEnabled = true;
    this.activeProfile = null;
    this.masterVolume = 0.85;
    this.initialized = false;

    this.fftBins = new Uint8Array(1024);
    this.timeL = new Float32Array(512);
    this.timeR = new Float32Array(512);
  }

  ensureContext() {
    if (this.initialized) {
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    this.source = this.ctx.createMediaElementSource(this.audio);
    this.preampGain = this.ctx.createGain();
    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = this.masterVolume;

    this.filters = [];
    let prev = this.preampGain;
    this.source.connect(this.preampGain);

    for (let i = 0; i < 10; i++) {
      const f = this.ctx.createBiquadFilter();
      f.type = 'peaking';
      f.frequency.value = 1000;
      f.Q.value = 1.0;
      f.gain.value = 0;
      prev.connect(f);
      prev = f;
      this.filters.push(f);
    }

    this.analyserMix = this.ctx.createAnalyser();
    this.analyserMix.fftSize = 2048;
    this.analyserMix.smoothingTimeConstant = 0.78;
    this.fftBins = new Uint8Array(this.analyserMix.frequencyBinCount);

    this.splitter = this.ctx.createChannelSplitter(2);
    this.analyserL = this.ctx.createAnalyser();
    this.analyserR = this.ctx.createAnalyser();
    this.analyserL.fftSize = 512;
    this.analyserR.fftSize = 512;

    prev.connect(this.masterGain);
    this.masterGain.connect(this.analyserMix);
    this.analyserMix.connect(this.ctx.destination);

    this.masterGain.connect(this.splitter);
    this.splitter.connect(this.analyserL, 0);
    this.splitter.connect(this.analyserR, 1);

    this.initialized = true;
    this.applyPeq();
  }

  setVolume(norm) {
    this.masterVolume = Math.max(0, Math.min(1, norm));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.masterVolume, this.ctx.currentTime, 0.015);
    } else {
      this.audio.volume = this.masterVolume;
    }
  }

  setPeqEnabled(enabled) {
    this.peqEnabled = !!enabled;
    this.applyPeq();
  }

  setPeqProfile(profile) {
    this.activeProfile = profile;
    this.applyPeq();
  }

  applyPeq() {
    if (!this.initialized || !this.ctx) return;
    const now = this.ctx.currentTime;
    const prof = this.activeProfile;
    if (!this.peqEnabled || !prof) {
      this.preampGain.gain.setTargetAtTime(1.0, now, 0.015);
      for (const f of this.filters) {
        f.gain.setTargetAtTime(0.0, now, 0.015);
      }
      return;
    }
    const linPreamp = Math.pow(10, (Math.min(0, Math.max(-24, prof.preampDb || 0))) / 20);
    this.preampGain.gain.setTargetAtTime(linPreamp, now, 0.015);
    const bands = prof.bands || [];
    for (let i = 0; i < this.filters.length; i++) {
      const f = this.filters[i];
      const b = bands[i];
      if (!b || !b.enabled) {
        f.gain.setTargetAtTime(0.0, now, 0.015);
        continue;
      }
      f.type = b.type === 'LS' ? 'lowshelf' : b.type === 'HS' ? 'highshelf' : 'peaking';
      f.frequency.setTargetAtTime(Math.max(20, Math.min(20000, b.freq || 1000)), now, 0.015);
      f.Q.setTargetAtTime(Math.max(0.1, Math.min(10, b.q || 1.0)), now, 0.015);
      f.gain.setTargetAtTime(Math.max(-15, Math.min(15, b.gain || 0)), now, 0.015);
    }
  }

  getVisualizerFrame() {
    if (!this.initialized || !this.analyserMix) {
      return { rmsL: 0, rmsR: 0, bins: null, sampleRate: 48000 };
    }
    this.analyserMix.getByteFrequencyData(this.fftBins);
    this.analyserL.getFloatTimeDomainData(this.timeL);
    this.analyserR.getFloatTimeDomainData(this.timeR);
    let sqL = 0, sqR = 0;
    for (let i = 0; i < this.timeL.length; i++) {
      sqL += this.timeL[i] * this.timeL[i];
      sqR += this.timeR[i] * this.timeR[i];
    }
    const rmsL = Math.sqrt(sqL / this.timeL.length);
    const rmsR = Math.sqrt(sqR / this.timeR.length);
    return {
      rmsL,
      rmsR,
      bins: this.fftBins,
      sampleRate: this.ctx ? this.ctx.sampleRate : 48000
    };
  }

  computeResponseCurve(profile, freqs) {
    const out = new Float32Array(freqs.length);
    if (!profile) return out;
    const preamp = profile.preampDb || 0;
    const sr = this.ctx ? this.ctx.sampleRate : 48000;
    for (let i = 0; i < freqs.length; i++) {
      const f = freqs[i];
      let db = preamp;
      const w = (2 * Math.PI * f) / sr;
      const cosW = Math.cos(w);
      const sinW = Math.sin(w);
      for (const b of profile.bands || []) {
        if (!b.enabled || Math.abs(b.gain) < 0.01) continue;
        db += biquadMagDb(b.type, b.freq, b.gain, b.q, sr, cosW, sinW);
      }
      out[i] = db;
    }
    return out;
  }
}

function biquadMagDb(type, fc, gainDb, q, sr, cosW, sinW) {
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * Math.max(20, Math.min(sr * 0.48, fc))) / sr;
  const cw0 = Math.cos(w0);
  const sw0 = Math.sin(w0);
  const alpha = sw0 / (2 * Math.max(0.1, q));
  let b0, b1, b2, a0, a1, a2;

  if (type === 'LS') {
    const t = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) - (A - 1) * cw0 + t);
    b1 = 2 * A * ((A - 1) - (A + 1) * cw0);
    b2 = A * ((A + 1) - (A - 1) * cw0 - t);
    a0 = (A + 1) + (A - 1) * cw0 + t;
    a1 = -2 * ((A - 1) + (A + 1) * cw0);
    a2 = (A + 1) + (A - 1) * cw0 - t;
  } else if (type === 'HS') {
    const t = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) + (A - 1) * cw0 + t);
    b1 = -2 * A * ((A - 1) + (A + 1) * cw0);
    b2 = A * ((A + 1) + (A - 1) * cw0 - t);
    a0 = (A + 1) - (A - 1) * cw0 + t;
    a1 = 2 * ((A - 1) - (A + 1) * cw0);
    a2 = (A + 1) - (A - 1) * cw0 - t;
  } else {
    b0 = 1 + alpha * A;
    b1 = -2 * cw0;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cw0;
    a2 = 1 - alpha / A;
  }
  b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;

  const cos2W = 2 * cosW * cosW - 1;
  const sin2W = 2 * sinW * cosW;
  const numRe = b0 + b1 * cosW + b2 * cos2W;
  const numIm = -b1 * sinW - b2 * sin2W;
  const denRe = 1 + a1 * cosW + a2 * cos2W;
  const denIm = -a1 * sinW - a2 * sin2W;
  const magSq = (numRe * numRe + numIm * numIm) / Math.max(1e-12, denRe * denRe + denIm * denIm);
  return 10 * Math.log10(Math.max(1e-12, magSq));
}

export function parseEqualizerApoText(rawText, name = 'AutoEQ Import') {
  let preampDb = 0;
  const bands = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const preM = line.match(/^Preamp:\s*([+-]?\d+(?:\.\d+)?)\s*dB/i);
    if (preM) {
      preampDb = Math.max(-24, Math.min(0, parseFloat(preM[1])));
      continue;
    }
    const fM = line.match(/^Filter\s+\d+:\s*(ON|OFF)\s+(PK|LSC|LS|HSC|HS)\s+Fc\s+(\d+(?:\.\d+)?)\s*Hz\s+Gain\s+([+-]?\d+(?:\.\d+)?)\s*dB\s+Q\s+(\d+(?:\.\d+)?)/i);
    if (fM && bands.length < 10) {
      const tRaw = fM[2].toUpperCase();
      const type = tRaw.startsWith('LS') ? 'LS' : tRaw.startsWith('HS') ? 'HS' : 'PK';
      bands.push({
        enabled: fM[1].toUpperCase() === 'ON',
        type,
        freq: Math.max(20, Math.min(20000, parseFloat(fM[3]))),
        gain: Math.max(-15, Math.min(15, parseFloat(fM[4]))),
        q: Math.max(0.1, Math.min(10, parseFloat(fM[5])))
      });
    }
  }
  if (bands.length === 0) return null;
  return { id: `apo_${Date.now()}`, name, preampDb, bands };
}

export function exportEqualizerApoText(profile) {
  const lines = [`Preamp: ${(profile.preampDb || 0).toFixed(1)} dB`];
  (profile.bands || []).forEach((b, idx) => {
    const code = b.type === 'LS' ? 'LSC' : b.type === 'HS' ? 'HSC' : 'PK';
    lines.push(
      `Filter ${idx + 1}: ${b.enabled ? 'ON' : 'OFF'} ${code} Fc ${Math.round(b.freq)} Hz Gain ${(b.gain || 0).toFixed(1)} dB Q ${(b.q || 1).toFixed(2)}`
    );
  });
  return lines.join('\n');
}
