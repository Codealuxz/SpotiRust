// Icône de l'exe Windows (Explorateur, barre des tâches) ; la ressource 1 sert aussi d'icône de fenêtre.
fn main() {
    println!("cargo:rerun-if-changed=assets/SpotiRust.rc");
    println!("cargo:rerun-if-changed=assets/SpotiRust.ico");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        embed_resource::compile("assets/SpotiRust.rc", embed_resource::NONE)
            .manifest_optional()
            .unwrap();
    }
}
