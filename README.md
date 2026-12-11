# Hellix API

REST API service berbasis Node.js + Express, siap dijalankan lokal dan deploy ke Vercel.

## Jalankan lokal

```bash
npm install
npm start
```

Server berjalan di `http://localhost:3000`.

## Endpoint

- `GET /` — Dokumentasi API
- `GET /__routes` — Daftar endpoint (JSON)
- `GET /*` — Proxy endpoint API

## Contoh

```bash
curl "http://localhost:3000/animein/detail?id=1280"
```

## Deploy ke Vercel

1. Push repo ini ke GitHub
2. Import project di Vercel
3. Deploy

Konfigurasi opsional (environment variable):
- `UPSTREAM_URL` — URL sumber API
- `API_NAME` — Nama API yang ditampilkan di halaman docs
