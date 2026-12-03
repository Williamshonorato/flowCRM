import { Router } from 'express'
import multer from 'multer'
import fs from 'fs/promises'
import path from 'path'
import { fileURLToPath } from 'url'
import { randomUUID, createHmac, timingSafeEqual } from 'crypto'
import { execFile } from 'child_process'
import { promisify } from 'util'
import prisma from '../lib/prisma.js'
import { extractName, extractEmail } from '../lib/whatsappParser.js'
import { requireAuth } from '../middleware/auth.js'
import { triggerFlows, resolveMenuReply } from '../lib/automationEngine.js'

const router = Router()

// ── Evolution API compartilhado ──────────────────────────────────────────────
// Um único Evolution API roda na nossa infra, hospedando uma "instância" (sessão
// de WhatsApp) por empresa. O cliente nunca vê URL/API key da Evolution — só
// escaneia o QR code do próprio número dele.
const EVOLUTION_API_URL = process.env.EVOLUTION_API_URL
const EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WA_UPLOAD_ROOT = path.join(__dirname, '../../public/uploads/whatsapp')

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 16 * 1024 * 1024 } })

function instanceNameFor(tenantId) {
  return `t_${tenantId}`
}

function evoHeaders() {
  return { 'Content-Type': 'application/json', apikey: EVOLUTION_API_KEY }
}

// ── Autenticação do webhook ──────────────────────────────────────────────────
// A URL do webhook é por empresa (/whatsapp/webhook/:tenantId) e o tenantId aparece em
// telas e logs, então "saber a URL" não pode ser o bastante pra forjar mensagens. Cada
// empresa tem um token próprio, derivado (HMAC) do JWT_SECRET — sem coluna nova no banco —
// que vai na query (?token=) da URL registrada na Evolution, ou no header x-whatsapp-token.
function webhookTokenFor(tenantId) {
  return createHmac('sha256', process.env.JWT_SECRET || '').update('whatsapp-webhook:' + tenantId).digest('hex')
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''))
  return x.length === y.length && timingSafeEqual(x, y)
}
function webhookBaseUrl(req) {
  return (process.env.APP_PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '')
}

// Só os dígitos de um telefone/jid ("55 (11) 9..." ou "5511...@s.whatsapp.net")
function digits(v) {
  return String(v || '').replace(/[^0-9]/g, '')
}

// É jid de grupo? (Baileys usa "<id>@g.us" pra grupo e "<numero>@s.whatsapp.net" pra pessoa)
function isGroupJid(jid) {
  return String(jid || '').endsWith('@g.us')
}

// Extensão a partir do mimetype, pra salvar a mídia com um nome plausível
const EXT_BY_MIME = {
  'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
  'audio/ogg': '.ogg', 'audio/oga': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/mp4': '.m4a',
  'audio/aac': '.aac', 'audio/wav': '.wav', 'audio/webm': '.webm', 'audio/x-m4a': '.m4a',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/3gpp': '.3gp', 'video/quicktime': '.mov',
  'application/pdf': '.pdf',
  // Daqui pra baixo o app.js sempre força download (fora do SAFE_UPLOAD_EXTS), nunca abre no domínio
  'application/msword': '.doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.oasis.opendocument.text': '.odt', 'application/vnd.oasis.opendocument.spreadsheet': '.ods',
  'application/rtf': '.rtf', 'text/plain': '.txt', 'text/csv': '.csv',
  'application/zip': '.zip', 'application/x-zip-compressed': '.zip', 'application/vnd.rar': '.rar', 'application/x-rar-compressed': '.rar',
}
const KNOWN_EXTS = new Set(Object.values(EXT_BY_MIME))
// Só extensões conhecidas e inofensivas. O mimetype de mídia RECEBIDA vem do remetente
// (qualquer pessoa que mande mensagem pro número da empresa) — derivar a extensão dele
// deixava alguém mandar "text/html" e o app servir um .html no nosso domínio (XSS).
export function extForMime(mime, name) {
  const base = String(mime || '').split(';')[0].trim().toLowerCase()
  if (EXT_BY_MIME[base]) return EXT_BY_MIME[base]
  // Alguns aparelhos mandam tudo como octet-stream: aí vale a extensão do nome, se for conhecida
  const ext = path.extname(String(name || '')).toLowerCase()
  return KNOWN_EXTS.has(ext) ? ext : '.bin'
}
// O multer lê o nome do arquivo como latin1; o navegador manda em UTF-8 ("OFÍCIO" virava "OFÃCIO",
// inclusive pra quem recebia no WhatsApp). Se não for UTF-8 válido, mantém como veio.
export function fixFileName(name) {
  if (!name || /[^\x00-\xff]/.test(name)) return name || null
  const fixed = Buffer.from(name, 'latin1').toString('utf8')
  return fixed.includes('\ufffd') ? name : fixed
}
function mediaKindForMime(mime) {
  const m = String(mime || '')
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('audio/')) return 'audio'
  if (m.startsWith('video/')) return 'video'
  return 'document'
}

// Grava um Buffer de mídia em disco (por tenant) e devolve a URL servível
async function saveMedia(tenantId, buffer, mime, name) {
  const dir = path.join(WA_UPLOAD_ROOT, tenantId)
  await fs.mkdir(dir, { recursive: true })
  const filename = randomUUID() + extForMime(mime, name)
  await fs.writeFile(path.join(dir, filename), buffer)
  if (filename.endsWith('.ogg')) {
    const mp3 = await oggToMp3(path.join(dir, filename))
    if (mp3) return `/app/uploads/whatsapp/${tenantId}/${path.basename(mp3)}`
  }
  return `/app/uploads/whatsapp/${tenantId}/${filename}`
}

// Áudio de voz do WhatsApp chega em OGG/Opus, que o Safari (até a versão 18.3, e o do
// sindicato é 17.6) não toca: o player aparecia mas não reproduzia nada. Converte pra MP3,
// que todo navegador toca; o .ogg original fica guardado do lado. Sem ffmpeg ou se a
// conversão falhar, devolve null e segue com o .ogg (toca no Chrome/Firefox).
const execFileP = promisify(execFile)
export async function oggToMp3(oggPath) {
  const mp3Path = oggPath.replace(/\.ogg$/i, '.mp3')
  try {
    await execFileP('ffmpeg', ['-y', '-loglevel', 'error', '-i', oggPath, '-vn', '-codec:a', 'libmp3lame', '-q:a', '5', mp3Path], { timeout: 60000 })
    await fs.access(mp3Path)
    return mp3Path
  } catch (err) {
    console.error('whatsapp: falha ao converter áudio para mp3', err.message)
    await fs.rm(mp3Path, { force: true }).catch(() => {})
    return null
  }
}

// Config da Evolution pro tenant: instância compartilhada por padrão, ou a
// Evolution própria do cliente se ele configurou apiUrl/apiKey manualmente antes.
function evoConfigFrom(integration, tenantId) {
  const config = integration?.config || {}
  return {
    apiUrl: (config.apiUrl || EVOLUTION_API_URL || '').replace(/\/$/, ''),
    apiKey: config.apiKey || EVOLUTION_API_KEY,
    instance: config.instance || instanceNameFor(tenantId),
  }
}

// ── Estado REAL da conexão ───────────────────────────────────────────────────
// O "connected" do banco só mudava ao conectar/desconectar pelo FlowCRM: se o celular caía de
// madrugada, todas as telas seguiam dizendo "conectado" e o bot ficava mudo sem ninguém saber.
// Aqui pergunta pra Evolution; se caiu, tenta reabrir a sessão salva (sem QR) antes de desistir.
async function evoState(evo) {
  try {
    const r = await fetch(`${evo.apiUrl}/instance/connectionState/${evo.instance}`, { headers: { apikey: evo.apiKey }, signal: AbortSignal.timeout(5000) })
    if (r.status === 404) return 'close'
    if (!r.ok) return 'unknown'
    const data = await r.json().catch(() => ({}))
    return data?.instance?.state || data?.state || 'unknown'
  } catch { return 'unknown' }
}
async function evoRestart(evo) {
  for (const method of ['POST', 'PUT']) {
    try {
      const r = await fetch(`${evo.apiUrl}/instance/restart/${evo.instance}`, { method, headers: { apikey: evo.apiKey }, signal: AbortSignal.timeout(8000) })
      if (r.ok) return true
    } catch {}
  }
  return false
}
const lastRestartTry = new Map() // tenantId -> timestamp (não martelar a Evolution)
// ── Sessão "travada": conectada mas o WhatsApp não entrega nada ─────────────────
// Aconteceu de verdade (sindicato, 10→11/11): estado "open", consultas funcionando, mas nenhuma
// mensagem chegou por 16h — só QR novo resolveu. Não dá pra saber pela Evolution; o sinal é o
// SILÊNCIO num número que normalmente recebe bastante. Durante o dia, 3h sem nada = travado.
const lastInboundSeen = new Map() // tenantId -> timestamp da última mensagem recebida (webhook)
const STALL_MS = 3 * 60 * 60 * 1000
async function lastInboundAt(tenantId) {
  const mem = lastInboundSeen.get(tenantId)
  if (mem) return mem
  const m = await prisma.message.findFirst({ where: { tenantId, direction: 'in' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }).catch(() => null)
  return m ? m.createdAt.getTime() : null
}
function localHour() {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Recife', hour: 'numeric', hour12: false }).format(new Date())) % 24
}
async function detectStall(tenantId) {
  const last = await lastInboundAt(tenantId)
  if (!last) return null
  const silentMs = Date.now() - last
  if (silentMs < STALL_MS) return null
  // Só vale pra número movimentado (≥ 30 mensagens recebidas nos últimos 7 dias)…
  const weekly = await prisma.message.count({ where: { tenantId, direction: 'in', createdAt: { gt: new Date(Date.now() - 7 * 86400000) } } }).catch(() => 0)
  if (weekly < 30) return null
  // …e conta só o silêncio em horário comercial (7h–22h de Recife): madrugada quieta é normal.
  // Ex.: última mensagem 19h, celular "mudo" a noite toda → avisa às 10h (3h de dia sem nada).
  if (silentMs < 24 * 3600000) {
    const h = localHour()
    if (h < 7 || h >= 22) return null
    const sinceSeven = (h - 7) * 3600000 + new Date().getMinutes() * 60000
    if (Math.min(silentMs, sinceSeven) < STALL_MS) return null
  }
  return { silentSinceMs: last, silentHours: Math.floor(silentMs / 3600000) }
}
// Conectado mas sem mensagens chegando = o WhatsApp não está avisando o FlowCRM (webhook apagado,
// desligado ou com endereço velho). Confere e corrige sozinho, no máx. a cada 10 min por empresa.
const WEBHOOK_EVENTS = ['MESSAGES_UPSERT', 'CALL']
const lastWebhookCheck = new Map()
let knownPublicBase = '' // endereço público visto numa requisição real (fallback sem APP_PUBLIC_URL)
async function ensureWebhook(evo, tenantId) {
  const base = (process.env.APP_PUBLIC_URL || knownPublicBase || '').replace(/\/$/, '')
  if (!base || Date.now() - (lastWebhookCheck.get(tenantId) || 0) < 600000) return
  lastWebhookCheck.set(tenantId, Date.now())
  try {
    const r = await fetch(`${evo.apiUrl}/webhook/find/${evo.instance}`, { headers: { apikey: evo.apiKey }, signal: AbortSignal.timeout(5000) })
    if (!r.ok) return
    const d = await r.json().catch(() => null)
    const w = d?.webhook || d || {}
    const url = typeof w.url === 'string' ? w.url : null
    const events = Array.isArray(w.events) ? w.events.map(e => String(e).toUpperCase().replace(/\./g, '_')) : null
    const ok = url && url.includes(`/whatsapp/webhook/${tenantId}`) && w.enabled !== false && (!events || !events.length || WEBHOOK_EVENTS.every(e => events.includes(e)))
    if (ok) return
    const cfg = { enabled: true, url: `${base}/whatsapp/webhook/${tenantId}?token=${webhookTokenFor(tenantId)}`, byEvents: false, base64: true, events: WEBHOOK_EVENTS }
    const set = await fetch(`${evo.apiUrl}/webhook/set/${evo.instance}`, { method: 'POST', headers: { apikey: evo.apiKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ webhook: cfg }), signal: AbortSignal.timeout(8000) })
    console.warn(`whatsapp: webhook estava ${url ? 'errado/desligado' : 'ausente'} — recadastrado (${set.ok ? 'ok' : 'falhou ' + set.status}) — tenant ${tenantId}`)
  } catch (err) { console.error('whatsapp ensureWebhook falhou', err.message) }
}
export async function syncWhatsappState(tenantId, { tryHeal = true } = {}) {
  const integration = await prisma.integration.findUnique({ where: { tenantId_type: { tenantId, type: 'whatsapp' } } }).catch(() => null)
  if (!integration) return { configured: false, state: 'none', connected: false }
  const evo = evoConfigFrom(integration, tenantId)
  if (!evo.apiUrl || !evo.apiKey) return { configured: true, state: 'unknown', connected: integration.status === 'connected' }
  let state = await evoState(evo)
  // Caiu mas era pra estar conectado: tenta reabrir a sessão salva (no máx. 1x a cada 3 min)
  if (state !== 'open' && state !== 'unknown' && integration.status === 'connected' && tryHeal && Date.now() - (lastRestartTry.get(tenantId) || 0) > 180000) {
    lastRestartTry.set(tenantId, Date.now())
    if (await evoRestart(evo)) {
      for (let i = 0; i < 4 && state !== 'open'; i++) { await new Promise(r => setTimeout(r, 2500)); state = await evoState(evo) }
      if (state === 'open') console.log(`whatsapp: reconectado automaticamente — tenant ${tenantId}`)
    }
  }
  if (state === 'open' && integration.status !== 'connected') {
    lastInboundSeen.set(tenantId, Date.now()) // acabou de (re)conectar: zera o relógio do silêncio
    await prisma.integration.update({ where: { id: integration.id }, data: { status: 'connected' } })
  } else if (state === 'close' && integration.status === 'connected') {
    // 'connecting' é transitório (a própria Evolution tentando voltar): só marca caído no 'close'
    await prisma.integration.update({ where: { id: integration.id }, data: { status: 'disconnected' } })
    console.warn(`whatsapp: conexão caiu e não voltou sozinha — tenant ${tenantId}`)
  }
  const connected = state === 'open' || (state === 'unknown' && integration.status === 'connected')
  let stalled = null
  if (state === 'open') {
    await ensureWebhook(evo, tenantId)
    stalled = await detectStall(tenantId)
    // Primeiro socorro automático: reinicia a sessão (1x por hora). Se continuar mudo, o aviso
    // pede o QR novo — que foi o que resolveu de verdade.
    if (stalled && tryHeal && Date.now() - (lastRestartTry.get(tenantId) || 0) > 3600000) {
      lastRestartTry.set(tenantId, Date.now())
      console.warn(`whatsapp: sessão conectada mas sem receber há ${stalled.silentHours}h — reiniciando — tenant ${tenantId}`)
      await evoRestart(evo)
    }
  }
  return { configured: true, state, connected, stalled: !!stalled, silentHours: stalled?.silentHours || 0 }
}
// Ronda periódica (app.js): confere quem está marcado como conectado.
export async function checkAllWhatsappConnections() {
  const list = await prisma.integration.findMany({ where: { type: 'whatsapp', status: 'connected' }, select: { tenantId: true } })
  for (const { tenantId } of list) await syncWhatsappState(tenantId).catch(() => {})
}

// Foto de perfil do WhatsApp de cada contato, pra Conversas mostrar a foto em vez das iniciais.
// A URL que o WhatsApp devolve expira depois de um tempo, então fica só num cache em memória (6h);
// quem não tem foto (ou deixou privada) volta null e a tela mantém as iniciais.
const avatarCache = new Map() // `${tenantId}:${telefone}` -> { url, at }
const AVATAR_TTL_MS = 6 * 60 * 60 * 1000
async function fetchAvatar(evo, phone) {
  try {
    const r = await fetch(`${evo.apiUrl}/chat/fetchProfilePictureUrl/${evo.instance}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(evo.apiKey ? { apikey: evo.apiKey } : {}) },
      body: JSON.stringify({ number: phone }),
      signal: AbortSignal.timeout(8000),
    })
    const data = await r.json().catch(() => ({}))
    const url = data?.profilePictureUrl || null
    return typeof url === 'string' && url.startsWith('https://') ? url : null
  } catch { return null }
}

// POST /whatsapp/avatars { contactIds: [...] } -> { [contactId]: url | null }
router.post('/avatars', requireAuth, async (req, res) => {
  const { tenantId } = req.user
  const ids = Array.isArray(req.body?.contactIds) ? req.body.contactIds.filter(id => typeof id === 'string').slice(0, 100) : []
  if (!ids.length) return res.json({})
  const integration = await prisma.integration.findUnique({ where: { tenantId_type: { tenantId, type: 'whatsapp' } } })
  const evo = evoConfigFrom(integration, tenantId)
  if (!integration || integration.status !== 'connected' || !evo.apiUrl) return res.json({})

  const contacts = await prisma.contact.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true, phone: true } })
  const out = {}
  await Promise.all(contacts.map(async (c) => {
    const phone = digits(c.phone || '')
    if (!phone) { out[c.id] = null; return }
    const key = `${tenantId}:${phone}`
    const hit = avatarCache.get(key)
    if (hit && Date.now() - hit.at < AVATAR_TTL_MS) { out[c.id] = hit.url; return }
    const url = await fetchAvatar(evo, phone)
    avatarCache.set(key, { url, at: Date.now() })
    out[c.id] = url
  }))
  res.json(out)
})

// GET /whatsapp/stats — status real da integração + total de mensagens capturadas do tenant
router.get('/stats', requireAuth, async (req, res) => {
  const { tenantId } = req.user
  knownPublicBase = webhookBaseUrl(req)
  const [live, messageCount] = await Promise.all([
    syncWhatsappState(tenantId),
    prisma.message.count({ where: { OR: [{ contact: { tenantId } }, { tenantId }] } }),
  ])
  res.json({ connected: live.connected, configured: live.configured, state: live.state, stalled: !!live.stalled, silentHours: live.silentHours || 0, messageCount })
})

// O campo raw (payload completo da Evolution) NÃO vai pra tela: com webhook base64 ele trazia o
// arquivo inteiro de documentos/vídeos (até 10 MB por mensagem) e cada clique/atualização da
// conversa baixava tudo de novo — a tela de Conversas travava. A tela só precisa do id da
// mensagem no WhatsApp (pra editar/apagar); mensagens antigas sem whatsappMessageId pegam o id
// de dentro do raw direto no banco, sem trazer o resto.
async function withKeyIds(messages) {
  const missing = messages.filter(m => m.direction === 'out' && !m.whatsappMessageId).map(m => m.id)
  if (!missing.length) return messages
  const rows = await prisma.$queryRaw`SELECT id, raw->'key'->>'id' AS kid FROM "Message" WHERE id = ANY(${missing})`
  const kid = Object.fromEntries(rows.filter(r => r.kid).map(r => [r.id, r.kid]))
  return messages.map(m => (kid[m.id] ? { ...m, whatsappMessageId: kid[m.id] } : m))
}

// Tira o base64 da mídia antes de guardar o payload: o arquivo já fica salvo em mediaUrl,
// e o base64 duplicado deixava cada mensagem com vários MB no banco.
function slimRaw(m) {
  if (!m || typeof m !== 'object') return m
  const { base64, mediaBase64, ...rest } = m
  if (rest.message && typeof rest.message === 'object' && 'base64' in rest.message) {
    const { base64: _b, ...msg } = rest.message
    rest.message = msg
  }
  return rest
}

// GET /whatsapp/conversations — inbox: um item por chat (pessoa OU grupo), com a
// última mensagem e a contagem de não-lidas.
router.get('/conversations', requireAuth, async (req, res) => {
  const { tenantId } = req.user

  // ── Conversas diretas (1 contato) ──────────────────────────────────────────
  const contacts = await prisma.contact.findMany({
    where: { tenantId, messages: { some: { channel: 'whatsapp', isGroup: false } } },
    select: {
      id: true, name: true, phone: true, botPaused: true,
      messages: { where: { channel: 'whatsapp', isGroup: false }, orderBy: { createdAt: 'desc' }, take: 1, omit: { raw: true } },
    },
  })

  const directUnread = await prisma.message.groupBy({
    by: ['contactId'],
    where: { contact: { tenantId }, channel: 'whatsapp', isGroup: false, direction: 'in', readAt: null },
    _count: true,
  })
  const directUnreadMap = Object.fromEntries(directUnread.map(u => [u.contactId, u._count]))

  const direct = contacts.map(c => ({
    type: 'direct',
    contactId: c.id,
    chatJid: c.messages[0]?.chatJid || (c.phone ? `${digits(c.phone)}@s.whatsapp.net` : null),
    name: c.name || c.phone,
    phone: c.phone,
    isGroup: false,
    lastMessage: c.messages[0] || null,
    unreadCount: directUnreadMap[c.id] || 0,
    botPaused: c.botPaused,
  }))

  // ── Conversas de grupo (chatJid @g.us, sem contato) ────────────────────────
  const groupJids = await prisma.message.groupBy({
    by: ['chatJid'],
    where: { tenantId, channel: 'whatsapp', isGroup: true },
    _max: { createdAt: true },
  })

  const groups = await Promise.all(groupJids.filter(g => g.chatJid).map(async (g) => {
    const [last, unreadCount] = await Promise.all([
      prisma.message.findFirst({ where: { tenantId, chatJid: g.chatJid }, orderBy: { createdAt: 'desc' }, omit: { raw: true } }),
      prisma.message.count({ where: { tenantId, chatJid: g.chatJid, direction: 'in', readAt: null } }),
    ])
    return {
      type: 'group',
      contactId: null,
      chatJid: g.chatJid,
      name: last?.chatName || 'Grupo',
      phone: null,
      isGroup: true,
      lastMessage: last,
      unreadCount,
    }
  }))

  const conversations = [...direct, ...groups]
    .sort((a, b) => new Date(b.lastMessage?.createdAt || 0) - new Date(a.lastMessage?.createdAt || 0))

  res.json(conversations)
})

// GET /whatsapp/conversations/:contactId/messages — thread de uma conversa DIRETA
router.get('/conversations/:contactId/messages', requireAuth, async (req, res) => {
  const { tenantId } = req.user
  const contact = await prisma.contact.findFirst({ where: { id: req.params.contactId, tenantId } })
  if (!contact) return res.status(404).json({ error: 'Contato não encontrado.' })

  const messages = await withKeyIds(await prisma.message.findMany({
    where: { contactId: contact.id, channel: 'whatsapp', isGroup: false },
    orderBy: { createdAt: 'asc' },
    omit: { raw: true },
  }))

  await prisma.message.updateMany({
    where: { contactId: contact.id, channel: 'whatsapp', direction: 'in', readAt: null },
    data: { readAt: new Date() },
  })

  res.json({
    type: 'direct',
    contact: { id: contact.id, name: contact.name || contact.phone, phone: contact.phone, botPaused: contact.botPaused },
    messages,
  })
})

// GET /whatsapp/groups/:jid/messages — thread de um GRUPO (jid vem url-encoded)
router.get('/groups/:jid/messages', requireAuth, async (req, res) => {
  const { tenantId } = req.user
  const jid = decodeURIComponent(req.params.jid)
  if (!isGroupJid(jid)) return res.status(400).json({ error: 'Jid de grupo inválido.' })

  const messages = await withKeyIds(await prisma.message.findMany({
    where: { tenantId, chatJid: jid, channel: 'whatsapp' },
    orderBy: { createdAt: 'asc' },
    omit: { raw: true },
  }))
  if (!messages.length) return res.status(404).json({ error: 'Grupo não encontrado.' })

  await prisma.message.updateMany({
    where: { tenantId, chatJid: jid, direction: 'in', readAt: null },
    data: { readAt: new Date() },
  })

  // Participantes = quem já apareceu enviando mensagem no grupo
  const seen = new Map()
  for (const m of messages) {
    if (m.direction === 'in' && m.senderPhone && !seen.has(m.senderPhone)) {
      seen.set(m.senderPhone, m.senderName || m.senderPhone)
    }
  }
  const participants = [...seen].map(([phone, name]) => ({ phone, name }))
  const name = [...messages].reverse().find(m => m.chatName)?.chatName || 'Grupo'

  res.json({ type: 'group', group: { jid, name, participants }, messages })
})

// POST /whatsapp/connect — cria (se ainda não existir) a instância dessa empresa no
// Evolution API compartilhado e devolve o QR code pra ela escanear. Pode ser chamado
// de novo a qualquer momento pra pegar um QR mais recente (o anterior expira sozinho).
router.post('/connect', requireAuth, async (req, res) => {
  const { tenantId } = req.user
  const { phone } = req.body || {}

  if (!EVOLUTION_API_URL || !EVOLUTION_API_KEY) {
    return res.status(500).json({ error: 'Integração de WhatsApp não configurada no servidor. Fale com o suporte.' })
  }

  const instance = instanceNameFor(tenantId)
  const previous = await prisma.integration.findUnique({ where: { tenantId_type: { tenantId, type: 'whatsapp' } } })
  // NUNCA usar req.protocol/req.get('host') aqui — o Evolution API roda num container
  // Docker separado; "127.0.0.1" do ponto de vista dele não chega no nosso app (já
  // vimos esse exato bug antes com o redirect do Google OAuth). Precisa ser a URL
  // pública de verdade, que o container alcança pela internet.
  const webhookUrl = `${webhookBaseUrl(req)}/whatsapp/webhook/${tenantId}?token=${webhookTokenFor(tenantId)}`
  const webhookCfg = { url: webhookUrl, byEvents: false, base64: true, events: WEBHOOK_EVENTS }

  // Tenta criar a instância — se já existir, a Evolution retorna erro, que a gente
  // ignora de propósito: o /instance/connect logo abaixo funciona igual pra uma
  // instância nova ou já existente, então só a criação falhando não deve travar o fluxo.
  let webhookRegistered = false
  try {
    const createRes = await fetch(`${EVOLUTION_API_URL}/instance/create`, {
      method: 'POST',
      headers: evoHeaders(),
      body: JSON.stringify({ instanceName: instance, qrcode: true, integration: 'WHATSAPP-BAILEYS', webhook: webhookCfg }),
    })
    webhookRegistered = createRes.ok
  } catch (err) {
    console.error('whatsapp connect: falha ao criar instância (pode já existir)', err.message)
  }
  // Instância que já existia foi criada com a URL ANTIGA (sem token): atualiza o webhook dela.
  if (!webhookRegistered) {
    try {
      const setRes = await fetch(`${EVOLUTION_API_URL}/webhook/set/${instance}`, {
        method: 'POST',
        headers: evoHeaders(),
        body: JSON.stringify({ webhook: { enabled: true, ...webhookCfg } }),
      })
      webhookRegistered = setRes.ok
    } catch (err) {
      console.error('whatsapp connect: falha ao atualizar webhook da instância', err.message)
    }
  }

  let qrData
  try {
    const qrRes = await fetch(`${EVOLUTION_API_URL}/instance/connect/${instance}`, { headers: evoHeaders() })
    qrData = await qrRes.json()
    if (!qrRes.ok) throw new Error(qrData?.message || 'Evolution API recusou a conexão.')
  } catch (err) {
    return res.status(502).json({ error: 'Não foi possível gerar o QR code agora. Tente de novo em alguns segundos.', detail: err.message })
  }

  await prisma.integration.upsert({
    where: { tenantId_type: { tenantId, type: 'whatsapp' } },
    create: { tenantId, type: 'whatsapp', status: 'connecting', config: { instance, phone: phone || null, provider: 'evolution', webhookSecured: webhookRegistered } },
    update: { status: 'connecting', config: { instance, phone: phone || null, provider: 'evolution', webhookSecured: webhookRegistered || !!previous?.config?.webhookSecured } },
  })

  res.json({ qrcode: qrData?.base64 || null, pairingCode: qrData?.pairingCode || null })
})

// GET /whatsapp/webhook-url — a URL que a Evolution deve chamar. Com o token só pra admin
// (quem vê o token consegue forjar mensagens); os demais recebem a URL sem ele.
router.get('/webhook-url', requireAuth, (req, res) => {
  const { tenantId, role } = req.user
  const base = `${webhookBaseUrl(req)}/whatsapp/webhook/${tenantId}`
  res.json({ url: role === 'admin' ? `${base}?token=${webhookTokenFor(tenantId)}` : base })
})

// GET /whatsapp/status — o frontend consulta em loop enquanto espera o escaneamento;
// assim que o WhatsApp conectar de verdade, marca a integração como "connected".
router.get('/status', requireAuth, async (req, res) => {
  const { tenantId } = req.user
  if (!EVOLUTION_API_URL || !EVOLUTION_API_KEY) return res.json({ status: 'unknown' })

  const instance = instanceNameFor(tenantId)
  try {
    const r = await fetch(`${EVOLUTION_API_URL}/instance/connectionState/${instance}`, { headers: evoHeaders() })
    const data = await r.json()
    const state = data?.instance?.state || 'close' // 'open' | 'connecting' | 'close'

    if (state === 'open') {
      const prev = await prisma.integration.findUnique({ where: { tenantId_type: { tenantId, type: 'whatsapp' } }, select: { status: true } })
      if (prev?.status !== 'connected') lastInboundSeen.set(tenantId, Date.now())
      await prisma.integration.updateMany({ where: { tenantId, type: 'whatsapp' }, data: { status: 'connected' } })
    } else if (state === 'close') {
      // O celular foi desvinculado (ou a instância sumiu): sem isto o CRM seguia dizendo "conectado"
      // e disparos/respostas falhavam sem explicação. 'connecting' (esperando o QR) fica como está.
      await prisma.integration.updateMany({ where: { tenantId, type: 'whatsapp', status: 'connected' }, data: { status: 'disconnected' } })
    }
    res.json({ status: state })
  } catch (err) {
    res.json({ status: 'unknown' })
  }
})

// POST /whatsapp/disconnect — encerra a sessão do WhatsApp DE VERDADE (desvincula o
// celular em "Aparelhos conectados") e marca a integração como desconectada. Sem isso,
// "Desconectar" só mudava o status no nosso banco e o celular seguia linkado à Evolution.
router.post('/disconnect', requireAuth, async (req, res) => {
  const { tenantId } = req.user
  const instance = instanceNameFor(tenantId)

  if (EVOLUTION_API_URL && EVOLUTION_API_KEY) {
    try {
      await fetch(`${EVOLUTION_API_URL}/instance/logout/${instance}`, { method: 'DELETE', headers: evoHeaders() })
    } catch (err) {
      console.error('whatsapp disconnect: falha no logout da Evolution', err.message)
    }
  }

  await prisma.integration.updateMany({
    where: { tenantId, type: 'whatsapp' },
    data: { status: 'disconnected', config: {} },
  })

  res.json({ ok: true })
})

// Resolve o alvo do envio a partir de { contactId } ou { chatJid }.
// Devolve { number, contact, isGroup, chatJid } — `number` é o que vai no campo
// "number" da Evolution (aceita tanto telefone quanto jid completo).
async function resolveSendTarget({ tenantId, contactId, chatJid, phone }) {
  if (chatJid && isGroupJid(chatJid)) {
    return { number: chatJid, contact: null, isGroup: true, chatJid }
  }
  let contact = null
  if (contactId) {
    contact = await prisma.contact.findFirst({ where: { id: contactId, tenantId } })
    if (!contact) return { error: 'Contato não encontrado.' }
  }
  const toPhone = digits(contact?.phone || phone || (chatJid ? chatJid.split('@')[0] : ''))
  if (!toPhone) return { error: 'Telefone do destinatário não informado.' }
  return { number: toPhone, contact, isGroup: false, chatJid: chatJid || `${toPhone}@s.whatsapp.net` }
}

// POST /whatsapp/send — mensagem de TEXTO de saída (pessoa ou grupo)
router.post('/send', requireAuth, async (req, res) => {
  const { tenantId, userId } = req.user
  const { contactId, phone, chatJid, message } = req.body
  if (!message || !message.trim()) return res.status(400).json({ error: 'Mensagem obrigatória.' })

  const target = await resolveSendTarget({ tenantId, contactId, chatJid, phone })
  if (target.error) return res.status(target.error === 'Contato não encontrado.' ? 404 : 400).json({ error: target.error })

  const integration = await prisma.integration.findUnique({ where: { tenantId_type: { tenantId, type: 'whatsapp' } } })
  const { apiUrl, apiKey, instance } = evoConfigFrom(integration, tenantId)
  if (!integration || integration.status !== 'connected' || !apiUrl || !instance) {
    return res.status(400).json({ error: 'WhatsApp não conectado. Conecte o número em Integrações.' })
  }

  let evoData
  try {
    const evoRes = await fetch(`${apiUrl}/message/sendText/${instance}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { apikey: apiKey } : {}) },
      body: JSON.stringify({ number: target.number, text: message }),
    })
    evoData = await evoRes.json().catch(() => ({}))
    if (!evoRes.ok) {
      return res.status(502).json({ error: evoData?.response?.message || evoData?.error || 'A Evolution API recusou o envio.', detail: evoData })
    }
  } catch (err) {
    return res.status(502).json({ error: 'Não foi possível conectar na Evolution API. Confira a URL configurada.', detail: err.message })
  }

  // Nesse ponto a mensagem JÁ foi enviada — se salvar o registro falhar, não podemos
  // reportar erro pro usuário, senão ele reenvia achando que falhou.
  let saved
  try {
    saved = await prisma.message.create({
      data: {
        contactId: target.contact?.id || null,
        tenantId,
        from: 'me',
        to: target.number,
        body: message,
        direction: 'out',
        chatJid: target.chatJid,
        isGroup: target.isGroup,
        whatsappMessageId: evoData?.key?.id || null,
        raw: evoData,
      },
    })
  } catch (err) {
    console.error('whatsapp send: falha ao salvar registro (mensagem já foi enviada)', err.message)
    saved = { contactId: target.contact?.id || null, to: target.number, body: message, direction: 'out', warning: 'Mensagem enviada, mas houve um erro ao salvar o registro no histórico.' }
  }

  if (target.contact) {
    await prisma.activity.create({ data: { tenantId, userId, contactId: target.contact.id, type: 'whatsapp', content: `WhatsApp enviado: "${message.slice(0, 80)}"` } }).catch(() => {})
  }

  res.status(201).json(saved)
})

// POST /whatsapp/conversations/:contactId/bot — liga/desliga o bot SÓ pra essa pessoa.
// Desligando, encerra também o menu/fluxo que estiver em andamento com ela, senão a próxima
// resposta dela ainda cairia no menu antigo (ou uma espera agendada mandaria mensagem).
router.post('/conversations/:contactId/bot', requireAuth, async (req, res) => {
  const { tenantId, userId } = req.user
  const paused = !!req.body?.paused
  const contact = await prisma.contact.findFirst({ where: { id: req.params.contactId, tenantId } })
  if (!contact) return res.status(404).json({ error: 'Contato não encontrado.' })

  await prisma.contact.update({ where: { id: contact.id }, data: { botPaused: paused } })
  let stopped = 0
  if (paused) {
    const runs = await prisma.automationFlowRun.findMany({
      where: { tenantId, contactId: contact.id, status: { in: ['running', 'waiting', 'waiting_reply'] } },
      select: { id: true, log: true },
    })
    for (const r of runs) {
      const log = [...(Array.isArray(r.log) ? r.log : []), { stepId: null, type: 'bot_paused', at: new Date().toISOString(), result: { skipped: 'bot desligado nesta conversa' } }]
      await prisma.automationFlowRun.update({ where: { id: r.id }, data: { status: 'completed', finishedAt: new Date(), log } })
      stopped += 1
    }
  }
  await prisma.activity.create({ data: { tenantId, userId, contactId: contact.id, type: 'note', content: paused ? 'Bot desligado nesta conversa.' : 'Bot ligado de novo nesta conversa.' } }).catch(() => {})
  res.json({ contactId: contact.id, botPaused: paused, stoppedRuns: stopped })
})

// ── Editar / apagar mensagem enviada ────────────────────────────────────────
// O WhatsApp só deixa editar TEXTO até 15 min depois do envio, e apagar "para todos" até
// ~2 dias depois. Passado o prazo, o celular do cliente simplesmente ignora o pedido — então
// a gente barra antes, pra não mostrar "apagada" aqui enquanto lá continua aparecendo.
const EDIT_WINDOW_MS = 15 * 60 * 1000
const DELETE_WINDOW_MS = 48 * 60 * 60 * 1000

// Acha a mensagem ENVIADA por nós (só dá pra mexer nas próprias) e monta a chave que a
// Evolution precisa. A chave vem da resposta do envio (raw.key) — o remoteJid ali pode ser
// @lid e precisa ir exatamente igual, senão a Evolution recusa a edição.
async function ownSentMessage(tenantId, id) {
  const msg = await prisma.message.findFirst({ where: { id, tenantId, channel: 'whatsapp', direction: 'out' } })
  if (!msg) return { status: 404, error: 'Mensagem não encontrada.' }
  if (msg.deletedAt) return { status: 400, error: 'Essa mensagem já foi apagada.' }
  const rawKey = msg.raw && typeof msg.raw === 'object' ? msg.raw.key : null
  const keyId = rawKey?.id || msg.whatsappMessageId
  const remoteJid = rawKey?.remoteJid || msg.chatJid
  if (!keyId || !remoteJid) return { status: 400, error: 'Essa mensagem não tem a identificação do WhatsApp (envio antigo) — não dá pra alterar.' }
  return { msg, key: { id: keyId, remoteJid, fromMe: true } }
}

async function evoForTenant(tenantId) {
  const integration = await prisma.integration.findUnique({ where: { tenantId_type: { tenantId, type: 'whatsapp' } } })
  const evo = evoConfigFrom(integration, tenantId)
  if (!integration || integration.status !== 'connected' || !evo.apiUrl || !evo.instance) return null
  return evo
}

function evoError(data, fallback) {
  const m = data?.response?.message
  return (Array.isArray(m) ? m.join(' ') : m) || data?.error || fallback
}

// PATCH /whatsapp/messages/:id — edita o texto de uma mensagem enviada (até 15 min)
router.patch('/messages/:id', requireAuth, async (req, res) => {
  const { tenantId } = req.user
  const text = String(req.body?.text || '').trim()
  if (!text) return res.status(400).json({ error: 'Escreva o novo texto da mensagem.' })

  const found = await ownSentMessage(tenantId, req.params.id)
  if (found.error) return res.status(found.status).json({ error: found.error })
  const { msg, key } = found
  if (msg.mediaType) return res.status(400).json({ error: 'O WhatsApp só permite editar mensagens de texto. Fotos, áudios e arquivos só podem ser apagados.' })
  if (Date.now() - new Date(msg.createdAt).getTime() > EDIT_WINDOW_MS) {
    return res.status(400).json({ error: 'O WhatsApp só permite editar até 15 minutos depois do envio. Você ainda pode apagar a mensagem e enviar de novo.' })
  }
  if (text === msg.body) return res.json(msg)

  const evo = await evoForTenant(tenantId)
  if (!evo) return res.status(400).json({ error: 'WhatsApp não conectado. Conecte o número em Integrações.' })
  try {
    const r = await fetch(`${evo.apiUrl}/chat/updateMessage/${evo.instance}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(evo.apiKey ? { apikey: evo.apiKey } : {}) },
      body: JSON.stringify({ number: key.remoteJid, text, key }),
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) return res.status(502).json({ error: 'O WhatsApp não aceitou a edição: ' + evoError(data, 'erro desconhecido.'), detail: data })
  } catch (err) {
    return res.status(502).json({ error: 'Não foi possível falar com o WhatsApp agora. Tente de novo.', detail: err.message })
  }

  const updated = await prisma.message.update({ where: { id: msg.id }, data: { body: text, editedAt: new Date() } })
  res.json(updated)
})

// DELETE /whatsapp/messages/:id — apaga "para todos" uma mensagem enviada (até ~2 dias)
router.delete('/messages/:id', requireAuth, async (req, res) => {
  const { tenantId } = req.user
  const found = await ownSentMessage(tenantId, req.params.id)
  if (found.error) return res.status(found.status).json({ error: found.error })
  const { msg, key } = found
  if (Date.now() - new Date(msg.createdAt).getTime() > DELETE_WINDOW_MS) {
    return res.status(400).json({ error: 'O WhatsApp só permite apagar para todos até 2 dias depois do envio.' })
  }

  const evo = await evoForTenant(tenantId)
  if (!evo) return res.status(400).json({ error: 'WhatsApp não conectado. Conecte o número em Integrações.' })
  try {
    const r = await fetch(`${evo.apiUrl}/chat/deleteMessageForEveryone/${evo.instance}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', ...(evo.apiKey ? { apikey: evo.apiKey } : {}) },
      body: JSON.stringify(key),
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) return res.status(502).json({ error: 'O WhatsApp não aceitou apagar: ' + evoError(data, 'erro desconhecido.'), detail: data })
  } catch (err) {
    return res.status(502).json({ error: 'Não foi possível falar com o WhatsApp agora. Tente de novo.', detail: err.message })
  }

  const updated = await prisma.message.update({ where: { id: msg.id }, data: { deletedAt: new Date() } })
  res.json(updated)
})

// POST /whatsapp/send-media — envia imagem / áudio / vídeo / documento (multipart, campo "file").
// Body: contactId OU chatJid, opcional caption. Áudio vira nota de voz (PTT).
router.post('/send-media', requireAuth, upload.single('file'), async (req, res) => {
  const { tenantId, userId } = req.user
  const { contactId, phone, chatJid, caption } = req.body
  if (!req.file) return res.status(400).json({ error: 'Nenhum arquivo enviado.' })

  const target = await resolveSendTarget({ tenantId, contactId, chatJid, phone })
  if (target.error) return res.status(target.error === 'Contato não encontrado.' ? 404 : 400).json({ error: target.error })

  const integration = await prisma.integration.findUnique({ where: { tenantId_type: { tenantId, type: 'whatsapp' } } })
  const { apiUrl, apiKey, instance } = evoConfigFrom(integration, tenantId)
  if (!integration || integration.status !== 'connected' || !apiUrl || !instance) {
    return res.status(400).json({ error: 'WhatsApp não conectado. Conecte o número em Integrações.' })
  }

  const mime = req.file.mimetype || 'application/octet-stream'
  const kind = mediaKindForMime(mime)
  const fileName = fixFileName(req.file.originalname)
  const base64 = req.file.buffer.toString('base64')
  const evoAuth = { 'Content-Type': 'application/json', ...(apiKey ? { apikey: apiKey } : {}) }

  let evoData
  try {
    let evoRes
    if (kind === 'audio') {
      evoRes = await fetch(`${apiUrl}/message/sendWhatsAppAudio/${instance}`, {
        method: 'POST', headers: evoAuth,
        body: JSON.stringify({ number: target.number, audio: base64 }),
      })
    } else {
      evoRes = await fetch(`${apiUrl}/message/sendMedia/${instance}`, {
        method: 'POST', headers: evoAuth,
        body: JSON.stringify({
          number: target.number,
          mediatype: kind, // image | video | document
          mimetype: mime,
          media: base64,
          fileName: fileName || `arquivo${extForMime(mime)}`,
          caption: caption || undefined,
        }),
      })
    }
    evoData = await evoRes.json().catch(() => ({}))
    if (!evoRes.ok) {
      return res.status(502).json({ error: evoData?.response?.message || evoData?.error || 'A Evolution API recusou o envio da mídia.', detail: evoData })
    }
  } catch (err) {
    return res.status(502).json({ error: 'Não foi possível enviar a mídia pela Evolution API.', detail: err.message })
  }

  let mediaUrl = null
  try { mediaUrl = await saveMedia(tenantId, req.file.buffer, mime, fileName) } catch (err) {
    console.error('whatsapp send-media: falha ao salvar cópia local (já foi enviado)', err.message)
  }

  const labels = { image: '[imagem]', audio: '[áudio]', video: '[vídeo]', document: '[documento]' }
  let saved
  try {
    saved = await prisma.message.create({
      data: {
        contactId: target.contact?.id || null,
        tenantId,
        from: 'me',
        to: target.number,
        body: caption || labels[kind] || '[mídia]',
        direction: 'out',
        chatJid: target.chatJid,
        isGroup: target.isGroup,
        mediaType: kind,
        mediaUrl,
        mediaName: kind === 'document' ? fileName : null,
        whatsappMessageId: evoData?.key?.id || null,
        raw: evoData,
      },
    })
  } catch (err) {
    console.error('whatsapp send-media: falha ao salvar registro (mídia já foi enviada)', err.message)
    saved = { contactId: target.contact?.id || null, to: target.number, body: labels[kind], direction: 'out', mediaType: kind, mediaUrl, warning: 'Mídia enviada, mas houve um erro ao salvar o registro.' }
  }

  if (target.contact) {
    await prisma.activity.create({ data: { tenantId, userId, contactId: target.contact.id, type: 'whatsapp', content: `WhatsApp enviado: ${labels[kind] || '[mídia]'}` } }).catch(() => {})
  }

  res.status(201).json(saved)
})

// ── Webhook (Evolution → nós) ────────────────────────────────────────────────

// Puxa o texto de uma mensagem, seja qual for o formato que a Evolution mandar
function getMessageText(message) {
  if (!message) return ''
  if (typeof message === 'string') return message
  if (message.body) return message.body
  if (message.text) return typeof message.text === 'string' ? message.text : message.text?.body || ''
  if (message.message) {
    const msg = message.message
    if (typeof msg === 'string') return msg
    if (msg.conversation) return msg.conversation
    if (msg.extendedTextMessage?.text) return msg.extendedTextMessage.text
    if (msg.imageMessage?.caption) return msg.imageMessage.caption
    if (msg.videoMessage?.caption) return msg.videoMessage.caption
    if (msg.documentMessage?.caption) return msg.documentMessage.caption
    if (msg.buttonsResponseMessage?.selectedDisplayText) return msg.buttonsResponseMessage.selectedDisplayText
    if (msg.listResponseMessage?.title) return msg.listResponseMessage.title
  }
  if (message.content?.text) return message.content.text
  if (message.text?.body) return message.text.body
  if (message?.text?.caption) return message.text.caption
  return ''
}

// Contato compartilhado (cartão do WhatsApp): vem como vCard, sem texto nenhum — a conversa
// mostrava um balão vazio. Devolve "Nome\ntelefone" por contato, separados por linha em branco,
// ou '' se a mensagem não for um contato.
export function sharedContactText(m) {
  const msg = m?.message || {}
  const cards = msg.contactMessage ? [msg.contactMessage] : msg.contactsArrayMessage?.contacts || []
  return cards.map((c) => {
    const vcard = String(c?.vcard || '')
    const name = String(c?.displayName || vcard.match(/^FN[^:\r\n]*:(.+)$/im)?.[1] || 'Contato').replace(/\s+/g, ' ').trim()
    const phones = new Map()
    for (const [, tel] of vcard.matchAll(/^(?:[\w-]+\.)?TEL[^:\r\n]*:(.+)$/gim)) phones.set(digits(tel), tel.trim())
    return [name, ...phones.values()].join('\n')
  }).join('\n\n')
}

// Detecta mídia na mensagem recebida e devolve { kind, mimetype, node } ou null
function detectIncomingMedia(m) {
  const msg = m?.message || {}
  const map = [
    ['imageMessage', 'image'],
    ['audioMessage', 'audio'],
    ['videoMessage', 'video'],
    ['documentMessage', 'document'],
    ['documentWithCaptionMessage', 'document'],
    ['stickerMessage', 'sticker'],
  ]
  for (const [key, kind] of map) {
    const node = key === 'documentWithCaptionMessage' ? msg[key]?.message?.documentMessage : msg[key]
    if (node) return { kind, mimetype: node.mimetype || '', node }
  }
  return null
}

// Baixa a mídia recebida: usa o base64 que a Evolution já manda (webhook base64:true)
// e, se não vier, pede pra Evolution converter com getBase64FromMediaMessage.
async function fetchIncomingMediaBuffer(m, evo) {
  const inline = m?.message?.base64 || m?.base64 || m?.mediaBase64
  if (inline) { try { return Buffer.from(inline, 'base64') } catch {} }
  if (!evo?.apiUrl) return null
  try {
    const r = await fetch(`${evo.apiUrl}/chat/getBase64FromMediaMessage/${evo.instance}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(evo.apiKey ? { apikey: evo.apiKey } : {}) },
      body: JSON.stringify({ message: { key: m.key }, convertToMp4: false }),
    })
    const data = await r.json().catch(() => ({}))
    if (data?.base64) return Buffer.from(data.base64, 'base64')
  } catch (err) {
    console.error('whatsapp webhook: falha ao baixar mídia', err.message)
  }
  return null
}

// Assunto do grupo — cacheado em memória pra não bater na Evolution a cada mensagem
// Acha o contato comparando só os dígitos do telefone. Contato importado de
// planilha ou cadastrado manualmente pode ter o telefone formatado
// ("(41) 96543-2109"), enquanto o WhatsApp manda só dígitos ("41965432109") —
// comparar string exata perdia esses contatos e criava um duplicado a cada
// mensagem nova de alguém que já existia no CRM.
async function findContactByPhone(tenantId, phoneDigits) {
  if (!phoneDigits) return null
  const rows = await prisma.$queryRaw`
    SELECT id FROM "Contact"
    WHERE "tenantId" = ${tenantId} AND regexp_replace(phone, '[^0-9]', '', 'g') = ${phoneDigits}
    LIMIT 1
  `
  if (!rows.length) return null
  return prisma.contact.findUnique({ where: { id: rows[0].id } })
}

// E-mail citado no texto de uma mensagem só vira o e-mail do contato se nenhum outro contato
// da empresa já usa ele — o unique [tenantId, email] faria o create/update estourar e a
// mensagem inteira (e o webhook, com 500) se perderiam por causa de um detalhe do texto.
async function freeEmail(tenantId, email) {
  if (!email) return null
  const taken = await prisma.contact.findFirst({ where: { tenantId, email }, select: { id: true } })
  return taken ? null : email
}

// Palavra-chave (cadastrada em Pipeline → 🔑 Palavras-chave / Configurações) que
// bate com a mensagem, se houver. Sem nenhuma cadastrada devolve null — não cria
// negócio sozinho até a empresa configurar pelo menos uma.
async function matchDealKeyword(tenantId, body) {
  if (!body) return null
  const keywords = await prisma.dealKeyword.findMany({ where: { tenantId }, select: { keyword: true } })
  if (!keywords.length) return null
  const lc = body.toLowerCase()
  const hit = keywords.find(k => lc.includes(k.keyword))
  return hit ? hit.keyword : null
}

const groupNameCache = new Map() // jid -> { name, at }
async function resolveGroupName(jid, evo) {
  const hit = groupNameCache.get(jid)
  if (hit && Date.now() - hit.at < 3600_000) return hit.name
  let name = null
  if (evo?.apiUrl) {
    try {
      const r = await fetch(`${evo.apiUrl}/group/findGroupInfos/${evo.instance}?groupJid=${encodeURIComponent(jid)}`, {
        headers: { ...(evo.apiKey ? { apikey: evo.apiKey } : {}) },
      })
      const data = await r.json().catch(() => ({}))
      name = data?.subject || data?.groupMetadata?.subject || null
    } catch { /* silencioso */ }
  }
  groupNameCache.set(jid, { name, at: Date.now() })
  return name
}

// Mensagem que a equipe mandou direto pelo celular (ou WhatsApp Web).
async function saveOwnPhoneMessage(tenantId, m, evo, ownJid) {
  const remoteJid = m.key?.remoteJid || ''
  const whatsappId = m.key?.id
  const group = isGroupJid(remoteJid)
  if (!whatsappId || (!group && !remoteJid.endsWith('@s.whatsapp.net'))) return false // status, canais, LID sem telefone
  const phone = digits(remoteJid.split('@')[0].split(':')[0])
  if (!group && phone === digits(String(ownJid || '').split('@')[0].split(':')[0])) return false // conversa consigo mesmo

  const sharedContact = sharedContactText(m)
  const media = detectIncomingMedia(m)
  const body = getMessageText(m) || sharedContact || (media ? `[${media.kind}]` : '')
  if (!body) return false // reação, edição etc.

  const receivedAt = Date.now()
  const sentAt = Number(m.messageTimestamp) * 1000
  const createdAt = new Date(sentAt && Math.abs(receivedAt - sentAt) > 60000 ? sentAt : receivedAt)
  // Se por acaso for o eco de um envio do próprio FlowCRM, dá tempo dele gravar o registro antes
  await new Promise(r => setTimeout(r, 3000))
  if (await prisma.message.findFirst({ where: { tenantId, whatsappMessageId: whatsappId }, select: { id: true } })) return false

  let mediaUrl = null
  const mediaName = media?.node.fileName || null
  if (media) {
    const buf = await fetchIncomingMediaBuffer(m, evo)
    if (buf) { try { mediaUrl = await saveMedia(tenantId, buf, media.mimetype || 'application/octet-stream', mediaName) } catch {} }
  }
  let contact = null
  if (!group) {
    // pushName aqui é o nome da PRÓPRIA empresa: contato novo fica sem nome até a pessoa responder
    contact = await findContactByPhone(tenantId, phone) || await prisma.contact.create({ data: { tenantId, name: '', phone } })
  }
  await prisma.message.create({
    data: {
      contactId: contact?.id || null,
      tenantId,
      from: 'celular',
      to: phone,
      body,
      direction: 'out',
      chatJid: remoteJid,
      isGroup: group,
      chatName: group ? await resolveGroupName(remoteJid, evo) : null,
      mediaType: sharedContact ? 'contact' : media?.kind || null,
      mediaUrl,
      mediaName,
      whatsappMessageId: whatsappId,
      raw: slimRaw(m),
      createdAt,
    },
  })
  return true
}

// ── LIGAÇÕES ─────────────────────────────────────────────────────────────────
// Ligações tocando agora, só em memória (duram segundos): tenantId -> Map(callId -> dados).
// As telas ficam com um GET /whatsapp/calls pendurado, que responde na hora em que algo muda.
const CALL_MAX_MS = 60000
const activeCalls = new Map()
const callWaiters = new Map()
const callsOf = (tenantId) => [...(activeCalls.get(tenantId)?.values() || [])]
const callsKey = (calls) => calls.map(c => `${c.id}:${c.resolved ? 1 : 0}`).join(',')
function notifyCalls(tenantId) {
  const waiters = callWaiters.get(tenantId)
  callWaiters.delete(tenantId)
  waiters?.forEach(fn => fn())
}
function endCall(tenantId, id) {
  const calls = activeCalls.get(tenantId)
  if (!calls?.delete(id)) return
  if (!calls.size) activeCalls.delete(tenantId)
  notifyCalls(tenantId)
}

// A ligação costuma vir com o código interno do WhatsApp (LID) no lugar do telefone; as
// mensagens já trocadas com a pessoa, guardadas na Evolution, têm os dois.
async function phoneFromCall(data, evo) {
  const jids = [data.from, data.chatId].filter(Boolean).map(j => String(j).replace(/:\d+@/, '@'))
  const pn = jids.find(j => j.endsWith('@s.whatsapp.net'))
  if (pn) return digits(pn)
  const lid = jids.find(j => j.endsWith('@lid'))
  if (!lid || !evo?.apiUrl) return null
  const r = await fetch(`${evo.apiUrl}/chat/findMessages/${evo.instance}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(evo.apiKey ? { apikey: evo.apiKey } : {}) },
    body: JSON.stringify({ where: { key: { remoteJid: lid } }, page: 1, offset: 1 }),
    signal: AbortSignal.timeout(5000),
  })
  const d = await r.json().catch(() => null)
  const alt = d?.messages?.records?.[0]?.key?.remoteJidAlt
  return alt?.endsWith('@s.whatsapp.net') ? digits(alt) : null
}

async function handleCallEvent(tenantId, data, evo) {
  if (!data?.id) return
  if (['accept', 'reject', 'timeout', 'terminate'].includes(data.status)) return endCall(tenantId, data.id)
  if (data.status !== 'offer' || data.offline) return
  if (data.date && Date.now() - new Date(data.date).getTime() > CALL_MAX_MS) return // atrasada: já parou de tocar
  if (activeCalls.get(tenantId)?.has(data.id)) return
  const call = { id: data.id, name: null, phone: null, contactId: null, isVideo: !!data.isVideo, isGroup: !!data.isGroup, resolved: false }
  if (!activeCalls.has(tenantId)) activeCalls.set(tenantId, new Map())
  activeCalls.get(tenantId).set(call.id, call)
  setTimeout(() => endCall(tenantId, call.id), CALL_MAX_MS).unref()
  notifyCalls(tenantId) // avisa já; o nome chega em seguida
  const phone = await phoneFromCall(data, evo).catch(() => null)
  if (!phone) return
  const contact = await findContactByPhone(tenantId, phone)
  Object.assign(call, { phone, name: contact?.name || null, contactId: contact?.id || null, resolved: true })
  notifyCalls(tenantId)
}

// GET /whatsapp/calls?key=... — responde quando a lista de ligações difere da que a tela já
// conhece (key), ou em 20s sem novidade.
router.get('/calls', requireAuth, async (req, res) => {
  const { tenantId } = req.user
  const known = String(req.query.key || '')
  const reply = () => { const calls = callsOf(tenantId); res.json({ key: callsKey(calls), calls }) }
  if (callsKey(callsOf(tenantId)) !== known) return reply()
  if (!callWaiters.has(tenantId)) callWaiters.set(tenantId, new Set())
  const done = () => { clearTimeout(timer); reply() }
  const timer = setTimeout(() => { callWaiters.get(tenantId)?.delete(done); reply() }, 20000)
  callWaiters.get(tenantId).add(done)
  res.on('close', () => { clearTimeout(timer); callWaiters.get(tenantId)?.delete(done) })
})

// Webhook para receber mensagens do WhatsApp — uma URL por empresa.
router.post('/webhook/:tenantId', async (req, res) => {
  const tenant = await prisma.tenant.findUnique({ where: { id: req.params.tenantId } })
  if (!tenant) return res.status(404).json({ error: 'Empresa não encontrada.' })

  if (!tenant.active) return res.json({ ok: true, ignored: 'empresa suspensa' })

  const integration = await prisma.integration.findUnique({ where: { tenantId_type: { tenantId: tenant.id, type: 'whatsapp' } } }).catch(() => null)

  // Credencial válida: o token DESSA empresa (query ou header) ou o token global do .env.
  // Exigida quando: WHATSAPP_TOKEN/WHATSAPP_WEBHOOK_STRICT estão no .env, ou a empresa já
  // registrou a URL com token na Evolution (config.webhookSecured, marcado no /connect).
  // Instâncias antigas, criadas com a URL sem token, seguem aceitas (com aviso no log) até
  // reconectarem — exigir token delas já faria todo WhatsApp parar de chegar num deploy.
  const provided = req.query.token || req.headers['x-whatsapp-token']
  const globalToken = process.env.WHATSAPP_TOKEN
  const valid = safeEqual(provided, webhookTokenFor(tenant.id)) || (!!globalToken && safeEqual(req.headers['x-whatsapp-token'], globalToken))
  const required = !!globalToken || process.env.WHATSAPP_WEBHOOK_STRICT === '1' || !!integration?.config?.webhookSecured
  if (!valid) {
    if (required) return res.status(401).json({ error: 'Token inválido.' })
    console.warn(`whatsapp webhook sem token aceito (modo legado) — tenant ${tenant.id}; reconecte o WhatsApp pra proteger`)
  }

  const eventType = req.body?.event
  if (eventType === 'call') {
    res.json({ ok: true })
    handleCallEvent(tenant.id, req.body.data, evoConfigFrom(integration, tenant.id)).catch(err => console.error('whatsapp: falha ao tratar ligação', err.message))
    return
  }
  if (eventType && eventType !== 'messages.upsert') {
    return res.json({ ok: true, ignored: eventType })
  }

  const evo = evoConfigFrom(integration, tenant.id)

  try {
    const payload = req.body || {}
    const messages = Array.isArray(payload.messages)
      ? payload.messages
      : payload.data && (payload.data.key || payload.data.message)
      ? [payload.data]
      : payload.message
      ? [payload.message]
      : [payload]

    let processed = 0

    for (const m of messages) {
      // Escrita pela própria empresa fora do FlowCRM (celular / WhatsApp Web): só registra na
      // conversa — não passa pelo bot nem pelas palavras-chave.
      if (m.key?.fromMe) {
        if (await saveOwnPhoneMessage(tenant.id, m, evo, req.body?.sender)) processed += 1
        continue
      }
      lastInboundSeen.set(tenant.id, Date.now()) // prova de vida: o WhatsApp está entregando

      const remoteJid = m.from || m.key?.remoteJid || m.chatId || ''
      const group = isGroupJid(remoteJid)
      // Em grupo, quem enviou é `participant`; em conversa direta é o próprio remoteJid
      const senderJid = group ? (m.key?.participant || m.participant || '') : remoteJid
      const senderPhone = digits(senderJid)
      const pushName = m.pushName || null
      const body = getMessageText(m)
      const whatsappId = m.id || m.messageId || m.key?.id || null
      const to = m.to || m.recipient || ''

      if (!senderPhone) continue // sem remetente identificável, ignora

      // idempotência: não processa a mesma mensagem duas vezes
      if (whatsappId) {
        const existing = await prisma.message.findFirst({ where: { tenantId: tenant.id, whatsappMessageId: whatsappId } }).catch(() => null)
        if (existing) { processed += 1; continue }
      }

      // Mídia (se houver)
      let mediaType = null, mediaUrl = null, mediaName = null
      const media = detectIncomingMedia(m)
      if (media) {
        mediaType = media.kind
        mediaName = media.node.fileName || null
        const buf = await fetchIncomingMediaBuffer(m, evo)
        if (buf) { try { mediaUrl = await saveMedia(tenant.id, buf, media.mimetype || 'application/octet-stream', mediaName) } catch {} }
      }

      // Só pra exibir na conversa: o bot e a extração de nome/e-mail seguem usando `body`, senão
      // o nome do contato compartilhado viraria resposta de menu ou o nome de quem mandou.
      const sharedContact = sharedContactText(m)
      if (sharedContact) mediaType = 'contact'
      const savedBody = body || sharedContact || (mediaType ? `[${mediaType}]` : '')

      // ── GRUPO: não cria contato, guarda a conversa por chatJid ───────────────
      if (group) {
        const chatName = await resolveGroupName(remoteJid, evo)
        await prisma.message.create({
          data: {
            contactId: null,
            tenantId: tenant.id,
            from: senderJid,
            to,
            body: savedBody,
            direction: 'in',
            chatJid: remoteJid,
            isGroup: true,
            chatName,
            senderPhone,
            senderName: pushName,
            mediaType,
            mediaUrl,
            mediaName,
            whatsappMessageId: whatsappId,
            raw: slimRaw(m),
          },
        })
        processed += 1
        continue
      }

      // ── DIRETO: acha ou cria contato pelo telefone, dentro da empresa ────────
      let contact = await findContactByPhone(tenant.id, senderPhone)
      if (!contact) {
        const name = pushName || extractName(body) || ''
        // O telefone do contato é SEMPRE o número de quem mandou. Antes pegava qualquer
        // sequência de 8-15 dígitos do texto ("meu pedido é 12345678") e a pessoa virava um
        // contato com telefone errado — a mensagem seguinte não casava e criava outro.
        contact = await prisma.contact.create({ data: { tenantId: tenant.id, name, phone: senderPhone, email: await freeEmail(tenant.id, extractEmail(body)) } })
      } else {
        const name = pushName || extractName(body)
        const email = contact.email ? null : await freeEmail(tenant.id, extractEmail(body))
        const updates = {}
        if (name && !contact.name) updates.name = name
        if (email && !contact.email) updates.email = email
        if (Object.keys(updates).length) {
          contact = await prisma.contact.update({ where: { id: contact.id }, data: updates })
        }
      }

      await prisma.message.create({
        data: {
          contactId: contact.id,
          tenantId: tenant.id,
          from: remoteJid,
          to,
          body: savedBody,
          direction: 'in',
          chatJid: remoteJid,
          isGroup: false,
          mediaType,
          mediaUrl,
          mediaName,
          whatsappMessageId: whatsappId,
          raw: slimRaw(m),
        },
      })

      // Automações com gatilho "mensagem recebida no WhatsApp" — a não ser que o bot esteja
      // desligado pra essa pessoa (chave na conversa): aí a equipe conversa normal, sem o robô.
      const consumedByMenu = contact.botPaused ? true : await resolveMenuReply(tenant.id, contact.id, body)
      if (!consumedByMenu) {
        triggerFlows(tenant.id, 'whatsapp_message_received', { contactId: contact.id, messageBody: body })
      }

      // Cria negócio automático SÓ quando a mensagem bate com uma palavra-chave
      // cadastrada pela empresa (Pipeline → 🔑 Palavras-chave). Sem nenhuma
      // cadastrada, não cria nada sozinho — antes era um regex fixo ("quero",
      // "preço"...) que confundia mensagem de grupo/propaganda com interesse de
      // verdade e enchia o "Novo" de negócio-lixo.
      const matchedKeyword = await matchDealKeyword(tenant.id, body)
      if (matchedKeyword) {
        // Não cria de novo se esse contato já tem um negócio em aberto — sem isso,
        // cada mensagem nova da mesma pessoa virava um negócio a mais.
        const hasOpenDeal = await prisma.deal.findFirst({ where: { tenantId: tenant.id, contactId: contact.id, closedAt: null } })
        if (!hasOpenDeal) {
          let stage = await prisma.stage.findFirst({ where: { tenantId: tenant.id }, orderBy: { order: 'asc' } })
          if (!stage) {
            stage = await prisma.stage.create({ data: { tenantId: tenant.id, name: 'Novo', color: '#64748b', order: 0 } })
          }
          await prisma.deal.create({
            data: { tenantId: tenant.id, contactId: contact.id, stageId: stage.id, title: `Oportunidade - ${body.slice(0, 60)}`, value: 0 },
          })
          await prisma.task.create({
            data: { tenantId: tenant.id, userId: null, contactId: contact.id, title: `Seguir com ${contact.name || senderPhone} — mencionou "${matchedKeyword}"` },
          })
        }
      }

      processed += 1
    }

    res.json({ ok: true, processed })
  } catch (err) {
    console.error('whatsapp webhook error', err)
    res.status(500).json({ error: 'Erro interno', detail: err.message })
  }
})

export default router
