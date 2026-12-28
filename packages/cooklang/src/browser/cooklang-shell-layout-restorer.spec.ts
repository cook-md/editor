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

enableJSDOM();

import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
try {
    FrontendApplicationConfigProvider.get();
} catch {
    FrontendApplicationConfigProvider.set({});
}

import { expect } from 'chai';
import { WidgetDescription } from '@theia/core/lib/browser/shell/shell-layout-restorer';
import { CooklangShellLayoutRestorer } from './cooklang-shell-layout-restorer';
import { IMAGE_VIEWER_WIDGET_ID } from './image-viewer-widget';
import { MENU_PREVIEW_WIDGET_ID } from './menu-preview-widget';
import { RECIPE_PREVIEW_WIDGET_ID } from './recipe-preview-widget';
import { REPORT_WIDGET_ID } from './report-widget-types';

describe('CooklangShellLayoutRestorer.sanitize', () => {

    const descriptionOf = (factoryId: string, options: object): WidgetDescription => ({ constructionOptions: { factoryId, options } });

    it('drops configJson from a report description without mutating the input', () => {
        const input = descriptionOf(REPORT_WIDGET_ID, { uri: 'file:///a.cook', configJson: '{"nutritionToken":"secret"}' });
        const result = CooklangShellLayoutRestorer.sanitize(input);
        expect(result).to.not.equal(input);
        expect(result.constructionOptions.options).to.deep.equal({ kind: 'navigatable', uri: 'file:///a.cook' });
        expect((input.constructionOptions.options as { configJson?: string }).configJson).to.equal('{"nutritionToken":"secret"}');
    });

    it('returns the same object when a report description is up to date', () => {
        const input = descriptionOf(REPORT_WIDGET_ID, { kind: 'navigatable', uri: 'file:///a.cook' });
        expect(CooklangShellLayoutRestorer.sanitize(input)).to.equal(input);
    });

    // Without the marker the restored tab would not follow a rename, and
    // opening the same file again would create a second widget next to it.
    for (const factoryId of [RECIPE_PREVIEW_WIDGET_ID, MENU_PREVIEW_WIDGET_ID, IMAGE_VIEWER_WIDGET_ID, REPORT_WIDGET_ID]) {
        it(`marks a ${factoryId} from an older layout as navigatable`, () => {
            const result = CooklangShellLayoutRestorer.sanitize(descriptionOf(factoryId, { uri: 'file:///a.cook' }));
            expect(result.constructionOptions.options).to.deep.equal({ kind: 'navigatable', uri: 'file:///a.cook' });
        });
    }

    it('leaves other factories untouched', () => {
        const input = descriptionOf('other-widget', { configJson: 'x' });
        expect(CooklangShellLayoutRestorer.sanitize(input)).to.equal(input);
    });
});
