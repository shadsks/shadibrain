use std::cell::RefCell;
use wasmi::{
    Config, Engine, Func, Linker, Module, Store, StoreLimits, StoreLimitsBuilder, TypedFunc, Val,
    ValType,
};
const BYTES: &[u8] = include_bytes!("../../blood/policy.wasm");
const PIN: [u8; 32] = [
    0xA9, 0x57, 0x50, 0xFE, 0x14, 0xD2, 0x46, 0x9B, 0xD3, 0x66, 0x38, 0xD8, 0x2E, 0x8C, 0xEF, 0xB5,
    0xB9, 0x6C, 0xD1, 0x93, 0x10, 0xDA, 0xFD, 0x6A, 0xC7, 0x29, 0x29, 0xE5, 0x08, 0xB6, 0x4E, 0x8F,
];
struct Vm {
    store: Store<StoreLimits>,
    check: Func,
    next: TypedFunc<(i32, i32), i32>,
}
type Result<T> = std::result::Result<T, &'static str>;
fn load(bytes: &[u8]) -> Result<Vm> {
    let mut cfg = Config::default();
    cfg.consume_fuel(true);
    let engine = Engine::new(&cfg);
    let module = Module::new(&engine, bytes).map_err(|_| "module")?;
    if module.imports().len() != 0 {
        return Err("imports");
    }
    let limits = StoreLimitsBuilder::new()
        .memory_size(17 * 65536)
        .memories(1)
        .instances(1)
        .tables(1)
        .table_elements(128)
        .build();
    let mut store = Store::new(&engine, limits);
    store.limiter(|s| s);
    store.set_fuel(100000).map_err(|_| "fuel")?;
    let instance = Linker::new(&engine)
        .instantiate_and_start(&mut store, &module)
        .map_err(|_| "instantiate")?;
    let check = instance.get_func(&store, "check_window").ok_or("window")?;
    let ty = check.ty(&store);
    if ty.params() != [ValType::I32; 17] || ty.results() != [ValType::I32] {
        return Err("signature");
    }
    let next = instance
        .get_typed_func(&store, "next_action")
        .map_err(|_| "retry ABI")?;
    let mut vm = Vm { store, check, next };
    if vm.window(b"safe")? || !vm.window(b"ghp_")? || !vm.threshold(3, 3)? || vm.threshold(2, 3)? {
        return Err("self-test");
    }
    if !vm.window(b"xoxb-")? || !vm.window(b"sk-proj-")? {
        return Err("guard self-test");
    }
    Ok(vm)
}
impl Vm {
    fn window(&mut self, data: &[u8]) -> Result<bool> {
        let mut args = [const { Val::I32(0) }; 17];
        for (dst, &b) in args.iter_mut().zip(data) {
            *dst = Val::I32(b.into());
        }
        let mut out = [Val::I32(0)];
        self.check
            .call(&mut self.store, &args, &mut out)
            .map_err(|err| match err.as_trap_code() {
                Some(wasmi::TrapCode::OutOfFuel) => "fuel exhausted",
                _ => "window trap",
            })?;
        match out[0] {
            Val::I32(0) => Ok(false),
            Val::I32(1) => Ok(true),
            _ => Err("window result"),
        }
    }
    fn matches_scope(&mut self, guard: bool, data: &[u8]) -> Result<bool> {
        let matched = self.window(data)?;
        // MCP keeps its original four markers even when a guard-only hit comes first.
        Ok(matched && (guard || !(data.starts_with(b"sk-proj-") || data.starts_with(b"xoxb-"))))
    }
    fn threshold(&mut self, n: i32, l: i32) -> Result<bool> {
        match self.next.call(&mut self.store, (n, l)) {
            Ok(0) => Ok(false),
            Ok(1) => Ok(true),
            _ => Err("retry trap or result"),
        }
    }
}
thread_local! {
    static VM: RefCell<Result<Vm>> = RefCell::new(
        if crate::activation::sha256(BYTES) == PIN { load(BYTES) } else { Err("digest") }
    );
}
fn run(f: impl FnOnce(&mut Vm) -> Result<bool>) -> Option<bool> {
    let result = VM.with(|slot| {
        let mut state = slot.borrow_mut();
        let vm = state.as_mut().map_err(|e| *e)?;
        vm.store.set_fuel(500000).map_err(|_| "fuel")?;
        f(vm)
    });
    result
        .map_err(|e| eprintln!("blood: rust-fallback ({e})"))
        .ok()
}
pub fn available() -> bool {
    run(|vm| vm.threshold(1, 1)) == Some(true)
}
pub fn dlp(raw: &str) -> Option<bool> {
    scan(raw, false)
}
pub fn guard_dlp(raw: &str) -> Option<bool> {
    scan(raw, true)
}
fn scan(raw: &str, guard: bool) -> Option<bool> {
    run(|vm| {
        if raw.len() > 65536 {
            return Err("input limit");
        }
        let bytes = raw.as_bytes();
        // Always execute once. Only these initial bytes can start a reviewed marker.
        if vm.matches_scope(guard, bytes)? {
            return Ok(true);
        }
        for (i, b) in bytes.iter().enumerate().skip(1) {
            if (matches!(b, b'B' | b'g' | b's' | b'A') || (guard && *b == b'x'))
                && vm.matches_scope(guard, &bytes[i..])?
            {
                return Ok(true);
            }
        }
        Ok(false)
    })
}
pub fn retry(n: i64, limit: i64) -> bool {
    let blood = run(|vm| {
        vm.threshold(
            n.try_into().map_err(|_| "count range")?,
            limit.try_into().map_err(|_| "limit range")?,
        )
    });
    blood == Some(true) || n >= limit
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parity() {
        assert!(available());
        for m in [
            "ghp_",
            "BEGIN PRIVATE KEY",
            "sk-ant-",
            "AIzaSy",
            "sk-proj-",
            "xoxb-",
        ] {
            assert_eq!(guard_dlp(&format!("中文{m}")), Some(true));
        }
        assert_eq!(dlp("safe"), Some(false));
        assert_eq!(dlp(&"g".repeat(70000)), None);
        assert!(retry(3, 3));
        assert!(!retry(2, 3));
        assert!(retry(i64::MAX, 4));
    }
    #[test]
    fn malformed_module_falls_back_in_real_decisions() {
        let original = VM.with(|slot| slot.replace(load(b"junk")));
        assert!(!available());
        let input = serde_json::json!({"text":"ghp_"});
        let result = crate::policy::evaluate_hook("MCP", "check", &input);
        assert_eq!(result.decision, "block");
        assert_eq!(result.source, "rust-fallback:shadow_sandbox");
        assert_eq!(
            crate::guards::evaluate_all("PreToolUse", "Write", &input).decision,
            "block"
        );
        assert!(retry(2, 2));
        assert!(!retry(1, 2));
        VM.with(|slot| {
            drop(slot.replace(original));
        });
        assert!(available());
    }
    #[test]
    fn dense_fallback_and_recovery() {
        let dense = "g".repeat(65000);
        assert_eq!(guard_dlp(&dense), None);
        assert_eq!(dlp("sk-proj-ghp_"), Some(true));
        assert_eq!(dlp("xoxb-AIzaSy"), Some(true));
        assert_eq!(dlp(&dense), None);
        for marker in [
            "BEGIN PRIVATE KEY",
            "ghp_",
            "sk-ant-",
            "AIzaSy",
            "sk-proj-",
            "xoxb-",
        ] {
            let input = serde_json::json!({"text":format!("{dense}{marker}")});
            assert!(input.to_string().len() < 65536);
            assert_eq!(
                crate::guards::evaluate_all("PreToolUse", "Write", &input).decision,
                "block"
            );
            let mcp = crate::policy::evaluate_hook("MCP", "check", &input);
            let extra = matches!(marker, "sk-proj-" | "xoxb-");
            assert_eq!(mcp.decision, if extra { "allow" } else { "block" });
            assert_eq!(dlp(marker), Some(!extra));
            assert_eq!(guard_dlp(marker), Some(true));
            assert_eq!(guard_dlp("safe"), Some(false));
            assert!(retry(2, 2));
            assert!(!retry(1, 2));
        }
    }
    #[test]
    fn invalid_and_trap() {
        assert!(load(b"junk").is_err());
        let mut vm = load(BYTES).unwrap();
        vm.store.set_fuel(0).unwrap();
        assert_eq!(vm.window(b"safe"), Err("fuel exhausted"));
    }
}
