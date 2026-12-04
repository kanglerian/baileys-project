import makeWASocket, {
    DisconnectReason,
    useMultiFileAuthState,
    type WAMessage
} from '@whiskeysockets/baileys'
import { Boom } from '@hapi/boom'
import qrcode from 'qrcode-terminal'
import { askLeAI } from './ollama.ts'

function isPrivateIncomingChat(m: WAMessage): boolean {
    const jid = m.key.remoteJid
    if (m.key.fromMe || !jid) return false
    if (jid === 'status@broadcast') return false
    if (jid.endsWith('@g.us') || jid.endsWith('@newsletter')) return false
    return true
}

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

async function handleIncomingMessage(
    sock: ReturnType<typeof makeWASocket>,
    m: WAMessage
): Promise<void> {
    if (!isPrivateIncomingChat(m)) return

    const remoteJid = m.key.remoteJid!
    const userMessage = extractMessageText(m)
    if (!userMessage) return

    console.log(`[IN] ${remoteJid}: ${userMessage}`)

    try {
        const reply = await askLeAI(remoteJid, userMessage, async () => {
            await sock.sendPresenceUpdate('composing', remoteJid)
        })

        await sock.sendMessage(remoteJid, { text: reply }, { quoted: m })
        await sock.sendPresenceUpdate('paused', remoteJid)
        console.log(`[OUT] ${remoteJid}: ${reply}`)
    } catch (error) {
        console.error(`[ERROR] Gagal membalas ${remoteJid}:`, error)
    }
}

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys')

    const sock = makeWASocket({
        auth: state
    })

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

    sock.ev.on('messages.upsert', (event) => {
        if (event.type !== 'notify') return
        for (const m of event.messages) {
            void handleIncomingMessage(sock, m)
        }
    })

    // Save credentials whenever they are updated
    sock.ev.on('creds.update', saveCreds)
}

connectToWhatsApp()