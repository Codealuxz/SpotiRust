use std::process::ExitCode;

#[cfg(target_os = "macos")]
mod tool;

#[cfg(target_os = "macos")]
fn main() -> ExitCode {
    tool::main()
}

// L'outil liste les processus audio de Core Audio : il n'a pas d'équivalent ailleurs.
#[cfg(not(target_os = "macos"))]
fn main() -> ExitCode {
    eprintln!("audiofx-test n'existe que sur macOS");
    ExitCode::FAILURE
}
