// Uma vez só: preenche nome/telefone dos contatos compartilhados que foram salvos vazios.
// Uso: node scripts/backfill-shared-contacts.mjs
import 'dotenv/config'
import prisma from '../src/lib/prisma.js'
import { sharedContactText } from '../src/routes/whatsapp.js'

const rows = await prisma.$queryRaw`
  SELECT id, raw FROM "Message"
  WHERE coalesce(body, '') = '' AND "mediaType" IS NULL
    AND (raw->'message'->'contactMessage' IS NOT NULL OR raw->'message'->'contactsArrayMessage' IS NOT NULL)`
let ok = 0
for (const { id, raw } of rows) {
  const body = sharedContactText(raw)
  if (!body) continue
  await prisma.message.update({ where: { id }, data: { body, mediaType: 'contact' } })
  ok++
}
console.log(`contatos preenchidos: ${ok} de ${rows.length}`)
await prisma.$disconnect()
process.exit(0)
