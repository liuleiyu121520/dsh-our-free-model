import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createCredentials } from '../packages/standalone/channels/credentials.mjs'
import { lane } from '../src/eac.js'

// 渠道 Worker 也通过 --import 使用同一个本机替身，测试不访问真实上游。
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-catalog-refresh-'))
const dataDir = path.join(scratch, 'app')
const calls = []
let phase = 'old'
let hold
let releaseHold
let onHeld
let inferenceCalls = 0
let service
let key
let checks = 0
let failures = 0

const workbuddyModel = (id, name = id, context = 128000) => ({
  id, name, maxInputTokens: context, maxOutputTokens: 32000, supportsImages: true,
})
const loomyModel = id => ({
  id, name: id, type: 'chat', context_length: 128000,
  capabilities: { input_modalities: ['text'], reasoning: true },
})
const workbuddyPayload = endpoint => {
  if (phase === 'empty') return { data: { models: [], agents: [] } }
  const active = phase === 'old' ? 'hy-refresh-old' : phase === 'recovered' ? 'hy-refresh-recovered' : 'hy-refresh-new'
  const ids = [active, 'hy-refresh-disabled']
  const models = ids.map(id => workbuddyModel(id))
  const agents = [{ name: endpoint === 'scoped' ? 'cli' : 'craft', models: [...ids] }]
  if (phase === 'new' || phase === 'scoped-error' || phase === 'config-error') {
    // scoped 给出元数据却没有 agent 引用。config 引用同一 ID，不能被合并丢掉。
    models.push(workbuddyModel('hy-refresh-cross', endpoint === 'scoped' ? 'scoped 元数据' : 'config 元数据', endpoint === 'scoped' ? 64000 : 32000))
    if (endpoint === 'config') {
      agents[0].models.push('hy-refresh-cross')
      models.push(workbuddyModel('hy-refresh-config-only'))
      agents[0].models.push('hy-refresh-config-only')
      // 试用横幅与 data.models 具有同一 ID，不能因先去重而丢掉可选标记。
      models.push(workbuddyModel('hy-refresh-trial'))
      return { data: { models, agents, productFeaturesConfig: { ModelTrialBanner: { banners: [{ targetModelId: 'hy-refresh-trial' }] } } } }
    }
    models.push(workbuddyModel('hy-refresh-scoped-only'))
    agents[0].models.push('hy-refresh-scoped-only')
  }
  return { data: { models, agents } }
}
const json = (res, body, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
const upstream = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname
  const host = req.headers['x-ofm-fixture-host']
  const workbuddyScoped = host === 'www.workbuddy.ai' && pathname.endsWith('/console/enterprises/personal/models')
  const workbuddyConfig = host === 'www.workbuddy.ai' && pathname.endsWith('/v3/config')
  const loomyModels = host === 'loomyad.xunfei.cn' && pathname.endsWith('/api/v1/models')
  if (workbuddyScoped || workbuddyConfig || loomyModels) {
    const endpoint = workbuddyScoped ? 'scoped' : workbuddyConfig ? 'config' : 'loomy'
    calls.push(endpoint)
    if (hold && (workbuddyScoped || loomyModels)) {
      onHeld?.(endpoint)
      await hold
    }
    if (phase === 'error' || (phase === 'scoped-error' && workbuddyScoped) || (phase === 'config-error' && workbuddyConfig)) {
      json(res, { error: 'fixture upstream unavailable' }, 503)
      return
    }
    if (workbuddyScoped || workbuddyConfig) { json(res, workbuddyPayload(endpoint)); return }
    const active = phase === 'old' ? 'loomy-refresh-old' : phase === 'recovered' ? 'loomy-refresh-recovered' : 'loomy-refresh-new'
    json(res, { data: phase === 'empty' ? [] : [loomyModel(active), loomyModel('loomy-refresh-disabled')] })
    return
  }
  if (pathname === '/inference/v1/models') {
    json(res, { data: [{ id: 'mimo-v2.6-flash-free' }] })
  } else if (req.method === 'POST' && /\/(?:chat\/completions|responses|messages)$/.test(pathname)) {
    inferenceCalls++
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n')
  } else {
    json(res, { data: [] })
  }
})

const check = async (name, body) => {
  checks++
  try { await body(); console.log(`ok   ${name}`) }
  catch (error) { failures++; console.error(`FAIL ${name}: ${error.stack}`) }
}
const counts = () => Object.fromEntries(['scoped', 'config', 'loomy'].map(endpoint => [endpoint, calls.filter(call => call === endpoint).length]))
const delta = (before, after) => Object.fromEntries(Object.keys(before).map(endpoint => [endpoint, after[endpoint] - before[endpoint]]))
const api = async (endpoint, body) => {
  const response = await fetch(service.url + endpoint, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15000),
  })
  const value = await response.json()
  assert.equal(response.status, 200, `${endpoint}: ${JSON.stringify(value)}`)
  return value
}
const modelIds = async () => (await api('/v1/models')).data.map(model => model.id)
const smartRows = async () => (await api('/api/management/smart/state')).candidates
const rpc = async (method, payload) => {
  const result = await api('/api/management/channels/rpc', { method, payload })
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.value
}
const assertViews = async ({ active, absent = [], special = false, crossContext = 64000 }) => {
  const publicIds = await modelIds()
  const smart = await smartRows()
  const smartIds = smart.map(model => model.id)
  for (const provider of ['workbuddy', 'loomy']) {
    const id = `${provider}/${provider === 'workbuddy' ? 'hy' : 'loomy'}-refresh-${active}`
    assert.ok(publicIds.includes(id), `${id} 缺失于 /v1/models`)
    assert.ok(smartIds.includes(id), `${id} 缺失于 smart 候选`)
    const disabled = `${provider}/${provider === 'workbuddy' ? 'hy' : 'loomy'}-refresh-disabled`
    assert.equal(publicIds.includes(disabled), false, `${disabled} 不应公开`)
    assert.equal(smart.find(row => row.id === disabled)?.disabled, true, `${disabled} 应保持停用`)
    for (const old of absent) {
      const obsolete = `${provider}/${provider === 'workbuddy' ? 'hy' : 'loomy'}-refresh-${old}`
      assert.equal(publicIds.includes(obsolete), false, `${obsolete} 仍在 /v1/models`)
      assert.equal(smartIds.includes(obsolete), false, `${obsolete} 仍在 smart 候选`)
    }
  }
  if (special) {
    for (const id of ['workbuddy/hy-refresh-cross', 'workbuddy/hy-refresh-trial', 'workbuddy/hy-refresh-scoped-only', 'workbuddy/hy-refresh-config-only']) {
      assert.ok(publicIds.includes(id), `${id} 缺失于 /v1/models`)
      assert.ok(smartIds.includes(id), `${id} 缺失于 smart 候选`)
    }
    const cross = (await api('/v1/models')).data.find(row => row.id === 'workbuddy/hy-refresh-cross')
    assert.equal(cross.context_window, crossContext, '同 ID 合并应使用本轮可用端点的元数据')
  }
}

try {
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const fixture = `http://127.0.0.1:${upstream.address().port}`
  process.env.OFM_TEST_UPSTREAM = fixture
  process.env.OUR_FREE_MODEL_BASE = fixture
  process.env.OUR_FREE_MODEL_KILO_BASE = fixture
  process.env.OUR_FREE_MODEL_FREE_TRANSPORT = 'node'
  process.env.DSH_HOME = path.join(scratch, 'dsh')
  const fixtureImport = new URL('./lib/standalone-channel-fixture.mjs', import.meta.url).href
  process.execArgv.push('--import', fixtureImport)
  await import('./lib/standalone-channel-fixture.mjs')
  const { startStandalone } = await import('../packages/standalone/service.mjs')

  fs.mkdirSync(path.join(dataDir, 'channel-pack'), { recursive: true })
  const accounts = ['workbuddy', 'loomy'].map(provider => ({
    id: `${provider}-fixture`, provider, nickname: '本机替身账号', enabled: true, refreshable: false,
    createdAt: Date.now(), expiresAt: Date.now() + 86400000, credentialRef: `${provider.toUpperCase()}_ACCOUNT_FIXTURE`,
  }))
  fs.writeFileSync(path.join(dataDir, 'channel-pack', 'state.json'), JSON.stringify({
    accounts,
    disabledModels: { workbuddy: { 'hy-refresh-disabled': true }, loomy: { 'loomy-refresh-disabled': true } },
  }))
  const credentials = createCredentials(dataDir)
  await credentials.set('WORKBUDDY_ACCOUNT_FIXTURE', JSON.stringify({
    access_token: 'fixture-workbuddy', refresh_token: 'fixture-refresh', platform: 'workbuddy-ai', domain: 'www.workbuddy.ai',
    expires_at: String(Date.now() + 86400000), refresh_expires_at: String(Date.now() + 86400000),
    user_id: 'fixture-user', account_type: 'personal',
  }))
  await credentials.set('LOOMY_ACCOUNT_FIXTURE', JSON.stringify({
    access_token: 'fixture-loomy', userid: 'fixture-user', expires_at: String(Date.now() + 86400000),
  }))
  credentials.dispose()
  service = await startStandalone({ dataDir, port: 0, refresh: false, logger: { warn() {}, info() {} } })
  await service.ready
  key = JSON.parse(fs.readFileSync(service.keyFile, 'utf8')).forwardKey

  await check('启动后展示两渠道旧目录，停用项只在智能调度中标记为停用', async () => {
    assert.ok(calls.includes('scoped'))
    assert.ok(calls.includes('config'))
    assert.ok(calls.includes('loomy'))
    await assertViews({ active: 'old' })
  })

  await check('普通 model.list 与 channels.refresh 只重算本地目录', async () => {
    const before = counts()
    for (let round = 0; round < 2; round++) {
      await rpc('model.list', { provider: 'workbuddy' })
      await rpc('model.list', { provider: 'loomy' })
      await service.channels.refresh()
      await smartRows()
    }
    assert.deepEqual(counts(), before)
  })

  phase = 'new'
  const beforeConcurrent = counts()
  hold = new Promise(resolve => { releaseHold = resolve })
  let deadline
  const arrived = new Promise((resolve, reject) => {
    const endpoints = new Set()
    onHeld = endpoint => {
      endpoints.add(endpoint)
      if (endpoints.has('scoped') && endpoints.has('loomy')) resolve()
    }
    deadline = setTimeout(() => reject(new Error('并发刷新未到达两个替身接口')), 5000)
  })
  const concurrent = Array.from({ length: 3 }, () => service.runtime.refreshCatalog({ probe: false }))
  try {
    await arrived
  } finally {
    clearTimeout(deadline)
    onHeld = undefined
    releaseHold?.()
    releaseHold = undefined
    hold = undefined
    await Promise.allSettled(concurrent)
  }
  await Promise.all(concurrent)
  await check('并发刷新合并为一轮上游请求', async () => {
    assert.deepEqual(delta(beforeConcurrent, counts()), { scoped: 1, config: 1, loomy: 1 })
  })
  await check('无须重启即可替换旧动态模型', async () => {
    await assertViews({ active: 'new', absent: ['old'] })
  })
  await check('scoped 和 config 同 ID 时保留 config 的 agent 引用和 scoped 元数据', async () => {
    const id = 'workbuddy/hy-refresh-cross'
    const row = (await api('/v1/models')).data.find(model => model.id === id)
    assert.ok(row, `${id} 缺失于 /v1/models`)
    assert.equal(row.context_window, 64000)
    assert.ok((await smartRows()).some(model => model.id === id), `${id} 缺失于 smart 候选`)
  })
  await check('试用横幅与 data.models 同 ID 时仍展示试用模型', async () => {
    const id = 'workbuddy/hy-refresh-trial'
    assert.ok((await modelIds()).includes(id), `${id} 缺失于 /v1/models`)
    assert.ok((await smartRows()).some(model => model.id === id), `${id} 缺失于 smart 候选`)
  })

  for (const failedPhase of ['scoped-error', 'config-error']) {
    phase = failedPhase
    const before = counts()
    await service.runtime.refreshCatalog({ probe: false })
    await check(`${failedPhase} 时保留两个端点各自独有的模型`, async () => {
      assert.deepEqual(delta(before, counts()), { scoped: 1, config: 1, loomy: 1 })
      await assertViews({ active: 'new', absent: ['old'], special: true, crossContext: failedPhase === 'scoped-error' ? 32000 : 64000 })
    })
  }

  for (const failedPhase of ['error', 'empty']) {
    phase = failedPhase
    const before = counts()
    const { sources } = await service.runtime.refreshCatalog({ probe: false, report: true })
    await check(`${failedPhase} 响应保留上次成功目录且没有逐模型重试`, async () => {
      for (const provider of ['workbuddy', 'loomy']) {
        assert.equal(sources[provider].ok, false, '旧快照可用不能算作新目录拉取成功')
        assert.ok(sources[provider].count > 0)
      }
      assert.deepEqual(delta(before, counts()), { scoped: 1, config: 1, loomy: 1 })
      await assertViews({ active: 'new', absent: ['old'], special: true })
      assert.deepEqual(delta(before, counts()), { scoped: 1, config: 1, loomy: 1 })
    })
  }

  phase = 'recovered'
  const beforeRecovery = counts()
  const { sources: recovered } = await service.runtime.refreshCatalog({ probe: false, report: true })
  await check('下一次刷新从失败中恢复并移除旧动态模型', async () => {
    assert.ok(recovered.workbuddy.ok && recovered.loomy.ok)
    assert.deepEqual(delta(beforeRecovery, counts()), { scoped: 1, config: 1, loomy: 1 })
    await assertViews({ active: 'recovered', absent: ['old', 'new'] })
    const visible = await modelIds()
    const smart = await smartRows()
    for (const suffix of ['cross', 'trial', 'scoped-only', 'config-only']) {
      const removed = `workbuddy/hy-refresh-${suffix}`
      assert.equal(visible.includes(removed), false, `${removed} 已从两个接口移除`)
      assert.equal(smart.some(model => model.id === removed), false, `${removed} 不应留在 smart 候选`)
    }
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'channel-pack', 'state.json'), 'utf8'))
    assert.equal(state.disabledModels.workbuddy['hy-refresh-disabled'], true)
    assert.equal(state.disabledModels.loomy['loomy-refresh-disabled'], true)
  })

  await check('恢复后读取列表与本地重算仍不访问上游', async () => {
    const before = counts()
    await Promise.all(['workbuddy', 'loomy'].map(provider => rpc('model.list', { provider })))
    await service.channels.refresh()
    await smartRows()
    assert.deepEqual(counts(), before)
  })

  await check('启动与定时刷新各拉取一轮新目录且不会探测模型', async () => {
    await service.close()
    service = undefined
    phase = 'old'
    const nativeTimeout = globalThis.setTimeout
    let periodic
    let onScheduled
    globalThis.setTimeout = (callback, ms, ...args) => {
      const handle = nativeTimeout(callback, ms, ...args)
      if (ms === 15 * 60_000) {
        periodic = { callback, args, handle }
        onScheduled?.()
      }
      return handle
    }
    try {
      const beforeStartup = counts()
      const beforeProbe = inferenceCalls
      service = await startStandalone({ dataDir, port: 0, refresh: true, probe: true, logger: { warn() {}, info() {} } })
      await service.ready
      key = JSON.parse(fs.readFileSync(service.keyFile, 'utf8')).forwardKey
      assert.deepEqual(delta(beforeStartup, counts()), { scoped: 1, config: 1, loomy: 1 }, '启动不得重复拉取渠道')
      assert.equal(inferenceCalls, beforeProbe, '启动不得探测模型')
      await assertViews({ active: 'old' })
      assert.ok((await modelIds()).includes('mimo-v2.6-flash-free'), '替身必须提供可探测的匿名模型')
      assert.ok(periodic, '启动后应安排周期刷新')

      phase = 'new'
      const beforePeriod = counts()
      const scheduled = new Promise((resolve, reject) => {
        onScheduled = resolve
        deadline = nativeTimeout(() => reject(new Error('周期刷新未完成')), 5000)
      })
      const current = periodic
      clearTimeout(current.handle)
      current.callback(...current.args)
      try { await scheduled } finally { clearTimeout(deadline); onScheduled = undefined }
      assert.deepEqual(delta(beforePeriod, counts()), { scoped: 1, config: 1, loomy: 1 }, '周期刷新应各拉取一轮')
      assert.equal(inferenceCalls, beforeProbe, '周期刷新不得探测模型')
      await assertViews({ active: 'new', absent: ['old'], special: true })

      // 正向验证探测计数器能观察到真实请求，避免空目录造成误报。
      await service.runtime.refreshCatalog({ probe: true, force: true })
      assert.ok(inferenceCalls > beforeProbe, '显式探测必须能被替身观察到')
    } finally {
      globalThis.setTimeout = nativeTimeout
    }
  })
} finally {
  releaseHold?.()
  await service?.close()
  upstream.closeAllConnections()
  await new Promise(resolve => upstream.close(resolve))
  lane.fetch = undefined
  fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`\nstandalone-catalog-refresh: ${checks - failures}/${checks} checks passed`)
if (failures) process.exitCode = 1
