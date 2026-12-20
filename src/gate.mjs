import { run } from './exec.mjs';

export async function ensurePr({ repoDir, branch, title, body, gh = 'gh' }) {
  const listed = await run(gh, ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,url,state'], { cwd: repoDir });
  if (listed.code !== 0) throw new Error(`gh pr list failed: ${listed.stderr}`);
  const prs = JSON.parse(listed.stdout || '[]');
  if (prs.length) return { number: prs[0].number, url: prs[0].url, created: false };
  const created = await run(gh, ['pr', 'create', '--title', title, '--body', body, '--head', branch], { cwd: repoDir });
  if (created.code !== 0) throw new Error(`gh pr create failed: ${created.stderr}`);
  const viewed = await run(gh, ['pr', 'view', '--json', 'number,url'], { cwd: repoDir });
  if (viewed.code !== 0) throw new Error(`gh pr view failed: ${viewed.stderr}`);
  return { ...JSON.parse(viewed.stdout), created: true };
}

export async function waitGate({ sonar, projectKey, pr, timeoutMs = 600000, pollMs = 5000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const response = await sonar(`api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}&pullRequest=${encodeURIComponent(pr)}`);
    const status = response?.projectStatus?.status;
    if (status === 'OK' || status === 'ERROR') return { status, conditions: response.projectStatus.conditions ?? [] };
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return { status: 'TIMEOUT', conditions: [] };
}

export async function mergePr({ gh = 'gh', repoDir, number }) {
  const view = await run(gh, ['pr', 'view', String(number), '--json', 'state'], { cwd: repoDir });
  if (view.code !== 0) throw new Error(`gh pr view failed: ${view.stderr}`);
  if (JSON.parse(view.stdout || '{}').state === 'MERGED') return { merged: true };
  const merged = await run(gh, ['pr', 'merge', String(number), '--squash'], { cwd: repoDir });
  if (merged.code !== 0) throw new Error(`gh pr merge failed: ${merged.stderr}`);
  return { merged: true };
}
