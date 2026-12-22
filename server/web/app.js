/* Aura Remote — phone-first control for Aura on the TV.
 *
 * Two paths:
 *   aura — Jellyfin remote-control protocol + Aura's mirror link (primary)
 *   cast — the homelab bridge loads a direct-play URL onto a Cast target (fallback)
 * The ADB-bridge endpoints the server still exposes (launch, D-pad, screen) are
 * not driven from this UI; launching Aura is the only ADB call still used.
 */

const CLIENT = 'Aura Remote';
const VERSION = '0.3.0';
const POLL_MS = 2000;
const ATMOS_TTL_MS = 24 * 60 * 60 * 1000;
const TV_HINT = /streamer|android tv|shield|\btv\b/i;

const LIB_TABS = ['albums', 'artists', 'playlists', 'tracks', 'recent'];

const $ = id => document.getElementById(id);

const store = {
  get: k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
  del: k => localStorage.removeItem(k),
};

function newDeviceId() {
  // crypto.randomUUID is secure-context only; plain HTTP on the LAN has none,
  // and a throw here kills the whole script.
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return 'aura-remote-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

let deviceId = store.get('deviceId');
if (!deviceId) { deviceId = newDeviceId(); store.set('deviceId', deviceId); }

const state = {
  server: '', token: '', userId: '', userName: '', deviceId,
  bridge: store.get('bridge') || location.origin,
  bridgeReady: false,
  bridgeError: '',
  sessions: [], castTargets: [], target: null,
  np: null, seeking: false, repeat: 'RepeatNone', shuffle: false,
  launching: false, lastLaunch: 0, launchError: '',
  autoLaunch: store.get('autoLaunch') !== false,
  // Whether the bridge can start Aura on the TV over ADB (from /api/config).
  adbConfigured: false,
  auraConfigured: false,
  lib: LIB_TABS.includes(store.get('lib')) ? store.get('lib') : 'albums',
  atmos: null,
  mirrorOn: store.get('mirrorOn') === true,
  mirrorTimer: null,
  mirrorApplying: false,
  mirrorSig: '',
  queueSig: '',
  aura: null,
  // The one TV the bridge's mirror link reaches: AURA_LINK and its /state name.
  link: { address: '', deviceName: '', ownEndpoint: '' },
  unpaired: false,
  // Whether the picker has looked for targets once: until then a remembered
  // target that is not the linked TV may simply not be found yet.
  targetsLoaded: false,
  pairing: false,
  pairError: '',
  queue: [],
  queueIndex: 0,
  lyricsOn: false,
  lyricsFor: null,
  lyricsLines: null,
  lyricsSig: '',
  lyricsTimer: null,
  // Where the playback clock was last anchored to a reported position.
  npClock: null,
  detailRequest: null,
  // The tracks of the open sheet, in the order they play.
  sheetTracks: [],
  // Playlists that exist only in Aura on the linked TV: { id, name, covers }.
  smart: [],
  // Whether the target was the linked TV when the Playlists grid was last loaded
  // (with no target yet, the linked TV is the only one); null until loaded once.
  smartLinked: null,
  // Whether the TV gave that load an answer. Without one (TV asleep, its index not
  // ready, no target found yet) the grid asks again once the TV answers the mirror.
  smartAnswered: false,
  // The smart playlists request on the wire, so a retry never doubles it.
  smartAsk: null,
  // The server playlists the grid shows, to redraw it when the smart ones arrive.
  playlistItems: null,
  // Bumped by every loadLibrary(): an older call that finishes late is dropped.
  libraryRequest: 0,
  // The Jellyfin playlist the detail sheet shows, which its heart marks; null otherwise.
  sheetPlaylist: null,
  timer: null,
};


/* ---------------- bridge session ----------------
 * The bridge trusts Jellyfin as the identity provider: a valid Jellyfin token
 * buys an HttpOnly cookie, and every API call then rides on that cookie. The
 * Jellyfin token stays in localStorage (the PWA needs it for API calls); the
 * Aura pairing token never leaves the bridge.
 */

let authEpoch = 0;
let bridgeLogin = null;

async function ensureBridgeSession(force = false) {
  if (!state.token) return false;
  // A login on the wire (also a forced one, while bridgeReady is still true)
  // is the one to wait for.
  if (bridgeLogin) return bridgeLogin;
  if (state.bridgeReady && !force) return true;
  bridgeLogin = loginBridgeSession().finally(() => { bridgeLogin = null; });
  return bridgeLogin;
}

async function loginBridgeSession() {
  const epoch = authEpoch;
  try {
    const res = await fetch(`${state.bridge}/api/session/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server: state.server, token: state.token }),
    });
    if (!res.ok) throw new Error((await res.text()).slice(0, 140));
    if (epoch !== authEpoch) return false;
    state.bridgeReady = true;
    state.bridgeError = '';
    return true;
  } catch (e) {
    if (epoch !== authEpoch) return false;
    state.bridgeReady = false;
    state.bridgeError = e.message || 'bridge refused the session';
    return false;
  }
}

async function bridgeFetch(path, opts = {}) {
  if (!state.token) throw new Error('signed out');
  const epoch = authEpoch;
  // Until this account's sign-in has set the cookie, the browser may still hold
  // the previous account's (its bridge sign-out failed): a request sent now would
  // be answered for that account. Wait for the sign-in, and send nothing without it.
  if (!state.bridgeReady || bridgeLogin) await ensureBridgeSession();
  if (epoch !== authEpoch || !state.token) throw new Error('signed out');
  if (!state.bridgeReady) throw new Error(state.bridgeError || 'no bridge session');
  let res = await fetch(state.bridge + path, opts);
  if (res.status === 401 && epoch === authEpoch) {
    const renewed = await ensureBridgeSession(true);
    if (epoch === authEpoch) {
      // Without a bridge session the 401 is the bridge's own, not the TV refusing
      // the pairing: callers must not take it for an answer from the TV.
      if (!renewed) throw new Error(state.bridgeError || 'no bridge session');
      res = await fetch(state.bridge + path, opts);
    }
  }
  if (epoch !== authEpoch || !state.token) throw new Error('signed out');
  return res;
}

/* ---------------- helpers ---------------- */

function authHeader(token = state.token) {
  let h = `MediaBrowser Client="${CLIENT}", Device="Web", DeviceId="${state.deviceId}", Version="${VERSION}"`;
  if (token) h += `, Token="${token}"`;
  return h;
}

function toast(msg, ms = 2200) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), ms);
}

function fmt(sec) {
  if (!isFinite(sec) || sec <= 0) return '0:00';
  return `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function api(path, { method = 'GET', body, server = state.server, token = state.token } = {}) {
  const res = await fetch(server + path, {
    method,
    headers: { Authorization: authHeader(token), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) throw new Error('unauthorized');
  return res;
}

function imageUrl(item, size = 400, type = 'Primary') {
  // Many tracks have no image of their own, only their album's.
  if (type === 'Primary' && !item?.ImageTags?.Primary && item?.AlbumId && item.AlbumPrimaryImageTag) {
    item = { Id: item.AlbumId, ImageTags: { Primary: item.AlbumPrimaryImageTag } };
  }
  const tag = type === 'Backdrop' ? item?.BackdropImageTags?.[0] : item?.ImageTags?.[type];
  if (!item?.Id || !tag) return '';
  const imagePath = type === 'Backdrop' ? 'Backdrop/0' : type;
  const dimension = type === 'Backdrop' || type === 'Banner' ? 'maxWidth' : 'maxHeight';
  return `${state.server}/Items/${encodeURIComponent(item.Id)}/Images/${imagePath}?tag=${encodeURIComponent(tag)}&${dimension}=${size}&api_key=${encodeURIComponent(state.token)}`;
}

/* ---------------- auth ---------------- */

const loginServer = () => $('server').value.trim().replace(/\/$/, '');
let quickConnect = null;
let passwordAttempt = null;

function cancelQuickConnect() {
  if (quickConnect) {
    clearTimeout(quickConnect.timer);
    clearTimeout(quickConnect.expiry);
    quickConnect.controller.abort();
  }
  quickConnect = null;
  $('quickConnectPanel').classList.add('hidden');
  $('quickConnectCode').textContent = '';
  $('quickConnectBtn').disabled = !!passwordAttempt;
  $('loginBtn').disabled = !!passwordAttempt;
}

function completeLogin(server, data) {
  cancelQuickConnect();
  state.server = server;
  state.token = data.AccessToken;
  state.userId = data.User.Id;
  state.userName = data.User.Name;
  // A new sign-in needs its own bridge session, whatever cookie is left.
  state.bridgeReady = false;
  store.del('bridgeLogoutPending');
  store.set('lastServer', server);
  store.set('auth', { server, token: state.token, userId: state.userId, userName: state.userName });
  $('pass').value = '';
  enterApp();
}

async function startQuickConnect() {
  if (passwordAttempt || quickConnect) return;
  cancelQuickConnect();
  const server = loginServer();
  $('loginError').textContent = '';
  if (!server) { $('loginError').textContent = tr('Jellyfin server is required.'); return; }
  const attempt = { controller: new AbortController() };
  quickConnect = attempt;
  $('quickConnectBtn').disabled = true;
  $('loginBtn').disabled = true;
  $('quickConnectPanel').classList.remove('hidden');
  const expired = tr('Quick Connect code expired. Please try again.');
  const fail = message => {
    if (quickConnect !== attempt) return;
    cancelQuickConnect();
    $('loginError').textContent = message;
  };
  attempt.expiry = setTimeout(() => fail(expired), 5 * 60 * 1000);
  const request = async (path, body) => {
    const res = await fetch(server + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: authHeader(''), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: attempt.controller.signal,
    });
    if (!res.ok) throw new Error(path.startsWith('/QuickConnect/Connect') && [401, 404].includes(res.status)
      ? expired : tr('Server said {status}.', { status: res.status }));
    return res.json();
  };
  try {
    if (!await request('/QuickConnect/Enabled')) {
      fail(tr('Quick Connect is off on this server'));
      return;
    }
    if (quickConnect !== attempt) return;
    const data = await request('/QuickConnect/Initiate', {});
    if (quickConnect !== attempt) return;
    $('quickConnectCode').textContent = data.Code;
    const poll = async () => {
      if (quickConnect !== attempt) return;
      if ($('login').classList.contains('hidden')) { cancelQuickConnect(); return; }
      try {
        const result = await request('/QuickConnect/Connect?secret=' + encodeURIComponent(data.Secret));
        if (quickConnect !== attempt) return;
        if (result.Authenticated) {
          const auth = await request('/Users/AuthenticateWithQuickConnect', { Secret: data.Secret });
          if (quickConnect === attempt) completeLogin(server, auth);
        } else {
          attempt.timer = setTimeout(poll, 3000);
        }
      } catch (e) { fail(e.message); }
    };
    attempt.timer = setTimeout(poll, 3000);
  } catch (e) { fail(e.message); }
}

async function login() {
  if (passwordAttempt || quickConnect) return;
  const server = loginServer();
  const username = $('user').value.trim();
  const pw = $('pass').value;
  const err = $('loginError');
  err.textContent = '';
  if (!server || !username || !pw) { err.textContent = tr('All three fields are required.'); return; }

  const attempt = {};
  passwordAttempt = attempt;
  $('loginBtn').disabled = true;
  $('quickConnectBtn').disabled = true;
  try {
    const res = await fetch(`${server}/Users/AuthenticateByName`, {
      method: 'POST',
      headers: { Authorization: authHeader(''), 'Content-Type': 'application/json' },
      body: JSON.stringify({ Username: username, Pw: pw }),
    });
    if (!res.ok) throw new Error(res.status === 401 ? tr('Wrong username or password.') : tr('Server said {status}.', { status: res.status }));
    const data = await res.json();

    if (passwordAttempt === attempt) completeLogin(server, data);
  } catch (e) {
    if (passwordAttempt !== attempt) return;
    err.textContent = (e.name === 'TypeError' || /fetch/i.test(e.message))
      ? tr("Can't reach {server}. Check the address and that you're on the same network.", { server })
      : e.message;
  } finally {
    if (passwordAttempt === attempt) {
      passwordAttempt = null;
      cancelQuickConnect();
    }
  }
}

async function logout() {
  passwordAttempt = null;
  cancelQuickConnect();
  if (!state.token) return;
  authEpoch++;
  state.server = state.token = state.userId = state.userName = '';
  state.bridgeReady = false;
  state.bridgeError = '';
  state.launching = false;
  state.launchError = '';
  // What the account saw: a library load still on the wire belongs to it too.
  state.libraryRequest++;
  state.detailRequest = null;
  state.smart = [];
  state.smartLinked = null;
  state.smartAnswered = false;
  state.smartAsk = null;
  state.playlistItems = null;
  // The next account looks for its remembered target afresh.
  state.targetsLoaded = false;
  state.target = null;
  state.sessions = [];
  state.castTargets = [];
  clearTargetView();
  renderQueue(true);
  // The sheets sit outside #main: an open one would stay over Sign in, and the
  // next account would play the tracks it listed.
  closeSheet('detailSheet');
  closeSheet('deviceSheet');
  state.sheetTracks = [];
  store.set('bridgeLogoutPending', true);
  clearInterval(state.timer);
  clearInterval(state.mirrorTimer);
  setLyricsVisible(false);
  $('main').classList.add('hidden');
  await finishBridgeLogout();
}

async function finishBridgeLogout() {
  store.del('auth');
  $('login').classList.add('hidden');
  // A login already on the wire can still set the HttpOnly cookie.
  await bridgeLogin;
  // Drop the server-side session too: the cookie is HttpOnly and lives 30 days,
  // so clearing local storage alone leaves a live bridge session behind.
  try {
    const res = await fetch(`${state.bridge}/api/session/logout`, { method: 'POST', keepalive: true });
    if (res.ok) store.del('bridgeLogoutPending');
  } catch { /* retry on the next visit if the bridge is unreachable */ }
  $('login').classList.remove('hidden');
}

function enterApp() {
  passwordAttempt = null;
  cancelQuickConnect();
  $('login').classList.add('hidden');
  $('main').classList.remove('hidden');
  ensureBridgeSession().then(ready => { if (ready) loadLink(); });
  startPolling();
  loadLibrary();
  buildAtmosCatalog();
  startMirror();
}

/* ---------------- targets ---------------- */

// Retried from pollMirror until the bridge has answered once.
async function loadLink() {
  if (state.link.loading) return;
  state.link.loading = true;
  try {
    const res = await bridgeFetch(`/api/aura/paired`);
    if (res.ok) {
      state.link.address = (await res.json()).link || '';
      state.link.loaded = true;
      refreshSmartPlaylists();
      if (state.token) renderNowPlaying();
    }
  } catch { /* bridge unreachable — retried on the next mirror poll */ }
  finally { state.link.loading = false; }
}

// Only the bridge's own TV can be reached over the mirror link; every other Aura
// in the picker goes through Jellyfin.
function targetRoute() {
  return AuraRouting.routeFor(state.target, state.sessions.map(s => s.raw), state.link);
}

function targetIsLinked() {
  return targetRoute() === 'link';
}

// The D-pad, TV navigation, mirror and its queue exist only on the mirror link.
// With nothing selected there is only the linked TV to talk to, unless the
// remembered target is still being looked for: it may be another TV.
function linkReachesTarget() {
  if (state.target) return targetIsLinked();
  return !store.get('targetKey') || state.targetsLoaded;
}

// ADB reaches a single TV: the linked one when AURA_LINK is set, else any Aura TV.
// Until the link's address is known, the linked TV cannot be told apart.
function adbReachesTarget() {
  if (!state.adbConfigured || state.target?.kind !== 'aura') return false;
  return state.link.address ? targetIsLinked() : !state.auraConfigured;
}

function looksLikeEmulator(session) {
  const name = `${session.DeviceName || ''} ${session.Client || ''}`;
  const endpoint = session.RemoteEndPoint || '';
  return /emulator|emulated|avd|sdk_gphone/i.test(name) || /^(127\.|10\.0\.2\.)/.test(endpoint);
}

function scoreAura(s) {
  let score = 100;
  if (looksLikeEmulator(s)) score -= 1000;        // never the default while a real TV exists
  if (TV_HINT.test(s.DeviceName || '')) score += 20;
  if (s.NowPlayingItem) score += 5;
  return score;
}

async function refreshTargets() {
  const epoch = authEpoch;
  const [sessionsRes, castRes] = await Promise.all([
    api('/Sessions').catch(() => null),
    bridgeFetch(`/api/targets`).catch(() => null),
  ]);

  const sessions = sessionsRes && sessionsRes.ok ? await sessionsRes.json() : [];
  const cast = castRes && castRes.ok ? (await castRes.json()).targets : [];
  // Signed out meanwhile: these targets were looked up for the previous account.
  if (epoch !== authEpoch) return;

  const own = sessions.find(s => s.DeviceId === state.deviceId);
  state.link.ownEndpoint = own?.RemoteEndPoint || '';
  // A Quick Connect session has no address until a request that concerns the
  // session itself arrives; browsing and polling do not count.
  if (own && !own.RemoteEndPoint) api('/Sessions/Capabilities', { method: 'POST' }).catch(() => {});
  state.sessions = sessions
    .filter(s => s.Client === 'Aura' && s.SupportsRemoteControl)
    .sort((a, b) => scoreAura(b) - scoreAura(a))
    .map(s => ({
      kind: 'aura',
      key: 'aura:' + s.Id,
      label: s.DeviceName || 'Android TV',
      sub: `${s.RemoteEndPoint || ''}${looksLikeEmulator(s) ? ' · emulator' : ''}`,
      sessionId: s.Id,
      emulator: looksLikeEmulator(s),
      raw: s,
    }));

  state.castTargets = cast.map(t => ({
    kind: 'cast', key: 'cast:' + t.name, label: t.name, sub: t.model || t.host,
  }));

  const all = [...state.sessions, ...state.castTargets];
  const remembered = store.get('targetKey');
  const keep = state.target && all.find(t => t.key === state.target.key);
  const previousKey = state.target?.key;
  state.target = keep
    || (remembered && all.find(t => t.key === remembered))
    || state.sessions[0]
    || state.castTargets.find(t => TV_HINT.test(t.label))
    || state.castTargets[0]
    || null;
  // Only a complete answer says the remembered target is gone; after a failed
  // fetch it may just not have been listed.
  if (sessionsRes?.ok && castRes?.ok) state.targetsLoaded = true;

  if (state.target?.key !== previousKey) {
    clearTargetView();
    renderQueue(true);
  } else {
    // Same TV, but this browser's address may be new and make it the linked one.
    refreshSmartPlaylists();
  }
  renderTargetLabel();
}

// What was shown for the previous target; the next poll fills it for the new one.
function clearTargetView() {
  state.np = null;
  state.aura = null;
  state.queue = [];
  state.queueIndex = 0;
  state.queueSig = '';
  state.mirrorSig = '';
  $('dpadMsg').textContent = '';
  refreshSmartPlaylists();
  renderNowPlaying();
}

// Smart playlists belong to the linked TV: the grid drops them, or fetches them,
// whenever the target stops or starts being that TV. Picking another TV is one
// way; the same TV can also be recognized as linked only later, once Jellyfin
// reports this browser's address or the mirror link the TV's name. A pairing
// that has just succeeded makes the TV answer where it refused before, and a TV
// that did not answer the last load (asleep, not found yet) is asked again as
// soon as it answers the mirror link.
function refreshSmartPlaylists({ paired = false, reachable = false } = {}) {
  const linked = linkReachesTarget();
  if (!linked) state.smart = [];
  if (state.lib !== 'playlists' || $('search').value.trim()) return;
  const changed = state.smartLinked !== null && linked !== state.smartLinked;
  if (changed || (paired && linked)) { loadLibrary(); return; }
  if (reachable && linked && state.smartLinked && !state.smartAnswered && !state.smartAsk && state.playlistItems) {
    const request = state.libraryRequest;
    fillSmartPlaylists(() => request === state.libraryRequest);
  }
}

function renderTargetLabel() {
  const el = $('targetState');
  const t = state.target;
  if (!t) { el.textContent = tr('no target'); el.classList.remove('live'); return; }
  // The bar is narrow: the name counts, and Aura is what this remote is for.
  el.textContent = `${t.kind === 'aura' ? '' : 'Cast · '}${t.label}${t.emulator ? ' (emu)' : ''}`;
  el.classList.toggle('live', t.kind === 'aura');
  renderMirrorBtn();
}

function selectTarget(key) {
  const found = [...state.sessions, ...state.castTargets].find(t => t.key === key);
  if (!found) return;
  state.target = found;
  clearTargetView();
  store.set('targetKey', key);
  renderTargetLabel();
  closeSheet('deviceSheet');
  toast(tr('Using {device}', { device: found.label }));
  renderQueue(true);
  tick();
  pollMirror();
}

/* ---------------- now playing ---------------- */

function npFromSession(session) {
  if (!session?.NowPlayingItem) return null;
  return {
    item: session.NowPlayingItem,
    playing: !session.PlayState?.IsPaused,
    position: (session.PlayState?.PositionTicks || 0) / 1e7,
    duration: (session.NowPlayingItem.RunTimeTicks || 0) / 1e7,
    repeat: session.PlayState?.RepeatMode || 'RepeatNone',
    shuffle: session.PlayState?.PlaybackOrder === 'Shuffle',
  };
}

async function refreshNowPlaying() {
  const t = state.target;
  if (!t) { state.np = null; return; }

  if (t.kind === 'aura') {
    const session = state.sessions.find(s => s.key === t.key);
    state.np = npFromSession(session?.raw);
    if (state.np) { state.repeat = state.np.repeat; state.shuffle = state.np.shuffle; }
    if (!targetIsLinked()) await refreshJellyfinQueue(session?.raw, t.key);
    return;
  }

  try {
    const res = await bridgeFetch(`/api/status?device=${encodeURIComponent(t.label)}`);
    if (!res.ok) { state.np = null; return; }
    const s = await res.json();
    state.np = (s.playing || s.paused)
      ? { item: null, title: s.title, artist: s.artist, album: s.album,
          playing: s.playing, position: s.position_s || 0, duration: s.duration_s || 0 }
      : null;
  } catch { state.np = null; }
}

// A TV other than the linked one: its queue comes from Jellyfin's session.
const queueTitles = new Map();

async function refreshJellyfinQueue(session, key) {
  const { ids, index } = AuraRouting.queueFromSession(session);
  const missing = ids.filter(id => !queueTitles.has(id));
  // Batches of 100 ids keep the URL well under Jellyfin's request-line limit.
  for (let i = 0; i < missing.length; i += 100) {
    const batch = missing.slice(i, i + 100);
    try {
      const res = await api(`/Items?Ids=${batch.join(',')}&UserId=${state.userId}`);
      if (!res.ok) break;
      const items = (await res.json()).Items || [];
      items.forEach(it => queueTitles.set(it.Id, {
        title: it.Name, artist: it.AlbumArtist || (it.Artists || [])[0] || '',
      }));
      batch.forEach(id => { if (!queueTitles.has(id)) queueTitles.set(id, { title: tr('Unknown track'), artist: '' }); });
    } catch (e) {
      if (e.message === 'unauthorized') throw e;
      break;
    }
  }
  // The picker may have moved to another TV while the titles were loading.
  if (state.target?.key !== key) return;
  state.queue = ids.map(id => ({ id, ...(queueTitles.get(id) || { title: '…', artist: '' }) }));
  state.queueIndex = index;
  renderQueue();
}

function renderNowPlaying() {
  const np = state.np;
  const idle = $('npIdle');
  const launch = $('npLaunch');
  const active = $('npActive');
  const open = $('btnOpenAura');

  if (!np) {
    const canLaunch = !state.sessions.length;
    launch.classList.toggle('hidden', !canLaunch);
    idle.classList.toggle('hidden', canLaunch);
    active.classList.add('hidden');
    // Aura may be idle behind another app (Kodi, the launcher): bring it to the front.
    open.classList.toggle('hidden', canLaunch || !adbReachesTarget());
    open.textContent = state.launching ? tr('Starting…') : tr('Open Aura on the TV');
    open.disabled = state.launching;

    if (canLaunch) {
      $('launchMsg').textContent = state.launching
        ? tr('Starting Aura on the TV…')
        : state.launchError
          ? tr('Could not start Aura — {error}', { error: state.launchError })
          : tr("Aura isn't running on the TV.");
      $('btnLaunch').textContent = state.launching ? tr('Starting…') : tr('Start Aura');
      $('btnLaunch').disabled = state.launching;
    } else {
      idle.textContent = tr('Aura is idle. Pick something in Library.');
    }
    return;
  }

  launch.classList.add('hidden');
  idle.classList.add('hidden');
  open.classList.add('hidden');
  active.classList.remove('hidden');

  if (np.item) {
    $('npTitle').textContent = np.item.Name || '—';
    $('npArtist').textContent = np.item.Artists?.join(', ') || np.item.AlbumArtist || '';
    $('npAlbum').textContent = np.item.Album || '';
    const url = imageUrl(np.item);
    $('npArt').src = url;
    $('npArt').style.visibility = url ? 'visible' : 'hidden';
  } else {
    $('npTitle').textContent = np.title || '—';
    $('npArtist').textContent = np.artist || '';
    $('npAlbum').textContent = np.album || '';
    $('npArt').style.visibility = 'hidden';
  }

  $('npPos').textContent = fmt(np.position);
  $('npDur').textContent = fmt(np.duration);
  if (!state.seeking && np.duration > 0) {
    $('npSeek').value = String(Math.min(1000, Math.round((np.position / np.duration) * 1000)));
  }

  $('playIcon').innerHTML = np.playing
    ? `<path d="${MS_ICONS.pause}"/>`
    : `<path d="${MS_ICONS.play_arrow}"/>`;

  const isAura = state.target?.kind === 'aura';
  $('btnRepeat').disabled = !isAura;
  $('btnShuffle').disabled = !isAura;
  $('btnRepeat').classList.toggle('on', state.repeat !== 'RepeatNone');
  // Repeat-one gets its own Material glyph instead of only a colour change.
  const repeatSvg = $('btnRepeat').querySelector('svg');
  const repeatGlyph = state.repeat === 'RepeatOne' ? MS_ICONS.repeat_one : MS_ICONS.repeat;
  if (repeatSvg && repeatSvg.dataset.glyph !== repeatGlyph) {
    repeatSvg.dataset.glyph = repeatGlyph;
    repeatSvg.innerHTML = `<path d="${repeatGlyph}"/>`;
  }
  $('btnShuffle').classList.toggle('on', !!state.shuffle);

  if (state.lyricsOn) {
    if (state.lyricsFor !== (np.item?.Id || null)) setLyricsVisible(true);
    else renderLyrics();
  }
}

/* ---------------- icons ---------------- */

/* Material Symbols path data (24px grid, viewBox "0 -960 960 960").
   Generated from the official set by scripts/material_icons.py in the Aura
   repo. Inline <path> rather than <use href="#id">: the sprite technique
   silently rendered nothing in the WebKit/Chromium builds this remote had to
   support. */
const MS_ICONS = {
  play_arrow: "M320-273v-414q0-17 12-28.5t28-11.5q5 0 10.5 1.5T381-721l326 207q9 6 13.5 15t4.5 19q0 10-4.5 19T707-446L381-239q-5 3-10.5 4.5T360-233q-16 0-28-11.5T320-273Zm80-207Zm0 134 210-134-210-134v268Z",
  pause: "M600-200q-33 0-56.5-23.5T520-280v-400q0-33 23.5-56.5T600-760h80q33 0 56.5 23.5T760-680v400q0 33-23.5 56.5T680-200h-80Zm-320 0q-33 0-56.5-23.5T200-280v-400q0-33 23.5-56.5T280-760h80q33 0 56.5 23.5T440-680v400q0 33-23.5 56.5T360-200h-80Zm320-80h80v-400h-80v400Zm-320 0h80v-400h-80v400Zm0-400v400-400Zm320 0v400-400Z",
  skip_next: "M660-280v-400q0-17 11.5-28.5T700-720q17 0 28.5 11.5T740-680v400q0 17-11.5 28.5T700-240q-17 0-28.5-11.5T660-280Zm-440-35v-330q0-18 12-29t28-11q5 0 11 1t11 5l248 166q9 6 13.5 14.5T548-480q0 10-4.5 18.5T530-447L282-281q-5 4-11 5t-11 1q-16 0-28-11t-12-29Zm80-165Zm0 90 136-90-136-90v180Z",
  skip_previous: "M220-280v-400q0-17 11.5-28.5T260-720q17 0 28.5 11.5T300-680v400q0 17-11.5 28.5T260-240q-17 0-28.5-11.5T220-280Zm458-1L430-447q-9-6-13.5-14.5T412-480q0-10 4.5-18.5T430-513l248-166q5-4 11-5t11-1q16 0 28 11t12 29v330q0 18-12 29t-28 11q-5 0-11-1t-11-5Zm-18-199Zm0 90v-180l-136 90 136 90Z",
  shuffle: "M600-160q-17 0-28.5-11.5T560-200q0-17 11.5-28.5T600-240h64l-99-99q-12-12-11.5-28.5T566-396q12-12 28.5-12t28.5 12l97 98v-62q0-17 11.5-28.5T760-400q17 0 28.5 11.5T800-360v160q0 17-11.5 28.5T760-160H600Zm-428-12q-11-11-11-28t11-28l492-492h-64q-17 0-28.5-11.5T560-760q0-17 11.5-28.5T600-800h160q17 0 28.5 11.5T800-760v160q0 17-11.5 28.5T760-560q-17 0-28.5-11.5T720-600v-64L228-172q-11 11-28 11t-28-11Zm-1-560q-11-11-11-28t11-28q11-11 27.5-11t28.5 11l168 167q11 11 11.5 27.5T395-565q-11 11-28 11t-28-11L171-732Z",
  repeat: "m274-200 34 34q12 12 11.5 28T308-110q-12 12-28.5 12.5T251-109L148-212q-6-6-8.5-13t-2.5-15q0-8 2.5-15t8.5-13l103-103q12-12 28.5-11.5T308-370q11 12 11.5 28T308-314l-34 34h406v-120q0-17 11.5-28.5T720-440q17 0 28.5 11.5T760-400v120q0 33-23.5 56.5T680-200H274Zm412-480H280v120q0 17-11.5 28.5T240-520q-17 0-28.5-11.5T200-560v-120q0-33 23.5-56.5T280-760h406l-34-34q-12-12-11.5-28t11.5-28q12-12 28.5-12.5T709-851l103 103q6 6 8.5 13t2.5 15q0 8-2.5 15t-8.5 13L709-589q-12 12-28.5 11.5T652-590q-11-12-11.5-28t11.5-28l34-34Z",
  repeat_one: "M460-540h-30q-13 0-21.5-8.5T400-570q0-13 8.5-21.5T430-600h50q17 0 28.5 11.5T520-560v170q0 13-8.5 21.5T490-360q-13 0-21.5-8.5T460-390v-150ZM274-200l34 34q12 12 11.5 28T308-110q-12 12-28.5 12.5T251-109L148-212q-6-6-8.5-13t-2.5-15q0-8 2.5-15t8.5-13l103-103q12-12 28.5-11.5T308-370q11 12 11.5 28T308-314l-34 34h406v-120q0-17 11.5-28.5T720-440q17 0 28.5 11.5T760-400v120q0 33-23.5 56.5T680-200H274Zm412-480H280v120q0 17-11.5 28.5T240-520q-17 0-28.5-11.5T200-560v-120q0-33 23.5-56.5T280-760h406l-34-34q-12-12-11.5-28t11.5-28q12-12 28.5-12.5T709-851l103 103q6 6 8.5 13t2.5 15q0 8-2.5 15t-8.5 13L709-589q-12 12-28.5 11.5T652-590q-11-12-11.5-28t11.5-28l34-34Z",
  expand_more: "M480-362q-8 0-15-2.5t-13-8.5L268-557q-11-11-11-28t11-28q11-11 28-11t28 11l156 156 156-156q11-11 28-11t28 11q11 11 11 28t-11 28L508-373q-6 6-13 8.5t-15 2.5Z",
  close: "M480-424 284-228q-11 11-28 11t-28-11q-11-11-11-28t11-28l196-196-196-196q-11-11-11-28t11-28q11-11 28-11t28 11l196 196 196-196q11-11 28-11t28 11q11 11 11 28t-11 28L536-480l196 196q11 11 11 28t-11 28q-11 11-28 11t-28-11L480-424Z",
  keyboard_arrow_up: "M480-528 324-372q-11 11-28 11t-28-11q-11-11-11-28t11-28l184-184q12-12 28-12t28 12l184 184q11 11 11 28t-11 28q-11 11-28 11t-28-11L480-528Z",
  keyboard_arrow_down: "M480-361q-8 0-15-2.5t-13-8.5L268-556q-11-11-11-28t11-28q11-11 28-11t28 11l156 156 156-156q11-11 28-11t28 11q11 11 11 28t-11 28L508-372q-6 6-13 8.5t-15 2.5Z",
  keyboard_arrow_left: "m432-480 156 156q11 11 11 28t-11 28q-11 11-28 11t-28-11L348-452q-6-6-8.5-13t-2.5-15q0-8 2.5-15t8.5-13l184-184q11-11 28-11t28 11q11 11 11 28t-11 28L432-480Z",
  keyboard_arrow_right: "M504-480 348-636q-11-11-11-28t11-28q11-11 28-11t28 11l184 184q6 6 8.5 13t2.5 15q0 8-2.5 15t-8.5 13L404-268q-11 11-28 11t-28-11q-11-11-11-28t11-28l156-156Z",
  logout: "M200-120q-33 0-56.5-23.5T120-200v-560q0-33 23.5-56.5T200-840h240q17 0 28.5 11.5T480-800q0 17-11.5 28.5T440-760H200v560h240q17 0 28.5 11.5T480-160q0 17-11.5 28.5T440-120H200Zm487-320H400q-17 0-28.5-11.5T360-480q0-17 11.5-28.5T400-520h287l-75-75q-11-11-11-27t11-28q11-12 28-12.5t29 11.5l143 143q12 12 12 28t-12 28L669-309q-12 12-28.5 11.5T612-310q-11-12-10.5-28.5T613-366l74-74Z",
  screen_share: "M440-520h80v56q0 7 6 9.5t11-2.5l89-89q6-6 6-14t-6-14l-89-89q-5-5-11-2.5t-6 9.5v56h-80q-50 0-85 35t-35 85v40q0 17 11.5 28.5T360-400q17 0 28.5-11.5T400-440v-40q0-17 11.5-28.5T440-520ZM80-120q-17 0-28.5-11.5T40-160q0-17 11.5-28.5T80-200h800q17 0 28.5 11.5T920-160q0 17-11.5 28.5T880-120H80Zm80-120q-33 0-56.5-23.5T80-320v-440q0-33 23.5-56.5T160-840h640q33 0 56.5 23.5T880-760v440q0 33-23.5 56.5T800-240H160Zm0-80h640v-440H160v440Zm0 0v-440 440Z",
  lyrics: "M160-320v-480 480Zm440 80H240l-92 92q-19 19-43.5 8.5T80-177v-623q0-33 23.5-56.5T160-880h440q33 0 56.5 23.5T680-800v40q0 17-11.5 28.5T640-720q-17 0-28.5-11.5T600-760v-40H160v480h440v-120q0-17 11.5-28.5T640-480q17 0 28.5 11.5T680-440v120q0 33-23.5 56.5T600-240ZM280-400h80q17 0 28.5-11.5T400-440q0-17-11.5-28.5T360-480h-80q-17 0-28.5 11.5T240-440q0 17 11.5 28.5T280-400Zm480-80q-50 0-85-35t-35-85q0-50 35-85t85-35q11 0 21 2t19 5v-167q0-17 11.5-28.5T840-920h80q17 0 28.5 11.5T960-880q0 17-11.5 28.5T920-840h-40v240q0 50-35 85t-85 35Zm-480-40h200q17 0 28.5-11.5T520-560q0-17-11.5-28.5T480-600H280q-17 0-28.5 11.5T240-560q0 17 11.5 28.5T280-520Zm0-120h200q17 0 28.5-11.5T520-680q0-17-11.5-28.5T480-720H280q-17 0-28.5 11.5T240-680q0 17 11.5 28.5T280-640Z",
  graphic_eq: "M280-280v-400q0-17 11.5-28.5T320-720q17 0 28.5 11.5T360-680v400q0 17-11.5 28.5T320-240q-17 0-28.5-11.5T280-280Zm160 160v-720q0-17 11.5-28.5T480-880q17 0 28.5 11.5T520-840v720q0 17-11.5 28.5T480-80q-17 0-28.5-11.5T440-120ZM120-440v-80q0-17 11.5-28.5T160-560q17 0 28.5 11.5T200-520v80q0 17-11.5 28.5T160-400q-17 0-28.5-11.5T120-440Zm480 160v-400q0-17 11.5-28.5T640-720q17 0 28.5 11.5T680-680v400q0 17-11.5 28.5T640-240q-17 0-28.5-11.5T600-280Zm160-160v-80q0-17 11.5-28.5T800-560q17 0 28.5 11.5T840-520v80q0 17-11.5 28.5T800-400q-17 0-28.5-11.5T760-440Z",
  library_music: "M500-360q42 0 71-29t29-71v-220h80q17 0 28.5-11.5T720-720q0-17-11.5-28.5T680-760h-80q-17 0-28.5 11.5T560-720v180q-13-10-28-15t-32-5q-42 0-71 29t-29 71q0 42 29 71t71 29ZM320-240q-33 0-56.5-23.5T240-320v-480q0-33 23.5-56.5T320-880h480q33 0 56.5 23.5T880-800v480q0 33-23.5 56.5T800-240H320Zm0-80h480v-480H320v480ZM160-80q-33 0-56.5-23.5T80-160v-520q0-17 11.5-28.5T120-720q17 0 28.5 11.5T160-680v520h520q17 0 28.5 11.5T720-120q0 17-11.5 28.5T680-80H160Zm160-720v480-480Z",
  queue_music: "M640-160q-50 0-85-35t-35-85q0-50 35-85t85-35q11 0 21 1.5t19 6.5v-288q0-17 11.5-28.5T720-720h120q17 0 28.5 11.5T880-680q0 17-11.5 28.5T840-640h-80v360q0 50-35 85t-85 35ZM160-320q-17 0-28.5-11.5T120-360q0-17 11.5-28.5T160-400h240q17 0 28.5 11.5T440-360q0 17-11.5 28.5T400-320H160Zm0-160q-17 0-28.5-11.5T120-520q0-17 11.5-28.5T160-560h400q17 0 28.5 11.5T600-520q0 17-11.5 28.5T560-480H160Zm0-160q-17 0-28.5-11.5T120-680q0-17 11.5-28.5T160-720h400q17 0 28.5 11.5T600-680q0 17-11.5 28.5T560-640H160Z",
  search: "M380-320q-109 0-184.5-75.5T120-580q0-109 75.5-184.5T380-840q109 0 184.5 75.5T640-580q0 44-14 83t-38 69l224 224q11 11 11 28t-11 28q-11 11-28 11t-28-11L532-372q-30 24-69 38t-83 14Zm0-80q75 0 127.5-52.5T560-580q0-75-52.5-127.5T380-760q-75 0-127.5 52.5T200-580q0 75 52.5 127.5T380-400Z",
  music_note: "M400-120q-66 0-113-47t-47-113q0-66 47-113t113-47q23 0 42.5 5.5T480-418v-382q0-17 11.5-28.5T520-840h160q17 0 28.5 11.5T720-800v80q0 17-11.5 28.5T680-680H560v400q0 66-47 113t-113 47Z",
  settings_remote: "M360-40q-17 0-28.5-11.5T320-80v-480q0-17 11.5-28.5T360-600h240q17 0 28.5 11.5T640-560v480q0 17-11.5 28.5T600-40H360Zm120-350q21 0 35.5-14.5T530-440q0-21-14.5-35.5T480-490q-21 0-35.5 14.5T430-440q0 21 14.5 35.5T480-390Zm0-330q-30 0-58 8t-53 25q-14 9-31 8.5T310-690q-12-12-11.5-28t13.5-26q36-27 79-41.5t89-14.5q46 0 89 14.5t79 41.5q13 10 13.5 26T650-690q-11 11-27 12t-30-8q-25-17-54-25.5t-59-8.5Zm0-160q-62 0-119 19.5T257-803q-14 11-31 11.5T197-803q-12-12-12-29t14-28q60-48 131.5-74T480-960q78 0 150 25.5T760-859q13 11 13.5 28T762-802q-11 11-27.5 11.5T705-801q-48-39-105-59t-120-20Zm-80 760h160v-400H400v400Zm0 0h160-160Z",
  refresh: "M480-160q-134 0-227-93t-93-227q0-134 93-227t227-93q69 0 132 28.5T720-690v-70q0-17 11.5-28.5T760-800q17 0 28.5 11.5T800-760v200q0 17-11.5 28.5T760-520H560q-17 0-28.5-11.5T520-560q0-17 11.5-28.5T560-600h128q-32-56-87.5-88T480-720q-100 0-170 70t-70 170q0 100 70 170t170 70q68 0 124.5-34.5T692-367q8-14 22.5-19.5t29.5-.5q16 5 23 21t-1 30q-41 80-117 128t-169 48Z",
  check: "m382-354 339-339q12-12 28-12t28 12q12 12 12 28.5T777-636L410-268q-12 12-28 12t-28-12L182-440q-12-12-11.5-28.5T183-497q12-12 28.5-12t28.5 12l142 143Z",
  cast: "M480-480Zm400-240v480q0 33-23.5 56.5T800-160H638q-17 0-28.5-11.5T598-200q0-17 11.5-28.5T638-240h162v-480H160v6q0 17-11.5 28.5T120-674q-17 0-28.5-11.5T80-714v-6q0-33 23.5-56.5T160-800h640q33 0 56.5 23.5T880-720ZM320-160q-16 0-28-9.5T277-195q-11-63-56.5-107T112-357q-15-2-23.5-14.5T80-400q0-17 11-28.5t26-9.5q94 12 160.5 79T357-198q2 16-9 27t-28 11Zm160 0q-17 0-28.5-11T438-199q-14-128-104.5-217T115-518q-16-2-25.5-14T80-560q0-17 10.5-29t25.5-10q161 13 274 125t128 273q2 17-9.5 29T480-160Zm-350 0q-21 0-35.5-14.5T80-210q0-21 14.5-35.5T130-260q21 0 35.5 14.5T180-210q0 21-14.5 35.5T130-160Z",
  favorite: "M 480 -147 Q 466 -147 451.5 -152 Q 437 -157 426 -168 L 357 -231 Q 251 -328 165.5 -423.5 Q 80 -519 80 -634 Q 80 -728 143 -791 Q 206 -854 300 -854 Q 353 -854 400 -831.5 Q 447 -809 480 -770 Q 513 -809 560 -831.5 Q 607 -854 660 -854 Q 754 -854 817 -791 Q 880 -728 880 -634 Q 880 -519 795 -423 Q 710 -327 602 -230 L 534 -168 Q 523 -157 508.5 -152 Q 494 -147 480 -147 Z M 442 -690 Q 413 -731 380 -752.5 Q 347 -774 300 -774 Q 240 -774 200 -734 Q 160 -694 160 -634 Q 160 -582 197 -523.5 Q 234 -465 285.5 -410 Q 337 -355 391.5 -307 Q 446 -259 480 -228 Q 514 -259 568.5 -307 Q 623 -355 674.5 -410 Q 726 -465 763 -523.5 Q 800 -582 800 -634 Q 800 -694 760 -734 Q 720 -774 660 -774 Q 613 -774 580 -752.5 Q 547 -731 518 -690 Q 511 -680 501 -675 Q 491 -670 480 -670 Q 469 -670 459 -675 Q 449 -680 442 -690 Z M 480 -501 Z",
  favorite_fill: "M 480 -147 Q 466 -147 451.5 -152 Q 437 -157 426 -168 L 357 -231 Q 251 -328 165.5 -423.5 Q 80 -519 80 -634 Q 80 -728 143 -791 Q 206 -854 300 -854 Q 353 -854 400 -831.5 Q 447 -809 480 -770 Q 513 -809 560 -831.5 Q 607 -854 660 -854 Q 754 -854 817 -791 Q 880 -728 880 -634 Q 880 -519 795 -423 Q 710 -327 602 -230 L 534 -168 Q 523 -157 508.5 -152 Q 494 -147 480 -147 Z",
  playlist_play: "M160-320q-17 0-28.5-11.5T120-360q0-17 11.5-28.5T160-400h240q17 0 28.5 11.5T440-360q0 17-11.5 28.5T400-320H160Zm0-160q-17 0-28.5-11.5T120-520q0-17 11.5-28.5T160-560h400q17 0 28.5 11.5T600-520q0 17-11.5 28.5T560-480H160Zm0-160q-17 0-28.5-11.5T120-680q0-17 11.5-28.5T160-720h400q17 0 28.5 11.5T600-680q0 17-11.5 28.5T560-640H160Zm511 499q-5 3-10 3t-10-2q-5-2-8-6.5t-3-10.5v-246q0-6 3-10.5t8-6.5q5-2 10-2t10 3l184 122q5 3 7 7.5t2 9.5q0 5-2 9.5t-7 7.5L671-141Z"
};

function msIcon(name, cls = 'ic') {
  return `<svg class="${cls}" viewBox="0 -960 960 960" aria-hidden="true"><path d="${MS_ICONS[name]}"/></svg>`;
}

/* ---------------- polling ---------------- */

async function tick() {
  if (document.hidden || !state.token) return;
  const epoch = authEpoch;
  try {
    await refreshTargets();
    if (epoch !== authEpoch) return;
    await refreshNowPlaying();
    if (epoch !== authEpoch) return;
    anchorClock();
    if (!state.sessions.length && !state.np && !state.launching) launchAura(false);
    renderNowPlaying();
  } catch (e) {
    if (epoch === authEpoch && e.message === 'unauthorized') logout();
  }
}

function startPolling() {
  tick();
  clearInterval(state.timer);
  state.timer = setInterval(tick, POLL_MS);
}

/* ---------------- launching ---------------- */

// Opens Aura from the idle card, where the launch message is not shown: errors become a toast.
async function openAura() {
  if (!adbReachesTarget()) return renderNowPlaying();
  const epoch = authEpoch;
  await launchAura(true);
  if (epoch === authEpoch && state.launchError) toast(tr('Could not start Aura — {error}', { error: state.launchError }));
}

// FastAPI errors come as {"detail": "..."}; anything else is shown as sent.
async function errorText(res) {
  const text = await res.text();
  try {
    const detail = JSON.parse(text)?.detail;
    if (typeof detail === 'string' && detail) return detail;
  } catch { /* not JSON */ }
  return text;
}

async function launchAura(manual = false) {
  if (!state.token || state.launching) return;
  if (!manual && !state.autoLaunch) return;
  if (!manual && Date.now() - state.lastLaunch < 45000) return;

  const epoch = authEpoch;
  state.launching = true;
  state.lastLaunch = Date.now();
  state.launchError = '';
  renderNowPlaying();

  try {
    const res = await bridgeFetch(`/api/launch`, { method: 'POST' });
    if (epoch !== authEpoch) return;
    if (!res.ok) throw new Error((await errorText(res)).slice(0, 140));
    toast(tr('Aura starting…'), 2500);
    setTimeout(() => { if (epoch === authEpoch) tick(); }, 3000);
  } catch (e) {
    if (epoch === authEpoch) state.launchError = e.message || tr('launch failed');
  } finally {
    if (epoch === authEpoch) {
      state.launching = false;
      renderNowPlaying();
    }
  }
}

/* ---------------- connect-style control ---------------- */

// false when the selected TV is not the linked one, so callers fall back to Jellyfin.
async function controlAura(action, extra = {}) {
  if (!linkReachesTarget()) return false;
  try {
    const res = await bridgeFetch(`/api/aura/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...extra }),
    });
    if (!res.ok) throw new Error(await res.text());
    setTimeout(pollMirror, 400);
    return true;
  } catch {
    return false;
  }
}

// 200 ids make a request line of about 6.8 KB; Jellyfin's server stops at 8 KB.
const MAX_PLAY_IDS = 200;

async function skipTo(index) {
  if (await controlAura('skip', { index })) return;
  const t = state.target;
  // The linked TV's queue is the mirror's, capped at 300: replaying it would drop the rest.
  if (t?.kind !== 'aura' || targetIsLinked()) return;
  // Jellyfin has no "jump within the queue": replay the same queue from there.
  // Long queues become the next MAX_PLAY_IDS tracks to keep the URL under server limits.
  let ids = state.queue.map(q => q.id);
  let start = index;
  if (ids.length > MAX_PLAY_IDS) {
    ids = ids.slice(index, index + MAX_PLAY_IDS);
    start = 0;
    toast(tr('Queue trimmed to the next {n} tracks', { n: ids.length }), 2500);
  }
  if (!ids.length) return;
  await api(`/Sessions/${t.sessionId}/Playing?playCommand=PlayNow&itemIds=${ids.join(',')}&startIndex=${start}`, { method: 'POST' });
  setTimeout(tick, 600);
}

// Aura answers Jellyfin's Stop by ending playback and emptying its queue.
async function clearQueue() {
  const t = state.target;
  if (t?.kind !== 'aura' || !confirm(tr('Stop playback and clear the queue?'))) return;
  // api() throws on network errors and 401: those get the same toast.
  const res = await api(`/Sessions/${t.sessionId}/Playing/Stop`, { method: 'POST' }).catch(() => null);
  toast(res?.ok ? tr('Queue cleared') : tr("Couldn't clear the queue"));
  setTimeout(tick, 600);
  setTimeout(pollMirror, 600);
}

/* ---------------- transport ---------------- */

async function sendTransport(action) {
  const t = state.target;
  if (!t) return;
  if (t.kind === 'aura') {
    const direct = { play: 'play', pause: 'pause', playpause: 'playpause', next: 'next', prev: 'prev' }[action];
    if (direct && await controlAura(direct)) return;
    const map = { play: 'Unpause', pause: 'Pause', playpause: 'PlayPause', stop: 'Stop', next: 'NextTrack', prev: 'PreviousTrack' };
    await api(`/Sessions/${t.sessionId}/Playing/${map[action]}`, { method: 'POST' });
  } else {
    await bridgeFetch(`/api/transport`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: t.label, action }),
    });
  }
  setTimeout(tick, 350);
}

async function toggleRepeat() {
  const t = state.target;
  if (t?.kind !== 'aura') return;
  const order = ['RepeatNone', 'RepeatAll', 'RepeatOne'];
  const next = order[(order.indexOf(state.repeat) + 1) % order.length];
  const mode = { RepeatNone: 0, RepeatOne: 1, RepeatAll: 2 }[next];
  if (!(await controlAura('repeat', { mode }))) {
    await api(`/Sessions/${t.sessionId}/Command`, {
      method: 'POST', body: { Name: 'SetRepeatMode', Arguments: { RepeatMode: next } },
    });
  }
  state.repeat = next;
  toast(next === 'RepeatNone' ? tr('Repeat off') : next === 'RepeatAll' ? tr('Repeat all') : tr('Repeat one'));
  setTimeout(tick, 300);
}

async function toggleShuffle() {
  const t = state.target;
  if (t?.kind !== 'aura') return;
  state.shuffle = !state.shuffle;
  if (!(await controlAura('shuffle', { on: state.shuffle }))) {
    await api(`/Sessions/${t.sessionId}/Command`, {
      method: 'POST', body: { Name: 'SetShuffleQueue', Arguments: { Shuffle: String(state.shuffle) } },
    });
  }
  toast(state.shuffle ? tr('Shuffle on') : tr('Shuffle off'));
  setTimeout(tick, 300);
}

async function doSeek(pct) {
  const dur = state.np?.duration || 0;
  const t = state.target;
  if (!dur || !t) return;
  const seconds = (pct / 1000) * dur;
  if (t.kind === 'aura') {
    if (await controlAura('seek', { position: Math.round(seconds * 1000) })) return;
    await api(`/Sessions/${t.sessionId}/Playing/Seek?seekPositionTicks=${Math.round(seconds * 1e7)}`, { method: 'POST' });
  } else {
    await bridgeFetch(`/api/seek`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: t.label, position_s: seconds }),
    });
  }
  setTimeout(tick, 400);
}

/* ---------------- playback ---------------- */

// Plays ids from the one at start. A list too long for one request becomes the
// part around it that fits: later batches could overtake the first on the TV.
async function playItems(ids, start = 0) {
  const t = state.target;
  if (!t || !ids.length) { toast(tr('No target available')); return; }

  if (t.kind === 'aura') {
    const from = Math.max(0, Math.min(start, ids.length - MAX_PLAY_IDS));
    const sent = ids.slice(from, from + MAX_PLAY_IDS);
    await api(`/Sessions/${t.sessionId}/Playing?playCommand=PlayNow&itemIds=${sent.join(',')}&startIndex=${start - from}`, { method: 'POST' });
    toast(sent.length < ids.length ? tr('Queued {n} of {total} tracks', { n: sent.length, total: ids.length })
      : ids.length > 1 ? tr('Queued {n} tracks', { n: ids.length }) : tr('Sent to Aura'));
  } else {
    const params = new URLSearchParams({
      UserId: state.userId, DeviceId: state.deviceId, Container: 'mp4', AudioCodec: 'copy',
      TranscodingContainer: 'mp4', TranscodingProtocol: 'http', ApiKey: state.token,
    });
    const res = await bridgeFetch(`/api/load`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device: t.label,
        url: `${state.server}/Audio/${ids[start]}/universal?${params}`,
        content_type: 'audio/mp4',
      }),
    });
    if (!res.ok) { toast(tr('Cast failed: {error}', { error: (await res.text()).slice(0, 90) }), 5000); return; }
    toast(ids.length > 1 ? tr('Casting {i} of {n} (Cast has no queue)', { i: start + 1, n: ids.length }) : tr('Casting to {device}', { device: t.label }));
  }
  setTimeout(tick, 800);
}

/* ---------------- Atmos catalogue ---------------- */

function isAtmosTrack(item) {
  return (item.MediaSources || []).some(src =>
    (src.MediaStreams || []).some(s =>
      String(s.Codec || '').toLowerCase() === 'eac3' &&
      (/joc/i.test(s.Profile || '') || /dolby atmos/i.test(s.Profile || ''))));
}

async function buildAtmosCatalog(force = false) {
  const cacheKey = `atmos:${state.server}:${state.userId}`;
  if (!force) {
    const cached = store.get(cacheKey);
    if (cached && Date.now() - cached.at < ATMOS_TTL_MS) {
      state.atmos = new Set(cached.ids);
      refreshBadges();
      return;
    }
  }

  const ids = new Set();
  let start = 0;
  const pageSize = 500;
  try {
    for (let page = 0; page < 20; page++) {
      const res = await api(`/Users/${state.userId}/Items?IncludeItemTypes=Audio&Recursive=true&Fields=MediaSources&Limit=${pageSize}&StartIndex=${start}`);
      if (!res.ok) break;
      const data = await res.json();
      const items = data.Items || [];
      items.forEach(t => { if (isAtmosTrack(t) && t.AlbumId) ids.add(t.AlbumId); });
      if (!items.length || start + pageSize >= (data.TotalRecordCount || 0)) break;
      start += pageSize;
    }
    state.atmos = ids;
    store.set(cacheKey, { at: Date.now(), ids: [...ids] });
  } catch {
    state.atmos = ids;
  }
  refreshBadges();
}

function refreshBadges() {
  document.querySelectorAll('[data-album-badge]').forEach(el => {
    el.innerHTML = state.atmos?.has(el.dataset.albumBadge) ? '<span class="atmos">ATMOS</span>' : '';
  });
}

/* ---------------- library ---------------- */

async function loadLibrary() {
  const request = ++state.libraryRequest;
  const current = () => request === state.libraryRequest;
  const body = $('libraryBody');
  const term = $('search').value.trim();
  body.innerHTML = `<div class="muted small" style="padding:8px 4px">${tr('Loading…')}</div>`;
  if (state.lib === 'playlists' && !term) {
    state.smartLinked = linkReachesTarget();
    state.smartAnswered = false;
    state.playlistItems = null;
  }

  const base = `/Users/${state.userId}/Items?Recursive=true&Limit=200&ImageTypeLimit=1&EnableImageTypes=Primary&SortBy=SortName`;
  let url;
  if (term) {
    url = `/Users/${state.userId}/Items?Recursive=true&Limit=60&ImageTypeLimit=1&EnableImageTypes=Primary&searchTerm=${encodeURIComponent(term)}&IncludeItemTypes=MusicAlbum,MusicArtist,Playlist,Audio`;
  } else if (state.lib === 'albums') {
    url = `${base}&IncludeItemTypes=MusicAlbum&Fields=ProductionYear,AlbumArtist`;
  } else if (state.lib === 'artists') {
    url = `${base}&IncludeItemTypes=MusicArtist`;
  } else if (state.lib === 'playlists') {
    url = `${base}&IncludeItemTypes=Playlist&MediaTypes=Audio`;
  } else if (state.lib === 'recent') {
    // Jellyfin's play history: what Aura's "Recently played" shelf shows.
    url = `/Users/${state.userId}/Items?Recursive=true&Limit=100&ImageTypeLimit=1&EnableImageTypes=Primary&IncludeItemTypes=Audio&Filters=IsPlayed&SortBy=DatePlayed&SortOrder=Descending&Fields=Album,Artists,AlbumId,UserData`;
  } else {
    url = `${base}&IncludeItemTypes=Audio&Fields=Album,Artists,AlbumId`;
  }

  try {
    let items;
    if (!term && state.lib === 'playlists') {
      const [favoriteRes, allRes] = await Promise.all([api(`${url}&Filters=IsFavorite`), api(url)]);
      if (!current()) return;
      if (!favoriteRes.ok || !allRes.ok) { body.innerHTML = `<div class="muted small">${tr('Library unavailable.')}</div>`; return; }
      items = favoritesFirst((await favoriteRes.json()).Items || [], (await allRes.json()).Items || []);
    } else {
      const res = await api(url);
      if (!current()) return;
      if (!res.ok) { body.innerHTML = `<div class="muted small">${tr('Library unavailable.')}</div>`; return; }
      items = (await res.json()).Items || [];
    }
    if (!current()) return;
    if (term) return renderSearch(items);
    if (state.lib === 'artists') return renderArtistList(items);
    if (state.lib === 'playlists') {
      state.smart = [];
      state.playlistItems = items;
      renderPlaylistGrid(items);
      // The TV may be off: the server's playlists do not wait for it.
      return await fillSmartPlaylists(current);
    }
    if (state.lib === 'tracks') return renderTrackList(items);
    if (state.lib === 'recent') return renderTrackList(items, tr('Nothing played yet.'));
    return renderAlbumGrid(items);
  } catch {
    if (current()) body.innerHTML = `<div class="muted small">${tr('Library unavailable.')}</div>`;
  }
}

// Missing Jellyfin artwork is normal: reserve the same square without an
// empty img src (which browsers render as a broken image or request as HTML).
function albumArtwork(album, size) {
  const src = imageUrl(album, size);
  return src
    ? `<img loading="lazy" src="${src}" alt="">`
    : '<div class="album-art-placeholder" aria-hidden="true">♪</div>';
}

function renderAlbumGrid(items) {
  if (!items.length) { $('libraryBody').innerHTML = `<div class="muted small">${tr('Nothing here.')}</div>`; return; }
  $('libraryBody').innerHTML = `<div class="albums">${items.map(a => `
    <div class="album" data-album="${a.Id}">
      ${albumArtwork(a, 320)}
      <div class="t">${escapeHtml(a.Name)}</div>
      <div class="s">${escapeHtml(a.AlbumArtist || a.Artists?.join(', ') || '')}</div>
      <div data-album-badge="${a.Id}"></div>
    </div>`).join('')}</div>`;
  refreshBadges();
}

function playlistCard(p) {
  return `
    <div class="album" data-playlist="${p.Id}">
      ${albumArtwork(p, 320)}
      <div class="t">${p.UserData?.IsFavorite ? msIcon('favorite_fill', 'fav') : ''}${escapeHtml(p.Name)}</div>
    </div>`;
}

// The linked TV's smart playlists, or none when it is not the target or does not
// answer. A refusal (not paired, another account's TV) is an answer; an error
// from a TV that is asleep or still indexing is not.
async function loadSmartPlaylists() {
  if (!linkReachesTarget()) return { playlists: [], answered: false };
  try {
    const res = await bridgeFetch(`/api/aura/smart-playlists`);
    if (res.ok) return { playlists: (await res.json()).playlists || [], answered: true };
    return { playlists: [], answered: res.status === 401 || res.status === 403 };
  } catch {
    return { playlists: [], answered: false };
  }
}

// Adds the linked TV's smart playlists to the Playlists grid already shown.
async function fillSmartPlaylists(current) {
  const ask = state.smartAsk = loadSmartPlaylists();
  let result;
  try { result = await ask; } finally { if (state.smartAsk === ask) state.smartAsk = null; }
  // The target may have changed while the TV answered (up to 10 s).
  if (!current() || !linkReachesTarget()) return;
  state.smartAnswered = result.answered;
  state.smart = result.playlists;
  if (state.smart.length && state.lib === 'playlists' && !$('search').value.trim()) renderPlaylistGrid(state.playlistItems || []);
}

// The TV no longer accepts the bridge's pairing: what it listed goes, and its
// next answer is a new one.
function forgetSmartPlaylists() {
  const shown = state.smart.length > 0;
  state.smart = [];
  state.smartAnswered = false;
  if (shown && state.lib === 'playlists' && !$('search').value.trim() && state.playlistItems) {
    renderPlaylistGrid(state.playlistItems);
  }
}

// A cover as imageUrl() wants it.
const coverItem = c => ({ Id: c.itemId, ImageTags: { Primary: c.tag } });

// Covers missing an id or tag have no image to show.
const smartCovers = p => (p?.covers || []).map(coverItem).filter(c => imageUrl(c, 160));

function smartCard(p) {
  const covers = smartCovers(p);
  const art = covers.length >= 4
    ? `<div class="mosaic">${covers.slice(0, 4).map(c => `<img loading="lazy" src="${imageUrl(c, 160)}" alt="">`).join('')}</div>`
    : albumArtwork(covers[0], 320);
  return `
    <div class="album" data-playlist="${escapeHtml(p.id)}">
      ${art}
      <div class="t">${escapeHtml(p.name)}</div>
      <div class="s">${tr('Smart playlist')}</div>
    </div>`;
}

// Favorites first, as on the TV, each group by name. Jellyfin 10.11 cannot
// sort this itself: SortBy=IsFavoriteOrLiked (like IsFavorite=false) treats a
// playlist that was un-marked apart from one never marked, so un-marked ones
// would jump ahead of the rest. Both lists come by name with the same limit,
// so merging them gives the right first `limit` playlists.
function favoritesFirst(favorites, all, limit = 200) {
  const marked = new Set(favorites.map(p => p.Id));
  return [...favorites, ...all.filter(p => !marked.has(p.Id))].slice(0, limit);
}

function renderPlaylistGrid(items) {
  const favorites = items.filter(p => p.UserData?.IsFavorite);
  const others = items.filter(p => !p.UserData?.IsFavorite);
  $('libraryBody').innerHTML = items.length || state.smart.length
    ? `<div class="albums">${[...favorites.map(playlistCard), ...state.smart.map(smartCard), ...others.map(playlistCard)].join('')}</div>`
    : `<div class="muted small">${tr('No playlists.')}</div>`;
}

function renderArtistList(items) {
  $('libraryBody').innerHTML = items.map(a => `
    <div class="row" data-artist="${a.Id}">
      <img class="rowart" loading="lazy" src="${imageUrl(a, 160)}" alt="">
      <div class="n"><div>${escapeHtml(a.Name)}</div><div class="muted small">${tr('Artist')}</div></div>
    </div>`).join('') || `<div class="muted small">${tr('No artists.')}</div>`;
}

function renderTrackList(items, empty = tr('No tracks.')) {
  $('libraryBody').innerHTML = items.map((t, i) => `
    <div class="row" data-track="${t.Id}">
      <div class="idx">${i + 1}</div>
      <div class="n">
        <div>${escapeHtml(t.Name)}</div>
        <div class="muted small">${escapeHtml(t.Artists?.join(', ') || '')}${t.Album ? ' · ' + escapeHtml(t.Album) : ''}</div>
      </div>
      <div data-album-badge="${t.AlbumId || ''}"></div>
    </div>`).join('') || `<div class="muted small">${empty}</div>`;
  refreshBadges();
}

function renderSearch(items) {
  const albums = items.filter(i => i.Type === 'MusicAlbum');
  const artists = items.filter(i => i.Type === 'MusicArtist');
  const playlists = items.filter(i => i.Type === 'Playlist' && (!i.MediaType || i.MediaType === 'Audio'));
  const tracks = items.filter(i => i.Type === 'Audio');
  const parts = [];
  if (artists.length) {
    parts.push(`<h2>${tr('Artists')}</h2>${artists.map(a => `
      <div class="row" data-artist="${a.Id}"><div class="n"><div>${escapeHtml(a.Name)}</div></div></div>`).join('')}`);
  }
  if (albums.length) {
    parts.push(`<h2>${tr('Albums')}</h2><div class="albums">${albums.map(a => `
      <div class="album" data-album="${a.Id}">
        ${albumArtwork(a, 200)}
        <div class="t">${escapeHtml(a.Name)}</div>
        <div data-album-badge="${a.Id}"></div>
      </div>`).join('')}</div>`);
  }
  if (playlists.length) {
    parts.push(`<h2>${tr('Playlists')}</h2><div class="albums">${playlists.map(playlistCard).join('')}</div>`);
  }
  if (tracks.length) {
    parts.push(`<h2>${tr('Tracks')}</h2>${tracks.map(t => `
      <div class="row" data-track="${t.Id}">
        <div class="n"><div>${escapeHtml(t.Name)}</div><div class="muted small">${escapeHtml(t.Artists?.join(', ') || '')}</div></div>
      </div>`).join('')}`);
  }
  $('libraryBody').innerHTML = parts.join('') || `<div class="muted small">${tr('No matches.')}</div>`;
  refreshBadges();
}

/* ---------------- detail sheets ---------------- */

// Jellyfin overviews are HTML; the sheet shows them as plain paragraphs.
function bioText(html) {
  if (!html) return '';
  const text = String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p\s*>/gi, '\n\n')
    .replace(/<[^>]*>/g, '');
  return AuraLyrics.decodeEntities(text).replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*/g, '\n\n').trim();
}

function renderBio(item) {
  const bio = $('sheetBio');
  const text = bioText(item?.Overview);
  bio.textContent = text;
  bio.classList.remove('open');
  bio.classList.toggle('hidden', !text);
}

function openSheet(id) { $(id).classList.remove('hidden'); }
function closeSheet(id) {
  $(id).classList.add('hidden');
  if (id === 'detailSheet') { state.detailRequest = null; state.sheetPlaylist = null; }
}

function openDetailSheet() {
  openSheet('detailSheet');
  $('detailBody').scrollTop = 0;
}

function setSheetImage(img, src, fallback = '') {
  img.onerror = src ? () => setSheetImage(img, fallback) : null;
  if (src) img.src = src;
  else img.removeAttribute('src');
  img.classList.toggle('hidden', !src);
}

function renderDetailArt(item, isArtist = false) {
  setSheetImage($('sheetArt'), imageUrl(item, 200));
  setSheetImage($('sheetLogo'), isArtist ? imageUrl(item, 96, 'Logo') : '');
  const banner = isArtist ? imageUrl(item, 1440, 'Banner') : '';
  const backdrop = isArtist ? imageUrl(item, 1440, 'Backdrop') : '';
  setSheetImage($('sheetBanner'), banner || backdrop, banner ? backdrop : '');
}

// A track of the open sheet: a tap plays the whole list from there.
function sheetRow(t, i, { number = null, sub = t.Artists?.join(', ') } = {}) {
  return `
    <div class="row" data-sheet-track="${i}">
      ${number === null ? '' : `<div class="idx">${number}</div>`}
      <div class="n">
        <div>${escapeHtml(t.Name)}</div>
        <div class="muted small">${escapeHtml(sub || '')}</div>
      </div>
      ${isAtmosTrack(t) ? '<span class="atmos">ATMOS</span>' : ''}
    </div>`;
}

function playSheet(start = 0) {
  return state.sheetTracks.length ? playItems(state.sheetTracks, start) : undefined;
}

function shuffleSheet() {
  const ids = [...state.sheetTracks];
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  return ids.length ? playItems(ids) : undefined;
}

async function openAlbum(albumId, fromMirror = false) {
  if (isSmart(albumId)) { await openSmartPlaylist(albumId, fromMirror); return; }
  const request = state.detailRequest = { screen: 'collection', id: albumId };
  if (!fromMirror) navigateTV('collection', albumId);
  const [metaRes, trackRes] = await Promise.all([
    api(`/Users/${state.userId}/Items/${albumId}`),
    api(`/Users/${state.userId}/Items?ParentId=${albumId}&IncludeItemTypes=Audio&Recursive=true&SortBy=ParentIndexNumber,IndexNumber&Limit=200&Fields=MediaSources`),
  ]);
  const album = metaRes.ok ? await metaRes.json() : {};
  // The TV says "collection" for both, and a playlist has its own order.
  if (album.Type === 'Playlist') {
    if (state.detailRequest === request) await showPlaylist(request, album);
    return;
  }
  const tracks = trackRes.ok ? (await trackRes.json()).Items || [] : [];
  if (state.detailRequest !== request) return;
  state.sheetTracks = tracks.map(t => t.Id);
  state.sheetPlaylist = null;

  $('sheetTitle').textContent = album.Name || '';
  $('sheetSub').textContent = [album.AlbumArtist || album.Artists?.join(', '), album.ProductionYear].filter(Boolean).join(' · ');
  renderDetailArt(album);
  renderBio(album);

  const atmos = tracks.some(isAtmosTrack);
  $('sheetActions').innerHTML = `
    <button class="btn primary" data-sheet-play="all">
      ${msIcon('play_arrow')}${tr('Play album')}</button>
    ${atmos ? '<span class="atmos">ATMOS</span>' : ''}`;

  $('sheetList').innerHTML = tracks.map((t, i) => sheetRow(t, i, { number: t.IndexNumber ?? i + 1 })).join('');

  openDetailSheet();
}

const isSmart = id => typeof id === 'string' && id.startsWith('smart:');

// The tracks are drawn once, here: what the sheet lists is what plays.
async function openSmartPlaylist(id, fromMirror = false) {
  if (!linkReachesTarget()) {
    toast(tr("The TV can't open this playlist right now"), 3000);
    return;
  }
  const request = state.detailRequest = { screen: 'collection', id };
  if (!fromMirror) navigateTV('collection', id);
  let data = null;
  try {
    const res = await bridgeFetch(`/api/aura/smart-playlists?id=${encodeURIComponent(id)}`);
    if (res.ok) data = await res.json();
  } catch { /* reported below */ }
  if (state.detailRequest !== request) return;
  if (!data || !linkReachesTarget()) {
    state.detailRequest = null;
    toast(tr("The TV can't open this playlist right now"), 3000);
    return;
  }
  const cover = smartCovers(state.smart.find(p => p.id === id))[0];
  renderPlaylistSheet({ ...cover, Name: data.name },
    (data.tracks || []).map(t => ({ Id: t.id, Name: t.title, Artists: [t.artist] })));
}

async function openPlaylist(playlistId) {
  if (isSmart(playlistId)) { await openSmartPlaylist(playlistId); return; }
  const request = state.detailRequest = { screen: 'collection', id: playlistId };
  navigateTV('collection', playlistId);
  const res = await api(`/Users/${state.userId}/Items/${playlistId}`);
  const playlist = res.ok ? await res.json() : { Id: playlistId };
  if (state.detailRequest === request) await showPlaylist(request, playlist);
}

async function showPlaylist(request, playlist) {
  const res = await api(`/Playlists/${playlist.Id}/Items?UserId=${state.userId}&Fields=MediaSources`);
  const tracks = res.ok ? ((await res.json()).Items || []).filter(t => t.Type === 'Audio') : [];
  if (state.detailRequest !== request) return;
  renderPlaylistSheet(playlist, tracks);
}

// The heart speaks for itself on screen; a screen reader needs the words.
const srOnly = text => `<span class="sr-only">${escapeHtml(text)}</span>`;

// Also the button's title, so a mouse gets a tooltip.
const favoriteText = playlist => (playlist.UserData?.IsFavorite ? tr('Remove from favorites') : tr('Add to favorites'));

function favoriteLabel(playlist) {
  return (playlist.UserData?.IsFavorite ? msIcon('favorite_fill', 'ic fav') : msIcon('favorite')) + srOnly(favoriteText(playlist));
}

async function toggleFavoritePlaylist(button) {
  const playlist = state.sheetPlaylist;
  if (!playlist || button.disabled) return;
  const favorite = !playlist.UserData?.IsFavorite;
  button.disabled = true;
  const epoch = authEpoch;
  const res = await api(`/Users/${state.userId}/FavoriteItems/${playlist.Id}`, { method: favorite ? 'POST' : 'DELETE' })
    .catch(() => null);
  button.disabled = false;
  // Signed out meanwhile: no toast, and no reload without credentials.
  if (epoch !== authEpoch) return;
  if (!res?.ok) { toast(tr("Couldn't change the favorite")); return; }
  playlist.UserData = { ...playlist.UserData, IsFavorite: favorite };
  button.innerHTML = favoriteLabel(playlist);
  button.title = favoriteText(playlist);
  // Redraw the cards behind the sheet: the Playlists tab, or search results
  // (loadLibrary keeps the search term). Other tabs show no playlist cards.
  if (state.lib === 'playlists' || $('search').value.trim()) await loadLibrary();
}

function renderPlaylistSheet(playlist, tracks) {
  state.sheetTracks = tracks.map(t => t.Id);
  $('sheetTitle').textContent = playlist.Name || '';
  $('sheetSub').textContent = tracks.length === 1 ? tr('1 track') : tr('{n} tracks', { n: tracks.length });
  renderDetailArt(playlist);
  renderBio(playlist);
  $('sheetActions').innerHTML = tracks.length ? `
    <button class="btn primary" data-sheet-play="all">${msIcon('play_arrow')}${tr('Play')}</button>
    <button class="btn" data-sheet-play="shuffle">${msIcon('shuffle')}${tr('Shuffle')}</button>` : '';
  // Smart playlists exist only in Aura: Jellyfin cannot mark them.
  state.sheetPlaylist = playlist.Type === 'Playlist' ? playlist : null;
  if (state.sheetPlaylist) {
    $('sheetActions').innerHTML += `<button class="btn icon" data-favorite title="${escapeHtml(favoriteText(playlist))}">${favoriteLabel(playlist)}</button>`;
  }
  $('sheetList').innerHTML = tracks.map((t, i) => sheetRow(t, i, { number: i + 1 })).join('')
    || `<div class="muted small">${tr('No tracks.')}</div>`;
  openDetailSheet();
}

async function openArtist(artistId, fromMirror = false) {
  const request = state.detailRequest = { screen: 'artist', id: artistId };
  if (!fromMirror) navigateTV('artist', artistId);
  const [metaRes, albumRes, trackRes] = await Promise.all([
    api(`/Users/${state.userId}/Items/${artistId}`),
    api(`/Users/${state.userId}/Items?AlbumArtistIds=${artistId}&IncludeItemTypes=MusicAlbum&Recursive=true&SortBy=ProductionYear,SortName&Limit=100&ImageTypeLimit=1&EnableImageTypes=Primary`),
    api(`/Users/${state.userId}/Items?ArtistIds=${artistId}&IncludeItemTypes=Audio&Recursive=true&SortBy=PlayCount,SortName&Limit=40&ImageTypeLimit=1&EnableImageTypes=Primary`),
  ]);
  const artist = metaRes.ok ? await metaRes.json() : {};
  const albums = albumRes.ok ? (await albumRes.json()).Items || [] : [];
  const tracks = trackRes.ok ? (await trackRes.json()).Items || [] : [];
  if (state.detailRequest !== request) return;
  state.sheetTracks = tracks.map(t => t.Id);
  state.sheetPlaylist = null;

  $('sheetTitle').textContent = artist.Name || '';
  $('sheetSub').textContent = tr('{albums} albums · {tracks} top tracks', { albums: albums.length, tracks: tracks.length });
  renderDetailArt(artist, true);
  renderBio(artist);
  $('sheetActions').innerHTML = '';

  $('sheetList').innerHTML = `
    <h2>${tr('Albums')}</h2>
    <div class="albums">${albums.map(a => `
      <div class="album" data-album="${a.Id}">
        ${albumArtwork(a, 200)}
        <div class="t">${escapeHtml(a.Name)}</div>
      </div>`).join('')}</div>
    <h2>${tr('Top tracks')}</h2>
    ${tracks.map((t, i) => sheetRow(t, i, { sub: t.Album })).join('')}`;

  openDetailSheet();
}

/* ---------------- device sheet ---------------- */

function renderDeviceList() {
  const row = (t, current) => `
    <div class="row device ${current ? 'current' : ''}" data-device="${t.key}">
      ${msIcon(t.kind === 'aura' ? 'settings_remote' : 'cast', 'ic lead')}
      <div class="n">
        <div>${escapeHtml(t.label)}${t.emulator ? ` <span class="tag">${tr('emulator')}</span>` : ''}</div>
        <div class="muted small">${t.kind === 'aura' ? 'Aura' : 'Cast'} · ${escapeHtml(t.sub || '')}</div>
      </div>
      ${current ? `<span class="tag ok">${tr('selected')}</span>` : ''}
    </div>`;

  const aura = state.sessions.map(t => row(t, state.target?.key === t.key)).join('');
  const cast = state.castTargets.map(t => row(t, state.target?.key === t.key)).join('');

  $('deviceList').innerHTML = `
    <h2>${tr('Aura (remote control)')}</h2>
    ${aura || `<div class="muted small" style="padding:4px 6px">${tr('Aura is not running.')}</div>`}
    <h2>${tr('Cast targets')}</h2>
    ${cast || `<div class="muted small" style="padding:4px 6px">${tr('Bridge found no targets.')}</div>`}
    <button class="btn" id="rescan" style="margin-top:14px;width:100%">
      ${msIcon('refresh')}${tr('Rescan')}</button>`;
}

/* ---------------- remote: D-pad + mirror ---------------- */

async function sendKey(key) {
  if (!linkReachesTarget()) {
    $('dpadMsg').textContent = state.link.deviceName
      ? tr('The D-pad only reaches {device}, the TV this bridge is paired with.', { device: state.link.deviceName })
      : tr('The D-pad only reaches the TV this bridge is paired with.');
    return;
  }
  const res = await bridgeFetch(`/api/aura/input`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
  });
  if (!res.ok) {
    $('dpadMsg').textContent = (await res.text()).slice(0, 140) || tr('input failed');
    return;
  }
  $('dpadMsg').textContent = '';
  if (state.mirrorOn) setTimeout(pollMirror, 700);
}

async function pollMirror() {
  if (document.hidden || !state.token) return;
  try {
    const res = await bridgeFetch(`/api/aura/state`);
    if (res.status === 401) {
      state.unpaired = true;
      forgetSmartPlaylists();
      renderPair();
      return;
    }
    if (!res.ok) throw new Error('Aura mirror link unreachable');
    const snapshot = await res.json();
    // Paired meanwhile, maybe from another tab or device: the smart playlists
    // the TV refused before are there now.
    const paired = state.unpaired;
    if (state.unpaired) { state.unpaired = false; renderPair(); }
    state.deviceName = snapshot.deviceName || state.deviceName;
    state.link.deviceName = snapshot.deviceName || state.link.deviceName;
    if (!state.link.loaded) loadLink();
    refreshSmartPlaylists({ reachable: true, paired });
    // The link always answers for its own TV; another selected TV keeps the
    // queue Jellyfin reports for it and is never mirrored from this snapshot.
    // Until the picker has found the remembered TV, the snapshot may be another TV's.
    if (!linkReachesTarget()) return;
    state.aura = snapshot;
    state.queue = snapshot.queue || [];
    state.queueIndex = snapshot.queueIndex || 0;
    renderQueue();
    if (state.mirrorOn) applyMirror(snapshot);
  } catch {
    /* TV asleep or Aura closed — keep the local view as it is */
  }
}

function renderPair() {
  const box = $('pairBox');
  if (!box) return;
  const show = state.unpaired || state.pairing || !!state.pairError;
  box.classList.toggle('hidden', !show);
  if (!show) return;

  $('pairMsg').textContent = state.pairing
    ? tr('Waiting for you to allow this device on the TV…')
    : state.pairError
      ? tr('Pairing failed — {error}', { error: state.pairError })
      : tr("This remote isn't paired with the TV yet.");
  $('btnPair').textContent = state.pairing ? tr('Waiting…') : tr('Pair with TV');
  $('btnPair').disabled = state.pairing;
}

async function pairWithTv() {
  if (state.pairing) return;
  state.pairing = true;
  state.pairError = '';
  renderPair();
  try {
    const label = `Aura Remote (${navigator.platform || 'web'})`;
    const res = await bridgeFetch(`/api/aura/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: label }),
    });
    if (!res.ok) throw new Error((await res.text()).slice(0, 120));
    const data = await res.json();
    state.unpaired = false;
    toast(tr('Paired with {device}', { device: data.device || tr('the TV') }));
    pollMirror();
    // Before pairing the TV refused its smart playlists: ask again.
    refreshSmartPlaylists({ paired: true });
  } catch (e) {
    state.pairError = e.message || tr('no answer from the TV');
  } finally {
    state.pairing = false;
    renderPair();
  }
}

function renderQueue(force = false) {
  const list = $('queueList');
  if (!list) return;
  const q = state.queue || [];
  // Only Aura can clear its queue; the mirror poll may fill one before the target is known.
  $('btnClearQueue').classList.toggle('hidden', !q.length || state.target?.kind !== 'aura');

  // Rebuilding the list on every poll resets its scroll position; only redraw
  // when the queue or the current index actually changed.
  const signature = q.map(t => t.id).join(',') + '#' + state.queueIndex;
  if (!force && signature === state.queueSig) return;
  state.queueSig = signature;
  $('queueCount').textContent = q.length ? tr('{i} of {n}', { i: state.queueIndex + 1, n: q.length }) : tr('empty');
  if (!q.length) {
    list.innerHTML = `<div class="muted small" style="padding:6px 4px">${tr('Aura has nothing queued.')}</div>`;
    return;
  }
  list.innerHTML = q.map((t, i) => `
    <div class="row queue-row${i === state.queueIndex ? ' current' : ''}" data-queue="${i}">
      <div class="idx">${i + 1}</div>
      <div class="n">
        <div>${escapeHtml(t.title)}</div>
        <div class="muted small">${escapeHtml(t.artist || '')}</div>
      </div>
    </div>`).join('');
}

// Semantic mirror: Aura says which screen it is on, the remote draws its own
// native version of that screen.
function applyMirror(m) {
  if (!m || state.mirrorApplying) return;
  // Never yank the view out from under someone using the D-pad or reading the
  // queue: those tabs are theirs until they leave them.
  if (state.view === 'remote' || state.view === 'queue') return;

  // Applying the same screen over and over re-renders the list and throws away
  // the scroll position. Only act when the TV actually moved.
  const signature = `${m.screen}:${m.itemId || ''}`;
  if (signature === state.mirrorSig) return;
  state.mirrorSig = signature;
  state.mirrorApplying = true;
  try {
    if (m.screen === 'nowplaying') {
      setView('now');
      setLyricsVisible(!!m.lyrics);
    } else if (['collection', 'artist'].includes(m.screen) && m.itemId) {
      if (state.detailRequest?.screen !== m.screen || state.detailRequest.id !== m.itemId) {
        if (m.screen === 'artist') openArtist(m.itemId, true);
        else openAlbum(m.itemId, true);
      }
    } else if (['albums', 'artists', 'playlists', 'tracks'].includes(m.screen)) {
      setView('library');
      selectLibTab(m.screen);
    } else if (m.screen === 'home') {
      // Recent is the phone's view of Home's history shelf: stay on it.
      if (state.view === 'library' && state.lib === 'recent') return;
      setView('now');
    }
  } finally {
    state.mirrorApplying = false;
  }
}

/* ---------------- lyrics ---------------- */

// Jellyfin only learns the position from the TV's progress reports, which are
// further apart than a sung word: between two reports the clock runs on locally.
function anchorClock() {
  const np = state.np;
  if (!np) { state.npClock = null; return; }
  const id = np.item?.Id || np.title || '';
  const c = state.npClock;
  const unchanged = c && c.id === id && c.reported === np.position && c.playing === np.playing;
  if (!unchanged) state.npClock = { id, reported: np.position, position: np.position, at: Date.now(), playing: np.playing };
}

function livePosition() {
  const np = state.np;
  if (!np) return 0;
  const c = state.npClock;
  if (!c || c.reported !== np.position) return np.position;
  const elapsed = c.playing ? (Date.now() - c.at) / 1000 : 0;
  return np.duration > 0 ? Math.min(np.duration, c.position + elapsed) : c.position + elapsed;
}

async function setLyricsVisible(on) {
  state.lyricsOn = on;
  $('lyricsBox').classList.toggle('hidden', !on);
  $('btnLyrics').classList.toggle('on', on);
  clearInterval(state.lyricsTimer);
  state.lyricsTimer = null;
  if (!on) return;
  // Word highlights need a finer clock than the 2 s state poll.
  state.lyricsTimer = setInterval(renderLyrics, 250);

  const itemId = state.np?.item?.Id;
  if (!itemId) { $('lyricsLines').innerHTML = `<div class="muted small">${tr('Nothing playing.')}</div>`; return; }
  if (state.lyricsFor === itemId && state.lyricsLines) { renderLyrics(); return; }

  try {
    const res = await api(`/Audio/${itemId}/Lyrics`);
    const lines = AuraLyrics.fromJellyfin(res.ok ? await res.json() : {});
    state.lyricsFor = itemId;
    state.lyricsLines = lines.length ? lines : null;
  } catch {
    state.lyricsFor = itemId;
    state.lyricsLines = null;
  }
  state.lyricsSig = '';
  renderLyrics();
}

function renderLyrics() {
  if (!state.lyricsOn) return;
  const lines = state.lyricsLines || [];
  const pos = livePosition();
  const active = AuraLyrics.activeIndex(lines, pos);
  const spans = active >= 0 ? AuraLyrics.karaokeSpans(lines[active], pos) : [];
  const sung = active >= 0 ? (lines[active].words || []).filter(w => pos >= w.start).length : 0;
  const sig = `${state.lyricsFor}:${lines.length}:${active}:${sung}`;
  if (sig === state.lyricsSig) return;
  state.lyricsSig = sig;

  const voiced = lines.some(l => l.voice);
  const lineHtml = (l, i) => {
    const cls = ['lyric'];
    if (i === active) cls.push('active');
    else if (active >= 0 && i < active) cls.push('past');
    if (voiced) cls.push(`voice-${l.voice?.kind || 'primary'}`);
    const body = i === active && lines[active].words?.length
      ? spans.map(sp => `<span class="${sp.sung ? 'sung' : 'unsung'}">${escapeHtml(sp.text)}</span>`).join('')
      : escapeHtml(l.text);
    return `<div class="${cls.join(' ')}">${body || '&nbsp;'}</div>`;
  };
  $('lyricsLines').innerHTML = lines.length
    ? lines.map(lineHtml).join('')
    : `<div class="muted small">${tr('No lyrics for this track.')}</div>`;
}

// The state loop always runs — the queue and transport come from it even when
// mirroring is off. mirrorOn only decides whether the local view follows.
function startMirror() {
  pollMirror();
  clearInterval(state.mirrorTimer);
  state.mirrorTimer = setInterval(pollMirror, 2000);
}

function stopMirror() {
  setLyricsVisible(false);
}

// Remote -> TV: only when mirroring, and never when the mirror is the one
// moving the local view (that would bounce the two ends back and forth).
function navigateTV(screen, itemId) {
  if (!state.mirrorOn || state.mirrorApplying || !linkReachesTarget()) return;
  bridgeFetch(`/api/aura/navigate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ screen, itemId: itemId || null }),
  }).catch(() => {});
}

/* ---------------- views ---------------- */

// The views share the window's scroll position: each one keeps its own.
const viewScroll = {};

function setView(view) {
  const previous = state.view;
  if (previous !== view) viewScroll[previous] = window.scrollY;
  state.view = view;
  document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'));
  $(`view-${view}`).classList.remove('hidden');
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === view));
  if (view === 'library' && !$('libraryBody').children.length) loadLibrary();
  if (view === 'queue') renderQueue(true);
  if (previous !== view) {
    window.scrollTo(0, viewScroll[view] || 0);
    if (view === 'queue') $('queueList').querySelector('.current')?.scrollIntoView({ block: 'center' });
  }
  // "Now" in the remote is Now Playing, not Aura's Home screen. Sending 'home'
  // here kicked the TV off Now Playing, so the mirror then chased it to Home.
  if (view === 'now') navigateTV('nowplaying');
  if (view === 'library') navigateTV(tvScreenForLib(state.lib));
}

/* ---------------- wiring ---------------- */

$('loginBtn').addEventListener('click', login);
$('quickConnectBtn').addEventListener('click', startQuickConnect);
$('quickConnectCancel').addEventListener('click', cancelQuickConnect);
window.addEventListener('pagehide', cancelQuickConnect);
$('pass').addEventListener('keydown', e => { if (e.key === 'Enter') login(); });

$('btnPlay').addEventListener('click', () => sendTransport(state.np?.playing ? 'pause' : 'play'));
$('btnNext').addEventListener('click', () => sendTransport('next'));
$('btnPrev').addEventListener('click', () => sendTransport('prev'));
$('btnRepeat').addEventListener('click', toggleRepeat);
$('btnLyrics').addEventListener('click', () => {
  setLyricsVisible(!state.lyricsOn);
  toast(state.lyricsOn ? tr('Lyrics on') : tr('Lyrics off'), 1200);
});
$('btnPair').addEventListener('click', pairWithTv);
$('btnShuffle').addEventListener('click', toggleShuffle);
$('btnClearQueue').addEventListener('click', clearQueue);
$('btnLaunch').addEventListener('click', () => launchAura(true));
$('btnOpenAura').addEventListener('click', openAura);

$('autoChk').checked = state.autoLaunch;
$('autoChk').addEventListener('change', e => {
  state.autoLaunch = e.target.checked;
  store.set('autoLaunch', state.autoLaunch);
  if (state.autoLaunch) launchAura(false);
});

$('npSeek').addEventListener('input', () => { state.seeking = true; });
$('npSeek').addEventListener('change', e => doSeek(Number(e.target.value)).finally(() => { state.seeking = false; }));

let searchTimer = null;
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadLibrary, 280);
});

// Aura keeps its history on Home, as the "Recently played" shelf.
const tvScreenForLib = lib => (lib === 'recent' ? 'home' : lib);

function markLibTab() {
  document.querySelectorAll('.seg').forEach(b => b.classList.toggle('active', b.dataset.lib === state.lib));
}
markLibTab();

function selectLibTab(tab, { force = false } = {}) {
  if (!LIB_TABS.includes(tab)) return;
  const alreadyShowing = tab === state.lib
    && !$('search').value
    && $('libraryBody').children.length > 0;
  state.lib = tab;
  store.set('lib', tab);
  markLibTab();
  if (alreadyShowing && !force) return;   // same tab: keep the scroll position
  $('search').value = '';
  loadLibrary();
}

document.querySelectorAll('.seg').forEach(btn => btn.addEventListener('click', () => {
  selectLibTab(btn.dataset.lib);
  navigateTV(tvScreenForLib(btn.dataset.lib));
}));

document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => setView(t.dataset.view)));
document.querySelectorAll('[data-key]').forEach(btn => btn.addEventListener('click', () => sendKey(btn.dataset.key)));

$('targetBtn').addEventListener('click', async () => {
  await refreshTargets();
  renderDeviceList();
  openSheet('deviceSheet');
});

function renderMirrorBtn() {
  const btn = $('mirrorBtn');
  btn.classList.toggle('on', state.mirrorOn);
  btn.setAttribute('aria-pressed', String(state.mirrorOn));
  const reachable = linkReachesTarget();
  btn.classList.toggle('unavailable', !reachable);
  btn.title = !reachable ? mirrorUnavailableMsg()
    : state.mirrorOn ? tr('Mirroring the TV — tap to stop') : tr('Mirror the TV');
}

function mirrorUnavailableMsg() {
  return state.link.deviceName
    ? tr('Mirroring only follows {device}', { device: state.link.deviceName })
    : tr('Mirroring only follows the TV this bridge is paired with');
}

$('mirrorBtn').addEventListener('click', () => {
  state.mirrorOn = !state.mirrorOn;
  store.set('mirrorOn', state.mirrorOn);
  renderMirrorBtn();
  if (state.mirrorOn && !linkReachesTarget()) {
    toast(mirrorUnavailableMsg(), 2500);
  } else if (state.mirrorOn) {
    toast(tr('Mirroring the TV'));
    pollMirror();
  } else {
    stopMirror();
    toast(tr('Mirroring off'));
  }
});
renderMirrorBtn();

$('signOutBtn').addEventListener('click', () => {
  if (!confirm(tr('Sign out of this remote?'))) return;
  state.mirrorOn = false;
  store.set('mirrorOn', false);
  renderMirrorBtn();
  logout();
});

document.addEventListener('click', e => {
  if (e.target.closest('#sheetBio')) { $('sheetBio').classList.toggle('open'); return; }

  const close = e.target.closest('[data-close]');
  if (close) { closeSheet(close.dataset.close); return; }

  const device = e.target.closest('[data-device]');
  if (device) { selectTarget(device.dataset.device); return; }

  if (e.target.closest('#rescan')) { refreshTargets().then(renderDeviceList); return; }

  const favorite = e.target.closest('[data-favorite]');
  if (favorite) { toggleFavoritePlaylist(favorite); return; }
  const sheetPlay = e.target.closest('[data-sheet-play]');
  if (sheetPlay) {
    if (sheetPlay.dataset.sheetPlay === 'shuffle') shuffleSheet(); else playSheet();
    closeSheet('detailSheet');
    return;
  }

  const sheetTrack = e.target.closest('[data-sheet-track]');
  if (sheetTrack) { playSheet(Number(sheetTrack.dataset.sheetTrack)); return; }

  const playlist = e.target.closest('[data-playlist]');
  if (playlist) { openPlaylist(playlist.dataset.playlist); return; }

  const album = e.target.closest('[data-album]');
  if (album) { openAlbum(album.dataset.album); return; }

  const artist = e.target.closest('[data-artist]');
  if (artist) { openArtist(artist.dataset.artist); return; }

  const track = e.target.closest('[data-track]');
  if (track) { playItems([track.dataset.track]); return; }

  const queued = e.target.closest('[data-queue]');
  if (queued) { skipTo(Number(queued.dataset.queue)); return; }

  if (e.target.classList.contains('sheet')) closeSheet(e.target.id);
});

document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });

/* ---------------- boot ---------------- */

(function boot() {
  const start = () => {
    const saved = store.get('auth');
    if (store.get('bridgeLogoutPending')) {
      finishBridgeLogout();
    } else if (saved) {
      state.server = saved.server;
      state.token = saved.token;
      state.userId = saved.userId;
      state.userName = saved.userName;
      enterApp();
    }
    // The bridge tells us which Jellyfin server it is configured for; the field
    // stays editable for anyone running this against a different install.
    $('server').value = store.get('lastServer') || '';
    fetch(`${state.bridge}/api/config`)
      .then(r => (r.ok ? r.json() : null))
      .then(cfg => {
        if (cfg?.defaultServer && !$('server').value) $('server').value = cfg.defaultServer;
        state.adbConfigured = !!cfg?.adbConfigured;
        state.auraConfigured = !!cfg?.auraConfigured;
        if (state.token) renderNowPlaying();
      })
      .catch(() => {});
  };
  if (typeof AuraI18n !== 'undefined' && AuraI18n.pending) AuraI18n.ready.then(start);
  else start();
})();