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
        repositoriesContributedTo(first: 100, contributionTypes: [COMMIT, PULL_REQUEST, ISSUE, REPOSITORY]) {
          totalCount
          nodes { nameWithOwner }
        }
        contributionsCollection {
          contributionYears
          contributionCalendar { weeks { contributionDays { date contributionCount } } }
        }
      }
    }`,
    { login: USER },
  );
  const user = base.user;

  // 自分の・フォークでないリポジトリ (repo スコープがあれば private も含まれる)
  const repos = [];
  let cursor = null;
  do {
    const d = await gql(
      `query($login: String!, $after: String) {
        user(login: $login) {
          repositories(first: 100, after: $after, ownerAffiliations: OWNER, isFork: false) {
            totalCount
            pageInfo { hasNextPage endCursor }
            nodes { stargazerCount isPrivate }
          }
        }
      }`,
      { login: USER, after: cursor },
    );
    const page = d.user.repositories;
    repos.push(...page.nodes);
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  const privateRepos = repos.filter((r) => r.isPrivate).length;

  // private リポジトリ (コミット集計用)。権限がないトークンでは 0 件になり公開のみの動作になる
  const privateNodes = [];
  let pcursor = null;
  do {
    const d = await gql(
      `query($login: String!, $after: String) {
        user(login: $login) {
          repositories(first: 100, after: $after, ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER], privacy: PRIVATE) {
            pageInfo { hasNextPage endCursor }
            nodes { name nameWithOwner owner { login } }
          }
        }
      }`,
      { login: USER, after: pcursor },
    );
    const page = d.user.repositories;
    privateNodes.push(...page.nodes);
    pcursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (pcursor);
  const privRepos = [...new Map(privateNodes.map((r) => [r.nameWithOwner, r])).values()];
  const hasPrivate = privateRepos > 0 || privRepos.length > 0;

  // 年ごとのコントリビューションとコミット数の合計
  const years = user.contributionsCollection.contributionYears;
  const yearQuery = years
    .map(
      (y) => `y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") {
        totalCommitContributions restrictedContributionsCount
        contributionCalendar { totalContributions }
        commitContributionsByRepository(maxRepositories: 100) { repository { nameWithOwner isPrivate } }
      }`,
    )
    .join("\n");
  const yearData = (await gql(`query($login: String!) { user(login: $login) { ${yearQuery} } }`, { login: USER })).user;
  // commitContributionsByRepository のリポジトリ名は private との二重計上を避けるためだけに使い、出力には出さない
  const yearSets = {};
  let totalContributions = 0;
  let totalCommits = 0;
  for (const y of years) {
    const yd = yearData[`y${y}`];
    totalContributions += yd.contributionCalendar.totalContributions;
    totalCommits += yd.totalCommitContributions;
    yearSets[y] = new Set(yd.commitContributionsByRepository.map((c) => c.repository.nameWithOwner));
  }

  // 過去1年のコミット: 時間帯を数える (各リポジトリの既定ブランチのみ)
  const sinceMs = Date.now() - 365 * 24 * 60 * 60 * 1000;
  const since = new Date(sinceMs).toISOString();
  const contributed = await gql(
    `query($login: String!) {
      user(login: $login) {
        contributionsCollection {
          commitContributionsByRepository(maxRepositories: 100) {
            repository { name nameWithOwner owner { login } }
          }
        }
      }
    }`,
    { login: USER },
  );
  const lastYearRepos = contributed.user.contributionsCollection.commitContributionsByRepository;
  const lastYearSet = new Set(lastYearRepos.map((c) => c.repository.nameWithOwner));

  // 週次グラフ用の日別マップ。private のコミットをここに足す
  const dayCounts = new Map();
  for (const w of user.contributionsCollection.contributionCalendar.weeks) {
    for (const d of w.contributionDays) dayCounts.set(d.date, d.contributionCount);
  }

  const hours = Array(24).fill(0);

  // private リポジトリのコミットを既定ブランチの履歴から1パスで全期間分集計する
  // (contributionsCollection に private が載らない設定でも取れる)
  const committedExternalPrivateRepos = new Set();
  const loginLower = user.login.toLowerCase();
  for (const r of privRepos) {
    let after = null;
    const isExternal = r.owner.login.toLowerCase() !== loginLower;
    try {
      do {
        const d = await gql(
          `query($owner: String!, $name: String!, $author: ID!, $after: String) {
            repository(owner: $owner, name: $name) {
              defaultBranchRef { target { ... on Commit {
                history(first: 100, after: $after, author: { id: $author }) {
                  pageInfo { hasNextPage endCursor }
                  nodes { committedDate }
                }
              } } }
            }
          }`,
          { owner: r.owner.login, name: r.name, author: user.id, after },
        );
        const history = d.repository?.defaultBranchRef?.target?.history;
        if (!history) break;
        for (const { committedDate } of history.nodes) {
          if (isExternal) committedExternalPrivateRepos.add(r.nameWithOwner);
          const date = new Date(committedDate);
          const y = date.getUTCFullYear();
          if (!yearSets[y]?.has(r.nameWithOwner) && (yearData[`y${y}`]?.restrictedContributionsCount ?? 0) === 0) {
            totalCommits += 1;
            totalContributions += 1;
          }
          if (date.getTime() >= sinceMs && !lastYearSet.has(r.nameWithOwner)) {
            const key = date.toISOString().slice(0, 10);
            dayCounts.set(key, (dayCounts.get(key) ?? 0) + 1);
            hours[(date.getUTCHours() + UTC_OFFSET) % 24] += 1;
          }
        }
        after = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
      } while (after);
    } catch {
      // 権限がない・空のリポジトリなどは飛ばす
    }
  }

  for (const { repository: r } of lastYearRepos) {
    let after = null;
    try {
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
        }
        after = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
      } while (after);
    } catch {
      // 消えた・権限のないリポジトリは飛ばす
    }
  }

  const days = user.contributionsCollection.contributionCalendar.weeks.flatMap((w) =>
    w.contributionDays.map((d) => ({ date: d.date, contributionCount: dayCounts.get(d.date) ?? d.contributionCount })),
  );

  // 他人・Org 所有の private コントリビュート先も数える (重複は除く)
  const contributedToSet = new Set(user.repositoriesContributedTo.nodes.map((n) => n.nameWithOwner));
  const extraContributed = [...committedExternalPrivateRepos].filter((n) => !contributedToSet.has(n)).length;

  return {
    login: user.login,
    name: user.name ?? user.login,
    createdAt: new Date(user.createdAt),
    repoCount: repos.length,
    hasPrivate,
    stars: repos.reduce((s, r) => s + r.stargazerCount, 0),
    prs: user.pullRequests.totalCount,
    issues: user.issues.totalCount,
    contributedTo: user.repositoriesContributedTo.totalCount + extraContributed,
    totalContributions,
    totalCommits,
    days,
    hours,
  };
}

// ---------- 描画 ----------

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fmt = (n) => (n >= 10000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString("en-US"));

// 4 等分した目盛りがきりのいい数になる最大値
function niceMax(v) {
  const raw = Math.max(1, v) / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    const step = m * pow;
    if (step >= raw && Number.isInteger(step)) return step * 4;
  }
  return 40 * pow;
}

// <img> で表示される SVG は外のフォントを読めないので、使う文字だけに絞ったフォントを埋め込む
// PROFILE の日本語を変えたら、その文字を含めて作り直す (scripts/fonts/README.md)
const fontData = async (file) =>
  (await readFile(new URL(`./fonts/${file}`, import.meta.url))).toString("base64");
const FONT_REGULAR = await fontData("ZenKakuGothicNew-Regular-subset.woff2");
const FONT_MEDIUM = await fontData("ZenKakuGothicNew-Medium-subset.woff2");
const FONT_BOLD = await fontData("ZenKakuGothicNew-Bold-subset.woff2");

// ポートフォリオの global.css / 各コンポーネントと同じ値
//   ink #111111、本文 text-ink/70、補足 text-xs text-ink/50 tabular-nums、区切り border-ink/10、面 bg-ink/5
//   見出し font-bold tracking-wide 1.35rem (Favorites / Timeline と同じ小見出し)、数字は Works の作品名 (text-xl font-bold)、項目は text-sm font-medium
// ダークモードでは ink を GitHub の文字色に置き換える
const STYLE = `
  @font-face { font-family: "ZKG"; font-weight: 400; src: url(data:font/woff2;base64,${FONT_REGULAR}) format("woff2"); }
  @font-face { font-family: "ZKG"; font-weight: 500; src: url(data:font/woff2;base64,${FONT_MEDIUM}) format("woff2"); }
  @font-face { font-family: "ZKG"; font-weight: 700; src: url(data:font/woff2;base64,${FONT_BOLD}) format("woff2"); }
  text { font-family: "ZKG", "Zen Kaku Gothic New", "Hiragino Sans", "Noto Sans JP", sans-serif; fill: #111111; font-size: 16px; }
  .name { font-size: 44px; font-weight: 700; letter-spacing: 0.03em; }
  .handle { font-size: 15.7px; font-weight: 500; fill-opacity: 0.82; }
  .tagline { font-size: 20px; }
  .aff { font-size: 13.6px; fill-opacity: 0.6; }
  .h3 { font-size: 21.6px; font-weight: 700; letter-spacing: 0.025em; }
  .big { font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .item { font-size: 14px; font-weight: 500; font-variant-numeric: tabular-nums; }
  .body { font-size: 14px; fill-opacity: 0.7; }
  .meta { font-size: 12px; fill-opacity: 0.5; font-variant-numeric: tabular-nums; }
  .ink { fill: #111111; fill-opacity: 0.8; }
  .line { stroke: #111111; stroke-opacity: 0.8; stroke-width: 1.5; fill: none; stroke-linejoin: round; stroke-linecap: round; }
  .area { fill: #111111; fill-opacity: 0.05; }
  .rule { stroke: #111111; stroke-opacity: 0.1; }
  .track { fill: #111111; fill-opacity: 0.05; }
  .glyph { fill: #111111; }
  @media (prefers-color-scheme: dark) {
    text, .ink { fill: #e6edf3; }
    .line { stroke: #e6edf3; }
    .area { fill: #e6edf3; fill-opacity: 0.08; }
    .rule { stroke: #e6edf3; stroke-opacity: 0.15; }
    .track { fill: #e6edf3; fill-opacity: 0.08; }
    .glyph { fill: #e6edf3; }
  }
`;

const X = 0; // 左端。README の SNS アイコンや本文の左端とそろえる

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
  const H = 236;
  const years = Math.max(0, Math.floor((Date.now() - d.createdAt) / (365.25 * 24 * 3600 * 1000)));
  const repoLabel = d.hasPrivate ? "repos" : "public repos";
  const stats = [
    [fmt(d.totalContributions), "contributions"],
    [String(d.repoCount), repoLabel],
    [years === 0 ? "< 1" : String(years), years === 1 ? "year on GitHub" : "years on GitHub"],
  ];
  let body = `<text class="h3" x="${X}" y="30">Contributions</text>`;
  body += `<text class="meta" x="${X}" y="52">${esc(d.hasPrivate ? "public & private activity" : "public activity")}</text>`;
  stats.forEach(([v, l], i) => {
    const y = 70 + i * 52;
    body += `<text class="big" x="${X}" y="${y + 26}">${esc(v)}</text>`;
    body += `<text class="meta" x="${X}" y="${y + 42}">${esc(l)}</text>`;
    body += `<line class="rule" x1="${X}" x2="200" y1="${y + 52}" y2="${y + 52}"/>`;
  });

  // 過去1年を週ごとに合計した面グラフ
  const weeks = [];
  for (let i = 0; i < d.days.length; i += 7) {
    const chunk = d.days.slice(i, i + 7);
    weeks.push({ date: chunk[0].date, count: chunk.reduce((s, x) => s + x.contributionCount, 0) });
  }
  const px = 260;
  const pw = W - px - 44;
  const py = 80;
  const ph = 118;
  const max = niceMax(Math.max(1, ...weeks.map((w) => w.count)));
  const xAt = (i) => px + (pw * i) / Math.max(1, weeks.length - 1);
  const yAt = (v) => py + ph - (ph * v) / max;
  body += `<text class="meta" x="${px}" y="52">per week · last year</text>`;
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
  return svg(W, H, `Contributions: ${d.totalContributions} contributions, ${d.repoCount} ${repoLabel}`, body);
}

function statsCard(d) {
  const W = 410;
  const H = 270;
  const rows = [
    ["Stars", d.stars],
    ["Commits", d.totalCommits],
    ["Pull Requests", d.prs],
    ["Issues", d.issues],
    ["Contributed to", d.contributedTo],
  ];
  const right = W - 16;
  let body = `<text class="h3" x="${X}" y="30">Stats</text>`;
  body += `<text class="meta" x="${X}" y="52">${esc(d.hasPrivate ? "public & private" : "public activity")} · all time</text>`;
  rows.forEach(([label, v], i) => {
    const y = 70 + i * 36;
    body += `<text class="body" x="${X}" y="${y + 22}">${label}</text>`;
    body += `<text class="item" x="${right}" y="${y + 22}" text-anchor="end">${fmt(v)}</text>`;
    body += `<line class="rule" x1="${X}" x2="${right}" y1="${y + 36}" y2="${y + 36}"/>`;
  });
  return svg(W, H, `Stats: ${rows.map(([l, v]) => `${l} ${v}`).join(", ")}`, body);
}

function hoursCard(hours) {
  const W = 410;
  const H = 270;
  const px = 40;
  const pw = W - px - 16;
  const py = 84;
  const ph = 140;
  const max = niceMax(Math.max(1, ...hours));
  const slot = pw / 24;
  const bw = slot - 4; // 隣の棒とのすき間
  let body = `<text class="h3" x="${X}" y="30">Commits</text>`;
  body += `<text class="meta" x="${X}" y="52">per hour of day (UTC+${UTC_OFFSET}) · last year</text>`;
  for (let t = 0; t <= 4; t++) {
    const y = py + ph - (ph * t) / 4;
    body += `<line class="rule" x1="${px}" x2="${px + pw}" y1="${y}" y2="${y}"/>`;
    body += `<text class="meta" x="${px - 8}" y="${y + 4}" text-anchor="end">${fmt((max * t) / 4)}</text>`;
  }
  hours.forEach((v, h) => {
    body += vBar(px + h * slot + 2, py + ph, bw, (ph * v) / max);
  });
  for (const h of [0, 6, 12, 18, 23]) {
    body += `<text class="meta" x="${px + h * slot + slot / 2}" y="${py + ph + 20}" text-anchor="middle">${h}</text>`;
  }
  return svg(W, H, `Commits per hour of day (UTC+${UTC_OFFSET}): ${hours.join(", ")}`, body);
}

// ---------- 見出しと SNS ----------

// ポートフォリオの src/content/profile.md と同じ内容
const PROFILE = {
  name: "湯葉あれま",
  handle: "@yub4-arema",
  tagline: "プログラミングができない",
  affiliation: ["電気通信大学 情報理工学域 Ⅰ類", "ベンチャー工房 帰属 team411"],
};

// Hero の文字の大きさと濃さ (hero-name / hero-id / hero-tagline / hero-affiliation) に合わせる
function headerCard(p) {
  const W = 840;
  const H = 150;
  let body = `<text class="name" x="${X}" y="52">${esc(p.name)}</text>`;
  body += `<text class="handle" x="${X}" y="80">${esc(p.handle)}</text>`;
  body += `<text class="tagline" x="${X}" y="114">${esc(p.tagline)}</text>`;
  body += `<text class="aff" x="${X}" y="140">${p.affiliation.map(esc).join("　·　")}</text>`;
  return svg(W, H, `${p.name} ${p.handle} — ${p.tagline} / ${p.affiliation.join(" / ")}`, body);
}

// アイコンは各サービスのロゴを 1 色にしたもの (24x24 の座標)
const SNS = {
  github:
    '<path d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 0-.8.4-1.3.7-1.6-2.7-.3-5.5-1.3-5.5-6 0-1.2.5-2.3 1.3-3.1-.2-.4-.6-1.6 0-3.2 0 0 1-.3 3.4 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.6.2 2.8 0 3.2.9.8 1.3 1.9 1.3 3.2 0 4.6-2.8 5.6-5.5 5.9.5.4.9 1 .9 2.2v3.3c0 .3.1.7.8.6A12 12 0 0 0 12 .3"/>',
  x: '<path d="M18.9 1.2h3.7l-8 9.1L24 22.8h-7.4l-5.8-7.6-6.6 7.6H.5l8.6-9.8L0 1.2h7.6l5.2 6.9zm-1.3 19.5h2L6.5 3.2H4.3z"/>',
  zenn: '<path d="M.3 22.6h5c.3 0 .5-.1.6-.3L19.7 1.5c.2-.3 0-.6-.4-.6h-4.7c-.2 0-.4.1-.6.3L.1 22.2c-.1.2 0 .4.2.4zm17.1-.4 6.5-10.3c.2-.3 0-.7-.4-.7h-4.7c-.2 0-.4.1-.5.2l-6.6 10.6c-.2.3 0 .6.3.6h4.8c.3 0 .5-.1.6-.4z"/>',
  note: '<path d="M5.7 18.3V7c0-.5.4-1 1-1h2.6c.5 0 .9.3 1 .8l.1.9a5.4 5.4 0 0 1 4.4-2c2.9 0 4.4 1.9 4.4 5v7.6h-4.1v-6.9c0-1.4-.8-2.2-2.1-2.2-1.5 0-2.4 1-2.4 2.6v6.5z"/>',
  youtube:
    '<path d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8zM9.6 15.6V8.4l6.3 3.6z"/>',
};

// sns.astro と同じ角丸 (0.75rem) の四角。色は付けず、面は bg-ink/5
function snsTile(name, glyph) {
  return svg(
    46,
    46,
    name,
    `<rect class="track" x="0" y="0" width="46" height="46" rx="12"/><g class="glyph" transform="translate(13 13) scale(0.833)">${glyph}</g>`,
  );
}

const data = await fetchData();
await mkdir(OUT, { recursive: true });
const cards = {
  "header.svg": headerCard(PROFILE),
  "summary.svg": summaryCard(data),
  "stats.svg": statsCard(data),
  "commits-hour.svg": hoursCard(data.hours),
};
for (const [file, content] of Object.entries(cards)) {
  await writeFile(new URL(file, OUT), content);
}
const SNS_OUT = new URL("../assets/sns/", import.meta.url);
await mkdir(SNS_OUT, { recursive: true });
for (const [name, glyph] of Object.entries(SNS)) {
  await writeFile(new URL(`${name}.svg`, SNS_OUT), snsTile(name, glyph));
}
console.log(`wrote ${Object.keys(cards).length} cards for ${data.login}`);
