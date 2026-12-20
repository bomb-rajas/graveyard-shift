import { spawn } from 'node:child_process';

const CAPTURE_LIMIT = 1024 * 1024;

function appendTail(current, chunk) {
  const value = current + chunk;
  return value.length > CAPTURE_LIMIT ? value.slice(-CAPTURE_LIMIT) : value;
}

function execute(cmd, args = [], { cwd, timeoutMs, env } = {}, input) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer;
    let child;

    const finish = (code, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: Number.isInteger(code) ? code : 1, stdout, stderr, timedOut, ...(spawnError ? { spawnError } : {}) });
    };

    try {
      child = spawn(cmd, args, { cwd, env: env ? { ...process.env, ...env } : process.env, detached: process.platform !== 'win32', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (error) {
      finish(1, error.code ?? 'UNKNOWN');
      return;
    }

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout = appendTail(stdout, chunk); });
    child.stderr?.on('data', (chunk) => { stderr = appendTail(stderr, chunk); });
    child.on('error', (error) => {
      stderr = appendTail(stderr, error.message);
      finish(1, error.code ?? 'UNKNOWN');
    });
    child.on('close', (code) => finish(code));
    if (input !== undefined) child.stdin.end(input);

    if (timeoutMs != null && timeoutMs >= 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {}
      }, timeoutMs);
    }
  });
}

export function run(cmd, args = [], options = {}) {
  return execute(cmd, args, options);
}

export function runWithInput(cmd, args, input, options = {}) {
  return execute(cmd, args, options, input);
}
