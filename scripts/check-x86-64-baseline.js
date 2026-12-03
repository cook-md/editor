#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Cooklang and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Fails when a Linux x64 native module contains instructions above the
 * x86-64 baseline (AVX/AVX2/FMA, BMI1/BMI2, LZCNT, MOVBE) outside functions
 * that are known to be selected at runtime by CPU feature detection.
 *
 * Why: the ubuntu-26.04 GitHub runner installs Ubuntu's `amd64v3` package
 * variant, whose GCC defaults to `-march=x86-64-v3`. Everything compiled there
 * (node-gyp addons, C code built by Rust `cc` crates such as bundled SQLite)
 * then crashes with SIGILL at load or first use on pre-Haswell CPUs
 * (Sentry EDITOR-26: keymapping.node on Ivy Bridge, at startup).
 *
 * Usage:
 *   node scripts/check-x86-64-baseline.js
 *       checks the modules a Linux x64 build produces (run after
 *       `npm run build` in packages/cooklang-native and `npm run bundle` in app)
 *   node scripts/check-x86-64-baseline.js [--allow <regex>] <file.node>...
 *       checks the given files; `--allow` applies to the files after it
 *
 * Allowed functions use these instructions only after a CPU check (ring's
 * `*_avx2` / `*_adx` / `mulx` assembly, memchr/aho-corasick/httparse AVX2
 * paths). `tzcnt` is never flagged: it decodes as `bsf` on older CPUs and
 * compilers emit it for the baseline.
 *
 * Set OBJDUMP to choose the disassembler (default: `objdump`).
 */

'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const OBJDUMP = process.env.OBJDUMP || 'objdump';

const ROOT = path.resolve(__dirname, '..');

// Runtime-dispatched code in the Rust addon, derived from v0.1.0-alpha.57
// (the last release built with a baseline GCC on ubuntu-24.04).
const COOKLANG_NATIVE_DISPATCHED = 'avx|AVX|_adx|mulx|montx|sqrx|postx|aesni_ctr32_(ghash_)?6x|aesni_gcm_(en|de)crypt|vpclmulqdq|vaes';

function defaultArgs() {
    const nativeDir = path.join(ROOT, 'app/lib/backend/native');
    const prebuildDir = path.join(ROOT, 'app/lib/prebuilds/linux-x64');
    const strict = [nativeDir, prebuildDir]
        .filter(dir => fs.existsSync(dir))
        .flatMap(dir => fs.readdirSync(dir).filter(name => name.endsWith('.node')).map(name => path.join(dir, name)));
    const addon = path.join(ROOT, 'packages/cooklang-native/cooklang-native.linux-x64-gnu.node');
    for (const required of [path.join(nativeDir, 'keymapping.node'), addon]) {
        if (!fs.existsSync(required)) {
            console.error(`missing ${path.relative(ROOT, required)}: run this after the native addon build and the app bundle`);
            process.exit(2);
        }
    }
    return [...strict, '--allow', COOKLANG_NATIVE_DISPATCHED, addon];
}

// AT&T mnemonics. Every userland mnemonic starting with `v` is VEX/EVEX
// encoded (AVX and up), except `verr`/`verw`.
const ABOVE_BASELINE = /^(?:v(?!er[rw]$)[a-z0-9]+|andn[lq]?|bextr[lq]?|blsi[lq]?|blsmsk[lq]?|blsr[lq]?|bzhi[lq]?|mulx[lq]?|pdep[lq]?|pext[lq]?|rorx[lq]?|sarx[lq]?|shlx[lq]?|shrx[lq]?|lzcnt[wlq]?|movbe[wlq]?)$/;

// `0000000000007ea0 <name>:`
const FUNCTION_HEADER = /^[0-9a-f]+ <(.+)>:$/;
// `    8062:      \tshlxq\t%r14, %rbx, %rbx` (llvm) or `    8062:\tshlx   %r14,...` (GNU)
const INSTRUCTION = /^\s*[0-9a-f]+:\s+([a-z][a-z0-9.]*)/;

function scan(file) {
    const listing = execFileSync(OBJDUMP, ['-d', '--no-show-raw-insn', '-C', file], {
        encoding: 'utf8',
        maxBuffer: 1024 * 1024 * 1024
    });
    const hits = new Map();
    let current = '<unknown>';
    for (const line of listing.split('\n')) {
        const header = FUNCTION_HEADER.exec(line);
        if (header) {
            current = header[1];
            continue;
        }
        const instruction = INSTRUCTION.exec(line);
        if (instruction && ABOVE_BASELINE.test(instruction[1])) {
            const entry = hits.get(current) || { count: 0, example: instruction[1] };
            entry.count++;
            hits.set(current, entry);
        }
    }
    return hits;
}

function main(args) {
    let allow;
    let failed = false;
    let checked = 0;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--allow') {
            allow = new RegExp(args[++i]);
            continue;
        }
        const file = args[i];
        checked++;
        const offenders = [...scan(file)]
            .filter(([name]) => !(allow && allow.test(name)))
            .sort((a, b) => b[1].count - a[1].count);
        if (offenders.length === 0) {
            console.log(`ok   ${file}`);
            continue;
        }
        failed = true;
        console.log(`FAIL ${file}: ${offenders.length} function(s) use instructions above the x86-64 baseline`);
        for (const [name, { count, example }] of offenders.slice(0, 20)) {
            console.log(`       ${String(count).padStart(5)}  ${name}  (e.g. ${example})`);
        }
        if (offenders.length > 20) {
            console.log(`       ... and ${offenders.length - 20} more`);
        }
    }
    if (checked === 0) {
        console.error('usage: check-x86-64-baseline.js [--allow <regex>] <file.node>...');
        process.exit(2);
    }
    if (failed) {
        console.log('\nBuilt with a compiler targeting x86-64-v3? Set CFLAGS/CXXFLAGS="-march=x86-64 -mtune=generic".');
        process.exit(1);
    }
}

const cliArgs = process.argv.slice(2);
main(cliArgs.length > 0 ? cliArgs : defaultArgs());
