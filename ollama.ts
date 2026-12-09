/**
 * ============================================================================
 * FILE: ollama.ts
 * FUNGSI: Menghubungkan bot dengan AI lokal (Ollama), menyimpan ingatan obrolan
 *         singkat per pengirim, dan mengatur antrean agar AI dipanggil satu-satu.
 * ============================================================================
 */

import { loadKnowledgePrompt } from './knowledge.ts'

// ============================================================================
// 1. KONFIGURASI OLLAMA & RIWAYAT OBROLAN
// ============================================================================

/** Membaca angka bulat positif dari teks pengaturan; jika kosong/salah, pakai nilai bawaan */
function readPositiveInt(rawValue: string | undefined, fallbackValue: number): number {
    const parsed = Number.parseInt(rawValue ?? '', 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackValue
}

const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://localhost:11434/api/chat'
const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? 'qwen2.5:7b'
const OLLAMA_KEEP_ALIVE = process.env.OLLAMA_KEEP_ALIVE ?? '30m' // Jaga model tetap siap di RAM selama 30 menit
const OLLAMA_NUM_CTX = readPositiveInt(process.env.OLLAMA_NUM_CTX, 4096) // Kapasitas baca teks (token) sekali jalan
const MAX_HISTORY_MESSAGES = 10 // Ingat maksimal 10 pesan terakhir per nomor (5 tanya + 5 jawab)

// ============================================================================
// 2. TIPE DATA TYPESCRIPT
// Catatan belajar .ts:
// - Tanda "|" (union type) berarti nilainya hanya boleh salah satu dari pilihan itu.
// - "type" juga bisa dipakai memberi nama ramah untuk fungsi callback.
// ============================================================================

/** Satu baris pesan di dalam percakapan dengan Ollama */
export interface ChatMessage {
    role: 'system' | 'user' | 'assistant' // system = instruksi dasar, user = pengirim WA, assistant = balasan AI
    content: string
}

/** Bentuk balasan JSON yang dikirim kembali oleh server Ollama */
interface OllamaChatResponse {
    message?: {
        role?: string
        content?: string
    }
    error?: string // Pesan penjelasan error dari Ollama (misal: "model 'qwen2.5:7b' not found")
}

/** Fungsi opsional yang dijalankan tepat saat giliran AI mulai memproses pesan (misal: tampilkan "sedang mengetik...") */
type OnStartCallback = () => Promise<void> | void

// ============================================================================
// 3. PENYIMPANAN RIWAYAT & ANTREAN AI (STATE)
// ============================================================================

// Menyimpan riwayat obrolan masing-masing nomor WA supaya obrolannya nyambung
const conversationHistory = new Map<string, ChatMessage[]>()

// Antrean satu jalur (seperti antrean 1 kasir) supaya komputer lokal tidak kewalahan
// jika ada beberapa orang nge-chat di detik yang bersamaan.
let requestQueue: Promise<void> = Promise.resolve()

// ============================================================================
// 4. FUNGSI-FUNGSI PEMBANTU (HELPER)
// ============================================================================

/**
 * Mengambil gabungan isi pengetahuan dari folder "knowledge/" lewat knowledge.ts.
 */
export async function loadSystemPrompt(): Promise<string> {
    const loaded = await loadKnowledgePrompt()
    return loaded.content
}

/**
 * Menyimpan pasangan chat pengguna & jawaban AI ke ingatan sementara.
 * Kalau sudah lebih dari 10 pesan, pesan paling lama dihapus supaya tidak menumpuk.
 */
function saveToHistory(jid: string, userMessage: string, assistantReply: string): void {
    const history = conversationHistory.get(jid) ?? []

    history.push(
        { role: 'user', content: userMessage },
        { role: 'assistant', content: assistantReply }
    )

    // Buang pesan paling lama dari depan jika melebihi batas MAX_HISTORY_MESSAGES
    if (history.length > MAX_HISTORY_MESSAGES) {
        const excessCount = history.length - MAX_HISTORY_MESSAGES
        history.splice(0, excessCount)
    }

    conversationHistory.set(jid, history)
}

/**
 * Membersihkan simbol format Markdown dari jawaban AI supaya enak dibaca di WhatsApp.
 */
function cleanMarkdownForWhatsApp(text: string): string {
    return text
        .replace(/\*\*(.*?)\*\*/g, '$1') // Ubah **tebal** menjadi tebal biasa
        .replace(/__(.*?)__/g, '$1') // Ubah __garis bawah__ menjadi teks biasa
        .replace(/(?<!\w)\*(?!\s)(.*?)(?<!\s)\*(?!\w)/g, '$1') // Ubah *miring* menjadi teks biasa
        .replace(/^#{1,6}\s+/gm, '') // Hapus tanda judul seperti "# " atau "## " di awal baris
        .replace(/`([^`]+)`/g, '$1') // Hapus tanda kutip kode `seperti ini`
        .trim()
}

/**
 * Mengubah error dari Ollama menjadi pesan bahasa Indonesia yang jelas penyebab & solusinya.
 */
async function buildReadableOllamaError(response: Response): Promise<Error> {
    let detail = ''
    try {
        const rawBody = (await response.text()).trim()
        if (rawBody) {
            try {
                const parsed = JSON.parse(rawBody) as OllamaChatResponse
                detail = parsed.error ?? rawBody
            } catch {
                detail = rawBody
            }
        }
    } catch {
        // Abaikan jika body error gagal dibaca
    }

    const detailSuffix = detail ? ` | Detail: ${detail}` : ''

    if (response.status === 404) {
        return new Error(
            `Ollama API error: 404 Not Found${detailSuffix} ` +
                `-> Kemungkinan model "${OLLAMA_MODEL}" belum ada di komputer ini. ` +
                `Cek dengan "ollama list" atau unduh dengan "ollama pull ${OLLAMA_MODEL}".`
        )
    }

    return new Error(`Ollama API error: ${response.status} ${response.statusText}${detailSuffix}`)
}

// ============================================================================
// 5. FUNGSI UTAMA PEMANGGIL AI (OLLAMA)
// ============================================================================

/**
 * Mengirim pertanyaan ke server Ollama lokal dan mengembalikan teks jawabannya.
 */
async function requestOllama(jid: string, userMessage: string): Promise<string> {
    const systemPrompt = await loadSystemPrompt()
    const history = conversationHistory.get(jid) ?? []

    // Susun urutan pesan: [1] Identitas/Pengetahuan -> [2] Obrolan Sebelumnya -> [3] Chat Terbaru
    const messagesForAI: ChatMessage[] = [
        { role: 'system', content: systemPrompt },
        ...history,
        { role: 'user', content: userMessage }
    ]

    let response: Response
    try {
        response = await fetch(OLLAMA_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: OLLAMA_MODEL,
                keep_alive: OLLAMA_KEEP_ALIVE,
                stream: false, // false = tunggu sampai kalimat selesai utuh, baru dikirim balik
                options: {
                    temperature: 0.55, // Tingkat kreativitas (0.55 = santai natural, tapi tidak ngelantur)
                    num_ctx: OLLAMA_NUM_CTX, // Luas daya baca konteks sekali jalan
                    num_predict: 200 // Batas panjang jawaban maksimal (~200 token) biar tidak bertele-tele
                },
                messages: messagesForAI
            })
        })
    } catch (networkError) {
        throw new Error(
            `Tidak bisa terhubung ke server Ollama di ${OLLAMA_URL}. ` +
                `Pastikan aplikasi/service Ollama sudah menyala. (${String(networkError)})`
        )
    }

    if (!response.ok) {
        throw await buildReadableOllamaError(response)
    }

    // "as OllamaChatResponse" memberi tahu TypeScript bentuk JSON yang kita terima
    const data = (await response.json()) as OllamaChatResponse
    const rawReply = data.message?.content?.trim() ?? ''
    const cleanReply = rawReply ? cleanMarkdownForWhatsApp(rawReply) : ''

    if (!cleanReply) {
        return 'Maaf, saya belum bisa memproses pesan tersebut saat ini.'
    }

    saveToHistory(jid, userMessage, cleanReply)
    return cleanReply
}

/**
 * Memasukkan permintaan chat ke dalam antrean 1 jalur (FIFO = yang datang duluan dilayani duluan).
 * Begitu giliran orang ke-1 selesai dari Ollama, giliran orang ke-2 langsung jalan detik itu juga.
 */
export function askLeAI(
    jid: string,
    userMessage: string,
    onStart?: OnStartCallback
): Promise<string> {
    // Jadwalkan tugas ini untuk jalan tepat setelah antrean sebelumnya selesai
    const currentTask = requestQueue.then(async () => {
        if (onStart) {
            await onStart()
        }
        return requestOllama(jid, userMessage)
    })

    // Penting: jaga agar rantai antrean kasir TIDAK macet walaupun currentTask mengalami error.
    // Parameter ke-1 menangani saat sukses, parameter ke-2 menangani saat gagal.
    const ignoreResult = () => undefined
    requestQueue = currentTask.then(ignoreResult, ignoreResult)

    return currentTask
}
