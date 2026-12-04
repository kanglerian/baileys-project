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

const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://localhost:11434/api/chat'
const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? 'llama3.1:8b'
const KNOWLEDGE_PATH = path.resolve(import.meta.dirname, 'knowledge.md')
const MAX_HISTORY_MESSAGES = 10

// Sliding-window conversation history per WhatsApp JID
const conversationHistory = new Map<string, ChatMessage[]>()

// Global FIFO queue so local Ollama processes one request at a time
let requestQueue: Promise<void> = Promise.resolve()

/**
 * Loads the assistant's identity and knowledge base from knowledge.md.
 */
export async function loadSystemPrompt(): Promise<string> {
    return readFile(KNOWLEDGE_PATH, 'utf-8')
}

/**
 * Appends a user/assistant turn to a sender's bounded conversation history.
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
 * Strips Markdown formatting (**, *, __, headings, backticks) so replies look natural on WhatsApp.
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
 * Calls the local Ollama /api/chat endpoint with system prompt, history, and new message.
 */
async function requestOllama(jid: string, userMessage: string): Promise<string> {
    const systemPrompt = await loadSystemPrompt()
    const history = conversationHistory.get(jid) ?? []

    const response = await fetch(OLLAMA_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: OLLAMA_MODEL,
            stream: false,
            options: {
                temperature: 0.55,
                num_predict: 200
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
 * Enqueues an incoming chat message in FIFO order so concurrent messages
 * are handled sequentially without overloading local Ollama or racing history.
 */
export function askLeAI(
    jid: string,
    userMessage: string,
    onStart?: () => Promise<void> | void
): Promise<string> {
    const task = requestQueue.then(async () => {
        if (onStart) {
            await onStart()
        }
        return requestOllama(jid, userMessage)
    })

    // Keep the queue alive even if one request fails
    requestQueue = task.then(
        () => undefined,
        () => undefined
    )

    return task
}
