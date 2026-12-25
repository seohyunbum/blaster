import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { PNG } from 'pngjs'
import { PERFORMANCE_BUDGETS } from '../src/game/budgets.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const port = 4175
const url = `http://127.0.0.1:${port}`
const viteBin = join(root, 'node_modules', 'vite', 'bin', 'vite.js')
const serverLog = []

const server = spawn(
  process.execPath,
  [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
  { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
)
server.stdout.on('data', (chunk) => serverLog.push(String(chunk)))
server.stderr.on('data', (chunk) => serverLog.push(String(chunk)))

let browser
try {
  await waitForServer(url, server)
  browser = await chromium.launch({
    headless: true,
    ...(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {}),
  })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const browserErrors = []
  page.on('pageerror', (error) => browserErrors.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') {
      const location = message.location().url
      browserErrors.push(`console: ${message.text()}${location ? ` (${location})` : ''}`)
    }
  })

  await page.goto(url, { waitUntil: 'networkidle' })
  await page.waitForFunction(() => Boolean(window.__blasterLab))
  await page.evaluate(() => window.__blasterLab?.step(3))

  assert.equal(await page.title(), '블래스터 공방')
  assert.match(await page.locator('#build-badge').innerText(), /버전 \d+/)
  await assertRenderedCanvas(page)
  const finishDelta = await assertFinishDifference(page)

  const workshop = await page.evaluate(() => ({
    info: window.__blasterLab?.rendererInfo(),
    state: window.__blasterLab?.state(),
  }))
  assert.ok(workshop.info)
  assert.ok(workshop.state)
  assert.equal(workshop.state.station, 'workshop')
  assert.equal(workshop.state.editVisible, true)
  assert.ok(
    workshop.info.calls <= PERFORMANCE_BUDGETS.maxSceneDrawCalls,
    `workshop draw calls ${workshop.info.calls} > ${PERFORMANCE_BUDGETS.maxSceneDrawCalls}`,
  )
  assert.ok(
    workshop.info.visibleMeshes <= PERFORMANCE_BUDGETS.maxVisibleMeshes,
    `workshop visible meshes ${workshop.info.visibleMeshes} > ${PERFORMANCE_BUDGETS.maxVisibleMeshes}`,
  )

  const baselineGeometries = workshop.info.geometries
  for (let i = 0; i < 12; i++) {
    await page.evaluate((t) => {
      window.__blasterLab?.setMorph('body', 'bodyLength', t)
      window.__blasterLab?.step(1)
    }, i % 2)
  }
  const rebuilt = await page.evaluate(() => window.__blasterLab?.rendererInfo())
  assert.ok(rebuilt)
  assert.ok(
    rebuilt.geometries <= baselineGeometries + 2,
    `geometry leak: ${baselineGeometries} -> ${rebuilt.geometries}`,
  )

  const range = await page.evaluate(() => {
    window.__blasterLab?.setStation('range')
    const step = window.__blasterLab?.step(12)
    return { step, state: window.__blasterLab?.state(), info: window.__blasterLab?.rendererInfo() }
  })
  assert.ok(range.step)
  assert.ok(range.state)
  assert.ok(range.info)
  assert.equal(range.state.station, 'range')
  assert.equal(range.state.rangeVisible, true)
  assert.equal(range.state.vmVisible, true)
  assert.ok(
    range.info.calls <= PERFORMANCE_BUDGETS.maxSceneDrawCalls,
    `range draw calls ${range.info.calls} > ${PERFORMANCE_BUDGETS.maxSceneDrawCalls}`,
  )
  assert.ok(
    range.info.visibleMeshes <= PERFORMANCE_BUDGETS.maxVisibleMeshes,
    `range visible meshes ${range.info.visibleMeshes} > ${PERFORMANCE_BUDGETS.maxVisibleMeshes}`,
  )
  assert.ok(
    range.step.averageFrameMs <= PERFORMANCE_BUDGETS.maxAverageFrameMs,
    `range average frame ${range.step.averageFrameMs}ms > ${PERFORMANCE_BUDGETS.maxAverageFrameMs}ms`,
  )

  await page.evaluate(() => window.__blasterLab?.setStation('pvp'))
  await page.locator('.pvp-lobby').waitFor({ state: 'visible' })
  const ownedCount = await page.locator('.pvp-loadout-card').count()
  assert.equal(
    ownedCount,
    await page.evaluate(() => window.__blasterLab?.save.blasters.length),
    'PVP 로비가 보관함 블래스터만 표시해야 함',
  )
  await page.locator('.pvp-start').first().click()
  const pvp = await page.evaluate(() => {
    const step = window.__blasterLab?.step(12)
    return {
      step,
      pvp: window.__blasterLab?.pvpState(),
      state: window.__blasterLab?.state(),
      info: window.__blasterLab?.rendererInfo(),
    }
  })
  assert.ok(pvp.step)
  assert.ok(pvp.pvp)
  assert.ok(pvp.state)
  assert.ok(pvp.info)
  assert.equal(pvp.state.station, 'pvp')
  assert.equal(pvp.state.pvpVisible, true)
  assert.equal(pvp.pvp.phase, 'playing')
  assert.equal(pvp.pvp.playerHealth, 10)
  // 아레나 FPS: rivalHealth 는 살아있는 적 드론 수(1대1 체력 아님). 여러 적이 로밍한다.
  assert.ok(pvp.pvp.rivalHealth >= 1, `아레나에 적 드론이 있어야 함: ${pvp.pvp.rivalHealth}`)
  assert.ok(
    pvp.info.calls <= PERFORMANCE_BUDGETS.maxSceneDrawCalls,
    `pvp draw calls ${pvp.info.calls} > ${PERFORMANCE_BUDGETS.maxSceneDrawCalls}`,
  )
  assert.ok(
    pvp.info.visibleMeshes <= PERFORMANCE_BUDGETS.maxVisibleMeshes,
    `pvp visible meshes ${pvp.info.visibleMeshes} > ${PERFORMANCE_BUDGETS.maxVisibleMeshes}`,
  )
  assert.ok(
    pvp.step.averageFrameMs <= PERFORMANCE_BUDGETS.maxAverageFrameMs,
    `pvp average frame ${pvp.step.averageFrameMs}ms > ${PERFORMANCE_BUDGETS.maxAverageFrameMs}ms`,
  )

  const phones = await assertPhoneLayouts(browser, browserErrors)

  assert.deepEqual(browserErrors, [])
  console.log(
    `browser smoke ok: workshop ${workshop.info.calls} calls/${workshop.info.visibleMeshes} meshes, range ${range.info.calls} calls/${range.info.visibleMeshes} meshes/${range.step.averageFrameMs.toFixed(2)}ms, pvp ${pvp.info.calls} calls/${pvp.info.visibleMeshes} meshes/${pvp.step.averageFrameMs.toFixed(2)}ms, geometries ${baselineGeometries}->${rebuilt.geometries}, finish delta ${(finishDelta * 100).toFixed(2)}%, phone ${phones}`,
  )
} finally {
  await browser?.close()
  server.kill()
}

// 폰(손가락) 화면: 탭·부품·회전 버튼이 화면 안에 손가락 크기로 있고, 안내 글과 버전 표시가 버튼을 가리지 않는가
async function assertPhoneLayouts(browser, errors) {
  const sizes = [[360, 596], [412, 760], [732, 340], [860, 400]]
  for (const [width, height] of sizes) {
    const context = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true })
    const page = await context.newPage()
    page.on('pageerror', (error) => errors.push(`phone ${width}x${height}: ${error.message}`))
    await page.goto(url, { waitUntil: 'networkidle' })
    await page.waitForFunction(() => Boolean(window.__blasterLab))
    const seen = []
    const openStation = async (index, station) => {
      await page.locator('.station-tab').nth(index).tap()
      await page.waitForFunction((id) => window.__blasterLab?.state().station === id, station)
      seen.push(...(await page.evaluate(phoneProblems, station)))
    }
    seen.push(...(await page.evaluate(phoneProblems, 'workshop')))
    await openStation(1, 'paint')
    await openStation(2, 'range')
    await openStation(4, 'collection')
    assert.match(await page.locator('.coll-version').innerText(), /버전 \d+/, '폰 보관함에 버전 표시가 없음')
    await openStation(3, 'pvp')
    assert.deepEqual(seen, [], `폰 ${width}x${height} 화면 문제`)
    await context.close()
  }
  return sizes.map((size) => size.join('x')).join('·')
}

function phoneProblems(station) {
  const problems = []
  const note = (what) => problems.push(`${station}: ${what}`)
  const box = (el) => {
    const range = document.createRange()
    range.selectNodeContents(el)
    return (el.matches('.range-hint') ? range : el).getBoundingClientRect()
  }
  const visible = (selector) => [...document.querySelectorAll(selector)].filter((el) => el.getClientRects().length > 0)
  const tabs = visible('.station-tab, .undo-btn')
  if (tabs.length !== 6) note(`위쪽 버튼 ${tabs.length}개`)
  const tabRow = document.querySelector('.station-tabs').getBoundingClientRect()
  for (const el of [...tabs, ...visible('.rotate-chip, .back-btn')]) {
    const r = el.getBoundingClientRect()
    const limit = el.matches('.station-tab') ? tabRow : { left: 0, right: innerWidth }
    const name = el.textContent.trim() || el.className
    if (r.left < limit.left - 1 || r.right > limit.right + 1 || r.top < 0 || r.bottom > innerHeight) note(`${name} 화면 밖`)
    if (r.width < 40 || r.height < 40) note(`${name} 너무 작음 ${Math.round(r.width)}x${Math.round(r.height)}`)
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    if (!top || !el.contains(top)) note(`${name} 가려짐`)
  }
  // 부품 판은 위아래로만 넘긴다 — 옆으로는 화면 안에 다 들어와야 한다
  for (const el of visible('.slot-tab, .part-card, .swatch, .coll-btns button, .backup-btn, .morph-slider')) {
    const r = el.getBoundingClientRect()
    if (r.left < 0 || r.right > innerWidth + 1) note(`${el.textContent.trim() || el.className} 옆이 잘림`)
  }
  if (visible('#build-badge').length > 0) note('버전 뱃지가 버튼 위에 떠 있음')
  const hud = visible('.range-hint, .ammo-counter, .zoom-control, .hits-counter, .back-btn')
  for (const [i, a] of hud.entries()) {
    const p = box(a)
    if (p.left < 0 || p.right > innerWidth) note(`${a.className} 옆이 잘림`)
    for (const b of hud.slice(i + 1)) {
      const q = box(b)
      if (p.left < q.right && q.left < p.right && p.top < q.bottom && q.top < p.bottom) note(`${a.className}·${b.className} 겹침`)
    }
  }
  if (station === 'range' && hud.length !== 5) note(`쏘기 화면 표시 ${hud.length}개`)
  return problems
}

async function assertRenderedCanvas(page) {
  const canvas = page.locator('canvas').first()
  await canvas.waitFor({ state: 'visible' })
  const png = PNG.sync.read(await canvas.screenshot())
  let brightPixels = 0
  const colors = new Set()
  for (let i = 0; i < png.data.length; i += 4) {
    const r = png.data[i]
    const g = png.data[i + 1]
    const b = png.data[i + 2]
    if (r + g + b > 48) brightPixels += 1
    colors.add(`${r >> 4},${g >> 4},${b >> 4}`)
  }
  const pixels = png.width * png.height
  assert.ok(brightPixels / pixels > 0.7, 'canvas가 검거나 비어 있다')
  assert.ok(colors.size > 20, `canvas 색상 다양성 부족: ${colors.size}`)
}

async function assertFinishDifference(page) {
  const matte = await captureFinish(page, 'matte')
  const metal = await captureFinish(page, 'metal')
  await setBodyFinish(page, 'matte')
  assert.equal(matte.width, metal.width)
  assert.equal(matte.height, metal.height)
  let difference = 0
  for (let i = 0; i < matte.data.length; i += 4) {
    difference += Math.abs(matte.data[i] - metal.data[i])
    difference += Math.abs(matte.data[i + 1] - metal.data[i + 1])
    difference += Math.abs(matte.data[i + 2] - metal.data[i + 2])
  }
  const normalized = difference / (matte.width * matte.height * 3 * 255)
  assert.ok(normalized > 0.001, `matte/metal 픽셀 차이 부족: ${normalized}`)
  return normalized
}

async function captureFinish(page, finish) {
  await setBodyFinish(page, finish)
  return PNG.sync.read(await page.locator('canvas').first().screenshot())
}

async function setBodyFinish(page, finish) {
  await page.evaluate((nextFinish) => {
    const body = window.__blasterLab?.active.parts.body
    if (!body) throw new Error('active body missing')
    body.paint.primary = { color: 'toySilver', finish: nextFinish }
    window.__blasterLab?.setMorph('body', 'bodyLength', body.morph.bodyLength ?? 0.5)
    window.__blasterLab?.step(2)
  }, finish)
}

async function waitForServer(target, child) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break
    try {
      const response = await fetch(target)
      if (response.ok) return
    } catch {
      // 서버 부팅 중
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`preview server failed to start\n${serverLog.join('')}`)
}
