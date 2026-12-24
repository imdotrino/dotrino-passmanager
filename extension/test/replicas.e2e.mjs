// LAS RÉPLICAS de los accesos de Google y Apple (2026-12-18). Medidas en los sitios reales
// una vez, para no repetir accesos de verdad: muchos intentos pueden bloquear la cuenta
// (dueño: «no le molestes mucho a Apple, que se puede bloquear», «lo mismo Google»).
//
// Recorre el camino entero con «rellenar al abrir» y «entrar sin pulsar» encendidos:
// rellena, cuenta 5 s, pulsa el botón que es (no «Probar de otra forma»), vuelve a enviar
// el paso que cambia sin recargar, y cuando sale la casilla del código pide el aviso al
// messenger (`code-needed`). El aviso no sale de aquí: el perfil de la prueba es propio, sin
// cuenta; lo que se comprueba es que se pidió (la marca `code-notice/<pestaña>`).
//
//   python3 -m http.server 8099 --directory web/test &
//   node extension/test/replicas.e2e.mjs        # SHOTS=<carpeta> guarda capturas
import { OFFLINE } from './_isolate.mjs'
import { mkdtemp, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { convertVault } from './_vault.mjs'

const _pw = await import(process.env.PLAYWRIGHT || 'playwright')
const chromium = _pw.chromium || _pw.default?.chromium

const EXT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SITE = process.env.SITE || 'http://localhost:8099'
const SHOTS = process.env.SHOTS || ''
if (SHOTS) await mkdir(SHOTS, { recursive: true })

const perfil = await mkdtemp(join(tmpdir(), 'pm-chrome-'))
const ctx = await chromium.launchPersistentContext(perfil, {
  headless: false,
  viewport: { width: 1280, height: 800 },
  args: ['--headless=new', `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox', ...OFFLINE],
})

const fallos = []
const ok = (cond, msg) => { console.log((cond ? '  ok   ' : '  FAIL  ') + msg); if (!cond) fallos.push(msg) }

try {
  let sw = ctx.serviceWorkers()[0]
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 })
  const id = new URL(sw.url()).host
  const ext = await ctx.newPage()
  await ext.goto(`chrome-extension://${id}/src/popup.html`)
  const pedir = (op, payload) => ext.evaluate(([op, payload]) => new Promise((r) =>
    chrome.runtime.sendMessage({ op, payload }, r)), [op, payload])
  await convertVault(pedir)

  // Google: dos cuentas en el sitio, sin predeterminada. Apple: una, en el sitio del marco.
  await pedir('put', { entry: { type: 'login', title: 'G1', sites: ['localhost'], username: 'ana@ejemplo.com', secret: 'clave-ana' } })
  await pedir('put', { entry: { type: 'login', title: 'G2', sites: ['localhost'], username: 'beto@ejemplo.com', secret: 'clave-beto' } })
  await pedir('put', { entry: { type: 'login', title: 'A1', sites: ['127.0.0.1'], username: 'carla@ejemplo.com', secret: 'clave-carla' } })
  // Los dos ajustes van por dominio: el de la página principal (también para el marco de Apple).
  await pedir('autofill-set', { url: `${SITE}/replica-google.html`, on: true })
  await pedir('autofill-set', { url: `${SITE}/replica-google.html`, submit: true })

  const avisos = () => ext.evaluate(async () => Object.entries(await chrome.storage.session.get(null))
    .filter(([k]) => k.startsWith('code-notice/')).map(([, v]) => Object.keys(v)).flat())

  /** Contesta que sí si la bóveda de la extensión pregunta, mientras espera `cond`. */
  const esperar = async (page, cond, ms = 15000) => {
    const fin = Date.now() + ms
    while (Date.now() < fin) {
      const si = ext.locator('[data-testid=approval-yes]')
      if (await si.isVisible().catch(() => false)) await si.click().catch(() => {})
      if (await cond().catch(() => false)) return true
      await page.waitForTimeout(200)
    }
    return false
  }
  const foto = async (page, name) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, name) }) }

  // ---------- Google ----------
  const g = await ctx.newPage()
  await g.goto(`${SITE}/replica-google.html`)
  await g.waitForTimeout(1500)
  ok(await g.evaluate(() => !document.querySelector('input[name=Passwd]').value), 'Google, paso 1: con dos cuentas y sin nombre no rellena nada')
  await g.fill('#identifierId', 'beto@ejemplo.com')
  await g.click('#next')
  ok(await esperar(g, () => g.evaluate(() => !!document.querySelector('input[name=Passwd]').value)), 'Google, paso 2: rellena la contraseña')
  ok(await g.evaluate(() => document.querySelector('input[name=Passwd]').value === 'clave-beto'), 'Google, paso 2: la de la cuenta que enseña la página')
  const tRelleno = Date.now()
  await g.waitForTimeout(1500)
  await foto(g, 'replica-google-cuenta-atras.png')
  ok(await g.evaluate(() => document.body.dataset.step === '2'), 'Google: no pulsa antes de la cuenta atrás')
  await esperar(g, () => g.evaluate(() => document.body.dataset.step === '3'), 12000)
  const tarda = Date.now() - tRelleno
  ok(await g.evaluate(() => document.body.dataset.step === '3' && !document.body.dataset.other),
    `Google: pulsa «Siguiente», no «Probar de otra forma» (${Math.round(tarda / 1000)} s)`)
  ok(tarda > 4000 && tarda < 9000, 'Google: a los 5 s')
  ok(await esperar(g, async () => (await avisos()).includes('localhost'), 8000), 'Google, paso 3: pide el aviso del código al messenger')
  await foto(g, 'replica-google-codigo.png')
  await g.waitForTimeout(7000)
  ok(await g.evaluate(() => !document.body.dataset.sent), 'Google: con la casilla del código vacía no envía')
  await g.close()

  // ---------- Apple ----------
  const a = await ctx.newPage()
  await a.goto(`${SITE}/replica-apple.html`)
  const marco = async () => a.frames().find(f => f.url().includes('127.0.0.1')) || null
  const enMarco = async (fn) => { const f = await marco(); return f ? f.evaluate(fn).catch(() => null) : null }
  ok(await esperar(a, async () => !!(await enMarco(() => document.getElementById('password_text_field').value))),
    'Apple: rellena dentro del marco (usuario y contraseña plegada)')
  ok(await enMarco(() => document.getElementById('account_name_text_field').value) === 'carla@ejemplo.com', 'Apple: con la entrada del sitio del marco')
  await a.waitForTimeout(1500)
  await foto(a, 'replica-apple-cuenta-atras.png')
  ok(await esperar(a, async () => (await enMarco(() => document.body.dataset.step)) === '2', 10000), 'Apple: pulsa «Continuar» solo')
  ok(await esperar(a, async () => (await enMarco(() => document.body.dataset.step)) === '3', 12000), 'Apple: el paso nuevo sin recargar, «Iniciar sesión», también')
  ok(!(await enMarco(() => document.body.dataset.swp)), 'Apple: no pulsa «Iniciar sesión con el iPhone»')
  // Elegir el teléfono es de la persona.
  await (await marco()).click('#phone35')
  ok(await esperar(a, async () => (await avisos()).includes('localhost'), 8000),
    'Apple: con las seis casillas del código pide el aviso al messenger')
  await foto(a, 'replica-apple-codigo.png')
  await a.close()

  // Un sitio sin «entrar sin pulsar» no avisa aunque enseñe una casilla de código.
  await pedir('autofill-set', { url: `${SITE}/replica-google.html`, on: false })
  await ext.evaluate(async () => { for (const k of Object.keys(await chrome.storage.session.get(null))) if (k.startsWith('code-notice/') || k.startsWith('armed/')) await chrome.storage.session.remove(k) })
  const h = await ctx.newPage()
  await h.goto(`${SITE}/replica-google.html`)
  await h.evaluate(() => { document.getElementById('s1').classList.add('off'); document.getElementById('s3').classList.remove('off') })
  await h.waitForTimeout(3000)
  ok((await avisos()).length === 0, 'sin entrar sola, una casilla de código no avisa')
  await h.close()
} finally {
  await ctx.close()
  await rm(perfil, { recursive: true, force: true })
}

console.log(fallos.length ? `\n${fallos.length} FAILURE(S)` : '\nALL GOOD')
process.exit(fallos.length ? 1 : 0)
