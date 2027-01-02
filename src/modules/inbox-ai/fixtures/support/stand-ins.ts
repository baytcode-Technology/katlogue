/** Stand-ins for the database, Meta and the chat model. Import before any app code. */
import assert from 'node:assert/strict'
import axios from 'axios'
import sharp from 'sharp'

process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.PAYMENT_ENCRYPTION_KEY = 'test-only-key'
process.env.LLM_PROVIDER = 'openai'
process.env.OPENAI_API_KEY = 'test-only-key'

export type Row = Record<string, any>
let nextId = 100
export const standIn = {
  tables: {} as Record<string, Row[]>,
  /** Makes one kind of database call fail. */
  fail: (() => false) as (method: string, table: string) => boolean,
  /** What the customer received. */
  sent: [] as Array<{ text: string; buttons: Array<{ id: string; title: string }>; kind?: 'photo' | 'list' | 'cards' }>,
  /** Makes Meta refuse the next messages. */
  refuse: 0,
  /** Answers the chat model's calls. Without it, no test may call the model. */
  model: null as null | ((body: any) => unknown),
}
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function value(row: Row, key: string): any {
  const [column, field] = key.split('->>')
  return (field ? row[column]?.[field] : row[column]) ?? null
}
function matches(row: Row, key: string, raw: string): boolean {
  if (['select', 'order', 'limit', 'offset', 'columns', 'on_conflict'].includes(key)) return true
  if (key === 'or') {
    return raw.slice(1, -1).split(',').some((part) => {
      const [, name, rest] = /^(.+?)\.((?:is|eq|neq)\..*)$/.exec(part)!
      return matches(row, name, rest)
    })
  }
  const not = raw.startsWith('not.')
  const text = not ? raw.slice(4) : raw
  const at = text.indexOf('.')
  const [op, want] = [text.slice(0, at), text.slice(at + 1)]
  const have = value(row, key)
  const hit =
    op === 'eq' ? String(have) === want
    : op === 'neq' ? have !== null && String(have) !== want
    : op === 'is' ? String(have) === want
    : op === 'in' ? want.slice(1, -1).split(',').map((item) => item.replace(/"/g, '')).includes(String(have))
    : op === 'gte' ? have !== null && Date.parse(have) >= Date.parse(want)
    : op === 'lte' ? have !== null && Date.parse(have) <= Date.parse(want)
    : op === 'lt' ? have !== null && Date.parse(have) < Date.parse(want)
    : op === 'like' ? new RegExp(`^${want.replace(/%/g, '.*')}$`).test(String(have))
    : assert.fail(`stand-in does not know ${key}=${raw}`)
  return not ? !hit : hit
}
globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  await new Promise((resolve) => setTimeout(resolve, Math.random() * 3))
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname === 'api.openai.com' && standIn.model) return reply(standIn.model(JSON.parse(String(init.body))))
  assert.equal(url.port, '9', `only the stand-in may be called: ${url.host}`)
  const name = url.pathname.split('/').pop()!
  const method = (init.method ?? 'GET').toUpperCase()
  const body = init.body ? JSON.parse(String(init.body)) : null
  const one = new Headers(init.headers).get('accept')?.includes('vnd.pgrst.object') ?? false
  if (standIn.fail(method, name)) return reply({ code: 'XX000', message: 'stand-in failure' }, 500)
  const all = (standIn.tables[name] ??= [])
  if (method === 'POST') {
    const conflict = url.searchParams.get('on_conflict')?.split(',')
    const ignore = new Headers(init.headers).get('prefer')?.includes('ignore-duplicates')
    const rows: Row[] = []
    for (const row of Array.isArray(body) ? body : [body]) {
      const old = conflict && all.find((item) => conflict.every((key) => String(item[key]) === String(row[key])))
      if (old && ignore) continue
      const saved = old ? Object.assign(old, row) : { created_at: new Date().toISOString(), ...row, id: nextId++ }
      if (!old) all.push(saved)
      rows.push(saved)
    }
    return reply(one ? rows[0] : rows, 201)
  }
  let rows = all.filter((row) => [...url.searchParams].every(([key, raw]) => matches(row, key, raw)))
  if (method === 'PATCH') for (const row of rows) Object.assign(row, body)
  if (method === 'DELETE') standIn.tables[name] = all.filter((row) => !rows.includes(row))
  const order = url.searchParams.get('order')?.split(',')[0]?.split('.')
  if (order) {
    const way = order[1] === 'desc' ? -1 : 1
    rows = [...rows].sort((a, b) => (a[order[0]] < b[order[0]] ? -way : a[order[0]] > b[order[0]] ? way : 0))
  }
  rows = rows.slice(0, Number(url.searchParams.get('limit') ?? 1000)).map((row) => structuredClone(row))
  if (method === 'HEAD') return new Response(null, { headers: { 'content-range': `*/${rows.length}` } })
  if (!one) return reply(rows)
  return rows[0] ? reply(rows[0]) : reply({ code: 'PGRST116', message: 'no rows', details: '0 rows' }, 406)
}) as typeof fetch

const photo = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).jpeg().toBuffer()
axios.defaults.adapter = async (config) => {
  if (config.method === 'head') {
    const type = /\.webp/.test(String(config.url)) ? 'image/webp' : 'image/jpeg'
    return { data: '', status: 200, statusText: 'OK', headers: { 'content-type': type, 'content-length': '1000' }, config }
  }
  if (String(config.url).startsWith('http://img.test/')) {
    return { data: photo, status: 200, statusText: 'OK', headers: {}, config }
  }
  if (/graph\.facebook\.com.*\/media$/.test(String(config.url))) {
    return { data: { id: `media${nextId++}` }, status: 200, statusText: 'OK', headers: {}, config }
  }
  assert.match(String(config.url), /graph\.(facebook|instagram)\.com.*\/messages$/)
  const body = JSON.parse(String(config.data))
  if (standIn.refuse > 0 && body.status !== 'read') {
    standIn.refuse -= 1
    const response = { data: { error: { message: 'refused' } }, status: 400, statusText: 'Bad', headers: {}, config }
    throw new axios.AxiosError('refused', 'ERR_BAD_REQUEST', config, null, response)
  }
  if (body.recipient) {
    assert.ok(Buffer.byteLength(body.message.text) <= 1000, 'Instagram allows 1000 bytes')
    standIn.sent.push({ text: body.message.text, buttons: [] })
    return { data: { message_id: `ig.${nextId++}` }, status: 200, statusText: 'OK', headers: {}, config }
  }
  const { interactive } = body
  if (interactive?.type === 'carousel') {
    const { cards } = interactive.action
    assert.ok(cards.length >= 2 && cards.length <= 10 && interactive.body.text.length <= 1024 && !interactive.header)
    cards.forEach((card: any, index: number) => {
      assert.equal(card.card_index, index)
      assert.match(card.header.image.link, /\.jpg$/)
      assert.ok(card.body.text.length <= 160 && card.body.text.split('\n').length <= 3)
      assert.equal(card.action.buttons.length, 1)
      assert.ok(card.action.buttons[0].quick_reply.title.length <= 20)
    })
    standIn.sent.push({
      text: [interactive.body.text, ...cards.map((card: any) => card.body.text.replace('\n', ' · '))].join('\n'),
      buttons: cards.map((card: any) => card.action.buttons[0].quick_reply),
      kind: 'cards',
    })
  } else if (interactive) {
    const rows = interactive.action.sections?.flatMap((section: any) => section.rows)
    const buttons = rows ?? interactive.action.buttons.map((item: any) => item.reply)
    assert.ok(interactive.body.text.length <= 1024 && buttons.length > 0)
    assert.ok(buttons.length <= (rows ? 10 : 3), 'too many choices')
    assert.equal(new Set(buttons.map((item: any) => item.id)).size, buttons.length, 'ids must differ')
    for (const item of buttons) {
      assert.ok(item.title.length > 0 && item.title.length <= (rows ? 24 : 20) && item.id.length <= 200, item.title)
      assert.ok((item.description ?? '').length <= 72)
    }
    if (rows) assert.ok(interactive.action.button.length <= 20 && !interactive.header)
    else assert.equal(new Set(buttons.map((item: any) => item.title)).size, buttons.length, 'labels must differ')
    standIn.sent.push({ text: interactive.body.text, buttons, kind: rows ? 'list' : interactive.header ? 'photo' : undefined })
  } else if (body.type === 'image') {
    standIn.sent.push({ text: body.image.caption ?? '', buttons: [], kind: 'photo' })
  } else if (body.type === 'text') {
    standIn.sent.push({ text: body.text.body, buttons: [] })
  }
  return { data: { messages: [{ id: `wamid.${nextId++}` }] }, status: 200, statusText: 'OK', headers: {}, config }
}
