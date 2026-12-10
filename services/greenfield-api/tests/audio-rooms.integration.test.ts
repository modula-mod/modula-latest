import {randomBytes} from 'node:crypto'
import net from 'node:net'
import type {AddressInfo} from 'node:net'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const TURN_SECRET = 'audio-rooms-test-turn-secret-0123456789abcdef'

describeIfDb('Audio rooms v1 (P5): lifecycle, speakers, reactions, recording, clips, signalling', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  let counter = 0
  let port = 0

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4034'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4034'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-audio-rooms-${process.pid}`
    process.env.MODULA_CALLS_ENABLED = 'true'
    process.env.MODULA_CALLS_STUN_URLS = 'stun:turn.example.test:3478'
    process.env.MODULA_CALLS_TURN_URLS = 'turn:turn.example.test:3478?transport=udp,turns:turn.example.test:5349?transport=tcp'
    process.env.MODULA_CALLS_TURN_SECRET = TURN_SECRET
    process.env.MODULA_CALLS_TICKET_PEPPER = 'ticket-pepper-for-tests-only-0123456789abcdef'
    process.env.MODULA_CALLS_VOIP_TOKEN_KEY = randomBytes(32).toString('base64')
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    await app.listen({host: '127.0.0.1', port: 0})
    port = (app.server.address() as AddressInfo).port
    runSuffix = Date.now().toString(36).slice(-6)
  })

  afterAll(async () => {
    for (const key of Object.keys(process.env)) if (key.startsWith('MODULA_CALLS_')) delete process.env[key]
    await app.close()
    await db.destroy()
  })

  it('requires authentication on every audio-room route and advertises capabilities', async () => {
    const id = '01900000-0000-7000-8000-000000000000'
    const routes: Array<[string, string]> = [
      ['GET', '/v1/audio-rooms/capabilities'],
      ['POST', '/v1/audio-rooms'],
      ['GET', '/v1/audio-rooms'],
      ['GET', '/v1/me/audio-rooms'],
      ['GET', `/v1/audio-rooms/${id}`],
      ['POST', `/v1/audio-rooms/${id}/start`],
      ['POST', `/v1/audio-rooms/${id}/end`],
      ['POST', `/v1/audio-rooms/${id}/cancel`],
      ['POST', `/v1/audio-rooms/${id}/join`],
      ['POST', `/v1/audio-rooms/${id}/leave`],
      ['POST', `/v1/audio-rooms/${id}/invites`],
      ['GET', `/v1/audio-rooms/${id}/invites`],
      ['POST', `/v1/audio-rooms/${id}/invites/${id}/respond`],
      ['POST', `/v1/audio-rooms/${id}/participants/${id}/role`],
      ['POST', `/v1/audio-rooms/${id}/participants/${id}/mute`],
      ['POST', `/v1/audio-rooms/${id}/participants/${id}/remove`],
      ['POST', `/v1/audio-rooms/${id}/hand-raise`],
      ['POST', `/v1/audio-rooms/${id}/hand-lower`],
      ['POST', `/v1/audio-rooms/${id}/reactions`],
      ['GET', `/v1/audio-rooms/${id}/reactions`],
      ['POST', `/v1/audio-rooms/${id}/signalling-ticket`],
      ['POST', `/v1/audio-rooms/${id}/media-credentials`],
      ['POST', `/v1/audio-rooms/${id}/recordings/start`],
      ['POST', `/v1/audio-rooms/${id}/recordings/${id}/stop`],
      ['POST', `/v1/audio-rooms/${id}/recordings/${id}/complete`],
      ['GET', `/v1/audio-rooms/${id}/recordings`],
      ['POST', `/v1/audio-rooms/${id}/recordings/${id}/clips`],
      ['GET', `/v1/audio-rooms/${id}/clips`],
    ]
    for (const [method, url] of routes) {
      const res = await app.inject({method: method as any, url, payload: method === 'GET' ? undefined : {}})
      expect(res.statusCode, `${method} ${url}`).toBe(401)
    }
    const u = await user('cap')
    const caps = (await authed(u.accessToken, 'GET', '/v1/audio-rooms/capabilities')).json().data.capabilities
    expect(caps).toMatchObject({enabled: true, maxSpeakers: 13, maxCoHosts: 3, maxDurationMs: 4 * 60 * 60 * 1000, recording: true})
    expect(caps.reactionKinds).toEqual(['love', 'applause', 'fire', 'celebrate', 'thumbs_up', 'laugh'])
  })

  it('creates live and scheduled rooms, enforces one live room per host, starts a scheduled room', async () => {
    const host = await user('live')
    const bad = await authed(host.accessToken, 'POST', '/v1/audio-rooms', {title: ''})
    expect(bad.statusCode).toBe(400)
    const past = await authed(host.accessToken, 'POST', '/v1/audio-rooms', {title: 'Past', scheduledAt: new Date(Date.now() - 1000).toISOString()})
    expect(past.statusCode).toBe(400)

    const live = await authed(host.accessToken, 'POST', '/v1/audio-rooms', {title: 'Morning space', recordingEnabled: true})
    expect(live.statusCode, live.body).toBe(201)
    const room = live.json().data.room
    expect(room).toMatchObject({title: 'Morning space', status: 'live', speakerCount: 1, listenerCount: 0, recordingEnabled: true, viewerRole: 'host'})
    expect(room.host.id).toBe(host.actorId)

    const second = await authed(host.accessToken, 'POST', '/v1/audio-rooms', {title: 'Second live'})
    expect(second.statusCode).toBe(409)

    const scheduled = await authed(host.accessToken, 'POST', '/v1/audio-rooms', {
      title: 'Tonight', scheduledAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    })
    expect(scheduled.statusCode, scheduled.body).toBe(201)
    const scheduledRoom = scheduled.json().data.room
    expect(scheduledRoom).toMatchObject({status: 'scheduled', viewerRole: 'host'})

    const listener = await user('sched')
    expect((await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${scheduledRoom.id}/join`, {})).statusCode).toBe(409)
    // One live room per host: starting the scheduled room while the first is
    // live is refused; ending the first frees the slot.
    expect((await authed(host.accessToken, 'POST', `/v1/audio-rooms/${scheduledRoom.id}/start`, {})).statusCode).toBe(409)
    await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/end`, {})
    const started = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${scheduledRoom.id}/start`, {})
    expect(started.statusCode, started.body).toBe(200)
    expect(started.json().data.room.status).toBe('live')
    expect((await authed(host.accessToken, 'POST', `/v1/audio-rooms/${scheduledRoom.id}/start`, {})).statusCode).toBe(409)

    const listed = (await authed(listener.accessToken, 'GET', '/v1/audio-rooms?status=live')).json().data
    expect(listed.rooms.map((r: any) => r.id)).toContain(scheduledRoom.id)
    expect(listed.rooms.map((r: any) => r.id)).not.toContain(room.id)

    await authed(host.accessToken, 'POST', `/v1/audio-rooms/${scheduledRoom.id}/end`, {})
  })

  it('runs join, hand-raise, promote, mute, demote and remove', async () => {
    const [host, listener, other] = [await user('jrh'), await user('jrl'), await user('jro')]
    const room = (await authed(host.accessToken, 'POST', '/v1/audio-rooms', {title: 'Hands'})).json().data.room

    const joined = await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/join`, {})
    expect(joined.statusCode, joined.body).toBe(200)
    expect(joined.json().data.room).toMatchObject({listenerCount: 1, viewerRole: 'listener'})

    expect((await authed(other.accessToken, 'POST', `/v1/audio-rooms/${room.id}/participants/${listener.actorId}/role`, {role: 'speaker'})).statusCode).toBe(403)
    const raised = await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/hand-raise`, {})
    expect(raised.statusCode).toBe(200)
    const promoted = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/participants/${listener.actorId}/role`, {role: 'speaker'})
    expect(promoted.statusCode, promoted.body).toBe(200)
    const afterPromote = promoted.json().data.room
    expect(afterPromote.speakerCount).toBe(2)
    expect(afterPromote.speakers.map((s: any) => s.id)).toContain(listener.actorId)
    expect(afterPromote.speakers.find((s: any) => s.id === listener.actorId).handRaised).toBe(false)

    const muted = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/participants/${listener.actorId}/mute`, {muted: true})
    expect(muted.json().data.room.speakers.find((s: any) => s.id === listener.actorId).mutedByHost).toBe(true)
    const demoted = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/participants/${listener.actorId}/role`, {role: 'listener'})
    expect(demoted.json().data.room.speakerCount).toBe(1)

    await authed(other.accessToken, 'POST', `/v1/audio-rooms/${room.id}/join`, {})
    const removed = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/participants/${other.actorId}/remove`, {})
    expect(removed.statusCode).toBe(200)
    expect((await authed(other.accessToken, 'POST', `/v1/audio-rooms/${room.id}/join`, {})).statusCode).toBe(403)

    // The host leaving ends the room.
    const ended = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/leave`, {})
    expect(ended.json().data.room.status).toBe('ended')
    expect((await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/join`, {})).statusCode).toBe(409)
  })

  it('invites speakers, caps speaking seats at 13 and co-hosts at 3', async () => {
    const host = await user('caph')
    const room = (await authed(host.accessToken, 'POST', '/v1/audio-rooms', {title: 'Full house'})).json().data.room
    const members = []
    for (let i = 0; i < 13; i++) members.push(await user(`capm${i}`))
    for (const m of members) {
      expect((await authed(m.accessToken, 'POST', `/v1/audio-rooms/${room.id}/join`, {})).statusCode).toBe(200)
    }

    // 3 co-hosts, then the 4th promotion is refused.
    for (const m of members.slice(0, 3)) {
      expect((await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/participants/${m.actorId}/role`, {role: 'co_host'})).statusCode).toBe(200)
    }
    expect((await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/participants/${members[3].actorId}/role`, {role: 'co_host'})).statusCode).toBe(409)
    // 8 more speakers by promotion: host + 3 co-hosts + 8 speakers = 12.
    for (const m of members.slice(3, 11)) {
      expect((await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/participants/${m.actorId}/role`, {role: 'speaker'})).statusCode).toBe(200)
    }
    // 13th speaking seat comes from an invite.
    const invite = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/invites`, {actorId: members[11].actorId, role: 'speaker'})
    expect(invite.statusCode, invite.body).toBe(201)
    const inviteId = invite.json().data.invite.id
    expect((await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/invites`, {actorId: members[11].actorId, role: 'speaker'})).statusCode).toBe(409)
    const accepted = await authed(members[11].accessToken, 'POST', `/v1/audio-rooms/${room.id}/invites/${inviteId}/respond`, {accept: true})
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(accepted.json().data.room.speakerCount).toBe(13)
    // The last listener cannot be promoted or invited in.
    expect((await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/participants/${members[12].actorId}/role`, {role: 'speaker'})).statusCode).toBe(409)
    const invite2 = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/invites`, {actorId: members[12].actorId, role: 'speaker'})
    expect(invite2.statusCode).toBe(201)
    expect((await authed(members[12].accessToken, 'POST', `/v1/audio-rooms/${room.id}/invites/${invite2.json().data.invite.id}/respond`, {accept: true})).statusCode).toBe(409)

    await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/end`, {})
  })

  it('counts listener reactions and rejects reactions to ended rooms', async () => {
    const [host, a, b] = [await user('rxh'), await user('rxa'), await user('rxb')]
    const room = (await authed(host.accessToken, 'POST', '/v1/audio-rooms', {title: 'Reactions'})).json().data.room
    await authed(a.accessToken, 'POST', `/v1/audio-rooms/${room.id}/join`, {})
    await authed(b.accessToken, 'POST', `/v1/audio-rooms/${room.id}/join`, {})
    expect((await authed(a.accessToken, 'POST', `/v1/audio-rooms/${room.id}/reactions`, {kind: 'gift'})).statusCode).toBe(400)
    expect((await authed(a.accessToken, 'POST', `/v1/audio-rooms/${room.id}/reactions`, {kind: 'love'})).statusCode).toBe(201)
    await authed(a.accessToken, 'POST', `/v1/audio-rooms/${room.id}/reactions`, {kind: 'fire'})
    await authed(b.accessToken, 'POST', `/v1/audio-rooms/${room.id}/reactions`, {kind: 'fire'})
    const summary = (await authed(a.accessToken, 'GET', `/v1/audio-rooms/${room.id}/reactions`)).json().data.reactions
    expect(summary).toMatchObject({roomId: room.id, total: 3, totals: {love: 1, fire: 2}})
    await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/end`, {})
    expect((await authed(a.accessToken, 'POST', `/v1/audio-rooms/${room.id}/reactions`, {kind: 'love'})).statusCode).toBe(409)
  })

  it('issues TURN media credentials and ticket-authenticated signalling, relaying only between speakers', async () => {
    const [host, speaker, listener] = [await user('sgh'), await user('sgs'), await user('sgl')]
    const room = (await authed(host.accessToken, 'POST', '/v1/audio-rooms', {title: 'Signalling'})).json().data.room
    const path = `/v1/audio-rooms/${room.id}/signalling`
    expect((await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/media-credentials`, {})).statusCode).toBe(403)
    await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/join`, {})
    const creds = await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/media-credentials`, {})
    expect(creds.statusCode, creds.body).toBe(200)
    expect(creds.json().data.iceServers.length).toBeGreaterThan(0)
    expect(creds.json().data.iceServers[0]).toHaveProperty('urls')
    expect(creds.json().data.iceTransportPolicy).toBe('all')

    const invite = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/invites`, {actorId: speaker.actorId, role: 'speaker'})
    await authed(speaker.accessToken, 'POST', `/v1/audio-rooms/${room.id}/invites/${invite.json().data.invite.id}/respond`, {accept: true})
    expect((await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/signalling-ticket`, {})).statusCode).toBe(201)
    const ticketHost = (await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/signalling-ticket`, {})).json().data
    expect(ticketHost).toMatchObject({protocolVersion: 1, url: `ws://127.0.0.1:4034${path}`})
    expect(ticketHost.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/)

    expect(await upgrade(path)).toBe(401)
    expect(await upgrade(path, 'not-a-ticket')).toBe(401)
    expect(await upgrade(path, ticketHost.ticket)).toBe(101)
    expect(await upgrade(path, ticketHost.ticket)).toBe(401)
    const stored = await db.selectFrom('greenfield_audio_room_signalling_tickets').select(['ticket_hash']).where('room_id', '=', room.id).execute()
    expect(stored.every(t => t.ticket_hash !== ticketHost.ticket && /^[0-9a-f]{64}$/.test(t.ticket_hash))).toBe(true)

    const sh = await openSignalling(path, (await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/signalling-ticket`, {})).json().data.ticket)
    const ss = await openSignalling(path, (await authed(speaker.accessToken, 'POST', `/v1/audio-rooms/${room.id}/signalling-ticket`, {})).json().data.ticket)
    const sl = await openSignalling(path, (await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/signalling-ticket`, {})).json().data.ticket)
    await waitFor(() => sh.events.some(e => e.type === 'server.ready') && ss.events.some(e => e.type === 'server.ready') && sl.events.some(e => e.type === 'server.ready'))
    expect(sh.events.find(e => e.type === 'server.ready').payload.room).toMatchObject({id: room.id, status: 'live'})

    const frame = (type: string, payload: Record<string, unknown>, targetActorId?: string, negotiationId = 'nego-00000001') => JSON.stringify({
      protocolVersion: 1, type, messageId: `m-${Math.random().toString(36).slice(2, 12)}`, callId: room.id, negotiationId,
      ...(targetActorId ? {targetActorId} : {}), payload,
    })
    // A listener cannot signal: receive-only.
    sl.ws.send(frame('signal.offer', {sdp: 'v=0 listener'}, speaker.actorId))
    await waitFor(() => sl.events.some(e => e.type === 'error' && e.payload.code === 'ROOM_NOT_SPEAKING'))
    // An unaddressed offer is rejected; an addressed one reaches only the target.
    sh.ws.send(frame('signal.offer', {sdp: 'v=0 offer'}))
    await waitFor(() => sh.events.some(e => e.type === 'error' && e.payload.code === 'INVALID_PAYLOAD'))
    sh.ws.send(frame('signal.offer', {sdp: 'v=0 offer'}, speaker.actorId))
    await waitFor(() => ss.events.some(e => e.type === 'signal.offer'))
    expect(ss.events.find(e => e.type === 'signal.offer')).toMatchObject({payload: {sdp: 'v=0 offer'}, negotiationId: 'nego-00000001'})
    expect(sl.events.some(e => e.type === 'signal.offer')).toBe(false)
    await waitFor(() => sh.events.some(e => e.type === 'server.ack' && e.payload.relayed === true))
    ss.ws.send(frame('signal.answer', {sdp: 'v=0 answer'}, host.actorId))
    await waitFor(() => sh.events.some(e => e.type === 'signal.answer'))

    sh.ws.terminate()
    ss.ws.terminate()
    sl.ws.terminate()
    await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/end`, {})
  })

  it('records a room and clips the ready recording for replay', async () => {
    const [host, listener] = [await user('rch'), await user('rcl')]
    const noRec = (await authed(host.accessToken, 'POST', '/v1/audio-rooms', {title: 'No recording'})).json().data.room
    expect((await authed(host.accessToken, 'POST', `/v1/audio-rooms/${noRec.id}/recordings/start`, {})).statusCode).toBe(400)
    await authed(host.accessToken, 'POST', `/v1/audio-rooms/${noRec.id}/end`, {})

    const room = (await authed(host.accessToken, 'POST', '/v1/audio-rooms', {title: 'Recorded', recordingEnabled: true})).json().data.room
    await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/join`, {})
    expect((await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/recordings/start`, {})).statusCode).toBe(403)
    const started = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/recordings/start`, {})
    expect(started.statusCode, started.body).toBe(201)
    const recording = started.json().data.recording
    expect(recording).toMatchObject({roomId: room.id, status: 'recording'})
    expect((await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/recordings/start`, {})).statusCode).toBe(409)
    expect((await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/recordings/${recording.id}/clips`, {title: 'Early', startMs: 0, endMs: 1000})).statusCode).toBe(409)

    const stopped = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/recordings/${recording.id}/stop`, {})
    expect(stopped.statusCode).toBe(200)
    expect(stopped.json().data.recording.endedAt).not.toBeNull()
    const completed = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/recordings/${recording.id}/complete`, {
      storageKey: `audio-rooms/${room.id}/${recording.id}.m4a`, durationMs: 120_000, sizeBytes: 123456,
    })
    expect(completed.statusCode, completed.body).toBe(200)
    expect(completed.json().data.recording).toMatchObject({status: 'ready', durationMs: 120_000, sizeBytes: 123456})
    expect((await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/recordings/${recording.id}/complete`, {storageKey: 'x', durationMs: 1})).statusCode).toBe(409)

    const badClip = await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/recordings/${recording.id}/clips`, {title: 'Too long', startMs: 0, endMs: 130_000})
    expect(badClip.statusCode).toBe(400)
    const clip = await authed(listener.accessToken, 'POST', `/v1/audio-rooms/${room.id}/recordings/${recording.id}/clips`, {title: 'Best bit', startMs: 10_000, endMs: 40_000})
    expect(clip.statusCode, clip.body).toBe(201)
    expect(clip.json().data.clip).toMatchObject({recordingId: recording.id, title: 'Best bit', startMs: 10_000, endMs: 40_000, status: 'processing'})
    const clips = (await authed(listener.accessToken, 'GET', `/v1/audio-rooms/${room.id}/clips`)).json().data.clips
    expect(clips).toHaveLength(1)
    const recordings = (await authed(listener.accessToken, 'GET', `/v1/audio-rooms/${room.id}/recordings`)).json().data.recordings
    expect(recordings).toHaveLength(1)
    expect(recordings[0].status).toBe('ready')

    await authed(host.accessToken, 'POST', `/v1/audio-rooms/${room.id}/end`, {})
  })

  it('cancels a scheduled room and lists my rooms', async () => {
    const host = await user('cxl')
    const scheduled = (await authed(host.accessToken, 'POST', '/v1/audio-rooms', {
      title: 'Cancelled', scheduledAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    })).json().data.room
    const cancelled = await authed(host.accessToken, 'POST', `/v1/audio-rooms/${scheduled.id}/cancel`, {})
    expect(cancelled.json().data.room.status).toBe('cancelled')
    const mine = (await authed(host.accessToken, 'GET', '/v1/me/audio-rooms')).json().data.rooms
    expect(mine.map((r: any) => r.id)).toContain(scheduled.id)
    expect(mine.find((r: any) => r.id === scheduled.id).status).toBe('cancelled')
  })

  function upgrade(path: string, token?: string) {
    return new Promise<number>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write([
        `GET ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Connection: Upgrade', 'Upgrade: websocket',
        'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', ...(token ? [`Authorization: Bearer ${token}`] : []), '', '',
      ].join('\r\n')))
      let data = ''
      socket.on('data', chunk => {
        data += chunk.toString('latin1')
        const match = /^HTTP\/1\.1 (\d{3})/.exec(data)
        if (match) { socket.destroy(); resolve(Number(match[1])) }
      })
      socket.on('error', reject)
      socket.on('close', () => reject(new Error(`closed without status: ${JSON.stringify(data)}`)))
    })
  }

  async function openSignalling(path: string, ticket: string) {
    const events: any[] = []
    const ws = await (app as any).injectWS(path, {headers: {authorization: `Bearer ${ticket}`}}, {
      onInit: (socket: any) => socket.on('message', (data: Buffer) => events.push(JSON.parse(data.toString()))),
    })
    return {ws, events}
  }

  async function user(prefix: string) {
    counter += 1
    const handle = `${prefix}${runSuffix}${counter}`.slice(0, 20)
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName: handle, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accessToken = session.json().data.accessToken as string
    const accountId = register.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, handle, accessToken}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({
      method: method as any, url,
      headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })
  }
})

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean, timeoutMs = 3000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await sleep(10)
  }
}
