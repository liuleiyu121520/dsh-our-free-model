import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export async function verifyCodeArtsPartialCatalog() {
  const { CodeArtsAuth } = await import('../../vendor/channel-pack/src/service.ts')
  const { isCodeArtsBenefitModel, loadModelsCache, setBenefitMemoryCache, setMemoryCache } = await import('../../vendor/channel-pack/src/models.ts')
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-codearts-catalog-'))
  const previousCacheDir = process.env.DSH_CODEARTS_CACHE_DIR
  process.env.DSH_CODEARTS_CACHE_DIR = path.join(scratch, 'codearts-catalog-fixture')
  const fakeCredentials = new Map(['A', 'B'].map(id => [`REF_${id}`, { value: JSON.stringify({
    access_key_id: `fixture-${id}`, secret_access_key: 'fixture-secret', security_token: 'fixture-token', expires_at: '',
  }) }]))
  const context = { provide() {}, credentials: { resolve: async ref => fakeCredentials.get(ref) }, logger: { warn() {} } }
  let account = 'A'
  const pool = { listAccountsByProvider: () => [{ id: account, credentialRef: `REF_${account}` }] }
  let gateway = [['fixture-gateway-a', 'Gateway A'], ['fixture-shared', 'Gateway shared A'], ['deepseek-v4-flash-0731', 'dated']]
  let builtin = [['fixture-builtin-a', 'Builtin A'], ['fixture-shared', 'Builtin shared A']]
  let failGateway = false
  let failBuiltin = false
  let requests = 0
  let gate
  let entered
  let delayedGateway
  const modelEntries = rows => rows.map(([id, name]) => ({ model_id: id, model_name: name }))
  const fetcher = async input => {
    requests++
    entered?.()
    if (gate) await gate
    const isGateway = new URL(String(input)).pathname.endsWith('/gateway/config')
    const response = (isGateway ? failGateway : failBuiltin)
      ? new Response('{}', { status: 503 })
      : Response.json(isGateway ? { result: { models: modelEntries(gateway) } } : { builtinModels: modelEntries(builtin) })
    if (isGateway && delayedGateway) {
      const delayed = delayedGateway
      delayedGateway = undefined
      delayed.entered()
      await delayed.release
    }
    return response
  }
  let auth
  const ids = models => models.map(model => model.id)
  const name = (models, id) => models.find(model => model.id === id)?.name
  try {
    auth = new CodeArtsAuth(context, { fetcher })
    const initial = await auth.refreshModels(pool)
    assert.deepEqual(ids(initial), ['fixture-gateway-a', 'fixture-shared', 'deepseek-v4-flash', 'fixture-builtin-a'])
    assert.equal(name(initial, 'fixture-shared'), 'Gateway shared A')
    assert.equal(isCodeArtsBenefitModel('fixture-gateway-a'), true)
    assert.equal(isCodeArtsBenefitModel('deepseek-v4-flash'), false, '带日期后缀的 gateway ID 不得误标为 benefit')

    failGateway = true
    builtin = [['fixture-builtin-b', 'Builtin B'], ['fixture-shared', 'Builtin shared B']]
    const gatewayFailed = await auth.refreshModels(pool)
    assert.ok(ids(gatewayFailed).includes('fixture-gateway-a'), 'gateway 失败保留该源独有模型')
    assert.ok(ids(gatewayFailed).includes('fixture-builtin-b'))
    assert.ok(!ids(gatewayFailed).includes('fixture-builtin-a'), '成功源应立即替换旧模型')
    assert.equal(name(gatewayFailed, 'fixture-shared'), 'Builtin shared B', '同 ID 优先本轮成功源')
    assert.equal(isCodeArtsBenefitModel('fixture-gateway-a'), true, 'gateway 失败保留原 benefit 判定')

    failGateway = false
    failBuiltin = true
    gateway = [['fixture-gateway-b', 'Gateway B'], ['fixture-shared', 'Gateway shared B']]
    const builtinFailed = await auth.refreshModels(pool)
    assert.ok(ids(builtinFailed).includes('fixture-builtin-b'), 'builtin 失败保留该源独有模型')
    assert.ok(ids(builtinFailed).includes('fixture-gateway-b'))
    assert.ok(!ids(builtinFailed).includes('fixture-gateway-a'))
    assert.equal(name(builtinFailed, 'fixture-shared'), 'Gateway shared B')
    assert.equal(isCodeArtsBenefitModel('fixture-gateway-b'), true)
    assert.equal(isCodeArtsBenefitModel('fixture-gateway-a'), false, 'gateway 成功后更新 benefit 判定')

    failGateway = true
    assert.deepEqual(await auth.refreshModels(pool), [], '两端失败返回空，让适配器保留上次快照')
    assert.deepEqual(loadModelsCache(), builtinFailed, '两端失败不能覆盖磁盘目录')
    failGateway = false
    failBuiltin = false
    gateway = [['fixture-gateway-c', 'Gateway C']]
    builtin = [['fixture-builtin-c', 'Builtin C']]
    assert.deepEqual(ids(await auth.refreshModels(pool)), ['fixture-gateway-c', 'fixture-builtin-c'], '恢复后两个来源及时下架旧模型')

    gateway = []
    assert.deepEqual(ids(await auth.refreshModels(pool)).sort(), ['fixture-builtin-c', 'fixture-gateway-c'], '单源空响应保留该源快照')
    gateway = [['fixture-gateway-c', 'Gateway C']]
    builtin = []
    assert.deepEqual(ids(await auth.refreshModels(pool)).sort(), ['fixture-builtin-c', 'fixture-gateway-c'], '另一源空响应也保留快照')
    gateway = []
    assert.deepEqual(await auth.refreshModels(pool), [], '两端空响应由适配器保留完整快照')

    failGateway = true
    builtin = [['fixture-builtin-other', 'Other account']]
    account = 'B'
    const otherAccount = await auth.refreshModels(pool)
    assert.deepEqual(ids(otherAccount), ['fixture-builtin-other'], '账号切换时不能复用上一个账号的来源快照')

    failGateway = false
    gateway = [['fixture-gateway-b2', 'Gateway B2']]
    let release
    gate = new Promise(resolve => { release = resolve })
    let signalEntered
    const requestEntered = new Promise(resolve => { signalEntered = resolve })
    entered = signalEntered
    const before = requests
    const concurrent = [auth.refreshModels(pool), auth.refreshModels(pool)]
    let deadline
    try {
      await Promise.race([
        requestEntered,
        new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('CodeArts 替身请求未到达')), 5000) }),
      ])
      assert.equal(requests - before, 1, '同账号并发刷新共享同一次来源请求')
    } finally {
      clearTimeout(deadline)
      release()
      gate = undefined
      entered = undefined
      await Promise.allSettled(concurrent)
    }
    const [first, second] = await Promise.all(concurrent)
    assert.deepEqual(first, second)
    assert.equal(requests - before, 2, '同账号并发刷新仅请求两个端点各一次')

    let releaseOld, enteredOld
    const oldStarted = new Promise(resolve => { enteredOld = resolve })
    delayedGateway = { entered: enteredOld, release: new Promise(resolve => { releaseOld = resolve }) }
    account = 'A'
    gateway = [['fixture-gateway-stale', 'Stale account']]
    builtin = [['fixture-builtin-stale', 'Stale account']]
    const oldRefresh = auth.refreshModels(pool)
    let oldDeadline
    try {
      await Promise.race([
        oldStarted,
        new Promise((_, reject) => { oldDeadline = setTimeout(() => reject(new Error('旧账号目录请求未到达')), 5000) }),
      ])
      account = 'B'
      gateway = [['fixture-gateway-current', 'Current account']]
      builtin = [['fixture-builtin-current', 'Current account']]
      const current = await auth.refreshModels(pool)
      assert.deepEqual(ids(current), ['fixture-gateway-current', 'fixture-builtin-current'])
      assert.equal(isCodeArtsBenefitModel('fixture-gateway-current'), true)
    } finally {
      clearTimeout(oldDeadline)
      releaseOld()
      delayedGateway = undefined
      await Promise.allSettled([oldRefresh])
    }
    assert.deepEqual(await oldRefresh, [], '迟到的旧账号刷新不得覆盖当前目录')
    assert.equal(isCodeArtsBenefitModel('fixture-gateway-current'), true, '旧账号不得覆盖当前 benefit 判定')
    assert.equal(isCodeArtsBenefitModel('fixture-gateway-stale'), false, '旧账号 benefit 不得泄漏到当前账号')
    assert.deepEqual(ids(loadModelsCache()), ['fixture-gateway-current', 'fixture-builtin-current'])
    console.log('ok  source CodeArts: 分源容错、同账号缓存、benefit 与并发刷新')
  } finally {
    auth?.stop()
    setBenefitMemoryCache(undefined)
    setMemoryCache(undefined)
    if (previousCacheDir === undefined) delete process.env.DSH_CODEARTS_CACHE_DIR
    else process.env.DSH_CODEARTS_CACHE_DIR = previousCacheDir
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}
