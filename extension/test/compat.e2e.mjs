// LO VIEJO CON LO NUEVO, de punta a punta: la extensión de ANTES se actualiza encima (mismo
// navegador, mismos datos) y se mira que siga todo, y que entren un cliente nuevo y uno viejo.
//
//   node extension/test/compat.e2e.mjs <extensión de antes, ya construida> <node_modules/@dotrino de antes>
//
// Proxio y bóveda de prueba en este proceso; nada de la máquina.
import { sibling, testProxy } from './_isolate.mjs'
import { mkdtemp, rm, cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const NEW_EXT = join(here, '..')
const [OLD_EXT, OLD_DEPS, OLD_VAULT] = process.argv.slice(2)
if (!OLD_EXT || !OLD_DEPS) throw new Error('usage: compat.e2e.mjs <old extension dir> <old node_modules/@dotrino>')
const testNet = await testProxy()
const { proxy, url: PROXY_URL } = testNet

const V = (p) => sibling('dotrino-vault/' + p)
const { startVault } = await import(V('src/vault.js'))
const { inviteUrl } = await import(V('lib/src/invite.js'))

const fallos = []
const ok = (c, m) => { console.log((c ? '  ok    ' : '  FAIL  ') + m); if (!c) fallos.push(m) }
const why = (r) => r?.error ? ` — ${r.error.code}: ${r.error.message}` : (r?.ok === false ? ` — ${r.code}: ${r.message}` : '')

// --- la bóveda «de fuera» (núcleo nuevo, como el binario 0.209+) -------------
const vaultDir = await mkdtemp(join(tmpdir(), 'pm-compat-vault-'))
let boveda = await startVault({ dir: vaultDir, proxyUrl: PROXY_URL, log: () => {}, platform: { local: false, lan: false, bluetooth: null } })

// --- los navegadores ---------------------------------------------------------
const _pw = await import(process.env.PLAYWRIGHT || 'playwright')
const chromium = _pw.chromium || _pw.default?.chromium
const dirs = [vaultDir]
const temp = async (n) => { const d = await mkdtemp(join(tmpdir(), n)); dirs.push(d); return d }

/** Copia en `dest` lo que es la extensión. */
async function instalar (src, dest) {
  await rm(dest, { recursive: true, force: true })
  for (const f of ['manifest.json', 'src', 'icons', '_locales', 'fonts']) await cp(join(src, f), join(dest, f), { recursive: true })
}

async function abrir ({ ext, perfil }) {
  const ctx = await chromium.launchPersistentContext(perfil, {
    headless: false,
    args: ['--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--no-sandbox', ...testNet.args]
  })
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 })
  const id = new URL(sw.url()).host
  const page = await ctx.newPage()
  page.on('pageerror', (e) => console.log('   [page error]', e.message))
  await page.goto(`chrome-extension://${id}/src/manager.html#view=logins`)
  await page.waitForTimeout(1500)
  const pedir = (op, payload) => page.evaluate(([op, payload]) => new Promise((r) =>
    chrome.runtime.sendMessage({ op, payload }, r)), [op, payload])
  const logins = (fn, args) => page.evaluate(async ([id, fn, args]) => {
    const l = await import(`chrome-extension://${id}/src/logins.js`)
    return Promise.resolve(l[fn](args)).then((r) => Array.isArray(r) ? r : ({ ok: true, ...r })).catch((e) => ({ ok: false, code: e.code, message: e.message }))
  }, [id, fn, args])
  return { ctx, page, pedir, logins }
}

/** Empareja el navegador con la bóveda de fuera, tecleando allí el código que enseña. */
async function emparejar (nav) {
  const { qr } = await boveda.startPairing({ scope: ['vault:passwords'], label: 'gestor', ttlMs: 60_000 })
  let fin = null
  const pedido = nav.pedir('link', { invite: inviteUrl({ ...qr, proxy: PROXY_URL }), label: 'gestor' }).then((r) => (fin = r))
  for (let i = 0; i < 200 && !fin; i++) {
    const code = (await nav.pedir('status'))?.result?.pairing?.code
    if (code) { await boveda.approveDevice(code); break }
    await nav.page.waitForTimeout(100)
  }
  return pedido
}

// Entrar desde fuera: el cliente nuevo y el de antes.
const clientes = {
  'identity 0.147 (new)': { vault: V('lib/src/loginClient.js'), proxy: V('node_modules/@dotrino/proxy-client/src/index.js') },
  'identity 0.146.4 (old)': { vault: join(OLD_DEPS, 'vault/src/loginClient.js'), proxy: join(OLD_DEPS, 'proxy-client/src/index.js') }
}
async function entrar (nombre, address, password) {
  const { loginWithPassword } = await import(clientes[nombre].vault)
  const { WebSocketProxyClient } = await import(clientes[nombre].proxy)
  const c = new WebSocketProxyClient({ url: PROXY_URL, enableWebRTC: false, autoReconnect: false })
  await c.connect()
  try { return await loginWithPassword({ transport: c, address, password, label: 'prestado', timeoutMs: 8000 }) }
  catch (e) { return { error: { code: e.code, message: e.message } } } finally { c.close() }
}

const CLAVE = 'una contraseña larga de verdad'
const extA = await temp('pm-compat-extA-'); const extB = await temp('pm-compat-extB-')
const perfilA = await temp('pm-compat-pA-'); const perfilB = await temp('pm-compat-pB-')

try {
  console.log('\n--- with the OLD extension ---')
  await instalar(OLD_EXT, extA); await instalar(OLD_EXT, extB)
  let A = await abrir({ ext: extA, perfil: perfilA })
  const conv = await A.pedir('sealed-convert', { password: CLAVE })
  ok(!conv?.error, 'A converts its own vault' + why(conv))
  const on = await A.logins('serveLogins', { proxyUrl: PROXY_URL })
  ok(on.ok, 'A serves as vault' + why(on))
  const alta = await A.logins('addLogin', { user: 'ana', password: CLAVE, label: 'antes', caps: ['sign', 'read', 'store', 'passwords'] })
  ok(alta.ok, 'A creates a password login' + why(alta))
  const antes = await entrar('identity 0.146.4 (old)', alta.address, CLAVE)
  ok(!antes.error, 'old client logs in to the old extension (baseline)' + why(antes))
  let B = await abrir({ ext: extB, perfil: perfilB })
  const par = await emparejar(B)
  ok(!par?.error, 'B (old) pairs with the outside vault' + why(par))
  const h0 = await B.pedir('find', { url: 'https://banco.example/' })
  console.log(`  info  old extension, paired, asks the new vault: ${Array.isArray(h0?.result) ? 'answered' : 'NO' + why(h0)}`)
  const nuevoEnViejo = await entrar('identity 0.147 (new)', alta.address, CLAVE)
  console.log(`  info  new client logs in to the OLD extension: ${nuevoEnViejo.error ? 'NO' + why(nuevoEnViejo) : 'yes'}`)
  await A.ctx.close(); await B.ctx.close()

  console.log('\n--- updated to the NEW extension, same data ---')
  await instalar(NEW_EXT, extA); await instalar(NEW_EXT, extB)
  A = await abrir({ ext: extA, perfil: perfilA })
  const on2 = await A.logins('serveLogins', { proxyUrl: PROXY_URL })
  ok(on2.ok && on2.passwords?.ok === true, 'A still serves as vault, passwords included' + why(on2))
  const lista = await A.logins('listLogins')
  ok(Array.isArray(lista) && lista.some((l) => l.user === 'ana'), 'the login created before is still there')
  for (const nombre of Object.keys(clientes)) {
    const r = await entrar(nombre, alta.address, CLAVE)
    ok(!r.error && !!r.cert, `${nombre} logs in to the new extension` + why(r))
  }
  B = await abrir({ ext: extB, perfil: perfilB })
  const st = (await B.pedir('status'))?.result
  ok(st?.mode === 'linked', `B is still linked (mode ${st?.mode})`)
  const hallado = await B.pedir('find', { url: 'https://banco.example/' })
  ok(Array.isArray(hallado?.result), 'B (paired before) still gets an answer from the outside vault' + why(hallado))

  console.log('\n--- fresh pairing with the NEW extension ---')
  const C = await abrir({ ext: extB, perfil: await temp('pm-compat-pC-') })
  const par2 = await emparejar(C)
  ok(!par2?.error, 'C (new) pairs with the outside vault' + why(par2))
  const h2 = await C.pedir('find', { url: 'https://banco.example/' })
  ok(Array.isArray(h2?.result), 'C gets an answer' + why(h2))
  await A.ctx.close(); await B.ctx.close(); await C.ctx.close()

  // Opcional (3er argumento): el repo de una bóveda ANTERIOR. Solo informa, no falla.
  if (OLD_VAULT) {
    console.log('\n--- against an OLD vault (information) ---')
    const { startVault: viejo } = await import(join(OLD_VAULT, 'src/vault.js'))
    const dirV = await temp('pm-compat-oldvault-')
    boveda.close()
    boveda = await viejo({ dir: dirV, proxyUrl: PROXY_URL, log: () => {}, platform: { local: false, lan: false, bluetooth: null } })
    for (const [n, src] of [['old', OLD_EXT], ['new', NEW_EXT]]) {
      const e = await temp('pm-compat-ext-'); await instalar(src, e)
      const perfil = await temp('pm-compat-p-')
      let N = await abrir({ ext: e, perfil })
      const r = await Promise.race([emparejar(N), new Promise((res) => setTimeout(() => res({ error: { code: 'timeout', message: 'no answer in 40 s' } }), 40000))])
      console.log(`  info  ${n} extension pairs with the old vault: ${r?.error ? 'NO' + why(r) : 'yes'}`)
      if (n === 'old' && !r?.error) {
        // Y ya emparejada con la bóveda vieja, ¿sigue al actualizarse?
        await N.ctx.close(); await instalar(NEW_EXT, e)
        N = await abrir({ ext: e, perfil })
        const h = await N.pedir('find', { url: 'https://banco.example/' })
        console.log(`  info  paired with the old vault and then updated, still gets answers: ${Array.isArray(h?.result) ? 'yes' : 'NO' + why(h)}`)
      }
      await N.ctx.close()
    }
  }
} finally {
  try { boveda.close() } catch (_) {}
  try { await proxy.stop?.() } catch (_) {}
  for (const d of dirs) await rm(d, { recursive: true, force: true }).catch(() => {})
}
console.log(fallos.length ? `\nFAILED ${fallos.length}` : '\nALL GOOD')
process.exit(fallos.length ? 1 : 0)
