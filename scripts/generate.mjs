#!/usr/bin/env node
/**
 * Generates clickable light & dark SVG contribution cards and updates README.md
 * between <!-- CONTRIBUTIONS:START --> and <!-- CONTRIBUTIONS:END -->.
 *
 * Zero external dependencies — requires Node.js >= 20.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const CONFIG_PATH = join(ROOT, 'contributions.json');
const CARDS_DIR = join(ROOT, 'cards');
const README_PATH = join(ROOT, 'README.md');
const GRAPHQL_URL = 'https://api.github.com/graphql';
const REST_URL = 'https://api.github.com';
const USER_AGENT = 'dpusceddu-notable-contributions';

const START_MARKER = '<!-- CONTRIBUTIONS:START -->';
const END_MARKER = '<!-- CONTRIBUTIONS:END -->';

function getToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN.trim();
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
  } catch {
    throw new Error('Missing GITHUB_TOKEN (or GH_TOKEN), and `gh auth token` is unavailable.');
  }
}

async function graphql(token, query, variables = {}) {
  const res = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: {
      authorization: `bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub GraphQL HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  const json = await res.json();
  if (json.errors?.length && !json.data) {
    throw new Error(`GitHub GraphQL error: ${json.errors.map((e) => e.message).join('; ')}`);
  }
  return json.data;
}

async function restGet(token, path) {
  const res = await fetch(`${REST_URL}${path}`, {
    headers: {
      authorization: `bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': USER_AGENT,
    },
  });
  if (!res.ok) return null;
  return res.json();
}

async function fetchAvatarDataUri(url) {
  if (!url) return null;
  try {
    const sep = url.includes('?') ? '&' : '?';
    const res = await fetch(`${url}${sep}s=64`, { headers: { 'user-agent': USER_AGENT } });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || 'image/png';
    const b64 = Buffer.from(await res.arrayBuffer()).toString('base64');
    return `data:${ct};base64,${b64}`;
  } catch {
    return null;
  }
}

async function fetchCommittedRepos(token, login) {
  const repos = new Map();
  let after = null;
  while (true) {
    const data = await graphql(
      token,
      `query($login: String!, $after: String) {
        user(login: $login) {
          repositoriesContributedTo(
            first: 100
            after: $after
            contributionTypes: [COMMIT]
            includeUserRepositories: false
          ) {
            pageInfo { hasNextPage endCursor }
            nodes {
              nameWithOwner
              url
              stargazerCount
              isPrivate
              primaryLanguage { name color }
              owner { login avatarUrl __typename }
            }
          }
        }
      }`,
      { login, after },
    );
    const conn = data.user.repositoriesContributedTo;
    for (const r of conn.nodes) {
      if (!r || r.isPrivate) continue;
      if (r.owner.login.toLowerCase() === login.toLowerCase()) continue;
      repos.set(r.nameWithOwner.toLowerCase(), r);
    }
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return repos;
}

async function fetchPullRequests(token, login) {
  const prs = [];
  let after = null;
  while (true) {
    const data = await graphql(
      token,
      `query($login: String!, $after: String) {
        user(login: $login) {
          pullRequests(first: 100, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
            pageInfo { hasNextPage endCursor }
            nodes {
              number
              title
              url
              state
              createdAt
              mergedAt
              closedAt
              timelineItems(last: 5, itemTypes: [CLOSED_EVENT]) {
                nodes {
                  ... on ClosedEvent {
                    closer { __typename }
                  }
                }
              }
              repository {
                nameWithOwner
                url
                stargazerCount
                isPrivate
                primaryLanguage { name color }
                owner { login avatarUrl __typename }
              }
            }
          }
        }
      }`,
      { login, after },
    );
    const conn = data.user.pullRequests;
    for (const pr of conn.nodes) {
      if (!pr?.repository || pr.repository.isPrivate) continue;
      if (pr.repository.owner.login.toLowerCase() === login.toLowerCase()) continue;
      prs.push(pr);
    }
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return prs;
}

async function fetchIssueCountsByRepo(token, login) {
  const counts = new Map();
  let after = null;
  while (true) {
    const data = await graphql(
      token,
      `query($login: String!, $after: String) {
        user(login: $login) {
          issues(first: 100, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
            pageInfo { hasNextPage endCursor }
            nodes {
              repository {
                nameWithOwner
                isPrivate
                owner { login }
              }
            }
          }
        }
      }`,
      { login, after },
    );
    const conn = data.user.issues;
    for (const issue of conn.nodes) {
      const r = issue?.repository;
      if (!r || r.isPrivate) continue;
      if (r.owner.login.toLowerCase() === login.toLowerCase()) continue;
      const key = r.nameWithOwner.toLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return counts;
}

function closedByCommit(pr) {
  return (pr.timelineItems?.nodes || []).some((e) => e?.closer?.__typename === 'Commit');
}

function normalizeTitle(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function matchesDefaultBranchCommit(pr, commits) {
  if (!Array.isArray(commits) || commits.length === 0) return false;
  const prTitle = normalizeTitle(pr.title);
  const prRefRe = new RegExp(`(?<!\\w)#${pr.number}(?!\\d)`);
  return commits.some((c) => {
    const msg = c?.commit?.message || '';
    const headline = normalizeTitle(msg.split('\n')[0]);
    return prRefRe.test(msg) || (prTitle.length >= 8 && headline === prTitle);
  });
}

function escapeXml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatStars(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

/** Approximate rendered pixel width in system-ui sans-serif at given font size. */
function measureText(str, fontSize) {
  let units = 0;
  for (const ch of str) {
    if ('ilI1|!.,:;\'` '.includes(ch)) units += 0.34;
    else if ('fjrt()[]{}'.includes(ch)) units += 0.42;
    else if ('mwMW@#%&'.includes(ch)) units += 0.85;
    else if (ch >= 'A' && ch <= 'Z') units += 0.67;
    else units += 0.56;
  }
  return units * fontSize * 1.05;
}

function truncateToWidth(str, maxPx, fontSize) {
  if (measureText(str, fontSize) <= maxPx) return str;
  const ellipsis = '…';
  const target = maxPx - measureText(ellipsis, fontSize);
  let out = '';
  let w = 0;
  for (const ch of str) {
    const cw = measureText(ch, fontSize);
    if (w + cw > target) break;
    out += ch;
    w += cw;
  }
  return out.trimEnd() + ellipsis;
}

function slugify(nameWithOwner) {
  return nameWithOwner.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

const THEMES = {
  dark: {
    bg: '#0d1117',
    border: '#30363d',
    link: '#58a6ff',
    text: '#e6edf3',
    muted: '#8b949e',
    starIcon: '#8b949e',
    prBg: '#8957e529',
    prBorder: '#a371f766',
    prText: '#bc8cff',
    issueBg: '#30363d55',
    issueBorder: '#30363d',
    issueText: '#8b949e',
    avatarBg: '#161b22',
  },
  light: {
    bg: '#ffffff',
    border: '#d0d7de',
    link: '#0969da',
    text: '#1f2328',
    muted: '#57606a',
    starIcon: '#57606a',
    prBg: '#fbefff',
    prBorder: '#d8b9ff',
    prText: '#8250df',
    issueBg: '#f6f8fa',
    issueBorder: '#d0d7de',
    issueText: '#57606a',
    avatarBg: '#f6f8fa',
  },
};

function renderCardSvg(item, mode) {
  const t = THEMES[mode];
  const W = 410;
  const H = 106;
  const padX = 16;

  // Star display (top right, pixel-aligned to right edge)
  const starStr = formatStars(item.stars);
  const starTextW = Math.ceil(measureText(starStr, 12));
  const starIconX = W - padX - starTextW - 16;

  // Repo title (top left, next to avatar)
  const titleX = padX + 28;
  const titleMaxW = starIconX - titleX - 10;
  const repoLabel = truncateToWidth(item.repo, titleMaxW, 13.5);

  // Subtitle (PR title or commit summary)
  const subLabel = truncateToWidth(item.headline, W - padX * 2, 12.5);

  // Avatar clip radius: GitHub uses rounded square for orgs, circle for users
  const avatarRx = item.ownerIsOrg ? 5 : 10;
  const clipId = `av-${slugify(item.repo)}-${mode}`;

  // Bottom-right badges (right-to-left layout)
  const badgeY = 72;
  const badgeH = 22;
  let rightCursor = W - padX;
  const badgeSvgs = [];

  if (item.issueCount > 0) {
    const label = `${item.issueCount} ${item.issueCount === 1 ? 'issue' : 'issues'}`;
    const textW = Math.ceil(measureText(label, 11.5));
    const pillW = 20 + textW + 10;
    const x = rightCursor - pillW;
    rightCursor = x - 6;
    badgeSvgs.push(`
    <g transform="translate(${x}, ${badgeY})">
      <rect width="${pillW}" height="${badgeH}" rx="11" fill="${t.issueBg}" stroke="${t.issueBorder}" stroke-width="1"/>
      <g transform="translate(7, 5) scale(0.75)" fill="${t.issueText}">
        <path d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z"/>
        <path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z"/>
      </g>
      <text x="22" y="15" font-size="11.5" font-weight="500" fill="${t.issueText}">${escapeXml(label)}</text>
    </g>`);
  }

  {
    const prLabel = item.prCount > 0
      ? `${item.prCount} ${item.prCount === 1 ? 'PR' : 'PRs'}`
      : 'landed';
    const textW = Math.ceil(measureText(prLabel, 11.5));
    const pillW = 21 + textW + 10;
    const x = rightCursor - pillW;
    rightCursor = x - 6;
    badgeSvgs.push(`
    <g transform="translate(${x}, ${badgeY})">
      <rect width="${pillW}" height="${badgeH}" rx="11" fill="${t.prBg}" stroke="${t.prBorder}" stroke-width="1"/>
      <g transform="translate(7, 5) scale(0.75)" fill="${t.prText}">
        <path d="M5.45 5.154A4.25 4.25 0 0 0 9.25 7.5h1.378a2.251 2.251 0 1 1 0 1.5H9.25A5.734 5.734 0 0 1 5 7.123v3.505a2.25 2.25 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.95-.218ZM4.25 13.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm8.5-4.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM5 3.25a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Z"/>
      </g>
      <text x="22" y="15" font-size="11.5" font-weight="600" fill="${t.prText}">${escapeXml(prLabel)}</text>
    </g>`);
  }

  // Bottom-left language indicator
  const langSvg = item.language
    ? `<g transform="translate(${padX}, 78)">
      <circle cx="5" cy="5" r="4.5" fill="${escapeXml(item.language.color || t.muted)}"/>
      <text x="15" y="9" font-size="12" fill="${t.muted}">${escapeXml(item.language.name)}</text>
    </g>`
    : '';

  const avatarSvg = item.avatarDataUri
    ? `<clipPath id="${clipId}"><rect x="${padX}" y="15" width="20" height="20" rx="${avatarRx}"/></clipPath>
      <rect x="${padX}" y="15" width="20" height="20" rx="${avatarRx}" fill="${t.avatarBg}"/>
      <image href="${item.avatarDataUri}" x="${padX}" y="15" width="20" height="20" clip-path="url(#${clipId})" preserveAspectRatio="xMidYMid slice"/>`
    : `<rect x="${padX}" y="15" width="20" height="20" rx="${avatarRx}" fill="${t.border}"/>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeXml(item.repo)}: ${escapeXml(item.headline)}">
  <title>${escapeXml(item.repo)} — ${escapeXml(item.headline)}</title>
  <style>
    text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif; }
  </style>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="8" fill="${t.bg}" stroke="${t.border}" stroke-width="1"/>
  ${avatarSvg}
  <text x="${titleX}" y="30" font-size="13.5" font-weight="600" fill="${t.link}">${escapeXml(repoLabel)}</text>
  <g transform="translate(${starIconX}, 18)">
    <g transform="scale(0.82)" fill="${t.starIcon}">
      <path d="M8 .25a.75.75 0 0 1 .673.418l1.882 3.815 4.21.612a.75.75 0 0 1 .416 1.279l-3.046 2.97.719 4.192a.751.751 0 0 1-1.088.791L8 12.347l-3.766 1.98a.75.75 0 0 1-1.088-.79l.72-4.194L.818 6.374a.75.75 0 0 1 .416-1.28l4.21-.611L7.327.668A.75.75 0 0 1 8 .25Zm0 2.445L6.615 5.5a.75.75 0 0 1-.564.41l-3.097.45 2.24 2.184a.75.75 0 0 1 .216.664l-.528 3.084 2.769-1.456a.75.75 0 0 1 .698 0l2.77 1.456-.53-3.084a.75.75 0 0 1 .216-.664l2.24-2.183-3.096-.45a.75.75 0 0 1-.564-.41L8 2.694Z"/>
    </g>
  </g>
  <text x="${W - padX}" y="29.5" text-anchor="end" font-size="12" font-weight="500" fill="${t.muted}">${escapeXml(starStr)}</text>
  <text x="${padX}" y="54" font-size="12.5" fill="${t.muted}">${escapeXml(subLabel)}</text>
  ${langSvg}
  ${badgeSvgs.join('')}
</svg>
`;
}

function renderCardPictureHtml(item) {
  const slug = slugify(item.repo);
  const alt = escapeXml(`${item.repo} — ${item.headline}`);
  return [
    `  <a href="${item.linkUrl}">`,
    `    <picture>`,
    `      <source media="(prefers-color-scheme: dark)" srcset="./cards/${slug}-dark.svg" />`,
    `      <img src="./cards/${slug}-light.svg" width="49%" alt="${alt}" />`,
    `    </picture>`,
    `  </a>`,
  ].join('\n');
}

function renderGridHtml(items) {
  const rows = [];
  for (let i = 0; i < items.length; i += 2) {
    const pair = items.slice(i, i + 2).map(renderCardPictureHtml).join('\n');
    rows.push(`<p align="left">\n${pair}\n</p>`);
  }
  return rows.join('\n');
}

function buildReadmeBlock(items, maxVisible) {
  const visible = items.slice(0, maxVisible);
  const overflow = items.slice(maxVisible);
  const parts = [renderGridHtml(visible)];
  if (overflow.length > 0) {
    const label = `Show ${overflow.length} more contribution${overflow.length === 1 ? '' : 's'}`;
    parts.push(
      `<details>\n<summary>${label}</summary>\n<br />\n\n${renderGridHtml(overflow)}\n\n</details>`,
    );
  }
  return parts.join('\n\n');
}

async function main() {
  const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  const login = config.user;
  const minStars = config.minStars ?? 100;
  const maxVisible = config.maxVisible ?? 6;
  const includeOpenPrs = Boolean(config.includeOpenPrs);
  const includeIssueCounts = config.includeIssueCounts !== false;
  const hideSet = new Set((config.hide || []).map((s) => s.toLowerCase()));
  const pinList = (config.pin || []).map((s) => s.toLowerCase());
  const pinSet = new Set(pinList);

  const token = getToken();
  console.log(`Fetching contributions for @${login}...`);

  const [committedRepos, allPrs, issueCounts] = await Promise.all([
    fetchCommittedRepos(token, login),
    fetchPullRequests(token, login),
    includeIssueCounts ? fetchIssueCountsByRepo(token, login) : Promise.resolve(new Map()),
  ]);

  // Group PRs by repo
  const prsByRepo = new Map();
  for (const pr of allPrs) {
    const key = pr.repository.nameWithOwner.toLowerCase();
    if (!prsByRepo.has(key)) prsByRepo.set(key, []);
    prsByRepo.get(key).push(pr);
  }

  // Candidate repos: any repo with a MERGED PR (or OPEN if enabled), OR a COMMIT on default branch
  const repoKeys = new Set([...committedRepos.keys(), ...prsByRepo.keys()]);
  const candidates = [];

  for (const key of repoKeys) {
    if (hideSet.has(key)) continue;

    const repoPrs = prsByRepo.get(key) || [];
    const mergedPrs = repoPrs.filter((p) => p.state === 'MERGED');
    const openPrs = includeOpenPrs ? repoPrs.filter((p) => p.state === 'OPEN') : [];
    const hasDefaultBranchCommit = committedRepos.has(key);

    const acceptedPrs = [...mergedPrs, ...openPrs];
    // Handle upstream mirror / cherry-pick workflows (e.g. NSA Ghidra) where a commit
    // lands on the default branch and GitHub marks the PR as CLOSED instead of MERGED.
    // Only count a closed PR if GitHub links its closing commit OR it matches one of
    // the author's landed commits on the default branch (so rejected PRs stay excluded).
    if (hasDefaultBranchCommit) {
      const closedPrs = repoPrs.filter((p) => p.state === 'CLOSED');
      const needsCommitLookup = closedPrs.filter((p) => !closedByCommit(p));
      let repoCommits = null;
      if (needsCommitLookup.length > 0) {
        const [owner, name] = committedRepos.get(key).nameWithOwner.split('/');
        repoCommits = await restGet(token, `/repos/${owner}/${name}/commits?author=${encodeURIComponent(login)}&per_page=100`);
      }
      for (const pr of closedPrs) {
        if (closedByCommit(pr) || matchesDefaultBranchCommit(pr, repoCommits)) {
          acceptedPrs.push(pr);
        }
      }
    }

    if (acceptedPrs.length === 0 && !hasDefaultBranchCommit) continue;

    const repoMeta = committedRepos.get(key) || repoPrs[0].repository;
    if (repoMeta.stargazerCount < minStars && !pinSet.has(key)) continue;

    let headline = '';
    let linkUrl = repoMeta.url;

    if (acceptedPrs.length > 0) {
      // Most recent accepted PR first
      acceptedPrs.sort((a, b) => new Date(b.mergedAt || b.closedAt || b.createdAt) - new Date(a.mergedAt || a.closedAt || a.createdAt));
      headline = acceptedPrs[0].title;
      linkUrl = acceptedPrs.length === 1
        ? acceptedPrs[0].url
        : `${repoMeta.url}/pulls?q=${encodeURIComponent(`author:${login}`)}`;
    } else {
      // Direct commit without PR
      const [owner, name] = repoMeta.nameWithOwner.split('/');
      const commits = await restGet(token, `/repos/${owner}/${name}/commits?author=${encodeURIComponent(login)}&per_page=1`);
      headline = commits?.[0]?.commit?.message?.split('\n')[0] || 'Committed to default branch';
      linkUrl = `${repoMeta.url}/commits?author=${encodeURIComponent(login)}`;
    }

    candidates.push({
      key,
      repo: repoMeta.nameWithOwner,
      url: repoMeta.url,
      linkUrl,
      stars: repoMeta.stargazerCount,
      ownerIsOrg: repoMeta.owner.__typename === 'Organization',
      avatarUrl: repoMeta.owner.avatarUrl,
      language: repoMeta.primaryLanguage,
      headline,
      prCount: acceptedPrs.length,
      issueCount: includeIssueCounts ? (issueCounts.get(key) || 0) : 0,
    });
  }

  // Sort: pinned first (in pin order), then by star count descending
  candidates.sort((a, b) => {
    const pi = pinList.indexOf(a.key);
    const pj = pinList.indexOf(b.key);
    if (pi !== -1 || pj !== -1) {
      if (pi === -1) return 1;
      if (pj === -1) return -1;
      return pi - pj;
    }
    return b.stars - a.stars;
  });

  // Fetch avatars in parallel
  await Promise.all(
    candidates.map(async (item) => {
      item.avatarDataUri = await fetchAvatarDataUri(item.avatarUrl);
    }),
  );

  // Clean & write SVG cards
  mkdirSync(CARDS_DIR, { recursive: true });
  for (const file of readdirSync(CARDS_DIR)) {
    if (file.endsWith('.svg')) unlinkSync(join(CARDS_DIR, file));
  }

  for (const item of candidates) {
    const slug = slugify(item.repo);
    writeFileSync(join(CARDS_DIR, `${slug}-dark.svg`), renderCardSvg(item, 'dark'));
    writeFileSync(join(CARDS_DIR, `${slug}-light.svg`), renderCardSvg(item, 'light'));
  }

  // Update README.md between markers
  if (existsSync(README_PATH)) {
    const readme = readFileSync(README_PATH, 'utf8');
    const startIdx = readme.indexOf(START_MARKER);
    const endIdx = readme.indexOf(END_MARKER);
    if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
      throw new Error(`README.md is missing ${START_MARKER} ... ${END_MARKER} markers.`);
    }
    const block = buildReadmeBlock(candidates, maxVisible);
    const updated =
      readme.slice(0, startIdx + START_MARKER.length) +
      '\n' +
      block +
      '\n' +
      readme.slice(endIdx);
    writeFileSync(README_PATH, updated);
  }

  console.log(`Generated ${candidates.length} contribution cards (${candidates.length * 2} SVGs):`);
  for (const c of candidates) {
    const iss = c.issueCount ? `, ${c.issueCount} issue(s)` : '';
    console.log(`  - ${c.repo} (${formatStars(c.stars)}★) [${c.prCount} PR(s)${iss}] -> ${c.linkUrl}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
