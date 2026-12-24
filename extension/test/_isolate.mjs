// LAS PRUEBAS NO SALEN DE LA MÁQUINA. Importarlo basta para:
//
//   · correr en un directorio vacío: el proxio de prueba carga el `.env` del directorio actual;
//   · que Node no abra conexiones fuera de la máquina;
//   · darle a Chrome los argumentos (`OFFLINE`, o los de `testProxy()`) que hacen lo mismo.
//
// `testProxy()` levanta además el proxio de prueba y manda a él lo que la extensión pide a
// `proxy.dotrino.com`, que es su dirección por defecto (la pestaña de bóveda la abre sola).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import tls from 'node:tls'

const here = dirname(fileURLToPath(import.meta.url))
const siblings = resolve(process.env.DOTRINO_SIBLINGS || join(here, '../../..'))
export const sibling = (path) => join(siblings, path)

const work = mkdtempSync(join(tmpdir(), 'pm-test-'))
process.chdir(work)
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }) } catch (_) {} })

Object.assign(process.env, {
  NODE_ENV: 'test',
  PROXY_DB_FILE: ':memory:',
  PORT: '0',
  FCM_SERVICE_ACCOUNT_B64: '',
  // Nada de la máquina: ni su bus (Bluetooth) ni su socket de identidad.
  DBUS_SYSTEM_BUS_ADDRESS: 'unix:path=/nonexistent',
  DOTRINO_IDENTITY_SOCKET: '/nonexistent'
})

const LOCAL = new Set(['localhost', '127.0.0.1', '::1'])
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  // `net.connect` llega aquí con sus argumentos ya normalizados en un arreglo.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  const host = typeof first === 'object' ? (first.path ? null : first.host || 'localhost') : (typeof args[1] === 'string' ? args[1] : null)
  if (host && !LOCAL.has(host)) throw new Error(`test isolation: refusing to connect to ${host}`)
  return connect.apply(this, args)
}

const rules = (extra = '') => `--host-resolver-rules=${extra}MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1`
export const OFFLINE = [rules()]

export async function testProxy () {
  const req = createRequire(sibling('dotrino-vault/test/x.mjs'))
  const proxy = req(sibling('dotrino-proxy/server.js'))
  const port = await proxy.start(0)

  // La extensión pide `wss://`: un certificado de usar y tirar delante del proxio de prueba.
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=proxy.dotrino.com', '-keyout', join(work, 'key.pem'), '-out', join(work, 'cert.pem')], { stdio: 'ignore' })
  let redirected = 0
  const front = tls.createServer({ key: readFileSync(join(work, 'key.pem')), cert: readFileSync(join(work, 'cert.pem')) }, (socket) => {
    redirected++
    const upstream = net.connect(port, '127.0.0.1')
    socket.on('error', () => upstream.destroy())
    upstream.on('error', () => socket.destroy())
    socket.pipe(upstream).pipe(socket)
  })
  await new Promise((r) => front.listen(0, '127.0.0.1', r))
  front.unref()

  return {
    proxy,
    url: `ws://127.0.0.1:${port}`,
    args: [rules(`MAP proxy.dotrino.com:443 127.0.0.1:${front.address().port}, `), '--ignore-certificate-errors'],
    redirected: () => redirected
  }
}
