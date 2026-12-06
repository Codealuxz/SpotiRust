use std::process::Command;

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    // ONNX Runtime appelle __isPlatformVersionAtLeast, fourni par le runtime de clang que rustc ne lie pas seul.
    let output = Command::new("xcrun").args(["clang", "-print-runtime-dir"]).output().expect("xcrun clang");
    let dir = String::from_utf8(output.stdout).expect("chemin du runtime clang");
    println!("cargo:rustc-link-search=native={}", dir.trim());
    println!("cargo:rustc-link-lib=static=clang_rt.osx");
    println!("cargo:rerun-if-changed=build.rs");
}
