/**
 * ============================================================================
 * FILE: history.ts
 * FUNGSI: Menyimpan dan mengambil riwayat percakapan per nomor WhatsApp
 *         menggunakan database SQLite bawaan Node.js 24 (node:sqlite),
 *         sehingga bot tetap ingat obrolan sebelumnya meskipun di-restart.
 * ============================================================================
 */

import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'

// ============================================================================
// 1. KONFIGURASI LOKASI DATABASE & BATAS RIWAYAT
// ============================================================================

const DEFAULT_DB_PATH = path.resolve(
    import.meta.dirname,
    process.env.CHAT_HISTORY_DB ?? path.join('data', 'chat-history.sqlite')
)

export const DEFAULT_MAX_HISTORY_MESSAGES = 10 // Simpan maksimal 10 pesan terakhir (5 tanya + 5 jawab)

// ============================================================================
// 2. TIPE DATA TYPESCRIPT (INTERFACE)
// Catatan belajar .ts:
// - Riwayat yang disimpan di database hanya berisi peran "user" dan "assistant".
// - Peran "system" (isi folder knowledge/) tidak disimpan di sini karena selalu
//   dimuat segar dari knowledge.ts setiap kali memanggil Ollama.
// ============================================================================

/** Satu baris pesan riwayat yang disimpan di SQLite */
export interface StoredChatMessage {
    role: 'user' | 'assistant'
    content: string
}

/** Bentuk baris mentah hasil pembacaan tabel SQLite */
interface ChatMessageRow {
    role: string
    content: string
}

/** Kumpulan fungsi pengelola riwayat untuk 1 koneksi database SQLite */
export interface HistoryStore {
    dbPath: string
    getRecentHistory: (jid: string, limit?: number) => StoredChatMessage[]
    saveConversationTurn: (
        jid: string,
        userMessage: string,
        assistantReply: string,
        maxMessages?: number
    ) => void
    clearHistory: (jid: string) => void
    close: () => void
}

// ============================================================================
// 3. PEMBUAT KONEKSI & QUERY SQLITE (PREPARED STATEMENTS)
// Catatan belajar SQLite:
// - WAL (Write-Ahead Logging) membuat proses tulis sangat cepat & aman dari rusak
//   walaupun program tiba-tiba mati/restart.
// - Prepared Statement menyiapkan kerangka SQL satu kali di awal supaya
//   pemanggilan berikutnya super ringan dan aman dari SQL Injection.
// ============================================================================

/**
 * Membuka file database SQLite, menyiapkan tabel jika belum ada,
 * dan mengembalikan fungsi-fungsi siap pakai untuk baca/tulis riwayat.
 */
export function createHistoryStore(customDbPath?: string): HistoryStore {
    const resolvedDbPath = path.resolve(customDbPath ?? DEFAULT_DB_PATH)

    // Pastikan folder tempat file database (misal: "data/") sudah tersedia
    if (resolvedDbPath !== ':memory:') {
        mkdirSync(path.dirname(resolvedDbPath), { recursive: true })
    }

    const db = new DatabaseSync(resolvedDbPath)

    // Pengaturan agar SQLite ringan di disk namun tetap tahan terhadap restart mendadak
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;

        CREATE TABLE IF NOT EXISTS chat_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            jid TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
            content TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_chat_messages_jid_id
            ON chat_messages (jid, id);
    `)

    // Siapkan query SQL satu kali di awal agar eksekusi per chat sangat cepat (< 0.1 ms)
    const selectRecentStmt: StatementSync = db.prepare(`
        SELECT role, content
        FROM chat_messages
        WHERE jid = ?
        ORDER BY id DESC
        LIMIT ?
    `)

    const insertMessageStmt: StatementSync = db.prepare(`
        INSERT INTO chat_messages (jid, role, content, created_at)
        VALUES (?, ?, ?, ?)
    `)

    const trimOldMessagesStmt: StatementSync = db.prepare(`
        DELETE FROM chat_messages
        WHERE jid = ?
          AND id NOT IN (
              SELECT id
              FROM chat_messages
              WHERE jid = ?
              ORDER BY id DESC
              LIMIT ?
          )
    `)

    const clearByJidStmt: StatementSync = db.prepare(`
        DELETE FROM chat_messages
        WHERE jid = ?
    `)

    let isClosed = false

    return {
        dbPath: resolvedDbPath,

        /**
         * Mengambil maksimal `limit` pesan terakhir milik suatu nomor WA,
         * diurutkan kembali dari yang paling lama ke yang paling baru untuk dibaca AI.
         */
        getRecentHistory(jid: string, limit = DEFAULT_MAX_HISTORY_MESSAGES): StoredChatMessage[] {
            if (!jid || limit <= 0) return []

            const rows = selectRecentStmt.all(jid, limit) as unknown as ChatMessageRow[]
            const messages: StoredChatMessage[] = []

            // Karena query mengambil dari terbaru (DESC), kita baca mundur agar urut kronologis
            for (let i = rows.length - 1; i >= 0; i -= 1) {
                const row = rows[i]
                if (
                    row &&
                    (row.role === 'user' || row.role === 'assistant') &&
                    typeof row.content === 'string'
                ) {
                    messages.push({
                        role: row.role,
                        content: row.content
                    })
                }
            }

            return messages
        },

        /**
         * Menyimpan 1 pasang tanya-jawab (user + assistant) sekaligus menghapus pesan
         * lama yang lewat dari batas (default 10 pesan) dalam 1 transaksi utuh.
         */
        saveConversationTurn(
            jid: string,
            userMessage: string,
            assistantReply: string,
            maxMessages = DEFAULT_MAX_HISTORY_MESSAGES
        ): void {
            if (!jid) return

            const now = Date.now()

            // Transaksi memastikan pesan tanya & jawab selalu tersimpan berpasangan (tidak pernah setengah-setengah)
            db.exec('BEGIN IMMEDIATE')
            try {
                insertMessageStmt.run(jid, 'user', userMessage, now)
                insertMessageStmt.run(jid, 'assistant', assistantReply, now)

                if (maxMessages > 0) {
                    trimOldMessagesStmt.run(jid, jid, maxMessages)
                }

                db.exec('COMMIT')
            } catch (error) {
                db.exec('ROLLBACK')
                throw error
            }
        },

        /** Menghapus seluruh ingatan percakapan milik 1 nomor WA */
        clearHistory(jid: string): void {
            if (!jid) return
            clearByJidStmt.run(jid)
        },

        /** Menutup koneksi database dengan rapi saat program berhenti */
        close(): void {
            if (isClosed) return
            isClosed = true
            db.close()
        }
    }
}

// ============================================================================
// 4. KONEKSI UTAMA BOT (SINGLETON) & FUNGSI SIAP PAKAI
// ============================================================================

let defaultStore: HistoryStore | null = null
let exitHookRegistered = false

/** Membuka koneksi database utama hanya saat pertama kali dibutuhkan */
function getDefaultStore(): HistoryStore {
    if (!defaultStore) {
        defaultStore = createHistoryStore()

        if (!exitHookRegistered) {
            exitHookRegistered = true
            process.once('exit', () => {
                closeHistoryDb()
            })
        }
    }

    return defaultStore
}

/**
 * Mengambil riwayat obrolan terakhir untuk nomor WA tertentu dari SQLite.
 * Jika terjadi kendala disk tak terduga, kembalikan daftar kosong agar bot tetap bisa membalas.
 */
export function getRecentHistory(
    jid: string,
    limit = DEFAULT_MAX_HISTORY_MESSAGES
): StoredChatMessage[] {
    try {
        return getDefaultStore().getRecentHistory(jid, limit)
    } catch (error) {
        console.error(`[ERROR] Gagal membaca riwayat chat ${jid} dari SQLite:`, error)
        return []
    }
}

/**
 * Menyimpan pasangan pertanyaan pengguna & balasan AI ke SQLite dan memangkas pesan lama.
 */
export function saveConversationTurn(
    jid: string,
    userMessage: string,
    assistantReply: string,
    maxMessages = DEFAULT_MAX_HISTORY_MESSAGES
): void {
    try {
        getDefaultStore().saveConversationTurn(jid, userMessage, assistantReply, maxMessages)
    } catch (error) {
        console.error(`[ERROR] Gagal menyimpan riwayat chat ${jid} ke SQLite:`, error)
    }
}

/** Menghapus riwayat obrolan milik satu nomor WA dari database utama */
export function clearHistory(jid: string): void {
    try {
        getDefaultStore().clearHistory(jid)
    } catch (error) {
        console.error(`[ERROR] Gagal menghapus riwayat chat ${jid} dari SQLite:`, error)
    }
}

/** Menutup koneksi database utama jika sedang terbuka */
export function closeHistoryDb(): void {
    if (!defaultStore) return

    const activeStore = defaultStore
    defaultStore = null
    try {
        activeStore.close()
    } catch {
        // Abaikan error saat proses penutupan akhir
    }
}
