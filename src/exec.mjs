import { spawn } from 'node:child_process';

export function run(cmd, args = [], { cwd, timeoutMs, env } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer;
    let child;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: Number.isInteger(code) ? code : 1, stdout, stderr, timedOut });
    };

    try {
      child = spawn(cmd, args, { cwd, env: env ? { ...process.env, ...env } : process.env, detached: process.platform !== 'win32' });
    } catch (error) {
      resolve({ code: 1, stdout, stderr: String(error), timedOut: false });
      return;
    }

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      stderr += error.message;
      finish(1);
    });
    child.on('close', (code) => finish(code));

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

export function runWithInput(cmd, args, input, options = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: Number.isInteger(code) ? code : 1, stdout, stderr, timedOut });
    };
    let child;
    try {
      child = spawn(cmd, args, { cwd: options.cwd, env: options.env ? { ...process.env, ...options.env } : process.env, detached: process.platform !== 'win32' });
    } catch (error) {
      resolve({ code: 1, stdout, stderr: String(error), timedOut: false });
      return;
    }
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { stderr += error.message; finish(1); });
    child.on('close', (code) => finish(code));
    child.stdin.end(input);
    if (options.timeoutMs != null && options.timeoutMs >= 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {}
      }, options.timeoutMs);
    }
  });
}
