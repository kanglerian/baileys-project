/**
 * ============================================================================
 * FILE: knowledge.ts
 * FUNGSI: Membaca semua file catatan (*.md) di dalam folder "knowledge/"
 *         lalu menggabungkannya menjadi pengetahuan (system prompt) untuk AI.
 * ============================================================================
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

// ============================================================================
// 1. KONFIGURASI LOKASI & BATAS UKURAN CATATAN
// ============================================================================

const DEFAULT_KNOWLEDGE_DIR = path.resolve(import.meta.dirname, 'knowledge')
const DEFAULT_FALLBACK_FILE = path.resolve(import.meta.dirname, 'knowledge.md')

const KNOWLEDGE_WARN_CHARS = 10_000 // Tampilkan peringatan di terminal jika total catatan > 10.000 karakter
const MAX_KNOWLEDGE_CHARS = 14_000 // Batas aman maksimal supaya memori baca AI tidak kepenuhan

// ============================================================================
// 2. TIPE DATA TYPESCRIPT (INTERFACE)
// Catatan belajar .ts:
// - "interface" dipakai untuk mendefinisikan bentuk/isi dari sebuah objek.
// - Tanda tanya "?" artinya properti tersebut opsional (boleh tidak diisi).
// ============================================================================

/** Bentuk hasil akhir saat catatan selesai dimuat */
export interface LoadedKnowledge {
    content: string // Gabungan isi teks dari semua file .md
    files: string[] // Daftar nama file yang berhasil dibaca (contoh: ['01-identitas.md', '02-faq.md'])
    totalChars: number // Jumlah total karakter teks
    fromCache: boolean // true = diambil dari memori (cepat), false = baru dibaca ulang dari disk
}

/** Pengaturan opsional jika ingin menunjuk ke folder selain "knowledge/" */
export interface LoadKnowledgeOptions {
    knowledgeDir?: string
    fallbackFile?: string
}

/** Bentuk data yang disimpan sementara di memori (cache) */
interface CachedKnowledge {
    fingerprint: string // "Sidik jari" kondisi file (gabungan nama + ukuran + waktu edit terakhir)
    content: string
    files: string[]
    totalChars: number
}

// ============================================================================
// 3. PENYIMPANAN CACHE DI MEMORI
// Map<string, CachedKnowledge> artinya: kamus dengan kunci teks (string)
// dan isi berupa objek CachedKnowledge.
// ============================================================================

const knowledgeCache = new Map<string, CachedKnowledge>()

// ============================================================================
// 4. FUNGSI-FUNGSI PEMBANTU (HELPER)
// ============================================================================

/**
 * Mengecek apakah sebuah file layak dibaca sebagai catatan AI:
 * - Harus berupa file biasa (bukan folder)
 * - Bukan file tersembunyi yang diawali titik (seperti ".hidden.md")
 * - Harus berakhiran ".md" (Markdown)
 */
function isValidMarkdownFile(fileName: string, isRegularFile: boolean): boolean {
    if (!isRegularFile) return false
    if (fileName.startsWith('.')) return false
    return fileName.toLowerCase().endsWith('.md')
}

/**
 * Mengurutkan nama file berdasarkan angka di depannya secara alami.
 * Contoh: "01-identitas.md", "02-faq.md", lalu "10-kontak.md" (10 tidak nyelonong sebelum 02).
 */
function sortFileNamesNaturally(fileNames: string[]): string[] {
    return fileNames.sort((namaA, namaB) =>
        namaA.localeCompare(namaB, undefined, { numeric: true, sensitivity: 'base' })
    )
}

/**
 * Menjaga agar gabungan catatan tidak melebihi kapasitas baca AI lokal.
 */
function limitKnowledgeLength(rawText: string, fileNames: string[]): string {
    if (rawText.length > MAX_KNOWLEDGE_CHARS) {
        console.warn(
            `[WARN] Total knowledge (${rawText.length} karakter dari ${fileNames.length} file) ` +
                `melebihi batas aman (${MAX_KNOWLEDGE_CHARS}) dan dipotong otomatis.`
        )
        return rawText.slice(0, MAX_KNOWLEDGE_CHARS).trim()
    }

    if (rawText.length > KNOWLEDGE_WARN_CHARS) {
        console.warn(
            `[WARN] Total knowledge mulai besar (${rawText.length} karakter dari ${fileNames.length} file). ` +
                `Pertimbangkan meringkas catatan atau menaikkan OLLAMA_NUM_CTX.`
        )
    }

    return rawText
}

/**
 * Cadangan: membaca file tunggal "knowledge.md" jika folder "knowledge/" belum ada atau kosong.
 */
async function loadSingleFallbackFile(fallbackFile: string, cacheKey: string): Promise<LoadedKnowledge> {
    const fileInfo = await stat(fallbackFile)
    const fileName = path.basename(fallbackFile)
    const fingerprint = `fallback:${fileName}:${fileInfo.size}:${fileInfo.mtimeMs}`

    // Kalau file belum pernah diedit sejak pembacaan terakhir, langsung ambil dari memori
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
    const files = [fileName]
    const content = limitKnowledgeLength(rawText, files)
    const totalChars = content.length

    knowledgeCache.set(cacheKey, { fingerprint, content, files, totalChars })

    return { content, files, totalChars, fromCache: false }
}

// ============================================================================
// 5. FUNGSI UTAMA: MEMUAT GABUNGAN KNOWLEDGE
// Catatan belajar .ts:
// "Promise<LoadedKnowledge>" artinya fungsi async ini nantinya menghasilkan
// objek berbentuk LoadedKnowledge setelah proses baca file selesai.
// ============================================================================

export async function loadKnowledgePrompt(options?: LoadKnowledgeOptions): Promise<LoadedKnowledge> {
    const knowledgeDir = path.resolve(options?.knowledgeDir ?? DEFAULT_KNOWLEDGE_DIR)
    const fallbackFile = path.resolve(options?.fallbackFile ?? DEFAULT_FALLBACK_FILE)
    const cacheKey = `${knowledgeDir}|${fallbackFile}`

    // Langkah 1: Cari semua file .md di dalam folder knowledge/
    let markdownFiles: string[] = []
    try {
        const entries = await readdir(knowledgeDir, { withFileTypes: true })
        const filteredNames: string[] = []

        for (const entry of entries) {
            if (isValidMarkdownFile(entry.name, entry.isFile())) {
                filteredNames.push(entry.name)
            }
        }

        markdownFiles = sortFileNamesNaturally(filteredNames)
    } catch (error) {
        // Jika foldernya memang belum dibuat (ENOENT = Error No Entry), lanjut ke file cadangan
        const fileError = error as NodeJS.ErrnoException
        if (fileError?.code !== 'ENOENT') {
            throw error
        }
    }

    // Jika tidak ada file .md sama sekali di folder, gunakan file cadangan knowledge.md
    if (markdownFiles.length === 0) {
        return loadSingleFallbackFile(fallbackFile, cacheKey)
    }

    // Langkah 2: Cek "sidik jari" setiap file (nama + ukuran + kapan terakhir diedit)
    // Tujuannya: tahu apakah ada file yang baru ditambah, dihapus, atau diedit tanpa perlu restart bot.
    const fingerprintParts: string[] = []
    for (const fileName of markdownFiles) {
        const fullPath = path.join(knowledgeDir, fileName)
        const fileInfo = await stat(fullPath)
        fingerprintParts.push(`${fileName}:${fileInfo.size}:${fileInfo.mtimeMs}`)
    }
    const fingerprint = fingerprintParts.join('|')

    // Kalau tidak ada satu pun file yang berubah, langsung pakai hasil dari memori (hemat baca disk)
    const cached = knowledgeCache.get(cacheKey)
    if (cached && cached.fingerprint === fingerprint) {
        return {
            content: cached.content,
            files: cached.files,
            totalChars: cached.totalChars,
            fromCache: true
        }
    }

    // Langkah 3: Baca isi semua file .md satu per satu sesuai urutan nomornya
    const activeFiles: string[] = []
    const textSections: string[] = []

    for (const fileName of markdownFiles) {
        const fullPath = path.join(knowledgeDir, fileName)
        const text = (await readFile(fullPath, 'utf-8')).trim()

        // Hanya masukkan file yang ada isinya (file kosong dilewati)
        if (text.length > 0) {
            activeFiles.push(fileName)
            textSections.push(text)
        }
    }

    // Jika semua file di folder ternyata kosong isinya, pakai file cadangan
    if (textSections.length === 0) {
        return loadSingleFallbackFile(fallbackFile, cacheKey)
    }

    // Langkah 4: Gabungkan semua isi file dengan garis pemisah "---" lalu simpan ke cache memori
    const mergedRaw = textSections.join('\n\n---\n\n')
    const content = limitKnowledgeLength(mergedRaw, activeFiles)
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
