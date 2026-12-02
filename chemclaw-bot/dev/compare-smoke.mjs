// Compare isolated mock runs of the same smoke suite. Only aggregates are emitted.
// node dev/compare-smoke.mjs before.log before-mock.jsonl after.log after-mock.jsonl
import { readFileSync } from 'node:fs'

const paths = process.argv.slice(2)
if (paths.length !== 4) {
  console.error('usage: node dev/compare-smoke.mjs before.log before-mock.jsonl after.log after-mock.jsonl')
  process.exit(2)
}

function readRun(outputPath, mockPath) {
  const output = readFileSync(outputPath, 'utf8')
  const passed = [...output.matchAll(/^ok {3}(.+) \((\d+\.\d+) s, \d+ model calls\)\r?$/gm)]
  const failed = [...output.matchAll(/^FAIL /gm)].length
  if (failed > 0) {
    if (Number(/^smoke: (\d+) failed\r?$/m.exec(output)?.[1]) !== failed) throw new Error('Incomplete smoke run')
  } else if (Number(/^smoke: all (\d+) steps passed\r?$/m.exec(output)?.[1]) !== passed.length) {
    throw new Error('Incomplete smoke run')
  }
  const steps = new Map(passed.map(([, name, seconds]) => [name, Number(seconds)]))
  if (steps.size !== passed.length) throw new Error('Duplicate smoke step names')
  const requests = readFileSync(mockPath, 'utf8').split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(entry => entry.searchApi === undefined)
  const measured = requests.filter(entry => Number.isFinite(entry.tokens))
  return { steps, passed: passed.length, failed, modelRequests: requests.length,
    requestsWithInputEstimate: measured.length, mockInputTokens: measured.reduce((sum, entry) => sum + entry.tokens, 0) }
}

function medianSeconds(times) {
  if (times.length === 0) return null
  const sorted = times.toSorted((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return Number(((sorted[mid] + sorted[Math.ceil(sorted.length / 2) - 1]) / 2).toFixed(2))
}

const before = readRun(paths[0], paths[1])
const after = readRun(paths[2], paths[3])
const common = [...before.steps.keys()].filter(name => after.steps.has(name))
const summarize = ({ steps, ...counts }) => ({ ...counts, medianCommonStepSeconds: medianSeconds(common.map(name => steps.get(name))) })
console.log(JSON.stringify({ commonPassingSteps: common.length, before: summarize(before), after: summarize(after) }, null, 2))
