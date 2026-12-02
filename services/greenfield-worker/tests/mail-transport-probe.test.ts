// Mail-transport hardening (step 1): unit coverage for the
// MODULA_SMTP_HOST / MODULA_MAIL_IMAP_HOST defaults, the startup
// connectivity probe, and the send-as transport host. No database, no
// production mail — the probe is exercised against disposable local
// listeners only.
import {once} from 'node:events'
import {createServer, type Server, type Socket} from 'node:net'
import {describe, expect, it} from 'vitest'
import {loadConfig, type WorkerConfig} from '../src/config.js'
import {
  MAIL_TRANSPORT_PROBE_TIMEOUT_MS,
  MailTransportProbeError,
  probeMailTransport,
  type MailTransportProbeConnect,
} from '../src/mail/transport-probe.js'
import {createDefaultSendAsTransport} from '../src/mail/transport.js'

const baseEnv = {NODE_ENV: 'test', MODULA_DATABASE_URL: 'postgresql://u@127.0.0.1:1/x'} as NodeJS.ProcessEnv

function probeConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    mailTransport: 'smtp',
    mailImapHost: '127.0.0.1',
    mailImapPort: 10993,
    smtpHost: '127.0.0.1',
    smtpPort: 10587,
    ...overrides,
  } as WorkerConfig
}

describe('mail host config', () => {
  it('defaults both hosts to mail.modula.digital', () => {
    const config = loadConfig(baseEnv)
    expect(config.mailImapHost).toBe('mail.modula.digital')
    expect(config.mailImapPort).toBe(993)
    expect(config.smtpHost).toBe('mail.modula.digital')
    expect(config.smtpPort).toBe(587)
  })

  it('honours explicit MODULA_MAIL_IMAP_HOST / MODULA_SMTP_HOST', () => {
    const config = loadConfig({
      ...baseEnv,
      MODULA_MAIL_IMAP_HOST: '172.21.0.1',
      MODULA_SMTP_HOST: '172.21.0.1',
    })
    expect(config.mailImapHost).toBe('172.21.0.1')
    expect(config.smtpHost).toBe('172.21.0.1')
  })

  it('smtp transport no longer requires MODULA_SMTP_HOST to be set explicitly', () => {
    const config = loadConfig({
      ...baseEnv,
      MODULA_MAIL_TRANSPORT: 'smtp',
      MODULA_MAIL_FROM: 'Modula <no-reply@modula.digital>',
      MODULA_SMTP_USER: 'no-reply@modula.digital',
      MODULA_SMTP_PASSWORD: 'test-password',
    })
    expect(config.mailTransport).toBe('smtp')
    expect(config.smtpHost).toBe('mail.modula.digital')
  })
})

type Listener = {port: number; close: () => Promise<void>}

async function listen(): Promise<Listener> {
  const sockets = new Set<Socket>()
  const server: Server = createServer(socket => {
    sockets.add(socket)
    socket.on('error', () => undefined)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('error', () => undefined)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test listener did not bind to a port')
  return {
    port: address.port,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      server.close()
      await once(server, 'close')
    },
  }
}

/** A port nothing listens on: bind a listener, then close it. */
async function closedPort(): Promise<number> {
  const listener = await listen()
  const {port} = listener
  await listener.close()
  return port
}

describe('probeMailTransport', () => {
  it('uses a 5 s connect timeout', () => {
    expect(MAIL_TRANSPORT_PROBE_TIMEOUT_MS).toBe(5_000)
  })

  it('succeeds against disposable local listeners and reports latencies', async () => {
    const imap = await listen()
    const smtp = await listen()
    try {
      const result = await probeMailTransport(
        probeConfig({mailImapPort: imap.port, smtpPort: smtp.port}),
      )
      expect(result.skipped).toBe(false)
      if (result.skipped) return
      expect(result.imap).toMatchObject({kind: 'imap', host: '127.0.0.1', port: imap.port})
      expect(result.smtp).toMatchObject({kind: 'smtp', host: '127.0.0.1', port: smtp.port})
      expect(result.imap.latencyMs).toBeGreaterThanOrEqual(0)
      expect(result.smtp.latencyMs).toBeGreaterThanOrEqual(0)
    } finally {
      await imap.close()
      await smtp.close()
    }
  })

  it('fails when the SMTP endpoint refuses the connection', async () => {
    const imap = await listen()
    const refused = await closedPort()
    try {
      let caught: unknown
      try {
        await probeMailTransport(probeConfig({mailImapPort: imap.port, smtpPort: refused}))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(MailTransportProbeError)
      const probeError = caught as MailTransportProbeError
      expect(probeError.failures).toHaveLength(1)
      expect(probeError.failures[0]).toMatchObject({kind: 'smtp', host: '127.0.0.1', port: refused, code: 'ECONNREFUSED'})
      expect(probeError.message).toContain(`smtp 127.0.0.1:${refused} (ECONNREFUSED)`)
    } finally {
      await imap.close()
    }
  })

  it('lists every failed endpoint when both are unreachable', async () => {
    const imapPort = await closedPort()
    const smtpPort = await closedPort()
    let caught: unknown
    try {
      await probeMailTransport(probeConfig({mailImapPort: imapPort, smtpPort}))
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(MailTransportProbeError)
    const probeError = caught as MailTransportProbeError
    expect(probeError.failures).toHaveLength(2)
    expect(probeError.failures.map(f => f.kind)).toEqual(['imap', 'smtp'])
    expect(probeError.failures.map(f => f.code)).toEqual(['ECONNREFUSED', 'ECONNREFUSED'])
  })

  it('times out when the endpoint never answers', async () => {
    const neverConnects: MailTransportProbeConnect = () => new Promise<number>(() => undefined)
    let caught: unknown
    try {
      await probeMailTransport(probeConfig(), {connect: neverConnects, timeoutMs: 50})
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(MailTransportProbeError)
    const probeError = caught as MailTransportProbeError
    // The probe checks both endpoints, so a never-answering connect fails both.
    expect(probeError.failures).toHaveLength(2)
    expect(probeError.failures.map(f => f.kind)).toEqual(['imap', 'smtp'])
    expect(probeError.failures.map(f => f.code)).toEqual(['ETIMEDOUT', 'ETIMEDOUT'])
    expect(probeError.message).toContain('imap 127.0.0.1:10993 (ETIMEDOUT)')
    expect(probeError.message).toContain('smtp 127.0.0.1:10587 (ETIMEDOUT)')
  })

  it('skips the probe entirely when mail is disabled and never connects', async () => {
    const calls: Array<{host: string; port: number}> = []
    const recordingConnect: MailTransportProbeConnect = async (host, port) => {
      calls.push({host, port})
      return 0
    }
    const result = await probeMailTransport(probeConfig({mailTransport: 'disabled'}), {
      connect: recordingConnect,
    })
    expect(result).toEqual({skipped: true})
    expect(calls).toEqual([])
  })
})

describe('send-as transport host', () => {
  function transportOptions(config: WorkerConfig) {
    const transporter = createDefaultSendAsTransport(config, {user: 'a@modula.digital', pass: 'secret'})
    // nodemailer exposes the createTransport options on the transporter;
    // read them through an unknown cast so the test does not depend on the
    // exact @types/nodemailer surface.
    return (transporter as unknown as {options: Record<string, unknown>}).options
  }

  it('submits via the configured SMTP host on port 587', () => {
    const options = transportOptions(probeConfig({smtpHost: '172.21.0.1'}))
    expect(options.host).toBe('172.21.0.1')
    expect(options.port).toBe(587)
    expect(options.secure).toBe(false)
    expect(options.requireTLS).toBe(true)
  })

  it('ignores the IMAP host — submission follows MODULA_SMTP_HOST', () => {
    const options = transportOptions(
      probeConfig({mailImapHost: 'imap.example.invalid', smtpHost: 'smtp.example.invalid'}),
    )
    expect(options.host).toBe('smtp.example.invalid')
  })
})
