import assert from 'node:assert/strict'
import fs from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { build } from 'esbuild'

/**
 * S12-A（A4/FR-13.4）：「模型与开关」页删除后，渠道模型启停的唯一入口迁到
 * 「智能调度」页的候选行内开关。S16（FR-16.1/16.2，R15）修剪 S12 偏差 7：
 * 候选默认过滤已停用条目，启停入口收敛为「显示已停用模型」开关视图内的
 * 「启用」单向动作。本套件执行 smart.tsx 实际的启停操作函数，模拟 Host
 * 返回与状态更新，不复制业务逻辑：
 *  - 成功路径：RPC 收到 (provider, model, disabled)，成功后重读调度状态；
 *  - 失败路径：错误单独提示、不残留 busy 行；
 *  - 并发护栏：已有启停在途时忽略后续点击。
 *  - 自动刷新：轮询更新、保留草稿和错误、切页与操作期间的过期结果隔离。
 * 另以源面断言钉住开关语义（默认不含、开启可见、仅启用动作）与池状态区移除。
 */
const source = fs.readFileSync(new URL('../packages/standalone/frontend/smart.tsx', import.meta.url), 'utf8')
const start = source.indexOf('  const toggleDisabled = async')
const end = source.indexOf('  const save = async', start)
assert.ok(start >= 0 && end > start, '启停操作函数必须可定位（toggleDisabled … save）')
const operationSource = stripTypeScriptTypes(source.slice(start, end))
const candidate = { id: 'cline/cline-free/mimo', provider: 'cline', model: 'cline-free/mimo', disabled: false }

// —— FR-16.1/16.2 开关语义（源面）：默认过滤 + 开关恢复路径 + 仅启用单向 ——
assert.match(source, /showDisabled \|\| row\.disabled !== true/, '候选过滤链必须默认排除已停用条目（开关开启才放行）')
assert.match(source, /显示已停用模型/, '候选区顶部必须有「显示已停用模型」开关')
assert.match(source, /showDisabled && candidate\.disabled/, '「已停用」tag 与启用按钮只能出现在开关视图内')
assert.match(source, /aria-label=\{`启用 \$\{candidate\.id\}`\}/, '开关视图内的行内动作必须收敛为「启用」')
assert.doesNotMatch(source, /停用（从候选与调度中移除）/, 'S12 偏差 7 的常显停用动作必须修剪')
assert.doesNotMatch(source, /停用条目可在此重新启用/, 'S12 偏差 7 的区头文案必须修剪')
// —— FR-16.3 池状态区内联化：独立区块（DOM 与视觉）整体移除 ——
assert.doesNotMatch(source, /<h2>池状态<\/h2>/, '独立「池状态」区块必须移除（内联进池行）')
assert.doesNotMatch(source, /smart-status-card|smart-status-list|smart-status-row/, '池状态区块的 DOM 钩子必须清零')
assert.match(source, /已消耗 \{accounts\.total - accounts\.available\}\/\{accounts\.total\}（账号）/, '池行必须内联「已消耗 M/N（账号）」')
assert.match(source, /最早解禁 \$\{fmtClock\(accounts\.earliestResetAtMs\)\}/, 'M=N 行必须内联「最早解禁 HH:mm」')

function operation(host) {
  const state = { busy: undefined, error: '' }
  const context = {
    host, state, Error,
    busyCandidate: undefined,
    refreshState: { deferred: undefined },
    beginMutation: () => {},
    endMutation: async () => {
      if (context.refreshState.deferred !== undefined) await context.load()
    },
    setBusyCandidate: value => { state.busy = value; context.busyCandidate = value },
    setError: value => { state.error = value },
    load: async () => { state.reloaded = true },
  }
  context.setDisabledCalls = []
  const toggleDisabled = vm.runInNewContext(operationSource + '\ntoggleDisabled', context)
  return { toggleDisabled, state, context }
}

/** 在内存中运行实际组件，让定时器和管理请求按测试需要完成或延迟。 */
async function verifyRefreshBehavior() {
  const slots = []
  const effects = []
  let cursor = 0
  let needsRender = false
  let currentActive = true
  let tree
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
  const slot = init => {
    const index = cursor++
    return slots[index] ??= init()
  }
  const hooks = {
    useState(initial) {
      const state = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      return [state.value, value => {
        state.value = typeof value === 'function' ? value(state.value) : value
        needsRender = true
      }]
    },
    useRef(initial) { return slot(() => ({ current: initial })) },
    useMemo(callback, deps) {
      const state = slot(() => ({ deps: undefined, value: undefined }))
      if (!sameDeps(state.deps, deps)) { state.value = callback(); state.deps = deps }
      return state.value
    },
    useCallback(callback, deps) {
      const state = slot(() => ({ deps: undefined, value: undefined }))
      if (!sameDeps(state.deps, deps)) { state.value = callback; state.deps = deps }
      return state.value
    },
    useEffect(callback, deps) {
      const state = slot(() => ({ deps: undefined, cleanup: undefined }))
      if (!sameDeps(state.deps, deps)) effects.push(() => {
        state.cleanup?.()
        state.cleanup = callback()
        state.deps = deps
      })
    },
  }
  const fakeImports = {
    name: 'smart-test-imports',
    setup(builder) {
      builder.onResolve({ filter: /^(react|react\/jsx-runtime|lucide-react)$/ }, args => ({ path: args.path, namespace: 'smart-test' }))
      builder.onResolve({ filter: /components\/ui$/ }, () => ({ path: 'ui', namespace: 'smart-test' }))
      builder.onResolve({ filter: /\.css$/ }, () => ({ path: 'css', namespace: 'smart-test' }))
      builder.onLoad({ filter: /.*/, namespace: 'smart-test' }, args => {
        if (args.path === 'react') return { contents: 'export const { useCallback, useEffect, useMemo, useRef, useState } = globalThis.__standaloneSmartTestHooks' }
        if (args.path === 'react/jsx-runtime') return { contents: "export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx; export const Fragment = 'fragment'" }
        if (args.path === 'lucide-react') return { contents: ['ArrowDown', 'ArrowUp', 'CircleSlash', 'GripVertical', 'ListPlus', 'RefreshCw', 'Search', 'Sparkles', 'Trash2', 'X'].map(name => `export function ${name}() {}`).join('\n') }
        if (args.path === 'ui') return { contents: 'export function Button() {} export function Card() {} export function Switch() {}' }
        return { contents: '' }
      })
    },
  }
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../packages/standalone/frontend/smart.tsx', import.meta.url))],
    bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic', plugins: [fakeImports],
  })
  const savedGlobals = Object.fromEntries(['window', 'document', '__standaloneSmartTestHooks']
    .map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
  const intervals = new Map()
  let nextTimer = 0
  const requests = []
  const deferred = () => {
    let resolve, reject
    const promise = new Promise((ok, fail) => { resolve = ok; reject = fail })
    return { promise, resolve, reject }
  }
  const host = {
    smartState() { const request = deferred(); requests.push(request); return request.promise },
    saveSmartPool() { host.saving = deferred(); return host.saving.promise },
    setModelDisabled() { host.toggle = deferred(); return host.toggle.promise },
  }
  const row = (model, disabled = false) => ({
    id: `workbuddy/${model}`, provider: 'workbuddy', model, name: model, disabled, dead: false,
    accounts: { total: 1, available: 1 },
  })
  const snapshot = (rows, pool = []) => ({ pool, hit: null, statuses: [], candidates: rows })
  const find = predicate => {
    const walk = node => {
      if (Array.isArray(node)) {
        for (const child of node) { const found = walk(child); if (found) return found }
        return undefined
      }
      if (!node || typeof node !== 'object') return undefined
      return predicate(node) ? node : walk(node.props?.children)
    }
    return walk(tree)
  }
  const candidateNames = () => {
    const names = []
    const visit = node => {
      if (Array.isArray(node)) { node.forEach(visit); return }
      if (!node || typeof node !== 'object') return
      if (node.type?.name === 'CandidateRow') names.push(node.props.candidate.model)
      visit(node.props?.children)
    }
    visit(tree)
    return names
  }
  try {
    globalThis.__standaloneSmartTestHooks = hooks
    globalThis.document = { hidden: false }
    globalThis.window = {
      setInterval(callback, delay) {
        assert.equal(delay, 30_000, '智能调度应每 30 秒读取快照')
        const id = ++nextTimer
        intervals.set(id, callback)
        return id
      },
      clearInterval(id) { intervals.delete(id) },
      setTimeout() { return ++nextTimer },
      clearTimeout() {},
    }
    const { Smart } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`)
    const render = (active = currentActive) => {
      currentActive = active
      cursor = 0
      needsRender = false
      tree = Smart({ host, active, summary: {}, stats: {} })
      for (const effect of effects.splice(0)) effect()
    }
    const settle = async () => {
      for (let index = 0; index < 8; index++) await Promise.resolve()
      if (needsRender) render()
    }
    const tick = () => {
      assert.equal(intervals.size, 1, '活动页面应有且仅有一个轮询定时器')
      ;[...intervals.values()][0]()
    }

    render()
    assert.equal(requests.length, 1, '进入页面立即读取')
    requests.shift().resolve(snapshot([row('old')]))
    await settle()
    find(node => node.type?.name === 'CandidateRow').props.onAdd('workbuddy/old')
    await settle()
    tick()
    tick()
    assert.equal(requests.length, 1, '同一轮读取未完成时不重复请求')
    requests.shift().resolve(snapshot([row('new')]))
    await settle()
    assert.deepEqual(candidateNames(), ['new'], '轮询后显示新的候选模型')
    assert.ok(find(node => node.type?.name === 'PoolRow' && node.props.modelId === 'workbuddy/old'), '轮询不能覆盖未保存草稿')

    tick()
    const beforeLeaving = requests.shift()
    render(false)
    assert.equal(intervals.size, 0, '切页停止轮询')
    render(true)
    assert.equal(requests.length, 1, '返回页面立即读取')
    requests.shift().resolve(snapshot([row('fresh')]))
    await settle()
    tick()
    assert.equal(requests.length, 1, '切页前的旧请求不得阻止后续轮询')
    requests.shift().resolve(snapshot([row('fresh')]))
    await settle()
    beforeLeaving.resolve(snapshot([row('stale')]))
    await settle()
    assert.deepEqual(candidateNames(), ['fresh'], '切页前的旧读取不得覆盖新结果')

    tick()
    const beforeSave = requests.shift()
    find(node => node.props?.className === 'smart-save-btn').props.onClick()
    tick()
    assert.equal(requests.length, 0, '保存期间不发后台读取')
    host.saving.resolve(snapshot([row('disabled', true)], ['workbuddy/old']))
    await settle()
    assert.equal(requests.length, 1, '保存完成后补读被延迟的后台刷新')
    requests.shift().resolve(snapshot([row('disabled', true)], ['workbuddy/old']))
    await settle()
    beforeSave.resolve(snapshot([row('before-save')]))
    await settle()
    find(node => node.props?.['aria-label'] === '显示已停用模型').props.onCheckedChange(true)
    await settle()
    assert.deepEqual(candidateNames(), ['disabled'], '保存前的旧读取不得覆盖保存后的结果')

    tick()
    const beforeEnable = requests.shift()
    const disabled = find(node => node.type?.name === 'CandidateRow')
    disabled.props.onToggleDisabled(disabled.props.candidate, false)
    tick()
    assert.equal(requests.length, 0, '启停期间不发后台读取')
    host.toggle.resolve()
    await settle()
    assert.equal(requests.length, 1, '启停完成后补读最新状态')
    requests.shift().resolve(snapshot([row('enabled')], ['workbuddy/old']))
    await settle()
    beforeEnable.resolve(snapshot([row('before-enable')]))
    await settle()
    assert.deepEqual(candidateNames(), ['enabled'], '启停前的旧读取不得覆盖新结果')

    tick()
    requests.shift().resolve(snapshot([row('disabled', true)], ['workbuddy/old']))
    await settle()
    const failed = find(node => node.type?.name === 'CandidateRow')
    failed.props.onToggleDisabled(failed.props.candidate, false)
    host.toggle.reject(new Error('渠道暂时不可用'))
    await settle()
    assert.ok(find(node => node.props?.role === 'alert'), '启停失败必须显示错误')
    tick()
    requests.shift().resolve(snapshot([row('disabled', true)], ['workbuddy/old']))
    await settle()
    assert.ok(find(node => node.props?.role === 'alert'), '后台刷新不得清除用户操作错误')
    document.hidden = true
    tick()
    assert.equal(requests.length, 0, '标签页隐藏时不轮询')
    render(false)
    assert.equal(intervals.size, 0)
  } finally {
    for (const [name, descriptor] of Object.entries(savedGlobals)) {
      if (descriptor === undefined) delete globalThis[name]
      else Object.defineProperty(globalThis, name, descriptor)
    }
  }
}

export async function verifyModelOperation() {
  const succeeded = operation({
    setModelDisabled: async (provider, modelId, disabled) => {
      assert.equal(provider, 'cline')
      assert.equal(modelId, 'cline-free/mimo')
      assert.equal(disabled, true, '停用动作必须把 disabled 置 true（RPC payload {provider, modelId, disabled}）')
    },
  })
  await succeeded.toggleDisabled(candidate, true)
  assert.equal(succeeded.state.busy, undefined, '完成后必须清掉行级 busy')
  assert.equal(succeeded.state.error, '', '成功不得报错')
  assert.equal(succeeded.state.reloaded, true, '启停成功后必须重读调度状态（候选联动）')

  const enableBack = operation({
    setModelDisabled: async (provider, modelId, disabled) => {
      assert.equal(disabled, false, '启用动作必须把 disabled 置 false')
    },
  })
  await enableBack.toggleDisabled({ ...candidate, disabled: true }, false)
  assert.equal(enableBack.state.error, '')

  const failed = operation({
    setModelDisabled: async () => { throw new Error('渠道暂时不可用') },
  })
  await failed.toggleDisabled(candidate, true)
  assert.match(failed.state.error, /渠道暂时不可用/, 'RPC 失败必须单独提示')
  assert.equal(failed.state.busy, undefined, '失败也必须释放行级 busy')
  assert.equal(failed.state.reloaded, undefined, '失败后不得假装刷新成功')

  let inFlightCalls = 0
  const inFlight = operation({
    setModelDisabled: () => { inFlightCalls++; return new Promise(() => {}) },
  })
  const first = inFlight.toggleDisabled(candidate, true)
  assert.equal(inFlight.state.busy, candidate.id, '启停在途时该行必须标记 busy')
  await inFlight.toggleDisabled({ id: 'loomy/other', provider: 'loomy', model: 'other', disabled: false }, true)
  assert.equal(inFlightCalls, 1, '在途时忽略后续点击（不产生第二个 RPC）')
  assert.equal(inFlight.state.busy, candidate.id)
  void first

  await verifyRefreshBehavior()
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await verifyModelOperation()
  console.log('standalone-model-operation: 行内启停、自动刷新、草稿与过期请求保护、开关和池状态语义通过')
}
