/**
 * ============================================================================
 * FILE: index.ts
 * FUNGSI: Pintu utama bot WhatsApp (Baileys).
 *         Mengurus login QR, menyaring chat pribadi, menggabungkan chat
 *         beruntun (debounce), mencegah spam (rate limit), memanggil AI,
 *         lalu mengirim balasannya ke WhatsApp.
 * ============================================================================
 */

import makeWASocket, {
    DisconnectReason,
    useMultiFileAuthState,
    type WAMessage
} from '@whiskeysockets/baileys'
import { Boom } from '@hapi/boom'
import qrcode from 'qrcode-terminal'
import { askLeAI } from './ollama.ts'

// ============================================================================
// 1. KONFIGURASI UTAMA BOT (SILAKAN UBAH ANGKA DI SINI SESUAI KEBUTUHAN)
// Catatan: 1000 ms (milidetik) = 1 detik. Penulisan 60_000 sama dengan 60000.
// ============================================================================

const DEBOUNCE_MS = 5000 // Tunggu 5 detik untuk menggabungkan beberapa bubble chat beruntun
const MAX_INPUT_CHARS = 500 // Maksimal 500 karakter pertama yang dikirim ke AI (hemat beban komputer)

const MIN_REPLY_DELAY_MS = 0 // Jeda minimal sebelum kirim balasan (0 = langsung kirim begitu teks AI jadi)
const MAX_REPLY_DELAY_MS = 0 // Jeda maksimal sebelum kirim balasan (ubah misal ke 2000-4000 jika ingin jeda)

const RATE_LIMIT_WINDOW_MS = 60_000 // Jendela waktu hitung anti-spam: 60 detik (1 menit)
const RATE_LIMIT_MAX_REQUESTS = 5 // Maksimal 5 kali balasan AI per nomor dalam 1 menit
const RATE_LIMIT_CLEANUP_THRESHOLD = 500 // Bersihkan data nomor lama jika sudah lebih dari 500 nomor

// ============================================================================
// 2. TIPE DATA TYPESCRIPT (TYPE & INTERFACE)
// Catatan belajar .ts:
// - "type Nama = ..." memberi nama singkat untuk tipe data bawaan yang panjang.
// - "interface" mendeskripsikan bentuk objek supaya kita tidak salah ketik nama properti.
// ============================================================================

/** Tipe koneksi aktif WhatsApp dari library Baileys */
type WhatsAppSocket = ReturnType<typeof makeWASocket>

/** Tipe penanda timer dari fungsi setTimeout */
type TimerHandle = ReturnType<typeof setTimeout>

/** Tempat menampung bubble chat sementara sebelum digabung menjadi 1 pertanyaan */
interface PendingChatBuffer {
    messages: string[] // Kumpulan teks bubble yang masuk beruntun
    totalChars: number // Total panjang huruf yang sudah tertampung
    lastMessage: WAMessage // Objek pesan terakhir (dipakai agar bot me-reply bubble paling bawah)
    timer: TimerHandle // Hitung mundur 5 detik (di-reset kalau ada bubble baru masuk)
}

/** Catatan riwayat waktu chat per nomor untuk fitur anti-spam */
interface RateLimitEntry {
    timestamps: number[] // Daftar waktu (dalam milidetik) kapan saja nomor ini diproses AI
    warnedUntil: number // Batas waktu blokir; selama belum lewat, jangan kirim pesan peringatan berulang
}

/** Hasil pengecekan apakah suatu nomor boleh lanjut atau sedang kena batas spam */
interface RateLimitResult {
    allowed: boolean // true = boleh diproses AI, false = ditahan karena terlalu cepat
    shouldWarn: boolean // true = kirim pesan teguran sopan (cukup 1 kali saja)
    retryAfterMs: number // Sisa waktu tunggu (milidetik) sampai nomor boleh chat lagi
}

/** Opsi tambahan saat mengirim pesan balasan ke WhatsApp */
interface ReplySendOptions {
    composingStartedAt?: number // Waktu saat tulisan "sedang mengetik..." mulai ditampilkan
    clearTypingAfterSend?: boolean // Apakah status "sedang mengetik..." perlu dimatikan setelah kirim
    logLabel?: string // Label catatan di terminal (default: "OUT")
}

// ============================================================================
// 3. PENYIMPANAN SEMENTARA DI MEMORI (STATE)
// ============================================================================

// Menampung bubble chat per nomor WA selama masa tunggu debounce (5 detik)
const pendingBuffers = new Map<string, PendingChatBuffer>()

// Menyimpan hitungan rate limit per nomor WA
const rateLimitStore = new Map<string, RateLimitEntry>()

// Antrean khusus pengiriman pesan ke WhatsApp (terpisah dari antrean mikir AI)
let sendQueue: Promise<void> = Promise.resolve()
let lastReplySentAt = 0

// ============================================================================
// 4. BAGIAN A — PENYARING PESAN MASUK
// ============================================================================

/**
 * Memastikan bot HANYA membalas chat pribadi dari orang lain.
 * Pesan dari diri sendiri, pembaruan Story/Status, Grup, dan Saluran (Channel) diabaikan.
 */
function isPrivateIncomingChat(m: WAMessage): boolean {
    const jid = m.key.remoteJid

    if (m.key.fromMe || !jid) return false
    if (jid === 'status@broadcast') return false
    if (jid.endsWith('@g.us')) return false // @g.us = grup WhatsApp
    if (jid.endsWith('@newsletter')) return false // @newsletter = saluran/channel WhatsApp

    return true
}

/**
 * Mengambil isi tulisan dari berbagai jenis pesan WhatsApp
 * (chat teks biasa, teks yang me-reply pesan lain, atau caption pada foto/video).
 */
function extractMessageText(m: WAMessage): string | null {
    const rawText =
        m.message?.conversation ||
        m.message?.extendedTextMessage?.text ||
        m.message?.imageMessage?.caption ||
        m.message?.videoMessage?.caption ||
        ''

    const trimmed = rawText.trim()
    return trimmed.length > 0 ? trimmed : null
}

// ============================================================================
// 5. BAGIAN B — ANTI-SPAM (RATE LIMIT PER NOMOR)
// ============================================================================

/**
 * Menghapus catatan nomor lama yang sudah lewat dari 1 menit agar memori RAM tetap bersih.
 */
function pruneExpiredRateLimits(now: number): void {
    for (const [jid, entry] of rateLimitStore.entries()) {
        const activeTimestamps = entry.timestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS)
        const isCooldownOver = now >= entry.warnedUntil

        if (activeTimestamps.length === 0 && isCooldownOver) {
            rateLimitStore.delete(jid)
        } else {
            entry.timestamps = activeTimestamps
        }
    }
}

/**
 * Cek cepat: apakah nomor ini sedang kena blokir spam dan sudah pernah diperingatkan?
 * Jika iya, chat lanjutannya langsung diabaikan sejak awal tanpa membuat timer baru.
 */
function isInRateLimitCooldown(jid: string, now = Date.now()): boolean {
    const entry = rateLimitStore.get(jid)
    if (!entry) return false

    // Hanya hitung chat yang terjadi dalam 1 menit terakhir
    entry.timestamps = entry.timestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS)

    if (entry.timestamps.length < RATE_LIMIT_MAX_REQUESTS) {
        if (entry.timestamps.length === 0 && now >= entry.warnedUntil) {
            rateLimitStore.delete(jid)
        }
        return false
    }

    return now < entry.warnedUntil
}

/**
 * Mencatat 1 permintaan baru untuk suatu nomor dan menentukan apakah masih dalam batas wajar.
 */
function consumeRateLimit(jid: string, now = Date.now()): RateLimitResult {
    if (rateLimitStore.size > RATE_LIMIT_CLEANUP_THRESHOLD) {
        pruneExpiredRateLimits(now)
    }

    const entry = rateLimitStore.get(jid) ?? { timestamps: [], warnedUntil: 0 }
    entry.timestamps = entry.timestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS)

    // Jika sudah mencapai batas maksimal (5 kali dalam 1 menit), tolak sementara
    if (entry.timestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
        const oldestTimestamp = entry.timestamps[0]
        const resetAt = oldestTimestamp + RATE_LIMIT_WINDOW_MS
        const retryAfterMs = Math.max(0, resetAt - now)

        // Peringatan hanya dikirim 1 kali selama masa tunggu belum habis
        const shouldWarn = now >= entry.warnedUntil
        if (shouldWarn) {
            entry.warnedUntil = resetAt
        }

        rateLimitStore.set(jid, entry)
        return { allowed: false, shouldWarn, retryAfterMs }
    }

    // Masih aman: catat waktu sekarang dan izinkan lanjut ke AI
    entry.timestamps.push(now)
    entry.warnedUntil = 0
    rateLimitStore.set(jid, entry)

    return { allowed: true, shouldWarn: false, retryAfterMs: 0 }
}

// ============================================================================
// 6. BAGIAN C — PENGIRIMAN BALASAN & PENGATURAN JEDA
// ============================================================================

/** Menunggu selama beberapa milidetik tanpa membuat program macet (non-blocking) */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Menghitung jeda acak di antara MIN_REPLY_DELAY_MS dan MAX_REPLY_DELAY_MS.
 * Saat keduanya disetel 0, fungsi ini langsung menghasilkan 0 (tanpa jeda).
 */
function getHumanReplyDelayMs(): number {
    const min = Math.max(0, MIN_REPLY_DELAY_MS)
    const max = Math.max(min, MAX_REPLY_DELAY_MS)
    if (max === 0) return 0

    return min + Math.floor(Math.random() * (max - min + 1))
}

/**
 * Mengirim pesan balasan ke WhatsApp melalui antrean kirim.
 * Dipisahkan dari antrean Ollama supaya proses kirim tidak menghambat AI melayani orang berikutnya.
 */
function enqueueWhatsAppReply(
    sock: WhatsAppSocket,
    remoteJid: string,
    text: string,
    quotedMessage: WAMessage,
    options?: ReplySendOptions
): Promise<void> {
    const sendTask = sendQueue.then(async () => {
        const targetDelayMs = getHumanReplyDelayMs()

        if (targetDelayMs > 0) {
            const now = Date.now()
            const remainingTypingMs =
                options?.composingStartedAt !== undefined
                    ? Math.max(0, options.composingStartedAt + targetDelayMs - now)
                    : 0
            const remainingGapMs =
                lastReplySentAt > 0
                    ? Math.max(0, lastReplySentAt + targetDelayMs - now)
                    : 0

            const waitMs = Math.max(remainingTypingMs, remainingGapMs)
            if (waitMs > 0) {
                await sleep(waitMs)
            }
        }

        await sock.sendMessage(remoteJid, { text }, { quoted: quotedMessage })
        lastReplySentAt = Date.now()

        if (options?.clearTypingAfterSend) {
            await sock.sendPresenceUpdate('paused', remoteJid).catch(() => undefined)
        }

        const label = options?.logLabel ?? 'OUT'
        console.log(`[${label}] ${remoteJid}: ${text}`)
    })

    // Pastikan antrean kirim tetap jalan terus walaupun ada 1 pengiriman yang gagal
    const ignoreResult = () => undefined
    sendQueue = sendTask.then(ignoreResult, ignoreResult)

    return sendTask
}

// ============================================================================
// 7. BAGIAN D — PEMROSESAN CHAT & DEBOUNCE (GABUNG BUBBLE BERUNTUN)
// ============================================================================

/**
 * Memproses gabungan chat dari 1 pengirim:
 * Cek anti-spam -> potong jika kepanjangan -> minta jawaban ke AI -> kirim balasan ke WA.
 */
async function processCombinedMessage(
    sock: WhatsAppSocket,
    remoteJid: string,
    combinedText: string,
    quotedMessage: WAMessage
): Promise<void> {
    // 1. Cek apakah pengirim mengirim terlalu banyak pesan dalam 1 menit
    const rateLimit = consumeRateLimit(remoteJid)
    if (!rateLimit.allowed) {
        const retryAfterSec = Math.max(1, Math.ceil(rateLimit.retryAfterMs / 1000))
        console.warn(
            `[RATE_LIMIT] ${remoteJid} melewati batas (${RATE_LIMIT_MAX_REQUESTS} pesan/menit). ` +
                `Tunggu ${retryAfterSec} detik.`
        )

        if (rateLimit.shouldWarn) {
            const warningText =
                `Mohon maaf, pesan Anda terlalu cepat. ` +
                `Silakan tunggu sekitar ${retryAfterSec} detik sebelum mengirim pesan lagi ya.`

            try {
                await enqueueWhatsAppReply(sock, remoteJid, warningText, quotedMessage, {
                    logLabel: 'RATE_LIMIT'
                })
            } catch (error) {
                console.error(`[ERROR] Gagal mengirim peringatan rate limit ke ${remoteJid}:`, error)
            }
        }
        return
    }

    // 2. Ambil maksimal 500 karakter pertama saja
    const truncatedMessage = combinedText.slice(0, MAX_INPUT_CHARS)
    console.log(`[IN] ${remoteJid}: ${truncatedMessage}`)

    let hasStartedComposing = false
    let presenceCleared = false
    let composingStartedAt = Date.now()

    try {
        // 3. Masukkan ke antrean AI; tampilkan status "sedang mengetik..." saat gilirannya tiba
        const reply = await askLeAI(remoteJid, truncatedMessage, async () => {
            composingStartedAt = Date.now()
            try {
                await sock.sendPresenceUpdate('composing', remoteJid)
                hasStartedComposing = true
            } catch (presenceError) {
                console.warn(`[WARN] Gagal mengirim status composing ke ${remoteJid}:`, presenceError)
            }
        })

        // 4. Begitu jawaban AI selesai, langsung jadwalkan pengiriman ke WhatsApp
        await enqueueWhatsAppReply(sock, remoteJid, reply, quotedMessage, {
            composingStartedAt,
            clearTypingAfterSend: hasStartedComposing
        })
        presenceCleared = true
    } catch (error) {
        console.error(`[ERROR] Gagal membalas ${remoteJid}:`, error)
    } finally {
        // Pengaman: kalau terjadi error di tengah jalan, pastikan tulisan "sedang mengetik..." dimatikan
        if (hasStartedComposing && !presenceCleared) {
            await sock.sendPresenceUpdate('paused', remoteJid).catch(() => undefined)
        }
    }
}

/**
 * Membuat timer hitung mundur 5 detik (DEBOUNCE_MS).
 * Kalau selama 5 detik tidak ada bubble baru dari pengirim tersebut, semua bubble digabung dan diproses.
 */
function startDebounceTimer(sock: WhatsAppSocket, remoteJid: string): TimerHandle {
    return setTimeout(() => {
        const readyBuffer = pendingBuffers.get(remoteJid)
        if (!readyBuffer) return

        pendingBuffers.delete(remoteJid)
        const combinedText = readyBuffer.messages.join('\n')
        void processCombinedMessage(sock, remoteJid, combinedText, readyBuffer.lastMessage)
    }, DEBOUNCE_MS)
}

/**
 * Menangkap setiap pesan baru yang masuk dari WhatsApp lalu menampungnya ke buffer debounce.
 */
function queueIncomingMessage(sock: WhatsAppSocket, m: WAMessage): void {
    if (!isPrivateIncomingChat(m)) return

    const remoteJid = m.key.remoteJid
    if (!remoteJid) return

    const text = extractMessageText(m)
    if (!text) return

    // Abaikan langsung jika nomor ini masih dalam masa tunggu blokir spam
    if (isInRateLimitCooldown(remoteJid)) return

    const existingBuffer = pendingBuffers.get(remoteJid)

    if (existingBuffer) {
        // Pengirim masih mengetik bubble sambungan: batalkan hitung mundur lama, lalu mulai 5 detik lagi
        clearTimeout(existingBuffer.timer)

        if (existingBuffer.totalChars < MAX_INPUT_CHARS) {
            existingBuffer.messages.push(text)
            existingBuffer.totalChars += text.length + 1
        }

        existingBuffer.lastMessage = m
        existingBuffer.timer = startDebounceTimer(sock, remoteJid)
    } else {
        // Bubble pertama dari pengirim ini: buat tampungan baru dan mulai hitung mundur 5 detik
        pendingBuffers.set(remoteJid, {
            messages: [text],
            totalChars: text.length,
            lastMessage: m,
            timer: startDebounceTimer(sock, remoteJid)
        })
    }
}

// ============================================================================
// 8. BAGIAN E — KONEKSI UTAMA WHATSAPP (BAILEYS)
// ============================================================================

/** Mengecek apakah koneksi terputus karena akun di-logout dari aplikasi WhatsApp HP */
function isLoggedOutError(error: unknown): boolean {
    const boomError = error as Boom | undefined
    const statusCode = boomError?.output?.statusCode
    return statusCode === DisconnectReason.loggedOut
}

/**
 * Membuka koneksi ke WhatsApp, menampilkan QR Code saat belum login,
 * menyambung ulang otomatis jika internet putus, dan mendengarkan chat masuk.
 */
async function connectToWhatsApp(): Promise<void> {
    // Simpan data sesi login di folder "auth_info_baileys" supaya tidak perlu scan QR terus-menerus
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys')

    const sock = makeWASocket({
        auth: state
    })

    // 1. Pantau perubahan status koneksi (muncul QR, tersambung, atau terputus)
    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update

        if (qr) {
            qrcode.generate(qr, { small: true })
        }

        if (connection === 'close') {
            const shouldReconnect = !isLoggedOutError(lastDisconnect?.error)
            console.log('Koneksi terputus karena:', lastDisconnect?.error, '| Sambung ulang:', shouldReconnect)

            if (shouldReconnect) {
                void connectToWhatsApp()
            }
        } else if (connection === 'open') {
            console.log('Berhasil tersambung ke WhatsApp!')
        }
    })

    // 2. Dengarkan pesan baru yang masuk secara real-time ('notify')
    sock.ev.on('messages.upsert', (event) => {
        if (event.type !== 'notify') return

        for (const message of event.messages) {
            queueIncomingMessage(sock, message)
        }
    })

    // 3. Simpan pembaruan kunci sesi login setiap kali diperbarui otomatis oleh WhatsApp
    sock.ev.on('creds.update', saveCreds)
}

// Jalankan bot!
void connectToWhatsApp()
