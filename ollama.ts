import { loadKnowledgePrompt } from './knowledge.ts'

export interface ChatMessage {
    role: 'system' | 'user' | 'assistant'
    content: string
}

interface OllamaChatResponse {
    message?: {
        role?: string
        content?: string
    }
}

// Konfigurasi endpoint, model Ollama, kapasitas konteks, durasi keep-alive, dan batas riwayat percakapan
const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://localhost:11434/api/chat'
const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? 'qwen2.5:7b'
const OLLAMA_KEEP_ALIVE = process.env.OLLAMA_KEEP_ALIVE ?? '30m' // Jaga model tetap di RAM selama 30 menit agar tidak lambat loading ulang
const parsedNumCtx = Number.parseInt(process.env.OLLAMA_NUM_CTX ?? '4096', 10)
const OLLAMA_NUM_CTX = Number.isFinite(parsedNumCtx) && parsedNumCtx > 0 ? parsedNumCtx : 4096
const MAX_HISTORY_MESSAGES = 10 // Maksimal pesan riwayat per pengguna (5 pasang tanya-jawab)

// Menyimpan riwayat percakapan singkat per pengirim (sliding window berdasarkan JID WhatsApp)
const conversationHistory = new Map<string, ChatMessage[]>()

// Antrean FIFO global agar Ollama hanya memproses 1 request pada satu waktu (concurrency = 1)
let requestQueue: Promise<void> = Promise.resolve()

/**
 * Membaca identitas dan gabungan basis pengetahuan asisten dari folder knowledge/.
 */
export async function loadSystemPrompt(): Promise<string> {
    const loaded = await loadKnowledgePrompt()
    return loaded.content
}

/**
 * Menyimpan pasangan pesan user & balasan AI ke riwayat percakapan dan membuang yang paling lama jika melebihi batas.
 */
function appendHistory(jid: string, userMessage: string, assistantReply: string): void {
    const history = conversationHistory.get(jid) ?? []
    history.push(
        { role: 'user', content: userMessage },
        { role: 'assistant', content: assistantReply }
    )

    if (history.length > MAX_HISTORY_MESSAGES) {
        history.splice(0, history.length - MAX_HISTORY_MESSAGES)
    }

    conversationHistory.set(jid, history)
}

/**
 * Membersihkan format Markdown (**, *, __, heading, backtick) agar hasil teks lebih rapi saat dibaca di WhatsApp.
 */
function sanitizeForWhatsApp(text: string): string {
    return text
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .replace(/__(.*?)__/g, '$1')
        .replace(/(?<!\w)\*(?!\s)(.*?)(?<!\s)\*(?!\w)/g, '$1')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/`([^`]+)`/g, '$1')
        .trim()
}

/**
 * Mengirim request ke API lokal Ollama (/api/chat) dengan system prompt, riwayat chat, dan pesan terbaru.
 */
async function requestOllama(jid: string, userMessage: string): Promise<string> {
    const systemPrompt = await loadSystemPrompt()
    const history = conversationHistory.get(jid) ?? []

    const response = await fetch(OLLAMA_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: OLLAMA_MODEL,
            keep_alive: OLLAMA_KEEP_ALIVE,
            stream: false, // Tunggu jawaban lengkap sekaligus, bukan streaming per token
            options: {
                temperature: 0.55,
                num_ctx: OLLAMA_NUM_CTX, // Kapasitas baca konteks agar gabungan file knowledge tidak terpotong
                num_predict: 200 // Kunci maksimal 200 token per balasan agar waktu generasi tetap terukur
            },
            messages: [
                { role: 'system', content: systemPrompt },
                ...history,
                { role: 'user', content: userMessage }
            ]
        })
    })

    if (!response.ok) {
        throw new Error(`Ollama API error: ${response.status} ${response.statusText}`)
    }

    const data = (await response.json()) as OllamaChatResponse
    const rawReply = data.message?.content?.trim()
    const reply = rawReply ? sanitizeForWhatsApp(rawReply) : ''

    if (!reply) {
        return 'Maaf, saya belum bisa memproses pesan tersebut saat ini.'
    }

    appendHistory(jid, userMessage, reply)
    return reply
}

/**
 * Memasukkan pesan masuk ke antrean FIFO (satu per satu) agar Ollama lokal tidak kebanjiran request bersamaan.
 * Pengiriman balasan WhatsApp dikelola terpisah di index.ts agar antrean Ollama & status composing tidak ikut tertahan.
 */
export function askLeAI(
    jid: string,
    userMessage: string,
    onStart?: () => Promise<void> | void
): Promise<string> {
    // Rantai Promise: task ini langsung mulai segera setelah task Ollama sebelumnya selesai (tanpa sleep di antrean)
    const task = requestQueue.then(async () => {
        if (onStart) {
            await onStart()
        }
        return requestOllama(jid, userMessage)
    })

    // Pastikan antrean tetap lanjut ke request berikutnya meski task sebelumnya gagal/error
    requestQueue = task.then(
        () => undefined,
        () => undefined
    )

    return task
}
