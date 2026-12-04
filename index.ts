import makeWASocket, {
    DisconnectReason,
    useMultiFileAuthState,
    type WAMessage
} from '@whiskeysockets/baileys'
import { Boom } from '@hapi/boom'
import qrcode from 'qrcode-terminal'
import { askLeAI } from './ollama.ts'

// Konfigurasi debounce & batas panjang input agar bot tidak boros komputasi
const DEBOUNCE_MS = 3500 // Waktu tunggu (3,5 detik) untuk menggabungkan chat beruntun dari pengirim yang sama
const MAX_INPUT_CHARS = 500 // Batas maksimal karakter pesan masuk yang dikirim ke Ollama

// Struktur data sementara untuk menampung bubble chat sebelum digabung dan diproses
interface PendingChatBuffer {
    messages: string[]
    lastMessage: WAMessage
    timer: ReturnType<typeof setTimeout>
}

// Menyimpan buffer pesan per nomor/JID pengirim agar pesan beruntun bisa digabung menjadi satu prompt
const pendingBuffers = new Map<string, PendingChatBuffer>()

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
 * Memotong teks jika terlalu panjang, mengirim ke antrean Ollama, lalu mengirim balasannya ke WhatsApp.
 */
async function processCombinedMessage(
    sock: ReturnType<typeof makeWASocket>,
    remoteJid: string,
    combinedText: string,
    quotedMessage: WAMessage
): Promise<void> {
    // Batasi maksimal 500 karakter pertama agar Ollama tidak memproses log/teks super panjang
    const truncatedMessage = combinedText.slice(0, MAX_INPUT_CHARS)
    console.log(`[IN] ${remoteJid}: ${truncatedMessage}`)

    try {
        // Kirim ke antrean Ollama (concurrency = 1); tampilkan status "sedang mengetik..." saat giliran diproses
        const reply = await askLeAI(remoteJid, truncatedMessage, async () => {
            await sock.sendPresenceUpdate('composing', remoteJid)
        })

        // Kirim balasan dengan me-reply bubble pesan terakhir, lalu matikan indikator mengetik
        await sock.sendMessage(remoteJid, { text: reply }, { quoted: quotedMessage })
        await sock.sendPresenceUpdate('paused', remoteJid)
        console.log(`[OUT] ${remoteJid}: ${reply}`)
    } catch (error) {
        console.error(`[ERROR] Gagal membalas ${remoteJid}:`, error)
    }
}

/**
 * Mengumpulkan pesan beruntun dari pengirim yang sama (debounce).
 * Jika pengirim mengirim beberapa bubble dalam < 3,5 detik, timer di-reset dan teks digabungkan.
 */
function queueIncomingMessage(
    sock: ReturnType<typeof makeWASocket>,
    m: WAMessage
): void {
    if (!isPrivateIncomingChat(m)) return

    const remoteJid = m.key.remoteJid!
    const text = extractMessageText(m)
    if (!text) return

    // Jika pengirim masih punya timer aktif, batalkan timer lama dan tambahkan teks baru ke buffer
    const existing = pendingBuffers.get(remoteJid)
    if (existing) {
        clearTimeout(existing.timer)
        existing.messages.push(text)
        existing.lastMessage = m
    } else {
        pendingBuffers.set(remoteJid, {
            messages: [text],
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