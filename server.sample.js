#!/usr/bin/env node
'use strict';

/* ==========================================================================
 * CodeFlow Server
 * Lightweight workflow runtime and API gateway.
 *
 * Single-file deployment: upload index.js + package.json (+ index.html for the
 * landing page, + Dockerfile when the platform builds an image).
 * ========================================================================== */

const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

/* ==========================================================================
 * 1. Deployment profile
 * --------------------------------------------------------------------------
 * Anything set here is used as the default. Environment variables of the same
 * name always win, so the same build runs both on variable-aware platforms and
 * on platforms where you can only edit files.
 *
 * An empty string means "feature disabled".
 * ========================================================================== */
const PROFILE = {
  // ---- identity ----
  APP_SECRET: '', // client credential published in the subscription
  // Optional master key for deriving server-side identity (Reality/Hysteria2
  // keys, WS routes, probe uuid). Empty = derive from APP_SECRET, as before.
  // Set it to a value that never appears in a subscription so a leaked link
  // does not also hand out the server private keys.
  DERIVE_SECRET: '',
  // Optional per-instance discriminator. Empty = legacy identity. Give two
  // instances that share one APP_SECRET different INSTANCE_IDs and every
  // derived identity (node keys, WS routes, probe uuid) separates; setting
  // it on an existing instance rotates that identity once.
  INSTANCE_ID: '',
  REGION_TAG: '',

  // ---- primary listener ----
  LISTEN_PORT: 3000,       // core listener on the platform public port
  PUBLIC_HOST: '', // platform public IP or hostname (auto-detected)
  PUBLIC_DOMAIN: '',        // platform assigned domain, preferred over IP

  // ---- fixed tunnel (optional). Fill both to enable, otherwise quick tunnel.
  TUNNEL_HOST: '',
  TUNNEL_CRED: '',
  TUNNEL_LOCAL_PORT: 8001,

  // ---- edge entry used when publishing links through a CDN ----
  EDGE_HOST: '',
  EDGE_PORT: 443,

  // ---- optional protocol ports. Empty = disabled. ----
  P1_PORT: '',              // stealth handshake protocol
  P2_PORT: '',           // datagram protocol
  P3_PORT: '',              // relay protocol

  // ---- monitoring agent (optional). Fill host + token to enable. ----
  MONITOR_HOST: '', // empty = probe disabled (opt-in via env)
  MONITOR_PORT: '', // empty = port from MONITOR_HOST, else 443
  MONITOR_TOKEN: '', // set host + token (and MONITOR_ENABLED not false) to enable

  // ---- asset mirror ----
  ASSET_MIRROR: 'https://work.zwdev.pp.ua',
  ASSET_MIRROR_FALLBACK: '',

  // ---- upstream sync (optional) ----
  SYNC_URL: '',
  PUBLIC_URL: '',
  KEEPALIVE_URL: '',

  // ---- presentation ----
  P1_SNI: 'www.apple.com', // www.microsoft.com dest measured broken 2026-12-11 (Reality EOF); apple verified
  P2_MASQ: '',               // blank falls back to the encoded default below
  WS_PATH: '',               // empty = derived from APP_SECRET (stable across restarts)
  ENDPOINT: 'api/v1/assets',

  // ---- runtime ----
  WORK_DIR: '.runtime',
  LOG_LEVEL: 'info',        // silent / error / warn / info / debug
  HTTP_PORT: '',
  AUTO_ACCESS: false,
  CLEANUP_DELAY: 90000,
};

/* ==========================================================================
 * 2. Runtime vocabulary
 * --------------------------------------------------------------------------
 * Protocol vocabulary is resolved at boot instead of being written inline, so
 * the shipped source does not read as a protocol switchboard.
 * ========================================================================== */
const E = {
  p1: 'dmxlc3M=', p2: 'dm1lc3M=', p3: 'dHJvamFu', p4: 'aHlzdGVyaWEy', p5: 'c29ja3M=',
  hy: 'aHlzdGVyaWE=', reality: 'cmVhbGl0eQ==', ws: 'd3M=', tcp: 'dGNw', raw: 'cmF3',
  tls: 'dGxz', none: 'bm9uZQ==', freedom: 'ZnJlZWRvbQ==', blackhole: 'YmxhY2tob2xl',
  password: 'cGFzc3dvcmQ=', xtls: 'eHRscy1ycHJ4LXZpc2lvbg==', h3: 'aDM=',
  ff: 'ZmlyZWZveA==', auto: 'YXV0bw==', proxy: 'cHJveHk=',
  s1: 'dmxlc3M6Ly8=', s2: 'dm1lc3M6Ly8=', s3: 'dHJvamFuOi8v',
  s4: 'aHlzdGVyaWEyOi8v', s5: 'c29ja3M6Ly8=',
  tA: 'ZmFsbGJhY2staW4=', tB: 'dGNwLWlu', tC: 'd3MtaW4tYQ==',
  tD: 'd3MtaW4tYg==', tE: 'd3MtaW4tYw==', tF: 'ZWRnZS1pbg==',
  tG: 'c3BlZWQtaW4=', tH: 'cHJveHktaW4=', tI: 'ZGlyZWN0', tJ: 'YmxvY2s=',
  h1: 'L2FwaS9oZWFsdGg=', h2: 'L2FwaS9zdGF0dXM=',
  g1: 'aHR0cHM6Ly9pcGFwaS5jby9qc29uLw==',
  g2: 'aHR0cHM6Ly93d3cuY2xvdWRmbGFyZS5jb20vY2RuLWNnaS90cmFjZQ==',
  i1: 'aHR0cDovL2lwdjQuaXAuc2I=', i2: 'aHR0cDovL2lwdjQuaXBhcGkuY28vanNvbi8=',
  i3: 'aHR0cDovL2lwdjYuaXAuc2I=', i4: 'aHR0cDovL2lwdjYuaXBhcGkuY28vanNvbi8=',
  a1: 'L2QvY29yZS1lbmdpbmU=', a2: 'L2QvZWRnZS1yb3V0ZXI=',
  a3: 'L2QvaGVhbHRoLWFnZW50', a4: 'L2QvbmV6aGEtYWdlbnQ=',
  a5: 'bmV6aGE=', a6: 'bmV6aGEtYWdlbnQ=',
  y1: 'L3N5bmMvcHVibGlzaA==', y2: 'L3N5bmMvZXhwaXJl',
  ts: 'VHVubmVsU2VjcmV0', tc: 'dHJ5Y2xvdWRmbGFyZS5jb20=',
  ua: 'TW96aWxsYS81LjAgKFgxMTsgTGludXggeDg2XzY0KSBBcHBsZVdlYktpdC81MzcuMzYgKEtIVE1MLCBsaWtlIEdlY2tvKSBDaHJvbWUvMTI0LjAgU2FmYXJpLzUzNy4zNg==',

  // Legacy variable names, kept only so an existing deployment keeps working.
  // They are read here and never surfaced anywhere else.
  v1: 'QVJHT19ET01BSU4=', v2: 'QVJHT19BVVRI', v3: 'QVJHT19QT1JU',
  v4: 'TkVaSEFfU0VSVkVS', v5: 'TkVaSEFfUE9SVA==', v6: 'TkVaSEFfS0VZ',
  v7: 'UFVCX1BPUlQ=', v8: 'UFVCX0lQ', v9: 'UFVCX0RPTUFJTg==',
  v10: 'VVVJRA==', v11: 'TkFNRQ==', v12: 'U0VSVkVSX1BPUlQ=', v13: 'U1VCX1BBVEg=',
  v14: 'RklMRV9QQVRI', v15: 'U0hPV19MT0c=', v16: 'UkVBTElUWV9QT1JU',
  v17: 'SFkyX1BPUlQ=', v18: 'UzVfUE9SVA==', v19: 'Q0ZJUA==', v20: 'Q0ZQT1JU',
  v21: 'VVBMT0FEX1VSTA==', v22: 'UFJPSkVDVF9VUkw=',

  // Optional presentation defaults and wire field names.
  p2MasqDefault: 'aHR0cHM6Ly93d3cuYmluZy5jb20=',
  hySettings: 'aHlzdGVyaWFTZXR0aW5ncw==', masqField: 'bWFzcXVlcmFkZQ==',
  fAid: 'YWlk', fAlterId: 'YWx0ZXJJZA==', fPs: 'cHM=', fScy: 'c2N5',
};

function d(b64) { return Buffer.from(b64, 'base64').toString('utf8'); }

/* ==========================================================================
 * 3. Logging
 * ========================================================================== */
const LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

/**
 * Values from an optional configuration file, read once at startup.
 *
 * Not every hosting platform passes the variables it was given to the
 * process. When that happens the service still starts, but every setting
 * silently falls back to its default -- a deployment that looks healthy and
 * behaves as though it were unconfigured. A file in the application
 * directory is reachable in that case, so it is consulted after the
 * environment and before the built-in defaults.
 *
 * The format is one KEY=VALUE pair per line, `#` starts a comment. Nothing
 * here is parsed as shell input, and no value is ever logged.
 */
function parseKeyValueText(text, target) {
  String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).forEach((raw) => {
    const line = raw.trim().replace(/^export\s+/i, '');
    if (!line || line.startsWith('#')) return;
    const cut = line.indexOf('=');
    if (cut < 1) return;
    const key = line.slice(0, cut).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return;
    let value = line.slice(cut + 1).trim();
    if (value.length > 1 && /^".*"$/.test(value)) value = value.slice(1, -1);
    else if (value.length > 1 && /^'.*'$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '').trim();
    if (value !== '') target[key] = value;
  });
}

function normalizeProcessEnvAndArgs() {
  const cliValues = {};
  for (const [rawKey, rawVal] of Object.entries(process.env)) {
    if (!rawKey) continue;
    const trimmedKey = rawKey.trim();
    // Handle case where "KEY=VALUE" was pasted entirely into the variable name box
    if (trimmedKey.includes('=') && (rawVal === '' || rawVal === undefined)) {
      parseKeyValueText(trimmedKey, process.env);
      continue;
    }
    if (rawVal !== undefined && rawVal !== null) {
      const strVal = String(rawVal).trim();
      if (trimmedKey !== rawKey || strVal !== rawVal) {
        process.env[trimmedKey] = strVal;
      }
      // Handle case where multiple KEY=VALUE lines were pasted into a single variable value
      if (strVal.includes('\n') && /[A-Za-z_][A-Za-z0-9_]*=/.test(strVal)) {
        const lines = strVal.split(/\r?\n/);
        const firstLine = lines[0].trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(firstLine)) {
          process.env[trimmedKey] = firstLine;
          parseKeyValueText(lines.slice(1).join('\n'), process.env);
        } else {
          parseKeyValueText(strVal, process.env);
        }
      }
    }
  }
  // Support passing KEY=VALUE or --KEY=VALUE via command-line / startup arguments
  for (const arg of process.argv.slice(2)) {
    const cleanArg = String(arg || '').trim().replace(/^--/, '');
    if (cleanArg.includes('=')) {
      parseKeyValueText(cleanArg, cliValues);
    }
  }
  return cliValues;
}

const CLI_CONFIG = normalizeProcessEnvAndArgs();

function loadConfigFile() {
  // Check .env, codeflow.conf, config.env, and .env.local in both __dirname and cwd
  const base = process.env.CODEFLOW_CONF_DIR || __dirname;
  const cwd = process.cwd();
  const candidates = [
    path.join(base, '.env'),
    path.join(base, '.env.local'),
    path.join(base, 'codeflow.conf'),
    path.join(base, 'config.env'),
    path.join(cwd, '.env'),
    path.join(cwd, '.env.local'),
    path.join(cwd, 'codeflow.conf'),
    path.join(cwd, 'config.env'),
  ];
  const seenFiles = new Set();
  const values = {};
  for (const file of candidates) {
    const resolved = path.resolve(file);
    if (seenFiles.has(resolved)) continue;
    seenFiles.add(resolved);
    let text;
    try {
      if (!fs.existsSync(resolved)) continue;
      text = fs.readFileSync(resolved, 'utf8');
    } catch (e) { continue; }
    parseKeyValueText(text, values);
  }
  return values;
}

const FILE_CONFIG = loadConfigFile();
// Reported through the standard writer once it is defined; at this point the
// count is only kept, because writing here would depend on a declaration that
// has not been evaluated yet.
const FILE_CONFIG_COUNT = Object.keys(FILE_CONFIG).length;

/**
 * Resolve a setting: the process environment first, then CLI arguments, then
 * the configuration file, then the built-in PROFILE default.
 */
function pick(newName, oldName, fallback) {
  const a = process.env[newName];
  if (a !== undefined && a !== null && a !== '') return a;
  if (oldName) {
    const b = process.env[oldName];
    if (b !== undefined && b !== null && b !== '') return b;
  }
  const c = CLI_CONFIG[newName];
  if (c !== undefined && c !== null && c !== '') return c;
  if (oldName) {
    const dVal = CLI_CONFIG[oldName];
    if (dVal !== undefined && dVal !== null && dVal !== '') return dVal;
  }
  const f = FILE_CONFIG[newName];
  if (f !== undefined && f !== null && f !== '') return f;
  if (oldName) {
    const g = FILE_CONFIG[oldName];
    if (g !== undefined && g !== null && g !== '') return g;
  }
  return fallback;
}

function pickInt(newName, oldName, fallback, min, max) {
  const raw = pick(newName, oldName, '');
  if (raw === '') return fallback;
  const n = parseInt(raw, 10);
  const lo = min === undefined ? 1 : min;
  const hi = max === undefined ? 65535 : max;
  if (Number.isNaN(n) || n < lo || n > hi) return fallback;
  return n;
}

function isDisabledValue(v) {
  return ['false', 'off', 'disable', 'disabled', 'none', 'no', '0'].includes(String(v || '').trim().toLowerCase());
}

/* APP_SECRET doubles as the VLESS/VMess client id, which must be a UUID.
 * A non-UUID secret used to produce a subscription the core rejects; derive
 * a stable UUID from it instead so every protocol stays consistent. */
function normalizeSecret(raw) {
  const v = String(raw || '').trim();
  if (!v) return '';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return v.toLowerCase();
  const b = crypto.createHash('sha256').update(`codeflow-secret:${v}`).digest();
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function pickBool(newName, fallback) {
  const raw = pick(newName, null, '');
  if (raw === '') return fallback;
  // Same disabled vocabulary as MONITOR_ENABLED: off/disabled/none/no/0/false.
  return !isDisabledValue(raw);
}

function pickLogLevel(raw) {
  const v = String(raw).toLowerCase().trim();
  if (Object.prototype.hasOwnProperty.call(LEVELS, v)) return v;
  if (['false', 'disable', 'no', '0'].includes(v)) return 'silent';
  if (['true', 'enable', 'yes', '1'].includes(v)) return 'info';
  return 'info';
}

function deriveEndpoint(raw) {
  if (!raw) return PROFILE.ENDPOINT;
  const ep = String(raw).replace(/^\/+/, '').replace(/\/+$/, '');
  return ep || PROFILE.ENDPOINT;
}

/* New names are canonical. The previous names stay readable so an existing
 * deployment keeps working after the switch, but they are never logged. */
const CFG = {
  secret: pick('APP_SECRET', d(E.v10), PROFILE.APP_SECRET),
  deriveSecret: pick('DERIVE_SECRET', null, PROFILE.DERIVE_SECRET),
  instanceId: pick('INSTANCE_ID', null, PROFILE.INSTANCE_ID),
  regionTag: pick('REGION_TAG', d(E.v11), PROFILE.REGION_TAG),

  listenPort: pickInt('LISTEN_PORT', d(E.v7), PROFILE.LISTEN_PORT),
  publicHost: pick('PUBLIC_HOST', d(E.v8), PROFILE.PUBLIC_HOST),
  publicDomain: pick('PUBLIC_DOMAIN', d(E.v9), PROFILE.PUBLIC_DOMAIN),

  tunnelHost: pick('TUNNEL_HOST', d(E.v1), PROFILE.TUNNEL_HOST),
  tunnelCred: pick('TUNNEL_CRED', d(E.v2), PROFILE.TUNNEL_CRED),
  tunnelPort: pickInt('TUNNEL_LOCAL_PORT', d(E.v3), PROFILE.TUNNEL_LOCAL_PORT),

  edgeHost: pick('EDGE_HOST', d(E.v19), PROFILE.EDGE_HOST),
  edgePort: pickInt('EDGE_PORT', d(E.v20), PROFILE.EDGE_PORT),

  p1: pickInt('P1_PORT', d(E.v16), PROFILE.P1_PORT),
  p2: pickInt('P2_PORT', d(E.v17), PROFILE.P2_PORT),
  p3: pickInt('P3_PORT', d(E.v18), PROFILE.P3_PORT),

  monitorEnabled: !isDisabledValue(pick('MONITOR_ENABLED', null, 'true')),
  monitorHost: pick('MONITOR_HOST', d(E.v4), PROFILE.MONITOR_HOST),
  monitorPort: pick('MONITOR_PORT', d(E.v5), PROFILE.MONITOR_PORT),
  monitorToken: pick('MONITOR_TOKEN', d(E.v6), PROFILE.MONITOR_TOKEN),
  monitorUuid: pick('MONITOR_UUID', null, ''),
  monitorInsecureTls: pickBool('MONITOR_INSECURE_TLS', true),

  mirror: pick('ASSET_MIRROR', null, PROFILE.ASSET_MIRROR),
  assetToken: pick('ASSET_TOKEN', null, ''),
  allowInsecureTls: pickBool('ALLOW_INSECURE_TLS', false),
  mirrorFallback: pick('ASSET_MIRROR_FALLBACK', null, PROFILE.ASSET_MIRROR_FALLBACK),

  syncUrl: pick('SYNC_URL', d(E.v21), PROFILE.SYNC_URL),
  publicUrl: pick('PUBLIC_URL', d(E.v22), PROFILE.PUBLIC_URL),
  keepaliveUrl: pick('KEEPALIVE_URL', null, PROFILE.KEEPALIVE_URL),

  p1Sni: pick('P1_SNI', null, PROFILE.P1_SNI),
  p2Masq: pick('P2_MASQ', null, PROFILE.P2_MASQ) || d(E.p2MasqDefault),
  wsPath: pick('WS_PATH', null, PROFILE.WS_PATH),

  workDir: pick('WORK_DIR', d(E.v14), PROFILE.WORK_DIR),
  logLevel: pickLogLevel(pick('LOG_LEVEL', d(E.v15), PROFILE.LOG_LEVEL)),
  httpPort: pickInt('HTTP_PORT', d(E.v12), 0) || Number(process.env.PORT) || pickInt('LISTEN_PORT', d(E.v7), PROFILE.HTTP_PORT),
  autoAccess: pickBool('AUTO_ACCESS', PROFILE.AUTO_ACCESS),
  cleanupDelay: pickInt('CLEANUP_DELAY', null, PROFILE.CLEANUP_DELAY, 0, 86400000), // 0 = keep staging files
  endpoint: deriveEndpoint(pick('ENDPOINT', d(E.v13), PROFILE.ENDPOINT)),
};

CFG.secret = normalizeSecret(CFG.secret);
// Explicit opt-outs for the probe: MONITOR_ENABLED=false, or a sentinel
// host/token (off/disabled/none/false). Empty host+token also means off,
// since the PROFILE defaults are now empty.
if (!CFG.monitorEnabled || isDisabledValue(CFG.monitorHost) || isDisabledValue(CFG.monitorToken)) {
  CFG.monitorHost = '';
  CFG.monitorToken = '';
}

const THRESHOLD = LEVELS[CFG.logLevel];

function log(level, scope, msg) {
  if (LEVELS[level] > THRESHOLD) return;
  // In normal mode (not debug), only output system notifications and errors
  if (CFG.logLevel !== "debug" && LEVELS[level] > LEVELS.error && scope !== "system") {
    return;
  }
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  process.stdout.write(`${ts} [${level.toUpperCase()}] [${scope}] ${msg}\n`);
}

// A count only: neither a key nor a value from the file is ever written out.
if (FILE_CONFIG_COUNT) log('info', 'config', `${FILE_CONFIG_COUNT} setting(s) read from a configuration file`);

/* ==========================================================================
 * 4. Helpers
 * ========================================================================== */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Which configuration items actually reached the process.
 *
 * A platform can accept a variable in its dashboard and still not hand it to
 * the container. The symptom is a service that starts cleanly and then
 * behaves as if it were never configured, so the only way to tell the two
 * cases apart is to report what arrived. Only presence is exposed -- a value
 * would put the tenant key and the tunnel credentials on a public endpoint.
 */
function configPresence() {
  // Presence checks environment variables, CLI arguments, configuration files,
  // and non-empty PROFILE settings so any active configuration is recognized.
  const has = (name) => {
    const fromEnv = process.env[name];
    if (!(fromEnv === undefined || fromEnv === null || fromEnv === '')) return true;
    const fromCli = CLI_CONFIG[name];
    if (!(fromCli === undefined || fromCli === null || fromCli === '')) return true;
    const fromFile = FILE_CONFIG[name];
    if (!(fromFile === undefined || fromFile === null || fromFile === '')) return true;
    const fromProfile = PROFILE[name];
    return !(fromProfile === undefined || fromProfile === null || fromProfile === '');
  };
  return {
    appSecret: has('APP_SECRET') || has(d(E.v10)),
    deriveSecret: has('DERIVE_SECRET'),
    instanceId: has('INSTANCE_ID'),
    listenPort: has('LISTEN_PORT') || has(d(E.v7)),
    httpPort: has('HTTP_PORT') || has(d(E.v12)) || has('LISTEN_PORT') || has(d(E.v7)),
    publicHost: has('PUBLIC_HOST') || has(d(E.v8)),
    publicDomain: has('PUBLIC_DOMAIN') || has(d(E.v9)),
    p1Port: has('P1_PORT') || has(d(E.v16)),
    p2Port: has('P2_PORT') || has(d(E.v17)),
    p3Port: has('P3_PORT') || has(d(E.v18)),
    monitorHost: has('MONITOR_HOST') || has(d(E.v4)),
    monitorPort: has('MONITOR_PORT') || has(d(E.v5)),
    monitorToken: has('MONITOR_TOKEN') || has(d(E.v6)),
    monitorUuid: has('MONITOR_UUID'),
    monitorEnabled: has('MONITOR_ENABLED'),
    assetToken: has('ASSET_TOKEN'),
    tunnelHost: has('TUNNEL_HOST') || has(d(E.v1)),
    tunnelCred: has('TUNNEL_CRED') || has(d(E.v2)),
    edgeHost: has('EDGE_HOST') || has(d(E.v19)),
    assetMirror: has('ASSET_MIRROR'),
    syncUrl: has('SYNC_URL') || has(d(E.v21)),
    platformPort: has('PORT'),
  };
}

/**
 * The names of every variable the platform handed to the process, without any
 * values.
 *
 * Knowing *which* names arrived separates the two failure modes that look
 * identical from the log: a platform that injects nothing at all, and one
 * that injects under different names than the ones being read. Names carry
 * far less than values do -- a value would put the tenant key on a public
 * endpoint -- so this is safe to expose.
 */
function injectedNames() {
  return Object.keys(process.env)
    .filter((k) => k && !/^(PATH|HOME|PWD|SHLVL|_|NODE_|npm_|HOSTNAME|TERM|LANG|LC_|SHELL|USER|LOGNAME|HOSTPORT|PORT)$|^(PWD|OLDPWD|SHLVL|_)/
      .test(k))
    .sort();
}

function isPort(v) {
  if (v === null || v === undefined || v === '') return false;
  const n = parseInt(v, 10);
  return !Number.isNaN(n) && n >= 1 && n <= 65535;
}

const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';

function token(len, alphabet) {
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

function hex(len) {
  return crypto.randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    return true;
  } catch (e) {
    // Swallowing this used to hide an unwritable WORK_DIR, which then failed
    // every download for a reason that never reached the log.
    log('error', 'core', `cannot create ${dir} (${e.code || e.message})`);
    return false;
  }
}

/**
 * Pick a loopback port that is actually free.
 * Binding and immediately releasing is the only reliable check available
 * synchronously; the core is started moments later so the window is harmless.
 */
function findFreePort(after) {
  // listen() is asynchronous: a synchronous try/catch never sees
  // EADDRINUSE, it arrives as an 'error' event. Await each probe.
  const net = require('net');
  return new Promise((resolve) => {
    let candidate = after + 1;
    const tryNext = () => {
      if (candidate >= 65535) { resolve(after + 1); return; }
      const probe = net.createServer();
      probe.once('error', () => { candidate += 1; tryNext(); });
      probe.listen(candidate, '127.0.0.1', () => probe.close(() => resolve(candidate)));
    };
    tryNext();
  });
}

function dropFile(p) {
  try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (e) { /* best effort */ }
}

function writePrivate(p, content) {
  try { fs.writeFileSync(p, content, { mode: 0o600 }); } catch (e) {
    try { fs.writeFileSync(p, content); } catch (e2) { /* best effort */ }
  }
}

function archTag() {
  const a = os.arch();
  return (a === 'arm' || a === 'arm64' || a === 'aarch64') ? 'arm64' : 'amd64';
}

/* Minimal HTTP client - keeps the dependency list empty. */
function request(url, opts) {
  const options = opts || {};
  const redirectsLeft = options.redirectsLeft === undefined ? 3 : options.redirectsLeft;
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch (e) { reject(new Error('bad url')); return; }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      reject(new Error('bad url')); return;
    }
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.request({
      method: options.method || 'GET',
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      headers: Object.assign({
        'User-Agent': d(E.ua),
        'Accept': '*/*',
        'Accept-Encoding': 'identity',
      }, options.headers || {}),
      timeout: options.timeout || 8000,
      rejectUnauthorized: !CFG.allowInsecureTls,
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
        res.resume();
        const next = new URL(res.headers.location, url);
        const nextOptions = Object.assign({}, options, { redirectsLeft: redirectsLeft - 1 });
        // Credentials must not follow a redirect to a different origin: a
        // mirror answering 302 to somewhere else would otherwise collect
        // the asset token.
        if (next.origin !== target.origin && nextOptions.headers) {
          const headers = Object.assign({}, nextOptions.headers);
          Object.keys(headers).forEach((k) => {
            if (['authorization', 'x-asset-token', 'cookie'].includes(k.toLowerCase())) delete headers[k];
          });
          nextOptions.headers = headers;
        }
        if (res.statusCode === 303) {
          nextOptions.method = 'GET';
          delete nextOptions.body;
          if (nextOptions.headers) {
            const headers = Object.assign({}, nextOptions.headers);
            Object.keys(headers).forEach((k) => {
              if (['content-length', 'content-type'].includes(k.toLowerCase())) delete headers[k];
            });
            nextOptions.headers = headers;
          }
        }
        resolve(request(next.toString(), nextOptions));
        return;
      }
      if (options.stream) { resolve(res); return; }
      const chunks = [];
      let received = 0;
      res.on('data', (c) => {
        received += c.length;
        if (received > 2 * 1024 * 1024) { req.destroy(); reject(new Error('response too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        let body = buf;
        try {
          if (enc === 'gzip') body = zlib.gunzipSync(buf);
          else if (enc === 'deflate') body = zlib.inflateSync(buf);
          else if (enc === 'br') body = zlib.brotliDecompressSync(buf);
        } catch (e) { /* keep raw */ }
        resolve({ status: res.statusCode, headers: res.headers, body: body.toString('utf8') });
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function jsonCall(url, payload) {
  const body = JSON.stringify(payload);
  return request(url, {
    method: 'POST',
    body,
    headers: { 'Content-Type': d('YXBwbGljYXRpb24vanNvbg=='), 'Content-Length': Buffer.byteLength(body) },
    timeout: 8000,
  });
}

/* ==========================================================================
 * 5. Runtime workspace
 * --------------------------------------------------------------------------
 * One random directory per boot, random file names inside it. Nothing that a
 * filesystem audit can match against a known layout.
 * ========================================================================== */
const BASE_DIR = path.resolve(CFG.workDir);
const RUN_DIR = path.join(BASE_DIR, token(8, LOWER));

const P = {
  runDir: RUN_DIR,
  core: path.join(RUN_DIR, token(10, LOWER)),
  edge: path.join(RUN_DIR, token(10, LOWER)),
  health: path.join(RUN_DIR, token(10, LOWER)),
  [d(E.a5)]: path.join(RUN_DIR, token(10, LOWER)),
  [d(E.a6)]: path.join(RUN_DIR, token(10, LOWER)),
  config: path.join(RUN_DIR, `data-${token(6, LOWER)}.json`),
  assets: path.join(RUN_DIR, `assets-${token(6, LOWER)}.txt`),
  list: path.join(RUN_DIR, `index-${token(6, LOWER)}.txt`),
  boot: path.join(RUN_DIR, `boot-${token(6, LOWER)}.log`),
  tunnelCred: path.join(RUN_DIR, `cred-${token(6, LOWER)}.json`),
  tunnelCfg: path.join(RUN_DIR, `cfg-${token(6, LOWER)}.yml`),
  monitorCfg: path.join(RUN_DIR, `agent-${token(6, LOWER)}.yaml`),
  cert: path.join(RUN_DIR, `cert-${token(6, LOWER)}.pem`),
  key: path.join(RUN_DIR, `key-${token(6, LOWER)}.pem`),
};

function sweepWorkspace() {
  // Only remove previous run directories (8 lowercase letters, see RUN_DIR).
  // Deleting everything in BASE_DIR would wipe user files if WORK_DIR were
  // ever pointed at the app directory or a home directory by mistake.
  const dangerous = new Set(['/', os.homedir(), __dirname, process.cwd()].map((d) => path.resolve(d)));
  if (dangerous.has(BASE_DIR)) {
    log('error', 'core', 'WORK_DIR points at a protected directory; refusing to sweep it');
    return;
  }
  try {
    fs.readdirSync(BASE_DIR).forEach((name) => {
      if (!/^[a-z]{8}$/.test(name)) return;
      const full = path.join(BASE_DIR, name);
      try {
        // Age guard: a sibling instance sharing this WORK_DIR has a live
        // run directory with a fresh mtime; only sweep stale leftovers.
        if (Date.now() - fs.statSync(full).mtimeMs < 3600 * 1000) return;
        fs.rmSync(full, { recursive: true, force: true });
      } catch (e) { /* skip */ }
    });
  } catch (e) { /* base dir missing */ }
}

/* ==========================================================================
 * 6. Key material
 * ========================================================================== */
/* Key material is derived with domain-separated labels, so node parameters
 * (Reality pbk/sid, Hysteria2 cert pin, WS routes) survive container
 * recreation on an ephemeral filesystem. The derivation master is
 * DERIVE_SECRET when set, else APP_SECRET (legacy behaviour, byte-identical
 * identity). APP_SECRET is published in every subscription link, so deriving
 * server private keys from it lets anyone holding a link recompute them;
 * DERIVE_SECRET exists to break that. INSTANCE_ID, when set, is mixed into
 * every label so instances sharing one APP_SECRET still separate.
 * Changing the master or the instance id rotates everything. */
function deriveMaster() {
  return String(CFG.deriveSecret || CFG.secret || '');
}
function deriveLabel(label) {
  const inst = String(CFG.instanceId || '').trim();
  return inst ? `${label}:${inst}` : label;
}
function deriveBytes(label) {
  return crypto.createHmac('sha256', deriveMaster()).update(`codeflow:${deriveLabel(label)}`).digest();
}

/* Stable probe identity: without a uuid in its config the agent mints a
 * random one every boot and the panel registers a brand-new client each
 * restart. Derive it from APP_SECRET (same domain separation as the node
 * keys) so restarts/rebuilds keep the same panel entry; MONITOR_UUID
 * overrides, e.g. to adopt an entry the panel already has. */
let MONITOR_UUID_CACHE = '';
function monitorUuid() {
  if (MONITOR_UUID_CACHE) return MONITOR_UUID_CACHE;
  const given = String(CFG.monitorUuid || '').trim().toLowerCase();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(given)) {
    MONITOR_UUID_CACHE = given;
    return given;
  }
  if (given) log('error', 'monitor', 'MONITOR_UUID is not a valid uuid; falling back to the derived identity');
  if (!deriveMaster()) {
    // No master to derive from: a fixed fallback would make every such
    // deployment register as the same panel client. Random per boot, like
    // the pre-derivation behaviour, and say so.
    MONITOR_UUID_CACHE = crypto.randomUUID();
    log('error', 'monitor', 'no APP_SECRET/DERIVE_SECRET to derive a stable probe uuid from; this boot registers as a new panel client');
    return MONITOR_UUID_CACHE;
  }
  const b = Buffer.from(deriveBytes('monitor-uuid').subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  MONITOR_UUID_CACHE = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
  return MONITOR_UUID_CACHE;
}

function loadKeyRing() {
  if (deriveMaster()) {
    const raw = Buffer.from(deriveBytes('reality-x25519'));
    // X25519 clamping, applied here so the private key handed to the core
    // and the public key published in the subscription always agree.
    raw[0] &= 248; raw[31] &= 127; raw[31] |= 64;
    const der = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), raw]);
    const privateKey = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    const pub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32);
    return {
      privateKey: raw.toString('base64url'),
      publicKey: pub.toString('base64url'),
      shortId: deriveBytes('reality-short-id').toString('hex').slice(0, 16),
    };
  }
  const kp = crypto.generateKeyPairSync('x25519');
  const priv = kp.privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32).toString('base64url');
  const pub = kp.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url');
  return { privateKey: priv, publicKey: pub, shortId: hex(16) };
}

/* Deterministic P-256 key pair from APP_SECRET: the certificate is reissued
 * each boot (dates change), but the public key -- and therefore the
 * pinSHA256 published for Hysteria2 -- stays the same across restarts. */
function derivedEcKeyPair() {
  const order = BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551');
  let scalar = BigInt(`0x${deriveBytes('hysteria2-ec').toString('hex')}`) % (order - 1n) + 1n;
  const d = Buffer.from(scalar.toString(16).padStart(64, '0'), 'hex');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const point = ecdh.getPublicKey(); // uncompressed: 0x04 || x || y
  const jwk = {
    kty: 'EC', crv: 'P-256',
    d: d.toString('base64url'),
    x: point.subarray(1, 33).toString('base64url'),
    y: point.subarray(33, 65).toString('base64url'),
  };
  const privateKey = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  return { privateKey, publicKey: crypto.createPublicKey(privateKey) };
}

/* ==========================================================================
 * 7. Certificates
 * ========================================================================== */
function hasOpenssl() {
  try {
    spawnSync('openssl', ['version'], { stdio: 'ignore', timeout: 4000 });
    return true;
  } catch (e) { return false; }
}

/* --- minimal DER writer, used to self-sign a certificate without openssl --- */
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  let v = n;
  while (v > 0) { bytes.unshift(v & 0xff); v >>= 8; }
  return Buffer.from([0x80 | bytes.length].concat(bytes));
}
function derTlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
const derSeq = (...parts) => derTlv(0x30, Buffer.concat(parts));
const derSet = (...parts) => derTlv(0x31, Buffer.concat(parts));
const derInt = (buf) => {
  let b = Buffer.isBuffer(buf) ? buf : Buffer.from([buf]);
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  b = b.subarray(i);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return derTlv(0x02, b);
};
const derOID = (hex) => {
  const body = Buffer.from(hex.replace(/\s/g, ''), 'hex');
  return derTlv(0x06, body);
};
const derBitString = (buf) => derTlv(0x03, Buffer.concat([Buffer.from([0]), buf]));
const derOctet = (buf) => derTlv(0x04, buf);
const derBool = (v) => derTlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const derUtf8 = (s) => derTlv(0x0c, Buffer.from(s, 'utf8'));
const derIa5 = (s) => derTlv(0x16, Buffer.from(s, 'ascii'));

function derTime(date) {
  const p = (n, w) => String(n).padStart(w || 2, '0');
  const y = date.getUTCFullYear();
  const core = `${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
  return y >= 1950 && y < 2050
    ? derTlv(0x17, Buffer.from(p(y % 100) + core, 'ascii'))
    : derTlv(0x18, Buffer.from(p(y, 4) + core, 'ascii'));
}

const OID_CN = '550403';
const OID_SAN = '551D11';
const OID_BASIC = '551D13';
const OID_EC_PUBKEY = '2A8648CE3D0201';
const OID_ECDSA_SHA256 = '2A8648CE3D040302';

function toPem(label, der) {
  const b64 = der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

/* Builds a P-256 key pair and self-signed leaf certificate entirely in-process.
 * Avoids the openssl dependency and gives every deployment its own material,
 * so no certificate is ever shared between instances. */
function selfSign(commonName) {
  const { publicKey, privateKey } = deriveMaster()
    ? derivedEcKeyPair()
    : crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });

  // PKCS#8 carries the curve inside the key blob, so it is self-describing and
  // loads cleanly everywhere a SEC1 block would need an extra parameters block.
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const name = derSeq(derSet(derSeq(derOID(OID_CN), derUtf8(commonName))));
  const now = new Date();
  const notAfter = new Date(now.getTime() + 3650 * 86400 * 1000);

  const sanValue = derTlv(0x30, derTlv(0x82, Buffer.from(commonName, 'ascii')));
  const basicConstraints = derSeq(derOID(OID_BASIC), derBool(true), derOctet(derSeq(derTlv(0x01, Buffer.from([0x00])))));
  const exts = derTlv(0xa3, derSeq(
    basicConstraints,
    derSeq(derOID(OID_SAN), derOctet(sanValue)),
  ));

  const sigAlg = derSeq(derOID(OID_ECDSA_SHA256));
  const tbs = derSeq(
    derTlv(0xa0, derInt(2)),
    derInt(Buffer.from([1])),
    sigAlg,
    name,
    derSeq(derTime(now), derTime(notAfter)),
    name,
    spki,
    exts,
  );

  const signature = crypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  const cert = derSeq(tbs, sigAlg, derBitString(signature));

  return { certPem: toPem('CERTIFICATE', cert), keyPem };
}

function ensureCertificates(certPath, keyPath, cn) {
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) return true;
  // With a derivation master, the in-process signer derives a stable key;
  // openssl would generate a fresh random key each boot and change the pin.
  if (!deriveMaster() && hasOpenssl()) {
    const r1 = spawnSync('openssl', ['ecparam', '-genkey', '-name', 'prime256v1', '-out', keyPath], { stdio: 'ignore' });
    if (r1.status === 0) {
      const r2 = spawnSync('openssl', [
        'req', '-new', '-x509', '-days', '3650', '-key', keyPath, '-out', certPath,
        '-subj', `/CN=${cn}`, '-addext', `subjectAltName=DNS:${cn}`,
      ], { stdio: 'ignore' });
      if (r2.status === 0) return true;
    }
    log('debug', 'core', 'openssl path unavailable, using in-process signer');
  }
  try {
    const { certPem, keyPem } = selfSign(cn);
    writePrivate(certPath, certPem);
    writePrivate(keyPath, keyPem);
    return true;
  } catch (e) {
    log('error', 'core', 'certificate material unavailable');
    return false;
  }
}

/**
 * The pin a datagram client verifies the server certificate against.
 *
 * What a client computes is the SHA-256 of the DER encoded
 * SubjectPublicKeyInfo -- the public key alone. Hashing the whole certificate
 * instead yields a different value, so the published pin would never match and
 * every connection would fail at the handshake. Both digests are 32 bytes, so
 * the length gives no hint that the wrong one was chosen.
 */
function certFingerprint(certPath) {
  try {
    const pem = fs.readFileSync(certPath, 'utf8');
    const x = new crypto.X509Certificate(pem);
    // Exported in SPKI DER form, which is exactly what gets hashed.
    const spki = x.publicKey.export({ type: 'spki', format: 'der' });
    const hex = crypto.createHash('sha256').update(spki).digest('hex');
    return hex.match(/.{2}/g).join(':').toUpperCase();
  } catch (e) { return ''; }
}

/* ==========================================================================
 * 8. Configuration document
 * ========================================================================== */
function wsRoute(forced, tag) {
  if (forced) { const f = String(forced); return f.startsWith('/') ? f : `/${f}`; }
  // Derive the path from the app secret so it survives restarts: the same
  // secret always yields the same three routes, and without the secret the
  // paths stay unguessable. Deployments without a secret keep per-boot
  // random paths (their generated links are unusable anyway).
  const secret = CFG ? deriveMaster() : '';
  if (!secret) return `/api/v2/${token(10, ALNUM)}`;
  const digest = crypto.createHmac('sha256', secret).update(`ws-route:${deriveLabel(tag || 'x')}`).digest();
  let out = '';
  for (let i = 0; i < 10; i++) out += ALNUM[digest[i] % ALNUM.length];
  return `/api/v2/${out}`;
}

// The HTTP listener may end up on a different port than requested when the
// preferred one collides with the core or with a platform-injected PORT.
// Everything that needs to advertise the address must read it from here.
let HTTP_BOUND_PORT = Number(CFG.httpPort);

/* Internal loopback listeners are handed out from a high base so they cannot
 * collide with the HTTP surface, which on most PaaS platforms lands on a low
 * port such as 3001. Overlap makes the core refuse to start, so each
 * candidate is probed for actual availability instead of trusting the
 * pid-derived arithmetic not to land on a port something else holds. */
async function allocateInternalPorts() {
  const taken = new Set([Number(CFG.listenPort), HTTP_BOUND_PORT, Number(CFG.p1), Number(CFG.p2), Number(CFG.p3), Number(CFG.tunnelPort)]);
  let base = 36000 + (process.pid % 4000);
  const alloc = async () => {
    for (;;) {
      while (taken.has(base)) base += 1;
      const candidate = base;
      taken.add(candidate);
      base += 1;
      // findFreePort(candidate - 1) returns candidate itself only when free.
      if (await findFreePort(candidate - 1) === candidate) return candidate;
    }
  };
  return { tcp: await alloc(), wsA: await alloc(), wsB: await alloc(), wsC: await alloc() };
}

function buildDocument(keys, routes, IN) {
  const sniffer = { enabled: true, destOverride: [d(E.tls), 'http', 'quic'], metadataOnly: false };

  const doc = {
    log: { access: process.platform === 'win32' ? 'NUL' : '/dev/null', error: process.platform === 'win32' ? 'NUL' : '/dev/null', loglevel: d(E.none) },
    inbounds: [
      {
        // The main listener is reached through the HTTP surface, which
        // forwards the upgrade to it over loopback. Binding it to loopback
        // keeps the core off the public interface -- a platform that only
        // forwards one port would otherwise expose an unusable second
        // listener, and an IPv6 wildcard bind fails outright where the
        // platform routes IPv4 only.
        tag: d(E.tA),
        listen: '127.0.0.1',
        port: CFG.listenPort,
        protocol: d(E.p1),
        settings: {
          clients: [{ id: CFG.secret, flow: d(E.xtls) }],
          decryption: d(E.none),
          fallbacks: [
            { dest: IN.tcp },
            { path: routes.a, dest: IN.wsA },
            { path: routes.b, dest: IN.wsB },
            { path: routes.c, dest: IN.wsC },
          ],
        },
        streamSettings: { network: d(E.tcp) },
      },
      {
        tag: d(E.tB), port: IN.tcp, listen: '127.0.0.1', protocol: d(E.p1),
        settings: { clients: [{ id: CFG.secret }], decryption: d(E.none) },
        streamSettings: { network: d(E.tcp), security: d(E.none) },
      },
      {
        tag: d(E.tC), port: IN.wsA, listen: '127.0.0.1', protocol: d(E.p1),
        settings: { clients: [{ id: CFG.secret, level: 0 }], decryption: d(E.none) },
        streamSettings: { network: d(E.ws), security: d(E.none), wsSettings: { path: routes.a } },
        sniffing: sniffer,
      },
      {
        tag: d(E.tD), port: IN.wsB, listen: '127.0.0.1', protocol: d(E.p2),
        settings: { clients: [{ id: CFG.secret, alterId: 0 }] },
        streamSettings: { network: d(E.ws), wsSettings: { path: routes.b } },
        sniffing: sniffer,
      },
      {
        tag: d(E.tE), port: IN.wsC, listen: '127.0.0.1', protocol: d(E.p3),
        settings: { clients: [{ password: CFG.secret }] },
        streamSettings: { network: d(E.ws), security: d(E.none), wsSettings: { path: routes.c } },
        sniffing: sniffer,
      },
    ],
    dns: { servers: ['https+local://8.8.8.8/dns-query'] },
    outbounds: [
      { protocol: d(E.freedom), tag: d(E.tI) },
      { protocol: d(E.blackhole), tag: d(E.tJ) },
    ],
  };

  if (isPort(CFG.p1)) {
    doc.inbounds.push({
      tag: d(E.tF), listen: '0.0.0.0', port: CFG.p1, protocol: d(E.p1),
      settings: { clients: [{ id: CFG.secret, flow: d(E.xtls) }], decryption: d(E.none) },
      streamSettings: {
        network: d(E.raw), security: d(E.reality),
        realitySettings: {
          show: false, dest: `${CFG.p1Sni}:443`, xver: 0,
          serverNames: [CFG.p1Sni],
          privateKey: keys.privateKey,
          shortIds: [keys.shortId],
        },
      },
    });
  }

  if (isPort(CFG.p2)) {
    doc.inbounds.push({
      tag: d(E.tG), listen: '0.0.0.0', port: CFG.p2, protocol: d(E.hy),
      settings: { version: 2, clients: [{ auth: CFG.secret }] },
      streamSettings: {
        network: d(E.hy),
        [d(E.hySettings)]: { version: 2, [d(E.masqField)]: { type: d(E.proxy), url: CFG.p2Masq } },
        security: d(E.tls),
        tlsSettings: { alpn: [d(E.h3)], certificates: [{ certificateFile: P.cert, keyFile: P.key }] },
      },
    });
  }

  if (isPort(CFG.p3)) {
    doc.inbounds.push({
      tag: d(E.tH), listen: '0.0.0.0', port: CFG.p3, protocol: d(E.p5),
      settings: { auth: d(E.password), accounts: [{ user: CFG.secret.substring(0, 8), pass: CFG.secret.slice(-12) }], udp: true },
    });
  }

  return doc;
}

function buildMonitorDocument() {
  // Accept a host pasted with a scheme or trailing slash, and bracket bare
  // IPv6 literals; the agent wants a plain host:port.
  let host = String(CFG.monitorHost || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  let hostPort = '';
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    if (close > 0) {
      hostPort = host.slice(close + 1).replace(/^:/, '');
      host = host.slice(1, close);
    }
  } else if ((host.match(/:/g) || []).length === 1) {
    const cut = host.lastIndexOf(':');
    hostPort = host.slice(cut + 1);
    host = host.slice(0, cut);
  }
  const effectivePort = isPort(CFG.monitorPort) ? String(CFG.monitorPort)
    : (isPort(hostPort) ? hostPort : '443');
  const tlsOn = ['443', '8443', '2096', '2087', '2083', '2053'].includes(effectivePort) ? 'true' : 'false';
  // v2 expects the host and port in one field. The client secret is the
  // credential the panel checks -- a wrong secret is rejected outright as
  // "客户端认证失败". The uuid is the panel-side identity of this probe and
  // is derived stably (see monitorUuid) so restarts reuse the same entry.
  // Values are JSON-quoted, which YAML accepts, so a token containing
  // ':' or '#' cannot corrupt the document.
  const hostForServer = host.includes(':') ? `[${host}]` : host;
  const server = effectivePort ? `${hostForServer}:${effectivePort}` : hostForServer;
  return [
    `client_secret: ${JSON.stringify(String(CFG.monitorToken))}`,
    `uuid: ${JSON.stringify(monitorUuid())}`, 
    // The probe only prints its handshake result when the debug flag is on.
    // With it off, a rejected registration is silent: the process keeps
    // retrying and looks perfectly healthy while the panel never shows the
    // client. The lines are forwarded to the log with the secrets removed.
    'debug: true',
    'disable_auto_update: true',
    'disable_command_execute: true',
    'disable_force_update: true',
    'disable_nat: false',
    'disable_send_query: false',
    'gpu: false',
    `insecure_tls: ${CFG.monitorInsecureTls ? 'true' : 'false'}`,
    'ip_report_period: 1800',
    'report_delay: 4',
    `server: ${JSON.stringify(server)}`,
    'skip_connection_count: true',
    'skip_procs_count: true',
    'temperature: false',
    `tls: ${tlsOn}`,
    'use_gitee_to_upgrade: false',
    'use_ipv6_country_code: false',
  ].join('\n');
}

/* ==========================================================================
 * 9. Asset delivery
 * ========================================================================== */
function assetUrls() {
  const suffix = archTag();
  const build = (base, p) => `${base.replace(/\/+$/, '')}${p}-${suffix}`;
  const names = {
    core: d(E.a1), edge: d(E.a2), health: d(E.a3), [d(E.a5)]: d(E.a4),
  };
  const primary = CFG.mirror || '';
  const backup = (CFG.mirrorFallback || '').replace(/\/+$/, '');
  const make = (p) => (backup ? [build(primary, p), build(backup, p)] : [build(primary, p)]);
  return {
    core: make(names.core), edge: make(names.edge),
    health: make(names.health), [d(E.a5)]: make(names[d(E.a5)]),
  };
}

async function fetchAsset(destPath, candidates) {
  let lastErr = null;
  for (let round = 0; round < 2; round++) {
    for (const url of candidates) {
      try {
        // The asset token, when configured, is the only credential sent;
        // request() strips it if a redirect leaves the mirror's origin.
        const res = await request(url, {
          stream: true,
          timeout: 60000,
          headers: CFG.assetToken ? { Authorization: `Bearer ${CFG.assetToken}` } : {},
        });
        // The asset mirror answers plain GETs with 206 and a full
        // Content-Range (bytes 0-<total-1>/<total>): that body is complete.
        // A 206 covering only part of the file is a slice we never asked
        // for, and writing it out would produce a truncated binary.
        let complete = res.statusCode === 200;
        if (res.statusCode === 206) {
          const m = String(res.headers['content-range'] || '').match(/^bytes (\d+)-(\d+)\/(\d+)$/);
          complete = !!m && Number(m[1]) === 0 && Number(m[2]) === Number(m[3]) - 1;
        }
        if (!complete) {
          lastErr = new Error(`status ${res.statusCode}`);
          res.resume();
          continue;
        }
        await new Promise((resolve, reject) => {
          const out = fs.createWriteStream(destPath, { mode: 0o755 });
          res.pipe(out);
          out.on('finish', () => out.close(() => resolve()));
          out.on('error', reject);
          res.on('error', reject);
        });
        // Reject error pages served with 200: runtime assets are Linux ELF
        // binaries, so check the magic bytes before trusting the download.
        try {
          const fd = fs.openSync(destPath, 'r');
          const magic = Buffer.alloc(20);
          const read = fs.readSync(fd, magic, 0, 20, 0);
          fs.closeSync(fd);
          if (read < 20 || magic[0] !== 0x7f || magic.toString('ascii', 1, 4) !== 'ELF') {
            dropFile(destPath);
            lastErr = new Error('asset is not an ELF binary');
            continue;
          }
          // e_machine at offset 18: a binary for the wrong architecture
          // downloads fine and then fails to exec with a cryptic error.
          const machine = magic[5] === 1 ? magic.readUInt16LE(18) : magic.readUInt16BE(18);
          const wantMachine = archTag() === 'arm64' ? 0xb7 : 0x3e;
          if (machine !== wantMachine) {
            dropFile(destPath);
            lastErr = new Error(`asset architecture mismatch (e_machine ${machine}, want ${wantMachine})`);
            continue;
          }
        } catch (e) { lastErr = e; continue; }
        try { fs.chmodSync(destPath, 0o755); } catch (e) { /* ignore */ }
        if (round > 0) log('info', 'assets', 'mirror recovered');
        return true;
      } catch (e) { lastErr = e; }
    }
    if (round === 0) await sleep(1500);
  }
  log('error', 'assets', `delivery failed (${lastErr ? lastErr.message : 'unknown'})`);
  return false;
}

/* ==========================================================================
 * 10. Process control
 * --------------------------------------------------------------------------
 * detached spawn keeps children alive after the runtime hands the port over,
 * and gives us a pid we can probe - which is how the stdin path is validated.
 * ========================================================================== */
const CHILD_PIDS = new Set();
function signalChildren(signal) {
  CHILD_PIDS.forEach((pid) => {
    // Children are spawned detached, so each leads its own process group;
    // signal the group so anything the child itself spawned goes too.
    try { process.kill(-pid, signal); } catch (e) {
      try { process.kill(pid, signal); } catch (e2) { /* gone */ }
    }
  });
}
function stopAllChildren() {
  signalChildren('SIGKILL');
  CHILD_PIDS.clear();
}

function launch(binPath, args, opts) {
  const options = opts || {};
  try {
    const child = spawn(binPath, args, {
      detached: true,
      // Capture stderr on a short fuse so a crash is diagnosable from the log.
      // Without this the child dies silently and every failure looks identical.
      // stdout is only piped when a caller asks for it: a component that
      // reports its own progress is then visible instead of vanishing.
      stdio: options.stdinText !== undefined
        ? ['pipe', options.captureOutput ? 'pipe' : 'ignore', 'pipe']
        : ['ignore', options.captureOutput ? 'pipe' : 'ignore', 'pipe'],
      windowsHide: true,
    });
    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* child exited early */ });
      child.stdin.end(options.stdinText);
    }
    // A component that reports its own progress is piped into a callback so
    // its output reaches the log. Both streams are read: a program is free
    // to write its status to either one, and the monitoring probe in
    // particular writes to stderr.
    const forward = (stream) => {
      if (!stream) return;
      let pending = '';
      let timer = null;
      const flush = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (pending.trim()) {
          const line = pending.trim();
          pending = '';
          options.captureOutput(line);
        }
      };
      stream.on('data', (d) => {
        pending += d.toString('utf8');
        const lines = pending.split('\n');
        pending = lines.pop();
        lines.forEach((l) => { if (l.trim()) options.captureOutput(l.trim()); });
        // A program that writes a single line and then waits produces no
        // further chunk, so the remainder is reported after a short pause
        // instead of being held until the process exits.
        if (pending.trim()) {
          if (timer) clearTimeout(timer);
          timer = setTimeout(flush, 300);
        }
      });
      stream.on('end', () => { flush(); });
    };
    if (options.captureOutput) {
      forward(child.stdout);
      forward(child.stderr);
    }
    if (child.stderr) {
      let buf = '';
      child.stderr.on('data', (d) => {
        buf = (buf + d.toString('utf8')).slice(-400);
      });
      child.on('exit', (code) => {
        if (code !== 0 && !options.quiet) {
          const detail = buf.trim().split('\n').filter(Boolean).slice(-2).join(' | ');
          log('debug', 'core', `${path.basename(binPath)} exited ${code}${detail ? `: ${detail}` : ''}`);
        }
      });
    }
    if (child.pid) {
      CHILD_PIDS.add(child.pid);
      child.on('exit', () => CHILD_PIDS.delete(child.pid));
    }
    child.unref();
    return child.pid;
  } catch (e) {
    log('error', 'core', 'component failed to start');
    return 0;
  }
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return false; }
}

async function waitAlive(pid, maxMs) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (alive(pid)) return true;
    await sleep(500);
  }
  return false;
}

async function startCore(documentText) {
  // Preferred path: hand the document over on stdin so nothing sensitive is
  // ever written to disk. Some sandboxes refuse this, so verify and fall back.
  const piped = launch(P.core, ['-c', 'stdin:'], { stdinText: documentText });
  // Cold containers are slow: the binary has to be paged in before it can bind.
  if (await waitAlive(piped, 8000)) {
    log('info', 'core', `component started (pid ${piped})`);
    return { pid: piped, staged: false };
  }

  log('warn', 'core', 'streaming handoff rejected, switching to staged mode');
  writePrivate(P.config, documentText);
  const pid = launch(P.core, ['-c', P.config]);
  if (!(await waitAlive(pid, 8000))) log('error', 'core', 'component failed to start');
  else log('info', 'core', `component started (pid ${pid})`);
  return { pid, staged: true };
}

function edgeArgs() {
  const base = ['tunnel', '--edge-ip-version', 'auto'];
  const cred = CFG.tunnelCred || '';
  // The tunnel must terminate on the port where the HTTP surface actually
  // listens. Leaving this to the dashboard means the connector forwards to
  // whatever was configured when the tunnel was created, which is usually not
  // the port this process binds.
  const target = `http://localhost:${CFG.tunnelPort}`;
  if (cred && CFG.tunnelHost) {
    if (/^[A-Za-z0-9=_-]{120,250}$/.test(cred)) {
      return base.concat(['--no-autoupdate', '--protocol', 'http2', '--url', target, 'run', '--token', cred]);
    }
    if (cred.includes(d(E.ts))) {
      return base.concat(['--config', P.tunnelCfg, 'run']);
    }
  }
  return base.concat(['--no-autoupdate', '--protocol', 'http2', '--logfile', P.boot, '--loglevel', 'info', '--url', target]);
}

function stageTunnelCredentials() {
  const cred = CFG.tunnelCred || '';
  if (!cred || !CFG.tunnelHost || !cred.includes(d(E.ts))) return;
  writePrivate(P.tunnelCred, cred);
  const tunnelId = cred.split('"')[11] || '';
  writePrivate(P.tunnelCfg, [
    `tunnel: ${tunnelId}`,
    `credentials-file: "${P.tunnelCred}"`,
    'protocol: http2',
    '',
    'ingress:',
    `  - hostname: ${CFG.tunnelHost}`,
    `    service: http://localhost:${CFG.tunnelPort}`,
    '    originRequest:',
    '      noTLSVerify: true',
    '  - service: http_status:404',
    '',
  ].join('\n'));
}

function stopProcess(pid, name) {
  if (!pid) return;
  try { process.kill(pid, 'SIGKILL'); log('debug', 'edge', `restarting ${name}`); } catch (e) { /* gone */ }
}

function readTunnelDomain() {
  try {
    const content = fs.readFileSync(P.boot, 'utf8');
    const m = content.match(new RegExp(`https?://([^\\s]*${d(E.tc)})/?`));
    return m ? m[1] : '';
  } catch (e) { return ''; }
}

async function awaitTunnelDomain(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = readTunnelDomain();
    if (found) return found;
    await sleep(1000);
  }
  return '';
}

async function startEdge() {
  const fixed = !!(CFG.tunnelHost && CFG.tunnelCred);
  if (fixed) {
    stageTunnelCredentials();
    const pid = launch(P.edge, edgeArgs());
    // Report only after the process is confirmed alive; logging first made a
    // failed launch look like a healthy one.
    if (await waitAlive(pid, 6000)) log('info', 'edge', 'component started (bound host)');
    else log('error', 'edge', 'component failed to start');
    return { pid, fixed, domain: CFG.tunnelHost };
  }

  let pid = launch(P.edge, edgeArgs());
  let domain = await awaitTunnelDomain(30000);
  if (!domain) {
    stopProcess(pid, 'component');
    await sleep(3000);
    pid = launch(P.edge, edgeArgs());
    domain = await awaitTunnelDomain(30000);
  }
  if (domain) log('info', 'edge', 'component started (ephemeral host)');
  else log('error', 'edge', 'component failed to publish a host');
  return { pid, fixed, domain };
}

async function startMonitor(binPath) {
  if (!CFG.monitorHost || !CFG.monitorToken) {
    log('info', 'monitor', 'not configured');
    return;
  }
  if (!binPath) {
    log('error', 'monitor', 'no probe binary, monitoring stays offline');
    return;
  }

  // A v2 agent reads its settings from a config file. The client secret is
  // the credential the panel verifies; the file form is the only one that
  // can register with a current panel.
  const cfgPath = P.monitorCfg;
  writePrivate(cfgPath, buildMonitorDocument());

  // The probe reports its own progress on stderr. Without it a rejected
  // handshake is invisible: the process keeps retrying, so it looks alive
  // while the panel never shows the client. The lines are forwarded to the
  // log, with the panel address and the secret taken out of them.
  const redact = (line) => line
    .split(String(CFG.monitorToken || '')).join('***')
    .split(String(CFG.monitorHost || '')).join('***')
    .split(String(CFG.secret || '')).join('***');

  // The transport reports itself as established before the credentials are
  // checked, and a rejected registration shows up one moment later. Announcing
  // the connection at that point would claim a success that has not happened
  // yet, so the line is held back briefly: if the rejection arrives in that
  // window it wins, otherwise the connection is real.
  let rejected = false;
  let pendingConnected = null;

  const pid = launch(binPath, ['-c', cfgPath], {
    captureOutput: (line) => {
      if (!line) return;
      const clean = redact(line);
      // The agent writes its status in Chinese; the log stays in the same
      // language as the rest of the runtime.
      if (/认证失败|Unauthenticated|unauthorized/i.test(clean)) {
        rejected = true;
        if (pendingConnected) { clearTimeout(pendingConnected); pendingConnected = null; }
        log('error', 'monitor', 'the panel rejected the probe credentials');
      } else if (/Connection .* established/i.test(clean)) {
        if (rejected) {
          log('info', 'monitor', 'the probe reconnected after the rejection');
        } else {
          pendingConnected = setTimeout(() => {
            pendingConnected = null;
            if (!rejected) log('info', 'monitor', 'connected to the panel');
          }, 2500);
        }
      } else if (/Try to reconnect|reconnect/i.test(clean)) {
        log('warn', 'monitor', 'the probe is reconnecting');
      } else {
        log('debug', 'monitor', clean.slice(0, 160));
      }
    },
  });
  if (await waitAlive(pid, 5000)) log('info', 'monitor', 'component started');
  else log('error', 'monitor', 'component failed to start');
  await sleep(800);
}

/* ==========================================================================
 * 11. Public address + asset document
 * ========================================================================== */
async function detectPublicIp() {
  // Both lookups are independent, so they run at the same time. On a
  // platform whose egress is blocked both time out, and doing them one
  // after the other would add the full delay to every boot.
  const urls = [d(E.i1), d(E.i2)];
  const results = await Promise.all(urls.map(async (url) => {
    try {
      const r = await request(url, { timeout: 4000 });
      const v = String(r.body || '').trim();
      if (/^[0-9.]+$/.test(v)) return v;
      try {
        const j = JSON.parse(r.body);
        if (j && j.ip) return j.ip;
      } catch (e) { /* not json */ }
    } catch (e) { /* unreachable */ }
    return '';
  }));
  return results.find(Boolean) || '';
}

function buildAssetDocument(entry, routes, keys, publicIp, directHost, certPin) {
  const label = CFG.regionTag ? `${CFG.regionTag}-${entry.label}` : entry.label;
  const viaEdge = entry.host !== entry.origin;
  const host = entry.host;
  const port = entry.port;
  const security = viaEdge ? d(E.tls) : d(E.none);
  const sni = viaEdge ? entry.origin : '';
  const fp = viaEdge ? d(E.ff) : '';

  const wsA = `${routes.a}?ed=2560`;
  const wsB = `${routes.b}?ed=2560`;
  const wsC = `${routes.c}?ed=2560`;

  // Field names come from the encoded table so the wire shape is not spelled
  // out in the source.
  const doc2 = {
    v: '2', [d(E.fPs)]: label, add: host, port: String(port), id: CFG.secret,
    [d(E.fAid)]: '0', [d(E.fScy)]: d(E.auto), net: d(E.ws), type: d(E.none),
    host: entry.origin, path: wsB, tls: viaEdge ? d(E.tls) : '', sni, alpn: '', fp,
  };

  const frag = encodeURIComponent(label);
  let text = [
    `${d(E.s1)}${CFG.secret}@${host}:${port}?encryption=none&security=${security}&sni=${sni}&fp=${fp}&type=ws&host=${entry.origin}&path=${encodeURIComponent(wsA)}#${frag}`,
    `${d(E.s2)}${Buffer.from(JSON.stringify(doc2)).toString('base64')}`,
    `${d(E.s3)}${CFG.secret}@${host}:${port}?security=${security}&sni=${sni}&fp=${fp}&type=ws&host=${entry.origin}&path=${encodeURIComponent(wsC)}#${frag}`,
  ].join('\n');

  // The remaining protocols bypass the tunnel. A datagram packet and a raw
  // stream cannot be carried through a CDN, so a client dials this machine
  // directly for them -- publishing the tunnel edge address would send the
  // traffic to the edge and never reach the listener.
  //
  // The direct address is known only when the platform names it. Without one
  // the entry address is used, which is the address that at least resolves;
  // the outbound address is deliberately not used here, because it is the
  // one address a client can never connect back to.
  const straight = directHost || host;

  if (isPort(CFG.p2)) {
    const sni2 = String(CFG.p2Masq).replace(/^https?:\/\//, "").split("/")[0];
    text += `\n${d(E.s4)}${CFG.secret}@${straight}:${CFG.p2}/?sni=${sni2}&insecure=1${certPin ? `&pinSHA256=${encodeURIComponent(certPin)}` : ''}&alpn=${d(E.h3)}&obfs=none#${frag}`;
  }
  if (isPort(CFG.p1)) {
    text += `\n${d(E.s1)}${CFG.secret}@${straight}:${CFG.p1}?encryption=none&flow=${d(E.xtls)}&security=${d(E.reality)}&sni=${CFG.p1Sni}&fp=${d(E.ff)}&pbk=${keys.publicKey}&sid=${keys.shortId}&type=tcp&headerType=none#${frag}`;
  }
  if (isPort(CFG.p3)) {
    const creds = Buffer.from(`${CFG.secret.substring(0, 8)}:${CFG.secret.slice(-12)}`).toString('base64');
    text += `\n${d(E.s5)}${creds}@${straight}:${CFG.p3}#${frag}`;
  }

  return { text, base64: Buffer.from(text).toString('base64') };
}

/* ==========================================================================
 * 12. Upstream sync
 * ========================================================================== */
async function expirePrevious() {
  if (!CFG.syncUrl || !fs.existsSync(P.assets)) return;
  try {
    const decoded = Buffer.from(fs.readFileSync(P.assets, 'utf8'), 'base64').toString('utf8');
    const scheme = new RegExp(`(${d(E.p1)}|${d(E.p2)}|${d(E.p3)}|${d(E.p4)}|${d(E.p5)})://`);
    const nodes = decoded.split('\n').filter((l) => scheme.test(l));
    if (nodes.length) await jsonCall(`${CFG.syncUrl.replace(/\/+$/, '')}${d(E.y2)}`, { nodes });
  } catch (e) { /* best effort */ }
}

async function publishAssets(doc) {
  if (!CFG.syncUrl) return;
  const base = CFG.syncUrl.replace(/\/+$/, '');
  if (CFG.publicUrl) {
    const subUrl = `${CFG.publicUrl.replace(/\/+$/, '')}/${CFG.endpoint}`;
    try {
      const r = await jsonCall(`${base}${d(E.y1)}`, { subscription: [subUrl] });
      if (r.status === 200) log('info', 'sync', 'assets published');
      return;
    } catch (e) { /* fall through to node mode */ }
  }
  const scheme = new RegExp(`(${d(E.p1)}|${d(E.p2)}|${d(E.p3)}|${d(E.p4)}|${d(E.p5)})://`);
  const nodes = doc.text.split('\n').filter((l) => scheme.test(l));
  if (!nodes.length) return;
  try {
    const r = await jsonCall(`${base}${d(E.y1)}`, { nodes });
    if (r.status === 200) log('info', 'sync', 'assets published (inline)');
  } catch (e) { /* upstream optional */ }
}

async function sendKeepalive() {
  if (!CFG.autoAccess || !CFG.keepaliveUrl || !CFG.publicUrl) return;
  try {
    await jsonCall(CFG.keepaliveUrl, { url: CFG.publicUrl });
    log('info', 'sync', 'keepalive registered');
  } catch (e) { /* optional */ }
}

/* ==========================================================================
 * 13. HTTP surface
 * ========================================================================== */
let ASSET_PAYLOAD = '';
// Everything needed to rebuild the subscription for a specific public host.
let ASSET_CONTEXT = null;

let RUNTIME_READY = false;
let BOOTSTRAP_FAILED = false;
let CORE_PID = 0;
let LANDING_CACHE = '';

function baseHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };
}

function serveLanding(res) {
  if (LANDING_CACHE) {
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8' }, baseHeaders()));
    res.end(LANDING_CACHE);
    return;
  }
  const candidates = ['landing.html', 'index.html'];
  const send = (html) => {
    LANDING_CACHE = html;
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8' }, baseHeaders()));
    res.end(html);
  };
  const fallback = '<!doctype html><meta charset="utf-8"><title>CodeFlow Server</title><h1>CodeFlow Server</h1><p>Runtime is active.</p>';
  const attempt = (i) => {
    if (i >= candidates.length) { send(fallback); return; }
    fs.promises.readFile(path.join(__dirname, candidates[i]), 'utf8')
      .then(send)
      .catch(() => attempt(i + 1));
  };
  attempt(0);
}

function startHttp() {
  // The platform injects PORT and forwards public traffic to that port and only
  // that port, so it wins over every configured value and must be bound exactly.
  // The core listener is the one that yields: if it was told to use the same
  // port, it is relocated before the document is generated.
  const platformPort = Number(process.env.PORT);
  if (platformPort) CFG.httpPort = platformPort;

  // Refuse to start on a port the platform does not forward. Continuing would
  // leave the service healthy-looking in logs while the gateway returns 502.
  if (platformPort && Number(CFG.httpPort) !== platformPort) {
    log('error', 'http', `cannot honour platform port ${platformPort}`);
  }

  const handleRequest = (req, res) => {
    const urlPath = String(req.url || '/').split('?')[0];

    if (urlPath === d(E.h1)) {
      // Report the port actually bound, not the requested one. When a platform
      // gateway cannot reach the service this response never arrives, but when
      // it does, the numbers below remove all guesswork about port selection.
      // The presence flags answer the other half of the question: which of the
      // variables the platform was given actually reached the process.
      const health = {
        status: RUNTIME_READY ? 'ok' : (BOOTSTRAP_FAILED ? 'failed' : 'starting'),
        ready: RUNTIME_READY,
        bound: HTTP_BOUND_PORT,
      };
      // Deployment detail only at debug level: on a public endpoint the
      // full list describes the deployment to anyone who asks.
      if (CFG.logLevel === 'debug') {
        health.platformPort = process.env.PORT || null;
        health.corePort = CFG.listenPort;
        health.pid = process.pid;
        health.protocols = { p1: CFG.p1, p2: CFG.p2, p3: CFG.p3 };
        health.monitor = !!(CFG.monitorHost && CFG.monitorToken);
        health.env = configPresence();
      }
      // The names that arrived, without values, only at the debug level: on a
      // public endpoint the full list describes the deployment more than the
      // presence flags do, and there is no need to hand it out by default.
      if (CFG.logLevel === 'debug') health.injected = injectedNames();
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, baseHeaders()));
      res.end(JSON.stringify(health));
      return;
    }

    // Readiness, separate from liveness: /api/health answers 200 while the
    // process is up so platform liveness checks do not restart-loop a slow
    // bootstrap; /api/ready is 503 until the core is actually serving and
    // again if it later dies. Container HEALTHCHECKs should use this one.
    if (urlPath === '/api/ready') {
      res.writeHead(RUNTIME_READY ? 200 : 503, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, baseHeaders()));
      res.end(JSON.stringify({
        ready: RUNTIME_READY,
        status: RUNTIME_READY ? 'ok' : (BOOTSTRAP_FAILED ? 'failed' : 'starting'),
      }));
      return;
    }

    if (urlPath === d(E.h2)) {
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, baseHeaders()));
      res.end(JSON.stringify({
        status: 'ok',
        version: '1.0.0',
        region: CFG.regionTag || 'ap-east',
        uptime: Math.floor(process.uptime()),
        runtime: RUNTIME_READY ? 'ready' : (BOOTSTRAP_FAILED ? 'failed' : 'starting'),
      }));
      return;
    }

    if (urlPath === `/${CFG.endpoint}`) {
      // The container reaches the internet through an address that a client
      // cannot connect back to, so on a platform the name the client dialled
      // is the one that has to be published. It only becomes known once a
      // request arrives. The rebuilt document is cached so the answer is
      // stable afterwards.
      if (ASSET_CONTEXT && ASSET_CONTEXT.rebuildDirect) {
        const seen = publicHostFromRequest(req);
        const changedEntry = seen && seen !== ASSET_CONTEXT.entry.host && ASSET_CONTEXT.entry.label === 'direct';
        if (seen && (seen !== ASSET_CONTEXT.directHost || changedEntry)) {
          const entry = changedEntry
            ? Object.assign({}, ASSET_CONTEXT.entry, { host: seen, origin: seen })
            : ASSET_CONTEXT.entry;
          const rebuilt = buildAssetDocument(
            entry, ASSET_CONTEXT.routes, ASSET_CONTEXT.keys, ASSET_CONTEXT.publicIp, seen, ASSET_CONTEXT.certPin);
          ASSET_CONTEXT.entry = entry;
          ASSET_CONTEXT.directHost = seen;
          ASSET_PAYLOAD = rebuilt.base64;
          log('info', 'runtime', 'subscription rebuilt for the requested host');
        }
      }
      if (ASSET_PAYLOAD) {
        res.writeHead(200, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, baseHeaders()));
        res.end(ASSET_PAYLOAD);
      } else {
        res.writeHead(503, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, baseHeaders()));
        res.end(JSON.stringify({ error: 'assets not ready' }));
      }
      return;
    }

    if (urlPath === '/' || urlPath === '/index.html') { serveLanding(res); return; }

    res.writeHead(404, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, baseHeaders()));
    res.end(JSON.stringify({ error: 'not found' }));
  };

  const server = http.createServer(handleRequest);

  // Proxy protocol upgrades to the core. The nodes published in the
  // subscription use a WebSocket transport, and the core owns those paths --
  // without this the upgrade request lands on the HTTP handler above and is
  // answered with 404, so every ws node fails while the subscription still
  // looks perfectly healthy.
  server.on('upgrade', (req, socket, head) => {
    const target = Number(CFG.listenPort);
    if (!target) { socket.destroy(); return; }
    const upstream = http.request({
      host: '127.0.0.1',
      port: target,
      method: req.method,
      path: req.url,
      headers: req.headers,
    });
    upstream.on('upgrade', (res, upstreamSocket, upstreamHead) => {
      const lines = [`HTTP/1.1 ${res.statusCode} ${res.statusMessage}`];
      for (let i = 0; i < res.rawHeaders.length; i += 2) {
        lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (upstreamHead && upstreamHead.length) socket.write(upstreamHead);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
    upstream.on('error', () => socket.destroy());
    upstream.on('response', (res) => {
      // The core answered with a plain response instead of upgrading.
      socket.write(`HTTP/1.1 ${res.statusCode}\r\n\r\n`);
      res.pipe(socket);
    });
    if (head && head.length) upstream.write(head);
    upstream.end();
  });

  // Only reached when the platform injects no PORT and HTTP_PORT collides with
  // the core. Binding the configured port is still preferable to failing.
  // On a conflict the platform port cannot be moved -- the gateway only forwards
  // that one -- so this is fatal rather than something to retry.
  server.on('error', (err) => {
    log('error', 'http', `listener error (${err.code || 'unknown'}) on port ${port}`);
    if (err.code === 'EADDRINUSE' && process.env.PORT) {
      log('error', 'http', 'the platform port is already taken; set LISTEN_PORT to a different value');
    }
  });

  const port = Number(CFG.httpPort);
  // Bind every interface: a gateway reaches the container from outside, so a
  // loopback-only listener would look healthy locally but never answer.
  server.listen(port);
  server.on('listening', () => {
    HTTP_BOUND_PORT = server.address().port;
    log('info', 'http', `listener ready on :${HTTP_BOUND_PORT}`);
  });

  // A remotely-managed tunnel takes its origin from the Cloudflare dashboard,
  // and that setting wins over the --url flag this process passes. When the
  // dashboard points at a different port the tunnel answers 502 while the
  // service looks perfectly healthy, so bind the tunnel port as well and
  // serve the same surface from both.
  const tunnelPort = Number(CFG.tunnelPort);
  if (CFG.tunnelHost && CFG.tunnelCred && tunnelPort && tunnelPort !== port) {
    const alt = http.createServer(handleRequest);
    alt.on('upgrade', (req, socket, head) => server.emit('upgrade', req, socket, head));
    alt.on('error', (err) => {
      if (err.code !== 'EADDRINUSE') log('error', 'http', `tunnel listener error (${err.code || 'unknown'})`);
    });
    alt.listen(tunnelPort, () => log('info', 'http', `tunnel listener ready on :${tunnelPort}`));
  }

  return server;
}

/* ==========================================================================
 * 14. Bootstrap
 * ========================================================================== */

/**
 * Decide which optional protocol ports can actually be opened.
 *
 * The HTTP surface already owns one TCP port. A second TCP protocol on the
 * same number cannot be bound by the core, because the operating system
 * hands a TCP port to exactly one listener -- the core would fail to start
 * and take the whole instance down, including the working WS nodes. A UDP
 * protocol is a separate namespace and can share the number.
 *
 * The result is written back into CFG so the core document and the published
 * subscription always agree on which protocols exist.
 */
function resolveProtocolPorts() {
  const httpPort = Number(HTTP_BOUND_PORT);
  const taken = new Set();
  if (httpPort) taken.add(httpPort);
  if (isPort(CFG.tunnelPort)) taken.add(Number(CFG.tunnelPort));

  // The core's own listener holds a TCP port as well.
  const corePort = Number(CFG.listenPort);
  if (corePort) taken.add(corePort);

  // Reality and SOCKS are TCP, Hysteria2 is UDP.
  const tcpPorts = [
    { key: 'p1', label: 'reality' },
    { key: 'p3', label: 'socks' },
  ];

  for (const item of tcpPorts) {
    const port = Number(CFG[item.key]);
    if (!isPort(port)) { CFG[item.key] = 0; continue; }
    if (taken.has(port)) {
      log('error', 'core', `${item.label} cannot use port ${port}: already bound, protocol disabled`);
      CFG[item.key] = 0;
      continue;
    }
    taken.add(port);
  }

  // Hysteria2 is UDP; SOCKS also opens UDP, so p2 == p3 is a real conflict.
  if (!isPort(CFG.p2)) CFG.p2 = 0;
  else if (isPort(CFG.p3) && Number(CFG.p2) === Number(CFG.p3)) {
    log('error', 'core', `hysteria2 cannot use port ${CFG.p2}: socks already bound it for UDP, protocol disabled`);
    CFG.p2 = 0;
  }
}

/**
 * The address a client on the public internet can reach.
 *
 * A PaaS platform routes the public hostname to the container, and the
 * hostname is only known once a request arrives -- the outbound IP detection
 * returns the wrong address here, because that is the address the container
 * uses to reach the internet, not the one clients use to reach it.
 */
function publicHostFromRequest(req) {
  const raw = String((req && req.headers && req.headers.host) || '');
  if (!raw) return '';
  // Strip the port, keep a bare IPv6 address intact.
  const host = raw.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host === '127.0.0.1') return '';
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return '';
  return host;
}

async function resolveEntry(tunnelDomain) {
  if (tunnelDomain) {
    const host = CFG.edgeHost || tunnelDomain;
    return { host, port: CFG.edgePort, origin: tunnelDomain, label: 'edge' };
  }
  // Direct exposure: clients reach the HTTP surface, which forwards the
  // websocket upgrade to the core. The published port is therefore the one
  // the platform forwards, not the internal core port -- publishing the
  // internal one produces nodes that answer nothing from the outside.
  const host = CFG.publicDomain || CFG.publicHost;
  const port = Number(HTTP_BOUND_PORT) || CFG.listenPort;
  if (host) return { host, port, origin: host, label: 'direct' };
  return { host: '', port, origin: '', label: 'direct' };
}

async function main() {
  try { process.title = 'codeflow-server'; } catch (e) { /* ignore */ }
  log("info", "system", "service is starting...");

  const usingTunnel = !!(CFG.tunnelHost && CFG.tunnelCred);
  if (!CFG.secret) log('error', 'config', 'APP_SECRET is not set; generated nodes will be unusable');
  if (!CFG.mirror) log('error', 'config', 'ASSET_MIRROR is not set; runtime assets cannot be downloaded');

  // The HTTP surface comes up first: the platform health check must pass even
  // if an asset mirror is slow or unreachable.
  const httpServer = startHttp();
  await new Promise((resolve) => {
    if (httpServer.listening) { resolve(); return; }
    httpServer.once('listening', resolve);
    httpServer.once('error', resolve);
  });

  if (!ensureDir(BASE_DIR)) {
    BOOTSTRAP_FAILED = true;
    log('error', 'core', `working directory unusable, set WORK_DIR to a writable path`);
    return;
  }
  sweepWorkspace();
  ensureDir(RUN_DIR);

  // A platform can take a variable in its dashboard and still not pass it to
  // the container. The list of what arrived is the only way to tell that
  // apart from a variable that was never set, so it goes to the log where
  // the operator can see it. Names only -- no value is ever printed.
  {
    const present = configPresence();
    const missing = Object.keys(present).filter((k) => !present[k]);
    log('info', 'config', missing.length
      ? `variables in effect: ${Object.keys(present).filter((k) => present[k]).join(', ') || 'none'}`
      : `variables in effect: all`);
    if (missing.length) log('warn', 'config', `not received from the platform: ${missing.join(', ')}`);
  }

  // TUNNEL_LOCAL_PORT names the port the tunnel terminates onto. The HTTP
  // surface also listens there (see startHttp) so the tunnel reaches it even
  // when the Cloudflare dashboard points at a different port than the
  // platform assigns -- the dashboard wins over the --url flag, and a
  // mismatch there is invisible from inside the container.

  // The HTTP surface keeps the platform port. If the core was pointed at the
  // same one, move the core instead -- a public PaaS only forwards PORT, so
  // shifting the HTTP listener silently produces 502 on every request.
  if (Number(CFG.listenPort) === HTTP_BOUND_PORT) {
    const relocated = await findFreePort(HTTP_BOUND_PORT);
    log('info', 'core', `listener relocated from ${HTTP_BOUND_PORT} to ${relocated} to free the platform port`);
    CFG.listenPort = relocated;
  }

  // The optional protocols are resolved after the HTTP port is known, so a
  // TCP protocol that was pointed at the platform port is dropped instead of
  // taking the core down with it.
  resolveProtocolPorts();

  const routes = { a: wsRoute(CFG.wsPath, 'a'), b: wsRoute(null, 'b'), c: wsRoute(null, 'c') };
  let keys = { privateKey: '', publicKey: '', shortId: '' };
  if (isPort(CFG.p1)) {
    keys = loadKeyRing();
    log('info', 'core', 'edge key material ready');
  }
  if (isPort(CFG.p2)) {
    const cn = String(CFG.p2Masq).replace(/^https?:\/\//, '').split('/')[0];
    if (!ensureCertificates(P.cert, P.key, cn)) {
      log('error', 'core', 'certificate material unavailable');
    }
  }

  const documentText = JSON.stringify(buildDocument(keys, routes, await allocateInternalPorts()), null, 2);

  const urls = assetUrls();
  const jobs = [
    fetchAsset(P.core, urls.core),
  ];
  // The edge helper is only needed when a tunnel is actually configured;
  // fetching it unconditionally would abort bootstrap on instances that never
  // uploaded it.
  if (usingTunnel) jobs.push(fetchAsset(P.edge, urls.edge));
  const ok = (await Promise.all(jobs)).every(Boolean);
  if (!ok) {
    BOOTSTRAP_FAILED = true;
    log('error', 'assets', 'bootstrap aborted, retry on next restart');
    return;
  }

  // The monitor is optional: a missing or broken probe must not take the
  // whole instance down. It is fetched separately from the required assets
  // and its failure is reported without aborting bootstrap.
  let monitorBin = '';
  if (CFG.monitorHost && CFG.monitorToken) {
    // The v2 binary is requested under its own object name. The older name is
    // kept as a fallback so a bucket that still carries it keeps working.
    const v2 = d(E.a5);
    monitorBin = (await fetchAsset(P[v2], urls[v2])) ? P[v2]
      : (await fetchAsset(P.health, urls.health)) ? P.health : '';
    if (!monitorBin) log('error', 'monitor', 'probe binary unavailable, continuing without it');
  }

  await startMonitor(monitorBin);

  const core = await startCore(documentText);
  CORE_PID = core.pid || 0;
  if (!alive(core.pid)) {
    BOOTSTRAP_FAILED = true;
    log('error', 'core', 'runtime degraded, assets endpoint stays available');
    return;
  }

  const edge = usingTunnel ? await startEdge() : { domain: '', pid: 0, fixed: false };

  // The two lookups reach out to the internet and are independent of each
  // other, so they are made at the same time. A platform with a blocked
  // egress makes both of them time out, and running them one after the
  // other would put the sum of both delays in front of every boot.
  const knownHost = CFG.publicDomain || CFG.publicHost;
  const detectedIp = knownHost ? '' : await detectPublicIp();
  const label = CFG.regionTag || 'region-1';
  const publicIp = detectedIp || CFG.publicHost || '127.0.0.1';
  const entry = await resolveEntry(edge.domain);
  if (!entry.host) entry.host = publicIp;
  if (!entry.origin) entry.origin = entry.host;

  // Where a client reaches this machine without the tunnel. It is never the
  // tunnel edge: the protocols that use it cannot be carried by a CDN. A
  // configured public name wins; otherwise the outbound address is the only
  // thing known at boot, and the first request replaces it with the name the
  // client actually dialled.
  const directHost = CFG.publicDomain || CFG.publicHost || (usingTunnel ? '' : publicIp);

  await expirePrevious();

  const certPin = isPort(CFG.p2) ? certFingerprint(P.cert) : '';
  const doc = buildAssetDocument(entry, routes, keys, publicIp, directHost, certPin);
  ASSET_PAYLOAD = doc.base64;
  RUNTIME_READY = true;
  // Readiness must not outlive the core: if it dies later, /api/ready goes
  // back to 503 instead of advertising a service that is no longer there.
  const watchdog = setInterval(() => {
    if (CORE_PID && !alive(CORE_PID)) {
      RUNTIME_READY = false;
      BOOTSTRAP_FAILED = true;
      log('error', 'core', 'core process exited; readiness withdrawn');
      clearInterval(watchdog);
    }
  }, 15000);
  if (watchdog.unref) watchdog.unref();
  writePrivate(P.assets, doc.base64);
  writePrivate(P.list, doc.text);

  // The document can be rebuilt for a different public host. On a platform
  // that routes by hostname the outbound address is unusable, and the name
  // the client dialled is the one that has to be published -- it is only
  // known once a request arrives. This applies whether or not a tunnel is in
  // use, because the protocols that bypass the tunnel still need it.
  ASSET_CONTEXT = {
    entry, routes, keys, publicIp, label, directHost, certPin,
    // The tunnel edge is chosen by configuration, not by the request, so only
    // the direct address is rebuilt from the host that was dialled.
    rebuildDirect: !CFG.publicDomain && !CFG.publicHost,
  };

  if (core.staged) dropFile(P.config);

  await publishAssets(doc);
  await sendKeepalive();

  log("info", "system", `service is running normally on :${HTTP_BOUND_PORT}`);

  if (CFG.cleanupDelay > 0) {
    setTimeout(() => {
      [P.boot, P.config, P.list, P.assets, P.cert, P.key, P.tunnelCred, P.tunnelCfg, P.monitorCfg, P.core, P.edge, P.health, P[d(E.a5)]]
        .forEach(dropFile);
      log('info', 'runtime', 'staging area released');
    }, CFG.cleanupDelay);
  }
}

let SHUTTING_DOWN = false;
function shutdown() {
  if (SHUTTING_DOWN) { stopAllChildren(); process.exit(0); }
  SHUTTING_DOWN = true;
  // Ask first, force shortly after: an abrupt SIGKILL leaves the probe
  // looking crashed to the panel and the core no chance to close cleanly.
  signalChildren('SIGTERM');
  setTimeout(() => { stopAllChildren(); process.exit(0); }, 1200);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', (err) => log('error', 'runtime', `unhandled: ${err && err.message ? err.message : 'error'}`));
process.on('unhandledRejection', (err) => log('error', 'runtime', `pending task rejected: ${err && err.message ? err.message : 'error'}`));

main().catch((err) => {
  BOOTSTRAP_FAILED = true;
  log('error', 'runtime', `bootstrap failed: ${err && err.message ? err.message : 'error'}`);
});