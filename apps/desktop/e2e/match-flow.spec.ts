import { expect, test } from '@playwright/test'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const artifactDir = resolve(import.meta.dirname, '../../../artifacts/desktop-ui')
const axePath = createRequire(import.meta.url).resolve('axe-core/axe.min.js')
const viewports = [
  { name: '1440x1024', width: 1440, height: 1024 },
  { name: '1440x900', width: 1440, height: 900 },
  { name: '1280x720', width: 1280, height: 720 },
  { name: '960x720', width: 960, height: 720 },
  { name: '820x600', width: 820, height: 600 },
  { name: '780x600', width: 780, height: 600 },
  { name: '761x600', width: 761, height: 600 },
  { name: '390x844', width: 390, height: 844 },
  { name: '360x800', width: 360, height: 800 }
] as const

test.beforeAll(async () => { await mkdir(artifactDir, { recursive: true }) })

for (const viewport of viewports) {
  test(`renders without overlap or horizontal overflow at ${viewport.name}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.goto('/?role=organizer')

    await expect(page.getByText('DEMO DATA - NOT CHAIN PROOF')).toBeVisible()
    await expect(page.getByText('Converged')).toBeVisible()
    if (viewport.width <= 760) await page.getByRole('tab', { name: 'Actions' }).click()
    await expect(page.getByText('1 of 2 captain approvals')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    if (viewport.width > 760) {
      expect(await page.locator('#panel-timeline').evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true)
    }
    await page.screenshot({ path: resolve(artifactDir, `matchseal-console-${viewport.name}-fixture.png`), fullPage: true })
  })
}

test('intermediate desktop navigation brings settlement controls into view', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 600 })
  await page.goto('/?role=organizer')

  await page.getByRole('button', { name: 'Report & settlement' }).click()

  await expect(page.getByRole('heading', { name: 'Settlement workspace' })).toBeInViewport()
})

test('shows exact settlement review and never upgrades synthetic proof', async ({ page }) => {
  await page.goto('/?role=organizer&settle=ready')
  await page.getByRole('button', { name: 'Settle fee' }).click()

  const review = page.getByRole('dialog', { name: 'Settle referee fee' })
  await expect(review.getByText('Sepolia (11155111)')).toBeVisible()
  await expect(review.getByText('1000000 units')).toBeVisible()
  await expect(review.getByText(`0x${'1'.repeat(40)}`, { exact: true })).toBeVisible()
  await expect(review.getByText(`0x${'2'.repeat(40)}`, { exact: true })).toBeVisible()
  await expect(review.getByText(`0x${'3'.repeat(40)}`, { exact: true })).toBeVisible()
  await review.getByRole('button', { name: 'Confirm authorization' }).click()
  await expect(page.getByText('Transaction pending')).toBeVisible()
  await expect(page.getByText('Settlement verified')).toHaveCount(0)
})

test('traps dialog focus and returns it to the reviewed command', async ({ page }) => {
  await page.goto('/?role=organizer&settle=ready')
  const trigger = page.getByRole('button', { name: 'Settle fee' })
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: 'Settle referee fee' })
  await expect(dialog.getByRole('button', { name: 'Close review' })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(dialog.getByRole('button', { name: 'Confirm authorization' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
})

test('records a referee event through the real renderer workflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/?role=referee')
  await page.getByRole('tab', { name: 'Actions' }).click()
  await page.getByLabel('Event type').selectOption('goal')
  await page.getByLabel('Minute').fill('74')
  await page.getByLabel('Scorer').fill('Jordan Lee')
  await page.getByRole('button', { name: 'Record event' }).click()
  await page.getByRole('tab', { name: 'Timeline' }).click()
  await expect(page.getByText('home goal - Jordan Lee')).toBeVisible()
})

test('blocks settlement while local events are offline and unsynced', async ({ page }) => {
  await page.goto('/?role=organizer&settle=ready')

  await expect(page.getByRole('button', { name: 'Settle fee' })).toBeEnabled()
  await page.evaluate(() => window.__MATCHSEAL_E2E__.disconnect())

  await expect(page.getByText('Offline - changes pending')).toBeVisible()
  await expect(page.getByText('2 pending')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Settle fee' })).toBeDisabled()

  await page.evaluate(() => window.__MATCHSEAL_E2E__.reconnect())
  await expect(page.getByText('Converged')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Settle fee' })).toBeEnabled()
})

test('transitions a remote dispute through organizer resolution and verified terminal evidence', async ({ page }) => {
  await page.goto('/?role=organizer&settle=ready')
  await page.evaluate(() => window.__MATCHSEAL_E2E__.openRemoteDispute())

  await expect(page.getByText('Disputed by away captain')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Settle fee' })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Resolve: pay referee' })).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Resolve: refund organizer' })).toBeEnabled()

  await page.getByRole('button', { name: 'Resolve: pay referee' }).click()
  await page.getByRole('dialog', { name: 'Resolve and pay referee' })
    .getByRole('button', { name: 'Confirm authorization' }).click()
  await expect(page.getByText('Transaction pending')).toBeVisible()

  await page.evaluate(() => window.__MATCHSEAL_E2E__.confirmTransaction())
  await expect(page.getByText('Transaction confirmed')).toBeVisible()
  await expect(page.getByText('Settlement verified')).toBeVisible()
  await expect(page.getByText('DEMO DATA - NOT CHAIN PROOF')).toBeVisible()
  await page.getByRole('button', { name: 'Export public proof' }).click()
  await expect(page.getByText('Proof exported: matchseal-fixture-proof.zip - 1 verified receipt(s).')).toBeVisible()
})

test('shows a reverted settlement, permits retry, and only then verifies proof', async ({ page }) => {
  await page.goto('/?role=organizer&settle=ready')
  await page.getByRole('button', { name: 'Settle fee' }).click()
  await page.getByRole('dialog', { name: 'Settle referee fee' })
    .getByRole('button', { name: 'Confirm authorization' }).click()
  await expect(page.getByText('Transaction pending')).toBeVisible()

  await page.evaluate(() => window.__MATCHSEAL_E2E__.revertTransaction())
  await expect(page.getByText('Transaction reverted')).toBeVisible()
  await expect(page.getByText('Settlement verified')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Settle fee' })).toBeEnabled()

  await page.getByRole('button', { name: 'Settle fee' }).click()
  await page.getByRole('dialog', { name: 'Settle referee fee' })
    .getByRole('button', { name: 'Confirm authorization' }).click()
  await expect(page.getByText('Transaction pending')).toBeVisible()
  await page.evaluate(() => window.__MATCHSEAL_E2E__.confirmTransaction())

  await expect(page.getByText('Transaction confirmed')).toBeVisible()
  await expect(page.getByText('Settlement verified')).toBeVisible()
  await expect(page.getByText('DEMO DATA - NOT CHAIN PROOF')).toBeVisible()
  await page.getByRole('button', { name: 'Export public proof' }).click()
  await expect(page.getByText('Proof exported: matchseal-fixture-proof.zip - 1 verified receipt(s).')).toBeVisible()
})

test('has no serious or critical automated accessibility violations', async ({ page }) => {
  await page.goto('/?role=organizer')
  await page.addScriptTag({ path: axePath })
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run(root: Document): Promise<{ violations: Array<{ impact: string | null; id: string }> }> } }).axe
    const results = await axe.run(document)
    return results.violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
  })
  expect(violations).toEqual([])
})
