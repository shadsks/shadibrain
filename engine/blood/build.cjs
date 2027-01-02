const fs = require('node:fs')
const path = require('node:path')
const {execFileSync} = require('node:child_process')
const {createHash} = require('node:crypto')
const cwd = fs.mkdtempSync(path.join(__dirname,'run-'))
const env = {...process.env, HOME:cwd, USERPROFILE:cwd, TEMP:cwd, TMP:cwd, TMPDIR:cwd,
  LOCALAPPDATA:cwd, APPDATA:cwd, XDG_CACHE_HOME:cwd}
const options = {cwd:path.join(cwd,'pkg'),env,encoding:'utf8',timeout:60000}
const file = name=>path.join(options.cwd,name)
fs.mkdirSync(file('src'),{recursive:true})
for (const name of ['package.blood','src/policy.blood']) {
  fs.copyFileSync(path.join(__dirname,name),file(name))
}
console.log(cwd)
execFileSync('blood',['--db',file('store'),'build','--offline','--target',
  'wasm32-unknown-unknown','--emit','cdylib','-o','policy.wasm'],{...options,stdio:'inherit'})
const bytes = fs.readFileSync(file('policy.wasm'))
function load(data) {
  if (!WebAssembly.validate(data)) throw Error('invalid Wasm')
  const mod = new WebAssembly.Module(data)
  if (WebAssembly.Module.imports(mod).length) throw Error('imports forbidden')
  const names = WebAssembly.Module.exports(mod).filter(e=>e.kind==='function').map(e=>e.name)
  if (!names.includes('check_window') || !names.includes('next_action')) throw Error('missing exports')
  if (!bytes.equals(data)) throw Error('untrusted artifact')
  return new WebAssembly.Instance(mod,{}).exports
}
function rust(inputs) {
  const source = fs.readFileSync(process.argv[2] || path.resolve(__dirname,'../../engine/src/policy.rs'),'utf8')
  const hash = createHash('sha256').update(source).digest('hex')
  if (hash !== '1d42e0cc08a9f2f920b931aca9b08e7689a002750588260b3451572f79a055ef') {
    throw Error('Review Rust source before updating pin')
  }
  const extract = pattern=>source.match(pattern)[0]
  const harness = [
    'type Value = String;',
    extract(/pub struct PolicyVerdict [^]*?\n}/),
    extract(/const DLP_MARKERS: .*?;\r?$/m),
    extract(/pub fn evaluate_hook\([^]*?\n}/),
    'fn main(){for line in std::io::stdin().lines(){println!("{}",evaluate_hook("test","test",&line.unwrap()).decision);}}'
  ]
  fs.writeFileSync(file('oracle.rs'),harness.join('\n'))
  const exe = file(process.platform==='win32'?'oracle.exe':'oracle')
  execFileSync(process.env.RUSTC || 'rustc',['oracle.rs','-o',exe],options)
  return execFileSync(exe,[],{...options,input:inputs.join('\n')+'\n'}).trim().split(/\r?\n/)
}
module.exports = {bytes,load,rust}

