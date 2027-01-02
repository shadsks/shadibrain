const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {inspect,report} = require('./doctor.cjs')
const {evaluateProviderHealth:health} = require('./outcomes-health')
for (const source of ['matrix','health']) {
  for (const reason of ['foreign','exhausted']) test(source+' pool rejects '+reason,()=>{
    const pools = {codex:['a']}
    const accounts = {a:{status:'ok',provider:reason==='foreign'?'claude':'codex'}}
    const providers = reason==='foreign'?{}:{codex:{status:'exhausted'}}
    const data = {accounts,providers,pools:source==='health'?pools:undefined}
    assert.equal(health('codex',data,Date.now(),{pools}).eligible,false)
  })
}
for (const code of ['EACCES','EIO']) test('scope rejects '+code,t=>{
  const {canonicalizeRoot} = require('./context-lib/scope')
  const file = path.join(__dirname,'missing')
  const original = fs.lstatSync
  t.mock.method(fs,'lstatSync',(name,...args)=>{
    if (name===file) throw Object.assign(Error(code),{code})
    return original(name,...args)
  })
  assert.equal(canonicalizeRoot(file),null)
})
test('adapter requires matching existing script',t=>{
  const base = fs.mkdtempSync(path.join(__dirname,'adapter-'))
  t.after(()=>fs.rmSync(base,{recursive:true}))
  const active = command=>inspect({provider:'adapter',tools:['node'],base,config:{Stop:[{command}]}})
  for(const script of ['shadibrain_pretool.mjs','other.mjs','shadibrain_stop.mjs']) fs.writeFileSync(path.join(base,script),'')
  for(const arg of ['--version','./other.mjs','./shadibrain_pretool.mjs','missing/shadibrain_stop.mjs'])
    assert.deepEqual(active('node '+arg).configured,[])
  const valid = active('node shadibrain_stop.mjs')
  assert.deepEqual(valid.configured,['Stop'])
  assert.ok(!valid.issues.includes('missing-tool'))
})
test('only attributed telemetry establishes profile observation',()=>{
  const input = {provider:'codex',config:{}}
  const summary = {read_only:true,telemetry_status:'available',providers:{codex:{total_events:4,
    profiles:{one:{total_events:4},two:{total_events:0}}}}}
  const result = report(['one','two','three'].map(id=>({...input,id})),summary)
  assert.deepEqual(result.profiles.map(p=>p.observed),[true,false,null])
})
