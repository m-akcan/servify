#!/usr/bin/env node
/**
 * The documentation site: docs/*.md → site/docs/*.html, next to the landing page (GitHub Pages, .github/workflows/pages.yml).
 *
 *   node scripts/build-docs.mjs          build into site/docs/ (not committed)
 *   node scripts/build-docs.mjs --check  build into a temp folder and fail on a broken link between pages
 *
 * The pages and their order come from docs/README.md (its list of links); each page gets the sidebar, a table of its
 * sections, and the landing page's look (site/styles.css, light and dark). Links between pages (`deploying.md#volumes`)
 * become links between the HTML pages; links into the repository (`../SECURITY.md`) go to GitHub.
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'https://github.com/m-akcan/servify';
const check = process.argv.includes('--check');
const out = check ? mkdtempSync(join(tmpdir(), 'servify-docs-')) : join(root, 'site/docs');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
/** GitHub's heading ids: lower case, punctuation dropped, spaces to dashes (so links written for GitHub work here too). */
const slug = (text) =>
  text
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\w\- ]/g, '')
    .replace(/ /g, '-');

// The pages, in the order of docs/README.md's list.
const index = readFileSync(join(root, 'docs/README.md'), 'utf8');
const pages = [...index.matchAll(/^- \*\*\[([^\]]+)\]\(([a-z0-9-]+)\.md\)\*\*: (.*)$/gm)].map((m) => ({ title: m[1], name: m[2], desc: m[3] }));
const names = new Set(pages.map((p) => p.name));
const anchors = new Map(); // page → its heading ids
const problems = [];

function render(md, page) {
  const ids = new Set();
  const toc = [];
  const marked = new Marked({ gfm: true });
  marked.use({
    renderer: {
      heading({ tokens, depth }) {
        const html = this.parser.parseInline(tokens);
        let id = slug(html);
        for (let n = 1; ids.has(id); n++) id = `${slug(html)}-${n}`;
        ids.add(id);
        if (depth === 2 || depth === 3) toc.push({ depth, id, html });
        return `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true">#</a>${html}</h${depth}>\n`;
      },
      link({ href, title, tokens }) {
        const text = this.parser.parseInline(tokens);
        let to = href;
        const m = /^([a-z0-9-]+)\.md(#.*)?$/.exec(href);
        if (m && (names.has(m[1]) || m[1] === 'README')) to = `${m[1] === 'README' ? 'index' : m[1]}.html${m[2] ?? ''}`;
        else if (href.startsWith('../')) to = `${REPO}/blob/master/${href.slice(3)}`;
        const ext = /^https?:/.test(to) && !to.startsWith(REPO.replace('github.com', 'm-akcan.github.io'));
        return `<a href="${esc(to)}"${title ? ` title="${esc(title)}"` : ''}${ext ? ' rel="noopener"' : ''}>${text}</a>`;
      },
    },
  });
  const html = marked.parse(md);
  anchors.set(page, ids);
  return { html, toc };
}

const shell = ({ title, desc, body, current, toc }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)} · Servify docs</title>
<meta name="description" content="${esc(desc)}" />
<link rel="icon" href="../favicon.svg" type="image/svg+xml" />
<link rel="stylesheet" href="../styles.css" />
<link rel="stylesheet" href="docs.css" />
<script>try{var t=localStorage.getItem('servify-site-theme');if(t)document.documentElement.dataset.theme=t}catch(e){}</script>
</head>
<body class="docs">
<header class="nav scrolled">
  <div class="wrap nav-inner">
    <a class="brand" href="../"><img src="../favicon.svg" alt="" />servify</a>
    <nav class="nav-links" aria-label="Site"><a href="./">Docs</a><a href="${REPO}/blob/master/CHANGELOG.md">Changelog</a><a href="${REPO}/releases">Releases</a></nav>
    <div class="nav-actions">
      <button class="btn btn-ghost theme" type="button" aria-label="Toggle light and dark theme" onclick="var r=document.documentElement,c=r.dataset.theme||(matchMedia('(prefers-color-scheme: light)').matches?'light':'dark'),n=c==='dark'?'light':'dark';r.dataset.theme=n;try{localStorage.setItem('servify-site-theme',n)}catch(e){}">◐</button>
      <a class="btn" href="${REPO}">GitHub</a>
    </div>
  </div>
</header>
<div class="wrap docs-layout">
  <aside class="docs-side" aria-label="Pages">
    <a class="${current === 'index' ? 'on' : ''}" href="./">Overview</a>
    ${pages.map((p) => `<a class="${current === p.name ? 'on' : ''}" href="${p.name}.html">${esc(p.title)}</a>`).join('\n    ')}
    <span class="docs-ver">Servify ${esc(version)}</span>
  </aside>
  <main class="docs-main">
${body}
  </main>
  ${toc?.length ? `<nav class="docs-toc" aria-label="On this page"><b>On this page</b>${toc.map((t) => `<a class="d${t.depth}" href="#${t.id}">${t.html.replace(/<a [^>]*>|<\/a>/g, '')}</a>`).join('')}</nav>` : '<span></span>'}
</div>
</body>
</html>
`;

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'docs.css'), readFileSync(join(root, 'scripts/docs.css')));

const built = [];
for (const p of pages) {
  const md = readFileSync(join(root, 'docs', `${p.name}.md`), 'utf8');
  const { html, toc } = render(md, p.name);
  built.push({ p, html });
  writeFileSync(join(out, `${p.name}.html`), shell({ title: p.title, desc: p.desc, body: html, current: p.name, toc }));
}
const ix = render(index.replace(/^# .*\n/, ''), 'index');
writeFileSync(join(out, 'index.html'), shell({ title: 'Documentation', desc: 'Servify documentation', body: `<h1>Documentation</h1>\n<p class="lead">Everything Servify does, by topic. New here? Start with <a href="getting-started.html">Getting started</a>.</p>\n${ix.html}`, current: 'index' }));

// Every link between pages must land on a page and a heading that exist.
for (const { p, html } of built) {
  for (const m of html.matchAll(/href="([a-z0-9-]+)\.html(?:#([^"]+))?"/g)) {
    const [, page, id] = m;
    if (page !== 'index' && !names.has(page)) problems.push(`${p.name}.md links to a page that doesn't exist: ${page}.md`);
    else if (id && page !== 'index' && !anchors.get(page)?.has(id)) problems.push(`${p.name}.md links to ${page}.md#${id}, which has no such heading`);
  }
  for (const m of html.matchAll(/href="#([^"]+)"/g)) if (!anchors.get(p.name).has(m[1])) problems.push(`${p.name}.md links to #${m[1]}, which has no such heading on that page`);
}
if (check) rmSync(out, { recursive: true, force: true });
if (problems.length) {
  console.error(`✗ docs: ${problems.length} broken link${problems.length === 1 ? '' : 's'}:\n${problems.map((x) => `  - ${x}`).join('\n')}`);
  process.exit(1);
}
console.log(`✓ docs: ${pages.length} pages${check ? ' (checked)' : ` → ${out}`}`);
