// Service worker: los PERFILES de esta extensión y la bóveda de cada uno.
//
// **Un perfil es una bóveda.** Igual que en el resto del ecosistema, este navegador
// puede tener varios y no se ven entre ellos: la personal y la del trabajo conviven sin
// mezclarse, y lo que ves en un sitio es lo del perfil ACTIVO.
//
// El primero nace solo, al instalar: su bóveda es esta extensión. Guarda aquí, cifrado
// con una llave que ni este código puede sacar — sin emparejar nada, sin abrir otra
// pestaña, sin daemon. Es la regla del ecosistema aplicada donde se nota: el aparato
// cumple el rol cuando no hay pieza dedicada, y el primer minuto de un gestor no puede
// ser pedirle al usuario un código que no tiene.
//
// Conectar una bóveda de verdad (el daemon, o `vault.dotrino.com/vault`) AÑADE un perfil,
// no reemplaza el que había: sigues teniendo el propio, y encima el nuevo. Ese es el
// upgrade — las contraseñas en un solo sitio para todos tus navegadores, y sobreviven a
// desinstalar esto.
//
// Cada perfil lleva lo suyo de punta a punta: su llave de la bóveda, su identidad de
// aparato y su par de cifrado. Dos bóvedas no ven el mismo aparato, y por tanto no
// pueden cruzar lo que hace uno con lo que hace el otro.

import { WebSocketProxyClient } from './vendor/proxy-client/index.js'
import { SealedVault } from './vendor/passmanager/vault/sealed.js'
import { LocalVault } from './vendor/passmanager/vault/local.js'
import { GuardedVault } from './vendor/passmanager/vault/guard.js'
import { SealedLocalVault } from './vendor/passmanager/vault/sealed-local.js'
import { SealedStore, KEY as SEALED_KEY } from './vendor/passmanager/sealed/store.js'
import { makeRecovery, openRecovery, hasRecovery, recoveryPubOf } from './vendor/passmanager/sealed/recovery.js'
import { convertToSealed } from './vendor/passmanager/sealed/convert.js'
import { profileKeys } from './vendor/passmanager/sealed/keys.js'
import { verifyDeviceSig } from './vendor/identity/capabilities.js'
import { samePubkey } from './vendor/passmanager/pubkey.js'
import { ApprovalGate } from './vendor/passmanager/vault/approval.js'
import { SealedResponder } from './vendor/passmanager/vault/sealed-responder.js'
import { replyError } from './vendor/passmanager/transport/protocol.js'
import { ProxyTransport } from './vendor/passmanager/transport/proxy.js'
import { ownMessages } from './vendor/remote-agent/own.js'
import { identitySealing } from './vendor/passmanager/transport/sealed.js'
import { SessionCache } from './vendor/passmanager/session-cache.js'
import { VaultError, CODES } from './vendor/passmanager/vault/errors.js'
import {
  createCredential, signAssertion, credentialMatches, b64urlDecode,
} from './vendor/passmanager/webauthn.js'
import { parseInvite } from './vendor/vault/invite.js'
import { entryWho } from './vendor/passmanager/model.js'
import { fieldHasher } from './vendor/passmanager/crypto.js'
import { KINDS } from './vendor/passmanager/fields.js'
import { generatePassword } from './vendor/passmanager/generate.js'
// La misma regla de identidad que usa la página: la clase si se reconoce, y si no la
// etiqueta. Dos ideas distintas de qué es «el mismo campo» sería un campo duplicado.
import { fieldKey, fieldOffers } from './detect.js'
import { t, pickLang, KIND_LABEL } from './i18n.js'
// Estático a propósito: un service worker no admite `import()` dinámico.
import { identity, identityCore } from './identity-core.js'
import { avatarPaint } from './vendor/identity/avatar.js'

const PROXY_URL = 'wss://proxy.dotrino.com'

/** Cada perfil guarda lo suyo aparte: sin esto, dos bóvedas propias se pisarían. */
const keyFor = (id, name) => `${name}/${id}`

const store = {
  async get (k) { return (await chrome.storage.local.get(k))[k] },
  async set (k, v) { await chrome.storage.local.set({ [k]: v }) },
  async del (k) { await chrome.storage.local.remove(k) },
}

// Lo abierto del perfil ACTIVO. Cambiar de perfil lo tira todo: nada de un cliente
// conectado con la identidad de otro.
let client = null
let transport = null
let vault = null
let vaultOf = null      // el id de perfil al que corresponde `vault`

/**
 * La llave de la bóveda propia: un `CryptoKey` NO EXTRAÍBLE en IndexedDB.
 *
 * En `chrome.storage.local` no cabe —serializa a JSON, y una llave serializada es una
 * llave que se puede copiar—. IndexedDB la CLONA sin exportarla, así que no existe en
 * ninguna forma legible: ni este código puede sacarla. Lo que implica y hay que decirlo:
 * si desinstalas la extensión, la bóveda se va con ella. Para eso está exportar, y para
 * eso el daemon es el sitio de lo que quieres conservar pase lo que pase.
 */
const KEYDB = 'dotrino-passmanager'

function keyStore (mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(KEYDB, 1)
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains('kv')) open.result.createObjectStore('kv')
    }
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('kv', mode)
      const req = fn(tx.objectStore('kv'))
      req.onsuccess = () => { resolve(req.result); db.close() }
      req.onerror = () => { reject(req.error); db.close() }
    }
  })
}

async function ownKey (id) {
  const k = keyFor(id, 'cek')
  const saved = await keyStore('readonly', s => s.get(k))
  // Se comprueba QUÉ hay guardado, no solo que haya algo: un valor de otra versión
  // revienta dentro de WebCrypto con un error que no dice de dónde viene.
  if (saved instanceof CryptoKey) return saved
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  await keyStore('readwrite', s => s.put(key, k))
  return key
}

/**
 * El almacén de UN perfil. Es el mismo `chrome.storage.local` con las claves
 * separadas: sin esto, dos perfiles propios escribirían sus entradas encima.
 */
function storeFor (id) {
  return {
    async get (k) { return store.get(keyFor(id, k)) },
    async set (k, v) { return store.set(keyFor(id, k), v) },
    async del (k) { return store.del(keyFor(id, k)) },
  }
}

/** La bóveda propia de un perfil. Las entradas van cifradas: su sitio es el storage. */
async function ownVault (id) {
  const v = new LocalVault(storeFor(id))
  v.unlock(await ownKey(id))
  return v
}

// --- la bóveda propia, en el formato SELLADO ---------------------------------
//
// Es la cuarta y última de las bóvedas del ecosistema (`sealed-passwords.md` §2.7), y la
// que se parece menos a las otras tres: aquí **no hay un cartero y un aparato, hay uno
// solo**. Esta extensión guarda sus contraseñas y es también quien las lee.
//
// Eso cambia una cosa, y se dice para que nadie la lea como un descuido: en las otras
// tres la bóveda NUNCA está entre los destinatarios, porque hay alguien más a quien
// entregarle lo suyo. Aquí ese alguien es ella misma, así que **sí se envuelve para sí
// misma**. Excluirse dejaría una bóveda que solo se abre escribiendo la contraseña en cada
// campo que rellenas, que no es más segura: es inusable, y una inusable se apaga.
//
// Lo que SÍ gana, y por eso se hace:
//
//   · **el mismo formato que las otras tres** — lo que escribe una lo abre otra, que es la
//     regla de las cuatro versiones y lo único que no se comprueba mirando una sola;
//   · **una copia de recuperación** bajo contraseña, que antes no existía: si esta
//     extensión se va (se desinstala, se borra el perfil del navegador), lo guardado se
//     podía perder entero y ahora no;
//   · y **destinatarios por entrada**, que es lo que hace falta para que un aparato del
//     acta pueda pedirle credenciales a esta bóveda el día que se cablee.

const RECOVERY_OF = (id) => `passmanager/recovery/${id}`

/**
 * Quién puede abrir lo de esta bóveda: los del acta con el permiso, **y ella misma
 * siempre**.
 *
 * Lo segundo no es una excepción cómoda: `passwords` es el permiso que deja a OTRO aparato
 * pedirle credenciales a una bóveda, y aquí el aparato es la bóveda. Pedírselo a sí misma
 * no querría decir nada — y de hecho no lo tiene, porque en su propia cuenta este
 * navegador es el master y nació con los permisos de siempre. Sin esto, convertir dejaba
 * una bóveda que ni ella puede abrir (`not-yours` al pedir la llave del perfil).
 */
async function ownRecipientsOf (kind) {
  // Las dos generaciones (la normal y la de las passkeys) van a los mismos: `passwords`
  // cubre también las passkeys desde 2026-10-16.
  const cap = 'passwords'
  const { members } = await (await identityCore()).handlers.profileMembers({})
  const lista = (members || [])
    .filter((m) => m.encPub && ((m.caps || []).includes(cap) || m.isMe))
    .map((m) => ({ pub: m.pub, encPub: m.encPub }))
  if (!lista.length) {
    throw new VaultError(CODES.NOT_ALLOWED,
      'this browser has no encryption key in its own record: there is nobody to wrap for')
  }
  return lista
}

/**
 * LAS ESCRITURAS DEL ALMACÉN SELLADO, EN FILA.
 *
 * Cada escritura lee el estado entero, lo cambia y lo vuelve a guardar. Con un solo
 * escritor a la vez eso basta; desde que la pestaña de bóveda atiende a otros aparatos,
 * lo que guarda el equipo prestado y lo que guardas aquí pueden coincidir — y la segunda
 * escritura pisaría a la primera con el estado de antes. Una entrada perdida sin error.
 */
let sealedLine = Promise.resolve()
const inLine = (fn) => {
  const run = sealedLine.then(fn, fn)
  sealedLine = run.catch(() => {})
  return run
}
const SEALED_WRITES = ['putSealed', 'patchSealed', 'remove', 'setProfile', 'rewrapAll']

/**
 * UN almacén sellado por perfil, y el mismo para todos: la bóveda propia, la conversión y
 * lo que llega por la pestaña. Dos instancias sobre la misma clave serían dos filas.
 */
const sealedStores = new Map()

function sealedStoreOf (id) {
  if (sealedStores.has(id)) return sealedStores.get(id)
  const sealed = new SealedStore(storeFor(id), {
    recipients: ownRecipientsOf,
    // Sin copia de recuperación la bóveda funciona igual, sellada solo a los aparatos del
    // acta: el aviso se ve, pero no bloquea (dueño, 2026-09-24). En cuanto la hay, toda
    // envoltura lleva la suya.
    recovery: async () => hasRecovery(await storeFor(id).get(RECOVERY_OF(id))),
    // Quién puede escribir aquí: este mismo navegador —es SU bóveda— o un aparato del
    // acta con `passwords`. Lo de «o él mismo» es por lo mismo que arriba: `passwords` es
    // el permiso para pedirle a OTRO, y en su propia cuenta este navegador es el master y
    // no lo lleva. La firma se comprueba en los dos casos; lo que cambia es quién vale.
    //
    // El núcleo se pide en cada llamada y no se guarda: cambiar de perfil lo rearranca, y
    // uno guardado aquí contestaría con el acta de otra cuenta.
    verifyAuthor: async ({ body, author }) => {
      const { members } = await (await identityCore()).handlers.profileMembers({})
      const m = (members || []).find((x) => samePubkey(x.pub, author?.pub))
      if (!m || !((m.caps || []).includes('passwords') || m.isMe)) return false
      return verifyDeviceSig({ publickey: author.pub, data: body, signature: author.sig })
    }
  })
  for (const k of SEALED_WRITES) {
    const original = sealed[k].bind(sealed)
    sealed[k] = (...args) => inLine(() => original(...args))
  }
  sealedStores.set(id, sealed)
  return sealed
}

/** A quién se le envuelve en la bóveda propia. `recoveryPub: null` = aún sin copia. */
async function ownRecipients (rec) {
  return {
    recoveryPub: recoveryPubOf(rec),
    main: await ownRecipientsOf('main'),
    passkeys: await ownRecipientsOf('passkeys')
  }
}

/**
 * PASAR AL FORMATO SELLADO, sin pedir nada. La copia de recuperación ya no es condición:
 * si todavía no la hay, se sella solo a los aparatos del acta y se añade después
 * (`ownConvert`). Una conversión a la vez por perfil: dos a la par estrenarían dos llaves
 * de perfil y dejarían media bóveda con la anterior.
 */
const converting = new Map()
function ensureSealed (id) {
  if (converting.has(id)) return converting.get(id)
  const run = (async () => {
    const sealed = sealedStoreOf(id)
    if (await sealed.sealed()) return
    const core = await identityCore()
    const store = storeFor(id)
    const rec = await store.get(RECOVERY_OF(id))
    const miPub = await identity.publickey()
    await convertToSealed({
      store,
      sealed,
      cek: await ownKey(id),
      recipients: await ownRecipients(rec),
      author: { publickey: miPub, sign: (b) => core.handlers.signData({ data: b }) },
      dropOldKey: () => keyStore('readwrite', (s) => s.delete(keyFor(id, 'cek'))),
      legacyKey: 'passmanager/entries/v1'
    })
    dropOpen()
  })().finally(() => converting.delete(id))
  converting.set(id, run)
  return run
}

/** La bóveda sellada de un perfil propio. Si seguía en el formato viejo, se convierte aquí. */
async function ownSealed (id) {
  await ensureSealed(id)
  const core = await identityCore()
  const rec = await storeFor(id).get(RECOVERY_OF(id))
  const sealed = sealedStoreOf(id)
  const miPub = await identity.publickey()
  const openSealed = ({ wrap, envelope }) => core.handlers.openSealedValue({ wrap, envelope })
  const author = { publickey: miPub, sign: (b) => core.handlers.signData({ data: b }) }
  const recipients = async () => ownRecipients(await storeFor(id).get(RECOVERY_OF(id)))
  const keys = async () => {
    const { envelope, wrap } = await sealed.profile({ pub: miPub })
    return profileKeys(await openSealed({ wrap, envelope }))
  }
  const vault = new SealedLocalVault(sealed, { readerPub: miPub, openSealed, author, recipients, keys })
  return { sealed, rec, vault }
}

/**
 * LA CONTRASEÑA DE RECUPERACIÓN, que llega cuando el usuario quiera. Crea la copia (o
 * comprueba la que hay) y le añade la envoltura `#recovery` a todo lo ya guardado, con la
 * llave de esta extensión, que está entre los destinatarios de todo.
 */
async function ownConvert ({ password } = {}) {
  const prof = await activeProfile()
  if (prof.kind !== 'own') throw new VaultError(CODES.NOT_ALLOWED, 'this account has no vault of its own')
  const core = await identityCore()
  const store = storeFor(prof.id)
  let rec = await store.get(RECOVERY_OF(prof.id))
  if (!hasRecovery(rec)) {
    const hecha = await makeRecovery({ password })
    rec = hecha.record
    await store.set(RECOVERY_OF(prof.id), rec)
  } else {
    // Ya había copia: se comprueba que la contraseña es la suya antes de seguir.
    await openRecovery({ record: rec, password })
  }
  await ensureSealed(prof.id)
  const r = await sealedStoreOf(prof.id).addRecovery({
    recoveryPub: recoveryPubOf(rec),
    holder: { pub: await identity.publickey(), rewrapFor: (x) => core.handlers.rewrapFor(x) }
  })
  if (r.failed.length) {
    throw new VaultError(CODES.UNKNOWN, `could not add the recovery copy to ${r.failed.length} generation(s): ${r.failed[0].error}`)
  }
  dropOpen()
  const { entries } = await sealedStoreOf(prof.id).stats()
  return { ok: true, entries }
}

/** ¿Falta la contraseña de recuperación? Lo preguntan las pantallas para enseñar el aviso. */
async function ownNeedsConvert () {
  const prof = await activeProfile()
  if (prof.kind !== 'own') return { needs: false }
  return { needs: !hasRecovery(await storeFor(prof.id).get(RECOVERY_OF(prof.id))) }
}

/**
 * La propia CON LA PUERTA PUESTA, que es la única forma en que el gestor la ve.
 *
 * Las tres bóvedas del ecosistema tienen que funcionar igual (dueño, 2026-08-29), y esta
 * era la excepción: entregaba una contraseña sin preguntarle a nadie, porque no hay
 * transporte de por medio y por tanto no pasaba por `VaultResponder`, que es donde vive
 * la política. Ahora pasa por la misma `ApprovalGate` y con el mismo criterio: `get` —lo
 * que saca de la bóveda algo privado— pide autorización; buscar y guardar, no.
 *
 * **Se pregunta CADA VEZ, y es temporal.** El modelo del ecosistema es una aprobación
 * por aparato (§2.0), pero aquí el aparato que pide es este mismo navegador: recordarla
 * sería un solo clic que apaga la pregunta para siempre. Mientras el proceso no esté
 * asentado, se ve; automatizarlo viene después, y cuando venga es en los permisos del
 * aparato, no en una regla nueva de aquí.
 */
async function ownGuarded (id) {
  // Nunca se sirve con la llave vieja: `ownSealed` convierte antes de devolver nada.
  const { vault: inner } = await ownSealed(id)
  const gate = new ApprovalGate({
    ask: ({ op, payload }) => askApproval({ op, payload, vault: inner }),
    remember: false,
  })
  return new GuardedVault(inner, { gate })
}

// --- la pregunta de la bóveda -------------------------------------------------
//
// El daemon la hace en su consola y la pestaña del vault en su propia página. Aquí la
// bóveda no tiene página propia, así que la pregunta sale en la pantalla de la extensión
// que el usuario tenga delante —el popup, el modal de un campo, el aviso de guardar— y,
// si no hay ninguna, en una ventana de la extensión abierta para eso.
//
// **Nunca en la página.** Todas esas pantallas son del origen `chrome-extension://`: si
// la pregunta la pudiera dibujar el sitio, podría dibujarla cuando quisiera y
// contestarse que sí solo.
//
// Quien decide sigue siendo esto: las pantallas dibujan y devuelven el clic.

const APPROVAL_PORT = 'pm-approval'
// Sin respuesta no se entrega nada. El tope existe para no dejar una petición colgada
// para siempre si la pantalla que preguntaba se fue sin decir nada.
const APPROVAL_TIMEOUT_MS = 3 * 60 * 1000

const askHosts = []            // pantallas enchufadas que pueden dibujar la pregunta
const askOpen = new Map()      // rid → { q, done, at, timer }
let askSeq = 0
let askWindow = null

/** A quién se le pide que la dibuje: lo que el usuario está mirando, y la ventana al final. */
function pickHost () {
  const vivos = askHosts.filter(h => h.visible)
  const pantallas = vivos.filter(h => !h.standalone)
  return pantallas[pantallas.length - 1] || vivos[vivos.length - 1] || null
}

function offerAsk (rid) {
  const p = askOpen.get(rid)
  if (!p) return
  const h = pickHost()
  p.at = h || null
  if (h) {
    try { h.port.postMessage({ t: 'ask', rid, q: p.q }); return } catch (_) { p.at = null }
  }
  openAskWindow()
}

function settleAsk (rid, ok) {
  const p = askOpen.get(rid)
  if (!p) return
  askOpen.delete(rid)
  clearTimeout(p.timer)
  // Las demás pantallas quitan la pregunta: contestada en una, contestada en todas.
  for (const h of askHosts) { try { h.port.postMessage({ t: 'done', rid }) } catch (_) {} }
  p.done(!!ok)
}

// EN UN TELÉFONO NO HAY VENTANAS. Firefox para Android no trae `chrome.windows`, y abrir una
// ventana emergente allí no tiene sentido: la pregunta sale en una PESTAÑA. `askWindow` guarda
// entonces el id de la pestaña, y se sabe cuál de las dos cosas es por `askIsTab`.
let askIsTab = false

async function openAskWindow () {
  if (askWindow != null) {
    try {
      if (askIsTab) await chrome.tabs.update(askWindow, { active: true })
      else await chrome.windows.update(askWindow, { focused: true })
      return
    } catch (_) { askWindow = null }
  }
  const url = chrome.runtime.getURL('src/approve.html')
  try {
    if (chrome.windows?.create) {
      const w = await chrome.windows.create({ url, type: 'popup', width: 380, height: 300, focused: true })
      askWindow = w.id; askIsTab = false
    } else {
      const t = await chrome.tabs.create({ url, active: true })
      askWindow = t.id; askIsTab = true
    }
  } catch (_) { /* sin ventana no hay a quién preguntar: caduca y se toma como un no */ }
}

chrome.windows?.onRemoved.addListener(id => { if (!askIsTab && id === askWindow) askWindow = null })
chrome.tabs.onRemoved.addListener(id => { if (askIsTab && id === askWindow) askWindow = null })

/**
 * LA BÓVEDA ENLAZADA TARDA: casi siempre es que pidió tu aprobación en el teléfono. La
 * pregunta sale allí, no aquí, así que lo único que se puede hacer desde la extensión es
 * DECIRLO: cada pantalla abierta enseña qué hacer mientras quede alguna petición lenta.
 * Una respuesta normal llega antes del umbral y no enseña nada.
 */
const REMOTE_WAIT_MS = 1500
let remoteSlow = 0
/**
 * LAS ÚNICAS QUE PUEDEN PEDIR APROBACIÓN (`sealed-responder.js`, `#needsApproval`): sacar un
 * campo privado (`get`) y cambiar o quitar una passkey (`put`, `patch`, `remove`). Buscar qué
 * hay para un sitio (`find`, `views`, `passkey`…) no la pide nunca, y contarlas hacía saltar
 * el aviso en páginas con muchos campos (Salesforce: una búsqueda por campo, alguna lenta)
 * sin que hubiera nada que aprobar.
 */
const MAY_ASK = new Set(['pm2.get', 'pm2.put', 'pm2.patch', 'pm2.remove'])

function tellRemoteWait (h) {
  const m = { t: 'remote-wait', on: remoteSlow > 0 }
  for (const x of h ? [h] : askHosts) { try { x.port.postMessage(m) } catch (_) {} }
}

function watchSlowRequests (tr) {
  const request = tr.request.bind(tr)
  tr.request = (op, payload) => {
    if (!MAY_ASK.has(op)) return request(op, payload)
    let slow = false
    const timer = setTimeout(() => { slow = true; remoteSlow++; tellRemoteWait() }, REMOTE_WAIT_MS)
    const end = () => { clearTimeout(timer); if (slow) { remoteSlow--; tellRemoteWait() } }
    const p = request(op, payload)
    p.then(end, end)
    return p
  }
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== APPROVAL_PORT) return
  const h = { port, visible: true, standalone: false }
  askHosts.push(h)

  port.onMessage.addListener(m => {
    if (m?.t === 'hello' || m?.t === 'visible') {
      h.visible = m.visible !== false
      if (m.t === 'hello') h.standalone = !!m.standalone
      if (m.t === 'hello' && remoteSlow > 0) tellRemoteWait(h)
      // Solo recoge lo que NO tiene dónde dibujarse: es cómo llega la pregunta a la
      // ventana recién abierta. Lo que ya está en pantalla se queda donde está — moverlo
      // dejaría la pregunta pintada en un sitio y contestándose en otro.
      for (const [rid, p] of askOpen) if (!p.at) offerAsk(rid)
    }
    if (m?.t === 'answer') settleAsk(m.rid, m.ok)
    // `ping` no hace nada aquí a propósito: el tráfico por el puerto es lo que mantiene
    // despierto al worker mientras la pregunta está en pantalla.
  })

  port.onDisconnect.addListener(() => {
    const i = askHosts.indexOf(h)
    if (i >= 0) askHosts.splice(i, 1)
    // Irse sin contestar es decir que no. La pregunta NO persigue al usuario a la
    // siguiente pantalla: aparecer sola en un modal que se abre después, preguntando por
    // algo que se pidió hace rato, es la mejor forma de que la gente apruebe sin mirar.
    for (const [rid, p] of askOpen) if (p.at === h) settleAsk(rid, false)
  })
})

/**
 * PREGUNTAR. Devuelve `true` solo si alguien pulsó que sí.
 *
 * La bóveda se lee a sí misma para saber CÓMO se llama lo que se le pide: sin un nombre,
 * la pregunta es «¿autorizas algo?», que no es una pregunta. Lo que viaja a la pantalla
 * es la mitad pública de la entrada (§4.0.2) — nunca el valor guardado.
 */
async function askApproval ({ op, payload, vault, device = '' }) {
  // `device`: QUIÉN pide, cuando no es este navegador (lo que llega por la pestaña de
  // bóveda desde otro aparato de la cuenta).
  const q = { op, who: '', title: '', site: '', device }
  try {
    const e = await vault.get(payload?.id)
    q.who = entryWho(e)
    q.title = e.title || ''
    q.site = (e.sites || [])[0] || ''
  } catch (_) { /* si no se puede nombrar, se pregunta igual */ }

  const rid = `a${++askSeq}`
  return new Promise(resolve => {
    let listo = false
    const done = (ok) => { if (!listo) { listo = true; resolve(ok) } }
    const timer = setTimeout(() => settleAsk(rid, false), APPROVAL_TIMEOUT_MS)
    askOpen.set(rid, { q, done, at: null, timer })
    offerAsk(rid)
  })
}

/**
 * EL SELLADO de lo que sale y entra: la llave de cifrado del PERFIL, la misma que la
 * bóveda conoce por el acta. Antes había aquí un par aparte, inventado por el gestor y
 * repartido a mano en un código; con el emparejamiento del ecosistema no hace falta —
 * la llave de cifrado viaja en el enrolamiento como la de cualquier otro aparato.
 *
 * Es un adaptador y no una llave suelta porque la privada NO SALE de la identidad: se
 * le pide que abra, no que la entregue.
 *
 * Lo arma el PILAR (`identitySealing`), que es la MISMA pieza que usa la bóveda-en-pestaña
 * de `vault.dotrino.com/vault` al otro lado. Estaba escrito aquí y allí, y son las dos
 * puntas del mismo sobre: dos copias es una que se queda atrás, y eso no falla
 * ruidosamente — la petición sale, al otro lado «no es para mí», y desde fuera se ve como
 * que nadie respondió.
 */
const sealing = identitySealing(identity)

/**
 * Recuerdo de lo que la bóveda YA entregó, en memoria de sesión: entrar tres veces al
 * mismo sitio en una tarde no debería ser tres aprobaciones en el teléfono.
 *
 * `chrome.storage.session` nunca toca el disco y se vacía al cerrar el navegador. No es
 * la caché descartada del diseño (§3.1): aquí no hay llave ni copia de la bóveda, solo
 * lo poco que ya pasó por delante.
 */
const cache = new SessionCache({
  async get (k) { return (await chrome.storage.session.get(k))[k] },
  async set (k, v) { await chrome.storage.session.set({ [k]: v }) },
})

// --- perfiles: los del ECOSISTEMA, no unos inventados aquí ---------------------
//
// La lista, cuál está activo y la llave de cada uno son de `@dotrino/identity`: el mismo
// multi-perfil que el resto del ecosistema, con su acta y sus delegaciones, corriendo
// dentro del service worker (`identity-core.js`). Lo que el gestor añade encima es una
// sola cosa por perfil: DÓNDE guarda — en su propia bóveda aquí, o en una conectada.

/**
 * Lo que el gestor sabe de un perfil. Sin registro, es de los que guardan aquí.
 *
 * **Una cuenta en la que se ENTRÓ con usuario y contraseña es siempre `linked`.** Por
 * definición su bóveda está en otra parte —la que atendió el inicio de sesión—, y tratarla
 * como propia le daba una bóveda vacía y sin convertir en este navegador: «no puedo hablar
 * con tu bóveda» mientras la de verdad estaba abierta en la otra punta.
 */
async function pmOf (id, { login = null } = {}) {
  const saved = await store.get(`passmanager/profile/${id}`)
  if (login) return { ...(saved || {}), kind: 'linked' }
  return saved || { kind: 'own' }
}

const setPmOf = (id, v) => store.set(`passmanager/profile/${id}`, v)

/** El inicio de sesión del perfil `id`, o `null` si no se entró con contraseña. */
async function loginOf (id) {
  const list = await (await identityCore()).handlers.listProfiles()
  return list.find((p) => p.id === id)?.login || null
}

async function activeProfile () {
  const cur = await identity.current()
  const pm = await pmOf(cur.id, { login: await loginOf(cur.id) })
  return { id: cur.id, label: cur.name || null, ...pm }
}

/** Cerrar lo abierto: era del perfil de antes y no se reutiliza con otra identidad. */
function dropOpen () {
  forgetFinds()
  transport = null
  vault = null
  vaultOf = null
  try { client?.close?.() } catch (_) {}
  client = null
  dropOwn()
}

// --- LAS CUENTAS EN LAS QUE SE ENTRÓ CON CONTRASEÑA, recordadas ----------------------
//
// Una cuenta de paso se va al cerrar el navegador, y «Salir» la quita. Lo que se queda es su
// DIRECCIÓN (`ana@AB12-CD34-EF56`), para que el selector de perfiles la siga ofreciendo y
// elegirla pida la contraseña otra vez (dueño, 2026-09-21: «recordar el perfil que accedió
// con contraseña para pedirla si está deslogueado»).
//
// La dirección no es secreta: dice DÓNDE está la cuenta, no quién eres. La contraseña no se
// guarda en ninguna parte, ni las llaves: volver a entrar es volver a hacer OPAQUE.

const KNOWN_LOGINS = 'passmanager/known-logins'
/** El id con el que una cuenta cerrada viaja en la lista: no es un perfil, es una dirección. */
const CLOSED = 'login:'

async function knownLogins () {
  return (await store.get(KNOWN_LOGINS)) || []
}

async function rememberLogin ({ address, user } = {}) {
  if (!address) return
  const list = (await knownLogins()).filter((x) => x.address !== address)
  list.push({ address, user: user || '', at: Date.now() })
  await store.set(KNOWN_LOGINS, list)
}

/** Olvidar una dirección: deja de salir en el selector. La cuenta en la bóveda no se toca. */
async function forgetLogin ({ address } = {}) {
  await store.set(KNOWN_LOGINS, (await knownLogins()).filter((x) => x.address !== address))
  return status()
}

async function listProfiles () {
  const list = await identity.profiles()
  const abiertas = new Set(list.map((p) => p.login?.address).filter(Boolean))
  const lang = pickLang()
  // Las recordadas que NO están abiertas, detrás de las de verdad. No tienen llave ni
  // perfil: son una dirección, y elegirlas lleva a entrar (`useProfile`).
  const cerradas = (await knownLogins())
    .filter((k) => !abiertas.has(k.address))
    .map((k) => ({
      id: CLOSED + k.address,
      label: t(lang, 'closedLogin', k.user || k.address),
      avatar: null,
      pubkey: null,
      current: false,
      kind: 'linked',
      closed: { address: k.address, user: k.user || '' },
    }))
  return [...await Promise.all(list.map(async p => ({
    id: p.id,
    label: p.name || null,
    avatar: p.avatar || null,
    // LA PÚBLICA DEL PERFIL. No es un adorno: de ella derivan el identicon los componentes
    // del ecosistema (el botón de la barra, el selector), y sin ella se quedan con la
    // silueta genérica. El núcleo la trae y aquí se estaba tirando.
    pubkey: p.pubkey || null,
    current: !!p.current,
    kind: (await pmOf(p.id, { login: p.login })).kind,
    // Un perfil que se abrió con usuario y contraseña se dice: es lo que hace que el menú
    // del botón de perfil ponga «Salir» en vez de «Iniciar sesión». Se estaba tirando aquí,
    // así que en la extensión no había forma de salir.
    ...(p.login ? { login: p.login } : {}),
  }))), ...cerradas]
}

/**
 * EL ICONO DE LA EXTENSIÓN ES EL DEL PERFIL ACTIVO (dueño, 2026-11-08: «que cambie al cambiar
 * el perfil»). Con varios perfiles, la barra del navegador dice en cuál estás sin abrir nada.
 *
 * Un service worker no rasteriza SVG, y `action.setIcon` pide píxeles: el identicon se pinta
 * en un OffscreenCanvas con `avatarPaint` de `@dotrino/identity/avatar` —la misma geometría que
 * el avatar del menú, no una copia—. Una foto propia (PNG/JPEG) se decodifica y se recorta en
 * círculo. Sin perfil activo, el icono de la extensión.
 */
const ICON_SIZES = [16, 24, 32]
const DEFAULT_ICON = { 16: '/icons/icon-16.png', 32: '/icons/icon-32.png' }

/** Una foto que se puede decodificar en un worker (un SVG no: ese es el identicon). */
const isRaster = (src) => typeof src === 'string' && /^data:image\/(png|jpe?g|webp|gif)[;,]/.test(src)

async function profileIconPixels (prof, size) {
  const canvas = new OffscreenCanvas(size, size)
  const ctx = canvas.getContext('2d')
  if (isRaster(prof.avatar)) {
    const bmp = await createImageBitmap(await (await fetch(prof.avatar)).blob())
    ctx.beginPath()
    ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2)
    ctx.clip()
    ctx.drawImage(bmp, 0, 0, size, size)
  } else {
    avatarPaint(ctx, prof.pubkey, { size })
  }
  return ctx.getImageData(0, 0, size, size)
}

async function paintProfileIcon () {
  // Un navegador que no enseña el icono de la extensión puede no traer `setIcon` (en un
  // teléfono la extensión suele ser una entrada del menú): ahí no hay nada que pintar.
  if (!chrome.action.setIcon) return
  const cur = (await identity.profiles()).find((p) => p.current)
  if (!cur || (!isRaster(cur.avatar) && !cur.pubkey)) return chrome.action.setIcon({ path: DEFAULT_ICON })
  const imageData = {}
  for (const size of ICON_SIZES) imageData[size] = await profileIconPixels(cur, size)
  await chrome.action.setIcon({ imageData })
}

/** Las operaciones después de las cuales el perfil activo —o su foto— puede ser otro. */
const PROFILE_OPS = new Set(['profile-add', 'profile-use', 'profile-set', 'profile-remove',
  'id.adoptLogin', 'id.logoutLogin', 'id.joinProfile', 'identity-refresh'])

const repaintIcon = () => paintProfileIcon().catch((e) => console.error('passmanager: could not paint the profile icon:', e))
repaintIcon()

/**
 * Otro perfil con su bóveda en esta misma extensión. La personal y la del trabajo sin
 * mezclarse, sin que ninguna de las dos necesite nada fuera del navegador.
 */
async function addProfile ({ label } = {}) {
  const p = await identity.create(label)
  await setPmOf(p.id, { kind: 'own' })
  dropOpen()
  await cache.forget()
  return status()
}

async function useProfile ({ id }) {
  // Una cuenta cerrada no se «usa»: se vuelve a entrar en ella. Se abre la pantalla de
  // entrar con la dirección puesta, y solo falta la contraseña.
  if (String(id || '').startsWith(CLOSED)) {
    const address = String(id).slice(CLOSED.length)
    await chrome.tabs.create({ url: chrome.runtime.getURL('src/manager.html') + '#view=login&address=' + encodeURIComponent(address) })
    return status()
  }
  await identity.use(id)
  dropOpen()
  await cache.forget()
  return status()
}

async function renameProfile ({ id, label }) {
  await identity.rename(id, label)
  return status()
}

/**
 * EL PERFIL COMPLETO del que está activo: nombre, foto, redes y datos.
 *
 * Es lo que le falta a `<dotrino-profile mode="self">` para poder editar — lo demás
 * (la lista, cambiarse, borrar, renombrar) ya estaba. Sale del núcleo de identidad tal
 * cual, sin recortar: lo que decide qué se comparte es el `visible` de cada dato, y eso
 * es del propio registro, no de quien lo enseña.
 */
const getProfile = () => identity.getMe()

/**
 * Y guardarlo. Es un PATCH: lo que no venga no se toca — el editor manda solo el campo
 * que cambiaste, y pisar el resto con lo que la pantalla tuviera en memoria es cómo se
 * pierde una foto por editar un teléfono.
 */
const setProfile = ({ patch } = {}) => identity.updateMe(patch || {})

/**
 * Quitar un perfil. Se lleva TODO lo suyo —la identidad la borra el núcleo, la bóveda la
 * borramos aquí—: si quedara algo, «lo quité» sería mentira.
 */
async function removeProfile ({ id }) {
  // Quitar una cuenta cerrada es olvidar su dirección: aquí no queda nada más suyo.
  if (String(id || '').startsWith(CLOSED)) return forgetLogin({ address: String(id).slice(CLOSED.length) })
  sealedStores.delete(id)
  if (serving?.pid === id) serving = null
  await store.del(keyFor(id, 'passmanager/entries/v1'))
  // Y lo sellado, que no se estaba borrando: quitar una cuenta dejaba sus sobres y su copia
  // de recuperación en el almacén, y «lo quité» no era verdad.
  await storeFor(id).del(SEALED_KEY)
  await storeFor(id).del(RECOVERY_OF(id))
  await store.del(`passmanager/profile/${id}`)
  try { await keyStore('readwrite', s => s.delete(keyFor(id, 'cek'))) } catch (_) {}
  await identity.remove(id)
  dropOpen()
  await cache.forget()
  return status()
}

// --- el punto del topbar: ¿la bóveda contesta? ------------------------------
//
// El topbar del ecosistema pinta, junto al botón de perfil, el estado del respaldo que le
// da `@dotrino/store` (`store.vault`). Aquí no hay `@dotrino/store`: las contraseñas de un
// perfil enlazado no se copian a ningún sitio, se le PIDEN a la bóveda. Así que lo que el
// punto dice aquí es lo único que importa en este gestor: si la bóveda está contestando.
//
// Se mide con las peticiones de verdad (cualquier respuesta, también un «no», es que la
// bóveda está ahí) y, cuando una página lo pide, con una sonda barata (`pm2.recipients`).
// Mismo formato que `store.vault`, para que el topbar no necesite saber de dónde sale.

/** Sin respuesta en este tiempo, la sonda dice que la bóveda no contesta. */
const PROBE_MS = 20_000
/** Una respuesta más reciente que esto vale: abrir el popup no vuelve a preguntar. */
const PROBE_FRESH_MS = 60_000
/** Estos códigos son de que no hubo nadie al otro lado; cualquier otro es una respuesta. */
const NO_ANSWER = new Set([CODES.UNREACHABLE, CODES.APPROVAL_TIMEOUT, CODES.UNSEALED, CODES.UNDECIPHERABLE, CODES.UNKNOWN])

let backup = { of: null, state: null, reason: null, error: null, lastSyncAt: 0 }
let probing = null

function setBackup (of, s) {
  backup = { of, state: null, reason: null, error: null, lastSyncAt: backup.of === of ? backup.lastSyncAt : 0, ...s }
  const msg = { t: 'vault-state', state: backupView() }
  try { chrome.runtime.sendMessage(msg).catch(() => {}) } catch (_) {}
}

function backupView () {
  const { state, reason, error, lastSyncAt } = backup
  return { state, reason, error, lastSyncAt: lastSyncAt || undefined, pending: 0 }
}

/** Apunta cómo acaba cada petición a la bóveda del perfil `of`. */
function watchBackup (tr, of) {
  const request = tr.request.bind(tr)
  tr.request = (op, payload) => {
    const p = request(op, payload)
    // Una conexión de un perfil que ya no es el activo no habla por el de ahora.
    const mine = () => vaultOf === of
    p.then(
      () => mine() && setBackup(of, { state: 'synced', lastSyncAt: Date.now() }),
      (e) => {
        if (!mine()) return
        if (NO_ANSWER.has(e?.code)) setBackup(of, { state: 'error', error: { code: e.code } })
        // Contestó, pero que NO: este aparato no tiene `passwords`. Contarlo como «al día»
        // escondía justo lo que hay que arreglar.
        else if (e?.code === CODES.DENIED) setBackup(of, { state: 'error', error: { code: 'unauthorized', reason: 'no-permission' } })
        else setBackup(of, { state: 'synced', lastSyncAt: Date.now() })
      }
    )
    return p
  }
}

/**
 * EL ESTADO PARA EL TOPBAR. Con `probe`, si no hay una respuesta reciente, pregunta a la
 * bóveda; con `retry`, además cierra la conexión de antes (es el botón «Reintentar»).
 */
async function vaultState ({ probe = false, retry = false } = {}) {
  const prof = await activeProfile()
  // La bóveda es esta extensión: no hay otra donde esté copiado.
  if (prof.kind === 'own') {
    setBackup(prof.id, { state: 'off', reason: 'not-paired' })
    return backupView()
  }
  if (backup.of !== prof.id) setBackup(prof.id, {})
  const fresh = backup.state === 'synced' && Date.now() - backup.lastSyncAt < PROBE_FRESH_MS
  if (!(probe || retry) || (fresh && !retry)) return backupView()
  if (!probing) {
    probing = (async () => {
      if (retry) dropOpen()
      setBackup(prof.id, { state: 'syncing' })
      let timer
      try {
        // EL TOPE CUENTA DESDE ANTES DE CONECTAR. Contaba después de `connect()`, así que
        // si algo se quedaba colgado ahí el estado no salía nunca de «Sincronizando…».
        const answer = (async () => {
          await connect()
          return transport.request('pm2.recipients', {})
        })()
        const late = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new VaultError(CODES.UNREACHABLE, 'the vault did not answer')), PROBE_MS)
        })
        await Promise.race([answer, late])
      } catch (e) {
        if (e?.code === CODES.NO_LINK) setBackup(prof.id, { state: 'off', reason: 'not-paired' })
        // `denied` es que la bóveda contesta pero a este aparato le falta el permiso
        // `passwords`: se arregla dándoselo, no volviendo a enlazar (topbar ≥ 0.17.4).
        else if (e?.code === CODES.DENIED) setBackup(prof.id, { state: 'error', error: { code: 'unauthorized', reason: 'no-permission' } })
        else if (e?.code === CODES.NOT_ALLOWED) setBackup(prof.id, { state: 'error', error: { code: 'unauthorized' } })
        else setBackup(prof.id, { state: 'error', error: { code: e?.code || CODES.UNREACHABLE } })
      } finally {
        clearTimeout(timer)
        probing = null
      }
    })()
  }
  await probing
  return backupView()
}

async function connect () {
  const prof = await activeProfile()
  if (vault && vaultOf === prof.id && (prof.kind === 'own' || client?._connected)) return vault

  // Perfil propio: la bóveda es esta extensión. Ni red ni espera — pero sí aprobación,
  // como cualquier otra bóveda del ecosistema.
  if (prof.kind === 'own') {
    vault = await ownGuarded(prof.id)
    vaultOf = prof.id
    return vault
  }

  // A DÓNDE se pide: a la bóveda con la que este perfil está emparejado, y eso lo dice
  // el pilar de identidad —no una nota que se guardara aquí—. La maestra `iss` es la
  // dirección en el proxio; su llave de cifrado sale del acta, como la de cualquier
  // miembro. Si no hay emparejamiento no hay a quién pedirle: se dice y se para.
  const v = await identity.vaultStatus()
  if (!v?.paired) throw new VaultError(CODES.NO_LINK, 'this profile is not linked to any vault')
  const peerEncPub = await identity.vaultEncPub()
  if (!peerEncPub) throw new VaultError(CODES.UNSEALED, 'your vault has not published its encryption key yet')

  client = new WebSocketProxyClient({
    url: v.proxy || PROXY_URL,
    // WebRTC encendido (regla dura 2026-12-08). En un service worker no hay
    // RTCPeerConnection y el pilar sigue sin él (proxy-client ≥ 0.57.1 no espera en vano);
    // y nadie negocia un canal con este cliente.
    acceptDirectFrom: () => false,
    // La garantía: nada en claro sale ni entra. Sin esto el proxio vería a qué sitio
    // se le pide credencial y cuál se devuelve.
    requireSealed: true,
    sealing,
  })
  await client.connect()

  // Identificarse con la llave del PERFIL: la identidad de red y la de firma son la
  // misma, que es lo que hace que la bóveda reconozca al aparato que ya conoce.
  const publickey = await identity.publickey()
  // Al reconectar se vuelve a identificar solo: lo hace el pilar con este mismo `identifyAs`
  // (proxy-client ≥ 0.61.0). Sin eso, tras un reinicio del proxio los pedidos salían sin
  // remitente y la bóveda los descartaba (2026-12-09, perfil Crifa).
  await client.identifyAs({ publickey, sign: (d) => identity.sign(d) })

  transport = new ProxyTransport({
    client,
    peerPubkey: v.master,
    peerEncPub,
  })
  watchSlowRequests(transport)
  watchBackup(transport, prof.id)
  // LA BÓVEDA YA NO ABRE NADA: guarda sobres dirigidos a este aparato, y abrirlos es cosa
  // de aquí (`docs/sealed-passwords.md`). Por eso `SealedVault` y no `RemoteVault` — cumple
  // el mismo contrato (`find`, `get`, `put`, `patch`, `search`, `sites`), así que nada de
  // lo que hay encima cambia; lo que cambia es que ahora la llave está de este lado.
  vault = new SealedVault(transport, {
    identity: {
      publickey,
      sign: (body) => identity.sign(body),
      openSealed: (x) => identity.openSealed(x),
    },
  })
  vaultOf = prof.id
  return vault
}

async function status () {
  const prof = await activeProfile()

  // Cuántas hay guardadas, solo para la bóveda propia: preguntárselo a una remota sería
  // pedirle la lista entera, que es exactamente lo que un aparato no puede hacer (§2).
  let count = 0
  if (prof.kind === 'own') {
    try { count = (await (await ownVault(prof.id)).list()).length } catch { count = 0 }
  }

  return {
    profile: { id: prof.id, kind: prof.kind, label: prof.label },
    profiles: await listProfiles(),
    active: prof.id,
    mode: prof.kind,
    linked: prof.kind === 'linked',
    label: prof.label || null,
    // El código de SEIS que hay que teclear en la bóveda, mientras dura un
    // emparejamiento. No es un código de enlace que se pegue: es el que prueba que este
    // aparato está delante, y no viaja — la bóveda lo aprende porque lo escribes tú.
    pairing: pairing.code ? { code: pairing.code, deviceId: pairing.deviceId } : null,
    // POR DÓNDE se le habla a la bóveda enlazada. No es un adorno: cuando una bóveda
    // conectada no contesta, la primera pregunta es siempre «¿están los dos en el mismo
    // proxio?», y sin esto no había forma de mirarlo desde fuera del service worker.
    proxy: prof.kind === 'linked' ? ((await identity.vaultStatus().catch(() => null))?.proxy || PROXY_URL) : null,
    count,
  }
}

/**
 * El código de seis del emparejamiento en curso, para que el popup lo enseñe. Vive en
 * memoria y muere con él: no es un secreto que se guarde, es lo que estás mirando.
 */
const pairing = { code: null, deviceId: null }

/**
 * CONECTAR UNA BÓVEDA — el emparejamiento del ecosistema, el mismo que cualquier otro
 * aparato: se pega la invitación que muestra la bóveda, este aparato genera una llave,
 * enseña SEIS caracteres y la bóveda firma su certificado cuando los tecleas allí. El
 * aparato entra en el acta del perfil y su permiso es `passwords`.
 *
 * Conectar AÑADE una cuenta: la que había sigue estando, con lo suyo dentro.
 * Reemplazarla sería lo peor que puede hacer un gestor de contraseñas — dejar de ver lo
 * que ya guardaste porque conectaste otra cosa. Aquí conviven, y eliges cuál miras.
 */
async function link ({ invite, label }) {
  const qr = parseInvite(String(invite || '').trim())
  if (!qr?.sn || !(qr.iss || qr.conn)) {
    throw new VaultError(CODES.BAD_INVITE, 'that is not a vault invitation')
  }
  try {
    // `join: 'new'` — la cuenta de la bóveda entra COMO OTRA cuenta de este navegador,
    // sin tocar la que ya usabas. El pilar además evita duplicarla si esa bóveda ya
    // tiene una cuenta aquí.
    const r = await identity.pairWithVault({ qr, label, onCode: (c) => {
      pairing.code = c.code
      pairing.deviceId = c.deviceId
    } })
    await setPmOf(r.profileId, { kind: 'linked' })
    return r
  } finally {
    pairing.code = null
    pairing.deviceId = null
    dropOpen()
    await cache.forget()
  }
}

/** Desconectar = quitar ESTE perfil, con todo lo suyo. */
async function unlink () {
  const prof = await activeProfile()
  return removeProfile({ id: prof.id })
}

// --- passkeys ----------------------------------------------------------------
//
// La llave se genera aquí y se manda a la bóveda para que la CUSTODIE; firmar exige
// pedírsela, igual que cualquier otra credencial. El aparato no se queda con nada.

/**
 * QUIÉN PREGUNTA, de verdad. El origen sale del REMITENTE (`sender.origin`, el marco que
 * llama), nunca de lo que la página escribe en el mensaje: si se fiara de eso, cualquier
 * sitio podría pedir una firma con la passkey de otro diciendo «soy github.com». Y el sitio
 * que pide (`rpId`) tiene que ser ese host o uno de sus dominios padre, como en WebAuthn.
 */
function passkeyCaller (rpId, sender) {
  let o
  try { o = new URL(sender?.origin || sender?.url || '') } catch { o = null }
  if (!o || !o.hostname) throw Object.assign(new Error('passkeys: unknown caller origin'), { code: CODES.DENIED })
  const local = o.hostname === 'localhost' || o.hostname === '127.0.0.1'
  if (o.protocol !== 'https:' && !(local && o.protocol === 'http:')) {
    throw Object.assign(new Error(`passkeys: ${o.origin} is not a secure origin`), { code: CODES.DENIED })
  }
  const rp = String(rpId || o.hostname).toLowerCase()
  if (o.hostname !== rp && !o.hostname.endsWith('.' + rp)) {
    throw Object.assign(new Error(`passkeys: ${o.origin} cannot ask for a passkey of ${rp}`), { code: CODES.DENIED })
  }
  return { rpId: rp, origin: o.origin }
}

/**
 * ¿TIENE DOTRINO UNA PASSKEY DE ESTE SITIO? Lo pregunta la página antes de ENTRAR, y se
 * contesta con lo público y recordado (`findFor`), sin abrir nada. Sin ninguna, manda el
 * navegador: no hay nada que ofrecer.
 */
async function webauthnHas (p, sender) {
  const { rpId } = passkeyCaller(p.rpId, sender)
  const entries = await findFor(`https://${rpId}/`)
  return {
    passkey: entries.some(e => e.hasWebauthn),
    entry: entries.length > 0,
  }
}

// --- crear una passkey: SE PREGUNTA dónde -------------------------------------
//
// Antes se decidía en silencio —primero toda passkey a Dotrino, después solo si el sitio ya
// estaba guardado aquí—, y las dos veces alguien se quedó sin la opción que quería (dueño,
// 2026-10-16: «el problema no era que asomara, sino que bloqueaba silenciosamente»). Ahora se
// enseña un aviso de la extensión con las dos salidas: guardarla en Dotrino o dejársela al
// navegador. El clic nace en un iframe de la extensión, así que la página no puede elegir.
const OFFER_MS = 120_000
const offers = new Map()

async function webauthnCreate (p, sender) {
  const { rpId, origin } = passkeyCaller(p.rpId, sender)
  if (!sender?.tab?.id) throw Object.assign(new Error('passkeys: no tab to ask in'), { code: CODES.DENIED })
  const req = crypto.randomUUID()
  let decide, finish
  const choice = new Promise(r => { decide = r })
  const done = new Promise(r => { finish = r })
  offers.set(req, { mode: 'create', rpId, rpName: p.rpName || '', userName: p.userName || '', decide, done })
  let timer
  try {
    // El aviso va al marco de arriba: dentro de un iframe pequeño no se vería.
    await chrome.tabs.sendMessage(sender.tab.id, { op: 'dotrino-passkey-prompt', req }, { frameId: 0 })
    const c = await Promise.race([choice, new Promise(r => { timer = setTimeout(() => r('timeout'), OFFER_MS) })])
    if (c !== 'dotrino') throw Object.assign(new Error('the person chose the browser'), { code: 'use-browser' })
    try {
      const response = await createPasskey({ ...p, rpId, origin })
      finish({ ok: true })
      return response
    } catch (e) { finish({ error: e }); throw e }
  } finally {
    clearTimeout(timer)
    offers.delete(req)
  }
}

/** Lo que enseña el aviso: el sitio y la cuenta. Solo para la extensión. */
function passkeyOffer ({ req } = {}) {
  const o = offers.get(req)
  if (!o) throw Object.assign(new Error('that passkey request is gone'), { code: CODES.NOT_FOUND })
  return { mode: o.mode, rpId: o.rpId, rpName: o.rpName, userName: o.userName }
}

/** El aviso de ENTRAR espera aquí a que termine, para cerrarse o decir por qué falló. */
async function passkeyWait ({ req } = {}) {
  const o = offers.get(req)
  if (!o) return { ok: true }   // ya terminó y se cerró
  const r = await o.done
  if (r.error) throw r.error
  return { ok: true }
}

/** La respuesta del aviso. Con «Dotrino» espera a que se guarde, para enseñar el error si lo hay. */
async function passkeyChoose ({ req, choice } = {}) {
  const o = offers.get(req)
  if (!o) throw Object.assign(new Error('that passkey request is gone'), { code: CODES.NOT_FOUND })
  o.decide(choice === 'dotrino' ? 'dotrino' : 'browser')
  if (choice !== 'dotrino') return { ok: true }
  const r = await o.done
  if (r.error) throw r.error
  return { ok: true }
}

async function createPasskey (p) {
  const v = await connect()
  const { entry, response } = await createCredential({
    rpId: p.rpId,
    origin: p.origin,
    challenge: p.challenge,
    userHandle: p.userHandle ? b64urlDecode(p.userHandle) : null,
    userName: p.userName,
  })

  // Se guarda ANTES de devolverla: si el sitio la registra y nosotros no la tenemos,
  // el usuario se queda fuera de su cuenta sin saber por qué.
  forgetFinds()
  await v.put({
    type: 'webauthn',
    title: p.rpName || p.rpId,
    sites: [p.rpId],
    username: p.userName || '',
    webauthn: entry,
  })
  return response
}

/**
 * ENTRAR CON UNA PASSKEY DE DOTRINO, Y DECIRLO. Abrir la llave es leer algo privado: la
 * bóveda puede pedir aprobación en el teléfono y tardar lo que tarde la persona. Antes se
 * esperaba sin enseñar nada y el botón del sitio «no hacía nada» (dueño, 2026-10-16). Ahora
 * sale el aviso de la extensión mientras tanto, con «Usar el navegador» para salir.
 */
async function webauthnGet (p, sender) {
  // El sitio y el origen, del remitente: ver `passkeyCaller`.
  const { rpId, origin } = passkeyCaller(p.rpId, sender)
  p = { ...p, rpId, origin }
  if (!sender?.tab?.id) throw Object.assign(new Error('passkeys: no tab to ask in'), { code: CODES.DENIED })
  const req = crypto.randomUUID()
  let decide, finish
  const choice = new Promise(r => { decide = r })
  const done = new Promise(r => { finish = r })
  offers.set(req, { mode: 'get', rpId, rpName: '', userName: '', decide, done })
  try {
    await chrome.tabs.sendMessage(sender.tab.id, { op: 'dotrino-passkey-prompt', req }, { frameId: 0 })
    const work = signPasskey(p).then((response) => ({ response }), (error) => ({ error }))
    const r = await Promise.race([work, choice.then(() => ({ browser: true }))])
    if (r.browser) throw Object.assign(new Error('the person chose the browser'), { code: 'use-browser' })
    if (r.error) { finish({ error: r.error }); throw r.error }
    finish({ ok: true })
    return r.response
  } finally {
    // Un rato más, por si el aviso pregunta cómo acabó después de que acabara.
    setTimeout(() => offers.delete(req), 30_000)
  }
}

async function signPasskey (p) {
  const v = await connect()
  const candidatas = await v.find(`https://${p.rpId}/`)

  // Solo las passkeys de ESTE sitio, y solo las que el sitio admite.
  const suyas = candidatas.filter(e => e.hasWebauthn)
  if (!suyas.length) throw new VaultError(CODES.NOT_FOUND, 'no passkey for this site')

  for (const meta of suyas) {
    const entrada = await v.get(meta.id)
    if (!credentialMatches(entrada, p.rpId, p.allowCredentials)) continue

    const { signCount, response } = await signAssertion({
      entry: entrada.webauthn,
      origin: p.origin,
      challenge: p.challenge,
    })
    // El contador tiene que subir en la bóveda: si se queda quieto, el servidor
    // sospecha que la credencial está clonada. Va por `patch` y no reescribiendo la
    // entrada: reescribirla es reemplazar la passkey, y eso pide aprobación.
    forgetFinds()
    await v.patch(meta.id, { signCount })
    return response
  }
  throw new VaultError(CODES.NOT_FOUND, 'no passkey matches what the site asks for')
}

// --- lo capturado, a la espera de que el usuario diga que sí ------------------
//
// Guardar se pregunta DESPUÉS de entrar, en la página siguiente, que es cuando la
// persona sabe si la contraseña era buena. Entre una página y otra hay que sostener lo
// escrito, y eso es un secreto en claro: se sostiene lo mínimo y se dice dónde.
//
//   · en `chrome.storage.session`, que NUNCA toca el disco y muere con el navegador
//   · UNO a la vez, y con caducidad — un «ahora no» no deja nada esperando
//   · nunca vuelve a la página: el aviso que lo enseña es un iframe de la extensión y
//     solo recibe el sitio y el usuario, jamás la contraseña
const PENDING = 'passmanager/pending-save'
const PENDING_TTL_MS = 5 * 60 * 1000
// Topes de lo capturado. Lo manda la PÁGINA: sin freno, un sitio podría dejar apuntado
// medio megabyte en la memoria de sesión del navegador.
const MAX_FIELDS = 24
const MAX_VALUE = 512
const MAX_LABEL = 60

const hostOf = (url) => { try { return new URL(url).hostname } catch { return '' } }

/** Los campos de una entrada abierta, que viajan como JSON dentro de un criptograma. */
function parseFields (raw) {
  if (Array.isArray(raw)) return raw.slice()
  try { const a = JSON.parse(raw || '[]'); return Array.isArray(a) ? a : [] } catch { return [] }
}

/**
 * Lo capturado, acotado: uno por campo y con tope de tamaño.
 *
 * Entran también los campos que la página no supo clasificar. Son los **campos libres**
 * del modelo (§4.2) —`{ label, value }` sin clase— y no valen menos: el código del
 * portal o el número de socio se rellenan tanto como un correo. Su etiqueta es su
 * identidad, así que se guarda y se acota como todo lo demás.
 */
function cleanFields (fields) {
  const out = []
  const vistos = new Set()
  for (const f of Array.isArray(fields) ? fields : []) {
    const kind = KINDS.includes(f?.kind) ? f.kind : null
    const label = String(f?.label ?? '').trim().slice(0, MAX_LABEL)
    const value = String(f?.value ?? '').trim().slice(0, MAX_VALUE)
    if (!value) continue
    const key = fieldKey({ kind, label })
    if (vistos.has(key)) continue
    vistos.add(key)
    out.push({ ...(kind ? { kind } : {}), ...(label ? { label } : {}), value })
    if (out.length >= MAX_FIELDS) break
  }
  return out
}

async function readPending () {
  const p = (await chrome.storage.session.get(PENDING))[PENDING]
  if (!p) return null
  if (Date.now() - p.ts > PENDING_TTL_MS) { await chrome.storage.session.remove(PENDING); return null }
  return p
}

/**
 * La página avisa de lo que se acaba de escribir. NO escribe en la bóveda: solo lo deja
 * apuntado. Es la única operación que un sitio puede disparar y que toca algo nuestro, y
 * por eso no toca nada que importe — como mucho pisa una captura anterior suya.
 *
 * Lo capturado ya no es solo usuario+contraseña: un formulario de datos (el perfil, la
 * dirección de envío) es igual de guardable, y llega sin contraseña ninguna.
 */
async function capture ({ username, secret, url, fields, focus, from }, sender) {
  const limpios = cleanFields(fields)
  // Un usuario suelto también se guarda: es media credencial, y la otra media se suma
  // luego a la misma entrada. Lo que no se guarda es nada.
  if (!secret && !username && !limpios.length) return { ok: false }
  // UN ACCESO POR PASOS: el usuario llegó antes, en su propia pantalla (`step`), y ahora llega
  // la contraseña sin él. Se juntan — solo si es la misma pestaña y el mismo sitio, y dentro
  // de la caducidad de siempre— para que el aviso ofrezca los dos de una vez.
  if (secret && !username) {
    const antes = await readPending()
    if (antes?.from === 'step' && antes.username && antes.host === hostOf(url) &&
        sender?.tab?.id != null && antes.tabId === sender.tab.id) {
      username = antes.username
    }
  }
  await chrome.storage.session.set({
    [PENDING]: {
      username: username || '',
      secret: secret || '',
      fields: limpios,
      // QUÉ se pulsó: lo que viene marcado en el aviso. Al enviar un formulario no hay
      // nada pulsado y va todo marcado; al pulsar el botón de un campo, ese campo — que
      // es lo que el usuario pidió guardar, ni más ni menos.
      focus: Array.isArray(focus) ? focus.slice(0, MAX_FIELDS + 2).map(String) : [],
      // DE DÓNDE viene, y son tres cosas distintas:
      //
      //   · `field`  — el botón de un campo. Es para el modal que se está abriendo, no
      //     para el aviso de la página siguiente: sin esto, la pasada de «¿quedó algo
      //     pendiente?» del arranque lo pescaba y salían los dos.
      //   · `submit` — el usuario ENVIÓ el formulario. Lo que cargue después en esa
      //     pestaña es a donde el acceso le llevó, aunque sea otro host.
      //   · `leave`  — solo se fue de la página. No hubo acceso, así que lo apuntado no
      //     sigue a nadie: se queda en su sitio.
      //   · `step`   — el usuario de un acceso por pasos, sin su contraseña todavía. No
      //     saca aviso: espera a que llegue la contraseña para ir con ella.
      from: ['field', 'leave', 'step'].includes(from) ? from : 'submit',
      url: url || '',
      host: hostOf(url),
      // EN QUÉ PESTAÑA se escribió. Es lo que ata la captura al acceso que la produjo:
      // media web te deja en otro host al entrar (`signin.aws.amazon.com` →
      // `console.aws.amazon.com`), y esa vuelta pasa por la misma pestaña.
      tabId: sender?.tab?.id ?? null,
      ts: Date.now(),
    },
  })
  return { ok: true }
}

/**
 * LO QUE YA HAY para este sitio, y solo su mitad PÚBLICA.
 *
 * Una página no tiene un ancla única: puedes tener dos contraseñas del mismo correo y
 * que una ya no sirva (dueño, 2026-08-28). Así que el gestor no elige por el usuario
 * cuál se pisa — le enseña los candidatos y elige él, o crea una entrada nueva.
 *
 * **De cada candidato sale solo lo público**: el título, la pista del usuario
 * (enmascarada), cuándo se tocó y qué guarda. Es exactamente lo que devuelve `find`
 * (`publicView`), o sea lo que se puede ver SIN la llave. Los valores de dentro son la
 * mitad privada y no salen de aquí para pintar una lista.
 *
 * «El que más se parece» es el del mismo usuario; sin usuario, la entrada de datos de
 * este mismo sitio. Va primero, y es el que queda preseleccionado.
 */
async function candidatesFor (p, v) {
  // Con usuario pero sin contraseña también se está guardando una cuenta: los candidatos
  // son las cuentas del sitio, no las entradas de datos.
  const login = !!p.secret || !!p.username
  const hits = await v.find(p.url)
  return hits
    .filter(h => login ? (h.hasSecret || h.type === 'login') : (h.hasFields || h.type === 'data'))
    .map(h => ({
      id: h.id,
      title: h.title || (h.sites || [])[0] || '',
      hint: h.hint || '',
      updatedAt: h.updatedAt || 0,
      // QUÉ campos lleva, por su nombre y sin un solo valor: es lo que deja decir «este
      // dato ya está ahí» sin abrirla (§4.0.2). Sin esto el aviso no sabe si una fila es
      // nueva o reemplaza, y lo dice todo como «no se sabe».
      ...(Array.isArray(h.fieldKeys) ? { fieldKeys: h.fieldKeys } : {}),
      // Y el resumen de cada uno, para comparar SIN abrir. Se queda dentro del service
      // worker: `pendingDetail` lo usa y lo quita antes de contestar (`stripDigest`).
      // Con la bóveda sellada no hay `nonce`: los resúmenes están GUARDADOS y se comparan
      // con la llave del perfil (§2.6), que solo tiene este aparato. Con una bóveda de las
      // de antes seguían viniendo con su nonce, así que se pasan los dos y compara quien sabe.
      ...(h.fieldHashes ? { ...(h.nonce ? { nonce: h.nonce } : {}), fieldHashes: h.fieldHashes } : {}),
      // Sin sitios sirve en cualquier parte (§4.2). Se ofrece, pero al final y dicho:
      // pisar tu dirección de siempre desde el formulario de una tienda cualquiera
      // tiene que ser una decisión, no un descuido.
      anywhere: !(h.sites || []).length,
      similar: login
        // Ahora el nombre visible es el usuario tal cual (§5), así que «parecerse» es
        // tenerlo igual, sin comparar máscaras contra máscaras.
        ? (!!p.username && h.hint === p.username)
        // Ojo: el nombre visible de una entrada de datos ya NO es vacío —lleva su correo
        // o su primer campo público (§5)—, así que «es la de datos de este sitio» se
        // pregunta por el tipo, no por si tiene nombre.
        : (h.type === 'data' && (h.sites || []).includes(p.host)),
    }))
    .sort((a, b) =>
      (b.similar - a.similar) || (a.anywhere - b.anywhere) || (b.updatedAt - a.updatedAt))
}

/**
 * Qué le pasaría a UNA entrada concreta: por cada dato capturado, si es nuevo, si
 * cambia lo que había, o si es lo mismo.
 *
 * **Esto SÍ abre la entrada**, o sea saca del vault información privada, y por eso no
 * se hace para pintar el aviso: solo cuando no cuesta nada (la bóveda es esta
 * extensión) o cuando el usuario lo pide. Con una bóveda conectada, pedirlo es la
 * aprobación de siempre.
 */
/**
 * QUÉ CAMBIA de lo escrito, comparando RESÚMENES.
 *
 * Dice `same`, `changed` o `new` por campo sin abrir una sola entrada: la bóveda mandó el
 * resumen de cada campo con su nonce (§4.0.2) y aquí se hashea lo que el usuario acaba de
 * escribir. Lo que NO sale de aquí es **el valor anterior**: para enseñarlo habría que
 * abrir la entrada, y el aviso no lo enseña.
 */
async function diffByDigest (candidates, p) {
  // Los valores salen del PENDIENTE, no de `typed`: ahí la contraseña viaja en `null` a
  // propósito, y sin ella no hay nada que comparar de la mitad que más importa.
  const pares = typedPairs(p)
  const iguales = await sameAs(candidates, pares)
  const out = {}
  for (const c of candidates) {
    if (!c.fieldHashes) continue
    out[c.id] = pares.map(({ key }) => ({
      key,
      status: iguales.has(`${c.id}|${key}`) ? 'same' : (c.fieldHashes[key] ? 'changed' : 'new'),
    }))
  }
  return out
}

/** Lo que el usuario acaba de escribir, como pares `{ key, value }`. */
function typedPairs (p) {
  const out = []
  if (p.username) out.push({ key: 'username', value: p.username })
  if (p.secret) out.push({ key: 'secret', value: p.secret })
  for (const f of p.fields || []) out.push({ key: fieldKey(f), value: f.value || '' })
  return out
}

/**
 * LOS RESÚMENES NO SALEN DEL SERVICE WORKER.
 *
 * Comparar se hace aquí y hacia fuera van conclusiones —`same`/`changed`/`new`, o dos
 * booleanos—, nunca el material con el que se compara. Un resumen no es el valor, pero un
 * valor corto y con forma conocida (un teléfono, un documento) se adivina a partir de él
 * si se tiene delante; que no salga de aquí es lo que hace que eso no importe.
 */
function stripDigest (list) {
  return (Array.isArray(list) ? list : []).map(({ nonce, fieldHashes, ...resto }) => resto)
}


/**
 * ¿Hay algo que ofrecer aquí? Un `sí` o un `no`, y NADA MÁS.
 *
 * Quien pregunta es el content script, o sea la página. Antes se le devolvía el sitio y
 * el usuario para que el aviso los pintara, y eso obligaba a acotar por host: enseñarle
 * a otro sitio un usuario que no es suyo es una fuga. Ahora el aviso —que es un iframe
 * de la EXTENSIÓN— se los pide él mismo a `pending-detail`, que la página no puede
 * pedir. Por aquí no sale ni el sitio.
 *
 * **Dónde se ofrece: en el mismo host, o —si hubo ENVÍO— en la pestaña donde se envió.**
 * El host solo no valía, y es el caso corriente, no el raro: media web te deja en otro
 * host al entrar —`us-east-2.signin.aws.amazon.com` → `console.aws.amazon.com`,
 * `accounts.google.com` → `mail.google.com`—, así que el aviso no salía justo después del
 * acceso que sí había que guardar. La pestaña es lo que ata la captura a esa vuelta.
 *
 * **Y por eso la pestaña solo cuenta con un `submit` detrás.** Enviar el formulario es el
 * usuario diciendo «entro»; lo que cargue después ahí es a donde eso le llevó. Irse de
 * una página sin enviar nada (`leave`) no es un acceso, así que lo apuntado se queda en
 * su host y no aparece en el siguiente sitio que abras en esa pestaña. Sin esa distinción,
 * rellenar una contraseña y navegar a otra parte sacaba un aviso de guardar donde no había
 * pasado nada.
 *
 * El precio, dicho: un sitio que entra SIN disparar `submit` —botón, `fetch` y navegar a
 * mano— y que además cambia de host se queda sin aviso. Se captura igual (`leave`), pero
 * solo se ofrece en su propio host. No hay forma de distinguir desde `pagehide` entre «me
 * llevó el acceso» y «me fui», y adivinarlo sería sacar el aviso en sitios donde no toca.
 */
async function pendingSave ({ host } = {}, sender) {
  const p = await readPending()
  if (!p) return { has: false }
  if (p.from === 'field' || p.from === 'step') return { has: false }
  const mismoHost = !!host && !!p.host && host === p.host
  const mismaPestana = p.from === 'submit' && sender?.tab?.id != null && sender.tab.id === p.tabId
  if (!mismaPestana && !mismoHost) return { has: false }
  // EL AVISO SALE EN LA PÁGINA PRINCIPAL, nunca dentro de un marco (dueño, 2026-10-13).
  // Un marco pregunta igual —el formulario puede vivir en uno, y al enviarse solo recarga
  // ese marco—, pero quien lo dibuja es la página que lo contiene: se le avisa desde aquí.
  // `ts` identifica la captura, para que la página no monte dos veces el mismo aviso.
  if (sender?.frameId) {
    try {
      await chrome.tabs.sendMessage(sender.tab.id, { op: 'offer-save', payload: { ts: p.ts } }, { frameId: 0 })
    } catch (e) {
      console.warn('passmanager: could not reach the top frame to offer the save prompt', e)
    }
  }
  return { has: true, ts: p.ts }
}

/**
 * QUÉ SE VA A ESCRIBIR y DÓNDE: lo que el aviso enseña con una casilla por dato y la
 * lista de entradas que podría reemplazar (dueño, 2026-08-28).
 *
 * **La página no puede pedir esto**, y esa es la razón de que exista aparte de
 * `pending-save`: aquí se mira lo que hay en la bóveda. Se responde solo al origen de
 * la extensión, que es donde vive el aviso.
 *
 * La frontera privado/público:
 *
 *   · **público** — la lista de candidatos, que es lo que `find` devuelve sin llave.
 *     Sale siempre, porque sin ella el usuario no puede elegir qué reemplaza.
 *   · **privado** — los VALORES guardados. No salen: para decir «esto cambia» bastan los
 *     resúmenes (§4.0.2), y enseñar lo que había antes exigiría abrir la entrada. Hubo un
 *     botón que lo ofrecía y se quitó (dueño, 2026-08-29): un aviso de guardar no es
 *     sitio para sacar de la bóveda un dato privado que nadie pidió.
 */
async function pendingDetail () {
  const p = await readPending()
  if (!p) return { has: false }

  let v = null
  try { v = await connect() } catch (_) { /* sin bóveda a mano: se ofrece guardar igual */ }
  const candidates = v ? await candidatesFor(p, v).catch(() => []) : []

  // Lo que se va a escribir es lo que el usuario ACABA de teclear: no sale de la bóveda
  // y por eso viaja siempre. La contraseña es la excepción de siempre — va en `null` y
  // el aviso la enseña tapada.
  // `pick`: si viene marcado de entrada. Lo decide `focus` — lo que el usuario pulsó.
  const marca = (key) => !p.focus?.length || p.focus.includes(key)
  const lang = pickLang()
  const typed = []
  if (p.username) {
    typed.push({ key: 'username', label: KIND_LABEL[lang]?.username, value: p.username, secret: false, pick: marca('username') })
  }
  if (p.secret) {
    typed.push({ key: 'secret', label: KIND_LABEL[lang]?.secret, value: null, secret: true, pick: marca('secret') })
  }
  for (const f of p.fields || []) {
    const key = fieldKey(f)
    typed.push({
      key,
      // La etiqueta con la que se va a GUARDAR, no una descripción: lo que se enseña
      // tiene que ser lo que quede escrito en la entrada.
      label: f.label || KIND_LABEL[lang]?.[f.kind || key] || key,
      value: f.value,
      secret: false,
      pick: marca(key),
    })
  }

  // QUÉ CAMBIA, por resúmenes: sin abrir nada y sin pedir autorización. Sale para TODOS
  // los candidatos, porque comparar ya no cuesta una aprobación.
  const diffs = {}
  const porResumen = await diffByDigest(candidates, p).catch(() => ({}))
  Object.assign(diffs, porResumen)

  return {
    has: true,
    // Cuándo se borra lo capturado: el aviso se cierra solo a esa hora, en vez de dejar
    // un «Guardar» que ya no tiene nada que guardar.
    expiresAt: p.ts + PENDING_TTL_MS,
    host: p.host,
    username: p.username,
    login: !!p.secret,
    typed,
    candidates: stripDigest(candidates),
    diffs,
  }
}

/**
 * El «sí». Llega del iframe del aviso, que corre en el origen de la EXTENSIÓN: por eso
 * pasa la misma puerta que el popup y la página no puede dispararlo.
 *
 * `pick` son las casillas marcadas. Lo que no está marcado NO se escribe: si la entrada
 * ya existía se queda como estaba, y si es nueva simplemente no entra. Sin lista se
 * guarda todo, que es lo que hacía el aviso antes de tener casillas.
 */
async function savePending ({ id, pick, privateKeys, keepRest, name } = {}) {
  const p = await readPending()
  if (!p) throw new VaultError(CODES.NOT_FOUND, 'nothing left to save')
  const v = await connect()
  const marcadas = Array.isArray(pick) ? new Set(pick) : null
  const quiere = (k) => !marcadas || marcadas.has(k)
  // Lo PRIVADO de una entrada: lo que solo sale de la bóveda con confirmación. Se marca
  // al guardar, campo a campo (§4.2).
  const privadas = new Set(Array.isArray(privateKeys) ? privateKeys : [])
  const lang = pickLang()

  const fields = []
  for (const f of p.fields || []) {
    const key = fieldKey(f)
    if (!quiere(key)) continue
    fields.push({
      // La etiqueta con la que se guarda: la del sitio, o el nombre de su clase. Si la
      // entrada ya tenía una para ese campo, manda la suya y esto se ignora — eso lo
      // resuelve la bóveda, que es quien sabe lo que hay dentro.
      label: f.label || KIND_LABEL[lang]?.[f.kind || key] || f.kind || key,
      value: f.value,
      ...(f.kind ? { kind: f.kind } : {}),
      ...(privadas.has(key) ? { private: true } : {}),
    })
  }

  // ACTUALIZAR es un `patch`: la bóveda fusiona sobre lo que ya había y no sale de ahí ni
  // un valor. Antes esto era leer la entrada entera, fusionar aquí y volver a escribirla,
  // y tenía dos costes que no se veían: sacaba la contraseña de la bóveda para guardar un
  // teléfono —lo que además obligaba a pedir autorización para reemplazar un nombre— y,
  // si esa lectura fallaba, el `put` de detrás escribía la entrada SIN lo que no pudo
  // leer. Perder la mitad de una entrada por una autorización denegada no es un fallo
  // raro: es lo que pasaba (dueño, 2026-08-29).
  let escrita = null
  if (id) {
    escrita = await v.patch(id, {
      ...(quiere('username') && p.username ? { username: p.username } : {}),
      ...(quiere('secret') && p.secret ? { secret: p.secret } : {}),
      fields,
      // Guardar en una entrada de OTRO dominio —la que se trae buscando, porque el
      // subdominio cambió— suma este sitio; una entrada SIN sitios sirve en cualquier
      // parte (§4.2) y se queda como está.
      ...(p.host ? { addSite: p.host } : {}),
    })
  } else {
    escrita = await v.put({
      type: (p.secret || p.username) ? 'login' : 'data',
      title: p.host,
      // El nombre que el usuario escribió al elegir «una entrada nueva». Sin él, la
      // entrada se llama como su contenido y ya se podrá cambiar después.
      ...(name ? { name: String(name).trim().slice(0, 80) } : {}),
      sites: [p.host],
      username: (quiere('username') && p.username) || '',
      secret: (quiere('secret') && p.secret) || '',
      fields,
    })
  }

  // Lo recordado de esa entrada ya no vale: acaba de cambiar. Y la lista pública del
  // sitio tampoco, que es de donde salen los marcadores.
  if (id) { try { await cache.forget(id) } catch (_) {} }
  forgetFinds()

  // Con `keepRest`, lo que NO se guardó sigue apuntado: en el modal de un campo se
  // guarda de a uno, y tirar lo demás dejaría media pantalla de botones muertos. Sin él
  // —el aviso de después de entrar— se borra todo: lo que se dejó sin marcar allí es un
  // «esto no», no un «todavía no».
  const quedan = keepRest ? (p.fields || []).filter(f => !quiere(fieldKey(f))) : []
  const quedaUser = keepRest && p.username && !quiere('username')
  const quedaClave = keepRest && p.secret && !quiere('secret')
  if (quedan.length || quedaUser || quedaClave) {
    await chrome.storage.session.set({
      // El `ts` es el de la captura, no el de ahora: guardar de a uno no puede alargar
      // para siempre lo que hay en claro en la memoria de sesión.
      [PENDING]: { ...p, fields: quedan, username: quedaUser ? p.username : '', secret: quedaClave ? p.secret : '' },
    })
  } else {
    await chrome.storage.session.remove(PENDING)
  }
  // El id de la entrada escrita: guardando de a uno, el segundo campo tiene que ir a la
  // MISMA entrada que acaba de nacer, no a otra nueva.
  return { ok: true, id: escrita?.id || id || null }
}

async function dismissPending () {
  await chrome.storage.session.remove(PENDING)
  return { ok: true }
}

/**
 * UNA credencial abierta, y **solo los campos que se piden**.
 *
 * `keys` es lo que hace que rellenar un nombre no saque de la bóveda la contraseña, y por
 * tanto lo que hace que rellenar un nombre no pida autorización (§4.2). Sin `keys` se pide
 * todo, y eso sí se autoriza: es lo que necesita copiar una contraseña o firmar una
 * passkey.
 *
 * La caché existe para no repetir aprobaciones en el TELÉFONO, que es donde repetirlas
 * cuesta de verdad, y solo guarda lo que se pidió ENTERO: una entrada recortada no puede
 * responder por la siguiente petición, que quizá pida otra cosa.
 */
async function getEntry (v, id, keys) {
  const opts = Array.isArray(keys) ? { keys } : {}
  if (Array.isArray(keys)) return v.get(id, opts)
  if ((await activeProfile()).kind === 'own') return v.get(id, opts)
  const recordada = await cache.get(id)
  if (recordada) return recordada
  const entry = await v.get(id, opts)
  await cache.put(id, entry)
  return entry
}

/**
 * Lo PÚBLICO de un sitio, recordado un minuto.
 *
 * Desde que el marcador solo sale si sirve de algo, cada página con un formulario
 * pregunta `find` al cargar. Con la bóveda propia eso es gratis; con una conectada es un
 * viaje por el proxio, y navegar dentro de un sitio no puede ser un viaje por página.
 * Solo se recuerda lo público —lo mismo que `find` devuelve a cualquiera—, y cualquier
 * escritura lo tira.
 */
const FIND_TTL_MS = 60 * 1000
const findMemo = new Map()

const forgetFinds = () => { findMemo.clear() }

async function findFor (url) {
  const host = hostOf(url)
  const hit = findMemo.get(host)
  if (hit && Date.now() - hit.ts < FIND_TTL_MS) return hit.result
  const result = await (await connect()).find(url)
  if (host) findMemo.set(host, { ts: Date.now(), result })
  return result
}

/**
 * ¿YA ESTÁ GUARDADO IGUAL? Se contesta con los RESÚMENES, sin abrir nada.
 *
 * La bóveda manda un resumen por campo junto con un nonce nuevo en cada respuesta
 * (§4.0.2). Aquí se hashea lo que el usuario tiene delante con ese mismo nonce y se
 * comparan resúmenes: ni la contraseña guardada sale de la bóveda, ni hace falta una
 * autorización para saber que no cambia nada.
 *
 * **Un solo método, para todos los campos** (dueño, 2026-08-29). Antes lo público se
 * comparaba mirando el valor y lo privado no se comparaba: dos caminos que acababan
 * diciendo cosas distintas del mismo formulario.
 *
 * **Solo lo usan las pantallas de la extensión** —el modal y el aviso, por
 * `pendingDetail`—, nunca lo que se le contesta a la página. El marcador ya no compara
 * nada (ver `fieldOffers`), así que la página no puede proponer un valor y leer en el
 * botón si acertó.
 *
 * Devuelve un `Set` con las claves `id|key` que coinciden.
 */
async function sameAs (metas, pares) {
  const out = new Set()
  if (!pares.length) return out

  // BÓVEDA SELLADA: el resumen está guardado y lo calcula este aparato con la llave del
  // perfil (§2.6). No hay nonce que compartir — el `id` de la entrada va dentro del
  // resumen, que es lo que impide que un valor repetido en dos entradas se note.
  const selladas = metas.filter(m => m.fieldHashes && !m.nonce)
  if (selladas.length) {
    const v = await connect()
    if (typeof v.digest === 'function') {
      for (const m of selladas) {
        for (const { key, value } of pares) {
          const guardado = m.fieldHashes[key]
          if (!guardado) continue
          if (await v.digest(m.id, key, value) === guardado) out.add(`${m.id}|${key}`)
        }
      }
    }
  }

  const conNonce = metas.filter(m => m.nonce && m.fieldHashes)
  if (!conNonce.length) return out
  // Un hasheador por nonce: todas las entradas de una misma respuesta lo comparten, así
  // que en la práctica es uno.
  const hashers = new Map()
  for (const m of conNonce) {
    if (!hashers.has(m.nonce)) hashers.set(m.nonce, await fieldHasher(m.nonce))
  }
  const cache = new Map()
  for (const m of conNonce) {
    for (const { key, value } of pares) {
      const guardado = m.fieldHashes[key]
      if (!guardado) continue
      const memo = `${m.nonce}|${key}|${value}`
      if (!cache.has(memo)) cache.set(memo, await hashers.get(m.nonce)(key, value))
      if (cache.get(memo) === guardado) out.add(`${m.id}|${key}`)
    }
  }
  return out
}

/**
 * QUÉ OFRECER en cada campo de la página, y desde qué entradas.
 *
 * Lo pregunta el content script en cada pasada. Devuelve **dos booleanos y una lista de
 * ids** por campo, y ninguno de los dos depende de un valor guardado: la regla del
 * marcador es «hay algo escrito» o «hay algo que poner aquí» (`fieldOffers`).
 *
 * Lo escrito ni siquiera hace falta mirarlo contra la bóveda, así que de aquí no sale
 * nada que la página no supiera ya.
 */
async function offersFor ({ url, fields } = {}) {
  let metas = []
  try { metas = await findFor(url) } catch (_) { metas = [] }

  const out = []
  for (const f of Array.isArray(fields) ? fields : []) {
    const acceso = f.key === 'username' || f.key === 'secret'
    const libre = !acceso && !KINDS.includes(f.key)

    // La vista pública dice QUÉ campos lleva cada entrada, por su nombre y sin un solo
    // valor (§4.0.2): con eso se sabe si hay algo que poner aquí, también en un campo que
    // el gestor no reconoce —el número de socio del §4.2—, sin abrir nada.
    const conNombres = metas.filter(m => Array.isArray(m.fieldKeys))
    const ids = conNombres.length === metas.length
      ? metas.filter(m => m.fieldKeys.includes(f.key)).map(m => m.id)
      // Una bóveda que todavía no manda los nombres (un daemon sin actualizar): lo grueso
      // de antes, y un campo libre se queda sin oferta.
      : libre ? [] : metas.filter(m => acceso ? (m.hasSecret || m.type === 'login') : m.hasFields).map(m => m.id)

    // Y nada más: la regla del marcador no mira valores guardados (ver `fieldOffers`).
    // Si hay algo escrito, hay botón — aunque esa entrada ya lo tenga igual, porque las
    // otras pueden no tenerlo. Qué cambia de verdad lo dice el modal, que es de la
    // extensión y no lo lee la página.
    // Generar, en toda casilla de contraseña vacía (ver `fieldOffers`).
    out.push({
      id: f.id,
      ids,
      ...fieldOffers({ value: f.value || '', stored: ids.length > 0, secret: f.key === 'secret' }),
    })
  }
  return out
}

/**
 * LA ENTRADA PREDETERMINADA de un sitio: la que sale elegida al abrir el botón de un
 * campo (dueño, 2026-08-28).
 *
 * Es una preferencia del usuario, no contenido suyo: vive en el almacén de la extensión,
 * separada **por perfil** como todo lo demás. Si esa entrada ya no existe, el que
 * pregunta se encuentra un id que no está en la lista y sigue sin ella — no hace falta
 * limpiarla a mano.
 */
const defaultKey = async (url) => {
  const host = hostOf(url)
  if (!host) return ''
  return keyFor((await activeProfile()).id, `passmanager/default/${host}`)
}

async function getDefault ({ url } = {}) {
  const k = await defaultKey(url)
  return k ? ((await store.get(k)) || null) : null
}

async function setDefault ({ url, id } = {}) {
  const k = await defaultKey(url)
  if (!k) return { ok: false }
  if (id) await store.set(k, id)
  else await store.del(k)
  return { ok: true, id: id || null }
}

/**
 * RELLENAR AL ABRIR LA PÁGINA: un ajuste, APAGADO por defecto (dueño, 2026-10-26: *«por
 * default no me gusta que autocomplete»*), y POR SITIO (dueño, 2026-11-11: *«ambas
 * opciones no son globales sino dependiendo de la url»*). Se guarda en el store con el
 * host, igual que la entrada predeterminada.
 *
 * Encendido, al cargar una página con un formulario de acceso vacío se rellena sin pulsar
 * nada. Sirve para un navegador que maneja un programa (el de Playwright), donde nadie va
 * a pulsar el marcador. El precio, y por eso no es el defecto: lo relleno lo lee el script
 * de la página, así que un sitio con código ajeno inyectado se lleva la contraseña sin que
 * hayas hecho nada. Es lo mismo que ya puede hacer `get` desde la página, pero sin el clic.
 *
 * Se va a una entrada sin elegir solo si no hay duda: la predeterminada del sitio, o la
 * única con contraseña. Con dos y sin predeterminada no rellena: elegir es del usuario.
 *
 * ENVIAR AL RELLENAR es el segundo ajuste, y depende del primero: sin rellenar no hay nada
 * que enviar, así que apagar el relleno apaga también el envío. El envío lo hace la página
 * (`autoSubmit` en content.js) solo con todas las casillas llenas, y UNA vez por formulario
 * (`claimAutosubmit`): si la clave es mala y vuelve el mismo formulario, no se reintenta.
 */
const siteSettingKey = async (name, url) => {
  const host = hostOf(url)
  if (!host) return ''
  return keyFor((await activeProfile()).id, `passmanager/${name}/${host}`)
}

async function getSiteFlag (name, url) {
  const k = await siteSettingKey(name, url)
  return k ? (await store.get(k)) === true : false
}

async function setSiteFlag (name, url, on) {
  const k = await siteSettingKey(name, url)
  if (!k) throw new VaultError(CODES.NOT_FOUND, 'no site for url')
  if (on) await store.set(k, true)
  else await store.del(k)
}

async function getAutofill ({ url } = {}) {
  const autofill = await getSiteFlag('autofill', url)
  return { on: autofill, submit: autofill && await getSiteFlag('autosubmit', url) }
}

async function setAutofill ({ url, on, submit } = {}) {
  if (on !== undefined) {
    await setSiteFlag('autofill', url, !!on)
    if (!on) await setSiteFlag('autosubmit', url, false)
  }
  if (submit !== undefined) {
    if (submit && !(await getSiteFlag('autofill', url))) throw new VaultError(CODES.DENIED, 'autosubmit needs autofill')
    await setSiteFlag('autosubmit', url, !!submit)
  }
  return getAutofill({ url })
}

/**
 * La dirección cuyo AJUSTE manda. El ajuste se enciende en el popup, que solo ve la
 * página principal: en un marco (el acceso de Apple es un iframe de idmsa.apple.com) se
 * mira el de la página que lo contiene. Las ENTRADAS, en cambio, salen siempre de la
 * dirección del propio marco (`sender.url`, que da Chrome): un marco de terceros no se
 * lleva la credencial del sitio que lo contiene, solo la suya.
 */
const settingUrlOf = (sender) => (sender.frameId === 0 ? sender.url : sender.tab?.url) || ''

const sameUser = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase()

async function autofillFor ({ username } = {}, sender) {
  if (!sender?.tab || !sender.url) return null
  const url = sender.url
  const ajuste = await getAutofill({ url: settingUrlOf(sender) })
  if (!ajuste.on) return null
  const metas = (await findFor(url)).filter(m => m.hasSecret || m.type === 'login')
  if (!metas.length) return null
  const v = await connect()
  // Si la página ya dice de quién es la contraseña (el usuario escrito, o el que viaja
  // junto a la clave en el segundo paso), manda ese nombre, por encima de la
  // predeterminada. Sin ninguna entrada de ese usuario no se rellena: la de otra cuenta
  // sería la clave equivocada.
  if (username) {
    let elegida = metas.find(m => sameUser(m.hint, username))
    if (!elegida) {
      for (const m of metas) {
        const pub = await getEntry(v, m.id, ['username'])
        if (sameUser(pub?.username, username)) { elegida = m; break }
      }
    }
    if (!elegida) return null
    const e = await getEntry(v, elegida.id, ['username', 'secret'])
    if (ajuste.submit) await armTab(sender.tab.id, e?.username)
    return { username: e?.username || '', secret: e?.secret || '', submit: ajuste.submit }
  }
  const predet = await getDefault({ url })
  const elegida = metas.find(m => m.id === predet) || (metas.length === 1 ? metas[0] : null)
  if (!elegida) return null
  const e = await getEntry(v, elegida.id, ['username', 'secret'])
  if (ajuste.submit) await armTab(sender.tab.id, e?.username)
  return { username: e?.username || '', secret: e?.secret || '', submit: ajuste.submit }
}

/**
 * ESTA PESTAÑA ACABA DE ENTRAR SOLA: lo que permite avisar del código de verificación del
 * paso siguiente, aunque llegue en otra página (Google cambia de página entre la contraseña
 * y el código). Dura 5 minutos y se apunta con el usuario que se rellenó.
 */
const ARMED_TTL_MS = 5 * 60 * 1000
const armedKey = (tabId) => `armed/${tabId}`
async function armTab (tabId, username) {
  await chrome.storage.session.set({ [armedKey(tabId)]: { at: Date.now(), username: String(username || '') } })
}
async function armedTab (tabId) {
  const a = (await chrome.storage.session.get(armedKey(tabId)))[armedKey(tabId)]
  return a && Date.now() - a.at < ARMED_TTL_MS ? a : null
}

/**
 * UN ENVÍO POR FORMULARIO. La página pide permiso antes de pulsar, con la firma del
 * formulario (dirección + qué casillas tiene). La misma firma en la misma pestaña no se
 * envía dos veces: un acceso fallido que vuelve con el mismo formulario se queda quieto en
 * vez de entrar en bucle. Un formulario DISTINTO (el segundo paso, otra pantalla) tiene
 * otra firma y sí se envía.
 *
 * Vive en `chrome.storage.session` porque un envío fallido suele recargar la página, y con
 * ella la memoria del content script. Caduca a los 5 minutos: volver a entrar más tarde en
 * la misma pestaña (tras salir de la cuenta) vuelve a enviar.
 */
const AUTOSUBMIT_TTL_MS = 5 * 60 * 1000
const autosubmitKey = (tabId) => `autosubmit/${tabId}`

async function claimAutosubmit ({ sig } = {}, sender) {
  if (!sender?.tab || !sender.url || !sig) return false
  if (!(await getAutofill({ url: settingUrlOf(sender) })).submit) return false
  const k = autosubmitKey(sender.tab.id)
  const ahora = Date.now()
  const vistos = ((await chrome.storage.session.get(k))[k] || {})
  for (const [s, ts] of Object.entries(vistos)) if (ahora - ts > AUTOSUBMIT_TTL_MS) delete vistos[s]
  const firma = `${hostOf(sender.url)}|${String(sig).slice(0, 2000)}`
  if (vistos[firma]) return false
  vistos[firma] = ahora
  await chrome.storage.session.set({ [k]: vistos })
  return true
}

chrome.tabs.onRemoved.addListener(id => { chrome.storage.session.remove(autosubmitKey(id)).catch(() => {}) })

/**
 * AVISAR AL MESSENGER cuando, tras entrar sin pulsar, el sitio pide un código de
 * verificación (dueño, 2026-12-18: «si pide un código de verificación manda un
 * messenger», y «cada dispositivo es autónomo y puede enviar mensajes al messenger»).
 *
 * La extensión es un aparato del acta, como el agente de la terminal, y habla el mismo
 * protocolo: `own.js` de remote-agent, copiado tal cual (`build.mjs`). El mensaje va
 * sellado a los demás aparatos de la cuenta por la conexión que ya tiene con el proxio, y
 * en el messenger sale en el hilo de este aparato.
 *
 * Solo con ENVIAR AL RELLENAR encendido: es el caso en que nadie está mirando la página.
 * Una vez por sitio y pestaña cada 5 minutos, que un código que tarda no repita el aviso.
 * Un perfil propio (sin cuenta) no tiene a quién escribir: se dice, no se inventa.
 */
let own = null
let ownClient = null
let ownActa = null

/**
 * Una conexión APARTE, la del messenger (`app: 'messenger'`), con su sello: el messenger solo
 * abre sobres marcados `messenger`, y los de la bóveda van marcados `passmanager`. Es lo
 * mismo que hace el agente de la terminal. El proxio entrega a cada conexión lo de su app,
 * así que los acuses del messenger llegan aquí y lo de la bóveda sigue por la otra.
 */
async function ownSender () {
  const prof = await activeProfile()
  if (prof.kind !== 'linked') throw new VaultError('no-account', 'this profile has no account to write to')
  if (own && ownClient) return own
  const v = await identity.vaultStatus()
  if (!v?.paired) throw new VaultError(CODES.NO_LINK, 'this profile is not linked to any vault')
  const myPub = await identity.publickey()
  const c = new WebSocketProxyClient({
    url: v.proxy || PROXY_URL,
    app: 'messenger',
    acceptDirectFrom: () => false,
    requireSealed: true,
    sealing: identitySealing(identity, { app: 'messenger' }),
  })
  await c.connect()
  await c.identifyAs({ publickey: myPub, sign: (d) => identity.sign(d) })
  const refresh = async () => {
    ownActa = (await (await identityCore()).handlers.profileActa({}))?.acta || null
    return !!ownActa
  }
  await refresh()
  const o = ownMessages({ client: c, myPub, acta: () => ownActa, catchUp: refresh, warn: (m) => console.warn('[own]', m) })
  // Los acuses del messenger: sin ellos `own.js` reenvía al aparato conectado.
  c.on('message', (from, payload, meta) => { o.handle(from, payload, meta).catch(() => {}) })
  own = o
  ownClient = c
  return own
}

function dropOwn () {
  try { own?.close?.() } catch (_) {}
  try { ownClient?.close?.() } catch (_) {}
  own = null
  ownClient = null
  ownActa = null
}

const CODE_NOTICE_TTL_MS = 5 * 60 * 1000
const codeNoticeKey = (tabId) => `code-notice/${tabId}`

async function codeNeeded ({ username } = {}, sender) {
  if (!sender?.tab || !sender.url) return { sent: false, why: 'no-tab' }
  const url = settingUrlOf(sender)
  if (!(await getAutofill({ url })).submit) return { sent: false, why: 'off' }
  const armed = await armedTab(sender.tab.id)
  if (!armed) return { sent: false, why: 'not-armed' }
  const host = hostOf(url)
  const k = codeNoticeKey(sender.tab.id)
  const vistos = (await chrome.storage.session.get(k))[k] || {}
  if (vistos[host] && Date.now() - vistos[host] < CODE_NOTICE_TTL_MS) return { sent: false, why: 'already' }
  vistos[host] = Date.now()
  await chrome.storage.session.set({ [k]: vistos })
  const who = String(username || armed.username || '').trim().slice(0, 120)
  const text = who
    ? `🔐 ${host} pide un código de verificación para ${who}.\n🔐 ${host} asks for a verification code for ${who}.`
    : `🔐 ${host} pide un código de verificación.\n🔐 ${host} asks for a verification code.`
  try {
    const r = await (await ownSender()).send({ text, ctx: { title: 'Dotrino Contraseñas' } })
    console.info('[code-needed] sent to', r.sentTo.length, 'device(s)')
    return { sent: true, to: r.sentTo.length }
  } catch (err) {
    // Que no falle en silencio: la página no enseña nada, así que se dice aquí.
    console.warn('[code-needed] not sent:', err?.code || '', err?.message || err)
    throw err
  }
}

chrome.tabs.onRemoved.addListener(id => { chrome.storage.session.remove([codeNoticeKey(id), armedKey(id)]).catch(() => {}) })

/**
 * BUSCAR una entrada por texto, en toda la bóveda y no solo en este sitio.
 *
 * Es para el caso que el dueño describió el 2026-08-28: *«a veces cambia el subdominio y
 * la clave es la misma»*. Sin esto, la cuenta que sirve existe pero no hay forma de
 * llegar a ella desde la página nueva.
 *
 * **No la puede pedir la página.** Y no es `list` disfrazado (DISENO §2): exige un
 * término que escribe una persona y devuelve un puñado de vistas públicas. La lista
 * entera sigue sin poder pedirse.
 */
async function searchEntries ({ q, limit } = {}) {
  const texto = String(q || '').trim()
  if (texto.length < 2) return []
  const v = await connect()
  if (typeof v.search !== 'function') return []
  return v.search(texto, { limit: Math.min(Number(limit) || 20, 50) })
}

/**
 * PONERLE NOMBRE a una entrada. Solo desde la UI de la extensión.
 *
 * Hasta el 2026-08-29 el nombre de una entrada se calculaba de su contenido —el usuario,
 * el correo, el primer campo— y no se podía tocar. Está bien para no dejar filas en
 * blanco, pero es una suposición, y con dos cuentas del mismo sitio la suposición dice lo
 * mismo de las dos. Con un nombre escrito, el usuario las distingue como quiera.
 *
 * Vacío lo quita, y vuelve el calculado: nunca se queda una fila sin nombre.
 */
async function renameEntry ({ id, name } = {}) {
  if (!id) throw new VaultError(CODES.NOT_FOUND, 'no id given')
  const v = await connect()
  await v.patch(id, { name: String(name || '').trim().slice(0, 80) })
  try { await cache.forget(id) } catch (_) {}
  forgetFinds()
  return { ok: true }
}

/**
 * LOS PEDIDOS DE APROBACIÓN que esperan a este navegador.
 *
 * Cuando la bóveda vive fuera y OTRO aparato le pide una llave privada, la bóveda no
 * decide sola: se lo pregunta a los aparatos que llevan el permiso `aprueba` (§2.0). Este
 * puede ser uno de ellos — hasta hoy tenía la capacidad y nada que la usara.
 *
 * Devuelve `{ can, items }`: si este navegador no puede aprobar, la lista ni se pide.
 */
/**
 * Al ABRIR el popup se vuelve a abrir la identidad, una sola vez.
 *
 * Es cuando se jala el acta del vault, o sea cuando este aparato se entera de que sus
 * permisos cambiaron. Una página lo hace en cada carga; el service worker no, porque el
 * núcleo se queda vivo — así que el permiso nuevo no llegaba nunca. Se hace aquí, al
 * abrir, y no en cada vuelta del sondeo: rehacer el núcleo no es gratis.
 */
async function refreshIdentity () {
  try { return await identity.refresh() } catch (_) { return { ok: false } }
}

async function approvalsList () {
  try {
    if (!(await identity.canApprove())) return { can: false, items: [] }
    const r = await identity.approvals('approvals')
    return { can: true, items: Array.isArray(r?.items) ? r.items : [] }
  } catch (_) {
    // Sin bóveda enlazada, o sin papel: no es un error que enseñar, es que no aplica.
    return { can: false, items: [] }
  }
}

/** Decir que sí o que no a UN pedido. Lo firma la identidad de este aparato. */
async function approvalsAnswer ({ id, yes } = {}) {
  if (!id) throw new VaultError(CODES.NOT_FOUND, 'no id given')
  await identity.approvals(yes ? 'approve' : 'deny', id)
  return { ok: true }
}

/**
 * EN QUÉ SITIOS HAY ALGO GUARDADO. Solo desde la UI de la extensión.
 *
 * Es con lo que el gestor abre: la lista de dominios, en vez de un buscador en blanco
 * donde hay que adivinar qué escribir (dueño, 2026-08-29). De aquí no sale ni un id ni un
 * nombre — el dominio ya viaja en claro, porque es lo que permite emparejar con la página
 * sin poder abrir nada (§5).
 */
async function sitesOf () {
  const v = await connect()
  if (typeof v.sites !== 'function') return []
  return v.sites()
}

/**
 * LA VISTA PÚBLICA DE UNA ENTRADA, para el gestor (§4.3).
 *
 * El gestor se abre en su propia pestaña y sobrevive a un refresco, así que no le vale
 * llevarse la vista en memoria: al recargar tiene que volver a pedirla. Sale de `find`,
 * que es de donde salen todas — el sitio viaja en la dirección de la pestaña junto al id.
 *
 * **No es `list` con otro nombre**: pide UNA por su id, y el id lo tenía ya quien
 * pregunta. Sin la lista de arriba no se llega aquí.
 */
async function entryView ({ id, url } = {}) {
  if (!id) throw new VaultError(CODES.NOT_FOUND, 'no id given')
  const hay = url ? await findFor(url).catch(() => []) : []
  const hit = hay.find(e => e.id === id)
  if (!hit) throw new VaultError(CODES.NOT_FOUND, 'there is no entry with that id')
  return stripDigest([hit])[0]
}

/**
 * ¿LO ESCRITO CAMBIA ALGO? Por resúmenes, sin abrir la entrada (§4.0.2).
 *
 * Es lo que le permite al gestor editar un campo privado **sin traérselo**: el usuario
 * escribe encima, y aquí se dice si eso es lo mismo que hay guardado, algo distinto o un
 * dato que la entrada no tenía. Reemplazar sí puede; ver, no (dueño, 2026-08-29).
 *
 * Un solo método para todos los campos, también los públicos: el gestor tiene su valor
 * delante y podría compararlos él, pero entonces habría dos formas de contestar la misma
 * pregunta y acabarían diciendo cosas distintas.
 *
 * Lo que sale de aquí son conclusiones —`same`/`changed`/`new`—, nunca los resúmenes.
 */
async function entryDiff ({ id, url, pairs } = {}) {
  const lista = Array.isArray(pairs) ? pairs.filter(x => x && x.key) : []
  if (!id || !lista.length) return {}
  const metas = url ? await findFor(url).catch(() => []) : []
  const m = metas.find(e => e.id === id)
  if (!m?.fieldHashes) return {}
  const iguales = await sameAs([m], lista.map(x => ({ key: x.key, value: String(x.value ?? '') })))
  const out = {}
  for (const { key } of lista) {
    out[key] = iguales.has(`${id}|${key}`) ? 'same' : (m.fieldHashes[key] ? 'changed' : 'new')
  }
  return out
}

/**
 * GUARDAR LOS CAMBIOS de una entrada. Solo desde la UI de la extensión.
 *
 * Se manda entero de una vez —un botón para todo (dueño, 2026-08-29)—, y va por `patch`:
 * la fusión ocurre dentro de la bóveda, así que editar el nombre de un registro no saca
 * su contraseña ni la pone en riesgo si algo falla a medias.
 */
async function patchEntry ({ id, changes } = {}) {
  if (!id) throw new VaultError(CODES.NOT_FOUND, 'no id given')
  const v = await connect()
  const out = await v.patch(id, changes || {})
  try { await cache.forget(id) } catch (_) {}
  forgetFinds()
  return out
}

/** Quitar una entrada de la bóveda. Solo desde la UI de la extensión, y con aviso. */
async function removeEntry ({ id, url }) {
  if (!id) throw new VaultError(CODES.NOT_FOUND, 'no id given')
  const v = await connect()
  await v.remove(id)
  try { await cache.forget(id) } catch (_) {}
  // Si era la predeterminada, deja de serlo: un valor por defecto que apunta a lo que ya
  // no está deja el modal eligiendo una entrada fantasma.
  try {
    const k = await defaultKey(url)
    if (k && (await store.get(k)) === id) await store.del(k)
  } catch (_) {}
  forgetFinds()
  return { ok: true }
}

// --- LA PESTAÑA DE BÓVEDA SIRVE ESTA MISMA BÓVEDA ------------------------------------
//
// «Ambas bóvedas deben compartir los datos» (dueño, 2026-09-21). La bóveda de dentro de la
// extensión y la pestaña «Esta pestaña es tu bóveda» son UNA: la pestaña no tiene otra copia,
// solo pone la conexión para que otro aparato de la cuenta —el equipo donde entraste con
// usuario y contraseña, por ejemplo— le pida contraseñas mientras esté abierta.
//
// El reparto, y por qué es este:
//   · la PESTAÑA sostiene el socket con el proxio, porque un worker se duerme a los 30 s;
//   · AQUÍ se decide y se escribe: el almacén es el mismo que usa la bóveda propia
//     (`sealedStoreOf`), con sus escrituras en fila. Dos escritores se pisarían.
//
// El responder es el del pilar (`SealedResponder`), el mismo del demonio y de
// `vault.dotrino.com/vault`: la política no se reescribe por bóveda.

let serving = null   // { pid, responder, members, replies }

/** Una pregunta a la pestaña de bóveda (`logins.js`), que es donde corre el núcleo. */
function alaPestana (op, payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ op, ...payload }, (r) => {
      if (chrome.runtime.lastError) return reject(new VaultError(CODES.DENIED, 'the vault tab is not open'))
      if (r?.error) return reject(new VaultError(CODES.DENIED, r.error.message))
      resolve(r?.result)
    })
  })
}

async function membersNow () {
  return (await (await identityCore()).handlers.profileMembers({})).members || []
}

async function servingFor (pid) {
  const prof = await activeProfile()
  // La pestaña atiende la cuenta con la que se abrió. Si cambiaste de cuenta, firmar y
  // abrir serían los de otra: se para y se dice.
  if (prof.id !== pid) throw new VaultError(CODES.DENIED, 'the active account changed: reopen the vault tab')
  if (prof.kind !== 'own') throw new VaultError(CODES.DENIED, 'this account keeps its passwords in another vault')
  const { sealed, vault: propia } = await ownSealed(pid)
  if (serving?.pid === pid) return serving

  const s = { pid, members: [], replies: new Map(), responder: null }
  const miembro = (pub) => s.members.find((m) => samePubkey(m.pub, pub)) || null
  s.responder = new SealedResponder({
    // Aquí no hay socket: el responder «envía» a este buzón y la pestaña lo manda de verdad.
    client: {
      on () {},
      off () {},
      sendSealedTo (to, msg, { peerEncPub } = {}) { s.replies.set(`${to}|${msg?.rid}`, { to, msg, peerEncPub }) }
    },
    store: sealed,
    // Se lee cada vez: la copia de recuperación puede crearse con la pestaña ya sirviendo.
    recipients: async () => ownRecipients(await storeFor(pid).get(RECOVERY_OF(pid))),
    // Quién puede pedir lo dice el ACTA: un aparato con `passwords`. Esta extensión no se
    // pide a sí misma por la red: lo suyo lo abre directo.
    isAllowed: (pub) => { const m = miembro(pub); return !!m && !m.isMe && (m.caps || []).includes('passwords') },
    encPubOf: (pub) => miembro(pub)?.encPub || null,
    // LA POLÍTICA ES LA DEL BINARIO, y la decide su núcleo, que corre en la pestaña de
    // bóveda: sin nadie que apruebe no se pregunta; con aprobadores, se les manda el pedido
    // (a su teléfono) salvo que el acta dé `unattended`. Antes aquí se preguntaba siempre en
    // pantalla, y eso era otra regla en otra bóveda.
    needsApproval: (pub) => alaPestana('vault.needs', { pubkey: pub }),
    approve: ({ op, payload, pubkey }) => alaPestana('vault.approve', { req: { op, payload, pubkey } })
  })
  serving = s
  return s
}

/**
 * LA DEUDA DE ENVOLTURAS. Un aparato que recibió `passwords` después de escrita una entrada
 * no la puede abrir: nadie se la envolvió. Esta bóveda está entre los destinatarios de todo,
 * así que se la envuelve ella con `rewrapFor` —la llave no sale del núcleo— sin pedirle a
 * nadie la contraseña de recuperación.
 */
async function settleDebt (s) {
  const sealed = sealedStoreOf(s.pid)
  if (!(await sealed.incompleteMembers()).length) return null
  const core = await identityCore()
  const r = await sealed.rewrapAll({
    holder: { pub: await identity.publickey(), rewrapFor: (x) => core.handlers.rewrapFor(x) }
  })
  if (r.failed.length) console.error('[vault-tab] could not rewrap %d generation(s): %s', r.failed.length, r.failed[0].error)
  return r
}

/**
 * UNA petición que llegó a la pestaña. Devuelve lo que hay que contestar —`{ to, msg,
 * peerEncPub }`, para que la pestaña lo selle y lo mande— o `null` si no se contesta.
 */
async function serveRequest ({ pid, from, pubkey, msg, sealed } = {}) {
  let s
  try {
    s = await servingFor(pid)
  } catch (e) {
    // Sin contestar, el otro lado espera hasta su tope y ve «nadie respondió», que es
    // mentira: la bóveda está, y está diciendo que no puede. Se le dice con su código —solo
    // si es de la cuenta: a un desconocido no se le cuenta nada.
    const m = (await membersNow()).find((x) => samePubkey(x.pub, pubkey))
    if (!m?.encPub || !(m.caps || []).includes('passwords')) return null
    return { to: from, msg: replyError(msg?.rid, e?.code || CODES.UNKNOWN, e?.message), peerEncPub: m.encPub }
  }
  s.members = await membersNow()
  await settleDebt(s)
  await s.responder.handle({ from, pubkey, msg, sealed })
  const k = `${from}|${msg?.rid}`
  const r = s.replies.get(k) || null
  s.replies.delete(k)
  return r
}

/** Al encender la pestaña: comprueba que esta cuenta puede servir y paga la deuda. */
async function serveStart ({ pid } = {}) {
  const s = await servingFor(pid)
  s.members = await membersNow()
  const deuda = await settleDebt(s)
  const devices = s.members.filter((m) => !m.isMe && (m.caps || []).includes('passwords')).length
  return { ok: true, devices, rewrapped: deuda?.wrapped || 0 }
}

// --- las contraseñas generadas en esta sesión (DISENO §4.1.2) --------------------
//
// Una contraseña generada que se pierde antes de guardarla deja al usuario fuera de su
// cuenta: el registro falla y borra el formulario, la pestaña se cierra, se pulsa «Otra»
// sin querer. Por eso cada una que se enseña queda apuntada hasta que se cierre el
// navegador, y se puede volver a copiar o a usar.
//
//   · en `chrome.storage.session`: nunca toca el disco y muere con el navegador;
//   · se genera AQUÍ, con el generador de la librería, y se apunta en el mismo paso — no
//     hay forma de enseñar una que no quede apuntada;
//   · solo la leen las pantallas de la extensión: estas operaciones no están en la lista
//     de lo que puede pedir una página (ver el filtro de origen de abajo);
//   · salir de una cuenta de equipo prestado las borra: son de quien estaba sentado.
const GENERATED = 'passmanager/generated'
const MAX_GENERATED = 30

/** El sitio, solo si es una página web: `chrome://` o la propia extensión no son un sitio. */
const webHostOf = (url) => /^https?:/i.test(url || '') ? hostOf(url) : ''

async function generatedList () {
  const l = (await chrome.storage.session.get(GENERATED))[GENERATED]
  return Array.isArray(l) ? l : []
}

async function generateNew ({ url } = {}) {
  const item = {
    id: crypto.randomUUID(),
    value: generatePassword({ length: 20 }),
    host: webHostOf(url),
    ts: Date.now(),
  }
  const l = [item, ...(await generatedList())].slice(0, MAX_GENERATED)
  await chrome.storage.session.set({ [GENERATED]: l })
  return item
}

/** La más reciente de ese sitio, para no inventar otra cada vez que se abre el modal. */
async function generatedLast ({ url } = {}) {
  const host = webHostOf(url)
  if (!host) return null
  return (await generatedList()).find(g => g.host === host) || null
}

async function generatedForget ({ id } = {}) {
  const l = await generatedList()
  await chrome.storage.session.set({ [GENERATED]: l.filter(g => g.id !== id) })
  return { ok: true }
}

async function generatedClear () {
  await chrome.storage.session.remove(GENERATED)
  return { ok: true }
}

const OPS = {
  status,
  'vault-state': p => vaultState(p),
  'gen-new': p => generateNew(p),
  'gen-last': p => generatedLast(p),
  'gen-list': () => generatedList(),
  'gen-forget': p => generatedForget(p),
  'gen-clear': () => generatedClear(),
  capture,
  'pending-save': pendingSave,
  'pending-detail': pendingDetail,
  'save-pending': savePending,
  'dismiss-pending': dismissPending,
  'webauthn-has': webauthnHas,
  'webauthn-create': webauthnCreate,
  'webauthn-get': webauthnGet,
  // Del aviso de la extensión (no de la página): qué se ofrece y qué eligió la persona.
  'passkey-offer': passkeyOffer,
  'passkey-choose': passkeyChoose,
  'passkey-wait': passkeyWait,
  link: p => link(p),
  unlink,
  profiles: listProfiles,
  'profile-add': addProfile,
  'profile-use': useProfile,
  'profile-rename': renameProfile,
  'profile-get': getProfile,
  'profile-set': setProfile,
  'profile-remove': removeProfile,
  'login-forget': (p) => forgetLogin(p),
  find: async p => stripDigest(await findFor(p.url)),
  offers: p => offersFor(p),
  search: async p => stripDigest(await searchEntries(p)),
  remove: p => removeEntry(p),
  rename: p => renameEntry(p),
  sites: () => sitesOf(),
  approvals: () => approvalsList(),
  'identity-refresh': () => refreshIdentity(),
  // La cuarta bóveda del ecosistema, convirtiéndose (`sealed-passwords.md` §2.7).
  'sealed-needs': () => ownNeedsConvert(),
  'sealed-convert': (p) => ownConvert(p),
  'approvals-answer': p => approvalsAnswer(p),
  'entry-view': p => entryView(p),
  'entry-diff': p => entryDiff(p),
  patch: p => patchEntry(p),
  // Lleva a la pantalla que arregla una bóveda sin convertir. La puede pedir la página
  // (el botón del modal) porque no toca nada: abre una pantalla de la extensión, y lo que
  // se decida ahí se decide con el usuario delante.
  'open-convert': () => chrome.tabs.create({ url: chrome.runtime.getURL('src/manager.html#view=convert') }).then(() => ({ ok: true })),
  'default-get': p => getDefault(p),
  'default-set': p => setDefault(p),
  'autofill-get': p => getAutofill(p),
  'code-needed': (p, sender) => codeNeeded(p, sender),
  'autofill-set': p => setAutofill(p),
  autofill: (p, sender) => autofillFor(p, sender),
  'autosubmit-claim': (p, sender) => claimAutosubmit(p, sender),
  get: async p => getEntry(await connect(), p.id, p.keys),
  put: async p => { forgetFinds(); return (await connect()).put(p.entry) },
}

/**
 * LO QUE LA PANTALLA DE INICIOS DE SESIÓN LE PIDE A LA IDENTIDAD.
 *
 * El núcleo vive aquí y no puede haber dos sobre el mismo almacén (`identity-core.js`), así
 * que la página del gestor —que es donde corren el OPAQUE y el socket, porque un worker no
 * puede embeber el sandbox ni sostener una conexión— pide por mensaje lo que necesita de
 * ella. **Ninguna llave privada cruza**: se pide una firma, no la llave.
 *
 * Solo lo atiende lo que venga de la propia extensión; el filtro de origen de abajo ya lo
 * garantiza, y estas operaciones no están en la lista que puede pedir una página.
 */
const ID_OPS = {
  'id.whoami': async () => {
    const { handlers } = await identityCore()
    const { id } = await handlers.currentProfile()
    return { id, publickey: await identity.publickey() }
  },
  'id.signData': async ({ data }) => (await identityCore()).handlers.signData({ data }),
  // LA BÓVEDA DE LA PESTAÑA (`logins.js`) corre el núcleo del binario y le habla a esta
  // identidad como si la tuviera delante: cualquier handler, por nombre. Solo desde las
  // páginas de la propia extensión (el filtro de abajo), y lo que vuelve es lo que devuelve
  // el handler — ninguna llave privada.
  'id.handler': async ({ name, params } = {}) => {
    const core = await identityCore()
    if (typeof name !== 'string' || typeof core.handlers[name] !== 'function') {
      throw Object.assign(new Error(`identity: unknown handler ${name}`), { code: 'bad-handler' })
    }
    return core.handlers[name](params || {})
  },
  // La llave de sellado de la bóveda la guarda la pestaña: cuando el acta pide una nueva,
  // se le pregunta a ella (`logins.js`, `vault.mintSealKey`).
  'id.sealKeysFromTab': async ({ on } = {}) => (await identityCore()).handlers.setSealKeyProvider({
    provider: on ? () => alaPestana('vault.mintSealKey', {}) : null
  }),
  'id.state': async () => {
    const core = await identityCore()
    return { me: core.me, masterLocked: !!core.masterLocked }
  },
  'id.signDelegation': async ({ sub, scope, opts }) =>
    (await identityCore()).handlers.signDelegation({ sub, scope, ...(opts || {}) }),
  'id.listDelegations': async () => (await identityCore()).handlers.listDelegations({}),
  'id.revokeDelegation': async ({ nonce }) => (await identityCore()).handlers.revokeDelegation({ nonce }),
  'id.revokeDevice': async ({ sub }) => (await identityCore()).handlers.revokeDevice({ sub }),
  'id.admitMember': async (m) => (await identityCore()).handlers.admitMember(m),
  'id.profileActa': async () => (await identityCore()).handlers.profileActa({}),
  'id.joinProfile': async ({ acta }) => (await identityCore()).handlers.joinProfile({ acta }),
  // Las dos mitades de ENTRAR CON CONTRASEÑA que son del núcleo. La otra mitad —hablar con
  // la bóveda— la hace la página, que es la única que puede con el WASM y con un socket.
  'id.adoptLogin': async ({ entrada, remember, proxy }) => {
    const r = await identity.adoptLogin(entrada, { remember, proxy })
    // Se apunta a la vista, aunque `pmOf` ya lo deduzca del inicio de sesión: lo abierto
    // era de la cuenta de antes y no se reutiliza con esta identidad.
    await setPmOf(r.id, { kind: 'linked' })
    // Y su dirección, para volver a pedir la contraseña cuando la sesión se cierre.
    await rememberLogin({ address: entrada.address, user: entrada.user })
    dropOpen()
    await cache.forget()
    return r
  },
  // Lo que la página necesita para AVISAR a la bóveda de que se va: quién es esta sesión y
  // por dónde. La llave NO sale de aquí — la página firma pidiendo `id.signData`.
  'id.loginMeta': () => identity.loginMeta(),
  'id.logoutLogin': async ({ id = null } = {}) => {
    const r = await identity.leaveLogin(id)
    await generatedClear()
    return r
  },
  // EL SELLADO de la pestaña de bóveda: su socket abre y sella con la llave de cifrado del
  // PERFIL, que vive aquí. Se le pide que abra o que selle; la privada no cruza.
  'id.encPub': () => identity.encryptionPubkey(),
  'id.encrypt': ({ recipients, plaintext }) => identity.encrypt(recipients, plaintext),
  'id.decrypt': ({ from, envelope }) => identity.decrypt(from, envelope),
  // Y las contraseñas que le piden a esa pestaña, que se deciden y se escriben aquí.
  'pm.serve-start': (p) => serveStart(p),
  'pm.serve': (p) => serveRequest(p)
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const op = ID_OPS[msg?.op] || OPS[msg?.op]
  if (!op) { sendResponse({ error: { code: 'unknown-op' } }); return false }

  // Una PÁGINA solo puede preguntar qué hay para su sitio y pedir una credencial;
  // nunca enlazar, desenlazar ni escribir. Si la página que tienes delante pudiera
  // cambiar a qué bóveda se le pide, podría apuntar la extensión a la suya.
  //
  // La señal NO es `sender.tab`: las páginas de la propia extensión también corren en
  // una pestaña cuando se abren así (`chrome-extension://<id>/src/popup.html`), y con
  // esa comprobación el popup abierto en pestaña no podía ni enlazar. Lo que distingue
  // a una página ajena es su ORIGEN.
  //
  // El origen se saca de `getURL('')` y no se escribe a mano: en Firefox es
  // `moz-extension://<uuid>/` (y el uuid no es `runtime.id`), así que con
  // `chrome-extension://` escrito el popup de Firefox no podía ni cambiar de perfil.
  const base = chrome.runtime.getURL('')   // termina en «/»
  const deLaExtension = sender.origin ? sender.origin + '/' === base : (sender.url || '').startsWith(base)
  // Cambiar de perfil es cambiar de bóveda: si una página pudiera, te enseñaría las
  // credenciales de otro perfil o te las guardaría en el que ella eligiera.
  //
  // `capture` y `pending-save` SÍ los puede disparar la página, y es a propósito: son
  // los dos lados del aviso de guardar. Ninguno escribe en la bóveda ni saca nada de
  // ella — uno apunta lo que el propio sitio acaba de recibir, y el otro contesta un sí o
  // un no y ni siquiera dice de qué sitio. Fuera de esta lista se quedan los dos que
  // sí tocan la bóveda: `save-pending`, que escribe, y `pending-detail`, que la lee
  // para decir qué cambia. Los dos se piden desde el iframe del aviso, que es de la
  // extensión.
  //
  // `code-needed` también puede pedirlo la página: no toca la bóveda, manda un texto fijo
  // (sitio y usuario) a los aparatos de la cuenta, solo donde el usuario encendió «entrar
  // sin pulsar», y como mucho una vez cada 5 minutos por sitio y pestaña.
  if (!deLaExtension && !['find', 'get', 'autofill', 'autosubmit-claim', 'code-needed', 'status', 'webauthn-has', 'webauthn-create', 'webauthn-get', 'capture', 'pending-save', 'offers', 'open-convert'].includes(msg.op)) {
    sendResponse({ error: { code: CODES.DENIED } })
    return false
  }

  Promise.resolve(op(msg.payload || {}, sender))
    .then(result => { if (PROFILE_OPS.has(msg.op)) repaintIcon(); sendResponse({ result }) })
    .catch(e => sendResponse({ error: { code: e?.code || 'error', message: e?.message } }))
  return true
})
