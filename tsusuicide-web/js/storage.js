const SETTINGS_KEY = 'tsusuicide_web_settings_v1';
const PEQ_PROFILES_KEY = 'tsusuicide_web_peq_profiles_v1';
const RADIO_PREFS_KEY = 'tsusuicide_web_radio_prefs_v1';

export const DEFAULT_SETTINGS = {
  themeMode: 'dark', // 'dark' | 'light'
  crystalGlass: true,
  dynamicAlbumColor: true,
  colorIntensity: 'natural', // 'natural' | 'soft' | 'bright' | 'bold'
  hueShiftDeg: 0,
  peqEnabled: true,
  volume: 0.85,
  userName: 'Tshusui'
};

export function createFlatPeqProfile(name = 'Flat Reference') {
  return {
    id: 'flat_default',
    name,
    preampDb: 0,
    bands: [
      { enabled: true, type: 'LS', freq: 80, gain: 0, q: 0.71 },
      { enabled: true, type: 'PK', freq: 170, gain: 0, q: 1.0 },
      { enabled: true, type: 'PK', freq: 400, gain: 0, q: 1.0 },
      { enabled: true, type: 'PK', freq: 1000, gain: 0, q: 1.0 },
      { enabled: true, type: 'PK', freq: 2400, gain: 0, q: 1.2 },
      { enabled: true, type: 'PK', freq: 4200, gain: 0, q: 1.4 },
      { enabled: true, type: 'PK', freq: 6500, gain: 0, q: 1.4 },
      { enabled: true, type: 'PK', freq: 8500, gain: 0, q: 1.5 },
      { enabled: true, type: 'PK', freq: 11000, gain: 0, q: 1.4 },
      { enabled: true, type: 'HS', freq: 14000, gain: 0, q: 0.71 }
    ]
  };
}

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {}
}

export function loadPeqStore() {
  try {
    const raw = localStorage.getItem(PEQ_PROFILES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
        return parsed;
      }
    }
  } catch {}
  const def = createFlatPeqProfile();
  return { activeId: def.id, profiles: [def] };
}

export function savePeqStore(store) {
  try {
    localStorage.setItem(PEQ_PROFILES_KEY, JSON.stringify(store));
  } catch {}
}

function randomCode(len) {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

export function loadRadioPrefs() {
  try {
    const raw = localStorage.getItem(RADIO_PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (p.mySlug) return p;
    }
  } catch {}
  const fresh = {
    mySlug: `tsu-${randomCode(5)}`,
    relayBaseUrl: 'https://ntfy.sh'
  };
  saveRadioPrefs(fresh);
  return fresh;
}

export function saveRadioPrefs(prefs) {
  try {
    localStorage.setItem(RADIO_PREFS_KEY, JSON.stringify(prefs));
  } catch {}
}

export function regenerateSlug() {
  const prefs = loadRadioPrefs();
  prefs.mySlug = `tsu-${randomCode(5)}`;
  saveRadioPrefs(prefs);
  return prefs;
}
