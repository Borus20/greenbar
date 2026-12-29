#!/bin/sh
# Plain rustc, no crates, no bindings generator.
"${RUSTC:-$HOME/.cargo/bin/rustc}" --edition 2021 --crate-type cdylib --target wasm32-unknown-unknown -C opt-level=3 -C lto=fat -C codegen-units=1 -C panic=abort -C strip=symbols -C target-feature=+simd128,+bulk-memory engine/lib.rs -o src/engine.wasm && ls -l src/engine.wasm
