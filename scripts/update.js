import { execFile, fork } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { migrate } from './update-migrations.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const configPath = join(root, 'config.js');
const stateDir = join(root, '.solarlink-updater');
const stateFile = join(stateDir, 'active.json');
const lockDir = join(stateDir, 'lock');
const shutdown = new AbortController();
const { signal } = shutdown;
const log = message => console.log('[updater] ' + message);
const run = promisify(execFile);
const sleep = ms => delay(ms, undefined, { signal });
const releaseName = /^release-[a-f0-9]{40}-[a-zA-Z0-9]{6}$/;
let app;
let config;
let port;

async function command(executable, args, cwd, timeout, label) {
  try {
    const result = await run(executable, args, {
      cwd, timeout, signal, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }
    });
    return result.stdout.trim();
  } catch (error) {
    signal.throwIfAborted();
    // Translate common checkout errors without logging raw Git output or credentials.
    if (label === 'git status') {
      const stderr = error.stderr ?? '';
      if (/not a git repository/i.test(stderr)) {
        throw new Error('No Git checkout found. Deploy a Git clone of SolarLink main and restore your live config.js.');
      }
      if (/dubious ownership/i.test(stderr)) {
        throw new Error('Git rejected checkout ownership. Check the Wisp user and checkout owner, or trust this exact checkout as the Wisp user.');
      }
      if (/permission denied/i.test(stderr)) {
        throw new Error('Git cannot read the checkout. Check that the Wisp user can access the repository and its .git directory.');
      }
    }
    const detail = error.killed ? 'timed out' : 'exit ' + (error.code ?? 'unknown');
    throw new Error(label + ' failed (' + detail + ')');
  }
}

const git = (...args) => command('git', args, root, 60000, 'git ' + args[0]);
const location = name => join(stateDir, name);
const commitOf = name => name.slice(8, 48);

async function saveState(state) {
  const temporary = stateFile + '.tmp';
  await writeFile(temporary, JSON.stringify(state) + '\n');
  await rename(temporary, stateFile);
}

async function readState() {
  let contents;
  try {
    contents = await readFile(stateFile, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const state = JSON.parse(contents);
  if (!releaseName.test(state.current) || (state.previous !== null && !releaseName.test(state.previous))) {
    throw new Error('Invalid active release state');
  }
  return state;
}

async function cleanReleases(state) {
  for (const name of await readdir(stateDir)) {
    if (name.endsWith('.tar') && releaseName.test(name.slice(0, -4))) {
      await rm(location(name), { force: true });
    }
    if (releaseName.test(name) && name !== state?.current && name !== state?.previous) {
      await rm(location(name), { recursive: true, force: true });
    }
  }
}

async function cleanCheckout() {
  if (await git('status', '--porcelain', '--untracked-files=no')) throw new Error('Git checkout has tracked local changes');
}

async function stage(commit) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Invalid release commit');
  const tracked = await git('ls-tree', '-r', '--name-only', commit);
  if (tracked.split(/\r?\n/).some(path => /^(config\.js|config\.local\.js|\.env|\.solarlink-updater)(\/|$)/i.test(path))) {
    throw new Error('Release tracks a local config or updater state path');
  }
  log('Preparing ' + commit.slice(0, 12));
  const directory = await mkdtemp(location('release-' + commit + '-'));
  const archive = directory + '.tar';
  try {
    await git('archive', '--format=tar', '--output=' + archive, commit);
    await command('tar', ['-xf', archive, '-C', directory], root, 60000, 'Release extraction');
  } finally {
    await rm(archive, { force: true });
  }
  const npmArgs = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  if (process.platform === 'win32') {
    await command('cmd.exe', ['/d', '/c', 'npm.cmd', ...npmArgs], directory, 240000, 'npm ci');
  } else {
    await command('npm', npmArgs, directory, 240000, 'npm ci');
  }
  await command(process.execPath, ['--check', 'server.js'], directory, 20000, 'Application syntax check');
  signal.throwIfAborted();
  await migrate(directory, config, log);
  signal.throwIfAborted();
  return directory.slice(stateDir.length + 1);
}

function start(directory) {
  const child = fork(join(directory, 'server.js'), [], {
    cwd: directory, execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, SOLARLINK_CONFIG_PATH: configPath }
  });
  const running = {
    child, done: false, listening: false,
    exit: new Promise(resolve => {
      const finish = () => {
        running.done = true;
        resolve();
      };
      child.once('close', finish);
      child.on('error', error => log('Application process error (' + error.code + ')'));
    })
  };
  child.on('message', message => {
    if (message === 'solarlink:listening') running.listening = true;
  });
  app = running;
  return running;
}

async function stop() {
  if (!app) return;
  const { child, exit, done } = app;
  if (!done) {
    child.kill('SIGTERM');
    await Promise.race([exit, delay(5000, undefined, { ref: false })]);
    if (!app.done) child.kill('SIGKILL');
  }
  await exit;
  app = undefined;
}

async function boot(directory) {
  const running = start(directory);
  const deadline = Date.now() + 30000;
  while (!running.done && Date.now() < deadline) {
    signal.throwIfAborted();
    if (running.listening) {
      const healthy = await fetch('http://127.0.0.1:' + port + '/health', {
        signal: AbortSignal.timeout(2000),
        redirect: 'error'
      }).then(async response => response.ok && (await response.json()).ok === true).catch(() => false);
      if (healthy && !running.done && !signal.aborted) {
        log('SolarLink ready on port ' + port + ' (/health OK)');
        return;
      }
    }
    await Promise.race([running.exit, sleep(500)]);
  }
  throw new Error('Application failed its startup health check');
}

async function target(current) {
  await cleanCheckout();
  if (await git('branch', '--show-current') !== 'main') throw new Error('Checkout must be on main');
  const origin = await git('remote', 'get-url', 'origin');
  if (!/^(https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)solaristechsvcs\/solarlink(?:\.git)?$/i.test(origin)) {
    throw new Error('origin must point to solaristechsvcs/solarlink on GitHub');
  }
  await git('fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main');
  const next = await git('rev-parse', 'refs/remotes/origin/main');
  if (next === current) return null;
  if (await git('merge-base', current, next) !== current) {
    throw new Error('Remote main is not a fast-forward from the active release');
  }
  return next;
}

async function supervise() {
  config = (await import(new URL('../config.js', import.meta.url))).default;
  port = Number(config.server.port || 3000);
  const interval = config.updater?.checkInterval ?? 60;
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 86400) {
    throw new Error('updater.checkInterval must be a whole number of seconds (1–86400)');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid server.port');
  let state = await readState();
  await cleanReleases(state);
  let retryAt = 0;
  let rejected;
  if (!state) {
    await cleanCheckout();
    const current = await stage(await git('rev-parse', 'HEAD'));
    await boot(location(current));
    state = { current, previous: null };
    await saveState(state);
  } else {
    try {
      await boot(location(state.current));
    } catch (error) {
      signal.throwIfAborted();
      if (!state.previous) throw error;
      rejected = commitOf(state.current);
      retryAt = Date.now() + 300000;
      log('Saved release failed readiness. Restoring ' + commitOf(state.previous).slice(0, 12));
      await stop();
      await boot(location(state.previous));
      state = { current: state.previous, previous: null };
      await saveState(state);
    }
  }

  const enabled = config.updater?.enabled !== false;
  log(enabled ? 'Polling GitHub main every ' + interval + ' seconds' : 'GitHub polling disabled');
  let pollAt = Date.now();
  while (!signal.aborted) {
    if (app.done) {
      log('Application exited. Restarting the active release in 5 seconds');
      await sleep(5000);
      await stop();
      try {
        await boot(location(state.current));
      } catch (error) {
        signal.throwIfAborted();
        log(error.message);
        await stop();
        // Allow the next poll to recover from a release that later stops booting.
        app = { done: true, exit: Promise.resolve() };
      }
    }
    if (enabled && Date.now() >= pollAt) {
      let next;
      try {
        next = await target(commitOf(state.current));
        if (next && (next !== rejected || Date.now() >= retryAt)) {
          const current = await stage(next);
          await stop();
          try {
            await boot(location(current));
            const updated = { current, previous: state.current };
            await saveState(updated);
            state = updated;
            log('Activated ' + next.slice(0, 12));
          } catch (error) {
            signal.throwIfAborted();
            await stop();
            log('Switch failed. Restoring ' + commitOf(state.current).slice(0, 12));
            try {
              await boot(location(state.current));
            } catch {
              await stop();
              app = { done: true, exit: Promise.resolve() };
            }
            throw error;
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if (next) {
          rejected = next;
          retryAt = Date.now() + 300000;
        }
        log('Update deferred: ' + error.message);
      }
      await cleanReleases(state).catch(() => log('Could not clean unused releases'));
      pollAt = Date.now() + interval * 1000;
    }
    await Promise.race([app.exit, sleep(Math.max(0, enabled ? pollAt - Date.now() : 60000))]);
  }
}

for (const event of ['SIGINT', 'SIGTERM']) process.on(event, () => shutdown.abort());

try {
  await mkdir(stateDir, { recursive: true });
  try {
    await mkdir(lockDir);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Updater lock exists. Check for another updater process');
    throw error;
  }
  try {
    await supervise();
  } finally {
    await stop();
    await rm(lockDir, { recursive: true, force: true });
  }
} catch (error) {
  if (!signal.aborted) {
    log(error.message);
    process.exitCode = 1;
  }
}
