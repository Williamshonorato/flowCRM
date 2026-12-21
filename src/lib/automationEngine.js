import fs from 'fs/promises'
import path from 'path'
import { fileURLToPath } from 'url'
import prisma from './prisma.js'
import { sendGmailMessage } from './gmailSender.js'
import { assertPublicUrl } from './ssrf.js'

// Usado no pixel de rastreio dos e-mails das automações: precisa ser a URL PÚBLICA (o
// destinatário abre o e-mail na internet) — com localhost o pixel nunca carregava.
const APP_ORIGIN = (process.env.APP_PUBLIC_URL || `http://localhost:${process.env.PORT || 3333}`).replace(/\/$/, '')
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const UPLOADS_DIR = path.join(__dirname, '../../public/uploads')
const MIME_BY_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' }

const MENU_TTL_MS = 24 * 60 * 60 * 1000 // quanto tempo um menu espera a resposta da pessoa
// Bot sem palavra-chave ("qualquer mensagem"): terminou o fluxo, a próxima mensagem abre o menu de
// novo — MENOS quando tem gente da equipe na conversa: um atendente respondeu pelo FlowCRM depois
// que o fluxo acabou, ou o fluxo terminou passando pra um humano (criou tarefa / escalou). Aí o bot
// fica quieto por esse prazo pra não interromper o atendimento. "menu" sempre traz o menu.
const HUMAN_QUIET_MS = 2 * 60 * 60 * 1000
// Os dois prazos acima podem ser ajustados por fluxo (tela do fluxo → "Tempo de espera"):
// triggerConfig.menuTimeoutMin e triggerConfig.humanTimeoutMin, em minutos.
function flowMs(flow, key, fallback) {
  const min = Number(flow?.triggerConfig?.[key])
  return Number.isFinite(min) && min >= 1 && min <= 7 * 24 * 60 ? min * 60000 : fallback
}
const MENU_RESTART_WORDS = ['menu', 'inicio', 'início']
// Normaliza o que a pessoa digitou: minúsculas, sem acento e sem pontuação/símbolos soltos
// ("Menu!", "menu\\", "Início." viram "menu"/"inicio").
function normalizeReply(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
}
const RESTART_SET = new Set(['menu', 'inicio', 'menu inicial', 'menu principal', 'voltar ao menu', 'voltar ao inicio', 'voltar menu', 'comecar', 'recomecar'])
const isRestartWord = (text) => RESTART_SET.has(normalizeReply(text))
// Saudação no meio de um menu = a pessoa voltou e quer começar de novo, não é "resposta errada".
const GREETINGS = ['oi', 'oie', 'oii', 'ola', 'opa', 'bom dia', 'boa tarde', 'boa noite', 'hello', 'hi']
const isGreeting = (text) => { const n = normalizeReply(text); return !!n && n.length <= 25 && GREETINGS.some(g => n === g || n.startsWith(g + ' ')) }
const BACK_TO_MENU_HINT = '💡 Para voltar ao menu inicial, é só digitar *menu*.'
// Em submenu, "0" ou "voltar" sobe pro menu de cima (a linha "0. Voltar" entra sozinha no texto).
const MENU_BACK_WORDS = ['0', 'voltar']
const MENU_BACK_LABEL = '⬅️ Voltar ao menu anterior'

// Acha o menu "pai" de um submenu dentro da árvore do fluxo: devolve a lista de passos onde ele
// está e a posição dele, ou null se o menu já é de primeiro nível (ou não existe mais no fluxo).
function findParentMenu(steps, targetId, parent = null) {
  for (let i = 0; i < (steps || []).length; i++) {
    const s = steps[i]
    if (s.id === targetId) return parent
    if (s.type === 'menu') {
      for (const opt of s.config?.options || []) {
        const hit = findParentMenu(opt.steps, targetId, { list: steps, index: i })
        if (hit !== undefined) return hit
      }
    }
  }
  return undefined
}

// Acha um passo pelo id em qualquer nível da árvore (menus dentro de opções).
function findStepById(steps, id) {
  for (const s of steps || []) {
    if (s.id === id) return s
    if (s.type === 'menu') for (const o of s.config?.options || []) {
      const hit = findStepById(o.steps, id)
      if (hit) return hit
    }
  }
  return null
}

function parent0(flowSteps, menuStep) { return !!findParentMenu(flowSteps, menuStep.id) }

// Aviso temporário (recesso, feriado): config.away = { message, from, until } com datas ISO.
// Fora do prazo devolve '' e a mensagem normal do passo volta sozinha.
export function activeAwayMessage(config, now = Date.now()) {
  const away = config?.away
  const from = Date.parse(away?.from), until = Date.parse(away?.until)
  if (!(now >= from && now < until)) return ''
  return String(away.message || '').trim()
}

// Executa um passo do fluxo. Cada tipo sabe seu próprio formato de "config" —
// isso é o que permite passos e opções ilimitados sem mexer no schema.
async function executeStep(step, ctx) {
  const { tenantId, userId, contact, deal } = ctx

  switch (step.type) {
    case 'wait': {
      const amount = Number(step.config?.amount) || 1
      const unit = step.config?.unit || 'days'
      const ms = { minutes: 60000, hours: 3600000, days: 86400000 }[unit] || 86400000
      return { wait: amount * ms }
    }

    case 'create_task': {
      if (!contact) return { skipped: 'sem contato' }
      const dueDays = Number(step.config?.dueInDays) || 0
      // Mensagem opcional pra pessoa ("Aguarde, um atendente já vai falar com você") antes da tarefa.
      // Com aviso de recesso configurado e dentro do prazo, ele entra no lugar dela (a tarefa é criada igual).
      const notice = activeAwayMessage(step.config) || String(step.config?.message || '').trim()
      if (notice) await sendWhatsappText(tenantId, contact, notice).catch(() => {})
      await prisma.task.create({
        data: {
          tenantId, userId: null, contactId: contact.id,
          title: step.config?.title || 'Tarefa da automação',
          type: step.config?.taskType || 'follow',
          priority: step.config?.priority || 'mid',
          dueDate: new Date(Date.now() + dueDays * 86400000),
        },
      })
      return { done: true }
    }

    case 'change_stage': {
      if (!deal || !step.config?.stageId) return { skipped: 'sem negócio ou estágio' }
      // O estágio precisa ser desta empresa, e "Fechado" fecha o negócio igual ao Kanban
      // (closedAt) — antes a automação movia pra Fechado e o negócio seguia "em aberto".
      const stage = await prisma.stage.findFirst({ where: { id: step.config.stageId, tenantId } })
      if (!stage) return { skipped: 'estágio não encontrado' }
      if (stage.id === deal.stageId) return { skipped: 'negócio já está nesse estágio' }
      const closedAt = stage.name === 'Fechado' ? (deal.closedAt || new Date()) : null
      await prisma.deal.update({ where: { id: deal.id }, data: { stageId: stage.id, closedAt } })
      await prisma.activity.create({ data: { tenantId, userId: null, dealId: deal.id, contactId: deal.contactId, type: 'stage_change', content: `Negócio movido para "${stage.name}" por uma automação.` } })
      return { done: true }
    }

    case 'set_temperature': {
      if (!contact || !step.config?.temperature) return { skipped: 'sem contato' }
      await prisma.contact.update({ where: { id: contact.id }, data: { temperature: step.config.temperature } })
      return { done: true }
    }

    case 'notify_team': {
      if (!contact) return { skipped: 'sem contato' }
      await prisma.activity.create({
        data: { tenantId, userId: null, contactId: contact.id, type: 'note', content: step.config?.message || 'Automação: verificar contato' },
      })
      return { done: true }
    }

    case 'send_email': {
      if (!contact?.email) return { skipped: 'contato sem e-mail' }
      try {
        await sendGmailMessage({ tenantId, userId, contact, subject: step.config?.subject || '', body: step.config?.body || '', origin: APP_ORIGIN })
        return { done: true }
      } catch (err) {
        return { skipped: err.message }
      }
    }

    case 'send_whatsapp': {
      if (!contact?.phone) return { skipped: 'contato sem telefone' }
      const sent = step.config?.imagePath
        ? await sendWhatsappMedia(tenantId, contact, step.config.imagePath, step.config?.message || '')
        : await sendWhatsappText(tenantId, contact, step.config?.message || '')
      return sent.ok ? { done: true } : { skipped: sent.error }
    }

    // Manda a pergunta com as opções numeradas e pausa a execução esperando a resposta —
    // é o que dá "memória de conversa" ao bot (a próxima mensagem da pessoa não vira um
    // gatilho novo, vira resposta desse menu).
    case 'menu': {
      if (!contact?.phone) return { skipped: 'contato sem telefone' }
      const options = Array.isArray(step.config?.options) ? step.config.options : []
      if (!options.length) return { skipped: 'menu sem opções configuradas' }
      const text = formatMenuMessage(step.config?.message || '', options, ctx.isSubmenu?.(step))
      const sent = await sendWhatsappText(tenantId, contact, text)
      if (!sent.ok) return { skipped: sent.error }
      return { menu: true }
    }

    case 'webhook': {
      if (!step.config?.url) return { skipped: 'sem URL' }
      try {
        await assertPublicUrl(step.config.url)
        await fetch(step.config.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event: 'automation.step', contact, deal }),
          redirect: 'error',                     // redirect também poderia apontar pra rede interna
          signal: AbortSignal.timeout(10000),    // sem timeout um destino lento travava a automação
        })
        return { done: true }
      } catch (err) {
        return { skipped: err.message }
      }
    }

    case 'condition': {
      const value = resolveField(step.config?.field, ctx)
      const target = step.config?.value
      const pass = compare(value, step.config?.operator, target)
      if (!pass && step.config?.onFalse === 'stop') return { stop: true }
      return { done: true, conditionPassed: pass }
    }

    default:
      return { skipped: `tipo de passo desconhecido: ${step.type}` }
  }
}

// Envia texto puro pelo WhatsApp da empresa — usado pelo passo send_whatsapp e pelo menu.
// apiUrl/apiKey vêm da Evolution compartilhada (env vars) por padrão — só usa os do
// config salvo se o tenant tiver uma Evolution própria configurada manualmente (legado).
async function getWhatsappConfig(tenantId) {
  const integration = await prisma.integration.findUnique({ where: { tenantId_type: { tenantId, type: 'whatsapp' } } })
  const config = integration?.config || {}
  const apiUrl = config.apiUrl || process.env.EVOLUTION_API_URL
  const apiKey = config.apiKey || process.env.EVOLUTION_API_KEY
  const instance = config.instance || `t_${tenantId}`
  if (!integration || integration.status !== 'connected' || !apiUrl || !instance) return null
  return { ...config, apiUrl, apiKey, instance }
}

async function sendWhatsappText(tenantId, contact, message) {
  const config = await getWhatsappConfig(tenantId)
  if (!config) return { ok: false, error: 'WhatsApp não conectado' }
  const toPhone = contact.phone.replace(/[^0-9]/g, '')
  try {
    const evoRes = await fetch(`${config.apiUrl.replace(/\/$/, '')}/message/sendText/${config.instance}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(config.apiKey ? { apikey: config.apiKey } : {}) },
      body: JSON.stringify({ number: toPhone, text: message }),
    })
    const data = await evoRes.json().catch(() => ({}))
    if (!evoRes.ok) return { ok: false, error: 'Evolution recusou o envio' }
    await prisma.message.create({
      data: { contactId: contact.id, tenantId, from: 'me', to: toPhone, body: message, channel: 'whatsapp', direction: 'out', chatJid: `${toPhone}@s.whatsapp.net`, isGroup: false, whatsappMessageId: data?.key?.id || null, raw: data },
    }).catch(() => {})
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

// Manda uma imagem enviada pela pessoa no assistente/editor — a imagem fica salva em disco
// (public/uploads/automation-images) e é lida e mandada em base64 pra Evolution API, então
// não depende da Evolution (que roda em outro container) conseguir alcançar nosso localhost.
async function sendWhatsappMedia(tenantId, contact, imagePath, caption) {
  const config = await getWhatsappConfig(tenantId)
  if (!config) return { ok: false, error: 'WhatsApp não conectado' }
  const toPhone = contact.phone.replace(/[^0-9]/g, '')

  let base64, mimetype
  try {
    const absPath = path.join(UPLOADS_DIR, imagePath)
    if (!absPath.startsWith(UPLOADS_DIR + path.sep)) return { ok: false, error: 'Caminho de imagem inválido' }
    const buf = await fs.readFile(absPath)
    base64 = buf.toString('base64')
    mimetype = MIME_BY_EXT[path.extname(imagePath).toLowerCase()] || 'image/jpeg'
  } catch {
    return { ok: false, error: 'Imagem não encontrada' }
  }

  try {
    const evoRes = await fetch(`${config.apiUrl.replace(/\/$/, '')}/message/sendMedia/${config.instance}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(config.apiKey ? { apikey: config.apiKey } : {}) },
      body: JSON.stringify({ number: toPhone, mediatype: 'image', mimetype, media: base64, caption, fileName: path.basename(imagePath) }),
    })
    const data = await evoRes.json().catch(() => ({}))
    if (!evoRes.ok) return { ok: false, error: 'Evolution recusou o envio' }
    await prisma.message.create({
      data: { contactId: contact.id, tenantId, from: 'me', to: toPhone, body: caption || '[imagem]', channel: 'whatsapp', direction: 'out', chatJid: `${toPhone}@s.whatsapp.net`, isGroup: false, mediaType: 'image', whatsappMessageId: data?.key?.id || null, raw: data },
    }).catch(() => {})
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

function formatMenuMessage(message, options, isSubmenu = false) {
  const list = options.map((o, i) => `${i + 1}. ${o.label}`).join('\n')
  return `${message}\n\n${list}${isSubmenu ? `\n0. ${MENU_BACK_LABEL}` : ''}`
}

// Casa a resposta da pessoa com uma das opções do menu: por palavra-chave configurada,
// ou pela posição numérica ("2" bate com a segunda opção), sempre sem diferenciar maiúsculas.
function matchMenuOption(options, reply) {
  const normalized = String(reply || '').trim().toLowerCase()
  // palavra-chave vazia ('' ou só espaços) NÃO conta: "".includes → sempre true e a 1ª opção casava com qualquer resposta
  const keywordsOf = (o) => (o.keywords || []).map(k => String(k).trim().toLowerCase()).filter(Boolean)
  const byKeyword = options.find(o => keywordsOf(o).some(k => normalized === k || normalized.includes(k)))
  if (byKeyword) return byKeyword
  const asNumber = parseInt(normalized, 10)
  if (!isNaN(asNumber) && options[asNumber - 1]) return options[asNumber - 1]
  return null
}

// Tira o contato do fluxo automático e passa pra um humano — usado quando a pessoa erra
// o menu demais vezes seguidas, pra nunca deixar a pessoa presa num loop de "não entendi".
async function handoffToHuman(tenantId, contact, runId, log, logType, logResult) {
  log.push({ stepId: null, type: logType, at: new Date().toISOString(), result: logResult })
  if (contact) {
    await sendWhatsappText(tenantId, contact, `Entendido! Um atendente da nossa equipe vai continuar por aqui. 🙋\n\n${BACK_TO_MENU_HINT}`)
    await prisma.task.create({
      data: {
        tenantId, userId: null, contactId: contact.id,
        title: `Atendimento humano solicitado — ${contact.name || contact.phone}`,
        type: 'follow', priority: 'high', dueDate: new Date(),
      },
    }).catch(() => {})
  }
  await prisma.automationFlowRun.update({ where: { id: runId }, data: { status: 'completed', log, finishedAt: new Date() } })
}

function resolveField(field, ctx) {
  const { contact, deal } = ctx
  switch (field) {
    case 'temperature': return contact?.temperature
    case 'origin': return contact?.origin
    case 'dealValue': return deal ? Number(deal.value) : null
    case 'daysSinceCreated': return contact ? Math.floor((Date.now() - new Date(contact.createdAt)) / 86400000) : null
    default: return null
  }
}

function compare(value, operator, target) {
  switch (operator) {
    case 'equals': return String(value) === String(target)
    case 'not_equals': return String(value) !== String(target)
    case 'greater_than': return Number(value) > Number(target)
    case 'less_than': return Number(value) < Number(target)
    case 'contains': return String(value || '').toLowerCase().includes(String(target || '').toLowerCase())
    default: return true
  }
}

// Avança uma execução a partir do stepIndex atual até encontrar um wait, um menu, terminar ou falhar.
// currentSteps é a lista "ativa" no momento — no começo é flow.steps; ao escolher uma opção de
// menu, currentSteps vira a lista de passos daquela opção (permite submenus sem limite de nível).
export async function advanceRun(runId) {
  const run = await prisma.automationFlowRun.findUnique({ where: { id: runId }, include: { flow: true } })
  if (!run || run.status === 'completed' || run.status === 'failed') return

  // Empresa suspensa não executa automação (não manda WhatsApp/e-mail em nome dela)
  const tenant = await prisma.tenant.findUnique({ where: { id: run.tenantId }, select: { active: true } })
  if (!tenant?.active) {
    const log = [...(Array.isArray(run.log) ? run.log : []), { stepId: null, type: 'tenant_suspended', at: new Date().toISOString(), result: { skipped: 'empresa suspensa' } }]
    await prisma.automationFlowRun.update({ where: { id: runId }, data: { status: 'failed', log, finishedAt: new Date() } })
    return
  }

  const steps = Array.isArray(run.currentSteps) ? run.currentSteps : (Array.isArray(run.flow.steps) ? run.flow.steps : [])
  const contact = run.contactId ? await prisma.contact.findUnique({ where: { id: run.contactId } }) : null
  const deal = run.dealId ? await prisma.deal.findUnique({ where: { id: run.dealId } }) : null
  const ctx = { tenantId: run.tenantId, userId: null, contact, deal }

  let i = run.stepIndex
  const log = Array.isArray(run.log) ? [...run.log] : []

  while (i < steps.length) {
    const step = steps[i]
    let result
    try {
      result = await executeStep(step, { ...ctx, isSubmenu: (st) => !!findParentMenu(run.flow.steps, st.id) })
    } catch (err) {
      result = { skipped: err.message }
    }
    log.push({ stepId: step.id, type: step.type, at: new Date().toISOString(), result })

    if (result?.stop) {
      await prisma.automationFlowRun.update({ where: { id: runId }, data: { status: 'completed', stepIndex: i + 1, currentSteps: steps, log, finishedAt: new Date() } })
      return
    }
    if (result?.wait) {
      await prisma.automationFlowRun.update({
        where: { id: runId },
        data: { status: 'waiting', stepIndex: i + 1, currentSteps: steps, resumeAt: new Date(Date.now() + result.wait), log },
      })
      return
    }
    if (result?.menu) {
      await prisma.automationFlowRun.update({
        where: { id: runId },
        data: { status: 'waiting_reply', stepIndex: i, currentSteps: steps, log },
      })
      return
    }
    i++
  }

  await prisma.automationFlowRun.update({ where: { id: runId }, data: { status: 'completed', stepIndex: i, currentSteps: steps, log, finishedAt: new Date() } })
}

export async function startFlowRun(flow, { contactId, dealId }) {
  const run = await prisma.automationFlowRun.create({
    data: { tenantId: flow.tenantId, flowId: flow.id, contactId: contactId || null, dealId: dealId || null, status: 'running', stepIndex: 0, currentSteps: flow.steps, log: [] },
  })
  advanceRun(run.id).catch(err => console.error('automation run failed', err))
  return run
}

// Se a pessoa está no meio de um menu, trata a mensagem como resposta em vez de gatilho novo.
// Retorna true se consumiu a mensagem (o chamador não deve avaliar outros gatilhos nesse caso).
export async function resolveMenuReply(tenantId, contactId, messageBody) {
  const run = await prisma.automationFlowRun.findFirst({
    where: { tenantId, contactId, status: 'waiting_reply' },
    orderBy: { startedAt: 'desc' },
    include: { flow: true },
  })
  if (!run) return false

  // O menu espera resposta por no máximo MENU_TTL_MS. Antes ficava esperando pra sempre: semanas
  // depois, qualquer "oi" da pessoa virava "resposta inválida" do menu antigo (e, depois de 2
  // erros, escalava pra um atendente) em vez de disparar os fluxos normais.
  const lastLog = Array.isArray(run.log) && run.log.length ? run.log[run.log.length - 1] : null
  const lastAt = new Date(lastLog?.at || run.startedAt).getTime()
  if (Date.now() - lastAt > flowMs(run.flow, 'menuTimeoutMin', MENU_TTL_MS)) {
    const log = [...(Array.isArray(run.log) ? run.log : []), { stepId: null, type: 'menu_expired', at: new Date().toISOString(), result: { skipped: 'sem resposta a tempo' } }]
    await prisma.automationFlowRun.update({ where: { id: run.id }, data: { status: 'completed', log, finishedAt: new Date() } })
    return false
  }

  const steps = Array.isArray(run.currentSteps) ? run.currentSteps : []
  const snapStep = steps[run.stepIndex]
  if (!snapStep || snapStep.type !== 'menu') return false
  // Usa a versão SALVA AGORA do menu (não a cópia de quando a conversa começou): assim uma
  // correção no fluxo (texto, emoji, opção nova) vale na hora, até pra quem está no meio do menu.
  const freshMenu = findStepById(Array.isArray(run.flow.steps) ? run.flow.steps : [], snapStep.id)
  const menuStep = freshMenu && freshMenu.type === 'menu' ? freshMenu : snapStep

  const options = Array.isArray(menuStep.config?.options) ? menuStep.config.options : []
  const reply = String(messageBody || '').trim().toLowerCase()
  const flowSteps = Array.isArray(run.flow.steps) ? run.flow.steps : []

  // "menu" em qualquer ponto: recomeça o fluxo do início (menu principal).
  if (isRestartWord(messageBody) || isGreeting(messageBody) || (!parent0(flowSteps, menuStep) && normalizeReply(messageBody) === 'voltar')) {
    const log = [...(Array.isArray(run.log) ? run.log : []), { stepId: menuStep.id, type: 'menu_restart', at: new Date().toISOString(), result: { reply: messageBody } }]
    await prisma.automationFlowRun.update({ where: { id: run.id }, data: { status: 'running', currentSteps: flowSteps, stepIndex: 0, log } })
    await advanceRun(run.id)
    return true
  }
  // "0"/"voltar" num submenu: reenvia o menu de cima e espera a resposta dele.
  const parent = findParentMenu(flowSteps, menuStep.id)
  if (parent && MENU_BACK_WORDS.includes(normalizeReply(messageBody))) {
    const log = [...(Array.isArray(run.log) ? run.log : []), { stepId: menuStep.id, type: 'menu_back', at: new Date().toISOString(), result: { reply: messageBody } }]
    await prisma.automationFlowRun.update({ where: { id: run.id }, data: { status: 'running', currentSteps: parent.list, stepIndex: parent.index, log } })
    await advanceRun(run.id)
    return true
  }

  const match = matchMenuOption(options, messageBody)
  const contact = await prisma.contact.findUnique({ where: { id: contactId } })
  const log = Array.isArray(run.log) ? [...run.log] : []

  if (!match) {
    // depois de errar 2x seguidas o mesmo menu, passa pra um atendente em vez de repetir
    // "não entendi" pra sempre — evita a pessoa ficar presa num loop do bot.
    let missStreak = 0
    for (let i = log.length - 1; i >= 0; i--) {
      if (log[i].stepId === menuStep.id && log[i].type === 'menu_invalid_reply') missStreak++
      else break
    }
    // Errou de novo: em vez de passar pra um atendente (que pode não estar disponível),
    // volta pro menu inicial. O atendente só entra quando a pessoa escolhe essa opção no menu.
    if (missStreak >= 1) {
      log.push({ stepId: menuStep.id, type: 'menu_restart', at: new Date().toISOString(), result: { reply: messageBody, reason: 'duas respostas seguidas não reconhecidas' } })
      if (contact) await sendWhatsappText(tenantId, contact, 'Não consegui entender 😅 Vamos recomeçar do início:')
      await prisma.automationFlowRun.update({ where: { id: run.id }, data: { status: 'running', currentSteps: flowSteps, stepIndex: 0, log } })
      await advanceRun(run.id)
      return true
    }

    log.push({ stepId: menuStep.id, type: 'menu_invalid_reply', at: new Date().toISOString(), result: { reply: messageBody } })
    const retryText = `Não reconheci essa resposta. Por favor, escolha uma opção válida (pelo número ou nome):\n\n${formatMenuMessage('', options, !!parent).trim()}${parent ? `\n\n${BACK_TO_MENU_HINT}` : ''}`
    if (contact) await sendWhatsappText(tenantId, contact, retryText)
    await prisma.automationFlowRun.update({ where: { id: run.id }, data: { log } })
    return true
  }

  log.push({ stepId: menuStep.id, type: 'menu_reply', at: new Date().toISOString(), result: { reply: messageBody, chosen: match.label } })
  const nextSteps = Array.isArray(match.steps) ? match.steps : []
  await prisma.automationFlowRun.update({
    where: { id: run.id },
    data: { status: 'running', currentSteps: nextSteps, stepIndex: 0, log },
  })
  await advanceRun(run.id)
  return true
}

// true = não abrir o bot agora: ainda tem execução em andamento, ou tem atendente humano na conversa.
async function humanOrBotBusy(tenantId, flow, contactId) {
  const last = await prisma.automationFlowRun.findFirst({
    where: { flowId: flow.id, contactId },
    orderBy: { startedAt: 'desc' },
    select: { status: true, finishedAt: true, log: true },
  })
  const quietSince = new Date(Date.now() - flowMs(flow, 'humanTimeoutMin', HUMAN_QUIET_MS))
  let since = quietSince
  if (last) {
    if (['running', 'waiting'].includes(last.status)) return true
    if (!last.finishedAt) return false
    if (last.finishedAt > quietSince) {
      const log = Array.isArray(last.log) ? last.log : []
      const handedOff = log.some(e => e.type === 'menu_escalated' || (e.type === 'create_task' && e.result?.done))
      if (handedOff) return true
      since = last.finishedAt // mensagens do próprio bot são gravadas antes do finishedAt — não contam
    }
  }
  // Mensagem da equipe (enviada pelo FlowCRM ou direto no celular) dentro do prazo = atendimento humano em andamento.
  // Vale também quando o atendente puxou a conversa com alguém que nunca passou pelo bot.
  const human = await prisma.message.findMany({
    where: { tenantId, contactId, direction: 'out', from: { in: ['me', 'celular'] }, createdAt: { gt: since } },
    select: { from: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
    take: 20,
  })
  for (const m of human) {
    if (m.from !== 'celular') return true
    if (!(await isInstantAutoReply(tenantId, contactId, m.createdAt))) return true
  }
  return false
}

// Mensagem do celular que saiu colada numa mensagem do cliente (segundos antes/depois) é a resposta
// automática do WhatsApp Business (saudação/ausência) — não é gente atendendo, então não cala o bot.
// Antes/depois porque o FlowCRM espera ~3s pra gravar mensagens do celular (anti-duplicata).
const AUTO_REPLY_WINDOW_MS = 15 * 1000
async function isInstantAutoReply(tenantId, contactId, at) {
  const near = await prisma.message.findFirst({
    where: {
      tenantId, contactId, direction: 'in',
      createdAt: { gte: new Date(at.getTime() - AUTO_REPLY_WINDOW_MS), lte: new Date(at.getTime() + AUTO_REPLY_WINDOW_MS) },
    },
    select: { id: true },
  })
  return !!near
}

// Dispara todos os fluxos ativos de um tenant que casam com o gatilho informado.
export async function triggerFlows(tenantId, triggerType, { contactId, dealId, stageId, messageBody } = {}) {
  // As rotas chamam sem await (é fire-and-forget): um erro solto aqui derrubaria o processo,
  // então tudo é capturado e logado — uma falha de automação nunca pode afetar a requisição.
  try {
    // Bot desligado pra essa pessoa (chave na conversa): nenhuma automação manda nada pra ela.
    if (contactId) {
      const c = await prisma.contact.findUnique({ where: { id: contactId }, select: { botPaused: true } })
      if (c?.botPaused) return
    }
    const flows = await prisma.automationFlow.findMany({ where: { tenantId, active: true, triggerType } })
    for (const flow of flows) {
      if (triggerType === 'deal_stage_changed' && flow.triggerConfig?.stageId && flow.triggerConfig.stageId !== stageId) continue
      if (triggerType === 'whatsapp_message_received' && flow.triggerConfig?.keyword) {
        const keyword = String(flow.triggerConfig.keyword).toLowerCase()
        if (!String(messageBody || '').toLowerCase().includes(keyword)) continue
      } else if (triggerType === 'whatsapp_message_received' && contactId && !isRestartWord(messageBody) && normalizeReply(messageBody) !== 'voltar') {
        if (await humanOrBotBusy(tenantId, flow, contactId)) continue
      }
      startFlowRun(flow, { contactId, dealId }).catch(err => console.error('triggerFlows: startFlowRun falhou', err.message))
    }
  } catch (err) {
    console.error('triggerFlows falhou', err.message)
  }
}

// Retoma execuções em espera cujo horário já chegou — chamado periodicamente.
export async function resumeDueRuns() {
  const due = await prisma.automationFlowRun.findMany({ where: { status: 'waiting', resumeAt: { lte: new Date() } }, select: { id: true } })
  for (const run of due) {
    await prisma.automationFlowRun.update({ where: { id: run.id }, data: { status: 'running' } })
    advanceRun(run.id).catch(err => console.error('automation resume failed', err))
  }
}
