import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import whatsappWebhook from '../../netlify/functions/whatsapp-webhook'
import { ingestKapsoWebhook, runWhatsappAutoreply, whatsappAlert, whatsappReplyText, whatsappSettings } from '../../netlify/functions/_shared/whatsappAutoreply'
import { resetWhatsappStateForTests } from '../../netlify/functions/_shared/whatsappStore'

const secret = 'kapso-test-secret'
const contact = '15555550199'
const joseph = '+15555550101'
const started = new Date('2026-10-02T15:00:00.000Z')

function envOn() {
  process.env.WHATSAPP_AUTOREPLY_ENABLED = 'true'
  process.env.ASSISTANT_DEMO_MODE = 'true'
  process.env.FUB_LO_PHONE = joseph
  process.env.KAPSO_WEBHOOK_SECRET = secret
  process.env.KAPSO_PHONE_NUMBER_ID = '123'
  delete process.env.WHATSAPP_AUTOREPLY_WAIT_MINUTES
  process.env.WHATSAPP_AUTOREPLY_COOLDOWN_HOURS = '4'
  process.env.WHATSAPP_AUTOREPLY_MAX_AGE_HOURS = '24'
  delete process.env.WHATSAPP_AUTOREPLY_DRY_RUN
  delete process.env.WHATSAPP_AUTOREPLY_TEXT
  delete process.env.WHATSAPP_AUTOREPLY_WEEKEND_TEXT
  delete process.env.KAPSO_API_KEY
  delete process.env.QUO_API_KEY
  delete process.env.QUO_FROM_NUMBER
}

function message(input: {
  id: string
  at: Date
  direction: 'inbound' | 'outbound'
  origin: string
  body: string
  type?: string
  groupId?: string
}) {
  const inbound = input.direction === 'inbound'
  return {
    message: {
      id: input.id,
      timestamp: String(Math.floor(input.at.getTime() / 1000)),
      type: input.type ?? 'text',
      from: inbound ? contact : undefined,
      to: inbound ? undefined : contact,
      text: { body: input.body },
      kapso: { direction: input.direction, origin: input.origin, content: input.body },
    },
    conversation: {
      id: 'conv_1',
      contact_name: 'Alex Buyer',
      phone_number: contact,
      phone_number_id: '123',
      ...(input.groupId ? { group_id: input.groupId } : {}),
    },
    phone_number_id: '123',
  }
}

async function inbound(at: Date, id = 'wamid.in') {
  return ingestKapsoWebhook({
    event: 'whatsapp.message.received',
    now: at,
    idempotencyKey: id,
    body: message({ id, at, direction: 'inbound', origin: 'cloud_api', body: 'Can we talk about the rate?' }),
  })
}

beforeEach(async () => {
  envOn()
  await resetWhatsappStateForTests()
  vi.stubGlobal('fetch', vi.fn(() => {
    throw new Error('network')
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const key of [
    'WHATSAPP_AUTOREPLY_ENABLED',
    'WHATSAPP_AUTOREPLY_DRY_RUN',
    'WHATSAPP_AUTOREPLY_WAIT_MINUTES',
    'WHATSAPP_AUTOREPLY_COOLDOWN_HOURS',
    'WHATSAPP_AUTOREPLY_MAX_AGE_HOURS',
    'WHATSAPP_AUTOREPLY_TEXT',
    'WHATSAPP_AUTOREPLY_WEEKEND_TEXT',
    'KAPSO_API_KEY',
    'KAPSO_PHONE_NUMBER_ID',
    'KAPSO_WEBHOOK_SECRET',
    'FUB_LO_PHONE',
    'QUO_API_KEY',
    'QUO_FROM_NUMBER',
  ]) {
    delete process.env[key]
  }
  process.env.ASSISTANT_DEMO_MODE = 'true'
})

describe('whatsapp auto-reply', () => {
  it('auto-replies and texts Joseph when nobody answers', async () => {
    const whatsapp: { to?: string; body: string }[] = []
    const alerts: { to: string; content: string }[] = []
    expect((await inbound(started)).recorded).toBe(1)
    const early = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 19 * 60_000),
      sendWhatsapp: async (input) => {
        whatsapp.push(input)
        return { id: 'wamid.out' }
      },
      sendAlert: async (input) => {
        alerts.push(input)
        return { id: 'sms-1' }
      },
    })
    expect(early.deliveries).toHaveLength(0)
    const due = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 20 * 60_000),
      sendWhatsapp: async (input) => {
        whatsapp.push(input)
        return { id: 'wamid.out' }
      },
      sendAlert: async (input) => {
        alerts.push(input)
        return { id: 'sms-1' }
      },
    })
    expect(whatsapp).toEqual([{ to: '+15555550199', recipient: undefined, body: expect.stringContaining("I'm on another call") }])
    expect(alerts).toEqual([
      {
        to: joseph,
        content: "LoanPilot: WhatsApp from Alex Buyer, no reply in 20 min, auto-replied. 'Can we talk about the rate?'",
      },
    ])
    expect(due.deliveries[0]?.status).toBe('sent')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sends nothing when Joseph replies from the Business app', async () => {
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    await inbound(started)
    const reply = await ingestKapsoWebhook({
      event: 'whatsapp.message.sent',
      now: new Date(started.getTime() + 60_000),
      idempotencyKey: 'wamid.joe',
      body: message({
        id: 'wamid.joe',
        at: new Date(started.getTime() + 60_000),
        direction: 'outbound',
        origin: 'business_app',
        body: 'On my way',
      }),
    })
    expect(reply.cancelled).toBe(1)
    const due = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 21 * 60_000),
      sendWhatsapp,
      sendAlert: async () => ({ id: 'sms-1' }),
    })
    expect(due.deliveries).toHaveLength(0)
    expect(sendWhatsapp).not.toHaveBeenCalled()
  })

  it('treats Joseph’s outbound emoji reaction as an answer', async () => {
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    const sendAlert = vi.fn(async () => ({ id: 'sms-1' }))
    await inbound(started, 'wamid.in')
    const at = new Date(started.getTime() + 60_000)
    const wrapped = await ingestKapsoWebhook({
      event: 'whatsapp.message.sent',
      now: at,
      idempotencyKey: 'react-wrapped',
      body: {
        message: {
          id: 'wamid.react',
          timestamp: String(Math.floor(at.getTime() / 1000)),
          type: 'reaction',
          to: contact,
          reaction: { message_id: 'wamid.in', emoji: '👍' },
          kapso: { direction: 'outbound', origin: 'business_app', content: '👍' },
        },
        conversation: {
          id: 'conv_1',
          contact_name: 'Alex Buyer',
          phone_number: contact,
          phone_number_id: '123',
        },
        phone_number_id: '123',
      },
    })
    expect(wrapped.cancelled).toBe(1)
    const due = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 21 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    expect(due.deliveries).toHaveLength(0)
    expect(sendWhatsapp).not.toHaveBeenCalled()

    await resetWhatsappStateForTests()
    await inbound(started, 'wamid.echo-in')
    const echoAt = new Date(started.getTime() + 45_000)
    const echo = await ingestKapsoWebhook({
      event: 'smb_message_echoes',
      now: echoAt,
      idempotencyKey: 'react-echo',
      body: {
        object: 'whatsapp_business_account',
        entry: [{
          changes: [{
            field: 'smb_message_echoes',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15169969070', phone_number_id: '123' },
              message_echoes: [{
                from: '15169969070',
                to: contact,
                id: 'wamid.react-echo',
                timestamp: String(Math.floor(echoAt.getTime() / 1000)),
                type: 'reaction',
                reaction: { message_id: 'wamid.echo-in', emoji: '😀' },
              }],
            },
          }],
        }],
      },
    })
    expect(echo.cancelled).toBe(1)

    await resetWhatsappStateForTests()
    await inbound(started, 'wamid.history-in')
    const fromHistory = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 21 * 60_000),
      sendWhatsapp,
      sendAlert,
      listMessages: async () => [{
        id: 'wamid.react-history',
        timestamp: String(Math.floor((started.getTime() + 90_000) / 1000)),
        type: 'reaction',
        from: '15169969070',
        to: contact,
        reaction: { message_id: 'wamid.other', emoji: '❤️' },
        kapso: { direction: 'outbound', origin: 'business_app' },
      }],
    })
    expect(fromHistory.deliveries).toHaveLength(0)
    expect(sendWhatsapp).not.toHaveBeenCalled()
  })

  it('does not treat a removed reaction as an answer', async () => {
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    await inbound(started, 'wamid.in')
    const at = new Date(started.getTime() + 60_000)
    const removed = await ingestKapsoWebhook({
      event: 'whatsapp.message.sent',
      now: at,
      idempotencyKey: 'react-removed',
      body: {
        message: {
          id: 'wamid.react-off',
          timestamp: String(Math.floor(at.getTime() / 1000)),
          type: 'reaction',
          to: contact,
          reaction: { message_id: 'wamid.in', emoji: '' },
          kapso: { direction: 'outbound', origin: 'business_app' },
        },
        conversation: {
          id: 'conv_1',
          contact_name: 'Alex Buyer',
          phone_number: contact,
          phone_number_id: '123',
        },
        phone_number_id: '123',
      },
    })
    const omitted = await ingestKapsoWebhook({
      event: 'whatsapp.message.sent',
      now: new Date(at.getTime() + 1000),
      idempotencyKey: 'react-omitted',
      body: {
        id: 'wamid.react-omit',
        timestamp: String(Math.floor((at.getTime() + 1000) / 1000)),
        type: 'reaction',
        to: contact,
        from: '15169969070',
        reaction: { message_id: 'wamid.in' },
        kapso: { direction: 'outbound', origin: 'business_app' },
        conversation: {
          id: 'conv_1',
          contact_name: 'Alex Buyer',
          phone_number: contact,
          phone_number_id: '123',
        },
        phone_number_id: '123',
      },
    })
    expect(removed.cancelled).toBe(0)
    expect(omitted.cancelled).toBe(0)
    await runWhatsappAutoreply({
      now: new Date(started.getTime() + 21 * 60_000),
      sendWhatsapp,
      sendAlert: async () => ({ id: 'sms-1' }),
      listMessages: async () => [{
        id: 'wamid.react-off',
        timestamp: String(Math.floor(at.getTime() / 1000)),
        type: 'reaction',
        to: contact,
        reaction: { message_id: 'wamid.in' },
        kapso: { direction: 'outbound', origin: 'business_app' },
      }],
    })
    expect(sendWhatsapp).toHaveBeenCalledOnce()
  })

  it('does not auto-reply to an inbound reaction', async () => {
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    const reaction = await ingestKapsoWebhook({
      event: 'whatsapp.message.received',
      now: started,
      idempotencyKey: 'react-in',
      body: {
        message: {
          id: 'wamid.react-in',
          timestamp: String(Math.floor(started.getTime() / 1000)),
          type: 'reaction',
          from: contact,
          reaction: { message_id: 'wamid.old', emoji: '❤️' },
          kapso: { direction: 'inbound', origin: 'cloud_api', content: '❤️' },
        },
        conversation: {
          id: 'conv_1',
          contact_name: 'Alex Buyer',
          phone_number: contact,
          phone_number_id: '123',
        },
        phone_number_id: '123',
      },
    })
    expect(reaction.recorded).toBe(0)
    expect(reaction.cancelled).toBe(0)
    await inbound(started, 'wamid.in')
    const later = await ingestKapsoWebhook({
      event: 'whatsapp.message.received',
      now: new Date(started.getTime() + 30_000),
      idempotencyKey: 'react-in-2',
      body: {
        message: {
          id: 'wamid.react-in-2',
          timestamp: String(Math.floor((started.getTime() + 30_000) / 1000)),
          type: 'reaction',
          from: contact,
          reaction: { message_id: 'wamid.in', emoji: '😂' },
          kapso: { direction: 'inbound', origin: 'cloud_api' },
        },
        conversation: {
          id: 'conv_1',
          contact_name: 'Alex Buyer',
          phone_number: contact,
          phone_number_id: '123',
        },
        phone_number_id: '123',
      },
    })
    expect(later.recorded).toBe(0)
    expect(later.cancelled).toBe(0)
    await runWhatsappAutoreply({
      now: new Date(started.getTime() + 21 * 60_000),
      sendWhatsapp,
      sendAlert: async () => ({ id: 'sms-1' }),
    })
    expect(sendWhatsapp).toHaveBeenCalledOnce()
  })

  it('does not treat LoanPilot’s own API echo as Joseph’s reply', async () => {
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    await inbound(started)
    const echo = await ingestKapsoWebhook({
      event: 'whatsapp.message.sent',
      now: new Date(started.getTime() + 30_000),
      idempotencyKey: 'echo-1',
      body: message({
        id: 'wamid.api',
        at: new Date(started.getTime() + 30_000),
        direction: 'outbound',
        origin: 'cloud_api',
        body: "Thanks for your message! I'm on another call or in a meeting right now and will get back to you as soon as possible. - Joseph",
      }),
    })
    expect(echo.cancelled).toBe(0)
    await runWhatsappAutoreply({
      now: new Date(started.getTime() + 21 * 60_000),
      sendWhatsapp,
      sendAlert: async () => ({ id: 'sms-1' }),
    })
    expect(sendWhatsapp).toHaveBeenCalledOnce()
  })

  it('waits out the cooldown before a second auto-reply', async () => {
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    const sendAlert = vi.fn(async () => ({ id: 'sms-1' }))
    await inbound(started, 'wamid.first')
    await runWhatsappAutoreply({
      now: new Date(started.getTime() + 20 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    const again = await inbound(new Date(started.getTime() + 30 * 60_000), 'wamid.second')
    expect(again.recorded).toBe(0)
    await runWhatsappAutoreply({
      now: new Date(started.getTime() + 40 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    expect(sendWhatsapp).toHaveBeenCalledOnce()

    const later = new Date(started.getTime() + 5 * 3_600_000)
    expect((await inbound(later, 'wamid.third')).recorded).toBe(1)
    await runWhatsappAutoreply({
      now: new Date(later.getTime() + 20 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    expect(sendWhatsapp).toHaveBeenCalledTimes(2)
  })

  it('ignores group chats and status updates', async () => {
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    const group = await ingestKapsoWebhook({
      event: 'whatsapp.message.received',
      now: started,
      idempotencyKey: 'group-1',
      body: message({
        id: 'wamid.group',
        at: started,
        direction: 'inbound',
        origin: 'cloud_api',
        body: 'hello group',
        groupId: '120363',
      }),
    })
    const status = await ingestKapsoWebhook({
      event: 'whatsapp.message.read',
      now: started,
      idempotencyKey: 'status-1',
      body: message({ id: 'wamid.status', at: started, direction: 'inbound', origin: 'cloud_api', body: 'seen', type: 'status' }),
    })
    const story = await ingestKapsoWebhook({
      event: 'whatsapp.message.received',
      now: started,
      idempotencyKey: 'story-1',
      body: message({ id: 'wamid.story', at: started, direction: 'inbound', origin: 'cloud_api', body: '', type: 'status' }),
    })
    expect(group.recorded).toBe(0)
    expect(status.recorded).toBe(0)
    expect(story.recorded).toBe(0)
    const due = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 21 * 60_000),
      sendWhatsapp,
      sendAlert: async () => ({ id: 'sms-1' }),
    })
    expect(due.deliveries).toHaveLength(0)
    expect(sendWhatsapp).not.toHaveBeenCalled()
  })

  it('rejects a missing or wrong Kapso signature', async () => {
    const body = JSON.stringify(message({ id: 'wamid.in', at: new Date(), direction: 'inbound', origin: 'cloud_api', body: 'Hi' }))
    const bad = new Request('http://local/api/webhooks/whatsapp', {
      method: 'POST',
      headers: { 'x-webhook-signature': 'deadbeef', 'x-webhook-event': 'whatsapp.message.received' },
      body,
    })
    expect((await whatsappWebhook(bad)).status).toBe(401)

    const unsigned = new Request('http://local/api/webhooks/whatsapp', {
      method: 'POST',
      headers: { 'x-webhook-event': 'whatsapp.message.received' },
      body,
    })
    expect((await whatsappWebhook(unsigned)).status).toBe(401)

    delete process.env.KAPSO_WEBHOOK_SECRET
    const signature = createHmac('sha256', secret).update(body).digest('hex')
    const missingSecret = new Request('http://local/api/webhooks/whatsapp', {
      method: 'POST',
      headers: { 'x-webhook-signature': signature, 'x-webhook-event': 'whatsapp.message.received' },
      body,
    })
    expect((await whatsappWebhook(missingSecret)).status).toBe(401)

    process.env.KAPSO_WEBHOOK_SECRET = secret
    const ok = new Request('http://local/api/webhooks/whatsapp', {
      method: 'POST',
      headers: {
        'x-webhook-signature': signature,
        'x-webhook-event': 'whatsapp.message.received',
        'x-idempotency-key': 'signed-1',
      },
      body,
    })
    const res = await whatsappWebhook(ok)
    expect(res.status).toBe(200)
    const json = (await res.json()) as { recorded: number }
    expect(json.recorded).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sends nothing when Joseph’s outbound echo arrives within the delay', async () => {
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    const sendAlert = vi.fn(async () => ({ id: 'sms-1' }))
    await inbound(started, 'wamid.kk')
    const echo = await ingestKapsoWebhook({
      event: 'smb_message_echoes',
      now: new Date(started.getTime() + 30_000),
      idempotencyKey: 'echo-delivery',
      body: {
        object: 'whatsapp_business_account',
        entry: [{
          changes: [{
            field: 'smb_message_echoes',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15169969070', phone_number_id: '123' },
              message_echoes: [{
                from: '15169969070',
                to: contact,
                id: 'wamid.more-private',
                timestamp: String(Math.floor((started.getTime() + 30_000) / 1000)),
                type: 'text',
                text: { body: 'More Private' },
              }],
            },
          }],
        }],
      },
    })
    expect(echo.cancelled).toBe(1)
    const due = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 21 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    expect(due.deliveries).toHaveLength(0)
    expect(sendWhatsapp).not.toHaveBeenCalled()

    await resetWhatsappStateForTests()
    await inbound(started, 'wamid.missed-echo')
    const missed = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 21 * 60_000),
      sendWhatsapp,
      sendAlert,
      listMessages: async () => [{
        id: 'wamid.more-private',
        timestamp: String(Math.floor((started.getTime() + 30_000) / 1000)),
        type: 'text',
        from: '15169969070',
        to: contact,
        text: { body: 'More Private' },
        kapso: { direction: 'outbound', origin: 'business_app', content: 'More Private' },
      }],
    })
    expect(missed.deliveries).toHaveLength(0)
    expect(sendWhatsapp).not.toHaveBeenCalled()
  })

  it('sends one auto-reply when delayed checks run together', async () => {
    const sendWhatsapp = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15))
      return { id: 'wamid.out' }
    })
    await inbound(started, 'wamid.once')
    const due = new Date(started.getTime() + 21 * 60_000)
    const runs = await Promise.all([
      runWhatsappAutoreply({ now: due, trigger: 'schedule', sendWhatsapp, sendAlert: async () => ({ id: 'sms-1' }) }),
      runWhatsappAutoreply({ now: due, trigger: 'webhook', sendWhatsapp, sendAlert: async () => ({ id: 'sms-2' }) }),
    ])
    expect(sendWhatsapp).toHaveBeenCalledOnce()
    expect(runs.reduce((sum, run) => sum + run.deliveries.filter((item) => item.status === 'sent').length, 0)).toBe(1)
  })

  it('does not auto-reply a second time inside the cooldown', async () => {
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    await inbound(started, 'wamid.cool-1')
    await runWhatsappAutoreply({
      now: new Date(started.getTime() + 20 * 60_000),
      sendWhatsapp,
      sendAlert: async () => ({ id: 'sms-1' }),
    })
    const again = await inbound(new Date(started.getTime() + 40 * 60_000), 'wamid.cool-2')
    expect(again.recorded).toBe(0)
    await runWhatsappAutoreply({
      now: new Date(started.getTime() + 50 * 60_000),
      sendWhatsapp,
      sendAlert: async () => ({ id: 'sms-1' }),
    })
    expect(sendWhatsapp).toHaveBeenCalledOnce()
  })

  it('ignores a retried webhook with the same message id', async () => {
    const body = message({ id: 'wamid.retry', at: started, direction: 'inbound', origin: 'cloud_api', body: 'Kk' })
    const first = await ingestKapsoWebhook({
      event: 'whatsapp.message.received',
      now: started,
      idempotencyKey: 'delivery-1',
      body,
    })
    const retry = await ingestKapsoWebhook({
      event: 'whatsapp.message.received',
      now: new Date(started.getTime() + 1000),
      idempotencyKey: 'delivery-2',
      body,
    })
    expect(first.recorded).toBe(1)
    expect(retry.recorded).toBe(0)
    expect(retry.skipped).toBe('duplicate')
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    await runWhatsappAutoreply({
      now: new Date(started.getTime() + 21 * 60_000),
      sendWhatsapp,
      sendAlert: async () => ({ id: 'sms-1' }),
    })
    expect(sendWhatsapp).toHaveBeenCalledOnce()
  })

  it('builds the Quo alert with the wait and a snippet', () => {
    expect(whatsappAlert('Alex Buyer', 20, 'Can we talk about the rate?')).toBe(
      "LoanPilot: WhatsApp from Alex Buyer, no reply in 20 min, auto-replied. 'Can we talk about the rate?'",
    )
  })

  it('uses the weekday reply Monday–Friday ET and the weekend reply Saturday–Sunday ET', () => {
    const weekday =
      "Thanks for your message! I'm on another call or in a meeting right now and will get back to you as soon as possible. - Joseph"
    const weekend =
      "Thanks for your message! Sorry for any delay—on weekends I'm usually with family or running errands and not on my phone all day, so I'll get back to you ASAP. If you'd like to speak during the week, you can book a time here: https://calendar.app.google/kjC6Zv3UjgN5veft7 - Joseph"

    expect(whatsappReplyText(new Date('2026-10-05T15:00:00.000Z'))).toBe(weekday) // Monday 11:00 ET
    expect(whatsappReplyText(new Date('2026-10-02T15:00:00.000Z'))).toBe(weekday) // Friday 11:00 ET
    expect(whatsappReplyText(new Date('2026-10-10T03:59:00.000Z'))).toBe(weekday) // Friday 23:59 ET
    expect(whatsappReplyText(new Date('2026-10-10T04:00:00.000Z'))).toBe(weekend) // Saturday 00:00 ET
    expect(whatsappReplyText(new Date('2026-10-11T16:00:00.000Z'))).toBe(weekend) // Sunday 12:00 ET
    expect(whatsappReplyText(new Date('2026-10-12T03:59:00.000Z'))).toBe(weekend) // Sunday 23:59 ET
    expect(whatsappReplyText(new Date('2026-10-12T04:00:00.000Z'))).toBe(weekday) // Monday 00:00 ET

    expect(whatsappReplyText(new Date('2026-11-07T04:59:00.000Z'))).toBe(weekday) // Friday 23:59 EST
    expect(whatsappReplyText(new Date('2026-11-07T05:00:00.000Z'))).toBe(weekend) // Saturday 00:00 EST
    expect(whatsappReplyText(new Date('2026-11-09T04:59:00.000Z'))).toBe(weekend) // Sunday 23:59 EST
    expect(whatsappReplyText(new Date('2026-11-09T05:00:00.000Z'))).toBe(weekday) // Monday 00:00 EST
  })

  it('lets WHATSAPP_AUTOREPLY_TEXT and WHATSAPP_AUTOREPLY_WEEKEND_TEXT override the defaults', () => {
    process.env.WHATSAPP_AUTOREPLY_TEXT = 'Weekday override from Joseph'
    process.env.WHATSAPP_AUTOREPLY_WEEKEND_TEXT = 'Weekend override from Joseph'
    expect(whatsappReplyText(new Date('2026-10-09T15:00:00.000Z'))).toBe('Weekday override from Joseph')
    expect(whatsappReplyText(new Date('2026-10-10T16:00:00.000Z'))).toBe('Weekend override from Joseph')
    delete process.env.WHATSAPP_AUTOREPLY_WEEKEND_TEXT
    expect(whatsappReplyText(new Date('2026-10-10T16:00:00.000Z'))).toContain('on weekends')
  })

  it('sends the weekend auto-reply on Saturday ET and still honors the weekend env override', async () => {
    const saturday = new Date('2026-10-10T16:00:00.000Z')
    const whatsapp: { to?: string; body: string }[] = []
    expect((await inbound(saturday, 'wamid.sat')).recorded).toBe(1)
    await runWhatsappAutoreply({
      now: new Date(saturday.getTime() + 20 * 60_000),
      sendWhatsapp: async (input) => {
        whatsapp.push(input)
        return { id: 'wamid.sat-out' }
      },
      sendAlert: async () => ({ id: 'sms-1' }),
    })
    expect(whatsapp[0]?.body).toBe(
      "Thanks for your message! Sorry for any delay—on weekends I'm usually with family or running errands and not on my phone all day, so I'll get back to you ASAP. If you'd like to speak during the week, you can book a time here: https://calendar.app.google/kjC6Zv3UjgN5veft7 - Joseph",
    )

    await resetWhatsappStateForTests()
    process.env.WHATSAPP_AUTOREPLY_WEEKEND_TEXT = 'Weekend override from Joseph'
    const overridden: { body: string }[] = []
    expect((await inbound(saturday, 'wamid.sat-override')).recorded).toBe(1)
    await runWhatsappAutoreply({
      now: new Date(saturday.getTime() + 20 * 60_000),
      sendWhatsapp: async (input) => {
        overridden.push(input)
        return { id: 'wamid.sat-override-out' }
      },
      sendAlert: async () => ({ id: 'sms-1' }),
    })
    expect(overridden[0]?.body).toBe('Weekend override from Joseph')
  })

  it('does not treat LoanPilot’s weekend API echo as Joseph’s reply', async () => {
    const saturday = new Date('2026-10-10T16:00:00.000Z')
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    await inbound(saturday, 'wamid.weekend-in')
    const echo = await ingestKapsoWebhook({
      event: 'whatsapp.message.sent',
      now: new Date(saturday.getTime() + 30_000),
      idempotencyKey: 'echo-weekend',
      body: message({
        id: 'wamid.api-weekend',
        at: new Date(saturday.getTime() + 30_000),
        direction: 'outbound',
        origin: 'cloud_api',
        body: "Thanks for your message! Sorry for any delay—on weekends I'm usually with family or running errands and not on my phone all day, so I'll get back to you ASAP. If you'd like to speak during the week, you can book a time here: https://calendar.app.google/kjC6Zv3UjgN5veft7 - Joseph",
      }),
    })
    expect(echo.cancelled).toBe(0)
    await runWhatsappAutoreply({
      now: new Date(saturday.getTime() + 21 * 60_000),
      sendWhatsapp,
      sendAlert: async () => ({ id: 'sms-1' }),
    })
    expect(sendWhatsapp).toHaveBeenCalledOnce()
  })

  it('recognizes weekday, weekend, and override auto-replies across the ET day boundary', async () => {
    const weekday =
      "Thanks for your message! I'm on another call or in a meeting right now and will get back to you as soon as possible. - Joseph"
    const weekend =
      "Thanks for your message! Sorry for any delay—on weekends I'm usually with family or running errands and not on my phone all day, so I'll get back to you ASAP. If you'd like to speak during the week, you can book a time here: https://calendar.app.google/kjC6Zv3UjgN5veft7 - Joseph"
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))

    const saturday = new Date('2026-10-10T04:05:00.000Z')
    await inbound(saturday, 'wamid.cross-in')
    const weekdayEchoOnSaturday = await ingestKapsoWebhook({
      event: 'whatsapp.message.sent',
      now: new Date(saturday.getTime() + 30_000),
      idempotencyKey: 'echo-weekday-on-sat',
      body: message({
        id: 'wamid.api-weekday-sat',
        at: new Date(saturday.getTime() + 30_000),
        direction: 'outbound',
        origin: 'cloud_api',
        body: weekday,
      }),
    })
    expect(weekdayEchoOnSaturday.cancelled).toBe(0)

    await resetWhatsappStateForTests()
    const monday = new Date('2026-10-12T04:05:00.000Z')
    await inbound(monday, 'wamid.mon-in')
    const weekendEchoOnMonday = await ingestKapsoWebhook({
      event: 'whatsapp.message.sent',
      now: new Date(monday.getTime() + 30_000),
      idempotencyKey: 'echo-weekend-on-mon',
      body: message({
        id: 'wamid.api-weekend-mon',
        at: new Date(monday.getTime() + 30_000),
        direction: 'outbound',
        origin: 'cloud_api',
        body: weekend,
      }),
    })
    expect(weekendEchoOnMonday.cancelled).toBe(0)

    await resetWhatsappStateForTests()
    process.env.WHATSAPP_AUTOREPLY_TEXT = 'Weekday override from Joseph'
    process.env.WHATSAPP_AUTOREPLY_WEEKEND_TEXT = 'Weekend override from Joseph'
    await inbound(saturday, 'wamid.override-in')
    const overrideEcho = await ingestKapsoWebhook({
      event: 'whatsapp.message.sent',
      now: new Date(saturday.getTime() + 30_000),
      idempotencyKey: 'echo-override',
      body: message({
        id: 'wamid.api-override',
        at: new Date(saturday.getTime() + 30_000),
        direction: 'outbound',
        origin: 'cloud_api',
        body: 'Weekend override from Joseph',
      }),
    })
    expect(overrideEcho.cancelled).toBe(0)
    const defaultWeekendEcho = await ingestKapsoWebhook({
      event: 'whatsapp.message.sent',
      now: new Date(saturday.getTime() + 45_000),
      idempotencyKey: 'echo-default-weekend',
      body: message({
        id: 'wamid.api-default-weekend',
        at: new Date(saturday.getTime() + 45_000),
        direction: 'outbound',
        origin: 'cloud_api',
        body: weekend,
      }),
    })
    expect(defaultWeekendEcho.cancelled).toBe(0)

    await runWhatsappAutoreply({
      now: new Date(saturday.getTime() + 21 * 60_000),
      sendWhatsapp,
      sendAlert: async () => ({ id: 'sms-1' }),
      listMessages: async () => [
        {
          id: 'wamid.api-override',
          timestamp: String(Math.floor((saturday.getTime() + 30_000) / 1000)),
          type: 'text',
          from: '15169969070',
          to: contact,
          text: { body: 'Weekend override from Joseph' },
          kapso: { direction: 'outbound', origin: 'cloud_api', content: 'Weekend override from Joseph' },
        },
        {
          id: 'wamid.api-weekday-history',
          timestamp: String(Math.floor((saturday.getTime() + 40_000) / 1000)),
          type: 'text',
          from: '15169969070',
          to: contact,
          text: { body: weekday },
          kapso: { direction: 'outbound', origin: 'cloud_api', content: weekday },
        },
      ],
    })
    expect(sendWhatsapp).toHaveBeenCalledOnce()
    expect(sendWhatsapp).toHaveBeenCalledWith(expect.objectContaining({ body: 'Weekend override from Joseph' }))
  })

  it('defaults waitMinutes to 20 on weekdays and weekends', () => {
    delete process.env.WHATSAPP_AUTOREPLY_WAIT_MINUTES
    const weekday = new Date('2026-10-02T15:00:00.000Z') // Friday 11:00 ET
    const weekend = new Date('2026-10-10T16:00:00.000Z') // Saturday 12:00 ET
    expect(whatsappSettings(weekday).waitMinutes).toBe(20)
    expect(whatsappSettings(weekend).waitMinutes).toBe(20)
    expect(whatsappSettings(weekday).replyText).toContain("I'm on another call")
    expect(whatsappSettings(weekend).replyText).toContain('on weekends')
  })

  it('does not auto-reply after 10 or 19 minutes and does auto-reply after 20 minutes on a weekday', async () => {
    delete process.env.WHATSAPP_AUTOREPLY_WAIT_MINUTES
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    const sendAlert = vi.fn(async () => ({ id: 'sms-1' }))
    expect((await inbound(started, 'wamid.wait-weekday')).recorded).toBe(1)

    const after10 = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 10 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    expect(after10.deliveries).toHaveLength(0)
    expect(sendWhatsapp).not.toHaveBeenCalled()

    const after19 = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 19 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    expect(after19.deliveries).toHaveLength(0)
    expect(sendWhatsapp).not.toHaveBeenCalled()

    const after20 = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 20 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    expect(after20.deliveries[0]?.status).toBe('sent')
    expect(sendWhatsapp).toHaveBeenCalledOnce()
    expect(sendWhatsapp).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining("I'm on another call") }))
  })

  it('does not auto-reply after 10 or 19 minutes and does auto-reply after 20 minutes on a weekend', async () => {
    delete process.env.WHATSAPP_AUTOREPLY_WAIT_MINUTES
    const saturday = new Date('2026-10-10T16:00:00.000Z')
    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    const sendAlert = vi.fn(async () => ({ id: 'sms-1' }))
    expect((await inbound(saturday, 'wamid.wait-weekend')).recorded).toBe(1)

    const after10 = await runWhatsappAutoreply({
      now: new Date(saturday.getTime() + 10 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    expect(after10.deliveries).toHaveLength(0)
    expect(sendWhatsapp).not.toHaveBeenCalled()

    const after19 = await runWhatsappAutoreply({
      now: new Date(saturday.getTime() + 19 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    expect(after19.deliveries).toHaveLength(0)
    expect(sendWhatsapp).not.toHaveBeenCalled()

    const after20 = await runWhatsappAutoreply({
      now: new Date(saturday.getTime() + 20 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    expect(after20.deliveries[0]?.status).toBe('sent')
    expect(sendWhatsapp).toHaveBeenCalledOnce()
    expect(sendWhatsapp).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining('on weekends') }))
  })

  it('lets WHATSAPP_AUTOREPLY_WAIT_MINUTES override the 20-minute default', async () => {
    process.env.WHATSAPP_AUTOREPLY_WAIT_MINUTES = '7'
    expect(whatsappSettings(started).waitMinutes).toBe(7)
    expect(whatsappSettings(new Date('2026-10-10T16:00:00.000Z')).waitMinutes).toBe(7)

    const sendWhatsapp = vi.fn(async () => ({ id: 'wamid.out' }))
    const sendAlert = vi.fn(async () => ({ id: 'sms-1' }))
    expect((await inbound(started, 'wamid.wait-override')).recorded).toBe(1)

    const after6 = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 6 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    expect(after6.deliveries).toHaveLength(0)
    expect(sendWhatsapp).not.toHaveBeenCalled()

    const after7 = await runWhatsappAutoreply({
      now: new Date(started.getTime() + 7 * 60_000),
      sendWhatsapp,
      sendAlert,
    })
    expect(after7.deliveries[0]?.status).toBe('sent')
    expect(sendWhatsapp).toHaveBeenCalledOnce()
  })
})
