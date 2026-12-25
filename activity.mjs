// Finds new commits and new repositories of OWNER and posts them to a Discord forum.
// This repo may be public, so logs and state must not contain names of other repos.
import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { buildPost, DiscordError, firstLine, sendPost } from './discord.mjs';

const OWNER = 'YinYani';
const STATE_FILE = 'state.json';
const PAGE = 100;
const BASES_MAX = 20;

class GitHubError extends Error {
  constructor(status) {
    super(`GitHub request failed (${status})`);
    this.status = status;
  }
}

// Branch names can be private too, so state stores only their hash.
export const branchKey = (repoId, name) =>
  createHash('sha256').update(`${repoId}:${name}`).digest('hex').slice(0, 16);

const toCommit = ({ sha, html_url, commit, author }) => ({
  id: sha,
  url: html_url,
  message: commit.message,
  author: { ...commit.author, username: author?.login },
  committer: commit.committer,
});

function createGitHub({ fetch, token, privateToken }) {
  async function get(path, auth) {
    let response;
    try {
      response = await fetch(`https://api.github.com${path}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          // Public data needs no token, but then the limit is 60 requests per hour.
          ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
          'User-Agent': 'christina-commits',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new GitHubError(error?.cause?.code ?? error?.name);
    }
    if (!response.ok) throw new GitHubError(response.status);
    return response.json();
  }

  async function getAll(path, auth) {
    const items = [];
    for (let page = 1; ; page++) {
      const part = await get(`${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE}&page=${page}`, auth);
      items.push(...part);
      if (part.length < PAGE) return items;
    }
  }

  const inRepo = (repo, path, load = get) =>
    load(`/repos/${repo.full_name}${path}`, repo.private ? privateToken : token);

  return {
    publicRepos: () => getAll(`/users/${OWNER}/repos?type=owner`, token),
    privateRepos: () => getAll('/user/repos?visibility=private&affiliation=owner', privateToken),
    branches: (repo) => inRepo(repo, '/branches', getAll),

    // Commits reachable from head but not from base. Null if they share no history or base is gone.
    async ahead(repo, base, head) {
      const path = `/compare/${base}...${head}?per_page=${PAGE}&page=`;
      let data;
      try {
        data = await inRepo(repo, `${path}1`);
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
      const total = data.total_commits;
      // Commits come oldest first, so the newest are on the last page.
      const { commits } = total > PAGE ? await inRepo(repo, path + Math.ceil(total / PAGE)) : data;
      return { base, total, commits: commits.map(toCommit).reverse(), rewritten: data.status === 'diverged' };
    },

    async history(repo, head, limit = PAGE) {
      const commits = (await inRepo(repo, `/commits?sha=${head}&per_page=${limit}`)).map(toCommit);
      return { commits, total: commits.length, more: commits.length === limit };
    },
  };
}

// Commits of a new branch that no known branch has.
async function newBranchCommits(github, repo, head, bases) {
  let result = null;
  for (const base of bases.slice(0, BASES_MAX)) {
    const next = await github.ahead(repo, base, head);
    if (!next) continue;
    if (result && result.total <= PAGE && next.total <= PAGE) {
      const ids = new Set(next.commits.map((commit) => commit.id));
      result.commits = result.commits.filter((commit) => ids.has(commit.id));
      result.total = result.commits.length;
    } else if (!result || next.total < result.total) {
      result = next;
    }
    if (result.total === 0) break;
  }
  return result ? { ...result, rewritten: false } : github.history(repo, head);
}

export async function run({ env, state, save, fetch = globalThis.fetch, sleep, log = console.log }) {
  const discordToken = env.DISCORD_BOT_TOKEN?.trim();
  const channelId = env.DISCORD_COMMITS_CHANNEL_ID?.trim();
  const tagId = env.DISCORD_COMMITS_TAG_ID?.trim();
  const privateToken = env.ACTIVITY_GITHUB_TOKEN?.trim();
  if (!discordToken || !channelId) {
    log('::notice::Skipped: DISCORD_BOT_TOKEN or DISCORD_COMMITS_CHANNEL_ID is not set');
    return true;
  }
  for (const [name, id] of Object.entries({ DISCORD_COMMITS_CHANNEL_ID: channelId, DISCORD_COMMITS_TAG_ID: tagId })) {
    if (id && !/^\d+$/.test(id)) {
      log(`::error::${name} must be a numeric Discord ID`);
      return false;
    }
  }
  const includePrivate = env.INCLUDE_PRIVATE?.trim() === 'true' && Boolean(privateToken);
  if (env.INCLUDE_PRIVATE?.trim() === 'true' && !privateToken) {
    log('::notice::Private repos are skipped: ACTIVITY_GITHUB_TOKEN is not set');
  }

  const github = createGitHub({ fetch, token: env.GITHUB_TOKEN?.trim(), privateToken });
  let ok = true;
  let stopped = false;

  function fail(where, error) {
    ok = false;
    const known = error instanceof GitHubError || error instanceof DiscordError;
    // Other messages could quote private data.
    const text = known ? error.message : `unexpected ${error?.name}`;
    log(`::error::${where}: ${text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
  }

  async function post(options) {
    try {
      await sendPost({ token: discordToken, channelId, post: buildPost({ ...options, tagId }), fetch, sleep });
    } catch (error) {
      // HTTP 400 is about this one post. Anything else would fail for the next posts too.
      stopped = error.status !== 400;
      throw error;
    }
  }

  const isWanted = (repo) =>
    !repo.fork &&
    repo.owner.login.toLowerCase() === OWNER.toLowerCase() &&
    repo.full_name.toLowerCase() !== env.GITHUB_REPOSITORY?.toLowerCase();

  // All or nothing: a repo missing from the baseline would be announced as new.
  async function baseline(repos) {
    const found = {};
    for (const repo of repos) {
      const branches = await github.branches(repo);
      found[repo.id] = Object.fromEntries(branches.map((b) => [branchKey(repo.id, b.name), b.commit.sha]));
    }
    Object.assign(state.repos, found);
    log(`Baseline recorded for ${repos.length} repos`);
  }

  async function announceRepo(repo, branches) {
    const main = branches.find((b) => b.name === repo.default_branch) ?? branches[0];
    const { commits, total, more } = main ? await github.history(repo, main.commit.sha) : {};
    await post({
      title: `Новый репозиторий: ${repo.name}`,
      repo,
      description: repo.description,
      branch: main?.name,
      note: main ? undefined : 'Пока пустой',
      commits,
      total,
      more,
    });
    state.repos[repo.id] = Object.fromEntries(branches.map((b) => [branchKey(repo.id, b.name), b.commit.sha]));
    await save(state);
  }

  async function checkBranch(repo, branch, branches) {
    const seen = state.repos[repo.id];
    const key = branchKey(repo.id, branch.name);
    const head = branch.commit.sha;
    const old = seen[key];
    if (old === head) return;

    let found;
    let note;
    if (old) {
      found = await github.ahead(repo, old, head);
      if (!found) {
        // The old commit is gone, so only the current one is certain.
        found = { ...(await github.history(repo, head, 1)), total: null, more: false, rewritten: true };
      }
      if (found.rewritten) note = 'История ветки переписана (force push)';
    } else {
      note = 'Новая ветка';
      const heads = branches.filter((b) => branchKey(repo.id, b.name) in seen).map((b) => b.commit.sha);
      found = await newBranchCommits(github, repo, head, [...new Set([...heads, ...Object.values(seen)])]);
    }

    if (found.total !== 0) {
      await post({
        title: `${repo.name}: ${firstLine(found.commits[0])}`,
        repo,
        branch: branch.name,
        note,
        commits: found.commits,
        total: found.total,
        more: found.more,
        compareUrl: found.base && `${repo.html_url}/compare/${found.base}...${head}`,
      });
    }
    seen[key] = head;
    await save(state);
  }

  async function checkRepo(repo) {
    const branches = await github.branches(repo);
    const isDefault = (b) => b.name === repo.default_branch;
    branches.sort((a, b) => isDefault(b) - isDefault(a));
    const seen = state.repos[repo.id];
    if (!seen) return announceRepo(repo, branches);
    // A used repo always has a default branch, so do not trust an empty answer.
    if (!branches.length) return;

    let failed = false;
    for (const branch of branches) {
      try {
        await checkBranch(repo, branch, branches);
      } catch (error) {
        failed = true;
        fail(`Repo ${repo.id}`, error);
        if (stopped) return;
      }
    }
    // Kept after a failure: a renamed branch still needs its old commit next time.
    if (failed) return;
    const current = new Set(branches.map((b) => branchKey(repo.id, b.name)));
    const deleted = Object.keys(seen).filter((key) => !current.has(key));
    for (const key of deleted) delete seen[key];
    if (deleted.length) await save(state);
  }

  async function checkRepos(repos) {
    for (const repo of repos) {
      if (stopped) return;
      try {
        await checkRepo(repo);
      } catch (error) {
        fail(`Repo ${repo.id}`, error);
      }
    }
  }

  try {
    const repos = (await github.publicRepos()).filter((repo) => repo.private === false && isWanted(repo));
    if (state) {
      await checkRepos(repos);
    } else {
      state = { version: 1, private: false, repos: {} };
      await baseline(repos);
      await save(state);
    }
  } catch (error) {
    fail('Public repos', error);
    return false;
  }

  try {
    if (includePrivate) {
      const repos = (await github.privateRepos()).filter((repo) => repo.private && isWanted(repo));
      if (state.private) {
        await checkRepos(repos);
      } else {
        // Just turned on: do not announce every existing private repo.
        await baseline(repos);
        state.private = true;
        await save(state);
      }
    } else if (state.private) {
      state.private = false;
      await save(state);
    }
  } catch (error) {
    fail('Private repos', error);
  }
  return ok;
}

async function loadState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, 'utf8'));
  } catch (error) {
    // Only a missing file means a first run. A broken one must not reset the baseline.
    if (error.code === 'ENOENT') return null;
    throw new Error(`Cannot read ${STATE_FILE}`);
  }
}

async function saveState(state) {
  await writeFile(`${STATE_FILE}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  await rename(`${STATE_FILE}.tmp`, STATE_FILE);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ok = await run({ env: process.env, state: await loadState(), save: saveState });
  process.exitCode = ok ? 0 : 1;
}
