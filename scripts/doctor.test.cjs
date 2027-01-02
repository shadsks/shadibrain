const test = require('node:test')
const assert = require('node:assert/strict')
const {inspect} = require('./doctor.cjs')
const events = ['SessionStart','PreToolUse','PostToolUse','Stop']
const hooks = Object.fromEntries(events.map(e => [e,[{hooks:[{command:'sb-engine hook '+e+' codex'}]}]]))
const config = {hooks}
const input = {provider:'codex',config,tools:['sb-engine']}
test('healthy nested hooks',()=>assert.deepEqual(inspect(input).issues,[]))
test('broken config and privacy',()=>{
  const bad = structuredClone(input)
  bad.config.hooks.Stop = [{command:'node ./secret-token.js'}]
  bad.config.hooks.Other = []
  bad.config.hooks.PreToolUse.push(...bad.config.hooks.PreToolUse)
  bad.config.hooks.SessionStart = [{command:'sb-engine hook SessionStart claude'}]
  const result = inspect(bad)
  for(const code of ['missing-Stop','missing-tool','wrong-provider','duplicate-hook','unsupported-event','broken-path'])
    assert.ok(result.issues.includes(code),code)
  assert.ok(!JSON.stringify(result).includes('secret-token'))
})
test('aggregate evidence and incident signals',()=>{
  const report = require('./doctor.cjs').report
  const summary = {read_only:true,telemetry_status:'available',providers:{codex:{total_events:2,events:{Stop:2}}}}
  const result = report([input],summary,{staleProcesses:1,fallbacks:1,conflictingEdits:1,historicalTestFailures:1})
  assert.equal(result.profiles[0].observed,null)
  assert.equal(result.providers.codex.total,2)
  assert.equal(result.providers.codex.gaps.length,3)
  assert.equal(result.signals.length,4)
})
test('portable CLI reads relative inputs, strips details and handles corrupt configs',t=>{
  const fs = require('node:fs'), path = require('node:path')
  const dir = fs.mkdtempSync(path.join(__dirname,'fixture-'))
  t.after(()=>{for(const name of ['manifest','hooks','summary','log']) fs.unlinkSync(path.join(dir,name))
    fs.rmdirSync(dir)})
  const write = (file,value)=>fs.writeFileSync(path.join(dir,file),JSON.stringify(value))
  write('manifest',{profiles:[{provider:'codex',file:'hooks'}],tools:input.tools,summary:'summary',logs:['log']})
  write('hooks',config)
  write('summary',{read_only:true,telemetry_status:'available',providers:{codex:{
    total_events:4,events:Object.fromEntries(events.map(e=>[e,1]))}}})
  write('log','')
  const run = ()=>require('node:child_process').spawnSync(process.execPath,
    [path.join(__dirname,'doctor.cjs'),'manifest'],{cwd:dir,encoding:'utf8'})
  assert.equal(run().status,0)
  checkPreflight(run,write)

  fs.writeFileSync(path.join(dir,'hooks'),'secret')
  fs.writeFileSync(path.join(dir,'log'),'fallback used secret\nCONFLICT (content)\nnot ok 1')
  const result = run()
  assert.equal(result.status,1)
  assert.equal(JSON.parse(result.stdout).signals.length,3)
  assert.ok(!result.stdout.includes('secret'))
  assert.match(result.stdout,/unreadable-config/)
})
test('portable CLI accepts a double-dash filename and redacts details',t=>{
  const fs=require('node:fs'), path=require('node:path')
  const dir=fs.mkdtempSync(path.join(__dirname,'fixture-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  fs.writeFileSync(path.join(dir,'--case.json'),JSON.stringify({
    profiles:[{provider:'codex',file:'secret-missing'}]
  }))
  const result=require('node:child_process').spawnSync(process.execPath,
    [require.resolve('./doctor.cjs'),'--case.json'],{cwd:dir,encoding:'utf8'})
  assert.equal(result.status,1)
  assert.equal(result.stderr,'')
  assert.equal(JSON.parse(result.stdout).profiles.length,1)
  assert.ok(!result.stdout.includes('secret-missing'))
})
test('Antigravity groups handle aliases, direct and nested entries',()=>{
  const group = {enabled:true}
  for(const event of events) group[event] = [{command:'sb-engine hook '+event+' antigravity'}]
  group['pre-tool'] = [{hooks:group.PreToolUse}]
  delete group.PreToolUse
  assert.deepEqual(inspect({provider:'antigravity',config:{group},tools:input.tools}).issues,[])
  group.enabled=false
  assert.equal(inspect({provider:'antigravity',config:{group},tools:input.tools}).issues.length,4)
})
test('duplicate provider and profile cannot share an observation',()=>{
  const profile = {...input,id:'same'}
  const summary = {read_only:true,telemetry_status:'available',
    providers:{codex:{profiles:{same:{total_events:1}}}}}
  const {report} = require('./doctor.cjs')
  assert.throws(()=>report([profile,profile],summary),/duplicate profile/)
  assert.deepEqual(report([profile,{...profile,provider:'claude'}],summary).profiles.map(p=>p.observed),[true,null])
})
test('provider must be a primitive string before telemetry lookup',()=>{
  const {report} = require('./doctor.cjs')
  const profile = {...input,provider:'claude',id:'same'}
  const invalid = {...profile,provider:['claude']}
  const summary = {read_only:true,telemetry_status:'available',
    providers:{claude:{profiles:{same:{total_events:1},other:{total_events:0}}}}}
  assert.throws(()=>report([profile,invalid],summary),/^Error: provider$/)
  assert.throws(()=>inspect(invalid),/^Error: provider$/)
  assert.throws(()=>report([invalid],{...summary,get providers(){throw Error('lookup')}}),/^Error: provider$/)
  assert.deepEqual(report([profile,{...profile,id:'other'}],summary).profiles.map(p=>p.observed),[true,false])
})

function checkPreflight(run,write) {
  const baseline = run()
  assert.ok(!Object.hasOwn(JSON.parse(baseline.stdout),'preflight'))
  const task = {operation:'test',target:'secret-test'}
  const scoped = { ...task, staleArtifacts:1, conflictingEdits:1, historicalTestFailures:2 }
  const check = (rows,scope=task)=>{
    write('manifest',{profiles:[{provider:'codex',file:'hooks'}],tools:input.tools,
      summary:'summary',logs:['log'],preflight:{task:scope,rows}})
    const result = run()
    assert.equal(result.status,0)
    const {preflight,...rest} = JSON.parse(result.stdout)
    assert.deepEqual(rest,JSON.parse(baseline.stdout))
    return preflight
  }
  const unknown = ['staleArtifacts','conflictingEdits','historicalTestFailures']
  assert.deepEqual(check(),{checks:[],unknown})
  assert.deepEqual(check([{...scoped,target:'other'},{...scoped,operation:'edit'},
    {...task,staleProcesses:5,staleArtifacts:-1,conflictingEdits:'1',historicalTestFailures:1.5}]),
    {checks:[],unknown})
  assert.deepEqual(check([scoped],{}),{checks:[],unknown})
  const once = {...task,staleArtifacts:0,conflictingEdits:0,historicalTestFailures:1}
  assert.deepEqual(check([once,once]),{checks:[],unknown:[]})
  assert.deepEqual(check([scoped,scoped]),{
    checks:['check-freshness','review-conflicts','rerun-failing-test'],unknown:[]})
}
test('scoped testFiles use unique exact Rust results and preserve counts',t=>{
  const fs=require('node:fs'), path=require('node:path')
  const dir=fs.mkdtempSync(path.join(__dirname,'evidence-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const put=(name,data)=>fs.writeFileSync(path.join(dir,name),data)
  put('hooks',JSON.stringify(config))
  const target='v11_hotpath::recovery_tests::async_expect_prefixes'
  const task={operation:'test',target}
  const fail='test '+target+' ... FAILED\n'
  put('red',fail)
  put('copy',fail)
  put('source',fail)
  fs.linkSync(path.join(dir,'source'),path.join(dir,'linked'))
  put('green','secret\n'+fail)
  put('final','test '+target+' ... ok\n')
  put('other','test '+target+'2 ... FAILED\n')
  put('mixed',fail+fail)
  put('large',fail+'x'.repeat(1048576))
  const run=(testFiles,rows=[],scope=task)=>{
    put('manifest',JSON.stringify({profiles:[{provider:'codex',file:'hooks'}],tools:input.tools,
      preflight:{task:scope,rows,testFiles}}))
    const r=require('node:child_process').spawnSync(process.execPath,
      [path.join(__dirname,'doctor.cjs'),'manifest'],{cwd:dir,encoding:'utf8'})
    assert.doesNotMatch(r.stdout+r.stderr,/secret|async_expect_prefixes/)
    return JSON.parse(r.stdout).preflight
  }
  checkFiles(run,task)
})
function checkFiles(run,task) {
  const history=file=>({file,role:'historical'})
  const red=history('red'), green=history('green'), cached={file:'red',role:'cached'}
  const current={file:'final',role:'current'}
  const unknown=['staleArtifacts','conflictingEdits','historicalTestFailures']
  const rerun='rerun-failing-test'
  assert.deepEqual(run([red,green,current]),{checks:[rerun],unknown:unknown.slice(0,2)})
  for(const files of [[red],[red,red],[red,history('copy')],[red,current]])
    assert.deepEqual(run(files),{checks:[],unknown:unknown.slice(0,2)})
  for(const file of ['linked','other','mixed','large','../red','missing','red:stream'])
    assert.deepEqual(run([history(file)]),{checks:[],unknown})
  assert.deepEqual(run([red,green],[],{...task,operation:'edit'}),{checks:[],unknown})
  assert.deepEqual(run([cached,current]),{checks:['check-freshness'],unknown:unknown.slice(1)})
  assert.deepEqual(run([cached,current],[{...task,staleArtifacts:0}]),{checks:['check-freshness'],unknown:unknown.slice(1)})
  assert.deepEqual(run([cached,{...current,file:'green'}]),{checks:[],unknown:unknown.slice(1)})
  assert.deepEqual(run([cached,current,{...current,file:'green'}]),{checks:[],unknown})
  assert.deepEqual(run([red,green],[{...task,historicalTestFailures:0}]),
    {checks:[],unknown:unknown.slice(0,2)})
}
function liveFixture(t) {
  const fs=require('node:fs'), path=require('node:path')
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'doctor-live-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  function write(name,data) {
    const file=path.join(dir,name)
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.writeFileSync(file,data)
    return file
  }
  write('.t3/userdata/providers/antigravity/a/config/hooks.json','{}')
  write('.claude/superbrain/runtime/acct-watcher.pid','123')
  const setup=write('setup.cjs',`
    require('node:os').homedir=()=>__dirname
    process.kill=()=>{throw Object.assign(Error(),{code:'ESRCH'})}
    require('node:child_process').spawnSync=()=>({status:0,stdout:'{"read_only":true,"telemetry_status":"available"}'})
  `)
  const run=(...args)=>require('node:child_process').spawnSync(process.execPath,
    ['-r',setup,require.resolve('./doctor.cjs'),'--live',...args],{cwd:dir,encoding:'utf8'})
  return {write,run}
}
test('live manifest adds only scoped advice',t=>{
  const {write,run}=liveFixture(t)
  const task={operation:'test',target:'secret::case'}
  const testFiles=['cached','current','historical','historical'].map((role,i)=>{
    write('data/'+i+'.log',i+'\ntest secret::case ... '+(i===1?'ok':'FAILED'))
    return {role,file:i+'.log'}
  })
  const file='data/secret.json'
  function check(rows) {
    write(file,JSON.stringify({profiles:[],summary:'missing',logs:['missing'],preflight:{task,testFiles,rows}}))
    const result=run('--manifest',file)
    assert.equal(result.status,1,result.stderr)
    assert.doesNotMatch(result.stdout,/secret/)
    const {preflight,...base}=JSON.parse(result.stdout)
    assert.deepEqual(base,original)
    return preflight
  }
  write('manifest.json','bad')
  const original=JSON.parse(run().stdout)
  assert.equal(original.telemetry,'available')
  assert.ok(original.signals.includes('staleProcesses'))
  assert.equal(original.profiles.length,4)
  assert.ok(!Object.hasOwn(original,'preflight'))
  assert.deepEqual(check().checks,['check-freshness','rerun-failing-test'])
  assert.deepEqual(check([{...task,staleArtifacts:0,historicalTestFailures:-1}]).unknown,
    ['conflictingEdits','historicalTestFailures'])
  write('outside.log','test secret::case ... FAILED')
  testFiles[0].file='../outside.log'
  assert.ok(check().unknown.includes('staleArtifacts'))
})
test('live manifest rejects invalid arguments and redacts errors',t=>{
  const {write,run}=liveFixture(t)
  const file=write('secret.json','{"preflight":[]}')
  write('manifest.json','bad')
  for(const args of [['--manifest',file],['--manifest'],['--manifest',''],['--manifest','--live'],['--manifest','secret-missing'],
    ['--manifest',file,'--manifest',file],['--wrong',file],['--manifest','manifest.json']]) {
    const result=run(...args)
    assert.equal(result.status,2)
    assert.equal(result.stdout,'')
    assert.doesNotMatch(result.stderr,/secret|outside|Error:/)
  }
})
test('blank IDs have no observation or duplicate identity, valid IDs stay exact',()=>{
  const {report} = require('./doctor.cjs')
  const profiles = {' ':{total_events:1},'\t\u00a0':{total_events:0},x:{total_events:1},' x ':{total_events:0}}
  const summary = {read_only:true,telemetry_status:'available',
    providers:{codex:{profiles},claude:{profiles:{x:{total_events:0}}}}}
  const observe = rows=>report(rows,summary).profiles.map(p=>p.observed)
  const blank = {...input,id:' '}
  assert.deepEqual(observe([blank,{...input,id:'\t\u00a0'}]),[null,null])
  assert.deepEqual(observe([blank,blank,input,input,{...input,id:''}]),Array(5).fill(null))
  const x = {...input,id:'x'}
  assert.deepEqual(observe([x,{...input,id:' x '},{...x,provider:'claude'}]),[true,false,false])
  assert.throws(()=>observe([x,x]),/duplicate profile/)
})
