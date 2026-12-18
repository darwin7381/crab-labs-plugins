import { expect, test } from 'bun:test'

for (const metric of ['tick','get','prompt','peer']) test('state hot path '+metric, () => {
  const p = Bun.spawnSync([process.execPath,'--no-env-file','--no-install','test-fixtures/state-store-hot.ts',metric],
    {cwd:import.meta.dir})
  expect(p.success,p.stderr.toString()).toBe(true)
  const r = JSON.parse(p.stdout.toString())
  console.log(metric,r)
  if (metric === 'tick') {
    expect(r.reads).toBe(0)
    expect(r.boot.reads).toBe(0)
  } else if (metric === 'get') expect(r.reads).toBe(1)
  else if (metric === 'prompt') {
    expect(r.plan.join('\n')).toContain('rows_by_prompt')
    expect(r.plan.join('\n')).toContain('archived_by_prompt')
    expect(r.plan.join('\n')).not.toMatch(/SCAN |TEMP B-TREE/)
    expect(r.reads).toBe(0)
  } else {
    expect(r.state).toBe('in_turn')
    expect(r.blocks).toBe(4)
    expect(r.reads).toBeLessThanOrEqual(2) // registration and one matching prompt
  }
},30000)

for (const metric of ['waiting','latest','early']) test('review3 '+(metric==='waiting'?11:12)+' bounded archive reads '+metric, () => {
  const p = Bun.spawnSync([process.execPath,'--no-env-file','--no-install','test-fixtures/state-store-review3.ts',metric],
    {cwd:import.meta.dir})
  expect(p.success,p.stderr.toString()).toBe(true)
  const {blocks,samples} = JSON.parse(p.stdout.toString())
  expect(blocks).toBe(4)
  for (const sample of samples) expect(sample.reads).toBeLessThanOrEqual(metric==='waiting'?0:2)
},30000)
