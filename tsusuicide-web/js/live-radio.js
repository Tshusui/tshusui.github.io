const VERSION_KEYWORDS = [
  'live', 'demo', 'remix', 'acoustic', 'instrumental', 'cover',
  'jerk', 'slowed', 'speed up', 'sped up', 'karaoke', 'nightcore', '8d', 'reverb'
];

function stripAccents(str) {
  return (str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D');
}

export function extractVersionFlags(raw) {
  const low = stripAccents(raw).toLowerCase();
  const out = new Set();
  for (const kw of VERSION_KEYWORDS) {
    if (new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(low)) out.add(kw);
  }
  return out;
}

export function cleanTitle(raw) {
  let s = (raw || '').trim();
  s = s.replace(/^\s*(?:[a-d]\d+|\d{1,3})\s*[.\-_)]\s*/i, '');
  s = s.replace(/\s*[(\[](?:[^()\[\]]*(?:remaster|deluxe|edition|flac|hi-?res|official|video|audio|lyric|hd|4k|hq|explicit|clean|mono|stereo|anniversary|bonus|version|radio edit|album)[^()\[\]]*)[)\]]/gi, ' ');
  s = s.replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, '');
  s = stripAccents(s).toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s;
}

function tokenSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = new Set(a.split(' ').filter(Boolean));
  const setB = new Set(b.split(' ').filter(Boolean));
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter++;
  const union = Math.max(1, setA.size + setB.size - inter);
  const boost = (a.includes(b) || b.includes(a)) ? 0.15 : 0;
  return Math.min(1, inter / union + boost);
}

export function matchOfflineTrack(payload, localTracks) {
  if (!payload || !payload.title || !localTracks?.length) return null;
  const tTitle = cleanTitle(payload.title);
  const tFlags = extractVersionFlags(payload.title);
  let best = null;
  let bestScore = 0;
  for (const tr of localTracks) {
    const cFlags = extractVersionFlags(tr.title);
    if (cFlags.size !== tFlags.size || [...cFlags].some((f) => !tFlags.has(f))) continue;
    if (payload.durationMs > 0 && tr.durationMs > 0 && Math.abs(payload.durationMs - tr.durationMs) > 8000) continue;
    const sim = tokenSimilarity(tTitle, cleanTitle(tr.title));
    if (sim >= 0.72 && sim > bestScore) {
      bestScore = sim;
      best = tr;
    }
  }
  return best;
}

export function extractYouTubeVideoId(sourceId, url) {
  if (sourceId && /^[a-zA-Z0-9_-]{11}$/.test(sourceId)) return sourceId;
  if (!url) return null;
  const m = url.match(/(?:v=|youtu\.be\/|embed\/|shorts\/)([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}

export function extractSlugFromInput(raw) {
  const s = (raw || '').trim();
  if (!s) return '';
  const m1 = s.match(/(?:\/live\/|tsusuicide:\/\/live\/|[?&]live=)([a-zA-Z0-9_-]{3,32})/i);
  if (m1) return m1[1].toLowerCase();
  const m2 = s.match(/\btsu-[a-zA-Z0-9_-]{3,24}\b/i);
  if (m2) return m2[0].toLowerCase();
  return s.split('/').pop().split('?')[0].split('#')[0].toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
}

export class LiveRadioClient {
  constructor(callbacks) {
    this.cb = callbacks; // { onStateChange, onRemotePlayback, onToast }
    this.clientId = 'web_' + Math.random().toString(36).slice(2, 10);
    this.ws = null;
    this.hbTimer = null;
    this.connectedAtMs = 0;
    this.peers = new Map();

    this.state = {
      isConnected: false,
      isConnecting: false,
      isHost: false,
      slug: '',
      relayBaseUrl: 'https://ntfy.sh',
      listenerCount: 0,
      clockOffsetMs: 0,
      manualOffsetMs: 0,
      autoFollow: true,
      remoteState: null,
      auxQueue: [],
      notes: [],
      peqCards: []
    };
  }

  getShareableWebLink(slug) {
    const s = slug || this.state.slug;
    if (window.location.protocol.startsWith('http')) {
      const u = new URL(window.location.href);
      u.search = `?live=${encodeURIComponent(s)}`;
      u.hash = '';
      return u.toString();
    }
    return `tsusuicide://live/${s}`;
  }

  connect(slug, asHost, relayBaseUrl, displayName) {
    this.disconnect(true);
    const cleanSlug = extractSlugFromInput(slug);
    if (!cleanSlug) {
      this.cb.onToast?.('Mã đài không hợp lệ.');
      return;
    }
    const base = (relayBaseUrl || 'https://ntfy.sh').trim().replace(/\/+$/, '');
    const topic = `tsusuicide_radio_v520_${cleanSlug}`;
    const wsBase = base.startsWith('https://') ? 'wss://' + base.slice(8)
      : base.startsWith('http://') ? 'ws://' + base.slice(7) : 'wss://' + base;

    this.state = {
      ...this.state,
      isConnected: false,
      isConnecting: true,
      isHost: asHost,
      slug: cleanSlug,
      relayBaseUrl: base,
      listenerCount: 1,
      remoteState: null,
      auxQueue: [],
      notes: [],
      peqCards: []
    };
    this.peers.clear();
    this.emit();

    const wsUrl = `${wsBase}/${topic}/ws?since=10m`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.connectedAtMs = Date.now();
      this.state.isConnected = true;
      this.state.isConnecting = false;
      this.emit();
      this.cb.onToast?.(asHost ? `Đài ${cleanSlug} đã mở (ON AIR)!` : `Đã vào đài ${cleanSlug}!`);

      this.publish({
        type: 'hello',
        cid: this.clientId,
        role: asHost ? 'host' : 'listener',
        name: displayName || (asHost ? 'Host Web' : 'Web Listener'),
        sentAtMs: Date.now()
      });

      if (asHost && this.cb.getHostPlaybackPayload) {
        const p = this.cb.getHostPlaybackPayload();
        if (p) this.broadcastHostState(p);
      }

      clearInterval(this.hbTimer);
      this.hbTimer = setInterval(() => {
        if (!this.state.isConnected) return;
        const now = Date.now();
        for (const [k, ts] of this.peers.entries()) {
          if (now - ts > 45000) this.peers.delete(k);
        }
        this.state.listenerCount = this.peers.size + 1;
        this.emit();
        this.publish({ type: 'hb', cid: this.clientId, role: asHost ? 'host' : 'listener' });
      }, 18000);
    };

    ws.onmessage = (evt) => {
      if (this.ws !== ws) return;
      this.handleNtfyRaw(evt.data);
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      const wasUp = this.state.isConnected || this.state.isConnecting;
      clearInterval(this.hbTimer);
      this.state.isConnected = false;
      this.state.isConnecting = false;
      this.state.listenerCount = 0;
      this.peers.clear();
      this.emit();
      if (wasUp) this.cb.onToast?.('Đã ngắt kết nối đài.');
    };

    ws.onerror = () => {
      this.cb.onToast?.('Lỗi kết nối tới Relay ntfy.sh.');
    };
  }

  disconnect(silent = false) {
    const wasConn = this.state.isConnected;
    if (wasConn) {
      this.publish({ type: 'bye', cid: this.clientId });
    }
    clearInterval(this.hbTimer);
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try { old.close(); } catch {}
    }
    this.peers.clear();
    this.state.isConnected = false;
    this.state.isConnecting = false;
    this.state.isHost = false;
    this.state.listenerCount = 0;
    this.state.remoteState = null;
    this.emit();
    if (wasConn && !silent) this.cb.onToast?.('Đã rời đài.');
  }

  async publish(packet) {
    if (!this.state.slug) return;
    const topic = `tsusuicide_radio_v520_${this.state.slug}`;
    const url = `${this.state.relayBaseUrl}/${topic}`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify(packet)
      });
      const dateHdr = res.headers.get('Date');
      if (dateHdr) {
        const srv = Date.parse(dateHdr);
        if (!Number.isNaN(srv) && srv > 1700000000000) {
          this.state.clockOffsetMs = srv - Date.now();
        }
      }
    } catch {}
  }

  handleNtfyRaw(raw) {
    let env;
    try { env = JSON.parse(raw); } catch { return; }
    if (env.event !== 'message') return;
    const isReplay = env.time && (env.time * 1000) < (this.connectedAtMs - 3000);
    const innerStr = (env.message || '').trim();
    if (!innerStr.startsWith('{')) return;
    let msg;
    try { msg = JSON.parse(innerStr); } catch { return; }
    if (msg.cid === this.clientId) return;

    if (msg.cid && !isReplay) {
      this.peers.set(msg.cid, Date.now());
      this.state.listenerCount = this.peers.size + 1;
    }

    switch (msg.type) {
      case 'hello':
        if (!isReplay && this.state.isHost) {
          const p = this.cb.getHostPlaybackPayload?.();
          if (p) this.broadcastHostState(p);
          this.publish({ type: 'hb', cid: this.clientId, role: 'host' });
        }
        break;
      case 'bye':
        if (msg.cid) {
          this.peers.delete(msg.cid);
          this.state.listenerCount = this.peers.size + 1;
        }
        break;
      case 'state':
        if (msg.payload) {
          this.state.remoteState = msg.payload;
          if (!this.state.isHost) {
            this.cb.onRemotePlayback?.(msg.payload, isReplay);
          }
        }
        break;
      case 'aux_add':
        if (msg.item && !this.state.auxQueue.some((x) => x.id === msg.item.id)) {
          this.state.auxQueue = [...this.state.auxQueue, msg.item].slice(-30);
        }
        break;
      case 'aux_pop':
        this.state.auxQueue = msg.id
          ? this.state.auxQueue.filter((x) => x.id !== msg.id)
          : this.state.auxQueue.slice(1);
        break;
      case 'note':
        if (msg.note && !this.state.notes.some((n) => n.id === msg.note.id)) {
          this.state.notes = [...this.state.notes, msg.note].slice(-20);
        }
        break;
      case 'peq_share':
        if (msg.card) {
          this.state.peqCards = [...this.state.peqCards, msg.card].slice(-10);
        }
        break;
    }
    this.emit();
  }

  broadcastHostState(payload) {
    if (!this.state.isConnected || !this.state.isHost) return;
    const stamped = { ...payload, updatedAtServerMs: this.estimatedServerNowMs() };
    this.publish({ type: 'state', cid: this.clientId, payload: stamped });
  }

  sendAuxItem(item) {
    if (!this.state.isConnected) return;
    this.state.auxQueue = [...this.state.auxQueue, item].slice(-30);
    this.emit();
    this.publish({ type: 'aux_add', cid: this.clientId, item });
  }

  popAuxItem(id) {
    this.state.auxQueue = this.state.auxQueue.filter((x) => x.id !== id);
    this.emit();
    this.publish({ type: 'aux_pop', cid: this.clientId, id });
  }

  sendNote(senderName, text, positionMs, trackTitle) {
    const clean = (text || '').trim();
    if (!clean || !this.state.isConnected) return;
    const note = {
      id: `${Date.now()}_${this.clientId}`,
      senderName: senderName || 'Web',
      text: clean.slice(0, 140),
      positionMs: Math.max(0, Math.round(positionMs || 0)),
      trackTitle: trackTitle || '',
      timestampMs: Date.now()
    };
    this.state.notes = [...this.state.notes, note].slice(-20);
    this.emit();
    this.publish({ type: 'note', cid: this.clientId, note });
  }

  sharePeq(senderName, trackTitle, trackArtist, profile) {
    if (!this.state.isConnected || !profile) return;
    const card = {
      senderName: senderName || 'Web',
      trackTitle: trackTitle || '',
      trackArtist: trackArtist || '',
      profileName: profile.name || 'Web PEQ',
      preampDb: profile.preampDb || 0,
      bands: (profile.bands || []).map((b) => ({
        en: !!b.enabled,
        t: b.type || 'PK',
        f: b.freq || 1000,
        g: b.gain || 0,
        q: b.q || 1.0
      })),
      timestampMs: Date.now()
    };
    this.state.peqCards = [...this.state.peqCards, card].slice(-10);
    this.emit();
    this.publish({ type: 'peq_share', cid: this.clientId, card });
    this.cb.onToast?.(`Đã gửi thẻ PEQ '${card.profileName}' vào đài!`);
  }

  estimatedServerNowMs() {
    return Date.now() + this.state.clockOffsetMs;
  }

  computeTargetPosMs(payload) {
    if (!payload) return 0;
    const elapsed = (payload.isPlaying && payload.updatedAtServerMs > 0)
      ? Math.max(0, Math.min(120000, this.estimatedServerNowMs() - payload.updatedAtServerMs))
      : 0;
    const raw = (payload.positionMs || 0) + elapsed + this.state.manualOffsetMs;
    return payload.durationMs > 0 ? Math.max(0, Math.min(payload.durationMs, raw)) : Math.max(0, raw);
  }

  nudgeOffset(deltaMs) {
    this.state.manualOffsetMs = Math.max(-10000, Math.min(10000, this.state.manualOffsetMs + deltaMs));
    this.emit();
  }

  setAutoFollow(v) {
    this.state.autoFollow = !!v;
    this.emit();
  }

  emit() {
    this.cb.onStateChange?.({ ...this.state });
  }
}
