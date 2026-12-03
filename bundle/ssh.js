import { createHash, timingSafeEqual } from 'node:crypto'
import ssh2 from 'ssh2'

const { Client, utils } = ssh2

export const OUTPUT_BYTES = 8192
export const EXEC_MS = 30_000
export const MAX_EXEC_MS = 120_000
const HANDSHAKE_MS = 5000
const OUTPUT_OMISSION = '\n[... output omitted ...]\n'

export function pinBytes(fingerprint) {
  if (typeof fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) return null
  const pin = Buffer.from(fingerprint.slice(7), 'base64')
  return `SHA256:${pin.toString('base64').slice(0, -1)}` === fingerprint ? pin : null
}

export function authOptions(payload) {
  if (payload?.kind === 'password' && typeof payload.value === 'string' && payload.value.length > 0 && payload.value.length <= 4096 && !payload.value.includes('\0') && payload.passphrase === undefined) {
    return { password: payload.value }
  }
  if (payload?.kind !== 'key' || typeof payload.value !== 'string' || payload.value.length > 32_768 || typeof payload.passphrase !== 'string' || payload.passphrase.length > 4096) return null
  try {
    const privateKey = utils.parseKey(payload.value, payload.passphrase || undefined)
    if (privateKey instanceof Error || Array.isArray(privateKey) || !privateKey.isPrivateKey()) return null
    return { privateKey: payload.value, passphrase: payload.passphrase || undefined }
  } catch {
    return null
  }
}

export function remoteCommand(command, workdir) {
  if (workdir === undefined) return command
  const quoted = `'${workdir.replaceAll("'", "'\\''")}'`
  return `cd ${quoted} || exit 125\n${command}`
}

function fitText(text, limit, keepTail = false) {
  if (Buffer.byteLength(text) <= limit) return text
  // 无效字节解码后可能膨胀，按完整码点保留预算内的内容。
  let size = 0
  let boundary = keepTail ? text.length : 0
  const chars = Array.from(text)
  if (keepTail) chars.reverse()
  for (const char of chars) {
    size += Buffer.byteLength(char)
    if (size > limit) break
    boundary += keepTail ? -char.length : char.length
  }
  return keepTail ? text.slice(boundary) : text.slice(0, boundary)
}

function collect() {
  const prefix = Buffer.alloc(OUTPUT_BYTES)
  const available = OUTPUT_BYTES - Buffer.byteLength(OUTPUT_OMISSION)
  const headLimit = Math.floor(available / 2)
  const tail = Buffer.alloc(available - headLimit)
  let size = 0
  let cursor = 0
  let truncated = false
  return {
    append(chunk) {
      const count = Math.min(chunk.length, prefix.length - size)
      chunk.copy(prefix, size, 0, count)
      size += count
      truncated ||= count < chunk.length
      const suffix = chunk.subarray(Math.max(0, chunk.length - tail.length))
      const first = Math.min(suffix.length, tail.length - cursor)
      suffix.copy(tail, cursor, 0, first)
      suffix.copy(tail, 0, first)
      cursor = (cursor + suffix.length) % tail.length
    },
    result() {
      if (!truncated) {
        const text = new TextDecoder().decode(prefix.subarray(0, size))
        if (Buffer.byteLength(text) <= OUTPUT_BYTES) return { text, truncated: false }
      }
      // 解码膨胀也可能触发截断，此时头尾的原始字节不能重叠。
      const headSize = Math.min(headLimit, Math.floor(size / 2))
      const head = new TextDecoder().decode(prefix.subarray(0, headSize), { stream: true })
      const tailSize = Math.min(tail.length, size - headSize)
      const ordered = Buffer.concat([tail.subarray(cursor), tail.subarray(0, cursor)])
      let start = ordered.length - tailSize
      // 跳过切分造成的 UTF-8 续字节，避免人为引入替换字符。
      const boundary = start + 3
      while (start < boundary && (ordered[start] & 0xc0) === 0x80) start++
      const suffix = new TextDecoder('utf-8', { ignoreBOM: true }).decode(ordered.subarray(start))
      return { text: fitText(head, headLimit) + OUTPUT_OMISSION + fitText(suffix, tail.length, true), truncated: true }
    },
  }
}

export function result(status, start = performance.now()) {
  return {
    status, exitCode: null, exitSignal: null, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
    elapsedMs: Math.max(0, Math.round(performance.now() - start)),
    ...(status === 'timed_out' ? {
      remoteState: 'unknown',
      message: 'The local wait timed out. The remote command may still be running or may already have changed the device. Check the remote state before retrying.',
    } : {}),
  }
}

function connectionOptions(device, auth, pin, onMismatch) {
  return {
    host: device.host, port: device.port, username: device.username, ...auth,
    readyTimeout: HANDSHAKE_MS, tryKeyboard: false, agentForward: false,
    hostVerifier(key) {
      const match = Buffer.isBuffer(key) && timingSafeEqual(createHash('sha256').update(key).digest(), pin)
      if (!match) onMismatch()
      return match
    },
  }
}

export function sshError(code) {
  return Object.assign(Error(code), { code })
}

export function testSshConnection(device, auth, signal) {
  const pin = pinBytes(device.fingerprint)
  if (!pin) return Promise.resolve('invalid_pin')
  if (signal.aborted) return Promise.resolve(signal.reason)
  return new Promise((resolve) => {
    const client = new Client()
    let pinRejected = false
    let outcome
    const finish = (status) => {
      outcome ??= status
      client.destroy()
    }
    const abort = () => finish(signal.reason)
    client.on('error', (error) => finish(pinRejected ? 'host_key_mismatch' :
      error.level === 'client-authentication' ? 'authentication_failed' :
      error.level === 'client-timeout' ? 'timed_out' : 'connection_error'))
    client.once('close', () => {
      signal.removeEventListener('abort', abort)
      resolve(signal.aborted ? signal.reason : outcome ?? (pinRejected ? 'host_key_mismatch' : 'connection_error'))
    })
    // ready 表示用户认证已成功；不打开 Shell 或 SFTP 通道。
    client.once('ready', () => finish('connection_test_passed'))
    signal.addEventListener('abort', abort, { once: true })
    try { client.connect(connectionOptions(device, auth, pin, () => { pinRejected = true })) }
    catch {
      signal.removeEventListener('abort', abort)
      client.destroy()
      resolve('connection_error')
    }
  })
}

export function withSftp(device, auth, signal, transfer) {
  const pin = pinBytes(device.fingerprint)
  if (!pin) return Promise.reject(sshError('invalid_pin'))
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const client = new Client()
    let pinRejected = false
    let ready = false
    let work
    let failure
    let value
    const aborted = () => client.destroy()
    const connectionFailure = () => sshError(pinRejected ? 'host_key_mismatch' : ready ? 'transport_error' : 'connection_error')
    client.on('error', () => { failure ??= connectionFailure(); client.destroy() })
    client.once('close', () => {
      // 断线后等待流和附件写入退出，再释放设备的操作槽。
      void Promise.resolve(work).then(() => {
        signal.removeEventListener('abort', aborted)
        if (signal.aborted) reject(signal.reason)
        else if (failure) reject(failure)
        else if (value === undefined) reject(connectionFailure())
        else resolve(value)
      })
    })
    client.once('ready', () => {
      if (signal.aborted) return
      ready = true
      client.sftp((error, sftp) => {
        if (signal.aborted) return
        if (error) { failure = sshError('sftp_unavailable'); client.destroy(); return }
        sftp.on('error', () => { failure ??= sshError('transport_error'); client.destroy() })
        work = Promise.resolve().then(() => transfer(sftp)).then(
          (output) => { value = output },
          (cause) => { failure ??= cause },
        ).finally(() => client.destroy())
      })
    })
    signal.addEventListener('abort', aborted, { once: true })
    try { client.connect(connectionOptions(device, auth, pin, () => { pinRejected = true })) }
    catch {
      signal.removeEventListener('abort', aborted)
      client.destroy()
      reject(connectionFailure())
    }
  })
}

export function executeSsh(device, auth, command, signal, startedAt) {
  const pin = pinBytes(device.fingerprint)
  if (!pin) return Promise.resolve(result('invalid_pin', startedAt))
  if (signal.aborted) return Promise.resolve(result(signal.reason, startedAt))
  return new Promise((resolve) => {
    const client = new Client()
    const stdout = collect()
    const stderr = collect()
    let channel
    let outcome
    let pinRejected = false
    let ready = false
    let exitCode = null
    let exitSignal = null
    function complete(status) {
      if (outcome) return
      const out = stdout.result()
      const err = stderr.result()
      outcome = { ...result(status, startedAt), exitCode, exitSignal, stdout: out.text, stderr: err.text, stdoutTruncated: out.truncated, stderrTruncated: err.truncated }
      channel?.close()
      client.destroy()
    }
    function aborted() { complete(signal.reason) }
    client.on('error', () => complete(pinRejected ? 'host_key_mismatch' : ready ? 'transport_error' : 'connection_error'))
    client.once('close', () => {
      signal.removeEventListener('abort', aborted)
      resolve(outcome ?? result(pinRejected ? 'host_key_mismatch' : ready ? 'transport_error' : 'connection_error', startedAt))
    })
    client.once('ready', () => {
      if (outcome || signal.aborted) return
      ready = true
      client.exec(command, { pty: false }, (error, stream) => {
        if (outcome || signal.aborted) {
          stream?.close()
          return
        }
        if (error) { complete('exec_rejected'); return }
        channel = stream
        stream.on('data', (chunk) => stdout.append(chunk))
        stream.stderr.on('data', (chunk) => stderr.append(chunk))
        stream.on('error', () => complete('transport_error'))
        stream.stderr.on('error', () => complete('transport_error'))
        stream.once('exit', (code, name) => {
          if (Number.isInteger(code)) exitCode = code
          if (typeof name === 'string' && /^[A-Z0-9]{1,32}$/.test(name)) exitSignal = name
        })
        stream.once('close', () => complete(exitCode !== null || exitSignal !== null ? 'exited' : 'exit_unknown'))
        stream.end()
      })
    })
    signal.addEventListener('abort', aborted, { once: true })
    try {
      client.connect(connectionOptions(device, auth, pin, () => { pinRejected = true }))
    } catch {
      // 同步失败发生在 socket 交接前时不会产生 close 事件。
      complete('connection_error')
      signal.removeEventListener('abort', aborted)
      resolve(outcome)
    }
  })
}
