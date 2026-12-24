/** Offline regression for account-channel catalog refresh and last-good snapshots. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { verifyCodeArtsPartialCatalog } from './lib/codearts-catalog-fixture.mjs'

// Load the actual TypeScript sources without producing a bundle or writing files.
// The project uses the same source hook in channel-pack-test.mjs.
const ts = (await import('typescript')).default
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const undiciStubFile = new URL('./lib/undici-stub.mjs', import.meta.url).href
const undiciStub = `data:text/javascript,${encodeURIComponent(`
  export * from ${JSON.stringify(undiciStubFile)}
  export class Dispatcher1Wrapper {}
  export const fetch = (...args) => globalThis.fetch(...args)
`)}`
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(sourceRoot)) {
      if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
      if (specifier === 'undici') return { url: undiciStub, shortCircuit: true }
      if (specifier.startsWith('.') && specifier.endsWith('.js')) {
        const target = new URL(specifier.slice(0, -3) + '.ts', context.parentURL)
        if (fs.existsSync(target)) return { url: target.href, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      return {
        format: 'module',
        source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
          fileName: fileURLToPath(url),
        }).outputText,
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const originalFetch = globalThis.fetch
let unexpectedNetworkCalls = 0
globalThis.fetch = async () => {
  unexpectedNetworkCalls++
  throw new Error('Unexpected network request in offline catalog test')
}

const delay = () => new Promise(resolve => setImmediate(resolve))
const has = (models, id) => models.some(model => model.id === id)
const fixture = id => ({
  id, name: id, agentReferenced: true, isFree: false,
  contextWindow: 54321, supportsImage: true, supportsImages: true, multimodal: true,
})
const disabledId = 'fixture-disabled'

try {
  const [codearts, buddy, product, lobsterai, trae, cline, loomy, raccoon, minimax, zcode] = await Promise.all([
    import('../vendor/channel-pack/src/llm-adapter.ts'),
    import('../vendor/channel-pack/src/buddy-adapter.ts'),
    import('../vendor/channel-pack/src/product.ts'),
    import('../vendor/channel-pack/src/lobsterai-adapter.ts'),
    import('../vendor/channel-pack/src/trae-adapter.ts'),
    import('../vendor/channel-pack/src/cline-adapter.ts'),
    import('../vendor/channel-pack/src/loomy-adapter.ts'),
    import('../vendor/channel-pack/src/raccoon-adapter.ts'),
    import('../vendor/channel-pack/src/minimax-adapter.ts'),
    import('../vendor/channel-pack/src/zcode-adapter.ts'),
  ])
  const cases = [
    { provider: 'codearts', Adapter: codearts.CodeArtsAdapter },
    { provider: 'buddy', Adapter: buddy.BuddyAdapter, product: product.CODEBUDDY },
    { provider: 'workbuddy', Adapter: buddy.BuddyAdapter, product: product.WORKBUDDY },
    { provider: 'lobsterai', Adapter: lobsterai.LobsteraiAdapter },
    { provider: 'trae', Adapter: trae.TraeAdapter },
    { provider: 'cline', Adapter: cline.ClineAdapter, cline: true },
    { provider: 'loomy', Adapter: loomy.LoomyAdapter },
    { provider: 'raccoon', Adapter: raccoon.RaccoonAdapter },
    { provider: 'minimax', Adapter: minimax.MinimaxAdapter },
    { provider: 'zcode', Adapter: zcode.ZcodeAdapter },
  ]

  for (const { provider, Adapter, product: productConfig, cline: isCline } of cases) {
    const state = { calls: 0, mode: 'ok', id: 'fixture-old', pending: undefined }
    const fetchModels = async () => {
      state.calls++
      if (state.pending) await state.pending
      if (state.mode === 'error') throw new Error('fixture network failure')
      if (state.mode === 'empty') return []
      return [fixture(state.id), fixture(disabledId)]
    }
    const accountPool = {
      hasLoggedInAccount: async () => true,
      disabledModelsFor: () => new Set([disabledId]),
    }
    const options = {
      credentialRef: 'fixture-only',
      resolveCredential: async () => undefined,
      refresh: async () => {},
      isReady: async () => true,
      accountPool,
      fetchImpl: globalThis.fetch,
      ...(productConfig ? { product: productConfig } : {}),
      ...(isCline
        ? { loadModels: async () => ({ models: await fetchModels(), warnings: [] }), loadModelsDev: async () => new Map() }
        : { fetchRemoteModels: fetchModels }),
    }
    const adapter = new Adapter(options)
    const read = refresh => adapter.listModels(provider, refresh ? { refreshRemote: true } : {})

    const first = await read(false)
    assert.ok(has(first, 'fixture-old'), `${provider}: first remote catalog`)
    assert.ok(!has(first, disabledId), `${provider}: disabled model remains hidden`)
    assert.ok(has(adapter.listAllModels(), disabledId), `${provider}: settings can still show disabled models`)
    assert.equal(state.calls, 1, `${provider}: initial fetch`)

    state.id = 'fixture-new'
    const cached = await read(false)
    assert.ok(has(cached, 'fixture-old') && !has(cached, 'fixture-new'), `${provider}: ordinary reads use cached catalog`)
    assert.equal(state.calls, 1, `${provider}: ordinary reads do not fetch`)

    let release
    state.pending = new Promise(resolve => { release = resolve })
    const firstRefresh = read(true)
    const secondRefresh = read(true)
    await delay()
    assert.equal(state.calls, 2, `${provider}: concurrent refreshes share one fetch`)
    const duringRefresh = await read(false)
    assert.ok(has(duringRefresh, 'fixture-old'), `${provider}: old snapshot stays visible during refresh`)
    release()
    const [updated, alsoUpdated] = await Promise.all([firstRefresh, secondRefresh])
    state.pending = undefined
    for (const rows of [updated, alsoUpdated]) {
      assert.ok(has(rows, 'fixture-new') && !has(rows, 'fixture-old'), `${provider}: refresh installs new catalog`)
      assert.ok(!has(rows, disabledId), `${provider}: refresh respects disabled models`)
    }
    if (['buddy', 'workbuddy', 'lobsterai', 'trae'].includes(provider)) {
      const resolved = await adapter.resolveModel(provider, 'fixture-new')
      assert.equal(resolved.context?.contextWindow, 54321, `${provider}: refresh also updates metadata cache`)
      assert.deepEqual(resolved.inputModalities, ['text', 'image'], `${provider}: refreshed image capability is usable`)
    }

    state.mode = 'error'
    // Cline logs fetch errors itself; capture only this expected fixture warning.
    const originalWarn = console.warn
    const warnings = []
    if (isCline) console.warn = (...args) => warnings.push(args.join(' '))
    let afterError
    try { afterError = await read(true) } finally { console.warn = originalWarn }
    assert.ok(has(afterError, 'fixture-new'), `${provider}: network failure keeps last good snapshot`)
    assert.equal(state.calls, 3, `${provider}: forced refresh attempts after success`)
    if (isCline) assert.ok(warnings.some(message => message.includes('fixture network failure')))

    state.mode = 'empty'
    const afterEmpty = await read(true)
    assert.ok(has(afterEmpty, 'fixture-new'), `${provider}: empty result keeps last good snapshot`)
    assert.equal(state.calls, 4, `${provider}: forced refresh bypasses failure cooldown`)

    state.mode = 'ok'
    state.id = 'fixture-recovered'
    const recovered = await read(true)
    assert.ok(has(recovered, 'fixture-recovered') && !has(recovered, 'fixture-new'), `${provider}: successful retry replaces snapshot`)
    assert.equal(state.calls, 5, `${provider}: recovery fetches again`)
    await read(false)
    assert.equal(state.calls, 5, `${provider}: normal reads reuse recovered snapshot`)

    // A failed first read uses the fallback without turning it into a permanent cache.
    state.mode = 'empty'
    state.id = 'fixture-cold-recovery'
    const coldAdapter = new Adapter(options)
    const fallback = await coldAdapter.listModels(provider)
    assert.ok(!has(fallback, state.id), `${provider}: initial empty result uses fallback`)
    await coldAdapter.listModels(provider)
    assert.equal(state.calls, 6, `${provider}: ordinary cold reads observe failure cooldown`)
    state.mode = 'ok'
    const coldRecovered = await coldAdapter.listModels(provider, { refreshRemote: true })
    assert.ok(has(coldRecovered, state.id), `${provider}: forced refresh recovers from initial failure`)
    assert.equal(state.calls, 7, `${provider}: forced cold recovery bypasses cooldown`)
    console.log(`ok  ${provider} catalog refresh, failure retention and recovery`)
  }
  await verifyCodeArtsPartialCatalog()

  // Exercise Cline's real two-source loader with HTTP response fixtures.
  const clineState = {
    credentialAccount: 'account-a',
    poolAccount: 'pool-a',
    recommended: { free: [{ id: 'fixture-rec-free', name: 'Free model' }], recommended: [], clinePass: [] },
    modelIds: ['fixture-model-a'],
  }
  const clineFetch = async input => {
    const pathname = new URL(String(input)).pathname
    if (pathname.endsWith('/recommended-models')) {
      return clineState.recommended === null
        ? new Response('', { status: 503 })
        : Response.json(clineState.recommended)
    }
    if (pathname.endsWith('/models')) {
      return clineState.modelIds === null
        ? new Response('', { status: 503 })
        : Response.json({ data: clineState.modelIds.map(id => ({ id })) })
    }
    throw new Error(`Unexpected fixture URL: ${pathname}`)
  }
  const partialAdapter = new cline.ClineAdapter({
    credentialRef: 'fixture-only',
    resolveCredential: async () => ({
      access_token: 'workos:fixture-only',
      ...(clineState.credentialAccount ? { account_id: clineState.credentialAccount } : {}),
    }),
    currentAccountId: () => clineState.poolAccount,
    refresh: async () => {},
    fetchImpl: clineFetch,
    loadModelsDev: async () => new Map(),
  })
  const clineWarnings = []
  const refreshCline = async () => {
    const originalWarn = console.warn
    console.warn = (...args) => clineWarnings.push(args.join(' ')) // Expected 503 responses are test inputs.
    try { return await partialAdapter.listModels('cline', { refreshRemote: true }) }
    finally { console.warn = originalWarn }
  }

  const initialCline = await partialAdapter.listModels('cline')
  assert.ok(has(initialCline, 'fixture-rec-free') && has(initialCline, 'fixture-model-a'))
  assert.match(initialCline.find(model => model.id === 'fixture-rec-free').name, /免费/)

  clineState.recommended = null
  clineState.modelIds = ['fixture-model-a2']
  const recommendedFailure = await refreshCline()
  assert.ok(has(recommendedFailure, 'fixture-rec-free'), 'Cline: retain same-account recommendation on failure')
  assert.ok(has(recommendedFailure, 'fixture-model-a2') && !has(recommendedFailure, 'fixture-model-a'))

  clineState.recommended = {
    free: [], recommended: [{ id: 'fixture-rec-free', name: 'No longer free' }, { id: 'fixture-rec-new' }], clinePass: [],
  }
  clineState.modelIds = null
  const modelsFailure = await refreshCline()
  assert.ok(has(modelsFailure, 'fixture-model-a2'), 'Cline: retain same-account models on failure')
  assert.ok(has(modelsFailure, 'fixture-rec-new'), 'Cline: install the new recommendation')
  assert.doesNotMatch(modelsFailure.find(model => model.id === 'fixture-rec-free').name, /免费/,
    'Cline: empty freeIds replaces the old free list when entries are present')

  clineState.recommended = null
  clineWarnings.length = 0
  assert.deepEqual(await refreshCline(), modelsFailure, 'Cline: both sources failing keeps the whole snapshot')
  assert.equal(clineWarnings.length, 2, 'Cline: both source failures remain visible in the log')

  clineState.credentialAccount = 'account-b'
  clineState.poolAccount = 'pool-b'
  clineState.recommended = { free: [], recommended: [{ id: 'fixture-rec-b' }], clinePass: [] }
  const accountB = await refreshCline()
  assert.ok(has(accountB, 'fixture-rec-b'))
  assert.ok(!has(accountB, 'fixture-model-a2') && !has(accountB, 'fixture-rec-new'),
    'Cline: a new account must not reuse the previous account sources')

  clineState.recommended = null
  clineState.modelIds = ['fixture-model-b']
  const accountBPartial = await refreshCline()
  assert.ok(has(accountBPartial, 'fixture-rec-b') && has(accountBPartial, 'fixture-model-b'),
    'Cline: partial results can reuse a snapshot from the new account')

  clineState.credentialAccount = undefined
  clineState.poolAccount = undefined
  clineState.recommended = { free: [], recommended: [{ id: 'fixture-rec-unknown' }], clinePass: [] }
  clineState.modelIds = ['fixture-model-unknown']
  await refreshCline()
  clineState.recommended = null
  clineState.modelIds = ['fixture-model-unknown2']
  const unknownAccount = await refreshCline()
  assert.ok(!has(unknownAccount, 'fixture-rec-unknown') && has(unknownAccount, 'fixture-model-unknown2'),
    'Cline: unknown account identity does not reuse a source snapshot')

  clineState.poolAccount = 'pool-only'
  clineState.recommended = { free: [], recommended: [{ id: 'fixture-rec-pool' }], clinePass: [] }
  clineState.modelIds = ['fixture-model-pool']
  await refreshCline()
  clineState.recommended = null
  clineState.modelIds = ['fixture-model-pool2']
  const poolAccount = await refreshCline()
  assert.ok(has(poolAccount, 'fixture-rec-pool') && has(poolAccount, 'fixture-model-pool2'),
    'Cline: account pool ID can identify a same-account source snapshot')
  console.log('ok  cline partial source failures and account isolation')

  assert.equal(unexpectedNetworkCalls, 0, 'the regression test must stay offline')
} finally {
  globalThis.fetch = originalFetch
  hooks.deregister()
}
