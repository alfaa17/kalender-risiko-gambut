# Sistem Informasi Peringatan Dini Kebakaran Lahan Gambut — Kalender Panas Risiko

Proyek UAS Mata Kuliah **Sistem Informasi Kehutanan**, Program Studi Teknologi Rekayasa Perangkat Lunak (TRPL), Politeknik Pertanian Negeri Samarinda.

- **Konsep Tampilan (Digit Akhir NIM 5):** Kalender Panas Risiko (*Heatmap* kalender risiko harian untuk seluruh periode 192 hari + 4 hari proyeksi)
- **Pengguna Sasaran:** Pengelola lahan gambut
- **URL Aplikasi (Vercel):** (https://kalender-risiko-gambut.vercel.app)

## Tangkapan Layar
![Tangkapan Layar](screenshot.png) 
![Tangkapan Layar](image.png) 

## Cara Menjalankan Secara Lokal
Aplikasi ini 100% statis (HTML, Tailwind CSS CDN, Vanilla JS, Chart.js, PapaParse) tanpa backend atau database.
1. Pastikan file `data/sabangau_sample.csv` berada di dalam folder `data/`.
2. Buka folder proyek di VS Code.
3. Jalankan menggunakan ekstensi **Live Server** (klik kanan `index.html` → *Open with Live Server*), atau lewat terminal:
   ```bash
   npx serve .
