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

import { PluginReportFailureReason } from './plugin-report-types';

/** A render failure the user fixes by signing in or by changing plan. */
export type ReportAccessProblem = 'unauthenticated' | 'forbidden';

/**
 * Classifies a report render failure by its message text. The auth, transport
 * and "unavailable"/server wording comes from the fixed error templates in
 * `cookmd-nutrition-client`, but a subscription-required error carries the
 * server's own wording, and the `\b40[23]\b` check is defensive for status
 * codes that may show up in future messages rather than one seen today.
 */
export function classifyReportFailure(message: string): PluginReportFailureReason {
    if (/authentication required|unauthori[sz]ed/i.test(message)) {
        return 'unauthenticated';
    }
    if (/subscription|payment required|forbidden|\b40[23]\b/i.test(message)) {
        return 'forbidden';
    }
    if (/transport error|unavailable/i.test(message)) {
        return 'network';
    }
    if (/server error/i.test(message)) {
        return 'server';
    }
    return 'template';
}

/**
 * The access problem behind a render failure, if that is what it is. Only the
 * first line is read: the engine appends the template source and its
 * variables to an error, and words such as "subscription" in a template must
 * not turn a template mistake into a plan notice.
 */
export function reportAccessProblem(message: string | undefined): ReportAccessProblem | undefined {
    if (!message) {
        return undefined;
    }
    const reason = classifyReportFailure(message.replace(/^Error: /, '').split('\n')[0]);
    return reason === 'unauthenticated' || reason === 'forbidden' ? reason : undefined;
}

/**
 * A plain sentence for an access problem, for a caller that cannot fix it by
 * changing the template (the AI tools return it in place of the raw error).
 */
export function reportAccessMessage(problem: ReportAccessProblem): string {
    return problem === 'unauthenticated'
        ? 'Nutrition data needs a cook.md account on Cook Basic or Pro, and the user is not signed in. '
            + 'Tell the user to sign in from the Account panel. Do not retry and do not rewrite the template.'
        : 'Nutrition data needs Cook Basic or Pro, and the user\'s plan does not include it. '
            + 'Tell the user; plans are in the Account panel. Do not retry and do not rewrite the template.';
}
