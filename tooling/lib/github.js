/**
 * Opening a pull request against app/products.json.
 *
 * There is no function here that writes to main, and none that writes any path other
 * than the config. The agent's write surface is bounded by what this module can do,
 * not by what it is asked to do.
 */

import { Octokit } from '@octokit/rest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const CONFIG_PATH = 'app/products.json';
const BRANCH_PREFIX = 'product-config';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

/**
 * GITHUB_TOKEN if set, otherwise the token the gh CLI already holds. Falling back to
 * gh means the demo runs without anyone pasting a personal access token anywhere.
 */
export function resolveToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new Error(
      'No GitHub credentials. Set GITHUB_TOKEN, or run `gh auth login` so the server can borrow the gh CLI token.',
    );
  }
}

/** owner/repo from GITHUB_REPOSITORY, else from the git remote. */
export function resolveRepo() {
  if (process.env.GITHUB_REPOSITORY) {
    const [owner, repo] = process.env.GITHUB_REPOSITORY.split('/');
    if (owner && repo) return { owner, repo };
  }

  const url = execFileSync('git', ['-C', repoRoot, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
  const match = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/.exec(url);
  if (!match) throw new Error(`Cannot read owner/repo from git remote "${url}"`);
  return { owner: match[1], repo: match[2] };
}

/** product-config/2026-08-22-icici-tl-01, with a numeric suffix if that name is taken. */
function branchName(codes, stamp) {
  const slug = codes.slice(0, 2).join('-').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const suffix = codes.length > 2 ? `-and-${codes.length - 2}-more` : '';
  return `${BRANCH_PREFIX}/${stamp}-${slug}${suffix}`.slice(0, 240);
}

async function uniqueBranch(octokit, owner, repo, base) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    try {
      await octokit.git.getRef({ owner, repo, ref: `heads/${candidate}` });
    } catch (error) {
      if (error.status === 404) return candidate;
      throw error;
    }
  }
  throw new Error(`Could not find an unused branch name starting from ${base}`);
}

/**
 * Create a branch, write the config to it, and open a pull request.
 *
 * @param {{codes: string[], content: string, title: string, body: string, stamp: string}} input
 * @returns {Promise<{url: string, branch: string, number: number}>}
 */
export async function openConfigPullRequest({ codes, content, title, body, stamp }) {
  const octokit = new Octokit({ auth: resolveToken() });
  const { owner, repo } = resolveRepo();

  const { data: repoInfo } = await octokit.repos.get({ owner, repo });
  const baseBranch = repoInfo.default_branch;

  const { data: baseRef } = await octokit.git.getRef({ owner, repo, ref: `heads/${baseBranch}` });
  const branch = await uniqueBranch(octokit, owner, repo, branchName(codes, stamp));

  await octokit.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha: baseRef.object.sha });

  // The blob sha of the file as it exists on the base branch; required to update it.
  const { data: current } = await octokit.repos.getContent({
    owner, repo, path: CONFIG_PATH, ref: baseBranch,
  });

  await octokit.repos.createOrUpdateFileContents({
    owner, repo, branch,
    path: CONFIG_PATH,
    message: title,
    content: Buffer.from(content, 'utf8').toString('base64'),
    sha: current.sha,
  });

  const { data: pr } = await octokit.pulls.create({
    owner, repo, base: baseBranch, head: branch, title, body,
  });

  return { url: pr.html_url, branch, number: pr.number };
}
