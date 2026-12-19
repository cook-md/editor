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
import { classifyReportFailure, reportAccessMessage, reportAccessProblem } from './report-access';

describe('report access', () => {

    it('classifies failures by their message', () => {
        expect(classifyReportFailure('authentication required: sign in to cook.md')).to.equal('unauthenticated');
        expect(classifyReportFailure('Unauthorized')).to.equal('unauthenticated');
        expect(classifyReportFailure('subscription required: active plan needed (https://cook.md/pricing)')).to.equal('forbidden');
        expect(classifyReportFailure('transport error: connection refused')).to.equal('network');
        expect(classifyReportFailure('nutrition service unavailable')).to.equal('network');
        expect(classifyReportFailure('server error: 500')).to.equal('server');
        expect(classifyReportFailure('syntax error: unexpected `}` (in report:3)')).to.equal('template');
    });

    it('reports an access problem only for sign-in and plan failures', () => {
        expect(reportAccessProblem('authentication required: sign in')).to.equal('unauthenticated');
        expect(reportAccessProblem('subscription required: plan needed')).to.equal('forbidden');
        expect(reportAccessProblem('transport error: timeout')).to.equal(undefined);
        expect(reportAccessProblem('unknown function: nope')).to.equal(undefined);
        expect(reportAccessProblem(undefined)).to.equal(undefined);
        expect(reportAccessProblem('')).to.equal(undefined);
    });

    it('reads only the first line, as the engine prints it', () => {
        const signedOut = 'Error: authentication required: missing or invalid API key\n\n'
            + '------ base ------\n   8 > {%- set agg = aggregate_nutrition(part) -%}\n';
        expect(reportAccessProblem(signedOut)).to.equal('unauthenticated');
        const templateMistake = 'Error: syntax error: unexpected end of input (in base:3)\n\n'
            + '------ base ------\n   2 | {# 403 forbidden: subscription check #}\n   3 > {{ oops\n';
        expect(reportAccessProblem(templateMistake)).to.equal(undefined);
    });

    it('words each problem for a caller that should stop', () => {
        for (const problem of ['unauthenticated', 'forbidden'] as const) {
            const message = reportAccessMessage(problem);
            expect(message).to.contain('Cook Basic or Pro');
            expect(message).to.contain('Do not retry');
        }
        expect(reportAccessMessage('unauthenticated')).to.contain('not signed in');
        expect(reportAccessMessage('forbidden')).to.contain('plan');
    });
});
