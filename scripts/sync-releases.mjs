#!/usr/bin/env node
// Generates Mintlify <Update> MDX pages from GitHub Releases.
//
// Config: scripts/changelog-sources.json — an array of entries, one of:
//   { repo, outputPath, title, description, includePrereleases }   GitHub Releases
//   { npm, outputPath, title, description, sourceUrl }             a CHANGELOG.md in an npm package
//
// An `npm` entry reads CHANGELOG.md from the package's LATEST PUBLISHED version
// (registry dist-tag `latest`, then that exact version's file on unpkg), so the
// page lists only versions that are on npm — a release prepared but not yet
// published never appears. Each "## <version> — <YYYY-MM-DD>" section becomes
// one <Update>. `sourceUrl` is where relative links in the file point
// (the package's public repo, e.g. https://github.com/<owner>/<repo>/blob/main/).
//
// Usage:
//   node scripts/sync-releases.mjs              # sync every entry
//   node scripts/sync-releases.mjs owner/repo   # sync only the matching entry
//   node scripts/sync-releases.mjs @scope/pkg   # (an npm entry matches on its package name)
//
// Env:
//   GITHUB_TOKEN          Optional; raises API rate limit and allows private repos.
//   GH_RELEASES_TOKEN     Overrides GITHUB_TOKEN if set (use for private source repos).
//
// Source-repo side: in each source repo, add a workflow that on `release: published`
// triggers a repository_dispatch on this docs repo, e.g.:
//   gh api /repos/<docs-owner>/nika-docs/dispatches \
//     -f event_type=release-published \
//     -f 'client_payload[repo]=<owner>/<repo>'

import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const configPath = resolve(__dirname, "changelog-sources.json");

const token = process.env.GH_RELEASES_TOKEN || process.env.GITHUB_TOKEN;
const filter = process.argv[2];

const headers = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "nika-docs-release-sync",
};
if (token) headers.Authorization = `Bearer ${token}`;

async function fetchAllReleases(repo) {
  const all = [];
  for (let page = 1; page < 20; page++) {
    const url = `https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`;
    const res = await fetch(url, { headers });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`GitHub API ${res.status} for ${repo}: ${body}`);
    }
    const batch = await res.json();
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

function formatDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
}

const SEVERITY_TO_COMPONENT = {
  info: "Tip",
  warning: "Warning",
  error: "Error",
};

async function fetchReleaseMetadata(release) {
  const asset = (release.assets || []).find((a) => a.name === "release-metadata.json");
  if (!asset) return [];
  // For private repos, hit the API asset endpoint with octet-stream; for public, the
  // browser_download_url works without auth. We use the API route so one code path covers both.
  const res = await fetch(asset.url, {
    headers: { ...headers, Accept: "application/octet-stream" },
    redirect: "follow",
  });
  if (!res.ok) {
    console.warn(`  [warn] could not fetch release-metadata.json for ${release.tag_name}: ${res.status}`);
    return [];
  }
  try {
    const parsed = JSON.parse(await res.text());
    const messages = parsed["messages"]
    return Array.isArray(messages) ? messages : [messages];
  } catch (err) {
    console.warn(`  [warn] release-metadata.json for ${release.tag_name} is not valid JSON: ${err.message}`);
    return [];
  }
}

function renderNotice(notice) {
  const component = SEVERITY_TO_COMPONENT[notice.severity] || "Note";
  const lines = [];
  if (notice.title) lines.push(`**${notice.title}**`, "");
  if (notice.body) lines.push(notice.body);
  if (notice.show_if_version_lt) {
    lines.push("", `_Applies when upgrading to version ${notice.show_if_version_lt}._`);
  }
  return `<${component}>\n${lines.join("\n")}\n</${component}>`;
}

async function renderPage(entry, releases) {
  const { title, description } = entry;
  const frontmatter = [
    "---",
    `title: "${title.replace(/"/g, '\\"')}"`,
    `description: "${(description || "").replace(/"/g, '\\"')}"`,
    "rss: true",
    "---",
    "",
    "{/* AUTO-GENERATED from GitHub Releases by scripts/sync-releases.mjs — do not edit by hand. */}",
    "",
  ].join("\n");

  if (releases.length === 0) {
    return frontmatter + "\n_No releases have been published yet._\n";
  }

  const blocks = await Promise.all(
    releases.map(async (r) => {
      const label = formatDate(r.published_at || r.created_at);
      const version = r.tag_name || r.name || "";
      const heading =
        r.name && r.name.trim() && r.name.trim() !== (r.tag_name || "").trim()
          ? `## ${r.name.trim()}\n\n`
          : "";
      const body = (r.body || "").trim() || "_No release notes provided._";

      const notices = await fetchReleaseMetadata(r);
      const noticeBlocks = notices.map(renderNotice).filter(Boolean);
      const noticesSection = noticeBlocks.length ? `\n\n${noticeBlocks.join("\n\n")}` : "";

      return `<Update label="${label}" description="${version.replace(/"/g, '\\"')}">\n${heading}${body}${noticesSection}\n</Update>`;
    })
  );

  return frontmatter + "\n" + blocks.join("\n\n") + "\n";
}

async function writeAtomic(absPath, content) {
  await mkdir(dirname(absPath), { recursive: true });
  const tmp = `${absPath}.tmp-${process.pid}`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, absPath);
}


// --- npm CHANGELOG.md entries ------------------------------------------------

async function fetchNpmChangelog(pkg) {
  const meta = await fetch(`https://registry.npmjs.org/${pkg}/latest`, { headers: { Accept: "application/json" } });
  if (!meta.ok) throw new Error(`npm registry ${meta.status} for ${pkg}`);
  const { version } = await meta.json();
  const res = await fetch(`https://unpkg.com/${pkg}@${version}/CHANGELOG.md`);
  if (!res.ok) throw new Error(`unpkg ${res.status} for ${pkg}@${version}/CHANGELOG.md`);
  return { version, text: await res.text() };
}

/** "## 0.16.9 — 2026-12-15" → sections; anything above the first version heading is the file's preamble and is dropped. */
export function parseChangelog(text) {
  const sections = [];
  let current = null;
  for (const line of text.split("\n")) {
    const m = line.match(/^## +(\S+)(?:\s+[—–-]\s+(.*))?\s*$/);
    if (m) {
      current = { version: m[1], date: (m[2] || "").trim(), lines: [] };
      sections.push(current);
    } else if (current) current.lines.push(line);
  }
  return sections.map((s) => ({ ...s, body: s.lines.join("\n").trim() }));
}

/**
 * Markdown → MDX-safe Markdown. Outside code, `<`, `{` and `}` would be read
 * as JSX, so they become entities; code spans and fences are left alone.
 * Relative links point at `sourceUrl`.
 */
export function toMdx(markdown, sourceUrl) {
  const out = [];
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      out.push(line);
      continue;
    }
    if (fenced) {
      out.push(line);
      continue;
    }
    // Odd pieces are code spans (between backticks); escape only the even ones.
    const pieces = line.split(/(`+[^`]*`+)/);
    out.push(
      pieces
        .map((piece, i) => {
          if (i % 2 === 1) return piece;
          let prose = piece.replace(/</g, "&lt;").replace(/\{/g, "&#123;").replace(/\}/g, "&#125;");
          if (sourceUrl) prose = prose.replace(/\]\((?!https?:|#|\/)([^)]+)\)/g, (_, path) => `](${sourceUrl}${path})`);
          return prose;
        })
        .join(""),
    );
  }
  return out.join("\n");
}

function changelogLabel(date) {
  const iso = date.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!iso) return date.replace(/…$/, "").trim();
  return new Date(`${iso[1]}T12:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}

async function syncNpmEntry(entry) {
  console.log(`[sync] npm ${entry.npm} -> ${entry.outputPath}`);
  const { version, text } = await fetchNpmChangelog(entry.npm);
  const sections = parseChangelog(text);
  const frontmatter = [
    "---",
    `title: "${entry.title.replace(/"/g, '\\"')}"`,
    `description: "${(entry.description || "").replace(/"/g, '\\"')}"`,
    entry.icon ? `icon: "${entry.icon}"` : null,
    "rss: true",
    "---",
    "",
    `{/* AUTO-GENERATED from ${entry.npm}'s CHANGELOG.md (latest on npm: ${version}) by scripts/sync-releases.mjs — do not edit by hand. */}`,
    "",
  ]
    .filter((l) => l !== null)
    .join("\n");
  const blocks = sections.map((s) => {
    const label = changelogLabel(s.date) || `v${s.version}`;
    const body = toMdx(s.body, entry.sourceUrl) || "_No notes._";
    return `<Update label="${label.replace(/"/g, '\\"')}" description="v${s.version.replace(/"/g, '\\"')}">\n${body}\n</Update>`;
  });
  await writeAtomic(resolve(repoRoot, entry.outputPath), frontmatter + "\n" + blocks.join("\n\n") + "\n");
  console.log(`  wrote ${sections.length} version(s), newest ${sections[0]?.version ?? "none"}`);
}

async function syncEntry(entry) {
  if (entry.npm) return syncNpmEntry(entry);
  if (!entry.repo || entry.repo.includes("<OWNER>")) {
    console.warn(`[skip] ${entry.outputPath}: repo slug not set (${entry.repo})`);
    return;
  }
  console.log(`[sync] ${entry.repo} -> ${entry.outputPath}`);
  const raw = await fetchAllReleases(entry.repo);
  const filtered = raw
    .filter((r) => !r.draft)
    .filter((r) => entry.includePrereleases || !r.prerelease)
    .sort((a, b) => new Date(b.published_at || 0) - new Date(a.published_at || 0));

  const mdx = await renderPage(entry, filtered);
  const absPath = resolve(repoRoot, entry.outputPath);
  await writeAtomic(absPath, mdx);
  console.log(`  wrote ${filtered.length} release(s)`);
}

async function main() {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const entries = filter ? config.filter((e) => (e.repo ?? e.npm) === filter) : config;
  if (entries.length === 0) {
    console.warn(`No entries matched filter "${filter}"`);
    return;
  }
  for (const entry of entries) {
    try {
      await syncEntry(entry);
    } catch (err) {
      console.error(`[error] ${entry.repo ?? entry.npm}: ${err.message}`);
      process.exitCode = 1;
    }
  }
}

// Run only as a script, so the parsers above can be imported by a test.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
