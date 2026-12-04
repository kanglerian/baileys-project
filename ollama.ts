import { readFile } from 'node:fs/promises'
import path from 'node:path'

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

// Konfigurasi endpoint, model Ollama, dan batas antrean/riwayat
const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://localhost:11434/api/chat'
const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? 'qwen2.5:7b'
const KNOWLEDGE_PATH = path.resolve(import.meta.dirname, 'knowledge.md')
const MAX_HISTORY_MESSAGES = 10 // Maksimal pesan riwayat per pengguna (5 pasang tanya-jawab)
const MIN_REPLY_DELAY_MS = 3000 // Jeda minimal antar balasan (3 detik) agar terlihat manusiawi
const MAX_REPLY_DELAY_MS = 5000 // Jeda maksimal antar balasan (5 detik) untuk cegah deteksi spam

/**
 * Helper jeda waktu berbasis Promise untuk menunda eksekusi secara non-blocking.
 */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Menghasilkan durasi jeda acak antara 3–5 detik agar pola balasan tidak kaku seperti bot.
 */
function getHumanReplyDelayMs(): number {
    return MIN_REPLY_DELAY_MS + Math.floor(Math.random() * (MAX_REPLY_DELAY_MS - MIN_REPLY_DELAY_MS + 1))
}

// Menyimpan riwayat percakapan singkat per pengirim (sliding window berdasarkan JID WhatsApp)
const conversationHistory = new Map<string, ChatMessage[]>()

// Antrean FIFO global agar Ollama hanya memproses 1 request pada satu waktu (concurrency = 1)
let requestQueue: Promise<void> = Promise.resolve()

/**
 * Membaca identitas dan basis pengetahuan asisten dari file knowledge.md.
 */
export async function loadSystemPrompt(): Promise<string> {
    return readFile(KNOWLEDGE_PATH, 'utf-8')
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
            stream: false, // Tunggu jawaban lengkap sekaligus, bukan streaming per token
            options: {
                temperature: 0.55,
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
 * Setelah satu balasan selesai, antrean memberi jeda acak 3–5 detik sebelum memproses pesan berikutnya.
 */
export function askLeAI(
    jid: string,
    userMessage: string,
    onStart?: () => Promise<void> | void
): Promise<string> {
    // Rantai Promise: task ini baru mulai berjalan setelah task sebelumnya + jedanya selesai
    const task = requestQueue.then(async () => {
        if (onStart) {
            await onStart()
        }
        return requestOllama(jid, userMessage)
    })

    // Pastikan antrean tetap lanjut meski ada error, dan sisipkan jeda 3–5 detik antar balasan
    const waitAfterReply = () => sleep(getHumanReplyDelayMs())
    requestQueue = task.then(waitAfterReply, waitAfterReply)

    return task
}
