// ============================================================
// ShowPilot Demo — Fake Plugin
// ============================================================
// Pretends to be Falcon Player + the ShowPilot FPP plugin so the demo
// instance has something to display. Cycles through a fixed set of
// tracks and uploads their real MP3s, so Listen on Phone plays music
// in sync with the now-playing state.
//
// Endpoints called (all require Bearer <showToken>):
//   POST /api/plugin/heartbeat     — every 30s, with version
//   POST /api/plugin/sync-sequences — once on start, then every 5 min
//   POST /api/plugin/playing       — on track change
//   POST /api/plugin/position      — every 1s during a track
//   POST /api/plugin/next          — when track changes (announces upcoming)
//
// Token source: read from $SHOWPILOT_TOKEN env, or from
// ../showpilot/data/secrets.json (whichever is set).
//
// Usage:
//   SHOWPILOT_URL=http://127.0.0.1:3100 \
//   SHOWPILOT_TOKEN=$(jq -r .showToken ../showpilot/data/secrets.json) \
//   node fake-plugin.js
//
// Ships with a sane default URL of 127.0.0.1:3100. When ShowPilot
// is reset by the cron, this process can stay running — it'll just
// log connection refused for a few seconds and reconnect.
// ============================================================

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const SHOWPILOT_URL = process.env.SHOWPILOT_URL || 'http://127.0.0.1:3100';
const SECRETS_PATH = process.env.SHOWPILOT_SECRETS_PATH ||
  path.join(__dirname, '..', 'showpilot', 'data', 'secrets.json');
// The demo's MP3s live next to fake-plugin.js in audio/ (one per
// track in TRACKS, durations matching) and are uploaded into ShowPilot's audio cache so /api/audio-stream/* serves
// them without "Load failed" on the viewer.
const AUDIO_DIR = path.join(__dirname, 'audio');
const VERSION = '0.0.1-demo';

// ============================================================
// Demo tracks
// ============================================================
// Each track is what FPP would call a "sequence": a name (the FPP
// filename, used as the sync key), display name, artist, length, and
// a stable image URL we'll seed into the sequences table for cover art.
// Five original tracks made for ShowPilot (no licensing strings
// attached), mixed styles on purpose so every viewer template has
// something to show. Cover art is the artwork embedded in each MP3,
// hosted on showpilot.dev so it survives the seed reset.
// Durations are the real MP3 lengths (ffprobe), rounded down.
// Cycle is ~12.6 min; the reset only restarts ShowPilot, this process
// keeps its place in the playlist.
const ART = 'https://showpilot.dev/demo/art/';
const TRACKS = [
  {
    name: 'The_Final_Bell',
    displayName: 'The Final Bell',
    artist: 'ShowPilot Originals',
    durationSeconds: 149,
    imageUrl: ART + 'the-final-bell.jpg',
    mediaName: 'the_final_bell.mp3',
  },
  {
    name: 'Ominous_Swing',
    displayName: 'Ominous Swing',
    artist: 'ShowPilot Originals',
    durationSeconds: 149,
    imageUrl: ART + 'ominous-swing.jpg',
    mediaName: 'ominous_swing.mp3',
  },
  {
    name: 'Sleigh_Bell_Lift',
    displayName: 'Sleigh-Bell Lift',
    artist: 'ShowPilot Originals',
    durationSeconds: 149,
    imageUrl: ART + 'sleigh-bell-lift.jpg',
    mediaName: 'sleigh_bell_lift.mp3',
  },
  {
    name: 'Sleigh_Bells_Galore',
    displayName: 'Sleigh Bells Galore',
    artist: 'ShowPilot Originals',
    durationSeconds: 122,
    imageUrl: ART + 'sleigh-bells-galore.jpg',
    mediaName: 'sleigh_bells_galore.mp3',
  },
  {
    name: 'Sparkling_Top',
    displayName: 'Sparkling Top',
    artist: 'ShowPilot Originals',
    durationSeconds: 186,
    imageUrl: ART + 'sparkling-top.jpg',
    mediaName: 'sparkling_top.mp3',
  },
];

// ============================================================
// Token loading
// ============================================================
function loadToken() {
  if (process.env.SHOWPILOT_TOKEN) return process.env.SHOWPILOT_TOKEN.trim();
  try {
    const raw = fs.readFileSync(SECRETS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.showToken === 'string') return parsed.showToken;
  } catch (err) {
    // File may not exist yet on the very first boot before showpilot
    // has generated secrets. We'll retry below.
  }
  return null;
}

// ============================================================
// State
// ============================================================
// trackIndex: which track is "playing" right now
// trackStartedAt: ms timestamp when this track began
// lastSyncAt: ms timestamp of last sync-sequences call
// needsReannounce: set true after a token recovery; tick() will
//   re-send /playing and /sync-sequences so ShowPilot's freshly-
//   reset state knows what's playing and which sequences exist.
let trackIndex = 0;
let trackStartedAt = Date.now();

// The reset cron restarts this process every hour. Without a memory
// of what was playing, every restart began again at track 0, so visitors
// heard the first song over and over. The current track and when it
// started are saved here and picked up again on start.
const STATE_PATH = process.env.FAKEPLUGIN_STATE_PATH || path.join(__dirname, 'state.json');
function saveState() {
  try {
    fs.writeFileSync(STATE_PATH, JSON.stringify({ name: TRACKS[trackIndex].name, startedAt: trackStartedAt }));
  } catch (_e) { /* not fatal: we just start from the top next time */ }
}
(function loadState() {
  try {
    const st = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    const i = TRACKS.findIndex(t => t.name === st.name);
    if (i >= 0 && Number.isFinite(st.startedAt)) {
      trackIndex = i;
      trackStartedAt = st.startedAt;
      // Longer gap than the track (process was down a while): carry on
      // through the playlist as if it had kept playing.
      let guard = 0;
      while ((Date.now() - trackStartedAt) / 1000 >= TRACKS[trackIndex].durationSeconds && guard++ < 1000) {
        trackStartedAt += TRACKS[trackIndex].durationSeconds * 1000;
        trackIndex = (trackIndex + 1) % TRACKS.length;
      }
    }
  } catch (_e) { /* first run */ }
})();
let lastSyncAt = 0;
let token = null;
let lastTokenAttempt = 0;
let needsReannounce = false;
// announced: ShowPilot has accepted /playing for the current track since
// this process started. The reset cron starts ShowPilot and this plugin at
// the same moment, so the first announce usually lands before ShowPilot is
// listening and fails. Until it succeeds, tick() keeps retrying; otherwise
// ShowPilot kept the seed's old song as "now playing", ignored our position
// reports (different song) and told listeners the show wasn't playing
// until the next song change.
let announced = false;
let reannouncing = false;
let lastAnnounceTry = 0;

// Cooldown logging — avoid filling logs when ShowPilot is down,
// but use SEPARATE cooldowns per kind of error so e.g. one transient
// timeout doesn't suppress an auth error 5s later. Keys: 'http',
// 'network', 'timeout'.
const lastErrLogAt = { http: 0, network: 0, timeout: 0 };
function logErr(kind, label, msg) {
  const now = Date.now();
  if (now - (lastErrLogAt[kind] || 0) < 30000) return;
  lastErrLogAt[kind] = now;
  console.warn('[fake-plugin] ' + label + ': ' + msg);
}

// ============================================================
// HTTP helpers
// ============================================================
function rawRequest(method, urlPath, body, tok) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, SHOWPILOT_URL);
    const lib = url.protocol === 'https:' ? https : http;
    const payload = body ? JSON.stringify(body) : null;
    const opts = {
      method,
      headers: {
        'Authorization': 'Bearer ' + tok,
        'User-Agent': 'showpilot-fake-plugin/' + VERSION,
      },
    };
    if (payload) {
      opts.headers['Content-Type'] = 'application/json';
      opts.headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = lib.request(url, opts, (res) => {
      let chunks = '';
      res.on('data', (c) => { chunks += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: chunks }));
    });
    req.on('error', reject);
    req.setTimeout(8000, () => { req.destroy(new Error('timeout')); });
    if (payload) req.write(payload);
    req.end();
  });
}

// post() is the auth-aware wrapper around rawRequest. It:
//   - logs network errors
//   - on 401, re-reads secrets.json once and retries with the new token
//   - on retry success after a 401, sets needsReannounce so the next
//     tick re-syncs sequences and re-announces the current track
//   - logs any other 4xx/5xx as a warning (without retry — only auth
//     is recoverable here)
//
// Returns true on 2xx, false on anything else.
async function post(path, body) {
  if (!token) return false;
  let r;
  try {
    r = await rawRequest('POST', path, body, token);
  } catch (err) {
    if (String(err.message || err).includes('timeout')) {
      logErr('timeout', path, 'request timed out');
    } else {
      logErr('network', path, err.message || String(err));
    }
    return false;
  }

  if (r.status >= 200 && r.status < 300) return true;

  if (r.status === 401) {
    // Token rejected. Re-read secrets.json — the seed restore may
    // have rotated the token under us. If we get a different token
    // back, retry the request once with it; on success, mark that
    // we need to re-announce state so ShowPilot's fresh restart
    // sees what's playing and which sequences exist.
    const fresh = loadToken();
    if (fresh && fresh !== token) {
      console.log('[fake-plugin] 401 on ' + path + ' — token rotated, refreshing');
      token = fresh;
      lastTokenAttempt = Date.now();
      try {
        r = await rawRequest('POST', path, body, token);
        if (r.status >= 200 && r.status < 300) {
          needsReannounce = true;
          return true;
        }
      } catch (_e) { /* fall through to log */ }
    }
    logErr('http', path, '401 unauthorized (token may be stale)');
    return false;
  }

  logErr('http', path, 'HTTP ' + r.status);
  return false;
}

// ============================================================
// What should play next? Same call and same precedence as the real
// plugin / the test suite's show player: GET /api/plugin/state hands out
// the PSA, vote winner, jukebox request or race winner, if any.
// ============================================================
let advancing = false;
async function whatNext() {
  if (!token) return null;
  let r;
  try { r = await rawRequest('GET', '/api/plugin/state', null, token); }
  catch (err) { logErr('network', '/api/plugin/state', err.message || String(err)); return null; }
  if (r.status < 200 || r.status >= 300) { logErr('http', '/api/plugin/state', 'HTTP ' + r.status); return null; }
  let st;
  try { st = JSON.parse(r.body); } catch (_e) { return null; }
  if (st.psa && st.psa.sequence) return { name: st.psa.sequence, why: 'psa' };
  if (st.mode === 'VOTING' && st.winningVote && st.winningVote.sequence) return { name: st.winningVote.sequence, why: 'vote' };
  if ((st.mode === 'JUKEBOX' || st.viewerMode === 'LISTEN') && st.nextRequest && st.nextRequest.sequence) return { name: st.nextRequest.sequence, why: 'request' };
  if (st.mode === 'RACE' && st.raceWinner && st.raceWinner.sequence) return { name: st.raceWinner.sequence, why: 'race' };
  return null;
}

// ============================================================
// Tick — run every 1 second
// ============================================================
async function tick() {
  // Refresh token periodically (in case secrets.json was rewritten by
  // a reset) — every 60s, and immediately if we have no token yet.
  const now = Date.now();
  if (!token || now - lastTokenAttempt > 60000) {
    const fresh = loadToken();
    if (fresh && fresh !== token) {
      token = fresh;
      console.log('[fake-plugin] loaded token (length=' + token.length + ')');
    }
    lastTokenAttempt = now;
  }
  if (!token) return;

  // If we just recovered from an auth failure (or first boot), bring
  // ShowPilot's state back in line: re-sync sequences and re-announce
  // the current track. We force-bypass the 5-min cooldown here because
  // ShowPilot was just restarted with a clean DB and needs everything.
  if (needsReannounce || !announced) {
    if (reannouncing || now - lastAnnounceTry < 3000) return;
    reannouncing = true;
    lastAnnounceTry = now;
    try {
      lastSyncAt = 0;
      // After a reset, the audio cache was wiped along with the rest
      // of the data dir. Force a re-upload by clearing the success
      // flag and letting uploadAudioFiles() retry on its next tick.
      audioUploadsSucceeded = false;
      audioUploadsAttemptedAt = 0;
      await syncSequences();
      await uploadAudioFiles();
      const cur = TRACKS[trackIndex];
      const elapsedSec = (Date.now() - trackStartedAt) / 1000;
      const ok = await post('/api/plugin/playing', {
        sequence: cur.name,
        // Pass current elapsed so the now_playing position is right.
        seconds_played: Math.max(0, Math.floor(elapsedSec)),
      });
      if (!ok) return; // ShowPilot not up yet: try again in 3 s
      announced = true;
      needsReannounce = false;
      const next = TRACKS[(trackIndex + 1) % TRACKS.length];
      await post('/api/plugin/next', { sequence: next.name });
      console.log('[fake-plugin] announced: ' + cur.displayName + ' @ ' + Math.floor(elapsedSec) + 's');
    } finally {
      reannouncing = false;
    }
  }

  const cur = TRACKS[trackIndex];
  const elapsed = (now - trackStartedAt) / 1000;

  // Track has finished — ask ShowPilot what to play (vote winner, jukebox
  // request, PSA), like the real plugin; otherwise the next in the playlist.
  if (elapsed >= cur.durationSeconds) {
    if (advancing) return;
    advancing = true;
    try {
      const pick = await whatNext();
      const i = pick ? TRACKS.findIndex(t => t.name === pick.name) : -1;
      trackIndex = i >= 0 ? i : (trackIndex + 1) % TRACKS.length;
      trackStartedAt = Date.now();
      saveState();
      const next = TRACKS[trackIndex];
      console.log('[fake-plugin] now playing: ' + next.displayName + (i >= 0 ? ' (' + pick.why + ')' : ''));
      await post('/api/plugin/playing', { sequence: next.name, seconds_played: 0 });
      const upcoming = TRACKS[(trackIndex + 1) % TRACKS.length];
      await post('/api/plugin/next', { sequence: upcoming.name });
    } finally {
      advancing = false;
    }
    return; // skip position this tick — we'll send next tick
  }

  // Within a track — send position update. ShowPilot uses this to
  // bump now_playing.last_updated, which gates the viewer's
  // "Show isn't playing" banner. Without this succeeding, the
  // viewer falls back to "show isn't running" within ~10 seconds.
  await post('/api/plugin/position', { sequence: cur.name, position: elapsed });
}

// ============================================================
// Slower cadence: heartbeat every 30s, sync-sequences every 5min
// ============================================================
async function heartbeat() {
  if (!token) return;
  await post('/api/plugin/heartbeat', { pluginVersion: VERSION });
}

async function syncSequences() {
  if (!token) return;
  const now = Date.now();
  if (now - lastSyncAt < 5 * 60 * 1000) return;
  lastSyncAt = now;
  const ok = await post('/api/plugin/sync-sequences', {
    playlistName: 'Demo Playlist',
    sequences: TRACKS.map((t, i) => ({
      name: t.name,
      displayName: t.displayName,
      artist: t.artist,
      imageUrl: t.imageUrl,
      mediaName: t.mediaName,
      durationSeconds: t.durationSeconds,
      playlistIndex: i + 1,
    })),
  });
  // If sync failed, reset lastSyncAt so we retry on the next tick
  // rather than waiting 5 min for the next scheduled attempt.
  if (!ok) lastSyncAt = 0;
}

// ============================================================
// Audio cache uploads
// ============================================================
// Each track in TRACKS has a corresponding MP3 in ./audio/
// (e.g. the_final_bell.mp3 for The Final Bell). We
// upload these into ShowPilot's audio cache via the same plugin
// endpoint the real ShowPilot FPP plugin uses. Once cached and
// stamped onto sequences.audio_hash, /api/audio-stream/<sequence>
// serves the file from disk — the viewer player loads it
// successfully (no "Load failed: audio load failed"), shows the
// cover/title/artist, and the play icon stays in playing state.
//
// The audio is real music, so visitors can try Listen on Phone and
// hear it in sync; the track-cycling timing matches the TRACKS array.

let audioUploadsAttemptedAt = 0;
let audioUploadsSucceeded = false;

// Upload a Buffer of raw bytes to a query-string-parametered endpoint.
// Used only for /audio-cache/upload — JSON wouldn't fit. Mirrors
// post() in error handling: 401 → re-read token + retry once;
// 4xx/5xx → log; ok → return true.
async function uploadRaw(urlPath, bodyBuf, contentType) {
  if (!token) return false;
  function send(tok) {
    return new Promise((resolve, reject) => {
      const url = new URL(urlPath, SHOWPILOT_URL);
      const lib = url.protocol === 'https:' ? https : http;
      const req = lib.request(url, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + tok,
          'User-Agent': 'showpilot-fake-plugin/' + VERSION,
          'Content-Type': contentType,
          'Content-Length': bodyBuf.length,
        },
      }, (res) => {
        let chunks = '';
        res.on('data', c => { chunks += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: chunks }));
      });
      req.on('error', reject);
      // Audio uploads are larger than JSON requests, so a more generous
      // timeout. 30s is plenty for a ~4 MB song on localhost.
      req.setTimeout(30000, () => { req.destroy(new Error('timeout')); });
      req.write(bodyBuf);
      req.end();
    });
  }

  let r;
  try { r = await send(token); }
  catch (err) { logErr('network', urlPath, err.message || String(err)); return false; }

  if (r.status >= 200 && r.status < 300) return true;

  if (r.status === 401) {
    const fresh = loadToken();
    if (fresh && fresh !== token) {
      console.log('[fake-plugin] 401 on ' + urlPath + ' — token rotated, refreshing');
      token = fresh;
      lastTokenAttempt = Date.now();
      try {
        r = await send(token);
        if (r.status >= 200 && r.status < 300) {
          needsReannounce = true;
          return true;
        }
      } catch (_e) { /* fall through */ }
    }
    logErr('http', urlPath, '401 unauthorized (token may be stale)');
    return false;
  }

  logErr('http', urlPath, 'HTTP ' + r.status + ' — ' + r.body.slice(0, 200));
  return false;
}

// Upload all audio files for the configured TRACKS. Idempotent —
// checks the cache manifest first and only uploads files ShowPilot
// doesn't already have. Re-runnable: a reset clears the cache, and
// the next call here will re-upload.
async function uploadAudioFiles() {
  if (!token) return;
  // Re-check no more than once a minute to avoid hot-looping on
  // a partial failure (one upload succeeds, next 4xxs).
  const now = Date.now();
  if (audioUploadsSucceeded) return;
  if (now - audioUploadsAttemptedAt < 60000) return;
  audioUploadsAttemptedAt = now;

  // Load all the MP3s from disk + compute hashes.
  const files = [];
  for (const t of TRACKS) {
    const filePath = path.join(AUDIO_DIR, t.mediaName);
    let buf;
    try { buf = fs.readFileSync(filePath); }
    catch (err) {
      console.warn('[fake-plugin] missing audio file: ' + filePath);
      return; // Bail rather than partial — fix the bundle install.
    }
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    files.push({ track: t, buf, hash });
  }

  // Ask ShowPilot which hashes it already has, so we don't re-upload.
  // We use post() for a regular JSON GET-equivalent here? No — the
  // manifest endpoint is GET. Use a minimal direct request.
  let haveHashes = [];
  try {
    const r = await new Promise((resolve, reject) => {
      const url = new URL('/api/plugin/audio-cache/manifest', SHOWPILOT_URL);
      const lib = url.protocol === 'https:' ? https : http;
      const req = lib.request(url, {
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + token, 'User-Agent': 'showpilot-fake-plugin/' + VERSION },
      }, (res) => {
        let chunks = '';
        res.on('data', c => { chunks += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: chunks }));
      });
      req.on('error', reject);
      req.setTimeout(8000, () => { req.destroy(new Error('timeout')); });
      req.end();
    });
    if (r.status >= 200 && r.status < 300) {
      const parsed = JSON.parse(r.body);
      haveHashes = Array.isArray(parsed.haveHashes) ? parsed.haveHashes : [];
    }
  } catch (err) {
    logErr('network', 'audio-cache/manifest', err.message || String(err));
    return; // Try again later; not fatal.
  }

  // Upload only what's missing. Each upload re-stamps audio_hash
  // onto matching sequences (server-side), so a single round of
  // uploads is enough — no need to re-call sync-sequences after.
  let allOk = true;
  for (const f of files) {
    if (haveHashes.includes(f.hash)) continue;
    const q = new URLSearchParams({
      hash: f.hash,
      mediaName: f.track.mediaName,
      mimeType: 'audio/mpeg',
    }).toString();
    const ok = await uploadRaw('/api/plugin/audio-cache/upload?' + q, f.buf, 'audio/mpeg');
    if (ok) {
      console.log('[fake-plugin] uploaded ' + f.track.mediaName + ' (' + f.buf.length + ' bytes)');
    } else {
      allOk = false;
    }
  }
  if (allOk) {
    audioUploadsSucceeded = true;
    console.log('[fake-plugin] all audio uploaded — viewer audio will load from cache');
  }
}

// ============================================================
// Stand-in for the ShowPilot audio daemon (the FPP plugin's
// showpilot_audio.js)
// ============================================================
// On a real show, ShowPilot connects to the daemon on the FPP Pi
// (ws://<fpp host>:8090) and relays FPP's exact playback position to every
// phone ~4x a second, plus a "sync point" when a song starts. Phones lock
// onto that. Without it (the demo before v0.2.8) each device fell back to
// rougher timing and two devices could land in different places.
//
// This is a minimal WebSocket server (stdlib only, like the rest of this
// file) sending the same messages as the daemon:
//   {type:'position'|'syncPoint', playing, filename, positionSec, serverTimestamp}
//   {type:'heartbeat', playing, serverTimestamp}
// ShowPilot finds it through config.plugin_fpp_host = 127.0.0.1, which the
// demo's seed sets (scripts/update-songs.sh). Port: config.audio_daemon_port
// (default 8090) — keep FAKE_DAEMON_PORT the same.
const DAEMON_PORT = Number(process.env.FAKE_DAEMON_PORT || 8090);
const daemonClients = new Set();
let lastSyncPointAt = 0;
let syncTrack = null;

function wsFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.from([0x80 | opcode, len]); }
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}
function daemonSend(obj) {
  if (!daemonClients.size) return;
  const frame = wsFrame(0x1, Buffer.from(JSON.stringify(obj)));
  for (const sock of daemonClients) {
    try { sock.write(frame); } catch (_e) { daemonClients.delete(sock); }
  }
}
function positionMessage(type) {
  const cur = TRACKS[trackIndex];
  const now = Date.now();
  return {
    type,
    playing: true,
    filename: cur.mediaName,
    positionSec: Math.max(0, (now - trackStartedAt) / 1000),
    serverTimestamp: now,
  };
}
// Same rules as the daemon: at most one sync point a second, none in the
// first second of a song (it waits for a real position first).
function daemonBroadcast() {
  if (!daemonClients.size) return;
  daemonSend(positionMessage('position'));
  const now = Date.now();
  const cur = TRACKS[trackIndex].name;
  if (cur !== syncTrack) { syncTrack = cur; lastSyncPointAt = Math.max(trackStartedAt + 1000, now); return; }
  if (now - lastSyncPointAt < 1000) return;
  lastSyncPointAt = now;
  daemonSend(positionMessage('syncPoint'));
}

function startDaemon() {
  const server = http.createServer((req, res) => { res.writeHead(426); res.end('WebSocket only'); });
  server.on('upgrade', (req, sock) => {
    const key = req.headers['sec-websocket-key'];
    if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') { sock.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    sock.setNoDelay(true);
    daemonClients.add(sock);
    console.log('[fake-plugin] daemon: ShowPilot connected (' + daemonClients.size + ')');
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      // Read client frames: answer pings, honour close, ignore the rest.
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const need = off + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        let payload = buf.subarray(off + (masked ? 4 : 0), need);
        if (masked) {
          const m = buf.subarray(off, off + 4);
          payload = Buffer.from(payload.map((b, i) => b ^ m[i % 4]));
        }
        buf = buf.subarray(need);
        if (opcode === 0x9) { try { sock.write(wsFrame(0xA, payload)); } catch (_e) {} }
        else if (opcode === 0x8) { try { sock.end(wsFrame(0x8, Buffer.alloc(0))); } catch (_e) {} daemonClients.delete(sock); return; }
      }
    });
    const drop = () => { if (daemonClients.delete(sock)) console.log('[fake-plugin] daemon: ShowPilot disconnected'); };
    sock.on('close', drop);
    sock.on('error', drop);
    // Send the current position right away, like the daemon's first broadcast.
    try { sock.write(wsFrame(0x1, Buffer.from(JSON.stringify(positionMessage('position'))))); } catch (_e) {}
  });
  server.on('error', (err) => console.warn('[fake-plugin] daemon: could not listen on ' + DAEMON_PORT + ': ' + err.message));
  server.listen(DAEMON_PORT, '127.0.0.1', () => console.log('[fake-plugin] daemon: listening on 127.0.0.1:' + DAEMON_PORT));
  setInterval(daemonBroadcast, 250);
  setInterval(() => daemonSend({ type: 'heartbeat', playing: true, serverTimestamp: Date.now() }), 5000);
}

// ============================================================
// Main loop
// ============================================================
console.log('[fake-plugin] starting');
console.log('[fake-plugin] target: ' + SHOWPILOT_URL);
console.log('[fake-plugin] secrets: ' + SECRETS_PATH);
console.log('[fake-plugin] tracks: ' + TRACKS.length + ', cycle ' + Math.round(TRACKS.reduce((a, t) => a + t.durationSeconds, 0) / 60) + ' min');

// Wait for token, then sync, then announce, then start ticking
(async function bootstrap() {
  // Loop until we get a token (showpilot may still be starting up)
  while (!token) {
    token = loadToken();
    if (!token) {
      await new Promise(r => setTimeout(r, 2000));
    }
  }
  console.log('[fake-plugin] token acquired');
  // Syncing, uploading and announcing happen in tick() (announced is
  // false), retried every 3 s until ShowPilot answers.
  await heartbeat();
})();

startDaemon();
setInterval(tick, 1000);
setInterval(heartbeat, 30000);
setInterval(syncSequences, 60000); // checks once a minute, only sends every 5
// Also retry audio uploads periodically — handles the reset case
// where ShowPilot's cache was wiped to seed state. If everything
// is already uploaded, this is a one-line manifest GET (cheap).
setInterval(() => { uploadAudioFiles().catch(() => {}); }, 60000);

// Graceful shutdown
process.on('SIGTERM', () => { console.log('[fake-plugin] SIGTERM'); process.exit(0); });
process.on('SIGINT',  () => { console.log('[fake-plugin] SIGINT');  process.exit(0); });
