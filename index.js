const express = require('express');

const app = express();
const PORT = process.env.PORT || 3000;
const UPSTREAM = process.env.UPSTREAM_URL || 'https://apiii-xrina.my.id';
const API_NAME = process.env.API_NAME || 'Hellix API';

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

// Simple CORS
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

// In-memory route catalog
let catalog = {
  loaded: false,
  fetchedAt: null,
  creator: null,
  total: 0,
  routes: [],        // non-premium only
  premiumPaths: new Set(),
  allCount: 0,
};

function normalizePath(p) {
  if (!p) return '/';
  // keep leading slash, strip trailing slash (except root)
  let out = p.split('?')[0];
  if (!out.startsWith('/')) out = '/' + out;
  if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function applyCatalog(data) {
  const premiumPaths = new Set();
  const routes = [];
  for (const r of (data.routes || [])) {
    const route = {
      method: r.method || 'GET',
      path: r.path,
      category: r.category || 'Other',
      description: r.description || '',
      parameters: r.parameters || [],
      paramCount: r.paramCount || (r.parameters || []).length || 0,
      isApikey: !!r.isApikey,
      premium: !!r.premium,
    };
    if (route.premium) {
      premiumPaths.add(normalizePath(route.path));
    } else {
      routes.push(route);
    }
  }
  catalog = {
    loaded: true,
    fetchedAt: new Date().toISOString(),
    creator: data.creator || null,
    total: data.total || (data.routes || []).length,
    routes,
    premiumPaths,
    allCount: (data.routes || []).length,
  };
}

async function fetchCatalog() {
  // 1) Local fallback file (optional, useful for offline/dev or when upstream blocks catalog)
  try {
    const fs = require('fs');
    const p = require('path');
    const local = p.join(__dirname, 'routes.json');
    if (fs.existsSync(local)) {
      const data = JSON.parse(fs.readFileSync(local, 'utf8'));
      if (data && Array.isArray(data.routes)) {
        applyCatalog(data);
        console.log('[catalog] loaded from local routes.json');
        return true;
      }
    }
  } catch (err) {
    console.warn('[catalog] local routes.json read failed:', err.message);
  }

  const attempts = [
    { url: UPSTREAM + '/openapi.json', headers: { 'Accept': 'application/json', 'User-Agent': 'hellix-api/1.0' } },
    { url: UPSTREAM + '/', headers: { 'Accept': 'application/json', 'User-Agent': 'hellix-api/1.0' } },
    { url: UPSTREAM + '/', headers: { 'Accept': 'application/json, text/plain, */*', 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' } },
  ];

  for (const attempt of attempts) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const resp = await fetch(attempt.url, {
        headers: attempt.headers,
        signal: controller.signal,
        redirect: 'follow',
      });
      clearTimeout(timer);
      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      const text = await resp.text();
      if (!text) continue;
      // Try to parse JSON (some responses may be JSON with wrong content-type)
      let data;
      try {
        data = JSON.parse(text);
      } catch (_) {
        continue; // probably cloudflare challenge HTML
      }
      if (!data || !Array.isArray(data.routes)) continue;

      applyCatalog(data);
      console.log(`[catalog] loaded ${catalog.routes.length} non-premium routes (${catalog.premiumPaths.size} premium filtered) out of ${catalog.allCount}`);
      return true;
    } catch (err) {
      console.warn('[catalog] fetch attempt failed:', err.message);
    }
  }
  console.warn('[catalog] could not load upstream catalog; premium filtering will rely on path heuristics only');
  return false;
}

function isPremiumPath(pathname) {
  const p = normalizePath(pathname);
  if (catalog.premiumPaths.has(p)) return true;
  // Heuristic fallback: block obvious vip/premium path segments
  const lower = p.toLowerCase();
  if (/(^|\/)(vip|premium)(\/|$)/.test(lower)) return true;
  return false;
}

function groupByCategory(routes) {
  const groups = {};
  for (const r of routes) {
    const cat = r.category || 'Other';
    if (!groups[cat]) groups[cat] = [];
    groups[cat].push(r);
  }
  // sort categories and routes
  const ordered = {};
  for (const key of Object.keys(groups).sort((a, b) => a.localeCompare(b))) {
    ordered[key] = groups[key].sort((a, b) => a.path.localeCompare(b.path));
  }
  return ordered;
}

// Routes list endpoint (JSON)
app.get('/__routes', (req, res) => {
  res.json({
    status: true,
    name: API_NAME,
    catalogLoaded: catalog.loaded,
    fetchedAt: catalog.fetchedAt,
    available: catalog.routes.length,
    note: 'Only public endpoints are available.',
    routes: catalog.routes,
  });
});

// Favicon
app.get('/favicon.svg', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.type('image/svg+xml').send(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1e293b"/><path d="M17 20l12 12-12 12" fill="none" stroke="#f8fafc" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><line x1="36" y1="44" x2="48" y2="44" stroke="#f8fafc" stroke-width="6" stroke-linecap="round"/></svg>`);
});

// Simple docs page
app.get('/', (req, res) => {
  const grouped = groupByCategory(catalog.routes);
  const categories = Object.keys(grouped);
  const routeCount = catalog.routes.length;
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  // Compact data payload for the client-side endpoint modal
  const data = {};
  const rowsHtml = categories.map((cat, ci) => {
    const rows = grouped[cat].map((r, ri) => {
      const uid = `c${ci}e${ri}`;
      data[uid] = {
        path: r.path,
        method: (r.method || 'GET').toUpperCase(),
        desc: r.description || 'Tidak ada deskripsi.',
        params: (r.parameters || []).map(p => ({
          name: p.name,
          required: !!p.required,
          in: p.in || 'query',
          desc: p.description || '-',
          example: p.example,
          default: p.default,
          aliases: Array.isArray(p.aliases) ? p.aliases : [],
          options: Array.isArray(p.options) ? p.options : (Array.isArray(p.enum) ? p.enum : null),
        })),
        paramCount: r.paramCount || 0,
      };
      return `
          <button class="ep-row" onclick="openEp('${uid}')" data-search="${esc((cat + ' ' + r.path + ' ' + (r.description || '')).toLowerCase())}">
            <span class="method-badge">${esc(data[uid].method)}</span>
            <code class="ep-path">${esc(r.path)}</code>
            <svg class="ep-arrow" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="9 18 15 12 9 6"/></svg>
          </button>`;
    }).join('');

    return `
      <div class="category-block cat-block brutal-card">
        <button class="category-toggle" onclick="toggleCat(${ci})">
          <div class="category-left">
            <span class="category-bar"></span>
            <div>
              <span class="category-label">Category</span>
              <h3 class="category-name">${esc(cat)}</h3>
            </div>
          </div>
          <div class="category-right">
            <span class="category-count">${grouped[cat].length} Endpoints</span>
            <svg class="chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="6 9 12 15 18 9"/></svg>
          </div>
        </button>
        <div class="category-content" id="cat-${ci}"><div class="category-inner">${rows}</div></div>
      </div>`;
  }).join('\n');

  const payloadJson = JSON.stringify(data).replace(/</g, '\\u003c');

  res.type('html').send(`<!doctype html>
<html lang="id" data-theme="minimalist">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${esc(API_NAME)} | API Gateway</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;700;800&family=JetBrains+Mono:wght@400;700&display=swap" rel="stylesheet">
  <script>
    (function(){ try { var t = localStorage.getItem('hellix-theme') || 'minimalist'; document.documentElement.setAttribute('data-theme', t); } catch(e) {} })();
  </script>
  <style>
    :root{
      --radius:12px;
      --radius-lg:25px;
      --bg:#f8fafc;
      --grid:#e2e8f0;
      --card:#ffffff;
      --text:#1e293b;
      --main:#64748b;
      --soft:#f1f5f9;
      --on-main:#ffffff;
      --shadow:0 10px 30px rgba(0,0,0,.02);
      --mono:'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --sans:'Plus Jakarta Sans', ui-sans-serif, system-ui, -apple-system, sans-serif;
    }
    /* --- 4 tema dari Hellix repo --- */
    [data-theme="minimalist"]{
      --main:#64748b; --bg:#f8fafc; --card:#ffffff; --text:#1e293b; --grid:#e2e8f0;
      --radius:12px; --radius-lg:25px; --soft:#f1f5f9; --on-main:#ffffff;
      --shadow:0 10px 30px rgba(0,0,0,.02);
    }
    [data-theme="modern"]{
      --main:#007aff; --bg:#f2f2f7; --card:rgba(255,255,255,.8); --text:#000000; --grid:#e5e7eb;
      --radius:35px; --radius-lg:30px; --soft:#e6e6ef; --on-main:#ffffff;
      --shadow:0 10px 30px rgba(0,0,0,.05);
    }
    [data-theme="modern"] .brutal-card{ backdrop-filter:blur(20px); -webkit-backdrop-filter:blur(20px); box-shadow:0 10px 30px rgba(0,0,0,.05); }
    [data-theme="cute"]{
      --main:#fb7185; --bg:#fff1f2; --card:#ffffff; --text:#9f1239; --grid:#fecdd3;
      --radius:40px; --radius-lg:35px; --soft:#ffe4e9; --on-main:#ffffff;
      --shadow:0 10px 30px rgba(159,18,57,.06);
    }
    [data-theme="cute"] body{
      background-image:radial-gradient(var(--grid) 10%, transparent 10%);
      background-size:30px 30px;
      background-attachment:fixed;
    }
    [data-theme="cyborg"]{
      --main:#22d3ee; --bg:#020617; --card:#0f172a; --text:#f8fafc; --grid:#1e293b;
      --radius:8px; --radius-lg:14px; --soft:#0b1524; --on-main:#020617;
      --shadow:0 10px 30px rgba(0,0,0,.5);
    }
    *{box-sizing:border-box}
    html{scroll-behavior:smooth}
    body{
      margin:0; min-height:100vh; padding-bottom:80px;
      font-family:var(--sans); color:var(--text);
      background-color:var(--bg);
      background-image:linear-gradient(var(--grid) 1px, transparent 1px),linear-gradient(90deg, var(--grid) 1px, transparent 1px);
      background-size:25px 25px;
      transition:background-color .4s ease, color .4s ease;
    }
    code,pre{font-family:var(--mono)}
    button{font-family:inherit}

    .brutal-card{
      background:var(--card); border:2px solid var(--grid); border-radius:var(--radius);
      box-shadow:var(--shadow);
      transition:background-color .3s, border-color .3s, box-shadow .3s, transform .3s;
    }

    .nav{
      position:sticky; top:0; z-index:100;
      background:var(--card);
      background:color-mix(in srgb, var(--card) 85%, transparent);
      backdrop-filter:blur(12px); -webkit-backdrop-filter:blur(12px);
      border-bottom:2px solid var(--grid);
    }
    .nav-inner{max-width:1200px; margin:0 auto; padding:14px 22px; display:flex; align-items:center; justify-content:space-between; gap:14px;}
    .brand{display:flex; align-items:center; gap:12px; min-width:0}
    .brand-logo{
      width:40px; height:40px; flex-shrink:0; border-radius:12px;
      background:var(--text); color:var(--card);
      display:flex; align-items:center; justify-content:center;
      font-family:var(--mono); font-weight:700; font-size:15px; letter-spacing:-1px;
      box-shadow:0 8px 18px rgba(0,0,0,.14);
    }
    .brand-text{min-width:0}
    .brand-name{font-size:20px; font-weight:800; line-height:1; letter-spacing:-.04em; text-transform:uppercase; color:var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;}
    .brand-sub{font-size:9px; font-weight:800; letter-spacing:.22em; text-transform:uppercase; opacity:.4; margin-top:4px;}
    .nav-right{display:flex; align-items:center; gap:8px; flex-shrink:0;}
    .nav-pill{
      padding:8px 14px; border-radius:999px; border:2px solid var(--grid);
      font-size:10px; font-weight:800; text-transform:uppercase; letter-spacing:.09em;
      color:var(--muted, var(--text)); opacity:.75; white-space:nowrap;
    }
    .nav-pill b{color:var(--text); opacity:1;}
    .icon-btn{
      width:40px; height:40px; flex-shrink:0; border-radius:50%;
      border:2px solid var(--grid); background:transparent; color:var(--main);
      display:flex; align-items:center; justify-content:center; cursor:pointer;
      transition:background-color .2s ease, border-color .2s ease;
    }

    .theme-menu{
      position:fixed; top:68px; right:16px; z-index:220; width:224px;
      padding:20px; display:none; box-shadow:0 24px 50px rgba(0,0,0,.16);
    }
    .theme-menu.open{display:block; animation:menuIn .18s ease;}
    @keyframes menuIn{from{opacity:0; transform:translateY(-6px);} to{opacity:1; transform:none;}}
    .theme-title{display:flex; align-items:center; gap:8px; margin:0 0 14px; font-size:9px; font-weight:800; text-transform:uppercase; letter-spacing:.18em; opacity:.5;}
    .theme-option{
      width:100%; display:flex; align-items:center; gap:10px;
      padding:10px 12px; margin-bottom:6px; border:2px solid transparent; border-radius:10px;
      background:transparent; color:var(--text); font-size:10px; font-weight:800; text-transform:uppercase; letter-spacing:.08em; text-align:left; cursor:pointer;
      transition:background-color .15s ease, border-color .15s ease;
    }
    .theme-option:last-child{margin-bottom:0}
    .theme-option:hover{background:var(--bg)}
    .theme-option.active{border-color:var(--main); background:var(--bg)}
    .swatch{width:14px; height:14px; border-radius:50%; border:2px solid var(--grid); flex-shrink:0;}
    .swatch.minimalist{background:#f8fafc}
    .swatch.modern{background:#007aff}
    .swatch.cute{background:#fb7185}
    .swatch.cyborg{background:#22d3ee}

    .container{max-width:1200px; margin:0 auto; padding:28px 22px 0}

    .stats{display:grid; grid-template-columns:1fr 1fr; padding:32px 0; text-align:center; margin-bottom:24px; overflow:hidden;}
    .stat-box + .stat-box{border-left:2px solid var(--grid);}
    .stat-value{font-size:34px; line-height:1; font-weight:800; letter-spacing:-.04em; color:var(--text);}
    .stat-label{margin-top:8px; font-size:10px; font-weight:700; letter-spacing:.2em; text-transform:uppercase; opacity:.45;}

    .search-card{display:flex; align-items:center; gap:16px; padding:12px; margin-bottom:32px;}
    .search-icon{
      width:52px; height:52px; flex-shrink:0; border-radius:15px;
      background:var(--main); color:var(--on-main);
      display:flex; align-items:center; justify-content:center;
      box-shadow:0 8px 18px rgba(100,116,139,.28);
    }
    .search-input{
      width:100%; border:0; outline:none; background:transparent; color:var(--text);
      font-family:inherit; font-size:14px; font-weight:800; text-transform:uppercase; letter-spacing:.04em; padding:14px 4px;
    }
    .search-input::placeholder{color:var(--text); opacity:.35;}

    .toolbar{display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:20px; flex-wrap:wrap;}
    .toolbar-title{font-size:10px; font-weight:800; text-transform:uppercase; letter-spacing:.18em; opacity:.45;}
    .toolbar-actions{display:flex; gap:8px;}
    .mini-btn{
      font-size:10px; font-weight:800; text-transform:uppercase; letter-spacing:.08em;
      padding:8px 12px; border-radius:10px; border:2px solid var(--grid);
      background:var(--card); color:var(--text); opacity:.7; cursor:pointer; transition:all .15s ease;
    }

    .category-block{overflow:hidden; margin-bottom:24px;}
    .category-toggle{
      width:100%; padding:24px; border:0; background:transparent; cursor:pointer;
      display:flex; align-items:center; justify-content:space-between; gap:16px; text-align:left;
    }
    .category-left{display:flex; align-items:center; gap:14px; min-width:0;}
    .category-bar{width:8px; height:40px; flex-shrink:0; border-radius:999px; background:var(--main);}
    .category-label{display:block; margin-bottom:3px; font-size:8px; font-weight:800; letter-spacing:.2em; text-transform:uppercase; opacity:.3;}
    .category-name{margin:0; font-size:20px; font-weight:800; font-style:italic; letter-spacing:-.05em; text-transform:uppercase; color:var(--text); line-height:1.1;}
    .category-right{display:flex; align-items:center; gap:16px; flex-shrink:0;}
    .category-count{
      padding:5px 12px; border-radius:999px; border:2px solid var(--main); color:var(--main);
      font-size:10px; font-weight:800; text-transform:uppercase; letter-spacing:.1em; white-space:nowrap;
    }
    .chevron{color:var(--text); opacity:.5; transition:transform .35s cubic-bezier(.22,1,.36,1); flex-shrink:0;}
    .category-block.open .chevron{transform:rotate(180deg);}
    .category-content{
      display:grid; grid-template-rows:0fr;
      background:var(--soft);
      background:color-mix(in srgb, var(--bg) 55%, transparent);
      transition:grid-template-rows .4s cubic-bezier(.22,1,.36,1);
    }
    .category-block.open .category-content{grid-template-rows:1fr;}
    .category-inner{
      min-height:0; overflow:hidden;
      padding:14px; display:grid; gap:8px;
    }
    .category-block.open .category-inner{border-top:2px dashed var(--grid);}

    /* Compact GET rows */
    .ep-row{
      display:flex; align-items:center; gap:12px; width:100%;
      padding:13px 14px; border:2px solid transparent; border-radius:12px;
      background:transparent; color:var(--text); cursor:pointer; text-align:left;
      transition:background-color .15s ease, border-color .15s ease;
    }
    .method-badge{
      flex-shrink:0; padding:4px 9px; border-radius:6px;
      background:var(--main); color:var(--on-main);
      font-family:var(--mono); font-size:8px; font-weight:700; letter-spacing:.08em; text-transform:uppercase;
    }
    .ep-path{font-size:12.5px; font-weight:700; color:var(--text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0;}
    .ep-arrow{margin-left:auto; flex-shrink:0; opacity:.3; transition:transform .15s ease, opacity .15s ease;}
    .ep-hidden{display:none !important;}

    /* Modal */
    .modal-backdrop{
      position:fixed; inset:0; z-index:300; display:none;
      background:rgba(15,23,42,.55); backdrop-filter:blur(4px); -webkit-backdrop-filter:blur(4px);
      align-items:center; justify-content:center; padding:20px;
    }
    .modal-backdrop.open{display:flex; animation:fadeIn .18s ease;}
    @keyframes fadeIn{from{opacity:0;} to{opacity:1;}}
    .modal{
      width:min(680px, 100%); max-height:88vh; overflow:auto;
      padding:26px; box-shadow:0 30px 70px rgba(0,0,0,.3);
      animation:modalIn .22s ease;
    }
    @keyframes modalIn{from{opacity:0; transform:translateY(14px) scale(.98);} to{opacity:1; transform:none;}}
    .modal-head{display:flex; align-items:center; gap:12px; margin-bottom:10px;}
    .modal-path{font-size:13px; font-weight:700; color:var(--text); word-break:break-all; min-width:0;}
    .modal-close{
      margin-left:auto; flex-shrink:0; width:34px; height:34px; border-radius:10px;
      border:2px solid var(--grid); background:transparent; color:var(--text); cursor:pointer;
      display:flex; align-items:center; justify-content:center; font-size:15px; font-weight:800;
      transition:border-color .15s ease, background-color .15s ease;
    }
    .modal-desc{margin:0 0 18px; font-size:11.5px; line-height:1.7; opacity:.6;}

    .params-wrap{display:grid; gap:16px; margin-bottom:20px;}
    .param-label{display:flex; align-items:center; gap:8px; margin-bottom:6px; font-size:10px; font-weight:800; text-transform:uppercase; letter-spacing:.08em; opacity:.42;}
    .param-label .req{color:#dc6b6b; opacity:1;}
    .param-label .opt{font-size:8px; border:1px solid var(--grid); border-radius:999px; padding:1px 6px; opacity:.8;}
    .param-in{font-size:8px; letter-spacing:.1em; opacity:.75; margin-left:auto;}
    .param-desc{font-size:10.5px; line-height:1.6; opacity:.5; margin-bottom:7px;}
    .param-extra{margin-top:5px; font-size:10px; opacity:.45;}
    .param-extra code{background:var(--soft); padding:1px 6px; border-radius:5px; color:var(--text);}
    .param-input{
      display:block; width:100%; padding:15px 16px;
      border:2px solid var(--grid); border-radius:15px;
      background:var(--bg); color:var(--text);
      font-family:inherit; font-size:12px; font-weight:700; outline:none;
      transition:border-color .15s ease;
    }
    .param-input::placeholder{color:var(--text); opacity:.32; font-weight:600;}
    .param-input:focus{border-color:var(--main);}

    .endpoint-actions{display:flex; align-items:center; gap:10px; flex-wrap:wrap;}
    .btn-exec{
      padding:15px 34px; border:0; border-radius:20px;
      background:var(--text); color:var(--card);
      font-size:10px; font-weight:800; text-transform:uppercase; letter-spacing:.07em;
      cursor:pointer; box-shadow:0 10px 22px rgba(0,0,0,.14);
      transition:transform .15s ease, opacity .15s ease;
    }
    .btn-exec:active{transform:scale(.95);}
    .btn-exec:disabled{opacity:.6; cursor:wait; transform:none;}
    .btn-clear{
      padding:15px 20px; border:2px solid var(--grid); border-radius:20px;
      background:transparent; color:var(--text); opacity:.6;
      font-size:10px; font-weight:800; text-transform:uppercase; letter-spacing:.07em; cursor:pointer;
      transition:opacity .15s ease, border-color .15s ease;
    }

    .console{
      display:none; margin-top:28px; padding:24px;
      background:#0f172a; border:4px solid #1e293b; border-radius:20px;
      box-shadow:inset 0 2px 8px rgba(0,0,0,.35);
    }
    .console.show{display:block; animation:consoleIn .2s ease;}
    @keyframes consoleIn{from{opacity:0; transform:translateY(-4px);} to{opacity:1; transform:none;}}
    .console-bar{
      display:flex; align-items:center; gap:8px; padding:8px 10px; margin-bottom:16px;
      background:#1e293b; border:1px solid #334155; border-radius:12px;
    }
    .console-dots{display:flex; gap:6px; flex-shrink:0;}
    .dot{width:10px; height:10px; border-radius:50%; display:block;}
    .dot.red{background:#ef4444;}
    .dot.yellow{background:#eab308;}
    .dot.green{background:#22c55e;}
    .console-url{font-family:var(--mono); font-size:10px; color:#94a3b8; margin-left:6px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0;}
    .console-status{font-family:var(--mono); font-size:9px; font-weight:700; color:#94a3b8; margin-left:auto; white-space:nowrap;}
    .console-status.ok{color:#34d399;}
    .console-status.err{color:#f87171;}
    .console-copy{
      flex-shrink:0; font-family:var(--mono); font-size:9px; color:#94a3b8;
      background:transparent; border:1px solid #475569; border-radius:6px; padding:3px 8px; cursor:pointer;
    }
    .console-media{display:none;}
    .console-media.show{display:block; margin-bottom:16px;}
    .console-media img{display:block; width:100%; border-radius:12px; border:2px solid #334155;}
    .console-body{
      margin:0; max-height:400px; overflow:auto;
      font-family:var(--mono); font-size:11px; line-height:1.75;
      color:#34d399; white-space:pre-wrap; word-break:break-word;
    }
    .console-body:empty{display:none;}

    .empty{background:var(--card); border:2px dashed var(--grid); border-radius:var(--radius); padding:36px 20px; text-align:center; color:var(--main); font-size:12px; font-weight:700;}
    .no-results{display:none; margin-top:10px;}
    .no-results.show{display:block;}
    .footer{margin-top:28px; padding:14px 4px; text-align:center; font-size:9px; font-weight:800; text-transform:uppercase; letter-spacing:.18em; opacity:.35;}

    .to-top{
      position:fixed; right:18px; bottom:18px; z-index:70;
      width:44px; height:44px; border-radius:14px;
      border:2px solid var(--grid); background:var(--card); color:var(--text);
      font-size:17px; cursor:pointer; box-shadow:var(--shadow);
      opacity:0; pointer-events:none; transform:translateY(8px);
      transition:opacity .25s ease, transform .25s ease;
    }
    .to-top.show{opacity:1; pointer-events:auto; transform:none;}

    @media (hover:hover) and (pointer:fine){
      .category-block:hover{transform:scale(1.01); box-shadow:0 18px 44px rgba(0,0,0,.07);}
      .ep-row:hover{background:var(--soft); border-color:var(--grid);}
      .ep-row:hover .ep-arrow{transform:translateX(3px); opacity:.7;}
      .icon-btn:hover{background:var(--soft); border-color:var(--main);}
      .mini-btn:hover{opacity:1; border-color:var(--main);}
      .btn-exec:hover{transform:scale(1.05);}
      .btn-clear:hover{opacity:1; border-color:var(--main);}
      .modal-close:hover{background:var(--soft); border-color:var(--main);}
      .console-copy:hover{color:#e2e8f0; border-color:#94a3b8;}
      .to-top:hover{border-color:var(--main);}
    }

    @media (max-width:760px){
      .container{padding:18px 14px 0}
      .nav-inner{padding:10px 12px; gap:8px; flex-wrap:nowrap}
      .brand{gap:8px; flex:1 1 auto; min-width:0}
      .brand-logo{width:36px; height:36px; border-radius:10px; font-size:13px}
      .brand-name{font-size:15px}
      .brand-sub{display:none}
      .nav-pill{padding:7px 10px; font-size:9px; letter-spacing:.04em}
      .icon-btn{width:36px; height:36px}
      .theme-menu{top:60px; right:12px}
      .stats{padding:24px 0; margin-bottom:18px}
      .stat-value{font-size:28px}
      .stat-label{font-size:9px; letter-spacing:.14em}
      .search-card{padding:10px; gap:12px; margin-bottom:22px}
      .search-icon{width:44px; height:44px; border-radius:12px}
      .search-input{font-size:12px; padding:12px 2px}
      .toolbar{margin-bottom:14px}
      .toolbar-title{display:none}
      .toolbar-actions{width:100%}
      .mini-btn{flex:1; text-align:center}
      .category-block{margin-bottom:16px}
      .category-toggle{padding:16px}
      .category-bar{width:6px; height:34px}
      .category-name{font-size:17px}
      .category-count{padding:4px 9px; font-size:8px; letter-spacing:.06em}
      .category-right{gap:10px}
      .category-inner{padding:10px; gap:6px}
      .ep-row{padding:11px 12px; gap:10px}
      .ep-path{font-size:11.5px}
      .ep-arrow{display:none}
      .modal-backdrop{padding:0; align-items:flex-end;}
      .modal{
        width:100%; max-height:92vh; padding:20px 16px;
        border-radius:var(--radius-lg) var(--radius-lg) 0 0;
        border-bottom:0;
      }
      .endpoint-actions{gap:8px}
      .btn-exec{flex:1; padding:14px 20px; border-radius:17px}
      .btn-clear{padding:14px 16px; border-radius:17px}
      .console{padding:14px; margin-top:22px; border-width:3px; border-radius:16px}
      .console-bar{margin-bottom:12px}
      .console-url{display:none}
      .to-top{right:12px; bottom:12px}
    }
    @media (max-width:380px){
      .brand-name{font-size:13px}
      .nav-pill{display:none}
    }
  </style>
</head>
<body>
  <nav class="nav">
    <div class="nav-inner">
      <div class="brand">
        <div class="brand-logo">&gt;_</div>
        <div class="brand-text">
          <div class="brand-name">${esc(API_NAME)}</div>
          <div class="brand-sub">Rest API Documentation</div>
        </div>
      </div>
      <div class="nav-right">
        <div class="nav-pill"><b id="navCount">${routeCount}</b> Endpoints</div>
        <button class="icon-btn" id="themeBtn" onclick="toggleThemeMenu()" title="Palette" aria-label="Palette">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.68-.75 1.68-1.68 0-.44-.16-.84-.44-1.14-.28-.3-.44-.7-.44-1.14 0-.93.75-1.68 1.68-1.68H16c3.31 0 6-2.69 6-6 0-3.31-4.5-6-10-6z"/></svg>
        </button>
      </div>
    </div>
  </nav>

  <div id="themeMenu" class="theme-menu brutal-card">
    <p class="theme-title">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="m12 3 1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3z"/></svg>
      Theme
    </p>
    <button class="theme-option" data-theme="minimalist" onclick="setTheme('minimalist')"><span class="swatch minimalist"></span> Minimalist</button>
    <button class="theme-option" data-theme="modern" onclick="setTheme('modern')"><span class="swatch modern"></span> Modern</button>
    <button class="theme-option" data-theme="cute" onclick="setTheme('cute')"><span class="swatch cute"></span> Cute</button>
    <button class="theme-option" data-theme="cyborg" onclick="setTheme('cyborg')"><span class="swatch cyborg"></span> Cyborg</button>
  </div>

  <div class="container">
    <div class="stats brutal-card">
      <div class="stat-box">
        <div class="stat-value" id="statEndpoints">${routeCount}</div>
        <div class="stat-label">Endpoints</div>
      </div>
      <div class="stat-box">
        <div class="stat-value" id="statCategories">${categories.length}</div>
        <div class="stat-label">Categories</div>
      </div>
    </div>

    <div class="search-card brutal-card">
      <div class="search-icon">
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.65" y2="16.65"></line></svg>
      </div>
      <input id="searchInput" class="search-input" type="text" placeholder="Search endpoints..." oninput="filterEndpoints()" />
    </div>

    <div class="toolbar">
      <span class="toolbar-title">Klik endpoint untuk isi parameter &amp; GET</span>
      <div class="toolbar-actions">
        <button class="mini-btn" onclick="expandAll(true)">Expand all</button>
        <button class="mini-btn" onclick="expandAll(false)">Collapse all</button>
      </div>
    </div>

    <div id="apiContainer">
      ${rowsHtml || `<div class="empty"><b>Belum ada endpoint yang dimuat.</b><br>Coba muat ulang halaman beberapa saat lagi.</div>`}
      <div id="noResults" class="empty no-results">Tidak ada endpoint yang cocok dengan pencarian.</div>
    </div>

    <div class="footer">${esc(API_NAME)} &mdash; REST API</div>
  </div>

  <button class="to-top" id="toTop" onclick="window.scrollTo({top:0,behavior:'smooth'})" aria-label="Kembali ke atas">&#8593;</button>

  <!-- Endpoint detail modal -->
  <div class="modal-backdrop" id="modalWrap" onclick="backdropClose(event)">
    <div class="modal brutal-card" role="dialog" aria-modal="true">
      <div class="modal-head">
        <span class="method-badge" id="modalMethod">GET</span>
        <code class="modal-path" id="modalPath"></code>
        <button class="modal-close" onclick="closeModal()" aria-label="Tutup">&#10005;</button>
      </div>
      <p class="modal-desc" id="modalDesc"></p>
      <div class="params-wrap" id="modalParams"></div>
      <div class="endpoint-actions">
        <button class="btn-exec" id="modalExec" onclick="runRequest()">Execute Request</button>
        <button class="btn-clear" onclick="resetModal()">Reset</button>
      </div>
      <div class="console" id="modalConsole">
        <div class="console-bar">
          <span class="console-dots">
            <span class="dot red"></span><span class="dot yellow"></span><span class="dot green"></span>
          </span>
          <span class="console-url" id="modalUrl"></span>
          <span class="console-status" id="modalStatus"></span>
          <button class="console-copy" onclick="copyRes()">copy</button>
        </div>
        <div class="console-media" id="modalMedia"></div>
        <pre class="console-body" id="modalOut"></pre>
      </div>
    </div>
  </div>

  <script>
    var DATA = ${payloadJson};
    var currentPath = '';
    var currentMethod = 'GET';

    function toggleThemeMenu() { document.getElementById('themeMenu').classList.toggle('open'); }
    function setTheme(theme) {
      document.documentElement.setAttribute('data-theme', theme);
      try { localStorage.setItem('hellix-theme', theme); } catch(e) {}
      document.getElementById('themeMenu').classList.remove('open');
      syncThemeMenu();
    }
    function syncThemeMenu() {
      var current = document.documentElement.getAttribute('data-theme') || 'minimalist';
      document.querySelectorAll('.theme-option').forEach(function(btn) {
        btn.classList.toggle('active', btn.getAttribute('data-theme') === current);
      });
    }
    document.addEventListener('click', function(e) {
      var menu = document.getElementById('themeMenu');
      if (!menu) return;
      if (!e.target.closest('#themeMenu') && !e.target.closest('#themeBtn')) menu.classList.remove('open');
    });
    syncThemeMenu();

    window.addEventListener('scroll', function() {
      var btn = document.getElementById('toTop');
      if (btn) btn.classList.toggle('show', window.scrollY > 400);
    });

    function toggleCat(id) {
      var content = document.getElementById('cat-' + id);
      var block = content ? content.parentElement : null;
      if (block) block.classList.toggle('open');
    }

    function expandAll(open) {
      document.querySelectorAll('.category-block').forEach(function(b) {
        b.classList.toggle('open', open);
      });
    }

    function filterEndpoints() {
      var q = (document.getElementById('searchInput').value || '').toLowerCase().trim();
      var totalVisible = 0;
      document.querySelectorAll('.cat-block').forEach(function(block) {
        var visibleInCat = 0;
        block.querySelectorAll('.ep-row').forEach(function(row) {
          var hay = (row.getAttribute('data-search') || '').toLowerCase();
          var show = !q || hay.indexOf(q) !== -1;
          row.classList.toggle('ep-hidden', !show);
          if (show) visibleInCat++;
        });
        block.style.display = visibleInCat ? '' : 'none';
        if (q && visibleInCat) block.classList.add('open');
        totalVisible += visibleInCat;
      });
      document.getElementById('noResults').classList.toggle('show', totalVisible === 0);
      document.getElementById('statEndpoints').textContent = totalVisible;
      document.getElementById('navCount').textContent = totalVisible;
    }

    /* ---- Modal / GET feature ---- */
    function openEp(uid) {
      var ep = DATA[uid];
      if (!ep) return;
      currentPath = ep.path;
      currentMethod = ep.method || 'GET';

      document.getElementById('modalMethod').textContent = currentMethod;
      document.getElementById('modalPath').textContent = ep.path;
      document.getElementById('modalDesc').textContent = ep.desc;

      var wrap = document.getElementById('modalParams');
      wrap.innerHTML = '';
      if (ep.params.length) {
        ep.params.forEach(function(p) {
          var extra = '';
          if (p.example) extra += '<div class="param-extra">contoh: <code>' + esc(p.example) + '</code></div>';
          if (p.default !== undefined && p.default !== null && p.default !== '') extra += '<div class="param-extra">default: <code>' + esc(p.default) + '</code></div>';
          if (p.aliases && p.aliases.length) extra += '<div class="param-extra">alias: ' + p.aliases.map(function(a){ return '<code>' + esc(a) + '</code>'; }).join(' ') + '</div>';

          var control;
          if (p.options && p.options.length) {
            var sel = p.options.map(function(o) {
              var isSel = String(o) === String(p.default ?? p.example);
              return '<option value="' + esc(o) + '"' + (isSel ? ' selected' : '') + '>' + esc(o) + '</option>';
            }).join('');
            control = '<select class="param-input" data-name="' + esc(p.name) + '" data-required="' + (p.required ? '1' : '0') + '"><option value="">-- pilih --</option>' + sel + '</select>';
          } else {
            control = '<input class="param-input" data-name="' + esc(p.name) + '" data-required="' + (p.required ? '1' : '0') + '" placeholder="' + esc(p.example || p.name) + '"' + (p.example ? ' value="' + esc(p.example) + '"' : '') + ' />';
          }

          var field = document.createElement('div');
          field.innerHTML =
            '<label class="param-label">' + esc(p.name) +
            (p.required ? '<span class="req">*</span>' : '<span class="opt">optional</span>') +
            '<span class="param-in">' + esc(p.in || 'query') + '</span></label>' +
            '<div class="param-desc">' + esc(p.desc || '-') + '</div>' + extra + control;
          while (field.firstChild) wrap.appendChild(field.firstChild);
        });
      } else {
        var hint = ep.paramCount > 0
          ? 'Endpoint ini butuh sekitar ' + ep.paramCount + ' parameter. Isi manual di bawah.'
          : 'Tidak ada parameter wajib. Bisa diisi manual jika perlu.';
        var field = document.createElement('div');
        field.innerHTML =
          '<label class="param-label">query <span class="opt">manual</span></label>' +
          '<div class="param-desc">' + hint + ' Contoh: <code>id=1280</code></div>' +
          '<input class="param-input" data-name="__manual__" data-required="0" placeholder="contoh: id=1280" />';
        while (field.firstChild) wrap.appendChild(field.firstChild);
      }

      var box = document.getElementById('modalWrap');
      box.classList.add('open');
      document.body.style.overflow = 'hidden';
    }

    function esc(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function closeModal() {
      document.getElementById('modalWrap').classList.remove('open');
      document.body.style.overflow = '';
    }
    function backdropClose(e) {
      if (e.target === e.currentTarget) closeModal();
    }
    document.addEventListener('keydown', function(e) {
      var modal = document.getElementById('modalWrap');
      if (modal.classList.contains('open') && e.key === 'Escape') closeModal();
      if (modal.classList.contains('open') && e.key === 'Enter' && e.target.classList && e.target.classList.contains('param-input')) {
        document.getElementById('modalExec').click();
      }
      if (e.target && e.target.id === 'searchInput' && e.key === 'Escape') {
        e.target.value = '';
        filterEndpoints();
      }
    });

    function resetModal() {
      document.querySelectorAll('#modalParams .param-input').forEach(function(i) { i.value = ''; });
      var box = document.getElementById('modalConsole');
      box.classList.remove('show');
      document.getElementById('modalOut').textContent = '';
      document.getElementById('modalStatus').textContent = '';
      document.getElementById('modalUrl').textContent = '';
      var media = document.getElementById('modalMedia');
      media.innerHTML = '';
      media.classList.remove('show');
    }

    function buildUrl(path) {
      var params = new URLSearchParams();
      document.querySelectorAll('#modalParams .param-input').forEach(function(input) {
        var v = input.value.trim();
        var name = input.getAttribute('data-name');
        if (!v) return;
        if (name === '__manual__') {
          var raw = v.replace(/^\\?/, '');
          raw.split('&').forEach(function(part) {
            if (!part) return;
            var idx = part.indexOf('=');
            if (idx === -1) params.set(decodeURIComponent(part), '');
            else params.set(decodeURIComponent(part.slice(0, idx)), decodeURIComponent(part.slice(idx + 1)));
          });
        } else {
          params.set(name, v);
        }
      });
      var qs = params.toString();
      return path + (qs ? '?' + qs : '');
    }

    function setConsole(code, text, isErr, url) {
      var box = document.getElementById('modalConsole');
      var out = document.getElementById('modalOut');
      var status = document.getElementById('modalStatus');
      var media = document.getElementById('modalMedia');
      if (url) document.getElementById('modalUrl').textContent = url;
      box.classList.add('show');
      out.textContent = text || '';
      media.innerHTML = '';
      media.classList.remove('show');
      var label = (code == null) ? 'LOADING' : (code === 0 ? 'ERROR' : 'HTTP ' + code);
      status.className = 'console-status ' + (isErr ? 'err' : 'ok');
      status.textContent = label;
    }

    async function runRequest() {
      var inputs = document.querySelectorAll('#modalParams .param-input');
      for (var i = 0; i < inputs.length; i++) {
        var input = inputs[i];
        if (input.getAttribute('data-required') === '1' && !input.value.trim()) {
          input.focus();
          setConsole(400, JSON.stringify({ status: false, message: 'Parameter "' + input.getAttribute('data-name') + '" wajib diisi.' }, null, 2), true, currentMethod + ' ' + currentPath);
          return;
        }
      }

      var url = buildUrl(currentPath);
      setConsole(null, 'Mengirim request...', false, currentMethod + ' ' + url);

      var btn = document.getElementById('modalExec');
      var btnHtml = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = 'Loading...';
      try {
        var resp = await fetch(url, { method: currentMethod || 'GET' });
        var ct = resp.headers.get('content-type') || '';
        if (ct.indexOf('image/') !== -1) {
          var objUrl = URL.createObjectURL(await resp.blob());
          setConsole(resp.status, '', !resp.ok, currentMethod + ' ' + url);
          var media = document.getElementById('modalMedia');
          var img = document.createElement('img');
          img.src = objUrl;
          img.alt = 'Response image';
          img.onload = function() { URL.revokeObjectURL(objUrl); };
          media.appendChild(img);
          media.classList.add('show');
        } else {
          var text;
          if (ct.indexOf('application/json') !== -1) {
            var d = await resp.json();
            text = JSON.stringify(d, null, 2);
          } else {
            text = await resp.text();
            try { text = JSON.stringify(JSON.parse(text), null, 2); } catch (e) {}
          }
          setConsole(resp.status, text, !resp.ok, currentMethod + ' ' + url);
        }
      } catch (err) {
        setConsole(0, JSON.stringify({ status: false, message: 'Request gagal', error: String(err) }, null, 2), true, currentMethod + ' ' + url);
      } finally {
        btn.disabled = false;
        btn.innerHTML = btnHtml;
      }
    }

    function copyRes() {
      var text = document.getElementById('modalOut').textContent || '';
      if (navigator.clipboard) navigator.clipboard.writeText(text).catch(function() {});
      var b = document.querySelector('#modalConsole .console-copy');
      if (b) {
        b.textContent = 'copied!';
        setTimeout(function() { b.textContent = 'copy'; }, 1200);
      }
    }
  </script>
</body>
</html>`);
});

// Proxy handler for everything else
app.all('*', async (req, res) => {
  const pathname = req.path;

  // Block premium routes
  if (isPremiumPath(pathname)) {
    return res.status(403).json({
      status: false,
      message: 'Endpoint ini tidak tersedia.',
      path: pathname,
    });
  }

  // Build upstream URL
  const target = UPSTREAM + pathname + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');

  // Prepare headers
  const headers = {};
  const skip = new Set(['host', 'connection', 'content-length', 'accept-encoding', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-vercel-deployment-url', 'x-vercel-id', 'x-vercel-forwarded-for']);
  for (const [k, v] of Object.entries(req.headers)) {
    if (!skip.has(k.toLowerCase()) && typeof v === 'string') headers[k] = v;
  }
  // Ensure a sane UA and accept
  if (!headers['user-agent']) headers['user-agent'] = 'hellix-api/1.0';
  headers['accept'] = headers['accept'] || '*/*';

  const options = {
    method: req.method,
    headers,
    redirect: 'follow',
  };

  // Forward body for non-GET/HEAD
  if (!['GET', 'HEAD'].includes(req.method)) {
    const ct = (req.headers['content-type'] || '').toLowerCase();
    if (ct.includes('application/json')) {
      options.body = JSON.stringify(req.body || {});
      headers['content-type'] = 'application/json';
    } else if (ct.includes('application/x-www-form-urlencoded')) {
      options.body = new URLSearchParams(req.body || {}).toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    } else if (typeof req.body === 'string') {
      options.body = req.body;
    } else if (req.body && Object.keys(req.body).length) {
      options.body = JSON.stringify(req.body);
      headers['content-type'] = headers['content-type'] || 'application/json';
    }
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    const upstreamResp = await fetch(target, { ...options, signal: controller.signal });
    clearTimeout(timer);

    // Copy status and headers
    res.status(upstreamResp.status);
    const contentType = upstreamResp.headers.get('content-type') || '';
    // Pass through some useful headers
    for (const h of ['content-type', 'cache-control', 'content-disposition']) {
      const val = upstreamResp.headers.get(h);
      if (val) res.setHeader(h, val);
    }

    // Handle response body
    if (contentType.includes('application/json') || contentType.includes('text/') || contentType.includes('application/javascript')) {
      const text = await upstreamResp.text();
      // Try to return JSON if it is JSON
      if (contentType.includes('application/json')) {
        try {
          return res.json(JSON.parse(text));
        } catch (_) {
          return res.type('text').send(text);
        }
      }
      return res.send(text);
    }

    // Binary / other
    const buf = Buffer.from(await upstreamResp.arrayBuffer());
    return res.send(buf);
  } catch (err) {
    const isTimeout = err.name === 'AbortError';
    console.error('[proxy] error:', err.message);
    return res.status(isTimeout ? 504 : 502).json({
      status: false,
      message: isTimeout ? 'Upstream request timed out' : 'Failed to reach upstream service',
      error: err.message,
      path: pathname,
    });
  }
});

// Boot
async function start() {
  await fetchCatalog();
  // Refresh catalog periodically (every 30 minutes)
  setInterval(fetchCatalog, 30 * 60 * 1000).unref?.();

  if (require.main === module) {
    app.listen(PORT, () => {
      console.log(`${API_NAME} running on http://localhost:${PORT}`);
      // upstream configured
    });
  }
}

start().catch((err) => {
  console.error('Failed to start:', err);
  if (require.main === module) process.exit(1);
});

module.exports = app;
