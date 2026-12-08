#!/usr/bin/env node
// Build the board and publish site/ to the gh-pages branch (served by GitHub Pages).
// Meant for an always-on device on a home connection, because ESportsBattle's
// Cloudflare blocks datacenter IPs such as GitHub's runners.
//
//   node src/publish.js           build + publish once (for cron / systemd timer / Task Scheduler)
//   node src/publish.js --loop    run forever, every PUBLISH_INTERVAL_MIN minutes
//
// Env:
//   PUBLISH_INTERVAL_MIN  loop interval, default 10
//   PUBLISH_REMOTE        push URL, default: this checkout's `origin`
//   PAGES_BRANCH          default gh-pages
//   GITHUB_TOKEN          optional fine-grained token (Contents: read & write on this repo).
//                         Passed to git through environment config, never on the command line.
//                         Without it, git uses whatever credential helper the device has.
//   (all of these can also go in a .env file in the checkout)
//   AUTO_UPDATE           1 (default) = `git pull --ff-only` before each loop run, so code
//                         pushed to main goes live without touching the device. 0 = off.
//
// Each publish force-pushes a single commit, so gh-pages never builds up history.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// Optional .env in the checkout (KEY=VALUE per line). Real env vars win.
try {
  for (const line of readFileSync(join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch {}
const SITE = join(ROOT, process.env.SITE_DIR || 'site');
const BRANCH = process.env.PAGES_BRANCH || 'gh-pages';
const LOCK = join(ROOT, '.cache', 'publish.lock');
const LOCK_STALE_MS = 40 * 60_000;
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

/** Git with an optional token supplied through GIT_CONFIG_* env vars (git >= 2.31). */
function git(args, { cwd = ROOT, auth = false } = {}) {
  const env = { ...process.env };
  const token = process.env.GITHUB_TOKEN;
  if (auth && token) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  }
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout || '').trim().replace(/(Basic|token)\s+\S+/gi, '$1 ***')}`);
  return r.stdout.trim();
}

function takeLock() {
  mkdirSync(join(ROOT, '.cache'), { recursive: true });
  if (existsSync(LOCK) && Date.now() - statSync(LOCK).mtimeMs < LOCK_STALE_MS) {
    log(`another publish is running (lock ${LOCK}); skipping`);
    return false;
  }
  writeFileSync(LOCK, String(process.pid));
  return true;
}

export function publishOnce() {
  if (!takeLock()) return 0;
  try {
    const t0 = Date.now();
    // build-static.js exits 1 when the fetch fails but still writes site/ with the
    // last good board and an error banner. Publish it either way.
    const build = spawnSync(process.execPath, [join(ROOT, 'src', 'build-static.js')], { cwd: ROOT, stdio: 'inherit', env: process.env });
    if (!existsSync(join(SITE, 'index.html'))) throw new Error('build produced no site/');
    writeFileSync(join(SITE, '.nojekyll'), ''); // serve files as-is, no Jekyll

    const remote = process.env.PUBLISH_REMOTE || git(['remote', 'get-url', 'origin']);
    rmSync(join(SITE, '.git'), { recursive: true, force: true });
    git(['init', '-q', '-b', BRANCH], { cwd: SITE });
    git(['add', '-A'], { cwd: SITE });
    git(
      ['-c', 'user.name=efootball-board', '-c', 'user.email=efootball-board@users.noreply.github.com', 'commit', '-q', '-m', `board ${new Date().toISOString()}`],
      { cwd: SITE },
    );
    git(['push', '-q', '--force', remote, `HEAD:${BRANCH}`], { cwd: SITE, auth: true });
    rmSync(join(SITE, '.git'), { recursive: true, force: true });

    let rows = '?';
    try {
      rows = JSON.parse(readFileSync(join(SITE, 'board.json'), 'utf8')).rows.length;
    } catch {}
    log(`published ${rows} rows to ${BRANCH} in ${Math.round((Date.now() - t0) / 1000)}s${build.status ? ' (build reported an error; last good board kept)' : ''}`);
    return build.status ?? 1;
  } finally {
    rmSync(LOCK, { force: true });
  }
}

async function loop() {
  const minutes = Number(process.env.PUBLISH_INTERVAL_MIN || 10);
  const autoUpdate = process.env.AUTO_UPDATE !== '0';
  log(`publishing every ${minutes} min${autoUpdate ? ', pulling main first' : ''}`);
  for (;;) {
    const started = Date.now();
    if (autoUpdate) {
      try {
        const out = git(['pull', '--ff-only', '-q'], { auth: true });
        if (out) log(out);
      } catch (e) {
        log(`update skipped: ${e.message}`);
      }
    }
    // A child process per run, so code pulled from main takes effect immediately.
    spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { cwd: ROOT, stdio: 'inherit', env: process.env });
    const wait = Math.max(30_000, minutes * 60_000 - (Date.now() - started));
    await new Promise((r) => setTimeout(r, wait));
  }
}

const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
if (process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url))) {
  if (process.argv.includes('--loop')) {
    loop();
  } else {
    try {
      process.exitCode = publishOnce();
    } catch (e) {
      log(`publish failed: ${e.message}`);
      process.exitCode = 1;
    }
  }
}
