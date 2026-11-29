# RESIK — Server Terpusat

Sebelumnya semua data tersimpan di `localStorage` (hanya ada di satu browser). Sekarang semua perangkat
terhubung ke **satu server**: akun, laporan, tugas, jadwal, Smart Bin, lokasi petugas, dan hasil scan kamera
tersinkron **real-time**.

## Menjalankan
Butuh Node.js 18+ (tanpa `npm install`, tidak ada dependency).

```bash
node server.js          # atau: npm start
```
Server menampilkan alamat lokal dan alamat jaringan, misalnya `http://192.168.1.10:3000`.

- Laptop/HP lain di Wi-Fi yang sama membuka alamat jaringan itu.
- Dashboard: `/`  ·  Kamera klasifikasi sampah: `/webcam.html`

## Akun awal (ganti sebelum lomba/produksi)
| Peran | Email | Password |
|---|---|---|
| Dinas | dinas@pasca.local | Dinas#2026 |
| Petugas | petugas@pasca.local, sri@pasca.local, dedi@pasca.local | Petugas#2026 |
| Warga | warga@pasca.local | Warga#2026 |

- Warga bisa **daftar sendiri** lewat "Daftar akun" di halaman login.
- Dinas menambah/ubah/hapus petugas (email + password) di menu **Manajemen Pengguna**.
- Password disimpan sebagai hash scrypt; sesi memakai token bertanda tangan (7 hari); login dibatasi 10 percobaan/5 menit per IP.

## Yang berkomunikasi lintas perangkat
- Warga kirim laporan → Dinas langsung dapat notifikasi; status laporan yang diubah Dinas → Warga diberi tahu.
- Dinas membuat/mengubah tugas → Petugas menerima; Petugas ubah status → Dinas melihat.
- Petugas menekan **Aktifkan GPS** → posisi tampil live di peta Dinas (hanya Dinas yang bisa melihat).
- Hasil scan `webcam.html` → komposisi organik/anorganik muncul di semua dashboard.
- Data sensor Smart Bin (kepenuhan, berat, online/offline) dari ESP32 tampil real-time; jadwal tersinkron ke semua pengguna.
- Hak akses dicek di **server** (warga tidak bisa membuat tugas, petugas hanya mengubah tugasnya sendiri, dst).

## Menambah Smart Bin (bisa lebih dari satu ESP32)
Awalnya hanya ada **1 Smart Bin prototipe** (`PAS-001`). Tambah ESP32 lain kapan saja:
**Dinas → Monitoring Smart Bin → Tambah Smart Bin**, lalu pilih salah satu cara:

**Cara 1 — Alamat IP (satu Wi-Fi)**
1. Upload sketch ke ESP32 (`esp32_example/resik_smartbin_ip_mode.ino`), buka Serial Monitor, catat IP-nya (mis. `192.168.1.50`).
2. Di form Tambah Smart Bin, aktifkan "Hubungkan ke ESP32 lewat alamat IP", isi IP, tekan **Uji koneksi**, lalu Tambah.
3. Ulangi untuk setiap ESP32 baru (tiap ESP32 = satu Smart Bin dengan IP sendiri).
- Yang membaca ESP32 adalah browser Dinas: laptop/HP Dinas harus **satu Wi-Fi dengan ESP32**, halaman tetap terbuka,
  dan dibuka lewat **http://** (mis. `http://localhost:3000`), bukan https. Hasil bacaan otomatis dibagikan ke semua
  pengguna lewat server (termasuk yang beda Wi-Fi).

**Cara 2 — Kunci perangkat (lewat internet, tanpa laptop Dinas)**
1. Di form Tambah Smart Bin, matikan opsi alamat IP lalu simpan. Muncul **URL server** dan **kunci perangkat** (tampil sekali).
2. Isi ke `esp32_example/resik_smartbin_client.ino` dan upload. ESP32 mengirim `POST /api/device/ingest`
   dengan header `X-Device-Key` dan JSON `{"distance":18,"weight":4.2}` (atau `{"volume":75}`) tiap 5–10 detik.
3. Cocok untuk server yang di-hosting online. Kunci hilang: Ubah Smart Bin → **Buat kunci perangkat**.
   Menghapus Smart Bin mencabut kuncinya.

Di kedua cara, Smart Bin tampil Offline otomatis jika tidak ada data lebih dari 90 detik (`OFFLINE_MS`).
Sketch belum diuji di perangkat kamu; sesuaikan pin dan Wi-Fi.

**Data lama:** jika sebelumnya sudah menjalankan versi lama, hapus folder `data/` sekali agar Smart Bin
contoh yang lama hilang (akun demo dibuat ulang). Atau hapus Smart Bin lama satu per satu dari dashboard.

## Hal penting saat demo
1. **GPS HP butuh HTTPS.** Browser memblokir geolocation di `http://192.168...`. Untuk GPS petugas, buka lewat
   HTTPS, mis. tunnel gratis: `cloudflared tunnel --url http://localhost:3000` atau `ngrok http 3000`,
   lalu pakai alamat https itu di semua perangkat.
2. **Webcam** sebaiknya dibuka di laptop yang menjalankan server (`http://localhost:3000/webcam.html`).
   Saat pertama mengirim hasil scan, halaman meminta login akun Dinas/Petugas (sekali saja).
3. **ESP32:** mode alamat IP butuh dashboard dibuka lewat `http://` di Wi-Fi yang sama dengan ESP32 (browser memblokir
   ESP32 `http://` dari halaman `https://`). Untuk server online (https) pakai mode kunci perangkat.
4. Uji multi-akun di satu laptop: pakai Incognito atau browser berbeda (sesi disimpan per tab/browser).

## Deploy online
Cocok di VPS, Railway, Render, Fly.io (yang menjalankan Node). Atur `PORT` dan `DATA_DIR`
(arahkan ke **disk persisten** agar `db.json` tidak hilang). Pastikan koneksi long-lived (SSE) didukung;
di Nginx tambahkan `proxy_buffering off;` untuk `/api/stream`.

## Struktur
```
server.js           server (API + SSE + file statis)
esp32_example/      contoh kode Arduino untuk ESP32 Smart Bin
public/index.html   dashboard Dinas / Petugas / Warga
public/webcam.html  kamera klasifikasi sampah
esp32_example/      contoh sketch Arduino untuk ESP32
data/db.json        dibuat otomatis saat pertama jalan
```
