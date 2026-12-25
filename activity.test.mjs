import assert from 'node:assert/strict';
import { test } from 'node:test';
import { branchKey, run } from './activity.mjs';
import { buildPost } from './discord.mjs';

const SECRETS = ['discord-secret', 'github-secret', 'private-secret'];
const ENV = {
  DISCORD_BOT_TOKEN: SECRETS[0],
  DISCORD_COMMITS_CHANNEL_ID: '123',
  GITHUB_TOKEN: SECRETS[1],
  GITHUB_REPOSITORY: 'YinYani/christina-commits',
};
const PRIVATE_ENV = { ...ENV, ACTIVITY_GITHUB_TOKEN: SECRETS[2], INCLUDE_PRIVATE: 'true' };

// A small GitHub with real commit graphs, plus a Discord that records posts.
function world(env = ENV) {
  const w = { env, repos: [], commits: {}, posts: [], waits: [], logs: [], requests: [], replies: [], state: null, broken: null };

  w.repo = (id, name, extra = {}) => {
    const repo = {
      id, name, full_name: `YinYani/${name}`, html_url: `https://github.com/YinYani/${name}`,
      owner: { login: 'YinYani' }, private: false, fork: false, default_branch: 'main', description: null, heads: {}, ...extra,
    };
    w.repos.push(repo);
    return repo;
  };
  // Adds commits on top of a branch; "from" starts it at another commit (null for no parent).
  w.push = (repo, branch, messages, from = repo.heads[branch] ?? null) => {
    let parent = from;
    for (const message of messages) {
      const sha = (Object.keys(w.commits).length + 1).toString(16).padStart(40, '0');
      w.commits[sha] = { sha, parent, message };
      parent = sha;
    }
    repo.heads[branch] = parent;
    return parent;
  };
  const history = (sha) => {
    const list = [];
    for (let c = w.commits[sha]; c; c = w.commits[c.parent]) list.push(c);
    return list;
  };
  const api = ({ sha, message }) => ({
    sha, html_url: `https://github.com/c/${sha}`, author: { login: 'YinYani' },
    commit: { message, author: { name: 'YinYani', email: 'me@example.com' }, committer: { email: 'me@example.com' } },
  });

  function github(url, auth) {
    const page = Number(url.searchParams.get('page') ?? 1);
    const size = Number(url.searchParams.get('per_page'));
    const paged = (list) => [200, list.slice((page - 1) * size, page * size)];
    if (url.pathname === '/users/YinYani/repos') return paged(w.repos.filter((r) => !r.private));
    if (url.pathname === '/user/repos') {
      assert.equal(auth, `Bearer ${SECRETS[2]}`);
      return paged(w.repos.filter((r) => r.private));
    }
    const [, owner, name, kind, arg] = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/([^/]+)\/?(.*)$/);
    const repo = w.repos.find((r) => r.full_name === `${owner}/${name}`);
    assert.equal(auth, repo.private ? `Bearer ${SECRETS[2]}` : w.env.GITHUB_TOKEN && `Bearer ${SECRETS[1]}`);
    if (w.broken === name) return [500, {}];
    if (kind === 'branches') return paged(Object.entries(repo.heads).map(([n, sha]) => ({ name: n, commit: { sha } })));
    if (kind === 'commits') return paged(history(url.searchParams.get('sha')).map(api));
    assert.equal(kind, 'compare');
    const [base, head] = arg.split('...').map(history);
    if (!base.some((c) => head.includes(c))) return [404, {}];
    const ahead = head.filter((c) => !base.includes(c)).reverse();
    const behind = base.some((c) => !head.includes(c));
    const status = behind ? (ahead.length ? 'diverged' : 'behind') : 'ahead';
    return [200, { status, total_commits: ahead.length, commits: paged(ahead)[1].map(api) }];
  }

  w.run = async (extra = {}) => {
    w.posts = [];
    w.logs = [];
    const ok = await run({
      env: { ...w.env, ...extra },
      state: structuredClone(w.state),
      save: async (state) => { w.state = structuredClone(state); },
      log: (line) => w.logs.push(line),
      sleep: async (seconds) => { w.waits.push(seconds); },
      fetch: async (target, init) => {
        const url = new URL(target);
        w.requests.push(url.pathname);
        if (url.hostname === 'api.github.com') {
          const [status, body] = github(url, init.headers.Authorization);
          return new Response(JSON.stringify(body), { status });
        }
        assert.equal(target, 'https://discord.com/api/v10/channels/123/threads');
        const [status, body] = w.replies.shift() ?? [201, {}];
        if (status === 201) w.posts.push(JSON.parse(init.body));
        return new Response(JSON.stringify(body), { status });
      },
    });
    for (const secret of SECRETS) assert.ok(!w.logs.join().includes(secret), 'token leaked');
    return ok;
  };
  w.titles = () => w.posts.map((p) => p.name);
  return w;
}

async function withBaseline(env) {
  const w = world(env);
  const repo = w.repo(1, 'app');
  w.push(repo, 'main', ['old 1', 'old 2']);
  assert.equal(await w.run(), true);
  assert.deepEqual(w.posts, []);
  return { w, repo };
}

test('first run records a baseline, second run is quiet', async () => {
  const { w, repo } = await withBaseline();
  assert.deepEqual(w.state.repos, { 1: { [branchKey(1, 'main')]: repo.heads.main } });
  await w.run();
  assert.deepEqual(w.posts, []);
});

test('a failed baseline saves nothing', async () => {
  const w = world();
  w.push(w.repo(1, 'app'), 'main', ['a']);
  w.push(w.repo(2, 'bad'), 'main', ['b']);
  w.broken = 'bad';
  assert.equal(await w.run(), false);
  assert.equal(w.state, null);
});

test('posts new commits once', async () => {
  const { w, repo } = await withBaseline();
  const old = repo.heads.main;
  w.push(repo, 'main', ['new 1', 'new 2\n\nbody']);
  await w.run();
  assert.deepEqual(w.titles(), ['app: new 2']);
  const { content, allowed_mentions } = w.posts[0].message;
  assert.match(content, /\*\*Коммиты:\*\* 2\n- .*new 2 \(YinYani\)\n- .*new 1/);
  assert.ok(content.includes(`/compare/${old}...${repo.heads.main}`));
  assert.ok(!content.includes('old') && !content.includes('example.com'));
  assert.deepEqual(allowed_mentions, { parse: ['everyone'] });
  assert.ok(content.startsWith('@everyone\n'));
  await w.run();
  assert.deepEqual(w.posts, []);
});

test('counts large pushes and shows the newest commits', async () => {
  const { w, repo } = await withBaseline();
  w.push(repo, 'main', Array.from({ length: 250 }, (_, i) => `n${i + 1}`));
  await w.run();
  assert.deepEqual(w.titles(), ['app: n250']);
  const { content } = w.posts[0].message;
  assert.match(content, /\*\*Коммиты:\*\* 250\n/);
  const shown = content.split('\n').filter((line) => line.startsWith('- ')).length;
  assert.ok(content.includes(`Не показано коммитов: ${250 - shown}`));
  assert.ok(content.length <= 2000);
});

test('new branch: silent without new commits, otherwise only its own commits', async () => {
  const { w, repo } = await withBaseline();
  w.push(repo, 'copy', [], repo.heads.main);
  w.push(repo, 'one', ['f1'], repo.heads.main);
  w.push(repo, 'two', ['f2'], repo.heads.one);
  await w.run();
  assert.deepEqual(w.titles(), ['app: f1', 'app: f2']);
  assert.match(w.posts[1].message.content, /Новая ветка\n\*\*Коммиты:\*\* 1\n/);
});

test('renamed branch posts only new commits', async () => {
  const { w, repo } = await withBaseline();
  w.push(repo, 'trunk', ['after rename'], repo.heads.main);
  delete repo.heads.main;
  repo.default_branch = 'trunk';
  await w.run();
  assert.deepEqual(w.titles(), ['app: after rename']);
  assert.match(w.posts[0].message.content, /\*\*Коммиты:\*\* 1\n/);
  assert.deepEqual(Object.keys(w.state.repos[1]), [branchKey(1, 'trunk')]);
});

test('force push: rewritten, moved back, unrelated history', async () => {
  const { w, repo } = await withBaseline();
  const [last, first] = [repo.heads.main, w.commits[repo.heads.main].parent];
  w.push(repo, 'main', ['rewritten'], first);
  await w.run();
  assert.deepEqual(w.titles(), ['app: rewritten']);
  assert.match(w.posts[0].message.content, /force push/);

  repo.heads.main = first;
  await w.run();
  assert.deepEqual(w.posts, []);
  assert.equal(w.state.repos[1][branchKey(1, 'main')], first);

  w.push(repo, 'main', ['x', 'unrelated'], null);
  await w.run();
  assert.deepEqual(w.titles(), ['app: unrelated']);
  assert.equal(w.posts[0].message.content.split('\n- ').length, 2);
  assert.notEqual(last, repo.heads.main);
});

test('forgets deleted branches, ignores an empty branch list', async () => {
  const { w, repo } = await withBaseline();
  w.push(repo, 'tmp', ['t'], repo.heads.main);
  await w.run();
  delete repo.heads.tmp;
  await w.run();
  assert.deepEqual(w.posts, []);
  assert.deepEqual(Object.keys(w.state.repos[1]), [branchKey(1, 'main')]);

  repo.heads = {};
  assert.equal(await w.run(), true);
  assert.equal(Object.keys(w.state.repos[1]).length, 1);
});

test('announces new repos, including empty ones, and their first commits later', async () => {
  const { w } = await withBaseline();
  w.push(w.repo(2, 'full', { description: 'about *it*' }), 'main', ['init']);
  const empty = w.repo(3, 'empty');
  await w.run();
  assert.deepEqual(w.titles(), ['Новый репозиторий: full', 'Новый репозиторий: empty']);
  assert.match(w.posts[0].message.content, /about \\\*it\\\*[^]*init/);
  assert.match(w.posts[1].message.content, /Пока пустой/);
  w.push(empty, 'main', ['first']);
  await w.run();
  assert.deepEqual(w.titles(), ['empty: first']);
});

test('works without a GitHub token', async () => {
  const { GITHUB_TOKEN, ...env } = ENV;
  const { w, repo } = await withBaseline(env);
  w.push(repo, 'main', ['m']);
  w.requests = [];
  assert.equal(await w.run(), true);
  assert.deepEqual(w.titles(), ['app: m']);
  // The fake GitHub fails if an Authorization header is sent here.
  assert.equal(w.requests.filter((path) => !path.startsWith('/api/')).length, 3);
});

test('skips forks and this repo', async () => {
  const { w } = await withBaseline();
  w.push(w.repo(2, 'forked', { fork: true }), 'main', ['a']);
  w.push(w.repo(3, 'christina-commits'), 'main', ['b']);
  await w.run();
  assert.deepEqual(w.posts, []);
});

test('private repos need both settings', async () => {
  for (const env of [{ ...PRIVATE_ENV, INCLUDE_PRIVATE: '' }, { ...PRIVATE_ENV, ACTIVITY_GITHUB_TOKEN: '' }]) {
    const { w } = await withBaseline(env);
    w.push(w.repo(2, 'hidden', { private: true }), 'main', ['secret work']);
    await w.run();
    assert.deepEqual(w.posts, []);
    assert.ok(!w.requests.includes('/user/repos'));
    assert.deepEqual(Object.keys(w.state.repos), ['1']);
  }
});

test('private repos: baseline when turned on, no names in state or logs', async () => {
  const { w } = await withBaseline();
  const hidden = w.repo(2, 'hidden', { private: true });
  w.push(hidden, 'topsecret', ['old']);
  w.env = PRIVATE_ENV;
  await w.run();
  assert.deepEqual(w.posts, []);

  w.push(hidden, 'topsecret', ['work']);
  w.repo(3, 'hidden2', { private: true });
  await w.run();
  assert.deepEqual(w.titles(), ['hidden: work', 'Новый репозиторий: hidden2']);

  w.broken = 'hidden';
  assert.equal(await w.run(), false);
  assert.ok(!/hidden|topsecret/.test(JSON.stringify(w.state) + w.logs.join()));

  // Turned off and on again: work done in between stays quiet.
  w.broken = null;
  w.env = ENV;
  await w.run();
  w.push(hidden, 'topsecret', ['in between']);
  w.env = PRIVATE_ENV;
  await w.run();
  assert.deepEqual(w.posts, []);
});

test('Discord outage: sent posts are not repeated, the rest is retried', async () => {
  const { w, repo } = await withBaseline();
  w.push(repo, 'main', ['m']);
  w.push(repo, 'dev', ['d']);
  w.push(w.repo(2, 'other'), 'main', ['o']);
  w.replies = [[201, {}], [500, {}]];
  assert.equal(await w.run(), false);
  assert.deepEqual(w.titles(), ['app: m']); // stopped after the error
  assert.equal(await w.run(), true);
  assert.deepEqual(w.titles(), ['app: d', 'Новый репозиторий: other']);
});

test('HTTP 400 for one post does not block the others', async () => {
  const { w, repo } = await withBaseline();
  w.push(repo, 'main', ['m']);
  w.push(w.repo(2, 'other'), 'main', ['o']);
  w.replies = [[400, { code: 40067, message: 'tag' }]];
  assert.equal(await w.run(), false);
  assert.match(w.logs.join(), /DISCORD_COMMITS_TAG_ID/);
  assert.deepEqual(w.titles(), ['Новый репозиторий: other']);
});

test('429: waits retry_after, gives up after three retries or a long wait', async () => {
  const { w, repo } = await withBaseline();
  w.push(repo, 'main', ['m']);
  w.replies = Array(4).fill([429, { retry_after: 1.5 }]);
  assert.equal(await w.run(), false);
  assert.deepEqual(w.waits, [1.5, 1.5, 1.5]);
  w.replies = [[429, { retry_after: 1336 }]];
  assert.equal(await w.run(), false);
  w.replies = [[429, { retry_after: 2 }]];
  assert.equal(await w.run(), true);
  assert.deepEqual(w.titles(), ['app: m']);
  assert.deepEqual(w.waits, [1.5, 1.5, 1.5, 2]);
});

test('missing config is a notice, wrong ID is an error, tag is optional', async () => {
  const { w, repo } = await withBaseline();
  w.push(repo, 'main', ['m']);
  for (const name of ['DISCORD_BOT_TOKEN', 'DISCORD_COMMITS_CHANNEL_ID']) {
    assert.equal(await w.run({ [name]: '' }), true);
    assert.match(w.logs[0], /^::notice::/);
  }
  assert.equal(await w.run({ DISCORD_COMMITS_CHANNEL_ID: 'abc' }), false);
  await w.run({ DISCORD_COMMITS_TAG_ID: '456' });
  assert.deepEqual(w.posts[0].applied_tags, ['456']);
});

test('formatting: escapes markdown, hides emails, stays within limits', () => {
  const repo = { full_name: 'YinYani/app', html_url: 'https://github.com/YinYani/app' };
  const commit = (message, name = 'YinYani') => ({
    id: 'a'.repeat(40), url: `https://github.com/c/${'a'.repeat(40)}`, message, author: { name, email: 'me@example.com' },
  });
  const { content } = buildPost({ title: 't', repo, commits: [commit('**b** <@1> [x](https://e.co) `c`')], total: 1 }).message;
  assert.ok(content.includes('\\*\\*b\\*\\* \\<\\@1\\> \\[x\\]\\(https\\://e.co\\) \\`c\\`'));
  const hidden = buildPost({ title: 't', repo, commits: [commit('for me@example.com', 'me@example.com')], total: 1 });
  assert.ok(!JSON.stringify(hidden).includes('example.com'));
  for (const text of ['*'.repeat(500), '😀'.repeat(200)]) {
    const post = buildPost({ title: text, repo, description: text, branch: text, commits: Array(30).fill(commit(text)), total: 30 });
    assert.ok(post.name.length <= 100 && post.name.isWellFormed());
    assert.ok(post.message.content.length <= 2000 && post.message.content.isWellFormed());
    assert.match(post.message.content, /Не показано коммитов: \d+/);
  }
});
