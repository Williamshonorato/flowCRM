// Uma vez só: grava o nome original dos documentos já trocados e recupera os que foram salvos
// como .bin (Word, Excel...). O .bin original continua no disco.
// Uso: node scripts/backfill-files.mjs
import 'dotenv/config'
import fs from 'fs/promises'
import path from 'path'
import { fileURLToPath } from 'url'
import prisma from '../src/lib/prisma.js'
import { extForMime, fixFileName } from '../src/routes/whatsapp.js'

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public')
const rows = await prisma.$queryRaw`
  SELECT id, direction, "mediaUrl",
    coalesce(raw->'message'->'documentMessage', raw->'message'->'documentWithCaptionMessage'->'message'->'documentMessage')->>'fileName' AS name,
    coalesce(raw->'message'->'documentMessage', raw->'message'->'documentWithCaptionMessage'->'message'->'documentMessage')->>'mimetype' AS mime
  FROM "Message" WHERE "mediaType" = 'document' AND "mediaName" IS NULL`
let names = 0, files = 0
for (const r of rows) {
  const data = {}
  if (r.name) data.mediaName = r.direction === 'out' ? fixFileName(r.name) : r.name
  const ext = extForMime(r.mime, r.name)
  if (r.mediaUrl?.endsWith('.bin') && ext !== '.bin') {
    const from = path.join(PUBLIC_DIR, r.mediaUrl.replace(/^\/app\//, ''))
    try {
      await fs.copyFile(from, from.replace(/\.bin$/, ext))
      data.mediaUrl = r.mediaUrl.replace(/\.bin$/, ext)
      files++
    } catch (err) { console.error('arquivo não recuperado', r.id, err.message) }
  }
  if (!Object.keys(data).length) continue
  await prisma.message.update({ where: { id: r.id }, data })
  if (data.mediaName) names++
}
console.log(`documentos: ${rows.length}, nomes: ${names}, .bin recuperados: ${files}`)
await prisma.$disconnect()
process.exit(0)
