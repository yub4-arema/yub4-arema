// プロフィール README の統計カードを GitHub API から作って assets/cards/ に書き出す
// 使い方: GITHUB_TOKEN=... node scripts/generate-cards.mjs [ユーザー名]
// 見た目はポートフォリオ (yub4-arema-portfolio) の白地の部分に合わせる: ink 1色、細い線で区切る、Zen Kaku Gothic New
import { mkdir, readFile, writeFile } from "node:fs/promises";

const USER = process.argv[2] ?? process.env.GITHUB_USER ?? "yub4-arema";
const TOKEN = process.env.GITHUB_TOKEN;
const UTC_OFFSET = 9;
const OUT = new URL("../assets/cards/", import.meta.url);

if (!TOKEN) throw new Error("GITHUB_TOKEN が必要です");

async function gql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

// ---------- データ集め ----------

async function fetchData() {
  const base = await gql(
    `query($login: String!) {
      user(login: $login) {
        id name login createdAt
        pullRequests { totalCount }
        issues { totalCount }
        repositoriesContributedTo(contributionTypes: [COMMIT, PULL_REQUEST, ISSUE, REPOSITORY]) { totalCount }
        contributionsCollection {
          contributionYears
          contributionCalendar { weeks { contributionDays { date contributionCount } } }
        }
      }
    }`,
    { login: USER },
  );
  const user = base.user;

  // 公開・自分の・フォークでないリポジトリ
  const repos = [];
  let cursor = null;
  do {
    const d = await gql(
      `query($login: String!, $after: String) {
        user(login: $login) {
          repositories(first: 100, after: $after, ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false) {
            totalCount
            pageInfo { hasNextPage endCursor }
            nodes { nameWithOwner stargazerCount primaryLanguage { name } }
          }
        }
      }`,
      { login: USER, after: cursor },
    );
    const page = d.user.repositories;
    repos.push(...page.nodes);
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);

  // 年ごとのコントリビューションとコミット数の合計
  const years = user.contributionsCollection.contributionYears;
  const yearQuery = years
    .map(
      (y) => `y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") {
        totalCommitContributions restrictedContributionsCount
        contributionCalendar { totalContributions }
      }`,
    )
    .join("\n");
  const yearData = (await gql(`query($login: String!) { user(login: $login) { ${yearQuery} } }`, { login: USER })).user;
  let totalContributions = 0;
  let totalCommits = 0;
  for (const y of years) {
    totalContributions += yearData[`y${y}`].contributionCalendar.totalContributions;
    totalCommits += yearData[`y${y}`].totalCommitContributions;
  }

  // 過去1年のコミット: 時間帯と言語を数える (各リポジトリの既定ブランチのみ)
  const since = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
  const contributed = await gql(
    `query($login: String!) {
      user(login: $login) {
        contributionsCollection {
          commitContributionsByRepository(maxRepositories: 100) {
            repository { name owner { login } primaryLanguage { name } }
          }
        }
      }
    }`,
    { login: USER },
  );
  const hours = Array(24).fill(0);
  const commitLanguages = new Map();
  for (const { repository: r } of contributed.user.contributionsCollection.commitContributionsByRepository) {
    let after = null;
    do {
      const d = await gql(
        `query($owner: String!, $name: String!, $author: ID!, $since: GitTimestamp!, $after: String) {
          repository(owner: $owner, name: $name) {
            defaultBranchRef { target { ... on Commit {
              history(first: 100, after: $after, since: $since, author: { id: $author }) {
                pageInfo { hasNextPage endCursor }
                nodes { committedDate }
              }
            } } }
          }
        }`,
        { owner: r.owner.login, name: r.name, author: user.id, since, after },
      );
      const history = d.repository?.defaultBranchRef?.target?.history;
      if (!history) break;
      for (const { committedDate } of history.nodes) {
        hours[(new Date(committedDate).getUTCHours() + UTC_OFFSET) % 24] += 1;
        const lang = r.primaryLanguage?.name;
        if (lang) commitLanguages.set(lang, (commitLanguages.get(lang) ?? 0) + 1);
      }
      after = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
    } while (after);
  }

  const repoLanguages = new Map();
  for (const r of repos) {
    const lang = r.primaryLanguage?.name;
    if (lang) repoLanguages.set(lang, (repoLanguages.get(lang) ?? 0) + 1);
  }

  const days = user.contributionsCollection.contributionCalendar.weeks.flatMap((w) => w.contributionDays);

  return {
    login: user.login,
    name: user.name ?? user.login,
    createdAt: new Date(user.createdAt),
    publicRepos: repos.length,
    stars: repos.reduce((s, r) => s + r.stargazerCount, 0),
    prs: user.pullRequests.totalCount,
    issues: user.issues.totalCount,
    contributedTo: user.repositoriesContributedTo.totalCount,
    totalContributions,
    totalCommits,
    days,
    hours,
    repoLanguages,
    commitLanguages,
  };
}

// ---------- 描画 ----------

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fmt = (n) => (n >= 10000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString("en-US"));

// 4 等分した目盛りがきりのいい数になる最大値
function niceMax(v) {
  const raw = Math.max(1, v) / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5, 10]) {
    const step = m * pow;
    if (step >= raw && Number.isInteger(step)) return step * 4;
  }
  return 40 * pow;
}

// <img> で表示される SVG は外のフォントを読めないので、ASCII だけに絞ったフォントを埋め込む
const fontData = async (file) =>
  (await readFile(new URL(`./fonts/${file}`, import.meta.url))).toString("base64");
const FONT_REGULAR = await fontData("ZenKakuGothicNew-Regular-ascii.woff2");
const FONT_BOLD = await fontData("ZenKakuGothicNew-Bold-ascii.woff2");

// ポートフォリオの global.css / 各コンポーネントと同じ値
//   ink #111111、本文 text-ink/70、補足 text-xs text-ink/50 tabular-nums、区切り border-ink/10、面 bg-ink/5
//   見出し font-bold tracking-wide (セクション 2.5rem / 小見出し 1.35rem)
// ダークモードでは ink を GitHub の文字色に置き換える
const STYLE = `
  @font-face { font-family: "ZKG"; font-weight: 400; src: url(data:font/woff2;base64,${FONT_REGULAR}) format("woff2"); }
  @font-face { font-family: "ZKG"; font-weight: 700; src: url(data:font/woff2;base64,${FONT_BOLD}) format("woff2"); }
  text { font-family: "ZKG", "Zen Kaku Gothic New", "Hiragino Sans", "Noto Sans JP", sans-serif; fill: #111111; font-size: 16px; }
  .h2 { font-size: 34px; font-weight: 700; letter-spacing: 0.025em; }
  .h3 { font-size: 21.6px; font-weight: 700; letter-spacing: 0.025em; }
  .big { font-size: 30px; font-weight: 700; }
  .strong { font-size: 16.8px; font-weight: 700; }
  .body { font-size: 15px; fill-opacity: 0.7; }
  .meta { font-size: 12px; fill-opacity: 0.5; font-variant-numeric: tabular-nums; }
  .ink { fill: #111111; }
  .line { stroke: #111111; stroke-width: 2; fill: none; stroke-linejoin: round; stroke-linecap: round; }
  .area { fill: #111111; fill-opacity: 0.05; }
  .rule { stroke: #111111; stroke-opacity: 0.1; }
  .track { fill: #111111; fill-opacity: 0.05; }
  @media (prefers-color-scheme: dark) {
    text, .ink { fill: #e6edf3; }
    .line { stroke: #e6edf3; }
    .area { fill: #e6edf3; fill-opacity: 0.08; }
    .rule { stroke: #e6edf3; stroke-opacity: 0.15; }
    .track { fill: #e6edf3; fill-opacity: 0.08; }
  }
`;

const X = 8; // 左端。カードどうしの見出しの位置をそろえる

function svg(width, height, label, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)}">
<title>${esc(label)}</title>
<style>${STYLE}</style>
${body}
</svg>
`;
}

const rect = (cls, x, y, w, h, r) => (w > 0 && h > 0 ? `<rect class="${cls}" x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}"/>` : "");

// 縦棒: 上だけ丸め、下は基線にそろえる
function vBar(x, base, w, h) {
  if (h <= 0) return "";
  const r = Math.min(3, w / 2, h);
  const top = base - h;
  return `<path class="ink" d="M${x},${base} V${top + r} Q${x},${top} ${x + r},${top} H${x + w - r} Q${x + w},${top} ${x + w},${top + r} V${base} Z"/>`;
}

function summaryCard(d) {
  const W = 840;
  const H = 260;
  const years = Math.max(0, Math.floor((Date.now() - d.createdAt) / (365.25 * 24 * 3600 * 1000)));
  const stats = [
    [fmt(d.totalContributions), "contributions"],
    [String(d.publicRepos), "public repos"],
    [years === 0 ? "< 1" : String(years), years === 1 ? "year on GitHub" : "years on GitHub"],
  ];
  let body = `<text class="h2" x="${X}" y="44">Contributions</text>`;
  stats.forEach(([v, l], i) => {
    const y = 76 + i * 60;
    body += `<line class="rule" x1="${X}" x2="210" y1="${y}" y2="${y}"/>`;
    body += `<text class="big" x="${X}" y="${y + 34}">${esc(v)}</text>`;
    body += `<text class="meta" x="${X}" y="${y + 52}">${esc(l)}</text>`;
  });

  // 過去1年を週ごとに合計した面グラフ
  const weeks = [];
  for (let i = 0; i < d.days.length; i += 7) {
    const chunk = d.days.slice(i, i + 7);
    weeks.push({ date: chunk[0].date, count: chunk.reduce((s, x) => s + x.contributionCount, 0) });
  }
  const px = 270;
  const pw = W - px - 44;
  const py = 84;
  const ph = 132;
  const max = niceMax(Math.max(1, ...weeks.map((w) => w.count)));
  const xAt = (i) => px + (pw * i) / Math.max(1, weeks.length - 1);
  const yAt = (v) => py + ph - (ph * v) / max;
  body += `<text class="meta" x="${px}" y="64">per week · last year</text>`;
  for (let t = 0; t <= 4; t++) {
    const v = (max * t) / 4;
    const y = yAt(v);
    body += `<line class="rule" x1="${px}" x2="${px + pw}" y1="${y}" y2="${y}"/>`;
    body += `<text class="meta" x="${px + pw + 8}" y="${y + 4}">${fmt(v)}</text>`;
  }
  const pts = weeks.map((w, i) => `${xAt(i).toFixed(1)},${yAt(w.count).toFixed(1)}`);
  body += `<path class="area" d="M${px},${py + ph} L${pts.join(" L")} L${px + pw},${py + ph} Z"/>`;
  body += `<path class="line" d="M${pts.join(" L")}"/>`;
  // 月の目盛り (2か月おき)
  let lastMonth = "";
  weeks.forEach((w, i) => {
    const m = w.date.slice(0, 7);
    if (m === lastMonth) return;
    lastMonth = m;
    if (i === 0 || Number(m.slice(5)) % 2 !== 1) return;
    body += `<text class="meta" x="${xAt(i)}" y="${py + ph + 20}" text-anchor="middle">${m.slice(0, 4)}.${m.slice(5)}</text>`;
  });
  return svg(W, H, `Contributions: ${d.totalContributions} contributions, ${d.publicRepos} public repos`, body);
}

function languagesCard(title, sub, map, unit) {
  const W = 410;
  const H = 290;
  const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, 5);
  const rest = sorted.slice(5).reduce((s, [, v]) => s + v, 0);
  if (rest > 0) top.push(["Other", rest]);
  const max = Math.max(1, ...top.map(([, v]) => v));
  let body = `<text class="h3" x="${X}" y="30">${esc(title)}</text>`;
  body += `<text class="meta" x="${X}" y="52">${esc(sub)}</text>`;
  const right = W - 16;
  top.forEach(([name, v], i) => {
    const y = 70 + i * 36;
    body += `<text class="strong" x="${X}" y="${y + 22}">${esc(name)}</text>`;
    body += `<text class="meta" x="${right}" y="${y + 22}" text-anchor="end">${fmt(v)} ${unit}</text>`;
    // 名前と数のあいだに細い棒を置く
    const bx = 140;
    const bw = right - 84 - bx;
    body += rect("track", bx, y + 15, bw, 4, 2);
    body += rect("ink", bx, y + 15, (bw * v) / max, 4, 2);
    body += `<line class="rule" x1="${X}" x2="${right}" y1="${y + 36}" y2="${y + 36}"/>`;
  });
  if (top.length === 0) body += `<text class="meta" x="${X}" y="90">no data</text>`;
  return svg(W, H, `${title} (${sub}): ${top.map(([n, v]) => `${n} ${v} ${unit}`).join(", ")}`, body);
}

function statsCard(d) {
  const W = 410;
  const H = 290;
  const rows = [
    ["Stars", d.stars],
    ["Commits", d.totalCommits],
    ["Pull Requests", d.prs],
    ["Issues", d.issues],
    ["Contributed to", d.contributedTo],
  ];
  const right = W - 16;
  let body = `<text class="h3" x="${X}" y="30">Stats</text>`;
  body += `<text class="meta" x="${X}" y="52">public activity · all time</text>`;
  rows.forEach(([label, v], i) => {
    const y = 70 + i * 36;
    body += `<text class="body" x="${X}" y="${y + 22}">${label}</text>`;
    body += `<text class="strong" x="${right}" y="${y + 22}" text-anchor="end">${fmt(v)}</text>`;
    body += `<line class="rule" x1="${X}" x2="${right}" y1="${y + 36}" y2="${y + 36}"/>`;
  });
  return svg(W, H, `Stats: ${rows.map(([l, v]) => `${l} ${v}`).join(", ")}`, body);
}

function hoursCard(hours) {
  const W = 410;
  const H = 290;
  const px = 40;
  const pw = W - px - 16;
  const py = 84;
  const ph = 160;
  const max = niceMax(Math.max(1, ...hours));
  const slot = pw / 24;
  const bw = slot - 3; // 隣の棒とのすき間
  let body = `<text class="h3" x="${X}" y="30">Commits</text>`;
  body += `<text class="meta" x="${X}" y="52">per hour of day (UTC+${UTC_OFFSET}) · last year</text>`;
  for (let t = 0; t <= 4; t++) {
    const y = py + ph - (ph * t) / 4;
    body += `<line class="rule" x1="${px}" x2="${px + pw}" y1="${y}" y2="${y}"/>`;
    body += `<text class="meta" x="${px - 8}" y="${y + 4}" text-anchor="end">${fmt((max * t) / 4)}</text>`;
  }
  hours.forEach((v, h) => {
    body += vBar(px + h * slot + 1.5, py + ph, bw, (ph * v) / max);
  });
  for (const h of [0, 6, 12, 18, 23]) {
    body += `<text class="meta" x="${px + h * slot + slot / 2}" y="${py + ph + 20}" text-anchor="middle">${h}</text>`;
  }
  return svg(W, H, `Commits per hour of day (UTC+${UTC_OFFSET}): ${hours.join(", ")}`, body);
}

const data = await fetchData();
await mkdir(OUT, { recursive: true });
const cards = {
  "summary.svg": summaryCard(data),
  "languages-repo.svg": languagesCard("Languages", "by repository", data.repoLanguages, "repos"),
  "languages-commit.svg": languagesCard("Languages", "by commit · last year", data.commitLanguages, "commits"),
  "stats.svg": statsCard(data),
  "commits-hour.svg": hoursCard(data.hours),
};
for (const [file, content] of Object.entries(cards)) {
  await writeFile(new URL(file, OUT), content);
}
console.log(`wrote ${Object.keys(cards).length} cards for ${data.login}`);
