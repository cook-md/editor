// *****************************************************************************
// Copyright (C) 2024-2026 cook.md and contributors
//
// SPDX-License-Identifier: AGPL-3.0-only WITH LicenseRef-cooklang-theia-linking-exception
//
// This program is free software: you can redistribute it and/or modify it
// under the terms of the GNU Affero General Public License version 3 as
// published by the Free Software Foundation, with the linking exception
// documented in NOTICE.md.
//
// See LICENSE-AGPL for the full license text.
// *****************************************************************************

import { NUTRITION_REPORT_BODY } from './nutrition-report-body';

/** Id of the built-in nutrition report. */
export const NUTRITION_REPORT_ID = 'builtin:nutrition';

/** Reference tables the nutrition service knows. */
export const NUTRITION_REPORT_STANDARDS: ReadonlyArray<string> = ['fda', 'eu', 'uk'];

/** What a caller may change about the built-in nutrition report. */
export interface NutritionReportArgs {
    /** Daily amount per nutrient key; replaces the reference table's value. */
    targets?: Record<string, number>;
    /** Keys checked as "at most", with no tolerance (a calorie ceiling). */
    limits?: string[];
    /** Reference table: `fda` (default), `eu` or `uk`. */
    standard?: string;
}

interface NutritionCheck {
    key: string;
    label: string;
    kind: 'energy' | 'macroPercent' | 'min' | 'max';
    unit: string;
    /** kcal per gram, for a share-of-energy check. */
    factor?: number;
    /** Accepted share of energy in percent, for a share-of-energy check. */
    band?: [number, number];
}

const CHECKS: ReadonlyArray<NutritionCheck> = [
    { key: 'kcal', label: 'Energy', kind: 'energy', unit: 'kcal' },
    { key: 'protein_g', label: 'Protein', kind: 'macroPercent', unit: '% energy', factor: 4, band: [10, 35] },
    { key: 'carb_g', label: 'Carbohydrate', kind: 'macroPercent', unit: '% energy', factor: 4, band: [45, 65] },
    { key: 'fat_g', label: 'Fat', kind: 'macroPercent', unit: '% energy', factor: 9, band: [20, 35] },
    { key: 'protein_g', label: 'Protein', kind: 'min', unit: 'g' },
    { key: 'fiber_g', label: 'Fiber', kind: 'min', unit: 'g' },
    { key: 'sat_fat_g', label: 'Saturated fat', kind: 'max', unit: 'g' },
    { key: 'sodium_mg', label: 'Sodium', kind: 'max', unit: 'mg' },
    { key: 'calcium_mg', label: 'Calcium', kind: 'min', unit: 'mg' },
    { key: 'iron_mg', label: 'Iron', kind: 'min', unit: 'mg' },
    { key: 'potassium_mg', label: 'Potassium', kind: 'min', unit: 'mg' },
    { key: 'magnesium_mg', label: 'Magnesium', kind: 'min', unit: 'mg' },
    { key: 'zinc_mg', label: 'Zinc', kind: 'min', unit: 'mg' },
    { key: 'vit_a_rae_ug', label: 'Vitamin A', kind: 'min', unit: 'µg' },
    { key: 'vit_c_mg', label: 'Vitamin C', kind: 'min', unit: 'mg' },
    { key: 'vit_d_ug', label: 'Vitamin D', kind: 'min', unit: 'µg' },
    { key: 'vit_b12_ug', label: 'Vitamin B12', kind: 'min', unit: 'µg' },
    { key: 'folate_ug', label: 'Folate', kind: 'min', unit: 'µg' },
];

/** Nutrient keys that take a target or a limit: every check measured in an amount. */
export const NUTRITION_REPORT_KEYS: ReadonlyArray<string> = CHECKS
    .filter(check => check.kind !== 'macroPercent')
    .map(check => check.key);

const TOLERANCE_PERCENT = 20;
const MEALS_PER_DAY = 3;

/**
 * Validates caller-supplied arguments. Keys are matched against the known
 * list and values must be finite positive numbers: the result is written into
 * template source, so nothing unchecked may pass.
 */
export function parseNutritionReportArgs(
    raw: { targets?: unknown; limits?: unknown; standard?: unknown }
): NutritionReportArgs | { error: string } {
    const known = NUTRITION_REPORT_KEYS.join(', ');
    const args: NutritionReportArgs = {};
    if (raw.targets !== undefined) {
        if (typeof raw.targets !== 'object' || !raw.targets || Array.isArray(raw.targets)) {
            return { error: 'targets must be an object of nutrient key to daily amount, e.g. {"kcal": 1800, "fiber_g": 30}.' };
        }
        const targets: Record<string, number> = {};
        for (const [key, value] of Object.entries(raw.targets)) {
            if (!NUTRITION_REPORT_KEYS.includes(key)) {
                return { error: `Unknown target '${key.slice(0, 40)}'. Known keys: ${known}.` };
            }
            if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
                return { error: `Target ${key} must be a number above 0.` };
            }
            targets[key] = value;
        }
        if (Object.keys(targets).length > 0) {
            args.targets = targets;
        }
    }
    if (raw.limits !== undefined) {
        if (!Array.isArray(raw.limits) || raw.limits.some(key => typeof key !== 'string')) {
            return { error: 'limits must be an array of nutrient keys, e.g. ["kcal"].' };
        }
        const limits: string[] = [];
        for (const key of raw.limits as string[]) {
            if (!NUTRITION_REPORT_KEYS.includes(key)) {
                return { error: `Unknown limit '${key.slice(0, 40)}'. Known keys: ${known}.` };
            }
            if (!limits.includes(key)) {
                limits.push(key);
            }
        }
        if (limits.length > 0) {
            args.limits = limits;
        }
    }
    if (raw.standard !== undefined) {
        const standard = typeof raw.standard === 'string' ? raw.standard.toLowerCase() : '';
        if (!NUTRITION_REPORT_STANDARDS.includes(standard)) {
            return { error: `standard must be one of: ${NUTRITION_REPORT_STANDARDS.join(', ')}.` };
        }
        args.standard = standard;
    }
    return args;
}

/** True when the arguments change anything about the default report. */
export function hasNutritionReportArgs(args: NutritionReportArgs): boolean {
    return args.targets !== undefined || args.limits !== undefined || args.standard !== undefined;
}

/**
 * The built-in nutrition report as template source: a `spec` line built from
 * `args`, then the fixed body. With `digest` the template prints a short
 * plain-text summary in place of the HTML page.
 *
 * `args` must come from {@link parseNutritionReportArgs}.
 */
export function buildNutritionReportTemplate(args: NutritionReportArgs = {}, options: { digest?: boolean } = {}): string {
    const spec = {
        standard: args.standard ?? 'fda',
        tol: TOLERANCE_PERCENT,
        mealsPerDay: MEALS_PER_DAY,
        digest: options.digest === true,
        targets: args.targets ?? {},
        limits: args.limits ?? [],
        checks: CHECKS,
    };
    return '{#- Nutrition report (built-in). -#}\n'
        + `{%- set spec = ${JSON.stringify(spec)} -%}\n`
        + NUTRITION_REPORT_BODY;
}
