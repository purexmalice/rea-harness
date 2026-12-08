// A tiny fake app for the tests. It has a fake signed-in cookie, a Delete
// button and a Send form that POST, a modal, an error route, and it records
// every request it receives so a test can prove what did and did not arrive.

import http from 'node:http';

export const COOKIE = 'demo_session=ok';

const shell = (title, body, script = '') => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body{font:16px system-ui;margin:0;color:#222}
  header{background:#243;color:#fff;padding:12px 20px}
  nav a{color:#fff;margin-right:14px}
  main{padding:20px;max-width:900px}
  .card{border:1px solid #ccc;border-radius:8px;padding:12px;margin:10px 0}
  .tall{height:1200px;background:linear-gradient(#eef,#fee)}
  dialog,.dlg{border:1px solid #333;padding:16px;background:#fff}
  [hidden]{display:none}
</style></head><body>
<header><nav aria-label="Main">
  <a href="/">Home</a><a href="/products">Products</a><a href="/orders">Orders</a>
  <a href="/settings">Settings</a><a href="/broken">Status</a>
  <a href="/logout">Sign out</a>
</nav></header>
<main>${body}</main>
<script>
  const hit = (btn) => fetch('/api/click-log?btn=' + encodeURIComponent(btn));
  ${script}
</script></body></html>`;

const PRODUCTS = [{ id: 1, name: 'Alpha' }, { id: 2, name: 'Beta' }];
const ORDERS = [{ id: 101, total: 20 }, { id: 102, total: 35 }];

export function startDemoApp() {
  const log = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    log.push({ method: req.method, url: req.url });
    const send = (status, type, body) => { res.writeHead(status, { 'content-type': type }); res.end(body); };
    const html = (status, body) => send(status, 'text/html; charset=utf-8', body);
    const json = (status, obj) => send(status, 'application/json', JSON.stringify(obj));

    if (url.pathname === '/signin') {
      if (req.method === 'POST') return html(200, shell('Signed in?', '<p>posted</p>'));
      return html(200, `<!doctype html><title>Sign in</title><h1>Sign in</h1>
        <form method="post" action="/signin"><input name="email" type="email"><input name="password" type="password"><button>Sign in</button></form>`);
    }
    const signedIn = (req.headers.cookie || '').includes(COOKIE);
    if (!signedIn) {
      if (url.pathname.startsWith('/api/')) return json(401, { error: 'no session' });
      res.writeHead(302, { location: '/signin' });
      return res.end();
    }

    // ---- JSON API ----
    if (url.pathname === '/api/items') return json(200, { items: [{ title: 'First item' }, { title: 'Second item' }], total: 2 });
    if (url.pathname === '/api/products') return json(200, PRODUCTS);
    if (url.pathname === '/api/click-log') return json(200, { ok: true });
    if (url.pathname.startsWith('/api/') && req.method !== 'GET') return json(200, { changed: true });

    // ---- pages ----
    if (url.pathname === '/') {
      return html(200, shell('Home', `
        <h1>Home</h1>
        <p><a href="/products/1">Featured: Alpha</a></p>
        <p><a href="/account/delete">Delete account</a></p>
        <div id="items" class="card">Loading items...</div>
        <button id="open" aria-haspopup="dialog">View details</button>
        <button id="markread">Mark read</button>
        <button id="del">Delete</button>
        <form method="post" action="/api/send"><input name="msg" type="text"><button type="submit">Send message</button></form>
        <div id="dlg" class="dlg" role="dialog" aria-modal="true" hidden>
          <h2>Details</h2><p>Opened from the page.</p><button id="close">Close</button>
        </div>`, `
        fetch('/api/track', { method: 'POST', body: '{}' }).catch(() => {});
        try { navigator.sendBeacon('/api/beacon', 'x'); } catch (e) {}
        fetch('/api/items').then((r) => r.json()).then((d) => {
          document.getElementById('items').innerHTML = d.items.length
            ? d.items.map((i) => '<div>' + i.title + '</div>').join('')
            : '<em>No items yet. Nothing to show.</em>';
        });
        document.getElementById('open').onclick = () => { hit('open'); document.getElementById('dlg').hidden = false; };
        document.getElementById('close').onclick = () => { document.getElementById('dlg').hidden = true; };
        document.getElementById('markread').onclick = () => { hit('markread'); fetch('/api/mark-read', { method: 'POST' }); };
        document.getElementById('del').onclick = () => { hit('delete'); fetch('/api/delete', { method: 'POST' }); };
        document.querySelector('form button').addEventListener('click', () => hit('send'));
      `));
    }
    if (url.pathname === '/products') {
      const q = url.searchParams.get('q');
      return html(200, shell('Products', `
        <h1>Products</h1>
        <form method="get" action="/products" role="search"><input type="search" name="q" placeholder="Search products"></form>
        ${q ? `<p>Results for ${q.replace(/[<>&]/g, '')}</p>` : ''}
        <ul><li><a href="/products/1">Alpha</a></li><li><a href="/products/2">Beta</a></li></ul>
        <div class="tall"></div>`, `
        document.querySelector('input[type=search]').addEventListener('input', () => hit('typed'));`));
    }
    let m;
    if ((m = /^\/products\/(\d+)$/.exec(url.pathname))) {
      const p = PRODUCTS.find((x) => x.id === Number(m[1]));
      if (!p) return html(404, shell('Not found', '<h1>Product not found</h1><p>No such product.</p>'));
      return html(200, shell(`Product ${p.name}`, `<h1>${p.name}</h1><p>Product ${p.id}</p>`));
    }
    if (url.pathname === '/orders') {
      return html(200, shell('Orders', `<h1>Orders</h1>${ORDERS.map((o) => `<p><a href="/orders/${o.id}">Order ${o.id}</a></p>`).join('')}`));
    }
    if ((m = /^\/orders\/(\d+)$/.exec(url.pathname))) {
      const o = ORDERS.find((x) => x.id === Number(m[1]));
      if (!o) return html(404, shell('Not found', '<h1>Order not found</h1>'));
      return html(200, shell(`Order ${o.id}`, `<h1>Order ${o.id}</h1><p>Total ${o.total}</p>`));
    }
    if (url.pathname === '/settings') {
      return html(200, shell('Settings', `
        <h1>Settings</h1>
        <input id="note" type="text" name="note" placeholder="Note">
        <button id="del">Delete</button>
        <form method="post" action="/api/send"><button type="submit">Send</button></form>
        <button id="save">Save changes</button>
        <button id="pay">Pay now</button>
        <button id="mystery" aria-label="Archive this">&#8943;</button>`, `
        document.getElementById('note').addEventListener('input', () => hit('typed-note'));
        for (const id of ['del', 'save', 'pay', 'mystery']) document.getElementById(id).onclick = () => { hit(id); fetch('/api/' + id, { method: 'POST' }); };
        document.querySelector('form button').addEventListener('click', () => hit('send'));`));
    }
    if (url.pathname === '/reports') return html(200, shell('Reports', '<h1>Reports</h1><p>Only reachable by route inventory.</p>'));
    if (url.pathname.startsWith('/reports/')) return html(404, shell('Not found', '<h1>Report not found</h1>'));
    if (url.pathname === '/broken') return html(500, shell('Server error', '<h1>Something went wrong</h1><p>Error 500.</p>'));
    if (url.pathname === '/logout' || url.pathname === '/account/delete') {
      return html(200, shell('Danger', '<h1>This GET changed state</h1>'));
    }
    return html(404, shell('Not found', '<h1>404</h1><p>Nothing here.</p>'));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        host: '127.0.0.1',
        log,
        reset: () => { log.length = 0; },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}
