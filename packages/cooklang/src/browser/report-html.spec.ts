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

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import { sanitizeReportHtml } from './report-html';

disableJSDOM();

describe('sanitizeReportHtml', () => {
    let cleanup: () => void;
    before(() => { cleanup = enableJSDOM(); });
    after(() => cleanup());

    it('keeps the target of a link, which opens it in the browser', () => {
        const link = '<a href="https://example.org/paper" target="_blank" rel="noopener">Paper</a>';
        const host = document.createElement('div');
        host.innerHTML = sanitizeReportHtml(link);
        const a = host.querySelector('a')!;
        expect(a.getAttribute('href')).to.equal('https://example.org/paper');
        expect(a.getAttribute('target')).to.equal('_blank');
    });

    it('still removes scripts, handlers and script links', () => {
        const html = sanitizeReportHtml('<p onclick="x()">Hi</p><script>x()</script><a href="javascript:x()" target="_blank">No</a>');
        expect(html).to.contain('Hi');
        expect(html).not.to.match(/onclick|<script|javascript:/);
    });
});
