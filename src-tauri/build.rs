fn main() {
    // tauri.conf.json takes the version from package.json, which tauri-build does not watch.
    println!("cargo:rerun-if-changed=../package.json");
    tauri_build::build()
}
