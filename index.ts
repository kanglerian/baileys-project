import makeWASocket, {
    DisconnectReason,
    useMultiFileAuthState,
    type WAMessage
} from '@whiskeysockets/baileys'
import { Boom } from '@hapi/boom'
import qrcode from 'qrcode-terminal'
import { askLeAI } from './ollama.ts'

// Konfigurasi debounce, batas panjang input, jeda balasan, dan rate limit per nomor
const DEBOUNCE_MS = 5000 // Waktu tunggu (5 detik) untuk menggabungkan chat beruntun dari pengirim yang sama
const MAX_INPUT_CHARS = 500 // Batas maksimal karakter pesan masuk yang dikirim ke Ollama
const MIN_REPLY_DELAY_MS = 0 // Jeda minimal sebelum kirim balasan (0 = langsung kirim; ubah misal ke 2000 jika ingin jeda)
const MAX_REPLY_DELAY_MS = 0 // Jeda maksimal sebelum kirim balasan (0 = langsung kirim; ubah misal ke 4000 jika ingin jeda)
const RATE_LIMIT_WINDOW_MS = 60_000 // Jendela waktu rate limit per nomor (1 menit)
const RATE_LIMIT_MAX_REQUESTS = 5 // Maksimal request per nomor dalam satu jendela waktu
const RATE_LIMIT_CLEANUP_THRESHOLD = 500 // Bersihkan entri rate limit lama jika jumlah nomor melebihi batas ini

// Struktur data sementara untuk menampung bubble chat sebelum digabung dan diproses
interface PendingChatBuffer {
    messages: string[]
    totalChars: number
    lastMessage: WAMessage
    timer: ReturnType<typeof setTimeout>
}

// Menyimpan jejak waktu request per nomor untuk mencegah spam
interface RateLimitEntry {
    timestamps: number[]
    warnedUntil: number
}

interface RateLimitResult {
    allowed: boolean
    shouldWarn: boolean
    retryAfterMs: number
}

// Menyimpan buffer pesan per nomor/JID pengirim agar pesan beruntun bisa digabung menjadi satu prompt
const pendingBuffers = new Map<string, PendingChatBuffer>()

// Menyimpan riwayat timestamp request per nomor/JID untuk rate limiting (sliding window)
const rateLimitStore = new Map<string, RateLimitEntry>()

// Antrean pengiriman balasan WhatsApp terpisah agar jeda 3–5 detik tidak memblokir antrean Ollama
let sendQueue: Promise<void> = Promise.resolve()
let lastReplySentAt = 0

/**
 * Helper jeda waktu berbasis Promise untuk menunda eksekusi secara non-blocking.
 */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Menghasilkan durasi jeda acak antara MIN_REPLY_DELAY_MS dan MAX_REPLY_DELAY_MS.
 * Jika disetel 0, balasan langsung dikirim begitu teks dari Ollama selesai.
 */
function getHumanReplyDelayMs(): number {
    const min = Math.max(0, MIN_REPLY_DELAY_MS)
    const max = Math.max(min, MAX_REPLY_DELAY_MS)
    if (max === 0) return 0
    return min + Math.floor(Math.random() * (max - min + 1))
}

/**
 * Menghapus entri rate limit yang sudah kedaluwarsa agar Map tidak membengkak di memori.
 */
function pruneExpiredRateLimits(now: number): void {
    for (const [jid, entry] of rateLimitStore.entries()) {
        const activeTimestamps = entry.timestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS)
        if (activeTimestamps.length === 0 && now >= entry.warnedUntil) {
            rateLimitStore.delete(jid)
        } else {
            entry.timestamps = activeTimestamps
        }
    }
}

/**
 * Mengecek cepat apakah suatu nomor sedang dalam masa blokir rate limit (dan sudah pernah diperingatkan).
 * Dipakai saat pesan masuk agar spammer tidak terus membuat timer debounce baru.
 */
function isInRateLimitCooldown(jid: string, now = Date.now()): boolean {
    const entry = rateLimitStore.get(jid)
    if (!entry) return false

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
 * Mencatat request baru per nomor/JID dengan metode sliding window.
 * Jika melewati batas, request ditolak dan peringatan dikirim maksimal 1 kali per jendela waktu.
 */
function consumeRateLimit(jid: string, now = Date.now()): RateLimitResult {
    if (rateLimitStore.size > RATE_LIMIT_CLEANUP_THRESHOLD) {
        pruneExpiredRateLimits(now)
    }

    const entry = rateLimitStore.get(jid) ?? { timestamps: [], warnedUntil: 0 }
    entry.timestamps = entry.timestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS)

    if (entry.timestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
        const resetAt = entry.timestamps[0] + RATE_LIMIT_WINDOW_MS
        const retryAfterMs = Math.max(0, resetAt - now)
        const shouldWarn = now >= entry.warnedUntil

        if (shouldWarn) {
            entry.warnedUntil = resetAt
        }

        rateLimitStore.set(jid, entry)
        return { allowed: false, shouldWarn, retryAfterMs }
    }

    entry.timestamps.push(now)
    entry.warnedUntil = 0
    rateLimitStore.set(jid, entry)

    return { allowed: true, shouldWarn: false, retryAfterMs: 0 }
}

/**
 * Mengirim balasan ke WhatsApp melalui antrean kirim terpisah.
 * Menjaga jeda manusiawi 3–5 detik (sejak mulai mengetik dan antar pesan keluar)
 * tanpa menahan antrean Ollama maupun status composing untuk pengirim lain.
 */
function enqueueWhatsAppReply(
    sock: ReturnType<typeof makeWASocket>,
    remoteJid: string,
    text: string,
    quotedMessage: WAMessage,
    options?: {
        composingStartedAt?: number
        clearTypingAfterSend?: boolean
        logLabel?: string
    }
): Promise<void> {
    const task = sendQueue.then(async () => {
        const targetDelayMs = getHumanReplyDelayMs()
        const now = Date.now()

        // Jeda minimal sejak indikator mengetik muncul agar balasan tidak terasa terlalu instan
        const remainingTypingMs =
            options?.composingStartedAt !== undefined
                ? Math.max(0, options.composingStartedAt + targetDelayMs - now)
                : 0

        // Jeda minimal antar balasan keluar ke WhatsApp untuk mengurangi risiko deteksi spam
        const remainingGapMs =
            lastReplySentAt > 0
                ? Math.max(0, lastReplySentAt + targetDelayMs - now)
                : 0

        const waitMs = Math.max(remainingTypingMs, remainingGapMs)
        if (waitMs > 0) {
            await sleep(waitMs)
        }

        await sock.sendMessage(remoteJid, { text }, { quoted: quotedMessage })
        lastReplySentAt = Date.now()

        if (options?.clearTypingAfterSend) {
            await sock.sendPresenceUpdate('paused', remoteJid).catch(() => undefined)
        }

        console.log(`[${options?.logLabel ?? 'OUT'}] ${remoteJid}: ${text}`)
    })

    // Pastikan antrean kirim tetap lanjut walau satu pengiriman gagal
    sendQueue = task.then(
        () => undefined,
        () => undefined
    )

    return task
}

/**
 * Memastikan hanya chat pribadi dari orang lain yang dibalas (abaikan pesan sendiri, status, grup, dan channel).
 */
function isPrivateIncomingChat(m: WAMessage): boolean {
    const jid = m.key.remoteJid
    if (m.key.fromMe || !jid) return false
    if (jid === 'status@broadcast') return false
    if (jid.endsWith('@g.us') || jid.endsWith('@newsletter')) return false
    return true
}

/**
 * Mengambil isi teks dari berbagai tipe pesan WhatsApp (teks biasa, balasan, atau caption gambar/video).
 */
function extractMessageText(m: WAMessage): string | null {
    const text =
        m.message?.conversation ||
        m.message?.extendedTextMessage?.text ||
        m.message?.imageMessage?.caption ||
        m.message?.videoMessage?.caption ||
        ''

    const trimmed = text.trim()
    return trimmed.length > 0 ? trimmed : null
}

/**
 * Memeriksa rate limit, memotong teks jika terlalu panjang, mengirim ke antrean Ollama,
 * lalu menjadwalkan pengiriman balasan ke WhatsApp dengan jeda manusiawi.
 */
async function processCombinedMessage(
    sock: ReturnType<typeof makeWASocket>,
    remoteJid: string,
    combinedText: string,
    quotedMessage: WAMessage
): Promise<void> {
    const rateLimit = consumeRateLimit(remoteJid)
    if (!rateLimit.allowed) {
        const retryAfterSec = Math.max(1, Math.ceil(rateLimit.retryAfterMs / 1000))
        console.warn(`[RATE_LIMIT] ${remoteJid} melewati batas (${RATE_LIMIT_MAX_REQUESTS} req/${RATE_LIMIT_WINDOW_MS / 1000}s). Coba lagi dalam ${retryAfterSec}s.`)

        if (rateLimit.shouldWarn) {
            const warningText = `Mohon maaf, pesan Anda terlalu cepat. Silakan tunggu sekitar ${retryAfterSec} detik sebelum mengirim pesan lagi ya.`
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

    // Batasi maksimal 500 karakter pertama agar Ollama tidak memproses log/teks super panjang
    const truncatedMessage = combinedText.slice(0, MAX_INPUT_CHARS)
    console.log(`[IN] ${remoteJid}: ${truncatedMessage}`)

    let hasStartedComposing = false
    let presenceCleared = false
    let composingStartedAt = Date.now()

    try {
        // Kirim ke antrean Ollama (concurrency = 1); tampilkan status "sedang mengetik..." saat giliran diproses
        const reply = await askLeAI(remoteJid, truncatedMessage, async () => {
            composingStartedAt = Date.now()
            try {
                await sock.sendPresenceUpdate('composing', remoteJid)
                hasStartedComposing = true
            } catch (presenceError) {
                console.warn(`[WARN] Gagal mengirim status composing ke ${remoteJid}:`, presenceError)
            }
        })

        // Kirim balasan lewat antrean kirim terpisah agar jeda 3–5 detik tidak menahan antrean Ollama
        await enqueueWhatsAppReply(sock, remoteJid, reply, quotedMessage, {
            composingStartedAt,
            clearTypingAfterSend: hasStartedComposing
        })
        presenceCleared = true
    } catch (error) {
        console.error(`[ERROR] Gagal membalas ${remoteJid}:`, error)
    } finally {
        // Pastikan status "sedang mengetik..." tidak menggantung jika Ollama atau pengiriman gagal
        if (hasStartedComposing && !presenceCleared) {
            await sock.sendPresenceUpdate('paused', remoteJid).catch(() => undefined)
        }
    }
}

/**
 * Mengumpulkan pesan beruntun dari pengirim yang sama (debounce).
 * Jika pengirim mengirim beberapa bubble dalam < 5 detik, timer di-reset dan teks digabungkan.
 */
function queueIncomingMessage(
    sock: ReturnType<typeof makeWASocket>,
    m: WAMessage
): void {
    if (!isPrivateIncomingChat(m)) return

    const remoteJid = m.key.remoteJid!
    const text = extractMessageText(m)
    if (!text) return

    // Abaikan langsung pesan lanjutan dari nomor yang sedang dalam masa blokir rate limit
    if (isInRateLimitCooldown(remoteJid)) {
        return
    }

    // Jika pengirim masih punya timer aktif, batalkan timer lama dan tambahkan teks baru ke buffer
    const existing = pendingBuffers.get(remoteJid)
    if (existing) {
        clearTimeout(existing.timer)
        if (existing.totalChars < MAX_INPUT_CHARS) {
            existing.messages.push(text)
            existing.totalChars += text.length + 1
        }
        existing.lastMessage = m
    } else {
        pendingBuffers.set(remoteJid, {
            messages: [text],
            totalChars: text.length,
            lastMessage: m,
            timer: undefined as unknown as ReturnType<typeof setTimeout>
        })
    }

    // Pasang timer baru: jika tidak ada pesan lanjutan dalam DEBOUNCE_MS, gabungkan semua bubble dan proses
    const buffer = pendingBuffers.get(remoteJid)!
    buffer.timer = setTimeout(() => {
        pendingBuffers.delete(remoteJid)
        const combined = buffer.messages.join('\n')
        void processCombinedMessage(sock, remoteJid, combined, buffer.lastMessage)
    }, DEBOUNCE_MS)
}

/**
 * Membuka koneksi ke WhatsApp menggunakan Baileys dan mendaftarkan event listener utama.
 */
async function connectToWhatsApp() {
    // Simpan/muat sesi login WhatsApp di folder auth_info_baileys agar tidak perlu scan QR berulang
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys')

    const sock = makeWASocket({
        auth: state
    })

    // Pantau status koneksi: tampilkan QR saat perlu login, dan reconnect otomatis jika terputus
    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update
        if (qr) {
            qrcode.generate(qr, { small: true })
        }
        if (connection === 'close') {
            const shouldReconnect =
                (lastDisconnect?.error as Boom)?.output?.statusCode !== DisconnectReason.loggedOut
            console.log('connection closed due to', lastDisconnect?.error, ', reconnecting:', shouldReconnect)
            if (shouldReconnect) {
                connectToWhatsApp()
            }
        } else if (connection === 'open') {
            console.log('opened connection')
        }
    })

    // Tangani pesan baru yang masuk secara real-time ('notify')
    sock.ev.on('messages.upsert', (event) => {
        if (event.type !== 'notify') return
        for (const m of event.messages) {
            queueIncomingMessage(sock, m)
        }
    })

    // Simpan kredensial sesi setiap kali diperbarui oleh WhatsApp
    sock.ev.on('creds.update', saveCreds)
}

connectToWhatsApp()