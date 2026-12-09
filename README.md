# Dokumentasi Belajar: Baileys + Ollama WhatsApp Bot

Dokumentasi pribadi ini merangkum cara kerja bot WhatsApp berbasis **Baileys** (`@whiskeysockets/baileys`) dan **Ollama** lokal agar mudah dipelajari kembali di masa depan.

---

## 1. Struktur File Project

| File / Folder | Fungsi Utama |
| :--- | :--- |
| `index.ts` | Mengelola koneksi WhatsApp (Baileys), menyaring pesan masuk, *rate limit* per nomor, *debounce* 5 detik untuk bubble chat beruntun, memotong pesan panjang, lalu mengirim balasan melalui antrean kirim (`sendQueue`). |
| `ollama.ts` | Mengelola antrean request ke Ollama (`concurrency = 1` tanpa `sleep` penghambat), pembersihan Markdown, dan pemanggilan `/api/chat`. |
| `history.ts` | Menyimpan dan mengambil riwayat percakapan permanen per pengirim (maksimal 10 pesan terakhir) menggunakan SQLite bawaan Node.js (`node:sqlite`) agar tetap ingat setelah bot di-restart. |
| `knowledge.ts` | Membaca dan menggabungkan semua file `*.md` dari folder `knowledge/` secara urut nomor (`01`, `02`, dst.) dengan cache *hot-reload* berbasis waktu ubah file (`mtime`). |
| `knowledge/` | Folder berisi catatan pengetahuan asisten (`01-identitas.md`, `02-faq.md`, dst.) yang bisa ditambah atau diedit kapan saja tanpa restart bot. |
| `data/` | Folder otomatis tempat menyimpan file database riwayat obrolan (`chat-history.sqlite`). |
| `auth_info_baileys/` | Menyimpan kredensial sesi login WhatsApp agar tidak perlu scan QR berulang kali. |
| `package.json` | Daftar dependensi dan script (`npm start` dan `npm run dev`). |

---

## 2. Alur Kerja Pesan Masuk (End-to-End)

```text
Pesan WhatsApp masuk (messages.upsert)
  │
  ▼
[1] Filter Chat Pribadi (`isPrivateIncomingChat`)
    - Abaikan pesan dari diri sendiri (`fromMe`), status, grup (`@g.us`), dan channel (`@newsletter`)
  │
  ▼
[2] Ekstrak Teks (`extractMessageText`)
    - Ambil dari `conversation`, `extendedTextMessage.text`, atau caption gambar/video
  │
  ▼
[3] Debounce Bubble Beruntun (`queueIncomingMessage`)
    - Abaikan cepat pesan lanjutan dari nomor yang sedang dalam cooldown rate limit
    - Tunggu 5 detik (`DEBOUNCE_MS = 5000`), dengan batas tampung maksimal `500` karakter
    - Jika pengirim mengirim bubble lagi sebelum 5 detik, timer di-reset dan teks digabung dengan `\n`
  │
  ▼
[4] Rate Limit Per Nomor & Potong Input (`processCombinedMessage`)
    - Batasi maksimal 5 request per 60 detik per nomor (`RATE_LIMIT_MAX_REQUESTS = 5`, `RATE_LIMIT_WINDOW_MS = 60_000`)
    - Jika melewati batas, request ditolak (tidak masuk antrean Ollama) dan peringatan dikirim maksimal 1 kali per jendela waktu
    - Ambil maksimal 500 karakter pertama (`MAX_INPUT_CHARS = 500`)
  │
  ▼
[5] Antrean Sequential Ollama (`askLeAI` di `ollama.ts`)
    - Concurrency = 1 (antrean FIFO berbasis Promise chaining tanpa jeda `sleep`)
    - Jalankan indikator "sedang mengetik..." (`composing`) saat giliran dimulai
    - Begitu 1 request selesai (atau error), request berikutnya langsung mulai tanpa menunggu jeda kirim 3–5 detik
  │
  ▼
[6] Panggil Ollama (`requestOllama`)
    - Muat gabungan file `knowledge/*.md` via `knowledge.ts` (pakai cache memori jika tidak ada file yang berubah)
    - Ambil maksimal 10 pesan riwayat terakhir dari SQLite via `history.ts` (`MAX_HISTORY_MESSAGES = 10`)
    - Kirim ke `http://localhost:11434/api/chat` dengan `keep_alive: '30m'`, `num_ctx: 4096`, `num_predict: 200`, dan `stream: false`
    - Bersihkan format Markdown (`cleanMarkdownForWhatsApp`) dan simpan pasang tanya-jawab ke SQLite (`saveConversationTurn`)
  │
  ▼
[7] Antrean Kirim WhatsApp (`enqueueWhatsAppReply` di `index.ts`)
    - Antrean kirim terpisah (`sendQueue`); jeda disetel `0` (`MIN_REPLY_DELAY_MS = 0`, `MAX_REPLY_DELAY_MS = 0`) sehingga langsung kirim begitu teks Ollama jadi, namun siap diubah kapan saja
    - Balas pesan terakhir (`quoted: quotedMessage`) dan hentikan status mengetik (`paused`) — termasuk di blok `finally` jika terjadi error
```

---

## 3. Konsep Penting yang Dipakai

### A. Debounce Pesan Beruntun (`index.ts`)
Pengguna WhatsApp sering memecah satu pertanyaan menjadi beberapa *bubble* chat berturut-turut.  
Dengan `pendingBuffers` (`Map<string, PendingChatBuffer>`):
- Setiap pengirim (`remoteJid`) punya daftar `messages` dan `timer` masing-masing.
- Selama pesan baru datang sebelum `5000 ms`, `clearTimeout` membatalkan timer lama dan menampung pesan baru.
- Setelah pengirim berhenti mengetik selama `5` detik, semua bubble digabung (`buffer.messages.join('\n')`) dan diproses sebagai satu pertanyaan utuh.

### B. Pembatasan Panjang Input (`index.ts`)
Sebelum dikirim ke Ollama, gabungan teks dipotong dengan `combinedText.slice(0, 500)` (`MAX_INPUT_CHARS = 500`) agar pesan yang sangat panjang (misalnya *copy-paste* log error) tidak membebani waktu komputasi model lokal.

### C. Sequential Queue / Concurrency Limit = 1 (`ollama.ts`)
Agar Node.js tidak menembak banyak request sekaligus ke Ollama lokal:
- `requestQueue` diinisialisasi sebagai `Promise.resolve()`.
- Setiap pemanggilan `askLeAI()` merangkai tugas baru di belakang `requestQueue.then(...)`.
- Begitu request ke-1 selesai dari Ollama (atau gagal/error), request ke-2 **langsung mulai** (termasuk status `composing`-nya) tanpa tertahan `sleep(3000-5000)`.
- Jika satu request gagal/error, `requestQueue` tetap hidup karena error ditangani pada rantai antrean, dan indikator `composing` dibersihkan lewat `paused` di blok `finally`.

### D. Antrean Kirim Terpisah & Pengaturan Jeda Kirim (`index.ts`)
Antrean kirim `sendQueue` (`enqueueWhatsAppReply`) dipisahkan dari `requestQueue` Ollama:
- Secara bawaan `MIN_REPLY_DELAY_MS = 0` dan `MAX_REPLY_DELAY_MS = 0`, sehingga balasan **langsung dikirim** begitu Ollama selesai menghasilkan teks (karena waktu generasi Ollama lokal sudah makan waktu alami beberapa detik).
- Fitur dan konstanta jeda tetap dipertahankan di kode; jika nanti berpindah ke model/server yang terlalu instan, angkanya tinggal diubah (misalnya `2000`–`4000` ms) tanpa perlu mengubah struktur kode.

### E. Rate Limit Per Nomor / JID (`index.ts`)
Untuk mencegah satu nomor melakukan spam dan membanjiri antrean Ollama:
- `rateLimitStore` mencatat timestamp request per JID dengan metode *sliding window* (`RATE_LIMIT_MAX_REQUESTS = 5` per `RATE_LIMIT_WINDOW_MS = 60_000`).
- Jika melewati batas, pesan ditolak sebelum masuk `requestQueue`, peringatan hanya dikirim maksimal 1 kali per jendela waktu, dan pesan lanjutan selama cooldown langsung diabaikan di `queueIncomingMessage`.

### F. Knowledge Modular & Hot-Reload Cache (`knowledge.ts` & `knowledge/`)
Supaya pengetahuan AI mudah ditambah tanpa menumpuk di satu file:
- Semua file berekstensi `.md` di dalam folder `knowledge/` (misalnya `01-identitas.md`, `02-faq.md`, `03-jadwal.md`) otomatis dibaca dan diurutkan berdasarkan nomor depannya (`01`, `02`, ..., `10`).
- `knowledge.ts` menyimpan hasil gabungan di memori dan mengecek *fingerprint* (`nama + ukuran + waktu edit`). Jika file tidak berubah, bot langsung memakai cache; jika ada file diedit/ditambah/dihapus, bot otomatis memuat ulang **tanpa perlu restart**.
- Disertai batas aman karakter (`MAX_KNOWLEDGE_CHARS = 14_000`) dan `num_ctx = 4096` di Ollama agar pengetahuan tambahan tidak memotong instruksi utama maupun riwayat chat.

### G. Sliding-Window History Permanen SQLite & `num_predict` (`history.ts` & `ollama.ts`)
- `history.ts` menyimpan riwayat per `jid` ke database SQLite lokal (`data/chat-history.sqlite`) memakai modul bawaan `node:sqlite` dengan mode `WAL` (cepat, tahan restart mendadak, dan tanpa library tambahan).
- Setiap nomor dibatasi maksimal `10` item (`MAX_HISTORY_MESSAGES = 10`, yaitu 5 pasang pesan `user` + `assistant`). Pesan ke-11 dan seterusnya langsung dihapus otomatis di dalam transaksi SQLite yang sama sehingga ukuran database dan pemakaian RAM tetap sangat ringan.
- `num_predict: 200` membatasi panjang output token dari Ollama agar waktu generasi tiap balasan tetap terukur.

---

## 4. Cara Menjalankan & Konfigurasi

Pastikan layanan Ollama lokal sudah berjalan, lalu jalankan bot dari folder project:

```bash
# Menjalankan sekali
npm start

# Menjalankan dengan auto-reload saat file berubah
npm run dev
```

Konfigurasi opsional via *environment variable*:
- `OLLAMA_URL`: default `http://localhost:11434/api/chat`
- `OLLAMA_MODEL`: default `qwen2.5:7b`
- `OLLAMA_NUM_CTX`: default `4096` (kapasitas baca konteks token di Ollama)
- `OLLAMA_KEEP_ALIVE`: default `30m` (menjaga model tetap siap di RAM selama 30 menit)
- `CHAT_HISTORY_DB`: default `data/chat-history.sqlite` (lokasi file database SQLite riwayat chat)

Saat pertama kali dijalankan (atau saat sesi belum tersimpan di `auth_info_baileys/`), QR code akan muncul di terminal untuk di-scan melalui aplikasi WhatsApp.
