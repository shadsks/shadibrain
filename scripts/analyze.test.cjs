const test = require('node:test')
const assert = require('node:assert/strict')
const {spawnSync} = require('node:child_process')
const run = input => spawnSync(process.execPath,[require.resolve('./analyze.mjs')],{input,encoding:'utf8'})
test('synthetic aggregate and malformed input', () => {
  const result = run('run completed codex na 1\ncommand_execution completed codex repeat 3\ncommand_execution failed unknown retry 1')
  assert.equal(result.status,0,result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.repeated,4)
  assert.equal(report.retries,1)
  assert.equal(report.providers.codex,1)
  for (const bad of ['', 'private-marker','run completed unknown na -1',
    'run failed unknown retry 1','run completed private-marker na 1']) {
    const result = run(bad)
    assert.equal(result.status,1)
    assert.equal(result.stdout,'')
    assert.equal(result.stderr.trim(),'Invalid aggregate input')
  }
})
