/**
 * `dotrino-passmanager serve` CON UN CLIENTE DE HOY: se arranca el comando de verdad (en una
 * carpeta de usuario vacía y contra un proxio de prueba), un aparato se empareja con la
 * invitación que imprime, teclea su código y pide una credencial sellada.
 *
 *   node --test test/serve.e2e.test.mjs
 */
import { testProxy } from '../extension/test/_isolate.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createIdentityCore } from '@dotrino/identity/vault/core.js'
import { parseInvite } from '@dotrino/vault/invite'
import { WebSocketProxyClient } from '@dotrino/proxy-client'

import { ProxyTransport } from '../lib/src/transport/proxy.js'

const BIN = fileURLToPath(new URL('../bin/passmanager.js', import.meta.url))

/** Un núcleo de identidad entero, en memoria: el mismo que corre en el navegador. */
async function deviceCore () {
  const mem = new Map()
  let peers = {}
  return createIdentityCore({
    kv: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) },
    peers: {
      async initPeerStorage () {},
      loadPeers: () => peers,
      savePeers: (m) => { peers = m },
      setPeersDirect: (m) => { peers = m || {} },
      upsertPeer: (pub, patch) => { peers[pub] = { ...(peers[pub] || {}), ...patch, publickey: pub }; return peers[pub] },
      onDirty () {}
    },
    makeSync: null
  })
}

/** Espera a que la salida del comando traiga `re`. */
function until (child, out, re, ms = 20000) {
  return new Promise((resolve, reject) => {
    const look = () => { const m = out.text.match(re); if (m) { done(); resolve(m) } }
    const done = () => { clearTimeout(timer); child.stdout.off('data', look); child.off('exit', exited) }
    const exited = () => { done(); reject(new Error(`serve exited before ${re}:\n${out.text}`)) }
    const timer = setTimeout(() => { done(); reject(new Error(`serve never said ${re}:\n${out.text}`)) }, ms)
    child.stdout.on('data', look)
    child.on('exit', exited)
    look()
  })
}

test('serve: un cliente de hoy se empareja con la bóveda del comando', async (t) => {
  const net = await testProxy()
  const home = await mkdtemp(join(tmpdir(), 'pm-serve-'))
  const child = spawn(process.execPath, [BIN, 'serve', '--pair'], {
    env: { ...process.env, HOME: home, DOTRINO_PROXY: net.url }
  })
  const out = { text: '' }
  child.stdout.on('data', (d) => { out.text += d })
  child.stderr.on('data', (d) => { out.text += d })
  t.after(async () => {
    child.kill('SIGKILL')
    await rm(home, { recursive: true, force: true })
    await net.proxy.stop?.()
  })

  child.stdin.write('una contraseña larga de prueba\nuna contraseña larga de prueba\n')
  const [url] = await until(child, out, /https:\/\/\S+/)

  const core = await deviceCore()
  let code = null
  const off = core.onVaultEvent((e) => { if (e?.phase === 'challenge') code = e.code })
  const paired = core.handlers.vaultPair({ qr: parseInvite(url), label: 'gestor', join: 'new', approveTimeoutMs: 30000 })
  paired.catch(() => {})
  await Promise.race([until(child, out, /Escribe el código que muestra/), paired])
  for (let i = 0; i < 100 && !code; i++) await new Promise((r) => setTimeout(r, 100))
  assert.ok(code, 'the device never showed its code')
  child.stdin.write(code + '\n')

  assert.ok((await paired)?.ok, 'pairing did not finish')
  off()
  await until(child, out, /Aparato conectado/)

  // Y lo del gestor, sellado, como lo hace la extensión. `serve` relee el acta cada 3 s.
  await new Promise((r) => setTimeout(r, 3500))
  const h = core.handlers
  const sealing = {
    async seal (msg, peerEncPub) {
      return {
        app: 'passmanager',
        sealed: await h.encrypt({ recipients: [{ encryptionPubkey: peerEncPub }], plaintext: JSON.stringify(msg) }),
        from: await h.getEncryptionPubkey()
      }
    },
    async open (env) {
      return JSON.parse((await h.decrypt({ senderEncryptionPubkey: env.from, myToken: null, envelope: env.sealed })).plaintext)
    },
    isSealed: (m) => !!m && m.app === 'passmanager' && !!m.sealed
  }
  const client = new WebSocketProxyClient({ url: net.url, enableWebRTC: false, autoReconnect: false, requireSealed: true, sealing })
  await client.connect()
  t.after(() => client.close())
  const me = await h.publicMe()
  const data = { op: 'identify', publickey: me.publickey, token: client.token, ts: Date.now() }
  await client.identify({ data, signature: (await h.signData({ data })).signature })

  // La bóveda es el otro miembro del acta. (No `vaultStatus()`: arranca por detrás pedidos a la
  // bóveda que una bóveda-de-aparato todavía no atiende sellados.)
  const { pub: master, encPub: peerEncPub } = (await h.profileMembers()).members.find((m) => !m.isMe)
  // La bóveda del comando habla de SOBRES (`pm2.*`): sin nada guardado, contesta una lista vacía.
  const transport = new ProxyTransport({ client, peerPubkey: master, peerEncPub, timeoutMs: 15000 })
  const hits = await transport.request('pm2.find', { idx: [] })
  assert.ok(Array.isArray(hits) && hits.length === 0, 'unexpected answer: ' + JSON.stringify(hits))
  // Y el comando sigue vivo después de anotar el pedido.
  await until(child, out, /pm2\.find ok/)
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(child.exitCode, null, 'serve died after answering:\n' + out.text)
})
