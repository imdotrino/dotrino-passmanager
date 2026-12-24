// Sube la extensión a la tienda de Firefox (addons.mozilla.org, AMO). Es EL MISMO zip que
// va a la Chrome Web Store (`npm run package`): el manifiesto sirve a los dos navegadores, y
// Vivaldi para Android lo instala desde la Chrome Web Store.
//
// Firefox para Android solo instala extensiones firmadas por AMO y publicadas en su listado.
//
// Las credenciales de la API de AMO viven en la bóveda, cajón `dotrino/passmanager`
// (AMO_JWT_ISSUER pública, AMO_JWT_SECRET privada; generadas el 2026-11-08). `npm run
// publish:amo` las inyecta con `dotrino-env run`.
//
// La ficha existe desde el 2026-11-08 (slug `dotrino-gestor-de-contraseñas`, es + en, Firefox
// y Firefox para Android). Cada versión con el WASM de OPAQUE pide su código fuente: el zip
// con `dotrino-opaque` y `README-AMO.md` (cómo reproducir los dos archivos generados) se
// adjunta desde el panel de la versión.
//
// POR LA API Y NO CON `web-ext sign`: web-ext busca la extensión por el id de Gecko del
// manifiesto, y el manifiesto no lo lleva (el zip es el mismo que el de Chrome). Sin id, web-ext
// intenta CREAR una extensión nueva y AMO contesta `Forbidden` (2026-12-06, con la 0.64.5). Aquí
// se sube a la ficha que ya existe por su slug.
//
// El código fuente que pide la revisión se adjunta solo: `git archive` de `dotrino-opaque`
// (su README explica cómo reproducir el WASM con la misma huella que CI).
//
// Uso:
//   npm run publish:amo       # sube a la ficha listada (pasa por revisión)

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SLUG = 'dotrino-gestor-de-contraseñas'
const API = 'https://addons.mozilla.org/api/v5'
const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(await readFile(join(here, 'manifest.json'), 'utf8'))
const zipPath = join(here, 'build', `dotrino-passmanager-${manifest.version}.zip`)

const { AMO_JWT_ISSUER: issuer, AMO_JWT_SECRET: secret } = process.env
if (!issuer || !secret) {
  console.error('Missing AMO credentials: AMO_JWT_ISSUER, AMO_JWT_SECRET (see the header of this file)')
  process.exit(1)
}
const zip = await readFile(zipPath).catch(() => null)
if (!zip) {
  console.error('%s not found — run first: npm run release', zipPath)
  process.exit(1)
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
function jwt () {
  const now = Math.floor(Date.now() / 1000)
  const h = b64({ alg: 'HS256', typ: 'JWT' })
  const p = b64({ iss: issuer, jti: crypto.randomUUID(), iat: now, exp: now + 60 })
  return `${h}.${p}.${crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')}`
}
async function api (path, opts = {}) {
  const r = await fetch(API + path, { ...opts, headers: { Authorization: 'JWT ' + jwt(), ...(opts.headers || {}) } })
  const text = await r.text()
  if (!r.ok) throw new Error(`AMO ${opts.method || 'GET'} ${path}: ${r.status} ${text.slice(0, 500)}`)
  return text ? JSON.parse(text) : null
}
const slug = encodeURIComponent(SLUG)

// 1. Subir el zip.
const fd = new FormData()
fd.append('upload', new Blob([zip]), `dotrino-passmanager-${manifest.version}.zip`)
fd.append('channel', 'listed')
let upload = await api('/addons/upload/', { method: 'POST', body: fd })
console.log('uploaded %s (%s), validating…', manifest.version, upload.uuid)

// 2. Esperar la validación.
for (let i = 0; i < 60 && !upload.processed; i++) {
  await new Promise((resolve) => setTimeout(resolve, 5000))
  upload = await api(`/addons/upload/${upload.uuid}/`)
}
if (!upload.processed) throw new Error('AMO did not finish validating in 5 min: ' + upload.url)
if (!upload.valid) {
  const errors = (upload.validation?.messages || []).filter((m) => m.type === 'error').map((m) => m.message)
  throw new Error('AMO rejected the zip:\n  ' + errors.join('\n  '))
}

// 3. Crear la versión en la ficha.
const version = await api(`/addons/addon/${slug}/versions/`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ upload: upload.uuid })
})
console.log('version %s created (%s)', version.version, version.file?.status)

// 4. Adjuntar el código fuente del WASM y la nota para quien revisa.
const opaque = join(process.env.DOTRINO_SIBLINGS || join(here, '../..'), 'dotrino-opaque')
const source = execFileSync('git', ['-C', opaque, 'archive', '--format=zip', 'HEAD'], { maxBuffer: 64 * 1024 * 1024 })
const sf = new FormData()
sf.append('source', new Blob([source]), 'dotrino-opaque-source.zip')
sf.append('approval_notes', 'src/vendor/opaque/build/{opaque.js,wasm-bytes.js} are generated from the ' +
  'attached source (dotrino-opaque, Rust opaque-ke compiled to WASM). To reproduce: npm ci && npm run build; the ' +
  'WASM hash must match build/wasm.sha256 (see README, "La compilación es reproducible"). Everything else is plain, ' +
  'unminified JavaScript.')
await api(`/addons/addon/${slug}/versions/${version.id}/`, { method: 'PATCH', body: sf })
console.log('source attached · %s', version.edit_url)
