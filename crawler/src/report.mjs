// Writes manifest.json and a self-contained index.html contact sheet.
// The HTML uses relative image paths, so the folder can be zipped and handed
// to a designer as it is.

import fs from 'node:fs';
import path from 'node:path';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const rowKey = (s) => `${s.state}|${s.variant ? `${s.state}-${s.variant}` : s.state}`;
const STATE_ORDER = ['default', 'empty', 'loading', 'error', 'modal', 'search'];

export function renderIndex(m) {
  const byRoute = new Map();
  for (const s of m.screenshots) {
    if (!byRoute.has(s.route_key)) byRoute.set(s.route_key, []);
    byRoute.get(s.route_key).push(s);
  }
  const routeMeta = new Map(m.routes.map((r) => [r.key, r]));
  const sections = [];
  for (const [key, list] of byRoute) {
    const meta = routeMeta.get(key);
    const evidence = meta?.rea.evidence_ids ?? [];
    const rows = [];
    // One row per (state, variant); desktop and phone side by side.
    const rowKeys = [];
    for (const s of list) {
      const rk = rowKey(s);
      if (!rowKeys.includes(rk)) rowKeys.push(rk);
    }
    rowKeys.sort((a, b) => STATE_ORDER.indexOf(a.split('|')[0]) - STATE_ORDER.indexOf(b.split('|')[0]));
    for (const rk of rowKeys) {
      const cells = list.filter((s) => rowKey(s) === rk);
      const first = cells[0];
      const label = rk.split('|')[1];
      const cellHtml = cells.map((s) => `
        <figure class="shot ${esc(s.viewport.name)}">
          <a href="${esc(s.file)}"><img loading="lazy" src="${esc(s.file)}" alt="${esc(`${s.route} ${s.viewport.name} ${s.state}`)}"></a>
          <figcaption>${esc(s.viewport.name)} ${s.viewport.width}x${s.viewport.height} @${s.viewport.device_scale_factor}x
            &middot; ${s.pixels.width}x${s.pixels.height}px${s.http_status ? ` &middot; HTTP ${s.http_status}` : ''}
            <br><time datetime="${esc(s.captured_at)}">${esc(s.captured_at)}</time></figcaption>
        </figure>`).join('');
      rows.push(`
      <div class="row" data-state="${esc(first.state)}">
        <div class="rowhead"><span class="badge ${esc(first.state)}">${esc(label)}</span>${first.detail ? `<span class="detail">${esc(first.detail)}</span>` : ''}</div>
        <div class="cells">${cellHtml}</div>
      </div>`);
    }
    const skipped = (meta?.skipped_states ?? [])
      .map((n) => `<li>${esc(n.viewport)} ${esc(n.state)}: ${esc(n.reason)}</li>`).join('');
    sections.push(`
    <section class="route" data-route="${esc(meta?.pattern ?? key)}">
      <h2>${esc(meta?.pattern ?? key)}</h2>
      <p class="meta">${esc((meta?.sources ?? []).join(', '))}${meta?.example_url ? ` &middot; <code>${esc(meta.example_url)}</code>` : ''}</p>
      ${evidence.length ? `<p class="evidence">REA evidence: ${evidence.map((e) => `<code>${esc(e)}</code>`).join(' ')}</p>` : ''}
      ${rows.join('')}
      ${skipped ? `<details><summary>States not captured</summary><ul>${skipped}</ul></details>` : ''}
    </section>`);
  }

  const ro = m.read_only;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Screen contact sheet - ${esc(m.base_url)}</title>
<style>
  :root { color-scheme: light dark; --fg:#1b1b1f; --bg:#fafafa; --card:#fff; --line:#d9d9e0; --mute:#666; --acc:#4f46e5; }
  @media (prefers-color-scheme: dark) { :root { --fg:#ececf1; --bg:#16161a; --card:#1f1f25; --line:#34343d; --mute:#9a9aa6; --acc:#8b86ff; } }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 system-ui, sans-serif; color:var(--fg); background:var(--bg); }
  header { padding:20px 24px; border-bottom:1px solid var(--line); position:sticky; top:0; background:var(--bg); z-index:2; }
  h1 { margin:0 0 4px; font-size:18px; }
  header p { margin:0; color:var(--mute); }
  .controls { margin-top:10px; display:flex; gap:12px; flex-wrap:wrap; align-items:center; }
  .controls input { padding:6px 10px; border:1px solid var(--line); border-radius:6px; background:var(--card); color:var(--fg); min-width:220px; }
  .controls label { color:var(--mute); }
  main { padding:16px 24px 48px; }
  .route { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; margin:0 0 20px; }
  .route h2 { margin:0; font-size:16px; font-family:ui-monospace, monospace; }
  .meta, .evidence { margin:4px 0; color:var(--mute); font-size:12px; }
  code { font-family:ui-monospace, monospace; font-size:12px; word-break:break-all; }
  .row { margin-top:14px; }
  .rowhead { display:flex; gap:10px; align-items:center; margin-bottom:6px; }
  .badge { background:var(--acc); color:#fff; border-radius:999px; padding:1px 10px; font-size:12px; }
  .badge.error { background:#c2410c; } .badge.empty { background:#0f766e; } .badge.loading { background:#a16207; } .badge.modal { background:#7e22ce; } .badge.search { background:#0369a1; }
  .detail { color:var(--mute); font-size:12px; }
  .cells { display:flex; gap:16px; align-items:flex-start; overflow-x:auto; padding-bottom:6px; }
  .shot { margin:0; flex:0 0 auto; }
  .shot img { display:block; border:1px solid var(--line); border-radius:6px; background:#fff; }
  .shot.desktop img { width:520px; max-width:70vw; }
  .shot.phone img { width:180px; }
  figcaption { font-size:11px; color:var(--mute); margin-top:4px; max-width:520px; }
  details { margin-top:10px; color:var(--mute); font-size:12px; }
  footer { padding:0 24px 32px; color:var(--mute); font-size:12px; }
  .hide { display:none; }
</style>
</head>
<body>
<header>
  <h1>Screen contact sheet</h1>
  <p>${esc(m.base_url)} &middot; ${m.screenshots.length} screenshots &middot; ${m.routes.length} routes &middot; ${esc(m.finished_at)}</p>
  <div class="controls">
    <input id="q" type="search" placeholder="Filter by route or evidence ID">
    <label><input id="onlyStates" type="checkbox"> hide the plain loaded screens</label>
  </div>
</header>
<main>
${sections.join('\n') || '<p>No screenshots were captured.</p>'}
</main>
<footer>
  Read-only crawl. Blocked non-GET requests: ${ro.blocked_requests}. Skipped actions: ${ro.skipped_actions}. Skipped links: ${ro.skipped_links}.
  Details are in <a href="skipped.jsonl">skipped.jsonl</a> and <a href="manifest.json">manifest.json</a>.
</footer>
<script>
  const q = document.getElementById('q'), only = document.getElementById('onlyStates');
  function apply() {
    const term = q.value.trim().toLowerCase();
    document.querySelectorAll('.route').forEach((r) => {
      r.classList.toggle('hide', !!term && !r.textContent.toLowerCase().includes(term));
    });
    document.querySelectorAll('.row').forEach((r) => {
      r.classList.toggle('hide', only.checked && r.dataset.state === 'default');
    });
  }
  q.addEventListener('input', apply); only.addEventListener('change', apply);
</script>
</body>
</html>
`;
}

export function writeReports(outDir, manifest) {
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'index.html'), renderIndex(manifest));
}
