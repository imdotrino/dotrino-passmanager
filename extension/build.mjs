// Copia `lib/src` dentro de la extensión. Una extensión MV3 solo puede importar de su
// propia carpeta, así que la librería viaja con ella. Se regenera, no se commitea.
import { cp, rm, mkdir, readFile, writeFile, readdir } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const vendor = join(here, 'src/vendor')
// De dónde salen las librerías vecinas. `here` es la ruta real: con esta carpeta enlazada,
// `../..` no es el directorio del enlace, así que se puede decir con DOTRINO_SIBLINGS.
const siblings = resolve(process.env.DOTRINO_SIBLINGS || join(here, '../..'))
console.log('siblings:', siblings)

await rm(vendor, { recursive: true, force: true })
await mkdir(vendor, { recursive: true })

await cp(join(here, '../lib/src'), join(vendor, 'passmanager'), { recursive: true })
console.log('vendor: lib/src → extension/src/vendor/passmanager')

// Un navegador no resuelve imports desnudos: los de los pilares pasan a ser las
// copias que viajan al lado.
const sealedPath = join(vendor, 'passmanager/transport/sealed.js')
const sealed = await readFile(sealedPath, 'utf8')
await writeFile(sealedPath, sealed.replace(
  "from '@dotrino/proxy-client/sealing'", "from '../../proxy-client/sealing.js'"))

// LAS CONTRASEÑAS SELLADAS usan la cripto de los sobres de `@dotrino/identity`. El
// especificador desnudo no resuelve en un navegador, así que apunta a la copia que viaja
// al lado — la misma que ya usa el sellado del transporte.
for (const f of ['entry.js', 'device.js', 'store.js']) {
  const ruta = join(vendor, 'passmanager/sealed/', f)
  const txt = await readFile(ruta, 'utf8')
  await writeFile(ruta, txt.replace(
    "from '@dotrino/identity/content'", "from '../../identity/content.js'"))
}
console.log('vendor: sealed/* → the copy of @dotrino/identity/content')

// ENTRAR CON USUARIO Y CONTRASEÑA, dentro de la extensión: el mostrador del ecosistema
// (`@dotrino/vault`) y el OPAQUE que comprueba la contraseña sin verla.
//
// El OPAQUE es WASM —sale de `opaque-ke`, que es Rust—. Vive en UNA página sandbox
// (`src/opaque-sandbox.html`) y el resto le habla por `postMessage` (`opaque-bridge.js`): en
// Chrome esa página no tiene `chrome.*`. Firefox no conoce las páginas sandbox, así que las
// páginas de la extensión declaran `'wasm-unsafe-eval'` (un solo paquete para los dos
// navegadores, 2026-11-08). Probado en un Chrome de verdad: `npm run test:opaque`.
// LA BÓVEDA ENTERA: el MISMO núcleo que el binario (`browser.js` → `core/`), que corre en
// la pestaña de bóveda (`logins.js`). Y lo que importa: compat, roadmap y las reglas del
// almacén. La librería de contraseñas ya viaja arriba (`vendor/passmanager`).
const VAULT_FILES = ['index.js', 'enroll.js', 'protocol.js', 'passwordLogins.js', 'loginClient.js', 'b64.js',
  'browser.js', 'procContext.js', 'sealed.js', 'admin.js', 'revocation.js',
  // ABRIR EL CAJÓN `transport` (identity ≥ 0.142.0, `vaultTransport`).
  'drawer.js',
  // LO DIRIGIDO VA SELLADO (vault lib ≥ 0.135.0): con quién se habla sellado y cómo se contesta.
  'sealedChannels.js']
await mkdir(join(vendor, 'vault/core'), { recursive: true })
for (const f of VAULT_FILES) await cp(join(siblings, 'dotrino-vault/lib/src/', f), join(vendor, 'vault/', f))
await cp(join(siblings, 'dotrino-vault/lib/src/core'), join(vendor, 'vault/core'), { recursive: true })
await cp(join(siblings, 'dotrino-compat/src'), join(vendor, 'compat'), { recursive: true })
await mkdir(join(vendor, 'roadmap'), { recursive: true })
for (const f of ['index.js', 'manifests.js']) await cp(join(siblings, 'dotrino-roadmap/src/', f), join(vendor, 'roadmap/', f))
await mkdir(join(vendor, 'store'), { recursive: true })
await cp(join(siblings, 'dotrino-store/store/core.js'), join(vendor, 'store/core.js'))
await cp(join(siblings, 'dotrino-opaque/src/index.js'), join(vendor, 'opaque/index.js'))
await mkdir(join(vendor, 'opaque/build'), { recursive: true })
for (const f of ['opaque.js', 'wasm-bytes.js']) {
  await cp(join(siblings, 'dotrino-opaque/build/', f), join(vendor, 'opaque/build/', f))
}
console.log('vendor: @dotrino/{vault (whole core),compat,roadmap,store/core,opaque} → extension/src/vendor/')

// LOS IMPORTS DESNUDOS de esas copias pasan a ser las que viajan al lado. Un navegador no
// los resuelve, y una extensión no puede usar un import map (es un script en línea y su CSP
// no lo deja). Es el mismo papel que el import map de `id.dotrino.com`: un mapa, uno solo.
const DESNUDOS = {
  '@dotrino/identity/capabilities': 'identity/capabilities.js',
  '@dotrino/identity/acta': 'identity/acta.js',
  '@dotrino/identity/content': 'identity/content.js',
  '@dotrino/identity/machine': 'identity/machine.js',
  '@dotrino/identity/facade': 'identity/facade.js',
  '@dotrino/identity/vault-seal': 'identity/vaultSeal.js',
  '@dotrino/opaque': 'opaque/index.js',
  '@dotrino/compat': 'compat/index.js',
  '@dotrino/compat/ranges': 'compat/ranges.js',
  '@dotrino/roadmap': 'roadmap/index.js',
  '@dotrino/passmanager': 'passmanager/index.js',
  '@dotrino/passmanager/sealed': 'passmanager/sealed/index.js',
  '@dotrino/passmanager/match': 'passmanager/match.js',
  '@dotrino/store/core': 'store/core.js',
  '@dotrino/proxy-client': 'proxy-client/index.js',
}
async function reescribirDesnudos (dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const ruta = join(dir, e.name)
    if (e.isDirectory()) { await reescribirDesnudos(ruta); continue }
    if (!e.name.endsWith('.js')) continue
    const code = await readFile(ruta, 'utf8')
    const nuevo = code.replace(/(from\s*|import\s*\(\s*)(['"])(@dotrino\/[^'"]+)\2/g, (todo, antes, q, spec) => {
      const destino = DESNUDOS[spec]
      if (!destino) throw new Error(`vendor: ${ruta.replace(here + '/', '')} imports ${spec} and there is no copy next to it (add it to DESNUDOS)`)
      let rel = relative(dirname(ruta), join(vendor, destino))
      if (!rel.startsWith('.')) rel = './' + rel
      return antes + q + rel + q
    })
    if (nuevo !== code) await writeFile(ruta, nuevo)
  }
}
await reescribirDesnudos(join(vendor, 'vault'))
await reescribirDesnudos(join(vendor, 'roadmap'))

// Y EL MOSTRADOR NO SE TRAE EL WASM. En la extensión el OPAQUE se INYECTA —vive en la
// página sandbox, que es la única que puede instanciarlo—, así que importar aquí los 268 KB
// del módulo sería meterlos en una página que ni siquiera podría usarlos. Se sustituye por
// algo que lo dice si alguien lo llama sin inyectar nada.
const SIN_WASM = 'const fuera = () => { throw new Error("opaque: inject it (in the extension it lives in the sandbox page: opaque-bridge.js)") }\n' +
  'const opaquePorDefecto = new Proxy({}, { get: () => fuera })\n'
// Si el import cambia de forma, se para: un `replace` que no casa dejaba el WASM dentro sin
// que nada lo dijera.
async function sinWasm (archivo, linea, sustituto) {
  const ruta = join(vendor, archivo)
  const code = await readFile(ruta, 'utf8')
  if (!code.includes(linea)) throw new Error(`vendor: ${archivo}: the opaque import changed shape; check build.mjs`)
  await writeFile(ruta, code.replace(linea, sustituto))
}
await sinWasm('vault/passwordLogins.js',
  "import { server as opaquePorDefecto, client as opaqueClientePorDefecto, suiteId as suitePorDefecto } from '../opaque/index.js'",
  SIN_WASM + 'const opaqueClientePorDefecto = opaquePorDefecto\nconst suitePorDefecto = fuera')
// Lo mismo del lado de quien ENTRA: `loginWithPassword` también acepta el OPAQUE inyectado
// (`@dotrino/vault` 0.69.0) y aquí siempre se le pasa el del puente.
await sinWasm('vault/loginClient.js',
  "import { client as opaquePorDefecto } from '../opaque/index.js'", SIN_WASM)
// La copia del OPAQUE resuelve su WASM por ruta relativa: se conserva `build/`.
{
  const ruta = join(vendor, 'opaque/index.js')
  await writeFile(ruta, (await readFile(ruta, 'utf8')).replace(/from '\.\.\/build\//g, "from './build/"))
}

// El transporte del ecosistema viaja con la extensión: MV3 solo importa de su propia
// carpeta. Se toma del repo hermano mientras 0.12.0 no esté en npm — es la versión
// que sabe persistir la identidad en un service worker.
const proxySrc = join(siblings, 'dotrino-proxy-client/src')
await cp(proxySrc, join(vendor, 'proxy-client'), { recursive: true })
console.log('vendor: dotrino-proxy-client/src → extension/src/vendor/proxy-client')

// La INVITACIÓN de emparejamiento la lee el parser del ecosistema (`@dotrino/vault`),
// que entiende todas las formas que imprime una bóveda —enlace del QR, código compacto,
// base64url, el JSON viejo—. Escribir aquí otro parser sería tener dos ideas distintas
// de qué es una invitación, que es justo lo que se acaba de quitar.
await mkdir(join(vendor, 'vault'), { recursive: true })
await cp(join(siblings, 'dotrino-vault/lib/src/invite.js'), join(vendor, 'vault/invite.js'))
// …y lo que ELLA importa. `invite.js` pasó a sacar su base64url de `b64.js` —una sola
// implementación para el binario, la pestaña y esto— y aquí nadie lo copiaba: el grafo no
// resolvía y el service worker no arrancaba. Se copia al lado, que es donde lo busca.
await cp(join(siblings, 'dotrino-vault/lib/src/b64.js'), join(vendor, 'vault/b64.js'))
console.log('vendor: dotrino-vault/lib/src/{invite,b64}.js → extension/src/vendor/vault/')

// LOS MENSAJES AL MESSENGER de los aparatos de la cuenta (`own.js` de remote-agent): el
// mismo protocolo que usa el agente de la terminal. La extensión es un aparato del acta y
// avisa ella cuando un sitio pide un código de verificación (dueño, 2026-12-18: «cada
// dispositivo es autónomo y puede enviar mensajes al messenger»). Se copia, no se reescribe.
await mkdir(join(vendor, 'remote-agent'), { recursive: true })
const ownPath = join(vendor, 'remote-agent/own.js')
await writeFile(ownPath, (await readFile(join(siblings, 'dotrino-remote-agent/src/own.js'), 'utf8'))
  .replace("from '@dotrino/identity/acta'", "from '../identity/acta.js'"))
console.log('vendor: dotrino-remote-agent/src/own.js → extension/src/vendor/remote-agent/own.js')

// LA BARRA SUPERIOR del ecosistema (CONVENCIONES §5). Viaja con la extensión, como todo
// lo demás: MV3 solo importa de su propia carpeta.
//
// Y se le quita UNA cosa al vendorizarla. `@dotrino/support` cuenta las aperturas de la
// app contra `store.dotrino.com`, y para llegar al store cae a un `import()` de jsDelivr
// cuando el especificador desnudo no resuelve — que en una extensión es SIEMPRE. Eso es
// código remoto: MV3 lo bloquea por CSP (`script-src 'self'`), así que ni siquiera
// correría, y la Chrome Web Store rechaza por ello. Aparte, un gestor de contraseñas que
// avisa a un servidor cada vez que lo abres contradice lo que promete su propia página.
//
// Se sustituye por un no-op. Lo que se publica no lleva ni la URL ni el `import()`.
await mkdir(join(vendor, 'topbar'), { recursive: true })
await cp(join(siblings, 'dotrino-topbar/src/index.js'), join(vendor, 'topbar/index.js'))
await cp(join(siblings, 'dotrino-nav/src'), join(vendor, 'nav'), { recursive: true })
await cp(join(siblings, 'dotrino-support/src'), join(vendor, 'support'), { recursive: true })
// El sol/luna del topbar (topbar ≥ 0.16) cambia el tema con `@dotrino/theme`.
await mkdir(join(vendor, 'theme'), { recursive: true })
await cp(join(siblings, 'dotrino-theme/src/index.js'), join(vendor, 'theme/index.js'))
console.log('vendor: dotrino-{topbar,nav,support,theme}/src → extension/src/vendor/')

// Los imports desnudos del topbar pasan a ser las copias que viajan al lado. Y se borra
// la línea de EJEMPLO que enseña cómo cargarlo por jsDelivr: es un comentario y no se
// ejecuta, pero un escaneo automático de la tienda no distingue comentarios de código, y
// no vale la pena dejar una pregunta que no hace falta contestar.
const topbarPath = join(vendor, 'topbar/index.js')
await writeFile(topbarPath, (await readFile(topbarPath, 'utf8'))
  .replace("from '@dotrino/nav'", "from '../nav/index.js'")
  .replace("import '@dotrino/support'", "import '../support/index.js'")
  .replace("from '@dotrino/identity/avatar'", "from '../identity/avatar.js'")
  .replace("from '@dotrino/identity/keyid'", "from '../identity/keyid.js'")
  .replace("from '@dotrino/theme'", "from '../theme/index.js'")
  .split('\n').filter((l) => !l.includes('cdn.jsdelivr')).join('\n'))

// Y fuera el contador de aperturas, con su import remoto.
const supportPath = join(vendor, 'support/index.js')
const support = await readFile(supportPath, 'utf8')
// La versión fijada en la URL cambia con cada support (0.9.0 la subió de @0.4 a @0.8): se lee
// del archivo, y todo lo demás del bloque tiene que ser idéntico o se para.
// Las líneas de tipos (`/** … */`, support ≥ 0.10.1) pueden ir delante de cada función; el
// cuerpo tiene que ser uno de los dos conocidos, o se para: con CDN de respaldo (≤ 0.10.2) o
// sin él (solo el `import('@dotrino/store')`, que aquí tampoco resuelve).
const jsdoc = String.raw`(?:/\*\*[^\n]*\*/\n)?`
const contar = (then1, then2) => jsdoc +
  String.raw`function recordAppOpen\(appId\) \{\n  if \(!appId \|\| _openRecorded\.has\(appId\)\) return\n  _openRecorded\.add\(appId\)\n  _loadStore\(\)\n    ` +
  then1 + String.raw`\n    ` + then2 + String.raw`\n    \.catch\(\(\) => \{ /\* store no disponible \(offline, bloqueado…\): best-effort \*/ \}\)\n\}`
const conCdn = new RegExp(
  String.raw`const _STORE_CDN = 'https://cdn\.jsdelivr\.net/npm/@dotrino/store@[0-9.]+/src/index\.js'\n` +
  jsdoc + String.raw`async function _loadStore\(\) \{\n  try \{ return await import\('@dotrino/store'\) \}\n  catch \{ return await import\(/\* @vite-ignore \*/ _STORE_CDN\) \}\n\}\n` +
  contar(String.raw`\.then\(\(mod\) => mod\.Store\.connect\(\)\)`, String.raw`\.then\(\(store\) => store\.recordOpen\(appId\)\)`)
)
const sinCdn = new RegExp(
  String.raw`let _storeMissingWarned = false\n` +
  jsdoc + String.raw`async function _loadStore\(\) \{\n  try \{\n    return await import\('@dotrino/store'\)\n  \} catch \(err\) \{\n(?:    [^\n]*\n)*?  \}\n\}\n` +
  contar(String.raw`\.then\(\(mod\) => mod\?\.Store\.connect\(\)\)`, String.raw`\.then\(\(store\) => store\?\.recordOpen\(appId\)\)`)
)
const remoto = [conCdn, sinCdn].find((re) => re.test(support))
if (!remoto) {
  throw new Error('support: the open counter changed shape; check the vendor trimming')
}
const recortado = support.replace(remoto,
  `// RECORTADO AL VENDORIZAR (extension/build.mjs): aquí no hay contador de aperturas.
// Llegaba al store por un import() de jsDelivr, que es código remoto — MV3 lo bloquea y
// la tienda lo rechaza —, y de paso avisaba a un servidor cada vez que se abre un gestor
// de contraseñas. Lo que se publica no lleva ni la URL ni el import.
function recordAppOpen() {}`)
if (recortado.includes('cdn.jsdelivr.net')) throw new Error('support: a jsDelivr URL remains after trimming')
if (recortado.includes("import('@dotrino/store')")) throw new Error('support: the store import remains after trimming')
await writeFile(supportPath, recortado)
console.log('vendor: support without the open counter (no store import, no remote code)')

// LA TARJETA DE PERFIL del ecosistema (CONVENCIONES §6.1). Trae el editor —nombre, foto,
// redes, datos— y además SU PROPIO conmutador de perfiles, con borrado, cuando se le pasa
// `manage`. Por eso viaja: el gestor tenía las operaciones (`profile-rename`,
// `profile-remove`) sin ninguna pantalla que las usara, y escribir aquí otro formulario
// sería reimplementar un pilar a mano — lo que la regla principal prohíbe.
await mkdir(join(vendor, 'profile'), { recursive: true })
const profileSrc = join(siblings, 'dotrino-profile/src')
const profileFiles = new Set(['index.js'])
await seguirImports(join(profileSrc, 'index.js'), profileFiles)
for (const f of profileFiles) await cp(join(profileSrc, f), join(vendor, 'profile/', f))
const profilePath = join(vendor, 'profile/index.js')
await writeFile(profilePath, (await readFile(profilePath, 'utf8'))
  .replace("from '@dotrino/identity/capabilities'", "from '../identity/capabilities.js'")
  .replace("from '@dotrino/identity/keyid'", "from '../identity/keyid.js'"))
console.log('vendor: dotrino-profile/src/index.js → extension/src/vendor/profile/index.js')

// El sellado extremo a extremo es de @dotrino/identity (la misma cripto que usa el
// vault para los secretos sellados). No se reescribe: viaja.
await mkdir(join(vendor, 'identity'), { recursive: true })
await cp(join(siblings, 'dotrino-identity/vault/content.js'), join(vendor, 'identity/content.js'))
console.log('vendor: dotrino-identity/vault/content.js → extension/src/vendor/identity/content.js')

// El NÚCLEO de identidad, para que cada perfil tenga su llave de verdad (acta,
// delegaciones, certificados). Se vendoriza el núcleo, NO la clase `Identity`: esa monta
// un iframe contra id.dotrino.com y un service worker no tiene DOM.
//
// QUÉ archivos: **los que el núcleo importa**, siguiendo la cadena — no una lista escrita
// a mano. La lista existía y se quedó atrás: el núcleo empezó a importar `assertion.js`
// (identity 0.84) y aquí nadie lo copió, así que el service worker moría al arrancar por
// un import que no resuelve. Y muere en silencio: sin worker no hay marcador, no hay
// aviso y no hay error en ninguna parte — la extensión parece estar y no está.
const identitySrc = join(siblings, 'dotrino-identity/vault')
const identityFiles = new Set(['core.js', 'acta.js', 'capabilities.js', 'remote.js', 'keyid.js', 'avatar.js',
  // La bóveda de la pestaña envuelve el núcleo con la misma clase que el binario.
  'facade.js', 'machine.js',
  // El sellado de lo que va y viene de la bóveda (identity ≥ 0.147.0): lo usa `loginClient`.
  'vaultSeal.js'])
for (const f of [...identityFiles]) await seguirImports(join(identitySrc, f), identityFiles)
for (const f of identityFiles) await cp(join(identitySrc, f), join(vendor, 'identity/', f))

// Un service worker no admite `import()` DINÁMICO (lo prohíbe la especificación, no
// Chrome). El núcleo lo usa para cargar el transporte perezosamente, que en una página
// es lo correcto; aquí se convierte en estático y apuntando a la copia que viaja.
// Lo mismo con lo de `@dotrino/vault` que carga el transporte del perfil (`drawer`, `sealed`).
const STATIC = [
  ['@dotrino/proxy-client', '__proxy', '../proxy-client/index.js'],
  ['@dotrino/vault/drawer', '__vaultDrawer', '../vault/drawer.js'],
  ['@dotrino/vault/sealed', '__vaultSealed', '../vault/sealed.js']
]
for (const f of ['core.js', 'remote.js', 'vaultSeal.js']) {
  const at = join(vendor, 'identity/', f)
  let code = await readFile(at, 'utf8')
  let head = ''
  for (const [spec, name, rel] of STATIC) {
    const dyn = `await import('${spec}')`
    if (!code.includes(dyn)) continue
    head += `import * as ${name} from '${rel}'\n`
    code = code.split(dyn).join(name)
  }
  if (head) await writeFile(at, head + code)
}
console.log('vendor: dotrino-identity/vault/ →', [...identityFiles].sort().join(', '))

// `@dotrino/identity` es peer dependency del sellado: en el navegador se le entrega la
// copia que viaja, en vez de que intente resolver un import desnudo.
const sealingPath = join(vendor, 'proxy-client/sealing.js')
const sealing = await readFile(sealingPath, 'utf8')
await writeFile(sealingPath,
  "import * as __identityContent from '../identity/content.js'\n" +
  sealing.replace(
    "let primitives = null",
    "let primitives = __identityContent"))


/**
 * Los archivos que `entrada` importa, y los que importan esos: la cadena entera.
 *
 * Solo mira imports RELATIVOS y del mismo directorio, que es lo que se vendoriza. Los
 * desnudos (`@dotrino/...`) los reescribe cada bloque de arriba a mano, porque cada uno
 * apunta a una copia distinta.
 */
async function seguirImports (archivo, out) {
  const code = await readFile(archivo, 'utf8')
  const re = /(?:^|\n)\s*(?:import|export)\s[^'"\n]*from\s*['"](\.[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.[^'"]+)['"]/g
  let m
  while ((m = re.exec(code))) {
    const rel = (m[1] || m[2]).replace(/^\.\//, '')
    if (rel.includes('/') || out.has(rel)) continue
    out.add(rel)
    await seguirImports(join(dirname(archivo), rel), out)
  }
}

// --- Y AL FINAL, QUE TODO RESUELVA ------------------------------------------
//
// Un import que no existe deja el service worker muerto ANTES de su primera línea, y no
// se nota: la extensión sigue instalada, el content script sigue corriendo y todo lo que
// le pregunta al worker se contesta solo con «no llego». Ni un error en la consola de la
// página. Así que se comprueba aquí, que es donde se puede parar.
async function verificarGrafo (entradas) {
  const visto = new Set()
  const rotos = []
  const ir = async (f) => {
    if (visto.has(f)) return
    visto.add(f)
    let code
    try { code = await readFile(f, 'utf8') } catch { rotos.push(f); return }
    // `[^;]*?` y no `[^'\"\n]*`: un import con llaves EN VARIAS LÍNEAS no casaba, así que
    // el grafo lo saltaba en silencio — justo lo que esta comprobación viene a evitar. El
    // `[^;]` corta en el punto y coma para no cruzar de una sentencia a la siguiente.
    const re = /(?:^|\n)\s*(?:import|export)\b[^;]*?from\s*['"](\.[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.[^'"]+)['"]/g
    let m
    while ((m = re.exec(code))) await ir(join(dirname(f), m[1] || m[2]))
    // Un import DESNUDO que se quedó sin reescribir tampoco resuelve en el navegador.
    const desnudo = /(?:^|\n)(?:import|export)\b[^;'"]*?(?:from\s*)?['"](@dotrino\/[^'"]+)['"]/g
    while ((m = desnudo.exec(code))) rotos.push(`${f} → ${m[1]}`)
  }
  for (const e of entradas) await ir(e)
  if (rotos.length) {
    throw new Error('unresolved imports (the service worker would not start):\n  ' +
      rotos.map((f) => f.replace(here + '/', '')).join('\n  '))
  }
  return visto.size
}

const cuantos = await verificarGrafo([
  join(here, 'src/background.js'),
  // La página SANDBOX es otra entrada: de ella cuelga el WASM de OPAQUE, y si su import no
  // resuelve no arranca en silencio — es un iframe oculto, no se ve que falta.
  join(here, 'src/opaque-sandbox.js'),
  join(here, 'src/content.js'),
  join(here, 'src/detect.js'),
  join(here, 'src/ui.js'),
  join(here, 'src/popup.js'),
  join(here, 'src/manager.js'),
  // La pestaña que ES la bóveda: entra por sí sola, no cuelga del gestor.
  join(here, 'src/vault-tab.js'),
  join(here, 'src/profile.js'),
  join(here, 'src/save-prompt.js'),
  join(here, 'src/field-modal.js'),
  join(here, 'src/approve.js'),
])
console.log(`graph: ${cuantos} files and every import resolves`)
