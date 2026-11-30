#!/usr/bin/env node
// `npm install`/`npm ci` sonrası (prepare) git kancalarını etkinleştirir. Docker/CI/üretimde ve git deposu olmayan yerde sessizce çıkar.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

if (process.env.CI || process.env.NODE_ENV === "production" || !existsSync(".githooks")) process.exit(0);
const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
if (inside.status !== 0) process.exit(0);
const set = spawnSync("git", ["config", "core.hooksPath", ".githooks"], { encoding: "utf8" });
if (set.status !== 0) process.stderr.write(`git kancaları etkinleştirilemedi: ${set.stderr}`);
