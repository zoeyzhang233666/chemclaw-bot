import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const [beforePath, afterPath] = process.argv.slice(2)
if (!beforePath || !afterPath) throw new Error('Usage: node dev/compare-prompt-budget.mjs <baseline.json> <candidate.json>')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const before = read(beforePath)
const after = read(afterPath)
assert.ok(before.length > 0, 'No benchmark cases')
assert.deepEqual(after.map(row => row.text), before.map(row => row.text), 'Benchmark cases changed')
for (const [i, a] of after.entries()) {
  const b = before[i]
  assert.ok(a.calls > 0 && a.calls <= b.calls, `${a.text}: missing requests or added a model call`)
  assert.equal(a.toolHash, b.toolHash, `${a.text}: first-request tool schemas changed`)
  assert.ok(a.firstInputChars < b.firstInputChars, `${a.text}: first request did not shrink`)
  assert.ok(a.totalInputChars < b.totalInputChars, `${a.text}: total request input did not shrink`)
  console.log(`${a.text}: ${b.calls} → ${a.calls} calls; input chars ${b.totalInputChars} → ${a.totalInputChars}`)
}
