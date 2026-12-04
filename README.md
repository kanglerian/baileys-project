# Dokumentasi Belajar: Baileys + Ollama WhatsApp Bot

Dokumentasi pribadi ini merangkum cara kerja bot WhatsApp berbasis **Baileys** (`@whiskeysockets/baileys`) dan **Ollama** lokal agar mudah dipelajari kembali di masa depan.

---

## 1. Struktur File Project

| File / Folder | Fungsi Utama |
| :--- | :--- |
| `index.ts` | Mengelola koneksi WhatsApp (Baileys), menyaring pesan masuk, melakukan *debounce* bubble chat beruntun, memotong pesan panjang, lalu mengirim balasan. |
| `ollama.ts` | Mengelola antrean request ke Ollama (`concurrency = 1`), jeda antar balasan (3–5 detik), riwayat chat per pengirim, pembersihan Markdown, dan pemanggilan `/api/chat`. |
| `knowledge.md` | Berisi *system prompt* / identitas dan basis pengetahuan asisten yang dibaca setiap kali request dikirim ke Ollama. |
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
    - Tunggu 3,5 detik (`DEBOUNCE_MS = 3500`)
    - Jika pengirim mengirim bubble lagi sebelum 3,5 detik, timer di-reset dan teks digabung dengan `\n`
  │
  ▼
[4] Potong Input Panjang (`processCombinedMessage`)
    - Ambil maksimal 500 karakter pertama (`MAX_INPUT_CHARS = 500`)
  │
  ▼
[5] Antrean Sequential (`askLeAI` di `ollama.ts`)
    - Concurrency = 1 (antrean FIFO berbasis Promise chaining)
    - Jalankan indikator "sedang mengetik..." (`composing`) saat giliran dimulai
  │
  ▼
[6] Panggil Ollama (`requestOllama`)
    - Baca `knowledge.md` + maksimal 10 pesan riwayat terakhir (`MAX_HISTORY_MESSAGES = 10`)
    - Kirim ke `http://localhost:11434/api/chat` dengan `num_predict: 200` dan `stream: false`
    - Bersihkan format Markdown (`sanitizeForWhatsApp`) dan simpan ke riwayat (`appendHistory`)
  │
  ▼
[7] Kirim Balasan ke WhatsApp & Jeda Manusiawi
    - Balas pesan terakhir (`quoted: quotedMessage`) dan hentikan status mengetik (`paused`)
    - Antrean menunggu jeda acak 3–5 detik (`MIN_REPLY_DELAY_MS = 3000`, `MAX_REPLY_DELAY_MS = 5000`) sebelum memproses request berikutnya
```

---

## 3. Konsep Penting yang Dipakai

### A. Debounce Pesan Beruntun (`index.ts`)
Pengguna WhatsApp sering memecah satu pertanyaan menjadi beberapa *bubble* chat berturut-turut.  
Dengan `pendingBuffers` (`Map<string, PendingChatBuffer>`):
- Setiap pengirim (`remoteJid`) punya daftar `messages` dan `timer` masing-masing.
- Selama pesan baru datang sebelum `3500 ms`, `clearTimeout` membatalkan timer lama dan menampung pesan baru.
- Setelah pengirim berhenti mengetik selama `3,5` detik, semua bubble digabung (`buffer.messages.join('\n')`) dan diproses sebagai satu pertanyaan utuh.

### B. Pembatasan Panjang Input (`index.ts`)
Sebelum dikirim ke Ollama, gabungan teks dipotong dengan `combinedText.slice(0, 500)` (`MAX_INPUT_CHARS = 500`) agar pesan yang sangat panjang (misalnya *copy-paste* log error) tidak membebani waktu komputasi model lokal.

### C. Sequential Queue / Concurrency Limit = 1 (`ollama.ts`)
Agar Node.js tidak menembak banyak request sekaligus ke Ollama lokal:
- `requestQueue` diinisialisasi sebagai `Promise.resolve()`.
- Setiap pemanggilan `askLeAI()` merangkai tugas baru di belakang `requestQueue.then(...)`.
- Artinya, request ke-2 baru akan dijalankan setelah request ke-1 selesai **dan** jeda 3–5 detik selesai.
- Jika satu request gagal/error, `requestQueue` tetap hidup karena error ditangani pada rantai antrean.

### D. Jeda Manusiawi 3–5 Detik (`ollama.ts`)
Fungsi `getHumanReplyDelayMs()` menghasilkan angka acak antara `3000` ms sampai `5000` ms, lalu `sleep(...)` menahan antrean sebelum request berikutnya diproses. Tujuannya agar jeda antar balasan terlihat natural dan mengurangi risiko deteksi spam oleh WhatsApp.

### E. Sliding-Window History & `num_predict` (`ollama.ts`)
- `conversationHistory` menyimpan riwayat per `jid` maksimal `10` item (`MAX_HISTORY_MESSAGES = 10`, yaitu 5 pasang pesan user + assistant). Pesan terlama otomatis dibuang dengan `history.splice(...)`.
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
- `OLLAMA_MODEL`: default `llama3.1:8b`

Saat pertama kali dijalankan (atau saat sesi belum tersimpan di `auth_info_baileys/`), QR code akan muncul di terminal untuk di-scan melalui aplikasi WhatsApp.
