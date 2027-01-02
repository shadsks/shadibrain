'use strict'
const fs = require('node:fs')
const path = require('node:path')
const home = require('node:os').homedir()
const core = ['SessionStart','PreToolUse','PostToolUse','Stop']
const extra = {
  claude:['UserPromptSubmit','SubagentStart','SubagentStop','SessionEnd','PreCompact'],
  codex:[], antigravity:['PreInvocation'], adapter:[]
}
function normalize(name) {
  const key = name.toLowerCase().replace(/[-_]/g,'')
  return [...core,...extra.claude,...extra.antigravity].find(e=>e.toLowerCase()===key)
    || ({pretool:'PreToolUse',posttool:'PostToolUse'})[key]
}
function exists(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}
function checkPath(token, input, issues) {
  const file = process.platform==='win32' ? token.replace(/^\/([a-z])\//i,'$1:/') : token
  if (/[/\\]/.test(file)) {
    if (!exists(path.resolve(input.base || '.',file))) issues.add('broken-path')
    return
  }
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  const extensions = process.platform==='win32' ? ['','.exe','.cmd','.bat'] : ['']
  const found = input.tools ? input.tools.includes(file) :
    dirs.some(dir=>extensions.some(ext=>exists(path.join(dir,file+ext))))
  if (!found) issues.add('missing-tool')
}
const adapterEvents = new Map([
  ['session_start.mjs','SessionStart'], ['shadibrain_inject.mjs','SessionStart'],
  ['shadibrain_pretool.mjs','PreToolUse'], ['shadibrain_posttool.mjs','PostToolUse'],
  ['shadibrain_stop.mjs','Stop']
])
function command(row,event,input,issues) {
  if (typeof row?.command!=='string') { issues.add('invalid-command'); return false }
  const args = (row.command.match(/"[^"]*"|'[^']*'|\S+/g)||[]).map(x=>x.replace(/^["']|["']$/g,''))
  if (args[0]==='&') args.shift()
  if (!args.length) { issues.add('invalid-command'); return false }
  checkPath(args[0],input,issues)
  const exe = path.win32.basename(args[0]).toLowerCase().replace(/\.exe$/,'')
  if (['node','python','python3'].includes(exe) && args[1] && !args[1].startsWith('-'))
    if (!exists(path.resolve(input.base || '.',args[1]))) issues.add('broken-path')
  if (exe==='rtk' && args[1]==='hook' && args[2]!==input.provider) issues.add('wrong-provider')
  if (input.provider==='adapter') {
    if (exe!=='node' || !args[1] || args[1].startsWith('-')) return false
    if (adapterEvents.get(path.basename(args[1]))!==event) { issues.add('wrong-event'); return false }
    return exists(path.resolve(input.base || '.',args[1]))
  }
  if (exe!=='sb-engine' || args[1]!=='hook') return false
  if (args[3]!==input.provider) { issues.add('wrong-provider'); return false }
  const expected = ['SubagentStop','SessionEnd','PreCompact'].includes(event)?'Stop':event
  if (normalize(args[2]||'')!==expected) { issues.add('wrong-event'); return false }
  return true
}
function inspect(input) {
  const {provider,config} = input
  if (typeof provider!=='string' || !Object.hasOwn(extra,provider)) throw Error('provider')
  const issues = new Set(), seen = new Set(), active = new Set()
  if (input.unreadable) issues.add("unreadable-config")
  const groups = config.hooks ? [config.hooks] :
    provider==='antigravity' && !Object.keys(config).some(k=>normalize(k)) ? Object.values(config) : [config]
  for (const group of groups) {
    if (group.enabled===false || config.disableAllHooks===true) continue
    for (const [key,rows] of Object.entries(group)) {
      if (key==='enabled') continue
      const event = normalize(key)
      if (![...core,...extra[provider]].includes(event)) { issues.add('unsupported-event'); continue }
      if (!Array.isArray(rows)) { issues.add('invalid-hooks'); continue }
      for (const item of rows) scan(item,event)
    }
  }
  function scan(item,event) {
    const rows = item?.hooks ?? [item]
    if (!Array.isArray(rows)) return issues.add('invalid-hooks')
    for (const row of rows) {
      const id = JSON.stringify([event,item?.matcher,row?.command])
      if (seen.has(id)) issues.add('duplicate-hook')
      seen.add(id)
      if (command(row,event,input,issues)) active.add(event)
    }
  }
  for (const event of core) if (!active.has(event)) issues.add('missing-'+event)
  return {provider,configured:[...active],issues:[...issues]}
}
module.exports = {inspect}
function report(inputs, summary, evidence={}) {

  const providers = {}
  const available = summary?.read_only===true && summary.telemetry_status==='available'
  const seen = new Set()
  const profiles = inputs.map((input,index)=>{
    const checked = inspect(input)
    const rows = available && summary.providers?.[input.provider]?.profiles
    const id = input.id
    const hasId = typeof id==='string' && id.trim().length>0
    if (hasId) {
      const key = JSON.stringify([input.provider,id])
      if (seen.has(key)) throw Error('duplicate profile')
      seen.add(key)
    }
    const count = input.provider!=='adapter' && hasId && rows &&
      Object.hasOwn(rows,id) ? rows[id]?.total_events : null
    const observed = Number.isSafeInteger(count) && count>=0 ? count>0 : null
    return {...checked,index,observed}
  })
  for (const {provider} of profiles) {
    if (provider==='adapter') continue
    const data = available && summary.providers?.[provider]
    const total = Number.isSafeInteger(data?.total_events) && data.total_events>=0 ? data.total_events : null
    const gaps = core.filter(e=>!(Number.isSafeInteger(data?.events?.[e]) && data.events[e]>0))
    providers[provider] = {total,gaps}
  }
  const keys = ['staleProcesses','fallbacks','conflictingEdits','historicalTestFailures']
  const signals = keys.filter(k=>Number.isSafeInteger(evidence[k]) && evidence[k]>0)
  const unknown = keys.filter(k=>!Number.isSafeInteger(evidence[k]) || evidence[k]<0)
  return {profiles,providers,signals,unknown,telemetry:available?'available':'unavailable',
    malformed:!!summary?.malformed_lines,unknownProvider:!!summary?.unknown_provider_events}
}
module.exports.report = report
function read(file) {
  const stat = fs.statSync(file)
  if (!stat.isFile() || stat.size>8388608) throw Error('invalid file')
  return fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')
}
function json(file) { return JSON.parse(read(file)) }
function load(provider,file,tools) {
  const base = path.dirname(file)
  try { return {provider,base,config:json(file),tools} }
  catch { return {provider,base,config:{},unreadable:true,tools} }
}
function live() {
  const root = path.join(home,'.claude','superbrain')
  const agy = path.join(home,'.t3/userdata/providers/antigravity')
  const inputs = [load('claude',path.join(home,'.claude/settings.json')),
    load('codex',path.join(home,'.codex/hooks.json'))]
  const dirs = fs.readdirSync(agy,{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name).sort()
  for (const dir of dirs) inputs.push({...load('antigravity',path.join(agy,dir,'config/hooks.json')),id:dir})
  inputs.push(load('adapter',path.join(home,'shadibrain/adapters/antigravity/hooks.json')))
  const result = require('node:child_process').spawnSync(path.join(root,'engine/target/release/sb-engine.exe'),
    ['activation','summary'],{timeout:5000,maxBuffer:1048576,windowsHide:true,encoding:'utf8'})
  let summary
  try { if (result.status===0) summary = JSON.parse(result.stdout) }
  catch { summary = null }
  const evidence = {}
  const pidFile = path.join(root,'runtime/acct-watcher.pid')
  if (exists(pidFile)) checkPid(read(pidFile).trim().split(/\s+/)[0],evidence)
  const logs = ['local','public'].map(n=>path.join(root,'backups/v13-baseline',n+'.log')).filter(exists)
  if (logs.length) scanLogs(logs,evidence)
  const output = report(inputs,summary,evidence)
  output.missingProfiles = Math.max(0,2-dirs.length)
  return output
}
function checkPid(value,evidence) {
  if (!/^[1-9]\d{0,8}$/.test(value)) return
  try { process.kill(Number(value),0); evidence.staleProcesses = 0 }
  catch (err) { if (err.code==='ESRCH') evidence.staleProcesses = 1 }
}
function scanLogs(logs,evidence) {
  const patterns = {
    historicalTestFailures:/^(?:test result: FAILED|FAIL\s|not ok\b|✖ [^\r\n]+\(\d+.*ms\))/im,
    conflictingEdits:/^(?:CONFLICT \(|conflicting edits?\b|<<<<<<< )/im,
    fallbacks:/^(?:fallback (?:used|activated)|route_fallback\b)/im
  }
  for (const file of logs) {
    const log = read(file)
    for (const [key,re] of Object.entries(patterns)) if (re.test(log)) evidence[key]=1
  }
}
const MAX_TEST_BYTES = 1024*1024
const MAX_TEST_FILES = 16
function testResult(dir,name,target) {
  if (typeof name!=='string' || !/^[a-z0-9_-][a-z0-9_.-]{0,199}$/i.test(name) ||
      name.endsWith('.') || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) return null
  const file = path.join(dir,name)
  const before = fs.lstatSync(file,{bigint:true})
  if (!before.isFile() || before.nlink!==1n || before.size>MAX_TEST_BYTES) return null
  const fd = fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    const stat = fs.fstatSync(fd,{bigint:true})
    if (before.ino!==stat.ino || before.dev!==stat.dev || !stat.isFile()) return null
    const bytes = Buffer.alloc(Number(before.size)+1)
    const length = fs.readSync(fd,bytes,0,bytes.length,0)
    if (BigInt(length)!==before.size) return null
    const data = new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length))
    const prefix = 'test '+target+' ... '
    const matches = data.split(/\r?\n/).filter(line=>line.startsWith(prefix))
    if (matches.length!==1) return null
    const status = matches[0].slice(prefix.length)
    if (status!=='ok' && status!=='FAILED') return null
    return {status,id:require('node:crypto').createHash('sha256').update(data).digest('hex')}
  } finally { fs.closeSync(fd) }
}
function testCounts(spec,dir) {
  const files = spec.testFiles
  if (spec.task.operation!=='test' || !Array.isArray(files) || files.length>MAX_TEST_FILES ||
      /[\r\n\0]/.test(spec.task.target) || spec.task.target.length>512) return {}
  const results = {historical:new Map(),cached:new Map(),current:new Map()}
  const invalid = new Set()
  for (const entry of files) {
    if (typeof entry?.role!=='string' || !Object.hasOwn(results,entry.role)) return {}
    try {
      const result = testResult(dir,entry.file,spec.task.target)
      if (result) results[entry.role].set(result.id,result.status)
      else invalid.add(entry.role)
    } catch { invalid.add(entry.role) } // Unreadable evidence cannot establish a count.
  }
  const {historical,cached,current} = results
  const counts = {}
  if (historical.size && !invalid.has('historical'))
    counts.historicalTestFailures = [...historical.values()].filter(s=>s==='FAILED').length
  if (cached.size===1 && current.size===1 && !invalid.has('cached') && !invalid.has('current'))
    counts.staleArtifacts = Number([...cached.values()][0]!==[...current.values()][0])
  return counts
}
function preflight(spec,dir) {
  const task = spec?.task
  const scoped = typeof task?.target==='string' && task.target.trim() &&
    ['build','test','edit'].includes(task.operation)
  const rows = scoped && Array.isArray(spec.rows) ? spec.rows.filter(row=>
    row?.target===task.target && row.operation===task.operation) : []
  const derived = scoped ? testCounts(spec,dir) : {}
  const checks = [], unknown = []
  function consider(key,minimum,check) {
    const values = rows.map(row=>row[key]).filter(n=>Number.isSafeInteger(n) && n>=0)
    if (key==='staleArtifacts' && derived.staleArtifacts===1 && values.includes(0))
      values.push(derived.staleArtifacts)
    else if (!values.length && !rows.some(row=>Object.hasOwn(row,key)) && Object.hasOwn(derived,key))
      values.push(derived[key])
    if (!values.length) unknown.push(key)
    else if (values.some(n=>n>=minimum)) checks.push(check)
  }
  consider('staleArtifacts',1,'check-freshness')
  consider('conflictingEdits',1,'review-conflicts')
  consider('historicalTestFailures',2,'rerun-failing-test')
  return {checks,unknown}
}
function portable(file) {
  const spec = json(file)
  const resolve = name=>path.resolve(path.dirname(file),name)
  if (!Array.isArray(spec.profiles) || !spec.profiles.length) throw Error('profiles')
  if (spec.tools && (!Array.isArray(spec.tools)||spec.tools.some(t=>typeof t!=='string'))) throw Error('tools')
  const inputs = spec.profiles.map(p=>({...load(p.provider,resolve(p.file),spec.tools),id:p.id}))
  const evidence = {...spec.evidence}
  if (spec.logs) scanLogs(spec.logs.map(resolve),evidence)
  const output = report(inputs,spec.summary ? json(resolve(spec.summary)) : null,evidence)
  if (Object.hasOwn(spec,'preflight')) output.preflight = preflight(spec.preflight,path.dirname(file))
  return output
}
function diagnose(args) {
  if (args.length===1 && args[0]==='--live') return live()
  if (args.length===1) return portable(path.resolve(args[0]))
  const [mode,option,name] = args
  if (args.length!==3 || mode!=='--live' || option!=='--manifest' ||
      !name.trim() || name.startsWith('-')) throw Error('usage')
  const file = path.resolve(name)
  const spec = json(file)?.preflight
  if (!spec || typeof spec!=='object' || Array.isArray(spec)) throw Error('preflight')
  const advice = preflight(spec,path.dirname(file))
  return {...live(),preflight:advice}
}
if (require.main===module) {
  try {
    const out = diagnose(process.argv.slice(2))
    console.log(JSON.stringify(out,null,2))
    if (out.profiles.some(p=>p.issues.length) || out.signals.length || out.missingProfiles ||
        out.malformed || out.unknownProvider || Object.values(out.providers).some(p=>p.gaps.length))
      process.exitCode=1
  } catch {
    console.error('Invalid or unreadable input. Usage: node doctor.cjs --live [--manifest FILE] | manifest.json')
    process.exitCode=2
  }
}


