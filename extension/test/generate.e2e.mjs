// EL GENERADOR EN EL CAMPO, en un Chrome de verdad (DISENO §4.1.1).
//
// Lo que se comprueba, que es justo lo que no se puede comprobar sin navegador:
//   · una contraseña vacía saca botón aunque el sitio no tenga NADA guardado (el caso de
//     registrarse, que antes se quedaba sin marcador y sin generador);
//   · «Usar» escribe la misma contraseña en la casilla de repetir;
//   · y lo generado queda apuntado en el acto, así que el aviso de después de enviar lo
//     ofrece — una contraseña generada que no se guarda deja al usuario fuera.
//
//   npm run test:web &
//   npm run test:generar
import { OFFLINE } from './_isolate.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { convertVault } from './_vault.mjs'
// `PLAYWRIGHT` puede apuntar a un archivo (el paquete de otro repo), y por ahí Playwright
// llega como CommonJS: `chromium` viene colgado del `default`, no como export con nombre.
const _pw = await import(process.env.PLAYWRIGHT || 'playwright')
const chromium = _pw.chromium || _pw.default?.chromium

const EXT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SITE = process.env.SITE || 'http://localhost:8099'
const perfil = await mkdtemp(join(tmpdir(), 'pm-generar-'))
const ctx = await chromium.launchPersistentContext(perfil, {
  headless: false,
  args: ['--headless=new', `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox', ...OFFLINE],
  viewport: { width: 720, height: 700 },
})
const fallos = []
const ok = (c, m) => { console.log((c ? '  ok    ' : '  FAIL  ') + m); if (!c) fallos.push(m) }

const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 })
const id = new URL(sw.url()).host
const ext = await ctx.newPage()
await ext.goto(`chrome-extension://${id}/src/popup.html`)
const pedir = (op, payload) => ext.evaluate(([op, payload]) => new Promise((r) =>
  chrome.runtime.sendMessage({ op, payload }, r)), [op, payload])

// Lo primero, como un usuario: esta bóveda no atiende hasta convertirse (§2.7).
await convertVault(pedir)

const page = await ctx.newPage()
page.on('pageerror', (e) => console.log('   [page error]', e.message))

const que = async (campos) => (await pedir('offers', { url: page.url(), fields: campos }))?.result || []

async function modal () {
  for (let i = 0; i < 40; i++) {
    const f = page.frames().find((x) => x.url().includes('field-modal.html'))
    if (f) { await f.locator('body[data-ready]').waitFor({ timeout: 8000 }); return f }
    await page.waitForTimeout(200)
  }
  return null
}

async function aviso () {
  for (let i = 0; i < 40; i++) {
    const f = page.frames().find((x) => x.url().includes('save-prompt.html'))
    if (f) { await f.locator('[data-testid=save-prompt-field]').first().waitFor({ timeout: 8000 }); return f }
    await page.waitForTimeout(250)
  }
  return null
}

/** El marcador vive en la esquina de arriba a la derecha de su campo (como en field-button). */
async function pulsarMarcador (selector) {
  const caja = await page.locator(selector).boundingBox()
  await page.mouse.click(caja.x + caja.width - 10, caja.y + 8)
}

try {
  // --- también en la de ENTRAR (dueño, 2026-09-28; deroga lo del 2026-09-21) --------
  //
  // Una contraseña vacía siempre tiene marcador: es la puerta al generador. Aquí se mira por
  // el camino de verdad pulsando donde está el marcador.
  console.log('\nen un formulario de entrar también se ofrece generar')
  for (const [pagina, campo] of [['login-plain.html', '#password'], ['login.html', 'input[name=password]']]) {
    await page.goto(`${SITE}/${pagina}`)
    await page.waitForTimeout(1200)
    await pulsarMarcador(campo)
    const mm = await modal()
    ok(!!mm && await mm.locator('[data-testid=field-modal-gen-start]').isVisible(),
      `${pagina}: la contraseña vacía, sin nada guardado, ofrece el generador`)
    await page.keyboard.press('Escape')
    await page.mouse.click(5, 5)
    await page.waitForTimeout(300)
  }


  console.log('\nregistrarse en un sitio sin nada guardado')
  await page.goto(`${SITE}/signup.html`)
  await page.waitForTimeout(1200)

  const r = await que([
    { id: 0, key: 'secret', value: '', username: '', secret: '' },
    { id: 1, key: 'username', value: '', username: '', secret: '' },
  ])
  ok(r[0]?.gen === true, 'la contraseña vacía ofrece generar')
  ok(r[0]?.fill === false && r[0]?.save === false, 'y nada más: no hay qué rellenar ni qué guardar')
  ok(r[1]?.gen !== true, 'el usuario vacío sigue sin botón (esto es solo para contraseñas)')

  await pulsarMarcador('input[name=pass1]')
  const m = await modal()
  ok(!!m, 'el modal se abre desde una contraseña vacía')

  let generada = ''
  if (m) {
    const val = m.locator('[data-testid=field-modal-gen-value]')
    // Abrir el modal NO genera nada (dueño, 2026-09-28): hay un botón para eso.
    await m.waitForTimeout(400)
    ok(!(await val.isVisible()), 'abrir el modal no genera ninguna contraseña')
    const sesion0 = ((await pedir('gen-list'))?.result) || []
    ok(sesion0.length === 0, 'ni la apunta en la sesión')
    await m.locator('[data-testid=field-modal-gen-start]').click()
    await val.waitFor({ state: 'visible', timeout: 4000 })
    ok(await val.isVisible(), 'el botón «Generar contraseña» enseña una nueva')
    // La pide al service worker (que la apunta en la sesión): llega un instante después.
    await m.waitForFunction(() => document.querySelector('[data-testid=field-modal-gen-value]')?.textContent.trim().length > 0)
    generada = (await val.textContent() || '').trim()
    ok(generada.length === 20, `de 20 caracteres (salieron ${generada.length})`)

    // «Otra» tiene que dar otra: si no, el botón miente.
    await m.locator('[data-testid=field-modal-gen-again]').click()
    await m.waitForFunction((a) => document.querySelector('[data-testid=field-modal-gen-value]')?.textContent.trim() !== a, generada)
    const segunda = (await val.textContent() || '').trim()
    ok(segunda !== generada && segunda.length === 20, 'el botón «Otra» da otra distinta')
    generada = segunda

    await m.locator('[data-testid=field-modal-gen-use]').click()
    await page.waitForTimeout(900)
  }

  const p1 = await page.inputValue('input[name=pass1]')
  const p2 = await page.inputValue('input[name=pass2]')
  ok(p1 === generada, 'la contraseña se escribe en el campo')
  ok(p2 === generada, 'y la MISMA en la casilla de repetir')

  // §4.1.2: las dos que se enseñaron quedan apuntadas en la sesión, la última primero.
  const sesion = ((await pedir('gen-list'))?.result) || []
  ok(sesion.length === 2 && sesion[0].value === generada, 'las dos generadas quedan en la lista de la sesión')
  ok(sesion[0]?.host === new URL(SITE).hostname, 'apuntadas con su sitio')

  // Y no se pierde: lo generado queda apuntado, así que el campo ya ofrece guardarlo.
  const tras = await que([{ id: 0, key: 'secret', value: p1, username: '', secret: p1 }])
  ok(tras[0]?.save === true, 'el campo pasa a ofrecer guardar lo generado')

  console.log('\ny al enviar, el aviso lo ofrece')
  await page.fill('input[name=email]', 'ana@ejemplo.com')
  await Promise.all([page.waitForURL(/inside/), page.click('button[type=submit]')])
  const f = await aviso()
  ok(!!f, 'sale el aviso de guardar')
  if (f) {
    await f.locator('[data-testid=save-prompt-save]').click()
    await page.waitForTimeout(1500)
  }

  const guardadas = ((await pedir('find', { url: `${SITE}/signup.html` }))?.result) || []
  ok(guardadas.length === 1, 'queda una entrada guardada')

  console.log('\ncon algo ya guardado, rellenar manda y generar sigue estando')
  await page.goto(`${SITE}/signup.html`)
  await page.waitForTimeout(1200)
  const r2 = await que([{ id: 0, key: 'secret', value: '', username: '', secret: '' }])
  ok(r2[0]?.fill === true, 'con algo guardado, la contraseña vacía ofrece rellenar')
  ok(r2[0]?.gen === true, 'y generar sigue disponible: cambiar de contraseña es normal')

  await pulsarMarcador('input[name=pass1]')
  const m2 = await modal()
  ok(!!m2, 'el modal se abre')
  if (m2) {
    ok(await m2.locator('[data-testid=field-modal-gen-value]').isVisible(), 'con el generador a la vista')
    await m2.waitForFunction(() => document.querySelector('[data-testid=field-modal-gen-value]')?.textContent.trim().length > 0)
    ok((await m2.locator('[data-testid=field-modal-gen-value]').textContent()).trim() === generada,
      'y trae la que ya se generó para este sitio en la sesión, no otra')
    ok(await m2.locator('#fillBox').isVisible(), 'y con lo que hay guardado, debajo')
  }

  console.log('\nun registro que no declara nada, pero tiene «repite la contraseña»')
  await page.goto(`${SITE}/signup-plain.html`)
  await page.waitForTimeout(1200)
  await pulsarMarcador('input[name=pass1]')
  const m3 = await modal()
  // Visible el bloque: con una ya generada para este sitio en la sesión sale esa, y si no,
  // el botón de generar.
  ok(!!m3 && await m3.locator('#genBox').isVisible(), 'ahí sí sale el generador')

  // Con algo guardado, la casilla de entrar tiene marcador para rellenar, y el generador
  // también (dueño, 2026-09-28): en la de entrar también se cambia de contraseña.
  console.log('\nen la de entrar, con algo guardado: rellenar y generar')
  await page.goto(`${SITE}/login-plain.html`)
  await page.waitForTimeout(1200)
  await pulsarMarcador('#password')
  const m4 = await modal()
  ok(!!m4, 'el marcador sale, para rellenar')
  if (m4) ok(await m4.locator('#genBox').isVisible(), 'y el modal ofrece también el generador')

  console.log('\nel generador del popup, con lo generado en la sesión')
  await ext.goto(`chrome-extension://${id}/src/popup.html`)
  await ext.locator('[data-testid=popup-gen-new]').waitFor({ timeout: 8000 })
  const antes = await ext.locator('.gen-item').count()
  ok(antes >= 2, `lista lo generado desde el campo (${antes})`)
  await ext.locator('[data-testid=popup-gen-new]').click()
  await ext.waitForFunction((n) => document.querySelectorAll('.gen-item').length === n + 1, antes)
  const primera = ext.locator('.gen-item').first()
  const txt = ((await primera.locator('.genval').textContent()) || '').trim()
  ok(txt.length === 20 && !txt.includes('•'), 'la recién generada sale a la vista')
  const segundaFila = ext.locator('.gen-item').nth(1)
  ok(((await segundaFila.locator('.genval').textContent()) || '').includes('•'), 'las de antes, tapadas')
  await primera.locator('[data-testid^=popup-gen-forget-]').click()
  await ext.waitForFunction((n) => document.querySelectorAll('.gen-item').length === n, antes)
  ok(true, 'olvidar quita esa y deja las demás')
} finally {
  await ctx.close()
  await rm(perfil, { recursive: true, force: true })
}
console.log(fallos.length ? `\n${fallos.length} FAILURE(S)` : '\nALL GOOD')
process.exit(fallos.length ? 1 : 0)
