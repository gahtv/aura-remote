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
  return {
    classList: {
      add: c => classes.add(c), remove: c => classes.delete(c),
      toggle: (c, on) => ((on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c)),
      contains: c => classes.has(c),
    },
    addEventListener() {}, setAttribute() {}, scrollIntoView() {},
    removeAttribute(name) { delete this[name]; },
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
  const listeners = {};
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
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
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
    state.server = 'http://jf'; state.token = 't'; state.userId = 'u'; state.bridgeReady = true;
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
    // Sends a click on `target` to the page's document-level handlers.
    click: target => (listeners.click || []).forEach(fn => fn({ target })),
    select: key => { run(`state.target = state.sessions.find(s => s.key === '${key}'); state.np = { duration: 200 };`); calls.length = 0; },
    bridgeCalls: () => calls.filter(c => c.url.startsWith('http://bridge/api/aura/')),
    jellyfinCalls: () => calls.filter(c => c.url.startsWith('http://jf/')),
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

test('smart playlists stand between the favorites and the rest', () => {
  const app = loadApp();
  app.run(`state.smart = [{ id: 'smart:a', name: 'A' }];
    renderPlaylistGrid([{ Id: 'f', Name: 'F', UserData: { IsFavorite: true } }, { Id: 'o', Name: 'O' }])`);
  const html = app.run(`$('libraryBody').innerHTML`);
  assert.deepEqual([...html.matchAll(/data-playlist="([^"]+)"/g)].map(m => m[1]), ['f', 'smart:a', 'o']);
});

// The button a test can click: built from the markup the page rendered, so a
// missing or renamed attribute fails here rather than passing on a stub.
function renderedButton(html, attribute) {
  const markup = html.match(new RegExp(`<button[^>]*\\s${attribute}(?=[\\s>])[^>]*>([\\s\\S]*?)</button>`));
  assert.ok(markup, `no ${attribute} button in ${html}`);
  const button = {
    disabled: false,
    title: markup[0].match(/title="([^"]*)"/)?.[1] ?? '',
    innerHTML: markup[1],
    dataset: {},
    closest: selector => (selector === `[${attribute}]` ? button : null),
  };
  return button;
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(done => setImmediate(done)); };

// The markup of one playlist card, up to the next card.
const playlistCard = (html, id) => html.match(new RegExp(`data-playlist="${id}">(?:(?!data-playlist=)[\\s\\S])*`))?.[0] ?? '';

const playlistJson = items => ({ ok: true, status: 200, json: async () => ({ Items: items }), text: async () => '' });

test('favorite playlists come first, then the rest by name, also after one is un-marked', async () => {
  // As Jellyfin 10.11 stores them: Rock was a favorite and was un-marked
  // (IsFavorite false saved), Ambient was never touched (no saved flag).
  const jazz = { Id: 'jazz', Name: 'Jazz', UserData: { IsFavorite: true } };
  const rock = { Id: 'rock', Name: 'Rock', UserData: { IsFavorite: false } };
  const ambient = { Id: 'ambient', Name: 'Ambient', UserData: {} };
  const app = loadApp(({ url }) => (url.includes('IncludeItemTypes=Playlist')
    ? playlistJson(url.includes('Filters=IsFavorite') ? [jazz] : [ambient, jazz, rock])
    : null), { lib: 'playlists' });
  await app.run(`loadLibrary()`);

  const order = [...app.run(`$('libraryBody').innerHTML`).matchAll(/data-playlist="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(order, ['jazz', 'ambient', 'rock']);
  const grid = app.run(`$('libraryBody').innerHTML`);
  assert.match(playlistCard(grid, 'jazz'), /class="fav"/);
  for (const id of ['ambient', 'rock']) {
    assert.ok(playlistCard(grid, id), id);
    assert.doesNotMatch(playlistCard(grid, id), /class="fav"/, id);
  }
  const requests = app.jellyfinCalls().map(c => new URL(c.url).searchParams);
  assert.equal(requests.length, 2);
  for (const params of requests) {
    assert.equal(params.get('SortBy'), 'SortName');
    assert.equal(params.get('SortOrder'), null);
  }
  assert.deepEqual(requests.map(params => params.get('Filters')).sort(), ['IsFavorite', null].sort());
});

test('the favorites-first list keeps the 200-playlist limit', async () => {
  const all = Array.from({ length: 200 }, (_, i) => ({ Id: `p${String(i).padStart(3, '0')}`, Name: `P${i}` }));
  const zed = { Id: 'zed', Name: 'Zed', UserData: { IsFavorite: true } };
  const app = loadApp(({ url }) => (url.includes('IncludeItemTypes=Playlist')
    ? playlistJson(url.includes('Filters=IsFavorite') ? [zed] : all)
    : null), { lib: 'playlists' });
  await app.run(`loadLibrary()`);
  const order = [...app.run(`$('libraryBody').innerHTML`).matchAll(/data-playlist="([^"]+)"/g)].map(m => m[1]);
  assert.equal(order.length, 200);
  assert.deepEqual(order.slice(0, 2), ['zed', 'p000']);
  assert.equal(order.at(-1), 'p198');
});

test('a library load that finishes late cannot replace a newer one', async () => {
  for (const answer of [playlistJson([{ Id: 'old', Name: 'Old' }]), Promise.reject(new TypeError('Failed to fetch'))]) {
    answer.catch?.(() => {});
    const first = deferred();
    let calls = 0;
    const app = loadApp(({ url }) => (url.includes('IncludeItemTypes=MusicAlbum')
      ? (++calls === 1 ? first.promise : playlistJson([{ Id: 'new', Name: 'New' }]))
      : null), { lib: 'albums' });
    const stale = app.run(`loadLibrary()`);
    await app.run(`loadLibrary()`);
    first.resolve(answer);
    await stale;
    const html = app.run(`$('libraryBody').innerHTML`);
    assert.match(html, /data-album="new"/);
    assert.doesNotMatch(html, /data-album="old"|Library unavailable/);
  }
});

test('the Playlists tab says the library is unavailable when either request fails', async () => {
  for (const failing of ['Filters=IsFavorite', 'all']) {
    for (const failure of [
      () => ({ ok: false, status: 500, json: async () => ({}), text: async () => '' }),
      () => { throw new TypeError('Failed to fetch'); },
    ]) {
      const app = loadApp(({ url }) => {
        if (!url.includes('IncludeItemTypes=Playlist')) return null;
        const favorites = url.includes('Filters=IsFavorite');
        if ((failing === 'all') !== favorites) return failure();
        return playlistJson([{ Id: 'p1', Name: 'Mix', UserData: { IsFavorite: true } }]);
      }, { lib: 'playlists' });
      await app.run(`loadLibrary()`);
      assert.equal(app.run(`$('libraryBody').innerHTML`), '<div class="muted small">Library unavailable.</div>', failing);
    }
  }
});

test('the heart in the playlist sheet marks and unmarks the playlist', async () => {
  let pending = null;
  const app = loadApp(({ url }) => (url.includes('/FavoriteItems/p1') && pending ? pending.promise : null), { lib: 'albums' });
  app.respondWith('/Playlists/p1/Items', { Items: [] });
  app.respondWith('/Items/p1', { Id: 'p1', Name: 'Mix', Type: 'Playlist', UserData: { IsFavorite: false } });
  await app.run(`openPlaylist('p1')`);
  const heart = renderedButton(app.run(`$('sheetActions').innerHTML`), 'data-favorite');
  assert.equal(heart.title, 'Add to favorites');
  assert.match(heart.innerHTML, /Add to favorites/);

  pending = deferred();
  app.click(heart);
  assert.equal(heart.disabled, true);
  app.click(heart);   // a second tap while the first is on its way is ignored
  pending.resolve({ ok: true, status: 200, json: async () => ({ IsFavorite: true }), text: async () => '' });
  pending = null;
  await settle();
  assert.equal(heart.disabled, false);
  assert.equal(heart.title, 'Remove from favorites');
  assert.match(heart.innerHTML, /class="ic fav"[\s\S]*Remove from favorites/);

  app.click(heart);
  await settle();
  assert.equal(heart.title, 'Add to favorites');
  assert.match(heart.innerHTML, /Add to favorites/);
  assert.deepEqual(app.jellyfinCalls().filter(c => c.url.includes('/FavoriteItems/p1')).map(c => c.method), ['POST', 'DELETE']);

  // A smart playlist borrows the id of its cover; it must not be marked.
  app.run(`renderPlaylistSheet({ Id: 'cover', Name: 'Smart' }, [])`);
  assert.doesNotMatch(app.run(`$('sheetActions').innerHTML`), /data-favorite/);
});

test('a failed favorite change says so and leaves the heart usable', async () => {
  for (const failure of [
    () => { throw new TypeError('Failed to fetch'); },
    () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '' }),
    () => ({ ok: false, status: 500, json: async () => ({}), text: async () => '' }),
  ]) {
    const app = loadApp(({ url }) => (url.includes('/FavoriteItems/') ? failure() : null), { lib: 'playlists' });
    app.respondWith('/Playlists/p1/Items', { Items: [] });
    app.respondWith('/Items/p1', { Id: 'p1', Name: 'Mix', Type: 'Playlist', UserData: { IsFavorite: false } });
    await app.run(`openPlaylist('p1')`);
    const heart = renderedButton(app.run(`$('sheetActions').innerHTML`), 'data-favorite');
    const before = heart.innerHTML;
    app.run(`$('libraryBody').innerHTML = 'unchanged'`);
    app.click(heart);
    await settle();
    assert.equal(app.run(`$('toast').textContent`), "Couldn't change the favorite");
    assert.equal(heart.disabled, false);
    assert.equal(heart.innerHTML, before);
    assert.equal(heart.title, 'Add to favorites');
    assert.equal(app.run(`state.sheetPlaylist.UserData.IsFavorite`), false);
    assert.equal(app.run(`$('libraryBody').innerHTML`), 'unchanged');
  }
});

test('marking a playlist from a search result redraws the result behind the sheet', async () => {
  let favorite = false;
  const app = loadApp(({ url, method }) => {
    if (url.includes('/FavoriteItems/p1')) { favorite = method === 'POST'; return null; }
    if (url.includes('searchTerm=')) return playlistJson([{ Id: 'p1', Name: 'Mix', Type: 'Playlist', UserData: { IsFavorite: favorite } }]);
    return null;
  }, { lib: 'albums' });
  app.respondWith('/Playlists/p1/Items', { Items: [] });
  app.respondWith('/Items/p1', { Id: 'p1', Name: 'Mix', Type: 'Playlist', UserData: { IsFavorite: false } });
  app.run(`$('search').value = 'mix'`);
  await app.run(`loadLibrary()`);
  assert.doesNotMatch(app.run(`$('libraryBody').innerHTML`), /class="fav"/);

  await app.run(`openPlaylist('p1')`);
  app.click(renderedButton(app.run(`$('sheetActions').innerHTML`), 'data-favorite'));
  await settle();
  assert.match(playlistCard(app.run(`$('libraryBody').innerHTML`), 'p1'), /class="fav"/);
  const search = app.jellyfinCalls().filter(c => c.url.includes('searchTerm='));
  assert.equal(search.length, 2);
  assert.equal(new URL(search[1].url).searchParams.get('searchTerm'), 'mix');
});

test('the heart forgets its playlist when the sheet closes or shows something else', async () => {
  const app = loadApp();
  assert.equal(app.run(`state.sheetPlaylist`), null);
  const playlist = `{ Id: 'p1', Name: 'Mix', Type: 'Playlist' }`;
  app.run(`renderPlaylistSheet(${playlist}, [])`);
  app.run(`closeSheet('detailSheet')`);
  assert.equal(app.run(`state.sheetPlaylist`), null);
  for (const open of [`openAlbum('a1')`, `openArtist('r1')`]) {
    app.run(`renderPlaylistSheet(${playlist}, [])`);
    await app.run(open);
    assert.equal(app.run(`state.sheetPlaylist`), null, open);
  }
});

test('sign-out closes the playlist sheet and forgets its playlist', async () => {
  const app = loadApp();
  app.run(`renderPlaylistSheet({ Id: 'p1', Name: 'Mix', Type: 'Playlist' }, [])`);
  assert.equal(app.run(`$('detailSheet').classList.contains('hidden')`), false);
  await app.run('logout()');
  assert.equal(app.run(`$('detailSheet').classList.contains('hidden')`), true);
  assert.equal(app.run(`state.sheetPlaylist`), null);
});

test('a favorite change answered after sign-out shows no toast and reloads nothing', async () => {
  for (const answer of [
    { ok: true, status: 200, json: async () => ({ IsFavorite: true }), text: async () => '' },
    { ok: false, status: 500, json: async () => ({}), text: async () => '' },
  ]) {
    let pending = null;
    const app = loadApp(({ url }) => (url.includes('/FavoriteItems/p1') ? (pending = deferred()).promise : null),
      { lib: 'playlists' });
    app.respondWith('/Playlists/p1/Items', { Items: [] });
    app.respondWith('/Items/p1', { Id: 'p1', Name: 'Mix', Type: 'Playlist', UserData: { IsFavorite: false } });
    await app.run(`openPlaylist('p1')`);
    app.click(renderedButton(app.run(`$('sheetActions').innerHTML`), 'data-favorite'));
    await app.run('logout()');
    app.calls.length = 0;
    app.run(`$('toast').textContent = ''`);
    pending.resolve(answer);
    await settle();
    assert.equal(app.run(`$('toast').textContent`), '');
    assert.deepEqual(app.calls, []);
  }
});

test('a translation with quotes cannot break the heart\'s markup', async () => {
  const app = loadApp();
  app.run(`tr = text => text === 'Add to favorites' ? 'Ajouter aux "favoris" <3' : text`);
  app.run(`renderPlaylistSheet({ Id: 'p1', Name: 'Mix', Type: 'Playlist' }, [])`);
  const heart = renderedButton(app.run(`$('sheetActions').innerHTML`), 'data-favorite');
  assert.equal(heart.title, 'Ajouter aux &quot;favoris&quot; &lt;3');
  assert.match(heart.innerHTML, /<span class="sr-only">Ajouter aux &quot;favoris&quot; &lt;3<\/span>/);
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

test('smart playlists of the linked TV lead the Playlists tab and play what the sheet lists', async () => {
  const app = loadApp(() => null, { lib: 'playlists' });
  app.select('aura:s1');
  const cover = n => ({ itemId: `c${n}`, tag: `t${n}` });
  app.respondWith('/api/aura/smart-playlists?id=', { id: 'smart:fav', name: 'Fav', tracks: [
    { id: 'b', title: 'B', artist: 'Bee' }, { id: 'a', title: 'A', artist: 'Ay' }] });
  app.respondWith('/api/aura/smart-playlists', { playlists: [
    { id: 'smart:fav', name: 'Fav', covers: [1, 2, 3, 4].map(cover) }, { id: 'smart:new', name: 'New', covers: [] }] });
  await app.run(`loadLibrary()`);
  const html = app.run(`$('libraryBody').innerHTML`);
  assert.deepEqual([...html.matchAll(/data-playlist="([^"]+)"/g)].map(m => m[1]), ['smart:fav', 'smart:new', 'x1', 'x2']);
  assert.equal(html.match(/class="mosaic"/g).length, 1);
  await app.run(`openPlaylist('smart:fav')`);
  assert.match(app.run(`$('sheetList').innerHTML`), /Bee/);
  assert.ok(!app.jellyfinCalls().some(c => c.url.includes('smart')));
  await app.run(`playSheet(1)`);
  assert.deepEqual(sentTo(app), { ids: ['b', 'a'], start: 1 });
});

test('another TV, or an Aura that does not answer, leaves only the server playlists', async () => {
  const other = loadApp(() => null, { lib: 'playlists' });
  other.select('aura:s2');
  await other.run(`loadLibrary()`);
  assert.ok(!other.calls.some(c => c.url.includes('smart-playlists')));

  const down = loadApp(call => { if (call.url.includes('smart-playlists')) throw new Error('down'); return null; }, { lib: 'playlists' });
  down.select('aura:s1');
  await down.run(`loadLibrary()`);
  assert.match(down.run(`$('libraryBody').innerHTML`), /data-playlist="x1"/);
  await down.run(`openAlbum('smart:fav', true)`);
  assert.equal(down.run(`state.detailRequest`), null);
  assert.match(down.run(`$('toast').textContent`), /can't open/);
});

test('switching TVs drops the linked TV\'s smart playlists, and switching back brings them', async () => {
  const app = loadApp(() => null, { lib: 'playlists' });
  app.respondWith('/api/aura/smart-playlists', { playlists: [{ id: 'smart:fav', name: 'Fav', covers: [] }] });
  app.select('aura:s1');
  await app.run(`loadLibrary()`);
  const shown = () => [...app.run(`$('libraryBody').innerHTML`).matchAll(/data-playlist="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(shown(), ['smart:fav', 'x1', 'x2']);
  const settle = () => new Promise(done => setImmediate(done));

  app.run(`selectTarget('aura:s2')`);
  await settle();
  assert.equal(app.run(`state.smart.length`), 0);
  assert.deepEqual(shown(), ['x1', 'x2']);
  await app.run(`openPlaylist('smart:fav')`);
  assert.match(app.run(`$('toast').textContent`), /can't open/);
  assert.ok(!app.calls.some(c => c.url.includes('smart-playlists?id=')));

  app.run(`selectTarget('aura:s1')`);
  await settle();
  assert.deepEqual(shown(), ['smart:fav', 'x1', 'x2']);
});

test('a TV recognized as the linked one only later brings its smart playlists, without picking it again', async () => {
  const app = loadApp(() => null, { lib: 'playlists' });
  app.respondWith('/api/aura/smart-playlists', { playlists: [{ id: 'smart:fav', name: 'Fav', covers: [] }] });
  app.respondWith('/api/targets', { targets: [] });
  // Jellyfin behind NAT: until it reports this browser's address, the TV's looks like another TV's.
  const tv = { Id: 's1', Client: 'Aura', SupportsRemoteControl: true, DeviceId: 'tv', DeviceName: 'Living Room TV', RemoteEndPoint: '172.28.0.1' };
  const own = { Id: 'me', Client: 'Aura Remote', DeviceId: app.run(`state.deviceId`), RemoteEndPoint: null };
  app.respondWith('/Sessions', [tv, own]);
  await app.run(`refreshTargets()`);
  await app.run(`loadLibrary()`);
  const shown = () => [...app.run(`$('libraryBody').innerHTML`).matchAll(/data-playlist="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(shown(), ['x1', 'x2']);
  const settle = () => new Promise(done => setImmediate(done));

  own.RemoteEndPoint = '172.28.0.1';
  await app.run(`refreshTargets()`);
  await settle();
  assert.equal(app.run(`state.target.key`), 'aura:s1');
  assert.deepEqual(shown(), ['smart:fav', 'x1', 'x2']);

  // The same, when it is the mirror link that names the TV.
  const named = loadApp(() => null, { lib: 'playlists' });
  named.respondWith('/api/aura/smart-playlists', { playlists: [{ id: 'smart:fav', name: 'Fav', covers: [] }] });
  named.run(`state.link = { address: '127.0.0.1:8099', deviceName: '', loaded: true }`);
  named.select('aura:s1');
  await named.run(`loadLibrary()`);
  assert.ok(!named.calls.some(c => c.url.includes('smart-playlists')));
  await named.run(`pollMirror()`);
  await settle();
  assert.match(named.run(`$('libraryBody').innerHTML`), /data-playlist="smart:fav"/);
});

test('a playlist grid loaded before pairing gets the smart playlists once the TV allows the remote', async () => {
  let paired = false;
  const app = loadApp(call => {
    if (call.url.endsWith('/api/aura/pair')) {
      paired = true;
      return { ok: true, status: 200, json: async () => ({ paired: true, device: 'Living Room TV' }), text: async () => '' };
    }
    if (call.url.includes('smart-playlists') && !paired) return { ok: false, status: 401, json: async () => ({}), text: async () => '' };
    return null;
  }, { lib: 'playlists' });
  app.respondWith('/api/aura/smart-playlists', { playlists: [{ id: 'smart:fav', name: 'Fav', covers: [] }] });
  app.select('aura:s1');
  await app.run(`loadLibrary()`);
  assert.doesNotMatch(app.run(`$('libraryBody').innerHTML`), /smart:fav/);
  await app.run(`pairWithTv()`);
  await new Promise(done => setImmediate(done));
  assert.match(app.run(`$('libraryBody').innerHTML`), /data-playlist="smart:fav"/);

  // Another TV gains nothing from the pairing: no request for the linked TV's playlists.
  const other = loadApp(() => null, { lib: 'playlists' });
  other.select('aura:s2');
  await other.run(`loadLibrary()`);
  await other.run(`pairWithTv()`);
  await new Promise(done => setImmediate(done));
  assert.ok(!other.calls.some(c => c.url.includes('smart-playlists')));
});

test('a library load overtaken by a newer one, or by a target switch, is dropped', async () => {
  const gate = deferred();
  const app = loadApp(call => (call.url.includes('smart-playlists') ? gate.promise : null), { lib: 'playlists' });
  app.run(`state.target = null`);
  const first = app.run(`loadLibrary()`);
  await new Promise(done => setImmediate(done));
  app.select('aura:s2');
  gate.resolve({ ok: true, status: 200, json: async () => ({ playlists: [{ id: 'smart:fav', name: 'Fav' }] }) });
  await first;
  assert.equal(app.run(`state.smart.length`), 0);
  assert.doesNotMatch(app.run(`$('libraryBody').innerHTML`), /smart:fav/);
});

test('a grid loaded before the TV answered asks again once the TV answers the mirror link', async () => {
  let up = false;
  const app = loadApp(call => {
    if (call.url.includes('smart-playlists') && !up) return { ok: false, status: 503, json: async () => ({}), text: async () => '' };
    return null;
  }, { lib: 'playlists' });
  app.respondWith('/api/aura/smart-playlists', { playlists: [{ id: 'smart:fav', name: 'Fav', covers: [] }] });
  const shown = () => [...app.run(`$('libraryBody').innerHTML`).matchAll(/data-playlist="([^"]+)"/g)].map(m => m[1]);
  const asked = () => app.calls.filter(c => c.url.includes('smart-playlists')).length;
  const settle = () => new Promise(done => setImmediate(done));
  // No target found yet: the linked TV is the only one, but it is still waking up.
  app.run(`state.target = null`);
  await app.run(`loadLibrary()`);
  assert.deepEqual(shown(), ['x1', 'x2']);
  assert.equal(app.run(`state.smartAnswered`), false);

  // Picking the linked TV changes nothing by itself, and Jellyfin polls do not ask the TV.
  app.run(`state.target = state.sessions[0]; refreshSmartPlaylists()`);
  await settle();
  assert.equal(asked(), 1);

  up = true;
  await app.run(`pollMirror()`);
  await settle();
  assert.deepEqual(shown(), ['smart:fav', 'x1', 'x2']);
  assert.equal(asked(), 2);
  // Answered: later polls leave the grid alone.
  await app.run(`pollMirror()`);
  await settle();
  assert.equal(asked(), 2);
});

test('a TV that refuses its smart playlists is not asked again on every poll', async () => {
  const app = loadApp(call => (call.url.includes('smart-playlists')
    ? { ok: false, status: 403, json: async () => ({}), text: async () => '' } : null), { lib: 'playlists' });
  app.select('aura:s1');
  await app.run(`loadLibrary()`);
  await app.run(`pollMirror()`);
  await new Promise(done => setImmediate(done));
  assert.equal(app.calls.filter(c => c.url.includes('smart-playlists')).length, 1);
});

test('signing out forgets the smart playlists and drops a library load still on the wire', async () => {
  const gate = deferred();
  const app = loadApp(call => (call.url.includes('smart-playlists') ? gate.promise : null), { lib: 'playlists' });
  app.select('aura:s1');
  const load = app.run(`loadLibrary()`);
  await new Promise(done => setImmediate(done));
  app.run(`state.detailRequest = { screen: 'collection', id: 'smart:fav' }`);
  const before = app.run(`state.libraryRequest`);
  await app.run(`logout()`);
  gate.resolve({ ok: true, status: 200, json: async () => ({ playlists: [{ id: 'smart:fav', name: 'Fav' }] }) });
  await load;
  assert.ok(app.run(`state.libraryRequest`) > before);
  assert.equal(app.run(`state.smart.length`), 0);
  assert.equal(app.run(`state.smartLinked`), null);
  assert.equal(app.run(`state.smartAnswered`), false);
  assert.equal(app.run(`state.playlistItems`), null);
  assert.equal(app.run(`state.detailRequest`), null);
});

test('signing out closes the open sheets and forgets the tracks they listed', async () => {
  const app = loadApp();
  app.run(`state.targetsLoaded = true`);
  app.run(`openSheet('detailSheet'); openSheet('deviceSheet'); state.sheetTracks = ['a', 'b']`);
  await app.run(`logout()`);
  assert.equal(app.run(`$('detailSheet').classList.contains('hidden')`), true);
  assert.equal(app.run(`$('deviceSheet').classList.contains('hidden')`), true);
  assert.equal(app.run(`state.sheetTracks.length`), 0);
  assert.equal(app.run(`state.targetsLoaded`), false);
});

test('no bridge request leaves before the new account\'s bridge sign-in has set its cookie', async () => {
  const login = deferred();
  const app = loadApp(({ url }) => (url.endsWith('/api/session/login') ? login.promise : null), { lib: 'playlists' });
  app.select('aura:s1');
  // A sign-in after a sign-out whose bridge logout failed: the old cookie is still there.
  app.run(`state.bridgeReady = false; ensureBridgeSession()`);
  const smart = app.run(`loadSmartPlaylists()`);
  await new Promise(done => setImmediate(done));
  assert.deepEqual(app.calls.map(c => new URL(c.url).pathname), ['/api/session/login']);
  login.resolve({ ok: true, status: 200 });
  assert.equal((await smart).answered, true);
  assert.deepEqual(app.calls.map(c => new URL(c.url).pathname), ['/api/session/login', '/api/aura/smart-playlists']);

  // A sign-in the bridge refuses sends nothing on the old cookie either.
  const refused = loadApp(({ url }) => (url.endsWith('/api/session/login')
    ? { ok: false, status: 403, text: async () => 'server not allowed' } : null));
  refused.select('aura:s1');
  refused.run(`state.bridgeReady = false`);
  assert.deepEqual(JSON.parse(JSON.stringify(await refused.run(`loadSmartPlaylists()`))), { playlists: [], answered: false });
  assert.deepEqual(refused.calls.map(c => new URL(c.url).pathname), ['/api/session/login']);

  // A forced renewal (after a 401) is waited for too, though bridgeReady is still true.
  const renew = deferred();
  const renewing = loadApp(({ url }) => (url.endsWith('/api/session/login') ? renew.promise : null));
  renewing.run(`ensureBridgeSession(true)`);
  const waiting = renewing.run(`bridgeFetch('/api/aura/state')`);
  await new Promise(done => setImmediate(done));
  assert.deepEqual(renewing.calls.map(c => new URL(c.url).pathname), ['/api/session/login']);
  renew.resolve({ ok: true, status: 200 });
  await waiting;
  assert.deepEqual(renewing.calls.map(c => new URL(c.url).pathname), ['/api/session/login', '/api/aura/state']);

  // A sign-out while the sign-in is on the wire drops the request.
  const late = deferred();
  const gone = loadApp(({ url }) => (url.endsWith('/api/session/login') ? late.promise : null));
  gone.run(`state.bridgeReady = false`);
  const pending = gone.run(`bridgeFetch('/api/aura/state')`);
  await new Promise(done => setImmediate(done));
  const out = gone.run(`logout()`);
  late.resolve({ ok: true, status: 200 });
  await assert.rejects(pending, /signed out/);
  await out;
  assert.ok(!gone.calls.some(c => c.url.includes('/api/aura/')));
});

test('a bridge sign-in that cannot be renewed is not taken for the TV refusing the pairing', async () => {
  let bridgeUp = false;
  const app = loadApp(({ url }) => {
    if (bridgeUp) return null;
    if (url.endsWith('/api/session/login')) return { ok: false, status: 502, text: async () => 'Jellyfin unreachable' };
    if (url.includes('/api/aura/')) return { ok: false, status: 401, text: async () => 'bridge login required' };
    return null;
  }, { lib: 'playlists' });
  app.respondWith('/api/aura/smart-playlists', { playlists: [{ id: 'smart:fav', name: 'Fav', covers: [] }] });
  app.select('aura:s1');
  app.run(`state.bridgeReady = true; state.unpaired = false`);
  await app.run(`loadLibrary()`);
  assert.equal(app.run(`state.smartAnswered`), false);

  app.run(`state.bridgeReady = true; state.smart = [{ id: 'smart:old', name: 'Old', covers: [] }]`);
  await app.run(`pollMirror()`);
  assert.equal(app.run(`state.unpaired`), false);
  assert.equal(app.run(`state.smart.length`), 1);

  // Once the bridge is back, the mirror poll asks for the playlists again.
  bridgeUp = true;
  await app.run(`pollMirror()`);
  await new Promise(done => setImmediate(done));
  assert.equal(app.run(`state.smartAnswered`), true);
  assert.equal(app.run(`state.smart[0].id`), 'smart:fav');
});

test('signing out forgets the target, and a lookup still on the wire cannot bring it back', async () => {
  const sessions = deferred();
  const app = loadApp(({ url }) => (url.includes('/Sessions') ? sessions.promise : null), { targetKey: 'cast:Kitchen' });
  app.respondWith('/api/targets', { targets: [{ name: 'Kitchen', model: 'Nest Audio' }] });
  app.select('aura:s1');
  app.run(`state.np = { title: 'Song' }; state.queue = [{ id: 'q1', title: 'Song' }]`);
  const lookup = app.run(`refreshTargets()`);
  await app.run(`logout()`);
  const empty = () => {
    assert.equal(app.run(`state.target`), null);
    assert.equal(app.run(`state.sessions.length + state.castTargets.length + state.queue.length`), 0);
    assert.equal(app.run(`state.np`), null);
    assert.equal(app.run(`state.targetsLoaded`), false);
    assert.equal(app.run(`linkReachesTarget()`), false);
  };
  empty();
  sessions.resolve({ ok: true, status: 200, json: async () => [{ Id: 's1', Client: 'Aura', SupportsRemoteControl: true, DeviceName: 'TV' }] });
  await lookup;
  empty();
});

test('a TV that stops accepting the pairing drops its smart playlists, and pairing it elsewhere brings them back', async () => {
  let paired = true;
  const refuse = { ok: false, status: 401, json: async () => ({}), text: async () => '' };
  const app = loadApp(call => (!paired && call.url.includes('/api/aura/') ? refuse : null), { lib: 'playlists' });
  app.respondWith('/api/aura/smart-playlists', { playlists: [{ id: 'smart:fav', name: 'Fav', covers: [] }] });
  const shown = () => [...app.run(`$('libraryBody').innerHTML`).matchAll(/data-playlist="([^"]+)"/g)].map(m => m[1]);
  const settle = () => new Promise(done => setImmediate(done));
  app.select('aura:s1');
  await app.run(`loadLibrary()`);
  assert.deepEqual(shown(), ['smart:fav', 'x1', 'x2']);

  paired = false;
  await app.run(`pollMirror()`);
  assert.equal(app.run(`state.unpaired`), true);
  assert.equal(app.run(`state.smart.length`), 0);
  assert.equal(app.run(`state.smartAnswered`), false);
  assert.deepEqual(shown(), ['x1', 'x2']);

  // Paired again from another tab or device: the next mirror answer says so.
  paired = true;
  await app.run(`pollMirror()`);
  await settle();
  assert.equal(app.run(`state.unpaired`), false);
  assert.deepEqual(shown(), ['smart:fav', 'x1', 'x2']);
});

test('a remembered target still being looked for is not given the linked TV\'s smart playlists', async () => {
  const app = loadApp(() => null, { lib: 'playlists', targetKey: 'cast:Kitchen' });
  app.respondWith('/api/aura/smart-playlists', { playlists: [{ id: 'smart:fav', name: 'Fav', covers: [] }] });
  app.respondWith('/api/targets', { targets: [{ name: 'Kitchen', model: 'Nest Audio' }] });
  app.respondWith('/Sessions', []);
  app.run(`state.target = null`);
  await app.run(`loadLibrary()`);
  await app.run(`pollMirror()`);
  await new Promise(done => setImmediate(done));
  assert.ok(!app.calls.some(c => c.url.includes('smart-playlists')));
  assert.equal(app.run(`state.aura`), null);

  await app.run(`refreshTargets()`);
  await new Promise(done => setImmediate(done));
  assert.equal(app.run(`state.target.key`), 'cast:Kitchen');
  assert.ok(!app.calls.some(c => c.url.includes('smart-playlists')));

  // A failed lookup does not say the remembered target is gone.
  const flaky = loadApp(({ url }) => (url.includes('/api/targets') ? { ok: false, status: 502 } : null),
    { lib: 'playlists', targetKey: 'cast:Kitchen' });
  flaky.respondWith('/Sessions', []);
  flaky.run(`state.target = null`);
  await flaky.run(`refreshTargets()`);
  assert.equal(flaky.run(`state.targetsLoaded`), false);
  assert.equal(flaky.run(`linkReachesTarget()`), false);

  // Not found at all: the linked TV is the only one left to talk to.
  const lost = loadApp(() => null, { lib: 'playlists', targetKey: 'cast:Kitchen' });
  lost.respondWith('/api/aura/smart-playlists', { playlists: [{ id: 'smart:fav', name: 'Fav', covers: [] }] });
  lost.respondWith('/api/targets', { targets: [] });
  lost.respondWith('/Sessions', []);
  lost.run(`state.target = null`);
  await lost.run(`loadLibrary()`);
  assert.ok(!lost.calls.some(c => c.url.includes('smart-playlists')));
  await lost.run(`refreshTargets()`);
  await new Promise(done => setImmediate(done));
  assert.equal(lost.run(`state.target`), null);
  assert.match(lost.run(`$('libraryBody').innerHTML`), /data-playlist="smart:fav"/);
});

test('smart covers without an image are skipped, and ids that are not strings are not smart', () => {
  const app = loadApp();
  const cover = n => ({ itemId: `c${n}`, tag: `t${n}` });
  const card = covers => app.run(`smartCard(${JSON.stringify({ id: 'smart:a', name: 'A', covers })})`);
  assert.doesNotMatch(card([cover(1), cover(2), cover(3), { itemId: 'c4' }]), /class="mosaic"|src=""/);
  assert.match(card([cover(1), cover(2), { tag: 'x' }, cover(3), cover(4)]), /class="mosaic"/);
  assert.equal(app.run(`isSmart(undefined) || isSmart(42) || isSmart(null)`), false);
  assert.equal(app.run(`isSmart('smart:a')`), true);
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

test('the idle card offers to open Aura on the TV when the bridge can launch it', () => {
  const app = loadApp();
  const hidden = () => app.run(`$('btnOpenAura').classList.contains('hidden')`);
  app.run(`state.np = null; renderNowPlaying()`);
  assert.equal(hidden(), true, 'no ADB on the bridge: nothing to press');

  app.run(`state.adbConfigured = true; state.target = state.sessions[0]; renderNowPlaying()`);
  assert.equal(hidden(), false);
  assert.equal(app.run(`$('btnOpenAura').textContent`), 'Open Aura on the TV');

  // Another kind of target (a Cast device): ADB would open Aura on a different screen.
  app.run(`state.target = { kind: 'cast', key: 'cast:k', label: 'Kitchen' }; renderNowPlaying()`);
  assert.equal(hidden(), true);
  app.run(`state.target = state.sessions[0]`);

  // With AURA_LINK set, ADB_SERIAL is the linked TV: another Aura TV would see a different screen open.
  app.run(`state.target = state.sessions[1]; renderNowPlaying()`);
  assert.equal(hidden(), true);
  // Without AURA_LINK there is no way to tell, and ADB_SERIAL is taken as the TV.
  app.run(`state.link.address = ''; renderNowPlaying()`);
  assert.equal(hidden(), false);
  app.run(`state.link.address = '192.168.1.50:8099'; state.target = state.sessions[0]`);

  // Aura not running at all: the existing Start card takes over.
  app.run(`state.sessions = []; renderNowPlaying()`);
  assert.equal(hidden(), true);
  assert.equal(app.run(`$('npLaunch').classList.contains('hidden')`), false);

  // Something playing: no idle card, no button.
  app.run(`state.sessions = [{ kind: 'aura', key: 'aura:s1', sessionId: 's1', raw: {} }];
    state.np = { item: { Name: 'Song' }, positionTicks: 0, paused: false }; renderNowPlaying()`);
  assert.equal(hidden(), true);
});

test('switching to a Cast target hides the open button before the next poll', () => {
  const app = loadApp();
  const hidden = () => app.run(`$('btnOpenAura').classList.contains('hidden')`);
  app.run(`state.adbConfigured = true; state.target = state.sessions[0];
    state.np = null; renderNowPlaying()`);
  assert.equal(hidden(), false);
  app.run(`state.castTargets = [{ kind: 'cast', key: 'cast:k', label: 'Kitchen' }]; selectTarget('cast:k')`);
  assert.equal(hidden(), true);
});

test('opening Aura from the idle card launches it, and a refusal says why', async () => {
  let refuse = false;
  const app = loadApp(({ url }) => url.endsWith('/api/launch') && refuse
    ? { ok: false, status: 503, text: async () => '{"detail":"ADB_SERIAL is not configured"}' } : null);
  await new Promise(resolve => setImmediate(resolve)); // let the startup /api/config answer first
  app.run(`state.adbConfigured = true; state.target = state.sessions[0]; state.np = null`);
  await app.run('openAura()');
  assert.deepEqual(app.calls.map(c => [new URL(c.url).pathname, c.method]), [['/api/launch', 'POST']]);
  assert.equal(app.run(`$('toast').textContent`), 'Aura starting…');

  refuse = true;
  await app.run('openAura()');
  assert.equal(app.run(`$('toast').textContent`), 'Could not start Aura — ADB_SERIAL is not configured');
  assert.equal(app.run(`$('btnOpenAura').disabled`), false);
});

test('the open button does nothing once the target is a TV that ADB does not reach', async () => {
  const app = loadApp();
  await new Promise(resolve => setImmediate(resolve));
  app.run(`state.adbConfigured = true; state.np = null; state.target = state.sessions[1]`);
  await app.run('openAura()');
  assert.deepEqual(app.calls, []);
  assert.equal(app.run(`$('btnOpenAura').classList.contains('hidden')`), true);
  app.run(`state.target = { kind: 'cast', key: 'cast:k', label: 'Kitchen' }`);
  await app.run('openAura()');
  assert.deepEqual(app.calls, []);
});

test('a launch error that is not JSON is shown as sent', async () => {
  const app = loadApp(({ url }) => url.endsWith('/api/launch')
    ? { ok: false, status: 502, text: async () => 'Bad Gateway' } : null);
  await new Promise(resolve => setImmediate(resolve)); // let the startup /api/config answer first
  app.run(`state.adbConfigured = true; state.target = state.sessions[0]; state.np = null`);
  await app.run('openAura()');
  assert.equal(app.run(`$('toast').textContent`), 'Could not start Aura — Bad Gateway');
});

test('with AURA_LINK configured, the open button waits until the link address is known', async () => {
  const app = loadApp();
  await new Promise(resolve => setImmediate(resolve)); // let the startup /api/config answer first
  const hidden = () => app.run(`$('btnOpenAura').classList.contains('hidden')`);
  app.run(`state.adbConfigured = true; state.auraConfigured = true; state.link.address = '';
    state.link.loaded = false; state.target = state.sessions[1]; state.np = null; renderNowPlaying()`);
  assert.equal(hidden(), true, 'a TV that may not be the linked one');
  await app.run('openAura()');
  assert.deepEqual(app.calls, []);

  // /api/aura/paired answers: the linked TV gets its button without waiting for a poll.
  app.run(`state.target = state.sessions[0]`);
  await app.run('loadLink()');
  assert.equal(hidden(), false);
  app.run(`state.target = state.sessions[1]; renderNowPlaying()`);
  assert.equal(hidden(), true);
});

test('a launch error from before a new sign-in is not shown', async () => {
  let finish;
  const app = loadApp(({ url }) => url.endsWith('/api/launch')
    ? new Promise(resolve => { finish = resolve; }) : null);
  await new Promise(resolve => setImmediate(resolve));
  app.run(`state.adbConfigured = true; state.target = state.sessions[0]; state.np = null; toast('')`);
  const opening = app.run('openAura()');
  await new Promise(resolve => setImmediate(resolve));
  app.run(`authEpoch++; state.launching = false; state.launchError = 'old session'`);
  finish({ ok: false, status: 503, text: async () => '{"detail":"too late"}' });
  await opening;
  assert.equal(app.run(`$('toast').textContent`), '');
});
