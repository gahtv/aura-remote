// Loads the real PWA (routing.js + app.js) into a sandbox with a stub DOM and a
// recording fetch, then checks where each control is sent.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const web = path.join(__dirname, '..', 'server', 'web');

function element() {
  const classes = new Set();
  const attributes = {};
  return {
    classList: {
      add: c => classes.add(c), remove: c => classes.delete(c),
      toggle: (c, on) => ((on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c)),
      contains: c => classes.has(c),
    },
    addEventListener() {}, scrollIntoView() {},
    setAttribute(name, value) { attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null; },
    removeAttribute(name) { delete this[name]; delete attributes[name]; },
    querySelector: () => null, querySelectorAll: () => [],
    children: [], dataset: {}, style: {}, textContent: '', innerHTML: '', value: '',
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function loadApp(intercept = () => null, saved = {}, options = {}) {
  const calls = [];
  const elements = new Map();
  const storage = new Map(Object.entries(saved).map(([key, value]) => [key, JSON.stringify(value)]));
  const timeouts = [];
  let controlFails = false;
  let pairedFails = false;
  const bodies = {};
  const respond = (url) => {
    const override = Object.keys(bodies).find(part => url.includes(part));
    if (override) return { ok: true, status: 200, json: async () => bodies[override], text: async () => '' };
    if (pairedFails && url.includes('/api/aura/paired')) throw new Error('bridge down');
    if (controlFails && url.includes('/api/aura/control')) return { ok: false, status: 502, text: async () => 'down' };
    const body = url.includes('/api/aura/state')
      ? { deviceName: 'Living Room TV', queue: [{ id: 'q1', title: 'Linked', artist: '' }], queueIndex: 0 }
      : url.includes('/Items?') ? { Items: [{ Id: 'x1', Name: 'One' }, { Id: 'x2', Name: 'Two' }] }
      : url.includes('/api/aura/paired') ? { paired: true, link: '192.168.1.50:8099' }
      : {};
    return { ok: true, status: 200, json: async () => body, text: async () => '' };
  };
  const sandbox = {
    console,
    AbortController,
    URLSearchParams,
    addEventListener() {},
    scrollY: 0,
    scrollTo(x, y) { sandbox.scrollY = y; },
    fetch: async (url, opts = {}) => {
      const call = { url: String(url), method: opts.method || 'GET', body: opts.body };
      calls.push(call);
      return intercept(call) ?? respond(call.url);
    },
    setTimeout: options.setTimeout || ((fn, delay) => timeouts.push({ fn, delay })),
    clearTimeout: options.clearTimeout || (() => {}), setInterval: () => 0, clearInterval() {},
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    location: { origin: 'http://bridge' },
    navigator: { platform: 'test' },
    confirm: () => true,
    document: {
      hidden: false,
      getElementById: id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); },
      querySelectorAll: () => [],
      addEventListener() {},
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const file of ['i18n.js', 'routing.js', 'lyrics.js', 'app.js']) {
    vm.runInContext(fs.readFileSync(path.join(web, file), 'utf8'), sandbox, { filename: file });
  }
  const run = code => vm.runInContext(code, sandbox);
  run(`
    state.server = 'http://jf'; state.token = 't'; state.userId = 'u';
    state.link = { address: '192.168.1.50:8099', deviceName: 'Living Room TV' };
    state.sessions = [
      { kind: 'aura', key: 'aura:s1', label: 'Living Room TV', sessionId: 's1',
        raw: { Id: 's1', DeviceName: 'Living Room TV', RemoteEndPoint: '192.168.1.50' } },
      { kind: 'aura', key: 'aura:s2', label: 'Bedroom TV', sessionId: 's2',
        raw: { Id: 's2', DeviceName: 'Bedroom TV', RemoteEndPoint: '192.168.1.60',
               NowPlayingItem: { Id: 'x2', RunTimeTicks: 2000000000 },
               NowPlayingQueue: [{ Id: 'x1' }, { Id: 'x2' }] } },
    ];
  `);
  calls.length = 0;
  return {
    calls, run, timeouts,
    failControl: () => { controlFails = true; },
    failPaired: on => { pairedFails = on; },
    respondWith: (urlPart, body) => { bodies[urlPart] = body; },
    select: key => { run(`state.target = state.sessions.find(s => s.key === '${key}'); state.np = { duration: 200 };`); calls.length = 0; },
    bridgeCalls: () => calls.filter(c => c.url.startsWith('http://bridge/api/aura/')),
    jellyfinCalls: () => calls.filter(c => c.url.startsWith('http://jf/')),
  };
}

function timerApp(intercept = () => null) {
  let nextTimer = 0;
  const timers = new Map();
  const app = loadApp(intercept, {}, {
    setTimeout: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => { timers.delete(id); },
  });
  app.timers = timers;
  return app;
}

function mirrorState(volume) {
  return { deviceName: 'Living Room TV', queue: [], queueIndex: 0, volume };
}

function receiverVolume(overrides = {}) {
  return {
    enabled: true,
    available: true,
    connected: true,
    entityId: 'media_player.aura_dummy_avr',
    name: 'Aura Dummy AVR',
    level: 0.42,
    muted: false,
    supportsSet: true,
    supportsStep: true,
    supportsMute: true,
    ...overrides,
  };
}

function quickConnectApp({ enabled = true, status = 200 } = {}) {
  const timers = new Map();
  let nextTimer = 0;
  let polls = 0;
  const app = loadApp(async ({ url }) => ({
      ok: !url.includes('/Connect?') || status === 200,
      status: url.includes('/Connect?') ? status : 200,
      json: async () => url.endsWith('/Enabled') ? enabled
        : url.endsWith('/Initiate') ? { Secret: 'secret', Code: '123456' }
        : url.includes('/Connect?') ? { Authenticated: ++polls > 1 }
        : url.endsWith('/AuthenticateWithQuickConnect') ? { AccessToken: 'qc-token', User: { Id: 'qc-user', Name: 'Admin' } }
        : {},
    }), {}, {
    setTimeout: (fn, ms) => { timers.set(++nextTimer, { fn, ms }); return nextTimer; },
    clearTimeout: id => timers.delete(id),
  });
  app.run(`$('server').value = ' http://jf/ '; startPolling = loadLibrary = buildAtmosCatalog = startMirror = loadLink = () => {};`);
  app.tick = async ms => {
    const timer = [...timers].find(([, value]) => value.ms === ms);
    if (!timer) return false;
    timers.delete(timer[0]);
    await timer[1].fn();
    return true;
  };
  app.timers = timers;
  return app;
}

test('Quick Connect requires a server', async () => {
  const app = quickConnectApp();
  app.run(`$('server').value = ''`);
  await app.run('startQuickConnect()');
  assert.equal(app.calls.length, 0);
  assert.match(app.run(`$('loginError').textContent`), /server is required/);
});

test('Quick Connect reports a disabled server', async () => {
  const app = quickConnectApp({ enabled: false });
  await app.run('startQuickConnect()');
  assert.equal(app.run(`$('loginError').textContent`), 'Quick Connect is off on this server');
  assert.equal(app.calls.length, 1);
  assert.equal(app.timers.size, 0);
});

test('Quick Connect polls sequentially then uses the shared bridge login', async () => {
  const app = quickConnectApp();
  await app.run('startQuickConnect()');
  assert.equal(app.run(`$('quickConnectCode').textContent`), '123456');
  await app.tick(3000);
  assert.equal(app.calls.length, 3);
  await app.tick(3000);
  assert.deepEqual(app.calls.map(c => [c.method, c.url]), [
    ['GET', 'http://jf/QuickConnect/Enabled'], ['POST', 'http://jf/QuickConnect/Initiate'],
    ['GET', 'http://jf/QuickConnect/Connect?secret=secret'], ['GET', 'http://jf/QuickConnect/Connect?secret=secret'],
    ['POST', 'http://jf/Users/AuthenticateWithQuickConnect'], ['POST', 'http://bridge/api/session/login'],
  ]);
  assert.deepEqual(JSON.parse(app.calls[4].body), { Secret: 'secret' });
  assert.deepEqual(JSON.parse(app.calls[5].body), { server: 'http://jf', token: 'qc-token' });
  assert.equal(app.run('state.userId'), 'qc-user');
  assert.equal(app.timers.size, 0);
});

test('cancel stops Quick Connect polling', async () => {
  const app = quickConnectApp();
  await app.run('startQuickConnect()');
  app.run('cancelQuickConnect()');
  assert.equal(await app.tick(3000), false);
  assert.equal(app.calls.length, 2);
  assert.equal(app.timers.size, 0);
});

test('pending password login excludes both sign-in methods and cancellation cannot enable them', async () => {
  let resolvePassword;
  const app = loadApp(() => new Promise(resolve => { resolvePassword = resolve; }));
  app.run(`$('server').value = 'http://jf'; $('user').value = 'Admin'; $('pass').value = 'pw';`);
  const pending = app.run('login()');
  app.run('cancelQuickConnect()');
  assert.equal(app.run(`$('loginBtn').disabled`), true);
  assert.equal(app.run(`$('quickConnectBtn').disabled`), true);
  await app.run('startQuickConnect()');
  await app.run('login()');
  assert.equal(app.calls.length, 1);
  resolvePassword({ ok: false, status: 401 });
  await pending;
  assert.equal(app.run(`$('loginBtn').disabled`), false);
  assert.equal(app.run(`$('quickConnectBtn').disabled`), false);
  assert.match(app.run(`$('loginError').textContent`), /Wrong username/);
});

test('Quick Connect excludes password login and ignores a cancelled late response', async () => {
  let resolveEnabled;
  const app = loadApp(() => new Promise(resolve => { resolveEnabled = resolve; }));
  app.run(`$('server').value = 'http://jf'; $('user').value = 'Admin'; $('pass').value = 'pw';`);
  const pending = app.run('startQuickConnect()');
  await app.run('login()');
  assert.equal(app.calls.length, 1);
  app.run('cancelQuickConnect()');
  resolveEnabled({ ok: true, json: async () => true });
  await pending;
  assert.equal(app.calls.length, 1);
  assert.equal(app.run('state.token'), 't');
});

test('a password response after leaving login cannot replace the active account', async () => {
  let resolvePassword;
  const app = loadApp(() => new Promise(resolve => { resolvePassword = resolve; }));
  app.run(`$('server').value = 'http://jf'; $('user').value = 'Admin'; $('pass').value = 'pw';
    ensureBridgeSession = async () => true;
    startPolling = loadLibrary = buildAtmosCatalog = startMirror = loadLink = () => {};`);
  const pending = app.run('login()');
  app.run('enterApp()');
  resolvePassword({ ok: true, json: async () => ({ AccessToken: 'stale', User: { Id: 'stale', Name: 'Stale' } }) });
  await pending;
  assert.equal(app.run('state.token'), 't');
  assert.equal(app.calls.length, 1);
});

for (const status of [401, 404]) {
  test(`Quick Connect expires on Connect ${status}`, async () => {
    const app = quickConnectApp({ status });
    await app.run('startQuickConnect()');
    await app.tick(3000);
    assert.match(app.run(`$('loginError').textContent`), /expired/);
    assert.equal(app.timers.size, 0);
  });
}

test('Quick Connect expires after five minutes', async () => {
  const app = quickConnectApp();
  await app.run('startQuickConnect()');
  await app.tick(300000);
  assert.match(app.run(`$('loginError').textContent`), /expired/);
  assert.equal(await app.tick(3000), false);
});

test('an auto-launch 401 arriving after sign-out cannot reopen the bridge session', async () => {
  const launch = deferred();
  const app = loadApp(({ url }) => url.endsWith('/api/launch') ? launch.promise : null);
  assert.equal(app.run('state.autoLaunch'), true);
  const pendingLaunch = app.run('launchAura()');

  await app.run('logout()');
  launch.resolve({ ok: false, status: 401, text: async () => 'bridge login required' });
  await pendingLaunch;

  assert.deepEqual(app.calls.map(c => new URL(c.url).pathname), ['/api/launch', '/api/session/logout']);
  assert.equal(app.run('state.bridgeReady'), false);
});

test('sign-out revokes the cookie from an already pending bridge login', async () => {
  const login = deferred();
  let authenticated = false;
  const app = loadApp(({ url }) => {
    if (url.endsWith('/api/session/login')) {
      return login.promise.then(() => {
        authenticated = true;
        return { ok: true, status: 200 };
      });
    }
    if (url.endsWith('/api/session/logout')) authenticated = false;
    if (url.endsWith('/api/launch')) return { ok: false, status: 401 };
  });
  app.run("store.set('auth', { token: state.token })");
  const pendingLaunch = app.run('launchAura()');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.calls.at(-1).url, 'http://bridge/api/session/login');

  const signingOut = app.run('logout()');
  assert.equal(app.run('state.token'), '');
  assert.equal(app.run("store.get('auth')"), null);
  login.resolve();
  await Promise.all([signingOut, pendingLaunch]);

  assert.equal(authenticated, false);
  assert.deepEqual(app.calls.map(c => new URL(c.url).pathname),
    ['/api/launch', '/api/session/login', '/api/session/logout']);
});

test('the delayed launch poll and visibility polling stay idle after sign-out', async () => {
  const app = loadApp();
  await app.run('launchAura()');
  const retry = app.timeouts.find(timer => timer.delay === 3000);
  assert.ok(retry);
  await app.run('logout()');
  app.calls.length = 0;

  await retry.fn();
  await app.run('tick()');
  await app.run('pollMirror()');
  assert.deepEqual(app.calls, []);
  assert.equal(app.run("state.autoLaunch && $('autoChk').checked"), true);
});

test('opening the remote again completes an interrupted bridge sign-out before showing Sign in', async () => {
  const revoke = deferred();
  const app = loadApp(({ url }) => url.endsWith('/api/session/logout') ? revoke.promise : null,
    { bridgeLogoutPending: true, auth: { token: 'old' } });
  assert.equal(app.run("$('login').classList.contains('hidden')"), true);
  assert.equal(app.run("store.get('auth')"), null);

  revoke.resolve({ ok: true });
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(app.calls.map(c => new URL(c.url).pathname), ['/api/session/logout']);
  assert.equal(app.run("store.get('bridgeLogoutPending')"), null);
  assert.equal(app.run("$('login').classList.contains('hidden')"), false);
});

test('sign-out closes lyrics so the next sign-in does not reuse a stopped highlight timer', async () => {
  const app = loadApp();
  await app.run('setLyricsVisible(true)');
  await app.run('logout()');
  assert.equal(app.run("!state.lyricsOn && $('lyricsBox').classList.contains('hidden')"), true);
  assert.equal(app.run('state.lyricsTimer'), null);
});

test('Cast media URLs authenticate with ApiKey instead of the legacy api_key', async () => {
  const app = loadApp();
  app.run(`state.target = { kind: 'cast', label: 'Kitchen' }; state.deviceId = 'remote-device'`);
  await app.run(`playItems(['track1'])`);

  const load = app.calls.find(c => c.url.endsWith('/api/load'));
  assert.equal(load.method, 'POST');
  const body = JSON.parse(load.body);
  assert.equal(body.device, 'Kitchen');
  assert.equal(body.content_type, 'audio/mp4');
  const url = new URL(body.url);
  assert.equal(url.origin, 'http://jf');
  assert.equal(url.pathname, '/Audio/track1/universal');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    UserId: 'u', DeviceId: 'remote-device', Container: 'mp4', AudioCodec: 'copy',
    TranscodingContainer: 'mp4', TranscodingProtocol: 'http', ApiKey: 't',
  });
  assert.equal(url.searchParams.has('api_key'), false);
});

test('album grids preserve working covers and replace missing artwork without empty image URLs', async () => {
  const app = loadApp();
  const albums = [
    { Id: 'missing', Name: 'No cover', Type: 'MusicAlbum' },
    { Id: 'covered', Name: 'With cover', Type: 'MusicAlbum', ImageTags: { Primary: 'cover-tag' } },
  ];
  const check = html => {
    assert.match(html, /data-album="missing"/);
    assert.match(html, /class="album-art-placeholder" aria-hidden="true"/);
    assert.match(html, /data-album="covered"/);
    assert.match(html, /src="http:\/\/jf\/Items\/covered\/Images\/Primary\?tag=cover-tag/);
    assert.doesNotMatch(html, /<img[^>]+src=""/);
  };
  app.run(`renderAlbumGrid(${JSON.stringify(albums)})`);
  check(app.run(`$('libraryBody').innerHTML`));
  app.run(`renderSearch(${JSON.stringify(albums)})`);
  check(app.run(`$('libraryBody').innerHTML`));
  app.respondWith('AlbumArtistIds=', { Items: albums });
  await app.run(`openArtist('artist', true)`);
  check(app.run(`$('sheetList').innerHTML`));
});

test('a track without its own image shows its album cover', () => {
  const app = loadApp();
  const path = item => new URL(app.run(`imageUrl(${JSON.stringify(item)})`)).pathname;
  const track = { Id: 't', ImageTags: {}, AlbumId: 'al', AlbumPrimaryImageTag: 'x' };
  assert.equal(path(track), '/Items/al/Images/Primary');
  assert.equal(path({ ...track, ImageTags: { Primary: 'own' } }), '/Items/t/Images/Primary');
});

test('each view keeps its own scroll position', () => {
  const app = loadApp();
  app.run(`setView('library'); window.scrollY = 900`);
  app.run(`setView('remote')`);
  assert.equal(app.run(`window.scrollY`), 0);
  app.run(`setView('library')`);
  assert.equal(app.run(`window.scrollY`), 900);
});

test('transport for the linked TV goes over the mirror link', async () => {
  const app = loadApp();
  app.select('aura:s1');
  await app.run(`sendTransport('pause')`);
  assert.deepEqual(app.bridgeCalls().map(c => [c.url, JSON.parse(c.body).action]),
    [['http://bridge/api/aura/control', 'pause']]);
  assert.equal(app.jellyfinCalls().length, 0);
});

test('transport, seek, shuffle and repeat for another TV go to its Jellyfin session', async () => {
  const app = loadApp();
  app.select('aura:s2');
  await app.run(`sendTransport('pause')`);
  await app.run(`sendTransport('next')`);
  await app.run(`doSeek(500)`);
  await app.run(`toggleShuffle()`);
  await app.run(`toggleRepeat()`);
  assert.equal(app.bridgeCalls().length, 0);
  assert.deepEqual(app.jellyfinCalls().map(c => c.url), [
    'http://jf/Sessions/s2/Playing/Pause',
    'http://jf/Sessions/s2/Playing/NextTrack',
    'http://jf/Sessions/s2/Playing/Seek?seekPositionTicks=1000000000',
    'http://jf/Sessions/s2/Command',
    'http://jf/Sessions/s2/Command',
  ]);
});

test('D-pad and TV navigation are not sent to the linked TV while another TV is selected', async () => {
  const app = loadApp();
  app.select('aura:s2');
  app.run(`state.mirrorOn = true`);
  await app.run(`sendKey('up')`);
  app.run(`navigateTV('albums')`);
  assert.equal(app.bridgeCalls().length, 0);
  assert.match(app.run(`$('dpadMsg').textContent`), /Living Room TV/);
});

test('another TV shows its own Jellyfin queue, not the linked TV\'s', async () => {
  const app = loadApp();
  app.select('aura:s2');
  await app.run(`pollMirror()`);
  await app.run(`refreshNowPlaying()`);
  assert.deepEqual(JSON.parse(app.run(`JSON.stringify(state.queue.map(q => q.title))`)), ['One', 'Two']);
  assert.equal(app.run(`state.queueIndex`), 1);

  app.calls.length = 0;
  await app.run(`skipTo(0)`);
  assert.equal(app.bridgeCalls().length, 0);
  assert.deepEqual(app.jellyfinCalls().map(c => c.url),
    ['http://jf/Sessions/s2/Playing?playCommand=PlayNow&itemIds=x1,x2&startIndex=0']);
});

test('the linked TV keeps the mirror-link queue and skip', async () => {
  const app = loadApp();
  app.select('aura:s1');
  await app.run(`pollMirror()`);
  assert.deepEqual(JSON.parse(app.run(`JSON.stringify(state.queue.map(q => q.title))`)), ['Linked']);
  app.calls.length = 0;
  await app.run(`skipTo(0)`);
  assert.deepEqual(app.bridgeCalls().map(c => JSON.parse(c.body)), [{ action: 'skip', index: 0 }]);
});

test('a failed mirror skip on the linked TV does not replay its capped queue via Jellyfin', async () => {
  const app = loadApp();
  app.select('aura:s1');
  await app.run(`pollMirror()`);
  app.failControl();
  app.calls.length = 0;
  await app.run(`skipTo(0)`);
  assert.equal(app.jellyfinCalls().length, 0);
});

test('a jump in a long queue sends at most 200 tracks from the pick', async () => {
  const app = loadApp();
  app.select('aura:s2');
  app.run(`state.queue = Array.from({ length: 400 }, (_, i) => ({ id: 'id' + i, title: '', artist: '' }))`);
  await app.run(`skipTo(10)`);
  const url = new URL(app.jellyfinCalls()[0].url);
  const ids = url.searchParams.get('itemIds').split(',');
  assert.equal(ids.length, 200);
  assert.equal(ids[0], 'id10');
  assert.equal(url.searchParams.get('startIndex'), '0');
});

test('a remembered TV that is not found yet is not shown the linked TV\'s mirror', async () => {
  const app = loadApp();
  app.run(`state.target = null; store.get = k => (k === 'targetKey' ? 'aura:s2' : null)`);
  await app.run(`pollMirror()`);
  assert.equal(app.run(`state.aura`), null);
  assert.equal(app.run(`state.link.deviceName`), 'Living Room TV');
});

test('the link is identified from the bridge', async () => {
  const app = loadApp();
  app.run(`state.link = { address: '', deviceName: '' }`);
  await app.run(`loadLink()`);
  assert.equal(app.run(`state.link.address`), '192.168.1.50:8099');
});

test('a Cast target gets neither the linked TV\'s queue, skip nor navigation', async () => {
  const app = loadApp();
  app.run(`state.castTargets = [{ kind: 'cast', key: 'cast:k', label: 'Kitchen' }]; state.mirrorOn = true`);
  app.run(`state.target = state.castTargets[0]`);
  app.calls.length = 0;
  await app.run(`pollMirror()`);
  assert.equal(app.run(`state.queue.length`), 0);
  assert.equal(app.run(`state.aura`), null);
  app.run(`state.queue = [{ id: 'q1' }, { id: 'q2' }]`);
  await app.run(`skipTo(1)`);
  app.run(`navigateTV('albums')`);
  assert.deepEqual(app.bridgeCalls().map(c => c.url).filter(u => !u.endsWith('/paired')), ['http://bridge/api/aura/state']);
  assert.equal(app.jellyfinCalls().length, 0);
});

test('a queue still loading for the previous TV does not replace the new TV\'s', async () => {
  const app = loadApp();
  app.select('aura:s2');
  const pending = app.run(`refreshNowPlaying()`);
  app.run(`state.target = state.sessions[0]; state.queue = [{ id: 'q1', title: 'Linked' }]`);
  await pending;
  assert.deepEqual(JSON.parse(app.run(`JSON.stringify(state.queue.map(q => q.title))`)), ['Linked']);
});

test('the link is looked up again after the bridge was unreachable at startup', async () => {
  const app = loadApp();
  app.run(`state.link = { address: '', deviceName: '' }`);
  app.failPaired(true);
  await app.run(`loadLink()`);
  assert.equal(app.run(`state.link.address`), '');
  app.failPaired(false);
  app.select('aura:s1');
  await app.run(`pollMirror()`);
  await new Promise(r => setImmediate(r));
  assert.equal(app.run(`state.link.address`), '192.168.1.50:8099');
  app.calls.length = 0;
  await app.run(`pollMirror()`);
  assert.equal(app.bridgeCalls().filter(c => c.url.includes('/paired')).length, 0);
});

test('switching to the linked TV clears the D-pad warning and re-enables the Mirror chip', async () => {
  const app = loadApp();
  app.select('aura:s2');
  await app.run(`sendKey('up')`);
  app.run(`renderMirrorBtn()`);
  assert.equal(app.run(`$('mirrorBtn').classList.contains('unavailable')`), true);
  assert.match(app.run(`$('mirrorBtn').title`), /Living Room TV/);
  app.run(`selectTarget('aura:s1')`);
  assert.equal(app.run(`$('dpadMsg').textContent`), '');
  assert.equal(app.run(`$('mirrorBtn').classList.contains('unavailable')`), false);
});

test('a jump that drops earlier tracks of a long queue says how many remain', async () => {
  const app = loadApp();
  app.select('aura:s2');
  app.run(`state.queue = Array.from({ length: 300 }, (_, i) => ({ id: 'id' + i, title: '', artist: '' }))`);
  await app.run(`skipTo(200)`);
  assert.equal(new URL(app.jellyfinCalls()[0].url).searchParams.get('itemIds').split(',').length, 100);
  assert.equal(app.run(`$('toast').textContent`), 'Queue trimmed to the next 100 tracks');
});

test('falling back to a Cast target on its own clears the previous TV\'s queue', async () => {
  const app = loadApp();
  app.select('aura:s2');
  await app.run(`refreshNowPlaying()`);
  assert.equal(app.run(`state.queue.length`), 2);
  app.respondWith('/Sessions', []);
  app.respondWith('/api/targets', { targets: [{ name: 'Kitchen' }] });
  await app.run(`refreshTargets()`);
  assert.equal(app.run(`state.target.key`), 'cast:Kitchen');
  assert.equal(app.run(`state.queue.length`), 0);
  assert.equal(app.run(`state.np`), null);
});

test('behind NAT the linked TV is still reached over the mirror link', async () => {
  const app = loadApp();
  const tv = { Id: 's1', Client: 'Aura', SupportsRemoteControl: true, DeviceId: 'tv', DeviceName: 'Living Room TV', RemoteEndPoint: '172.28.0.1' };
  app.respondWith('/Sessions', [tv, { Id: 'me', Client: 'Aura Remote', DeviceId: app.run(`state.deviceId`), RemoteEndPoint: '172.28.0.1' }]);
  app.respondWith('/api/targets', { targets: [] });
  await app.run(`refreshTargets()`);
  assert.equal(app.run(`targetRoute()`), 'link');
});

test('a browser session without an address makes itself known to Jellyfin', async () => {
  const app = loadApp();
  const announced = () => app.jellyfinCalls().filter(c => c.url.endsWith('/Sessions/Capabilities')).length;
  const own = { Id: 'me', Client: 'Aura Remote', DeviceId: app.run(`state.deviceId`), RemoteEndPoint: null };
  app.respondWith('/api/targets', { targets: [] });
  app.respondWith('/Sessions', [own]);
  await app.run(`refreshTargets()`);
  assert.equal(announced(), 1);
  own.RemoteEndPoint = '172.28.0.1';
  await app.run(`refreshTargets()`);
  assert.equal(announced(), 1);
});

const sentTo = app => {
  const url = new URL(app.jellyfinCalls().find(c => c.method === 'POST').url);
  return { ids: url.searchParams.get('itemIds').split(','), start: Number(url.searchParams.get('startIndex')) };
};

test('a track tapped in an album plays the album from there', async () => {
  const app = loadApp();
  app.select('aura:s1');
  await app.run(`openAlbum('al1')`);
  await app.run(`playSheet(1)`);
  assert.deepEqual(sentTo(app), { ids: ['x1', 'x2'], start: 1 });
});

test('a list too long for one request is cut around the pick', async () => {
  const cut = async (length, pick) => {
    const app = loadApp();
    app.select('aura:s1');
    app.run(`state.sheetTracks = Array.from({ length: ${length} }, (_, i) => 'id' + i)`);
    await app.run(`playSheet(${pick})`);
    const { ids, start } = sentTo(app);
    assert.equal(ids[start], `id${pick}`);
    return [ids.length, ids[0], app.run(`$('toast').textContent`)];
  };
  assert.deepEqual(await cut(200, 199), [200, 'id0', 'Queued 200 tracks']);
  assert.deepEqual(await cut(450, 100), [200, 'id100', 'Queued 200 of 450 tracks']);
  assert.deepEqual(await cut(450, 440), [200, 'id250', 'Queued 200 of 450 tracks']);
});

test('the Playlists tab lists audio playlists and is remembered', async () => {
  const app = loadApp(() => null, { lib: 'playlists' });
  await app.run(`loadLibrary()`);
  const params = new URL(app.jellyfinCalls()[0].url).searchParams;
  assert.equal(params.get('IncludeItemTypes'), 'Playlist');
  assert.equal(params.get('MediaTypes'), 'Audio');
  assert.match(app.run(`$('libraryBody').innerHTML`), /data-playlist="x1"/);
  assert.equal(loadApp(() => null, { lib: 'gone' }).run(`state.lib`), 'albums');
});

test('a playlist keeps its own order, also when the TV opens it, and skips videos', async () => {
  const app = loadApp();
  app.respondWith('/Items/p1', { Id: 'p1', Name: 'Mix', Type: 'Playlist' });
  app.respondWith('/Playlists/p1/Items', { Items: [
    { Id: 'b', Name: 'B', Type: 'Audio' }, { Id: 'v', Name: 'V', Type: 'Video' },
    { Id: 'a', Name: 'A', Type: 'Audio' }, { Id: 'b', Name: 'B', Type: 'Audio' }] });
  for (const open of [`openPlaylist('p1')`, `openAlbum('p1', true)`]) {
    app.run(`state.sheetTracks = []`);
    await app.run(open);
    assert.equal(app.run(`state.sheetTracks.join()`), 'b,a,b');
    assert.equal(app.run(`$('sheetSub').textContent`), '3 tracks');
  }
  app.select('aura:s1');
  await app.run(`shuffleSheet()`);
  assert.deepEqual(sentTo(app).ids.sort(), ['a', 'b', 'b']);
});

test('Clear stops the picked TV, whose queue empties with it', async () => {
  const app = loadApp();
  app.select('aura:s1');
  app.run(`state.queue = [{ id: 'a', title: 'A' }]; renderQueue(true)`);
  assert.ok(!app.run(`$('btnClearQueue').classList.contains('hidden')`));
  await app.run(`clearQueue()`);
  assert.deepEqual(app.jellyfinCalls().map(c => [c.method, new URL(c.url).pathname]), [['POST', '/Sessions/s1/Playing/Stop']]);
  app.run(`state.queue = []; renderQueue()`);
  assert.ok(app.run(`$('btnClearQueue').classList.contains('hidden')`));
});

test('Clear shows its toast when the request fails or is refused', async () => {
  for (const failure of [() => { throw new Error('offline'); }, () => ({ ok: false, status: 401 })]) {
    const app = loadApp(({ url }) => (url.includes('/Playing/Stop') ? failure() : null));
    app.select('aura:s1');
    await app.run(`clearQueue()`);
    assert.equal(app.run(`$('toast').textContent`), "Couldn't clear the queue");
  }
});

test('Clear stays hidden until the picked target is an Aura TV', () => {
  const app = loadApp();
  app.run(`state.target = null; state.queue = [{ id: 'a', title: 'A' }]; renderQueue(true)`);
  assert.ok(app.run(`$('btnClearQueue').classList.contains('hidden')`));
  app.select('aura:s1');
  app.run(`renderQueue()`);
  assert.ok(!app.run(`$('btnClearQueue').classList.contains('hidden')`));
  app.run(`state.target = { kind: 'cast', key: 'cast:x' }; renderQueue()`);
  assert.ok(app.run(`$('btnClearQueue').classList.contains('hidden')`));
});

test('lyrics with word cues highlight the sung part of the current line', async () => {
  const app = loadApp();
  app.respondWith('/Audio/', { Lyrics: [
    { Text: 'v1: Hello world', Start: 10000000, Cues: [
      { Position: 4, EndPosition: 9, Start: 10000000 }, { Position: 10, EndPosition: 15, Start: 20000000 }] },
    { Text: 'v2: Reply', Start: 30000000 },
  ] });
  app.run(`state.np = { item: { Id: 't1' }, playing: false, position: 1.5, duration: 200 }`);
  await app.run(`setLyricsVisible(true)`);
  const html = app.run(`$('lyricsLines').innerHTML`);
  assert.match(html, /class="lyric active voice-primary"><span class="sung">Hello<\/span><span class="unsung"> world<\/span>/);
  assert.match(html, /class="lyric voice-secondary">Reply</);
});

test('unsynced lyrics are listed without a highlighted line', async () => {
  const app = loadApp();
  app.respondWith('/Audio/', { Lyrics: [{ Text: 'One', Start: 0 }, { Text: 'Two', Start: 0 }] });
  app.run(`state.np = { item: { Id: 't2' }, playing: true, position: 50, duration: 200 }`);
  await app.run(`setLyricsVisible(true)`);
  assert.doesNotMatch(app.run(`$('lyricsLines').innerHTML`), /active/);
});

test('the playback clock runs on between Jellyfin progress reports', () => {
  const app = loadApp();
  app.run(`state.np = { item: { Id: 't1' }, playing: true, position: 10, duration: 200 }; anchorClock()`);
  app.run(`state.npClock.at -= 1500; anchorClock()`);
  assert.ok(Math.abs(app.run(`livePosition()`) - 11.5) < 0.1);
  app.run(`state.np = { item: { Id: 't1' }, playing: true, position: 30, duration: 200 }; anchorClock()`);
  assert.ok(Math.abs(app.run(`livePosition()`) - 30) < 0.1);
});

test('the Recent tab lists Jellyfin play history, newest first', async () => {
  const app = loadApp();
  app.run(`selectLibTab('recent')`);
  await app.run(`loadLibrary()`);
  const url = new URL(app.jellyfinCalls()[0].url);
  assert.equal(url.searchParams.get('SortBy'), 'DatePlayed');
  assert.equal(url.searchParams.get('SortOrder'), 'Descending');
  assert.equal(url.searchParams.get('Filters'), 'IsPlayed');
  assert.match(app.run(`$('libraryBody').innerHTML`), /data-track="x1"/);
});

test('album and artist sheets show the Jellyfin bio as plain text', async () => {
  const app = loadApp();
  app.respondWith('/Items/al1', { Name: 'Album', Overview: '<p>First &amp; best.</p><p>Second<br>line</p>' });
  await app.run(`openAlbum('al1', true)`);
  assert.equal(app.run(`$('sheetBio').textContent`), 'First & best.\n\nSecond\nline');
  assert.equal(app.run(`$('sheetBio').classList.contains('hidden')`), false);
  app.respondWith('/Items/ar1', { Name: 'Artist' });
  await app.run(`openArtist('ar1', true)`);
  assert.equal(app.run(`$('sheetBio').classList.contains('hidden')`), true);
});

test('artist details show tagged Jellyfin logo and banner with a readable name and primary art', async () => {
  const app = loadApp();
  app.respondWith('/Items/fb', {
    Id: 'fb', Name: 'The Example Band',
    ImageTags: { Primary: 'portrait', Logo: 'logo&v=2', Banner: 'banner' },
    BackdropImageTags: ['wide1', 'wide2'],
  });
  await app.run(`openArtist('fb', true)`);
  assert.equal(app.run(`$('sheetTitle').textContent`), 'The Example Band');
  assert.equal(app.run(`$('sheetArt').src`), 'http://jf/Items/fb/Images/Primary?tag=portrait&maxHeight=200&api_key=t');
  assert.equal(app.run(`$('sheetLogo').src`), 'http://jf/Items/fb/Images/Logo?tag=logo%26v%3D2&maxHeight=96&api_key=t');
  assert.equal(app.run(`$('sheetBanner').src`), 'http://jf/Items/fb/Images/Banner?tag=banner&maxWidth=1440&api_key=t');
  assert.equal(app.run(`$('sheetLogo').classList.contains('hidden') || $('sheetBanner').classList.contains('hidden')`), false);

  app.run(`$('sheetLogo').onerror(); $('sheetBanner').onerror();`);
  assert.equal(app.run(`$('sheetLogo').classList.contains('hidden')`), true);
  assert.equal(app.run(`$('sheetTitle').textContent`), 'The Example Band');
  assert.equal(app.run(`$('sheetBanner').src`), 'http://jf/Items/fb/Images/Backdrop/0?tag=wide1&maxWidth=1440&api_key=t');
  app.run(`$('sheetBanner').onerror()`);
  assert.equal(app.run(`$('sheetBanner').classList.contains('hidden')`), true);
  assert.equal(app.run(`$('sheetBanner').src`), undefined);
});

test('artist details use a backdrop if no banner is tagged and clear art when switching details', async () => {
  const app = loadApp();
  app.respondWith('/Items/fb', {
    Id: 'fb', Name: 'With Artwork', ImageTags: { Logo: 'logo' }, BackdropImageTags: ['wide'],
  });
  app.respondWith('/Items/plain', { Id: 'plain', Name: 'Without Artwork' });
  app.respondWith('/Items/record', {
    Id: 'record', Name: 'Record', ImageTags: { Primary: 'cover', Logo: 'unused', Banner: 'unused' },
  });
  const assertExtraArtHidden = () => {
    for (const id of ['sheetLogo', 'sheetBanner']) {
      assert.equal(app.run(`$('${id}').classList.contains('hidden')`), true);
      assert.equal(app.run(`$('${id}').src`), undefined);
    }
  };

  await app.run(`openArtist('fb', true)`);
  assert.match(app.run(`$('sheetBanner').src`), /Images\/Backdrop\/0\?tag=wide&/);
  app.run(`$('detailBody').scrollTop = 100`);
  await app.run(`openArtist('plain', true)`);
  assertExtraArtHidden();
  assert.equal(app.run(`$('sheetTitle').textContent`), 'Without Artwork');
  assert.equal(app.run(`$('detailBody').scrollTop`), 0);

  await app.run(`openArtist('fb', true)`);
  await app.run(`openAlbum('record', true)`);
  assertExtraArtHidden();
  assert.match(app.run(`$('sheetArt').src`), /Items\/record\/Images\/Primary\?tag=cover&/);
});

test('a slow artist request does not replace the album opened afterward', async () => {
  const artistResponse = deferred();
  const app = loadApp(({ url }) => url.endsWith('/Items/slow') ? artistResponse.promise : null);
  app.respondWith('/Items/record', { Id: 'record', Name: 'Record' });
  const pendingArtist = app.run(`openArtist('slow', true)`);
  await app.run(`openAlbum('record', true)`);
  artistResponse.resolve({
    ok: true,
    json: async () => ({ Id: 'slow', Name: 'Slow Artist', ImageTags: { Banner: 'banner' } }),
  });
  await pendingArtist;
  assert.equal(app.run(`$('sheetTitle').textContent`), 'Record');
  assert.equal(app.run(`$('sheetBanner').src`), undefined);
});

test('Home Assistant volume card renders from mirror state and sends volume control actions', async () => {
  const app = loadApp();
  app.respondWith('/api/aura/state', {
    deviceName: 'Living Room TV',
    queue: [],
    queueIndex: 0,
    volume: {
      enabled: true,
      available: true,
      connected: true,
      entityId: 'media_player.aura_dummy_avr',
      name: 'Aura Dummy AVR',
      level: 0.42,
      muted: false,
      supportsSet: true,
      supportsStep: true,
      supportsMute: true,
    },
  });

  await app.run(`pollMirror()`);
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), false);
  assert.equal(app.run(`$('volName').textContent`), 'Aura Dummy AVR');
  assert.equal(app.run(`$('volValue').textContent`), '42%');
  assert.equal(app.run(`$('volSlider').value`), '42');
  assert.equal(app.run(`$('volSlider').classList.contains('hidden')`), false);

  await app.run(`volumeStep(1)`);
  await app.run(`volumeStep(-1)`);
  await app.run(`volumeToggleMute()`);
  assert.equal(app.run(`$('volValue').textContent`), 'Muted');
  app.run(`volumeSetPercent(65, { immediate: true })`);
  // volume_set moves the level but leaves the reported mute state alone.
  assert.equal(app.run(`$('volValue').textContent`), 'Muted');
  assert.equal(app.run(`$('volSlider').value`), '65');

  const controls = app.calls
    .filter(c => c.url.endsWith('/api/aura/control'))
    .map(c => JSON.parse(c.body));
  assert.deepEqual(controls, [
    { action: 'volume_up' },
    { action: 'volume_down' },
    { action: 'volume_mute' },
    { action: 'volume_set', level: 0.65 },
  ]);
});

test('step-only Home Assistant volume hides slider while disabled or non-linked targets hide the card', async () => {
  const app = loadApp();
  const stepVolume = receiverVolume({
    entityId: 'media_player.step_tv', name: 'Step TV', level: null,
    supportsSet: false, supportsMute: false,
  });
  app.respondWith('/api/aura/state', mirrorState(stepVolume));

  await app.run(`pollMirror()`);
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), false);
  assert.equal(app.run(`$('volSlider').classList.contains('hidden')`), true);
  assert.equal(app.run(`$('btnVolMute').classList.contains('hidden')`), true);
  assert.equal(app.run(`$('btnVolUp').disabled`), false);

  // Switching to a Cast target hides the linked TV's volume card.
  app.run(`state.target = { kind: 'cast', name: 'Speaker' }; renderVolume();`);
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), true);

  // Disabled HA volume also hides the card on the linked TV.
  app.select('aura:s1');
  app.respondWith('/api/aura/state', mirrorState(stepVolume));
  await app.run(`pollMirror()`);
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), false);

  app.respondWith('/api/aura/state', mirrorState({ enabled: false }));
  await app.run(`pollMirror()`);
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), true);
});

test('switching to an idle unlinked TV or Cast target hides the receiver volume card', async () => {
  const app = loadApp();
  app.select('aura:s1');
  app.respondWith('/api/aura/state', {
    deviceName: 'Living Room TV',
    queue: [],
    queueIndex: 0,
    volume: {
      enabled: true,
      available: true,
      entityId: 'media_player.avr',
      name: 'Living Room AVR',
      level: 0.5,
      muted: false,
      supportsSet: true,
      supportsStep: true,
      supportsMute: true,
    },
  });
  await app.run(`pollMirror()`);
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), false);

  // Switching to an idle unlinked TV clears and hides the card, and idle renderNowPlaying keeps it hidden.
  app.run(`selectTarget('aura:s2')`);
  assert.equal(app.run(`state.volume`), null);
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), true);
  app.run(`state.np = null; renderNowPlaying()`);
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), true);

  // Switching back to the linked TV restores it on mirror poll.
  app.run(`selectTarget('aura:s1')`);
  await app.run(`pollMirror()`);
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), false);

  // Even if state.volume is still populated, idle renderNowPlaying hides the card on an idle Cast target.
  app.run(`state.castTargets = [{ kind: 'cast', key: 'cast:Kitchen', label: 'Kitchen' }]; state.target = state.castTargets[0]; state.np = null; renderNowPlaying()`);
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), true);
});

test('pollMirror keeps optimistic volume while dragging or a debounce timer is pending', async () => {
  const app = loadApp();
  app.select('aura:s1');
  app.respondWith('/api/aura/state', mirrorState(receiverVolume({ level: 0.42 })));
  await app.run('pollMirror()');
  assert.equal(app.run(`$('volValue').textContent`), '42%');

  // Dragging: the slider follows the finger and the poll must not yank it back.
  app.run(`state.volDragging = true; $('volSlider').value = '70'; volumeSetPercent(70)`);
  assert.notEqual(app.run('state.volTimer'), null);
  await app.run('pollMirror()');
  assert.equal(app.run('state.volume.level'), 0.7);
  assert.equal(app.run(`$('volValue').textContent`), '70%');
  assert.equal(app.run(`$('volSlider').value`), '70');

  // Released, but the debounce timer is still pending.
  app.run(`state.volDragging = false; volumeSetPercent(64)`);
  await app.run('pollMirror()');
  assert.equal(app.run('state.volume.level'), 0.64);
  assert.equal(app.run(`$('volValue').textContent`), '64%');
  assert.equal(app.run(`$('volSlider').value`), '64');

  // Once the hold is gone, the next snapshot is authoritative again.
  app.run(`state.volTimer = null; state.volDragging = false; state.volPendingUntil = 0`);
  await app.run('pollMirror()');
  assert.equal(app.run('state.volume.level'), 0.42);
  assert.equal(app.run(`$('volValue').textContent`), '42%');
});

test('a 401 pairing loss hides the volume card and cancels pending volume state', async () => {
  let pairLost = false;
  const app = timerApp(({ url }) => {
    if (pairLost && url.includes('/api/aura/state')) {
      return { ok: false, status: 401, text: async () => 'pairing required' };
    }
    return null;
  });
  app.select('aura:s1');
  app.respondWith('/api/aura/state', mirrorState(receiverVolume()));
  await app.run('pollMirror()');
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), false);

  app.run(`state.volDragging = true; volumeSetPercent(80)`);
  const timer = app.run('state.volTimer');
  assert.ok(app.timers.has(timer));

  pairLost = true;
  await app.run('pollMirror()');
  assert.equal(app.run('state.unpaired'), true);
  assert.equal(app.run('state.volume'), null);
  assert.equal(app.run('state.volTimer'), null);
  assert.equal(app.run('state.volDragging'), false);
  assert.equal(app.run('state.volPendingUntil'), 0);
  assert.equal(app.timers.has(timer), false);
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), true);
});

test('a failed volume control shows an error and rolls back optimistic mute', async () => {
  const app = loadApp();
  app.select('aura:s1');
  app.respondWith('/api/aura/state', mirrorState(receiverVolume({ muted: false })));
  await app.run('pollMirror()');
  assert.equal(app.run(`$('volValue').textContent`), '42%');
  app.failControl();
  const stateCallsBefore = app.calls.filter(c => c.url.includes('/api/aura/state')).length;

  await app.run('volumeToggleMute()');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.run(`$('toast').textContent`), 'Volume control failed');
  assert.equal(app.run('state.volume.muted'), false);
  assert.equal(app.run(`$('volValue').textContent`), '42%');
  assert.equal(app.run(`$('btnVolMute').classList.contains('on')`), false);
  assert.equal(app.run(`$('btnVolMute').getAttribute('aria-pressed')`), 'false');
  assert.ok(app.calls.filter(c => c.url.includes('/api/aura/state')).length > stateCallsBefore);
});

test('failed volume step and slider set report errors and restore the prior level', async () => {
  const app = loadApp();
  app.select('aura:s1');
  app.respondWith('/api/aura/state', mirrorState(receiverVolume({ level: 0.42 })));
  await app.run('pollMirror()');
  app.failControl();

  await app.run('volumeStep(1)');
  assert.equal(app.run(`$('toast').textContent`), 'Volume control failed');
  assert.equal(app.run('state.volume.level'), 0.42);

  app.run(`$('toast').textContent = ''`);
  app.run('volumeSetPercent(80, { immediate: true })');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.run(`$('toast').textContent`), 'Volume control failed');
  assert.equal(app.run('state.volume.level'), 0.42);
  assert.equal(app.run(`$('volValue').textContent`), '42%');
  assert.equal(app.run(`$('volSlider').value`), '42');
});

test('mute button label and pressed state follow the reported mute state', async () => {
  const app = loadApp();
  app.select('aura:s1');
  app.respondWith('/api/aura/state', mirrorState(receiverVolume({ muted: false })));
  await app.run('pollMirror()');
  const check = (label, pressed) => {
    assert.equal(app.run(`$('btnVolMute').title`), label);
    assert.equal(app.run(`$('btnVolMute').getAttribute('aria-label')`), label);
    assert.equal(app.run(`$('btnVolMute').getAttribute('aria-pressed')`), pressed);
  };
  check('Mute', 'false');

  app.respondWith('/api/aura/state', mirrorState(receiverVolume({ muted: true })));
  await app.run('pollMirror()');
  check('Unmute', 'true');
});

test('changing volume does not optimistically unmute', async () => {
  const app = loadApp();
  app.select('aura:s1');
  app.respondWith('/api/aura/state', mirrorState(receiverVolume({ muted: true, level: 0.42 })));
  await app.run('pollMirror()');
  assert.equal(app.run(`$('volValue').textContent`), 'Muted');

  app.run('volumeSetPercent(65, { immediate: true })');
  assert.equal(app.run('state.volume.muted'), true);
  assert.equal(app.run('state.volume.level'), 0.65);
  assert.equal(app.run(`$('volValue').textContent`), 'Muted');
  assert.equal(app.run(`$('btnVolMute').classList.contains('on')`), true);
  assert.equal(app.run(`$('volSlider').value`), '65');
  const controls = app.calls
    .filter(c => c.url.endsWith('/api/aura/control'))
    .map(c => JSON.parse(c.body));
  assert.deepEqual(controls, [{ action: 'volume_set', level: 0.65 }]);
});

test('selectTarget cancels a pending volume debounce timer', async () => {
  const app = timerApp();
  app.select('aura:s1');
  app.respondWith('/api/aura/state', mirrorState(receiverVolume()));
  await app.run('pollMirror()');
  app.run(`state.volDragging = true; volumeSetPercent(50)`);
  const timer = app.run('state.volTimer');
  assert.ok(app.timers.has(timer));

  app.run(`selectTarget('aura:s1')`);
  assert.equal(app.run('state.volTimer'), null);
  assert.equal(app.run('state.volDragging'), false);
  assert.equal(app.run('state.volume'), null);
  assert.equal(app.timers.has(timer), false);
});

test('logout cancels a pending volume debounce timer', async () => {
  const app = timerApp();
  app.select('aura:s1');
  app.respondWith('/api/aura/state', mirrorState(receiverVolume()));
  await app.run('pollMirror()');
  app.run(`state.volDragging = true; volumeSetPercent(50)`);
  const timer = app.run('state.volTimer');
  assert.ok(app.timers.has(timer));

  await app.run('logout()');
  assert.equal(app.run('state.volTimer'), null);
  assert.equal(app.run('state.volDragging'), false);
  assert.equal(app.run('state.volume'), null);
  assert.equal(app.timers.has(timer), false);
  assert.equal(app.run(`$('volumeCard').classList.contains('hidden')`), true);
});

test('volumeToggleMute cancels a pending volume debounce timer without freezing future polls', async () => {
  const app = timerApp();
  app.select('aura:s1');
  app.respondWith('/api/aura/state', mirrorState(receiverVolume({ level: 0.42, muted: false })));
  await app.run('pollMirror()');

  app.run('volumeSetPercent(60)');
  const timer = app.run('state.volTimer');
  assert.ok(app.timers.has(timer));

  await app.run('volumeToggleMute()');
  assert.equal(app.run('state.volTimer'), null);
  assert.equal(app.timers.has(timer), false);

  app.run('state.volPendingUntil = 0');
  app.respondWith('/api/aura/state', mirrorState(receiverVolume({ level: 0.77, muted: true })));
  await app.run('pollMirror()');
  assert.equal(app.run('state.volume.level'), 0.77);
  assert.equal(app.run('state.volume.muted'), true);
  assert.equal(app.run(`$('volValue').textContent`), 'Muted');
});

test('volumeStep does not hold the stale level against the post-step poll', async () => {
  const app = loadApp();
  app.select('aura:s1');
  app.respondWith('/api/aura/state', mirrorState(receiverVolume({ level: 0.42 })));
  await app.run('pollMirror()');

  await app.run('volumeStep(1)');
  assert.equal(app.run('state.volPendingUntil'), 0);

  app.respondWith('/api/aura/state', mirrorState(receiverVolume({ level: 0.45 })));
  await app.run('pollMirror()');
  assert.equal(app.run('state.volume.level'), 0.45);
  assert.equal(app.run(`$('volValue').textContent`), '45%');
  assert.equal(app.run(`$('volSlider').value`), '45');
});

test('a superseded failed volume request does not show a stale error toast', async () => {
  const app = loadApp();
  app.select('aura:s1');
  app.respondWith('/api/aura/state', mirrorState(receiverVolume({ level: 0.42 })));
  await app.run('pollMirror()');

  const staleSeq = app.run('state.volSeq');
  app.run('state.volSeq++');
  app.run(`$('toast').textContent = ''`);
  app.run(`volumeControlFailed(${staleSeq}, { enabled: true, level: 0.1 })`);
  assert.equal(app.run(`$('toast').textContent`), '');
  assert.equal(app.run('state.volume.level'), 0.42);
});
