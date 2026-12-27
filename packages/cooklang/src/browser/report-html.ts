// *****************************************************************************
// Copyright (C) 2026 cook.md and contributors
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

import * as DOMPurify from '@theia/core/shared/dompurify';

/**
 * Makes the HTML of a report safe to show. `target` is kept: a link with
 * `target="_blank"` opens in the browser, and without it a click does nothing,
 * because the window never navigates away.
 */
export function sanitizeReportHtml(html: string): string {
    return DOMPurify.sanitize(html, { ADD_ATTR: ['target'] });
}
