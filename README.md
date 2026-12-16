# PDF Editor

Editor PDF sederhana yang berjalan sepenuhnya di browser. File PDF dibaca langsung dari
komputer pengguna dan **tidak pernah diupload ke server**, jadi aplikasi ini bisa di-host
sebagai situs statis (misalnya GitHub Pages).

## Fitur

- Buka PDF (drag & drop atau pilih file), termasuk PDF berpassword untuk dilihat
- Tambah teks (Helvetica / Times / Courier, ukuran, warna, tebal)
- Tambah gambar (PNG, JPG, WebP, dll.)
- Tanda tangan (digambar langsung)
- Kotak putih untuk menutup tulisan lama
- Highlight dan coretan bebas
- Putar, urutkan ulang, dan hapus halaman
- Gabung beberapa PDF
- Undo / Redo (Ctrl+Z / Ctrl+Y), simpan (Ctrl+S)
- Download hasil sebagai PDF baru
- **Bisa diinstall (PWA)** di komputer/HP lewat badge "Install Aplikasi", jalan offline,
  dan (di Chrome/Edge) bisa dipakai untuk membuka file PDF langsung dari File Explorer

Shortcut: `V` pilih, `T` teks, `W` kotak putih, `H` highlight, `D` coret,
`Delete` hapus objek, panah untuk menggeser (Shift = 10pt), `Esc` batal.

## Menjalankan di lokal

Karena memakai ES module, file harus dibuka lewat server lokal (bukan klik dua kali `index.html`).
Pilih salah satu:

```bash
npx http-server -p 8642 -c-1      # Node.js
python -m http.server 8642        # Python
```

Lalu buka http://localhost:8642. Bisa juga pakai ekstensi **Live Server** di VS Code.

## Deploy ke GitHub Pages

1. Buat repo baru di GitHub, lalu push semua isi folder ini (termasuk `vendor/` dan `.nojekyll`).
2. Di repo: **Settings → Pages → Build and deployment → Source: Deploy from a branch**,
   pilih branch `main` dan folder `/ (root)`.
3. Tunggu sebentar, aplikasi tersedia di `https://<username>.github.io/<nama-repo>/`.

## Struktur

```
index.html      tampilan
style.css       gaya
app.js          logika editor + tombol install PWA
sw.js           service worker (cache offline); naikkan VERSION untuk paksa update
manifest.webmanifest  info aplikasi untuk install (nama, ikon, warna)
icons/          ikon aplikasi
vendor/pdfjs    pdf.js 4.10.38 (Apache-2.0): menampilkan halaman PDF
vendor/pdf-lib  pdf-lib 1.17.1 (MIT): menulis PDF hasil edit
```

Catatan PWA: fitur install & offline hanya aktif di `https://` (GitHub Pages sudah) atau
`http://localhost`. Di browser yang tidak punya prompt install otomatis (Safari, Firefox, iOS),
badge install menampilkan petunjuk cara install manual.

## Keterbatasan

- Teks asli di PDF tidak bisa diedit langsung. Caranya: tutup dengan kotak putih, lalu tulis teks baru.
- Font standar PDF hanya mendukung huruf Latin; karakter lain (misalnya emoji) diganti `?`.
- PDF yang terenkripsi bisa dibuka untuk dilihat, tapi belum bisa disimpan ulang.
