import { D1Database } from '@cloudflare/workers-types';

export interface Env {
  DB: D1Database;
  API_KEY: string;
}

interface ProgressPayload {
  hash: string;
  metadata?: {
    title?: string;
    authors?: string;
    filename?: string;
  };
  progress: string;
  percentage: number;
  force?: boolean;
}

interface LinkPayload {
  hash: string;
  overwrite_progress?: boolean;
}

interface PullPayload {
  hash: string;
  metadata: {
    title?: string;
    authors?: string;
    filename?: string;
  };
}

function unauthorized(): Response {
  return jsonResponse({ error: 'Unauthorized' }, 401, { 'Access-Control-Allow-Origin': '*' });
}

function jsonResponse(body: any, status = 200, extraHeaders?: Record<string, string>): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  };
  return new Response(JSON.stringify(body), { status, headers });
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

export function checkAuth(request: Request, env: Env): boolean {
  const auth = request.headers.get('Authorization');
  if (!auth) return false;
  const parts = auth.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return false;
  return parts[1] === env.API_KEY;
}

export async function handlePushProgress(request: Request, env: Env): Promise<Response> {
  if (!checkAuth(request, env)) return unauthorized();
  const body = await request.json<ProgressPayload>();
  const { hash, metadata, progress, percentage, force } = body;

  if (!hash || !progress || percentage == null) {
    return jsonResponse({ error: 'Missing required fields' }, 400);
  }

  // Find identity by hash
  let identity = await env.DB.prepare(
    'SELECT * FROM book_identities WHERE hash = ?'
  ).bind(hash).first<{ id: number; book_id: number; filename: string }>();

  let book_id: number;

  if (!identity) {
    const title = (metadata?.title || metadata?.filename || 'Untitled').trim();
    const authors = (metadata?.authors || '').trim();
    const result = await env.DB.prepare(
      'INSERT INTO books (title, authors) VALUES (?, ?)'
    ).bind(title, authors).run();
    book_id = result.meta.last_row_id as number;

    await env.DB.prepare(
      'INSERT INTO book_identities (book_id, hash, filename, updated_at) VALUES (?, ?, ?, unixepoch())'
    ).bind(book_id, hash, (metadata?.filename || '').trim()).run();
  } else {
    book_id = identity.book_id;
    await env.DB.prepare(
      'UPDATE book_identities SET updated_at = unixepoch() WHERE id = ?'
    ).bind(identity.id).run();
  }

  // Get current progress
  const current = await env.DB.prepare(
    'SELECT percentage FROM progress WHERE book_id = ?'
  ).bind(book_id).first<{ percentage: number | null }>();

  const server_pct = current?.percentage ?? 0;

  if (!force && percentage < server_pct) {
    return jsonResponse({
      error: 'Server has further progress',
      server_percentage: server_pct,
    }, 409);
  }

  // Upsert progress, keeping the one with higher percentage
  if (percentage >= server_pct) {
    await env.DB.prepare(
      'INSERT OR REPLACE INTO progress (book_id, progress, percentage, timestamp) VALUES (?, ?, ?, unixepoch())'
    ).bind(book_id, progress, percentage).run();
  }

  return jsonResponse({ document: hash, timestamp: Date.now() }, 200);
}

export async function handlePullProgress(url: URL, env: Env): Promise<Response> {
  const hash = url.pathname.split('/').pop() || '';
  if (!hash) return jsonResponse({ error: 'Missing hash' }, 400);

  const identity = await env.DB.prepare(
    'SELECT book_id FROM book_identities WHERE hash = ?'
  ).bind(hash).first<{ book_id: number }>();

  if (!identity) {
    return jsonResponse({ percentage: null, progress: null }, 200);
  }

  const row = await env.DB.prepare(
    `SELECT progress, percentage, timestamp
     FROM progress
     WHERE book_id = ?`
  ).bind(identity.book_id).first<{ progress: string; percentage: number; timestamp: number }>();

  if (!row) {
    return jsonResponse({ percentage: null, progress: null }, 200);
  }

  return jsonResponse({
    percentage: row.percentage,
    progress: row.progress,
    timestamp: row.timestamp,
  });
}

export async function handlePullByMetadata(request: Request, env: Env): Promise<Response> {
  if (!checkAuth(request, env)) return unauthorized();
  const body = await request.json<PullPayload>();
  const { hash, metadata } = body;
  if (!hash || !metadata) return jsonResponse({ error: 'Missing required fields' }, 400);

  const identity = await env.DB.prepare(
    'SELECT book_id FROM book_identities WHERE hash = ?'
  ).bind(hash).first<{ book_id: number }>();

  if (identity) {
    const row = await env.DB.prepare(
      'SELECT progress, percentage, timestamp FROM progress WHERE book_id = ?'
    ).bind(identity.book_id).first<{ progress: string; percentage: number; timestamp: number }>();
    return jsonResponse({
      percentage: row?.percentage ?? null,
      progress: row?.progress ?? null,
      timestamp: row?.timestamp ?? null,
      linked: false,
    });
  }

  const title = (metadata.title || metadata.filename || '').trim();
  const authors = (metadata.authors || '').trim();
  if (!title) return jsonResponse({ percentage: null, progress: null, linked: false }, 200);

  const book = await env.DB.prepare(
    'SELECT id FROM books WHERE title = ? AND authors = ?'
  ).bind(title, authors).first<{ id: number }>();

  if (!book) return jsonResponse({ percentage: null, progress: null, linked: false }, 200);

  await env.DB.prepare(
    'INSERT INTO book_identities (book_id, hash, filename, updated_at) VALUES (?, ?, ?, unixepoch())'
  ).bind(book.id, hash, (metadata.filename || '').trim()).run();

  const row = await env.DB.prepare(
    'SELECT progress, percentage, timestamp FROM progress WHERE book_id = ?'
  ).bind(book.id).first<{ progress: string; percentage: number; timestamp: number }>();

  return jsonResponse({
    percentage: row?.percentage ?? null,
    progress: row?.progress ?? null,
    timestamp: row?.timestamp ?? null,
    linked: true,
  });
}

export async function handleListBooks(env: Env): Promise<Response> {
  const books = await env.DB.prepare(
    `SELECT b.id, b.title, b.authors, COUNT(DISTINCT bi.id) as hash_count,
            MAX(p.percentage) as furthest_pct, MAX(p.timestamp) as last_ts
     FROM books b
     LEFT JOIN book_identities bi ON b.id = bi.book_id
     LEFT JOIN progress p ON b.id = p.book_id
     GROUP BY b.id
     ORDER BY b.created_at DESC`
  ).all<{ id: number; title: string; authors: string; hash_count: number; furthest_pct: number | null; last_ts: number | null }>();

  return jsonResponse({ books: books.results || [] });
}

export async function handleListBookHashes(env: Env, bookId: string): Promise<Response> {
  const book = await env.DB.prepare('SELECT id FROM books WHERE id = ?').bind(parseInt(bookId)).first<{ id: number }>();
  if (!book) return jsonResponse({ error: 'Book not found' }, 404);

  const hashes = await env.DB.prepare(
    'SELECT hash, filename, updated_at FROM book_identities WHERE book_id = ?'
  ).bind(book.id).all<{ hash: string; filename: string; updated_at: number | null }>();

  return jsonResponse({ hashes: hashes.results || [] });
}

export async function handleLinkBook(request: Request, env: Env, bookId: string): Promise<Response> {
  const body = await request.json<LinkPayload>();
  const { hash, overwrite_progress } = body;
  if (!hash) return jsonResponse({ error: 'Missing hash' }, 400);

  const book = await env.DB.prepare('SELECT id FROM books WHERE id = ?').bind(parseInt(bookId)).first<{ id: number }>();
  if (!book) return jsonResponse({ error: 'Book not found' }, 404);

  const identity = await env.DB.prepare('SELECT id, book_id FROM book_identities WHERE hash = ?').bind(hash).first<{ id: number; book_id: number | null }>();
  if (!identity) return jsonResponse({ error: 'Hash not found' }, 404);

  if (identity.book_id === book.id) {
    return jsonResponse({ message: 'Already linked' });
  }

  const source_book_id = identity.book_id!;

  await env.DB.prepare('UPDATE book_identities SET book_id = ? WHERE id = ?').bind(book.id, identity.id).run();

  if (overwrite_progress) {
    const source_progress = await env.DB.prepare(
      'SELECT progress, percentage FROM progress WHERE book_id = ?'
    ).bind(source_book_id).first<{ progress: string; percentage: number }>();
    if (source_progress) {
      await env.DB.prepare(
        'INSERT OR REPLACE INTO progress (book_id, progress, percentage, timestamp) VALUES (?, ?, ?, unixepoch())'
      ).bind(book.id, source_progress.progress, source_progress.percentage).run();
    }
  }

  const remaining = await env.DB.prepare(
    'SELECT id FROM book_identities WHERE book_id = ? LIMIT 1'
  ).bind(source_book_id).first<{ id: number }>();

  if (!remaining) {
    await env.DB.prepare('DELETE FROM progress WHERE book_id = ?').bind(source_book_id).run();
    await env.DB.prepare('DELETE FROM books WHERE id = ?').bind(source_book_id).run();
  }

  return jsonResponse({ message: 'Linked successfully' });
}

export async function handleDeleteBook(env: Env, bookId: string): Promise<Response> {
  await env.DB.prepare('DELETE FROM books WHERE id = ?').bind(parseInt(bookId)).run();
  return jsonResponse({ message: 'Deleted successfully' });
}

// ---------- Web UI ----------

const LOGIN_HTML = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ShelfSync Login</title>
<style>
body{font-family:system-ui,sans-serif;max-width:400px;margin:80px auto;padding:20px;background:#f5f5f5}
.card{background:#fff;padding:30px;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,0.1)}
input{width:100%;padding:10px;margin:10px 0;border:1px solid #ccc;border-radius:4px;box-sizing:border-box}
button{width:100%;padding:12px;background:#0066cc;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:16px}
button:hover{background:#0052a3}
h1{margin-top:0;text-align:center}
</style>
</head>
<body>
<div class="card">
<h1>ShelfSync</h1>
<p style="text-align:center;color:#666">Enter your API key to manage your library.</p>
<input type="password" id="key" placeholder="API Key" autofocus>
<button onclick="login()">Login</button>
<p id="err" style="color:red;text-align:center;display:none">Invalid API key</p>
</div>
<script>
function login(){
  const key = document.getElementById('key').value;
  fetch('/healthcheck',{headers:{'Authorization':'Bearer '+key}})
    .then(r=>{if(r.ok){localStorage.setItem('ss_key',key);location.href='/dashboard'}else{document.getElementById('err').style.display='block'}})
}
document.getElementById('key').addEventListener('keypress',e=>{if(e.key==='Enter')login()});
</script>
</body>
</html>`;

const DASHBOARD_HTML = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ShelfSync Dashboard</title>
<style>
body{font-family:system-ui,sans-serif;max-width:900px;margin:20px auto;padding:10px;background:#f5f5f5}
.card{background:#fff;padding:20px;border-radius:8px;margin-bottom:15px;box-shadow:0 1px 4px rgba(0,0,0,0.1)}
.header{display:flex;justify-content:space-between;align-items:center}
h1{margin:0;font-size:22px}
h2{margin:10px 0 5px;font-size:15px;color:#333}
.nav a{color:#0066cc;text-decoration:none;margin-left:10px}
table{width:100%;border-collapse:collapse;margin-top:8px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #eee}
th{color:#666;font-size:13px;text-transform:uppercase}
.actions button{padding:6px 12px;border:none;border-radius:4px;cursor:pointer;font-size:13px;margin-right:4px}
.btn-danger{background:#dc3545;color:#fff}
.btn-sm{padding:3px 8px;font-size:12px;border:1px solid #0066cc;background:#fff;color:#0066cc;border-radius:3px;cursor:pointer}
.modal-overlay{position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:1000}
.modal{background:#fff;padding:24px;border-radius:8px;max-width:400px;width:90%;box-shadow:0 4px 16px rgba(0,0,0,0.2)}
.modal p{margin:0 0 16px;font-size:15px;line-height:1.4}
.modal-actions{display:flex;flex-direction:column;gap:8px}
.modal-actions button{padding:10px;border:none;border-radius:4px;cursor:pointer;font-size:14px;font-weight:500}
.btn-keep{background:#fff;color:#333;border:1px solid #ccc!important}
.btn-replace{background:#0066cc;color:#fff}
.btn-cancel{background:#fff;color:#999;border:1px solid #ddd!important}
.meta{color:#666;font-size:13px}
.hash-list{margin-top:4px}
.hash-item{display:flex;align-items:center;gap:6px;padding:2px 0;font-size:12px;color:#555}
.hash-code{font-family:monospace;font-size:11px;color:#888}
input{padding:6px;border:1px solid #ccc;border-radius:4px}
.details-toggle{cursor:pointer;color:#0066cc;font-size:13px}
</style>
</head>
<body>
<div class="card">
<div class="header">
<h1>Library</h1>
<div class="nav">
<a href="#" onclick="logout()">Logout</a>
</div>
</div>
<table>
<thead><tr><th>Title / Authors</th><th>Hashes</th><th>Furthest %</th><th>Actions</th></tr></thead>
<tbody id="tbody"></tbody>
</table>
</div>
<div id="moveModal" class="modal-overlay" style="display:none">
<div class="modal">
<p>What should happen to the target book's reading progress?</p>
<div class="modal-actions">
<button class="btn-keep" onclick="doMove(false)">Keep target progress</button>
<button class="btn-replace" onclick="doMove(true)">Replace with this book's progress</button>
<button class="btn-cancel" onclick="cancelMove()">Cancel</button>
</div>
</div>
</div>
<script>
async function api(path, opts={}){
  const key = localStorage.getItem('ss_key');
  if(!key){location.href='/';return}
  const r = await fetch(path,{...opts,headers:{...opts.headers,'Authorization':'Bearer '+key}});
  if(r.status===401){localStorage.removeItem('ss_key');location.href='/';return}
  return r;
}
async function load(){
  const r = await api('/books');
  const data = await r.json();
  const tbody = document.getElementById('tbody');
  tbody.innerHTML = '';
  if(!data.books.length){tbody.innerHTML='<tr><td colspan="4" style="text-align:center;color:#999">No books yet</td></tr>';return}
  data.books.forEach(b=>{
    const tr = document.createElement('tr');
    tr.innerHTML = \`<td><strong>\${b.title||'Untitled'}</strong> <span class="meta">#\${b.id}</span><div class="meta">\${b.authors||''}</div></td>
      <td>\${b.hash_count} <span class="details-toggle" onclick="toggleHashes(\${b.id})">&#9662; hashes</span><div id="hashes-\${b.id}" class="hash-list" style="display:none"></div></td>
      <td>\${b.furthest_pct!=null?(b.furthest_pct*100).toFixed(2)+'%':'-'}</td>
      <td class="actions"><button class="btn-danger" onclick="del(\${b.id})">Delete</button></td>\`;
    tbody.appendChild(tr);
  });
}
async function toggleHashes(id){
  const el = document.getElementById('hashes-'+id);
  if(el.style.display==='none'){
    const r = await api('/books/'+id+'/hashes');
    const data = await r.json();
    el.innerHTML = data.hashes.map(h=>{
      return \`<div class="hash-item"><span>\${h.filename||'(unknown)'}</span> <span class="hash-code">\${h.hash}</span> \${h.updated_at?'<span class="meta">'+new Date(h.updated_at*1000).toLocaleDateString()+'</span>':''} <input type="number" id="mv-\${h.hash}" style="width:50px;font-size:12px" min="1" placeholder="ID"> <button class="btn-sm" onclick="moveHash('\${h.hash}',\${id})">Move</button></div>\`;
    }).join('');
    el.style.display='block';
  } else {
    el.style.display='none';
  }
}
let pendingMove = null;
function moveHash(hash,fromId){
  const input = document.getElementById('mv-'+hash);
  const targetId = input && parseInt(input.value);
  if(!targetId){alert('Select a target book first.');return}
  pendingMove = {hash, targetId};
  document.getElementById('moveModal').style.display='flex';
}
function cancelMove(){ pendingMove=null; document.getElementById('moveModal').style.display='none'; }
async function doMove(overwrite){
  const {hash, targetId} = pendingMove;
  pendingMove=null;
  document.getElementById('moveModal').style.display='none';
  const r = await api('/books/'+targetId+'/link',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({hash,overwrite_progress:overwrite})});
  if(!r.ok){const e=await r.json();alert('Error: '+e.error);return}
  load();
}
async function del(id){ if(!confirm('Delete this book and all linked progress?')) return; await api('/books/'+id,{method:'DELETE'}); load(); }
function logout(){ localStorage.removeItem('ss_key'); location.href='/'; }
load();
</script>
</body>
</html>`;

// ---------- Main Fetch Handler ----------

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS preflight for API routes
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        },
      });
    }

    // Web UI routes (before API routes to avoid browser nav hitting JSON API)
    if (path === '/' || path === '/login') {
      return htmlResponse(LOGIN_HTML);
    }

    if (path === '/dashboard') {
      return htmlResponse(DASHBOARD_HTML);
    }

    // Health check (also used by web UI login to verify key)
    if (path === '/healthcheck') {
      if (!checkAuth(request, env)) return unauthorized();
      return jsonResponse({ state: 'OK' });
    }

    // API routes
    if (path === '/sync/progress' && request.method === 'PUT') {
      if (!checkAuth(request, env)) return unauthorized();
      const extraHeaders = { 'Access-Control-Allow-Origin': '*' };
      try {
        const res = await handlePushProgress(request, env);
        res.headers.set('Access-Control-Allow-Origin', '*');
        return res;
      } catch (e) {
        return jsonResponse({ error: String(e) }, 500, { 'Access-Control-Allow-Origin': '*' });
      }
    }

    if (path === '/sync/progress/pull' && request.method === 'POST') {
      if (!checkAuth(request, env)) return unauthorized();
      try {
        const res = await handlePullByMetadata(request, env);
        res.headers.set('Access-Control-Allow-Origin', '*');
        return res;
      } catch (e) {
        return jsonResponse({ error: String(e) }, 500, { 'Access-Control-Allow-Origin': '*' });
      }
    }

    if (path.startsWith('/sync/progress/') && request.method === 'GET') {
      if (!checkAuth(request, env)) return unauthorized();
      const res = await handlePullProgress(url, env);
      res.headers.set('Access-Control-Allow-Origin', '*');
      return res;
    }

    if (path === '/books' && request.method === 'GET') {
      if (!checkAuth(request, env)) return unauthorized();
      return handleListBooks(env);
    }

    const hashesMatch = path.match(/^\/books\/([^/]+)\/hashes$/);
    if (hashesMatch && request.method === 'GET') {
      if (!checkAuth(request, env)) return unauthorized();
      return handleListBookHashes(env, hashesMatch[1]);
    }

    const linkMatch = path.match(/^\/books\/([^/]+)\/link$/);
    if (linkMatch && request.method === 'POST') {
      if (!checkAuth(request, env)) return unauthorized();
      return handleLinkBook(request, env, linkMatch[1]);
    }

    const deleteMatch = path.match(/^\/books\/([^/]+)$/);
    if (deleteMatch && request.method === 'DELETE') {
      if (!checkAuth(request, env)) return unauthorized();
      return handleDeleteBook(env, deleteMatch[1]);
    }

    return jsonResponse({ error: 'Not found' }, 404);
  },
};
