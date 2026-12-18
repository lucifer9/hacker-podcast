import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- no vitest here; runs on node:test via tsx
import { describe, it } from 'node:test'
import { classifyNewSessionFailure } from './colab'

// 文案取自 google-colab-cli 0.8.1 的 colab_cli/commands/session.py
describe('classifyNewSessionFailure', () => {
  it('treats capacity refusals, 50x and allocation timeouts as temporary', () => {
    for (const output of [
      '[colab] Creating session x...\n[colab] Allocation refused (precondition failed). This can mean too many active sessions',
      '[colab] Backend returned HTTP 503 while allocating L4. If this is a newly entitled or first-time Colab user',
      '[colab] Allocation request for A100 timed out. Run `colab sessions` to check',
    ])
      assert.equal(classifyNewSessionFailure(output), 'capacity', output)
  })

  it('separates a missing GPU entitlement from fatal errors', () => {
    assert.equal(classifyNewSessionFailure(`[colab] Backend rejected accelerator 'A100'. You may not have quota`), 'rejected')
    assert.equal(classifyNewSessionFailure(`Usage: colab new [OPTIONS]\nTry 'colab new -h' for help.`), 'fatal')
    assert.equal(classifyNewSessionFailure('google.auth.exceptions.RefreshError: Reauthentication is needed'), 'fatal')
    assert.equal(classifyNewSessionFailure('Secrets can only be fetched when running from the Colab UI: timed out.'), 'fatal')
  })
})
