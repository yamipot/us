import { spawnSync } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const root = import.meta.dirname;
const target = "x86_64-pc-windows-msvc";
const manifestPath = resolve(root, "src-tauri/Cargo.toml");
const targetDir = process.env.CARGO_TARGET_DIR || resolve(root, "src-tauri/target");

const isWin = process.platform === "win32";
const args = isWin
  ? ["build", "--release", "--target", target, "--manifest-path", manifestPath]
  : ["xwin", "build", "--release", "--target", target, "--manifest-path", manifestPath];

const result = spawnSync("cargo", args, {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, CARGO_TARGET_DIR: targetDir },
});

if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const source = resolve(targetDir, target, "release/overlaydisplay.exe");
const distDir = resolve(root, "dist");
const destination = resolve(distDir, "OverlayDisplay.exe");
await mkdir(distDir, { recursive: true });
await copyFile(source, destination);
console.log(`Built ${destination}`);
