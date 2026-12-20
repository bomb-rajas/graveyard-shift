import { run } from './exec.mjs';

export async function ensurePr({ repoDir, branch, title, body, gh = 'gh', ghRepo }) {
  if (!ghRepo) throw new Error('--gh-repo is required');
  const common = { cwd: repoDir, timeoutMs: 120000 };
  const listed = await run(gh, ['pr', 'list', '--head', branch, '--state', 'all', '--repo', ghRepo, '--json', 'number,url,state'], common);
  if (listed.code !== 0) throw new Error(`gh pr list failed: ${listed.stderr}`);
  const prs = JSON.parse(listed.stdout || '[]');
  if (prs.length) return { number: prs[0].number, url: prs[0].url, created: false };
  const created = await run(gh, ['pr', 'create', '--title', title, '--body', body, '--base', 'main', '--head', branch, '--repo', ghRepo], common);
  if (created.code !== 0) throw new Error(`gh pr create failed: ${created.stderr}`);
  const url = created.stdout.trim().split(/\s+/).at(-1);
  const number = Number(url?.match(/\/(\d+)$/)?.[1]);
  if (!number) throw new Error(`could not derive PR number from gh pr create output: ${created.stdout}`);
  return { number, url, created: true };
}

export async function waitGate({ sonar, projectKey, pr, timeoutMs = 900000, pollMs = 15000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    let response;
    try { response = await sonar(`api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}&pullRequest=${encodeURIComponent(pr)}`); }
    catch (error) { if (error.status === 404 || /\b404\b/.test(error.message ?? '')) { await new Promise((resolve) => setTimeout(resolve, pollMs)); continue; } throw error; }
    const status = response?.projectStatus?.status;
    if (status === 'OK' || status === 'ERROR') return { status, conditions: response.projectStatus.conditions ?? [] };
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return { status: 'TIMEOUT', conditions: [] };
}

export async function mergePr({ gh = 'gh', repoDir, number, ghRepo }) {
  if (!ghRepo) throw new Error('--gh-repo is required');
  const common = { cwd: repoDir, timeoutMs: 120000 };
  const view = await run(gh, ['pr', 'view', String(number), '--repo', ghRepo, '--json', 'state'], common);
  if (view.code !== 0) throw new Error(`gh pr view failed: ${view.stderr}`);
  if (JSON.parse(view.stdout || '{}').state === 'MERGED') return { merged: true };
  const merged = await run(gh, ['pr', 'merge', String(number), '--repo', ghRepo, '--squash', '--delete-branch'], common);
  if (merged.code !== 0) throw new Error(`gh pr merge failed: ${merged.stderr}`);
  return { merged: true };
}
