// Discord forum posts: formatting and sending.

const API = 'https://discord.com/api/v10';
const TITLE_MAX = 100;
const BODY_MAX = 2000;
const COMMITS_MAX = 10;
const RETRIES_MAX = 3;
const WAIT_MAX_SECONDS = 60;
const SUPPRESS_EMBEDS = 1 << 2;

const HINTS = {
  10003: 'channel not found, check DISCORD_COMMITS_CHANNEL_ID',
  40067: 'this forum requires a tag, set DISCORD_COMMITS_TAG_ID',
  50001: 'the bot cannot see the channel, it needs View Channel',
  50013: 'the bot needs Send Messages in the forum channel',
};

export function truncate(text, max) {
  if (text.length <= max) return text;
  // Do not leave half of a surrogate pair before the ellipsis.
  return text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…';
}

// Drops control and text-direction characters.
const clean = (text) =>
  String(text ?? '').replace(/[\p{Cc}\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/gu, ' ').trim();

// Escaping ":" also stops bare links, "<" and "@" stop mentions.
export const escapeMarkdown = (text) => text.replace(/[\\`*_~|<>[\]()#@:]/g, '\\$&');

export function firstLine(commit) {
  let line = String(commit?.message ?? '').trim().split(/\r?\n/, 1)[0];
  for (const email of [commit?.author?.email, commit?.committer?.email]) {
    if (email) line = line.replaceAll(email, '…');
  }
  return clean(line) || 'Без описания';
}

function authorName(commit) {
  const name = clean(commit.author?.name);
  // Some people set their git name to an email address.
  if (name && !name.includes('@')) return name;
  return clean(commit.author?.username) || 'неизвестно';
}

const link = (label, url) =>
  `[${label}](<${url.replace(/[<>()\s]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`)}>)`;

// Commits are { id, message, url, author, committer }, newest first.
// "total" is null when the number of new commits is unknown.
export function buildPost({ title, repo, branch, note, description, commits = [], total = null, more = false, compareUrl, tagId }) {
  const about = clean(description);
  const plus = more ? '+' : '';
  const header = [
    '@everyone',
    `**Репозиторий:** ${link(escapeMarkdown(repo.full_name), repo.html_url)}`,
    ...(about ? [`**Описание:** ${escapeMarkdown(truncate(about, 300))}`] : []),
    ...(branch ? [`**Ветка:** ${escapeMarkdown(truncate(clean(branch), 100))}`] : []),
    ...(note ? [note] : []),
    ...(total === null ? [] : [`**Коммиты:** ${total}${plus}`]),
  ];
  const render = (lines) => {
    const left = (total ?? lines.length) - lines.length;
    return [
      ...header,
      ...lines,
      ...(left > 0 ? [`Не показано коммитов: ${left}${plus}`] : []),
      ...(compareUrl ? [link('Сравнить изменения', compareUrl)] : []),
    ].join('\n');
  };

  const lines = [];
  for (const commit of commits.slice(0, COMMITS_MAX)) {
    const text = escapeMarkdown(truncate(firstLine(commit), 100));
    const author = escapeMarkdown(truncate(authorName(commit), 40));
    const line = `- ${link(commit.id.slice(0, 7), commit.url)} ${text} (${author})`;
    if (render([...lines, line]).length > BODY_MAX) break;
    lines.push(line);
  }

  return {
    name: truncate(clean(title), TITLE_MAX),
    message: {
      content: render(lines),
      allowed_mentions: { parse: ['everyone'] },
      flags: SUPPRESS_EMBEDS,
    },
    ...(tagId ? { applied_tags: [tagId] } : {}),
  };
}

export class DiscordError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const wait = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

export async function sendPost({ token, channelId, post, fetch = globalThis.fetch, sleep = wait }) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(`${API}/channels/${channelId}/threads`, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'DiscordBot (https://github.com/YinYani, 1.0)',
        },
        body: JSON.stringify(post),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      // Not retried here: the post may already exist. The original message could quote the token.
      throw new DiscordError(`Discord request failed (${error?.cause?.code ?? error?.name ?? 'unknown'})`);
    }
    if (response.ok) return;

    const data = await response.json().catch(() => null);
    if (response.status === 429) {
      const seconds = Number(data?.retry_after ?? response.headers.get('retry-after') ?? 1);
      if (attempt >= RETRIES_MAX) throw new DiscordError(`Discord rate limit: gave up after ${RETRIES_MAX} retries`, 429);
      if (!(seconds >= 0 && seconds <= WAIT_MAX_SECONDS)) {
        throw new DiscordError(`Discord rate limit: asked to wait ${seconds}s, the limit is ${WAIT_MAX_SECONDS}s`, 429);
      }
      await sleep(seconds);
      continue;
    }

    const hint = response.status === 401 ? 'DISCORD_BOT_TOKEN is not valid' : HINTS[data?.code];
    const details = [
      `Discord returned HTTP ${response.status}`,
      data?.code ? `code ${data.code}` : '',
      data?.message ?? '',
      data?.errors ? JSON.stringify(data.errors) : '',
      hint ? `Hint: ${hint}` : '',
    ];
    throw new DiscordError(details.filter(Boolean).join('. ').replaceAll(token, '***'), response.status);
  }
}
