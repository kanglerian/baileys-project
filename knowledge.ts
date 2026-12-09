import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

export interface LoadedKnowledge {
    content: string
    files: string[]
    totalChars: number
    fromCache: boolean
}

export interface LoadKnowledgeOptions {
    knowledgeDir?: string
    fallbackFile?: string
}

interface CachedKnowledge {
    fingerprint: string
    content: string
    files: string[]
    totalChars: number
}

const DEFAULT_KNOWLEDGE_DIR = path.resolve(import.meta.dirname, 'knowledge')
const DEFAULT_FALLBACK_FILE = path.resolve(import.meta.dirname, 'knowledge.md')
const KNOWLEDGE_WARN_CHARS = 10_000 // Peringatan jika total knowledge mulai panjang untuk model lokal 7B
const MAX_KNOWLEDGE_CHARS = 14_000 // Batas aman maksimal agar riwayat chat tidak tergeser context window

// Cache di memori per lokasi folder agar tidak membaca ulang file saat belum ada perubahan
const knowledgeCache = new Map<string, CachedKnowledge>()

/**
 * Memastikan ukuran gabungan knowledge tidak melampaui batas aman context window.
 * Peringatan hanya dicetak sekali saat file berubah (cache miss).
 */
function applyKnowledgeLimits(rawContent: string, files: string[]): string {
    if (rawContent.length > MAX_KNOWLEDGE_CHARS) {
        console.warn(
            `[WARN] Total knowledge (${rawContent.length} karakter dari ${files.length} file) melebihi batas aman (${MAX_KNOWLEDGE_CHARS} karakter) dan dipotong. Pertimbangkan meringkas isi atau memakai selective retrieval.`
        )
        return rawContent.slice(0, MAX_KNOWLEDGE_CHARS).trim()
    }

    if (rawContent.length > KNOWLEDGE_WARN_CHARS) {
        console.warn(
            `[WARN] Total knowledge mulai besar (${rawContent.length} karakter dari ${files.length} file). Jika terus bertambah, pertimbangkan meringkas file atau menaikkan OLLAMA_NUM_CTX.`
        )
    }

    return rawContent
}

/**
 * Fallback membaca file knowledge.md tunggal jika folder knowledge/ belum ada atau kosong.
 */
async function loadFallbackFile(fallbackFile: string, cacheKey: string): Promise<LoadedKnowledge> {
    const fileStat = await stat(fallbackFile)
    const fingerprint = `fallback:${path.basename(fallbackFile)}:${fileStat.size}:${fileStat.mtimeMs}`
    const cached = knowledgeCache.get(cacheKey)

    if (cached && cached.fingerprint === fingerprint) {
        return {
            content: cached.content,
            files: cached.files,
            totalChars: cached.totalChars,
            fromCache: true
        }
    }

    const rawText = (await readFile(fallbackFile, 'utf-8')).trim()
    const files = [path.basename(fallbackFile)]
    const content = applyKnowledgeLimits(rawText, files)
    const totalChars = content.length

    knowledgeCache.set(cacheKey, { fingerprint, content, files, totalChars })

    return { content, files, totalChars, fromCache: false }
}

/**
 * Membaca seluruh file *.md dari folder knowledge/ secara terurut numerik (01, 02, ..., 10).
 * Menggunakan cache berbasis mtime & ukuran file sehingga edit/tambah/hapus file langsung
 * terbaca otomatis tanpa perlu restart bot.
 */
export async function loadKnowledgePrompt(options?: LoadKnowledgeOptions): Promise<LoadedKnowledge> {
    const knowledgeDir = path.resolve(options?.knowledgeDir ?? DEFAULT_KNOWLEDGE_DIR)
    const fallbackFile = path.resolve(options?.fallbackFile ?? DEFAULT_FALLBACK_FILE)
    const cacheKey = `${knowledgeDir}|${fallbackFile}`

    let markdownNames: string[] = []
    try {
        const entries = await readdir(knowledgeDir, { withFileTypes: true })
        markdownNames = entries
            .filter(
                (entry) =>
                    entry.isFile() &&
                    !entry.name.startsWith('.') &&
                    entry.name.toLowerCase().endsWith('.md')
            )
            .map((entry) => entry.name)
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code !== 'ENOENT') {
            throw error
        }
    }

    if (markdownNames.length === 0) {
        return loadFallbackFile(fallbackFile, cacheKey)
    }

    // Bangun fingerprint dari nama, ukuran, dan waktu modifikasi setiap file .md
    const fileMetas = await Promise.all(
        markdownNames.map(async (name) => {
            const fullPath = path.join(knowledgeDir, name)
            const fileStat = await stat(fullPath)
            return { name, fullPath, size: fileStat.size, mtimeMs: fileStat.mtimeMs }
        })
    )

    const fingerprint = fileMetas
        .map((meta) => `${meta.name}:${meta.size}:${meta.mtimeMs}`)
        .join('|')

    const cached = knowledgeCache.get(cacheKey)
    if (cached && cached.fingerprint === fingerprint) {
        return {
            content: cached.content,
            files: cached.files,
            totalChars: cached.totalChars,
            fromCache: true
        }
    }

    // Baca isi semua file secara berurutan, abaikan file kosong
    const loadedSections = await Promise.all(
        fileMetas.map(async (meta) => ({
            name: meta.name,
            text: (await readFile(meta.fullPath, 'utf-8')).trim()
        }))
    )

    const nonEmptySections = loadedSections.filter((section) => section.text.length > 0)
    if (nonEmptySections.length === 0) {
        return loadFallbackFile(fallbackFile, cacheKey)
    }

    const activeFiles = nonEmptySections.map((section) => section.name)
    const mergedRaw = nonEmptySections.map((section) => section.text).join('\n\n---\n\n')
    const content = applyKnowledgeLimits(mergedRaw, activeFiles)
    const totalChars = content.length

    knowledgeCache.set(cacheKey, {
        fingerprint,
        content,
        files: activeFiles,
        totalChars
    })

    console.log(`[KNOWLEDGE] Memuat ${activeFiles.length} file (${totalChars} karakter): ${activeFiles.join(', ')}`)

    return {
        content,
        files: activeFiles,
        totalChars,
        fromCache: false
    }
}
