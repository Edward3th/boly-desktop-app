'use strict'

// Scenarios 2, 4 and 9 against a fake game that follows the Boly SDK 0.4.1
// heartbeat rules (spec §3 and §5.2), and against one that quits on its
// first failed heartbeat, like SDK 0.4.0 and older.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { SCENARIOS } = require('../scenarios')

const fakeGame = `
const fs = require('fs')
const path = require('path')
const http = require('http')
const args = process.argv.slice(2)
const arg = (name) => args[args.indexOf(name) + 1]
const url = new URL(arg('-api_base') + '/v1/validate/validate')
const eventsDir = arg('-boly_events_dir')
const interval = Number(arg('-heartbeat_seconds')) * 1000
const old = !!process.env.BOLY_TEST_OLD_SDK
const started = Date.now()
let ready = false
let failures = 0
let lastStatus = 0

function notice(type, reason) {
  if (!eventsDir || !fs.existsSync(eventsDir)) return
  const name = Math.random().toString(16).slice(2)
  const tmp = path.join(eventsDir, name + '.json.tmp')
  fs.writeFileSync(tmp, JSON.stringify({
    type, reason, http_status: lastStatus, error: 'boom', failures, ready,
    seconds: Math.round((Date.now() - started) / 1000), session_id: '', sdk: 'unity/0.4.1',
    ts: new Date().toISOString(),
  }))
  fs.renameSync(tmp, path.join(eventsDir, name + '.json'))
}

function end(reason) {
  if (!old) notice('session_ended', reason)
  process.exit(0)
}

function beat() {
  const sdk = old ? 'unity/0.4.0' : 'unity/0.4.1'
  const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Boly-SDK': sdk } }, (res) => {
    res.resume()
    res.on('end', () => {
      if (res.statusCode === 200) {
        ready = true
        failures = 0
        return setTimeout(beat, interval)
      }
      lastStatus = res.statusCode
      if (res.statusCode === 403) return end('rejected')
      if (old && !ready) return end('rejected')
      failures++
      if (!old) notice('heartbeat_failed', '')
      if (failures >= 4) return end('unreachable')
      setTimeout(beat, ready ? interval : 2000)
    })
  })
  req.on('error', () => process.exit(1))
  req.end(JSON.stringify({ game_id: Number(arg('-game_id')), key: arg('-key') }))
}
beat()
`

async function run(id, { old = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boly-notices-test-'))
  const gamePath = path.join(root, 'fake-game.js')
  fs.writeFileSync(gamePath, fakeGame)
  if (old) process.env.BOLY_TEST_OLD_SDK = '1'
  else delete process.env.BOLY_TEST_OLD_SDK
  try {
    return await SCENARIOS.find((s) => s.id === id).run({
      gamePath, gameId: 0, launcher: process.execPath,
      port: 0, heartbeat: 0.25, intervalSec: 0.25,
    })
  } finally {
    delete process.env.BOLY_TEST_OLD_SDK
    fs.rmSync(root, { recursive: true, force: true })
  }
}

const status = (result, name) => result.checks.find((c) => c.name.startsWith(name))?.status

test('scenario 2 reads the rejected notice', async () => {
  const result = await run(2)
  assert.equal(result.failed, false)
  assert.equal(status(result, 'Tells the Boly app why it closed'), 'pass')
})

test('scenario 4 reads the failures and the unreachable notice', async () => {
  const result = await run(4)
  assert.equal(result.failed, false)
  assert.equal(status(result, 'Tells the Boly app why it closed'), 'pass')
  assert.equal(status(result, 'Tells the Boly app about each failed heartbeat'), 'pass')
})

test('scenario 9 passes when the first heartbeat is retried', async () => {
  const result = await run(9)
  assert.equal(result.failed, false)
  assert.equal(status(result, 'Retried a failed first heartbeat'), 'pass')
  assert.equal(status(result, 'Tells the Boly app about each failed heartbeat'), 'pass')
})

test('an SDK older than 0.4.1 gets warnings, not failures', async () => {
  const first = await run(9, { old: true })
  assert.equal(first.failed, false)
  assert.equal(status(first, 'Retried a failed first heartbeat'), 'warn')
  const rejected = await run(2, { old: true })
  assert.equal(rejected.failed, false)
  assert.equal(status(rejected, 'Tells the Boly app why it closed'), 'warn')
})
