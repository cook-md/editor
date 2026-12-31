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

import { expect } from 'chai';
import {
    NUTRITION_REPORT_ID, NUTRITION_REPORT_KEYS, NutritionReportArgs,
    buildNutritionReportTemplate, hasNutritionReportArgs, parseNutritionReportArgs,
} from './nutrition-report-template';
import { NUTRITION_REPORT_BODY } from './nutrition-report-body';

/** The JSON object written into the template's `spec` line. */
function specOf(template: string): Record<string, unknown> {
    const match = /\{%- set spec = (\{.*\}) -%\}\n/.exec(template);
    if (!match) {
        throw new Error('no spec line');
    }
    return JSON.parse(match[1]);
}

function parsed(raw: { targets?: unknown; limits?: unknown; standard?: unknown }): NutritionReportArgs {
    const result = parseNutritionReportArgs(raw);
    if ('error' in result) {
        throw new Error(result.error);
    }
    return result;
}

function errorOf(raw: { targets?: unknown; limits?: unknown; standard?: unknown }): string {
    const result = parseNutritionReportArgs(raw);
    return 'error' in result ? result.error : '';
}

describe('nutrition report template', () => {

    it('uses the builtin:nutrition id', () => {
        expect(NUTRITION_REPORT_ID).to.equal('builtin:nutrition');
    });

    it('builds a comment, a spec line and the body, with FDA defaults', () => {
        const template = buildNutritionReportTemplate();
        expect(template.startsWith('{#-')).to.equal(true);
        expect(template.endsWith(NUTRITION_REPORT_BODY)).to.equal(true);
        const spec = specOf(template);
        expect(spec.standard).to.equal('fda');
        expect(spec.tol).to.equal(20);
        expect(spec.mealsPerDay).to.equal(3);
        expect(spec.digest).to.equal(false);
        expect(spec.targets).to.deep.equal({});
        expect(spec.limits).to.deep.equal([]);
        expect((spec.checks as unknown[]).length).to.equal(18);
    });

    it('checks every key it accepts a target for', () => {
        const spec = specOf(buildNutritionReportTemplate());
        const checked = (spec.checks as Array<{ key: string; kind: string }>)
            .filter(check => check.kind !== 'macroPercent')
            .map(check => check.key);
        expect(checked).to.deep.equal([...NUTRITION_REPORT_KEYS]);
    });

    it('switches to the text digest on request', () => {
        expect(specOf(buildNutritionReportTemplate({}, { digest: true })).digest).to.equal(true);
    });

    it('writes targets, limits and the standard into the spec line', () => {
        const spec = specOf(buildNutritionReportTemplate({
            targets: { kcal: 1800, fiber_g: 30 }, limits: ['kcal'], standard: 'eu',
        }));
        expect(spec.targets).to.deep.equal({ kcal: 1800, fiber_g: 30 });
        expect(spec.limits).to.deep.equal(['kcal']);
        expect(spec.standard).to.equal('eu');
    });

    it('keeps the body free of anything a template literal would change', () => {
        expect(NUTRITION_REPORT_BODY).to.contain('{%- for part in (ings | batch(500)) -%}');
        expect(NUTRITION_REPORT_BODY).to.contain('{%- if spec.digest is defined and spec.digest -%}');
        expect(NUTRITION_REPORT_BODY.trimEnd().endsWith('{%- endif -%}')).to.equal(true);
    });

    it('lists a food that was found but could not be weighed apart from the unknown ones', () => {
        expect(NUTRITION_REPORT_BODY).to.contain('failure.error.code in ["unit_required", "unknown_unit", "density_unavailable"]');
        expect(NUTRITION_REPORT_BODY).to.contain('Not matched: {{ unmatched | join(", ") }}');
        expect(NUTRITION_REPORT_BODY).to.contain('Found, but the amount has no weight (write it in grams): {{ unweighed | join(", ") }}');
        expect(NUTRITION_REPORT_BODY).to.contain('{% for name in unweighed %}');
    });

    it('withholds the verdict of a plan whose recipes have no servings, in the page and in the digest', () => {
        expect(NUTRITION_REPORT_BODY).to.contain('plan.recipes_without_servings is defined');
        expect(NUTRITION_REPORT_BODY).to.contain('or (no_servings | length) > 0 or');
        expect(NUTRITION_REPORT_BODY.split('{% elif (no_servings | length) > 0 %}').length).to.equal(2);
        expect(NUTRITION_REPORT_BODY.split('{%- elif (no_servings | length) > 0 %}').length).to.equal(2);
        expect(NUTRITION_REPORT_BODY).to.contain('{% for name in no_servings %}{{ name | escape }}');
    });

    describe('parseNutritionReportArgs', () => {

        it('returns no arguments for an empty object', () => {
            expect(parsed({})).to.deep.equal({});
            expect(hasNutritionReportArgs(parsed({}))).to.equal(false);
            expect(hasNutritionReportArgs(parsed({ targets: {}, limits: [] }))).to.equal(false);
        });

        it('accepts known targets, limits and a standard', () => {
            const args = parsed({ targets: { kcal: 1800, vit_c_mg: 120.5 }, limits: ['kcal', 'sodium_mg'], standard: 'UK' });
            expect(args).to.deep.equal({ targets: { kcal: 1800, vit_c_mg: 120.5 }, limits: ['kcal', 'sodium_mg'], standard: 'uk' });
            expect(hasNutritionReportArgs(args)).to.equal(true);
        });

        it('rejects targets that are not an object of numbers', () => {
            expect(errorOf({ targets: [1800] })).to.contain('targets');
            expect(errorOf({ targets: 'kcal=1800' })).to.contain('targets');
            expect(errorOf({ targets: { kcal: '1800' } })).to.contain('kcal');
            expect(errorOf({ targets: { kcal: 0 } })).to.contain('kcal');
            expect(errorOf({ targets: { kcal: -5 } })).to.contain('kcal');
            expect(errorOf({ targets: { kcal: Number.POSITIVE_INFINITY } })).to.contain('kcal');
        });

        it('rejects an unknown target key and lists the known ones', () => {
            const error = errorOf({ targets: { calories: 1800 } });
            expect(error).to.contain("'calories'");
            expect(error).to.contain('kcal');
            expect(error).to.contain('fiber_g');
        });

        it('rejects limits that are not an array of known keys', () => {
            expect(errorOf({ limits: 'kcal' })).to.contain('limits');
            expect(errorOf({ limits: [1] })).to.contain('limits');
            expect(errorOf({ limits: ['sugar'] })).to.contain("'sugar'");
        });

        it('rejects an unknown standard', () => {
            expect(errorOf({ standard: 'who' })).to.contain('fda');
            expect(errorOf({ standard: 5 })).to.contain('standard');
        });

        it('never lets a key that is not on the list reach the template', () => {
            const hostile = '"} -%}{{ 1 }}';
            expect(errorOf({ targets: { [hostile]: 1 } })).to.not.equal('');
            expect(errorOf({ limits: [hostile] })).to.not.equal('');
        });
    });
});
