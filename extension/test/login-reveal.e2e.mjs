// EL PASO SIGUIENTE QUE APARECE SIN RECARGAR (Google, dueño 2026-12-15: «al refrescar sí
// funciona, pero google navega sin refrescar»). En login-reveal.html los dos pasos están en la
// página desde el principio y el de la contraseña aparece cambiando una clase, con una
// transición. Lo que se comprueba:
//
//   · el primer paso (solo el usuario) se reconoce como un acceso;
//   · al pasar al segundo, sin recargar y sin nodos nuevos, la contraseña lleva su marcador.
//
//   python3 -m http.server 8099 --directory web/test &
//   node extension/test/login-reveal.e2e.mjs
import { OFFLINE } from './_isolate.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { convertVault } from './_vault.mjs'

const _pw = await import(process.env.PLAYWRIGHT || 'playwright')
const chromium = _pw.chromium || _pw.default?.chromium

const EXT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SITE = process.env.SITE || 'http://localhost:8099'

const perfil = await mkdtemp(join(tmpdir(), 'pm-revela-'))
const ctx = await chromium.launchPersistentContext(perfil, {
  headless: false,
  args: ['--headless=new', `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox', ...OFFLINE],
  viewport: { width: 720, height: 700 },
})
const fallos = []
const ok = (c, m) => { console.log((c ? '  ok    ' : '  FAIL  ') + m); if (!c) fallos.push(m) }

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 })
  const id = new URL(sw.url()).host
  const ext = await ctx.newPage()
  await ext.goto(`chrome-extension://${id}/src/popup.html`)
  const pedir = (op, payload) => ext.evaluate(([op, payload]) => new Promise((r) =>
    chrome.runtime.sendMessage({ op, payload }, r)), [op, payload])
  await convertVault(pedir)

  const page = await ctx.newPage()
  page.on('pageerror', (e) => console.log('   [page error]', e.message))
  const modal = async () => {
    for (let i = 0; i < 25; i++) {
      const f = page.frames().find((x) => x.url().includes('field-modal.html'))
      if (f) return f
      await page.waitForTimeout(200)
    }
    return null
  }
  const pulsarEsquina = async (sel) => {
    const b = await page.locator(sel).boundingBox()
    await page.mouse.click(b.x + b.width - 6, b.y + 6)
  }

  // 1. Siguiente, sin escribir ni tocar nada más: la contraseña aparece cambiando una clase,
  //    1,5 s después y sin recargar. Nada nuevo entra al DOM.
  await page.goto(`${SITE}/login-reveal.html`)
  await page.waitForTimeout(1000)
  await page.click('#next1')
  await page.waitForTimeout(3000)
  await pulsarEsquina('input[name=Passwd]')
  ok(!!(await modal()), 'la contraseña que aparece sin recargar lleva marcador')

  // 2. El primer paso (solo el usuario) es un acceso: con algo escrito, su marcador ofrece guardar.
  await page.goto(`${SITE}/login-reveal.html`)
  await page.waitForTimeout(1000)
  await page.fill('#identifierId', 'beto@dotrino.com')
  await page.waitForTimeout(900)
  await pulsarEsquina('#identifierId')
  ok(!!(await modal()), 'el primer paso (solo el usuario) lleva marcador')
} finally {
  await ctx.close()
  await rm(perfil, { recursive: true, force: true })
}
console.log(fallos.length ? `\n${fallos.length} FAILURE(S)` : '\nALL GOOD')
process.exit(fallos.length ? 1 : 0)
