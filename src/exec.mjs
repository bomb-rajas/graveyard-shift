import { spawn } from 'node:child_process';

const CAPTURE_LIMIT = 1024 * 1024;
const liveChildren = new Map();

export async function killAll(graceMs = 5000) {
  const children = [...liveChildren.values()];
  for (const child of children) { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM'); else child.kill('SIGTERM'); } catch {} }
  if (children.length) await new Promise((resolve) => setTimeout(resolve, graceMs));
  for (const child of children) { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch {} }
  await Promise.all(children.map((child) => liveChildren.has(child.pid) ? new Promise((resolve) => child.once('close', resolve)) : Promise.resolve()));
}

function appendTail(current, chunk, maxBytes, encoding) {
  const value = encoding === 'buffer' ? Buffer.concat([current, chunk]) : current + chunk;
  if (maxBytes === Infinity || value.length <= maxBytes) return value;
  return encoding === 'buffer' ? value.subarray(value.length - maxBytes) : value.slice(-maxBytes);
}

function execute(cmd, args = [], { cwd, timeoutMs, env, maxBytes = CAPTURE_LIMIT, encoding = 'utf8', killGroupOnExit = false } = {}, input) {
  return new Promise((resolve) => {
    let stdout = encoding === 'buffer' ? Buffer.alloc(0) : '';
    let stderr = encoding === 'buffer' ? Buffer.alloc(0) : '';
    let timedOut = false;
    let settled = false;
    let timer;
    let child;

    const finish = (code, spawnError) => {
      if (settled) return;
      settled = true;
      if (child?.pid) liveChildren.delete(child.pid);
      clearTimeout(timer);
      resolve({ code: Number.isInteger(code) ? code : 1, stdout, stderr, timedOut, ...(spawnError ? { spawnError } : {}) });
    };

    const program = String(cmd).split('/').at(-1);
    const effectiveTimeout = timeoutMs ?? (program === 'git' || program === 'gh' ? 120000 : undefined);
    const childEnv = { ...process.env, ...(env ?? {}), ...(program === 'git' ? { GIT_TERMINAL_PROMPT: '0' } : {}) };
    try {
      child = spawn(cmd, args, { cwd, env: childEnv, detached: process.platform !== 'win32', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
      liveChildren.set(child.pid, child);
      if (killGroupOnExit && process.platform !== 'win32') {
        child.on('exit', () => {
          try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error; }
        });
      }
    } catch (error) {
      finish(1, error.code ?? 'UNKNOWN');
      return;
    }

    if (encoding !== 'buffer') {
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
    }
    child.stdout?.on('data', (chunk) => { stdout = appendTail(stdout, chunk, maxBytes, encoding); });
    child.stderr?.on('data', (chunk) => { stderr = appendTail(stderr, chunk, maxBytes, encoding); });
    child.on('error', (error) => {
      const message = encoding === 'buffer' ? Buffer.from(error.message) : error.message;
      stderr = appendTail(stderr, message, maxBytes, encoding);
      finish(1, error.code ?? 'UNKNOWN');
    });
    child.on('close', (code) => finish(code));
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }

    if (effectiveTimeout != null && effectiveTimeout >= 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {}
      }, effectiveTimeout);
    }
  });
}

export function run(cmd, args = [], options = {}) {
  return execute(cmd, args, options);
}

export function runWithInput(cmd, args, input, options = {}) {
  return execute(cmd, args, options, input);
}
