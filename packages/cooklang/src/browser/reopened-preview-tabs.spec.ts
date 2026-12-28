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

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
enableJSDOM();
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
// Other specs in the same mocha run may have set it already.
try {
    FrontendApplicationConfigProvider.get();
} catch {
    FrontendApplicationConfigProvider.set({});
}

import { expect } from 'chai';
import URI from '@theia/core/lib/common/uri';
import { WidgetFactory, WidgetManager } from '@theia/core/lib/browser';
import { BaseWidget } from '@theia/core/lib/browser/widgets/widget';
import { MenuPreviewContribution } from './menu-preview-contribution';
import { MENU_PREVIEW_WIDGET_ID } from './menu-preview-widget';
import { PreviewTabManager, PreviewTabOpenerOptions } from './preview-tab-manager';
import { RecipePreviewContribution } from './recipe-preview-contribution';
import { RECIPE_PREVIEW_WIDGET_ID } from './recipe-preview-widget';

const SINGLE_CLICK: PreviewTabOpenerOptions = { preview: true };

/** Stands in for a real preview, whose services do not matter to its tab. */
class PreviewStub extends BaseWidget {
    attached = false;
    override get isAttached(): boolean {
        return this.attached;
    }
}

describe('Opening a preview that is already open', () => {

    const contributions: Array<[string, URI, () => MenuPreviewContribution | RecipePreviewContribution]> = [
        ['menu', new URI('file:///ws/Week.menu'), () => new MenuPreviewContribution()],
        ['recipe', new URI('file:///ws/Soup.cook'), () => new RecipePreviewContribution()],
    ];

    for (const [name, uri, create] of contributions) {

        describe(`for a ${name}`, () => {

            let previewTabs: PreviewTabManager;
            let open: (options?: PreviewTabOpenerOptions) => Promise<BaseWidget>;

            beforeEach(() => {
                const factories: WidgetFactory[] = [MENU_PREVIEW_WIDGET_ID, RECIPE_PREVIEW_WIDGET_ID]
                    .map(id => ({ id, createWidget: () => new PreviewStub() }));
                const widgetManager = Object.assign(new WidgetManager(), {
                    factoryProvider: { getContributions: () => factories }, logger: console
                });
                previewTabs = Object.assign(new PreviewTabManager(), {
                    preferenceService: { get: (_name: string, defaultValue: boolean) => defaultValue }
                });
                const contribution = Object.assign(create(), {
                    widgetManager,
                    previewTabs,
                    shell: {
                        addWidget: async (widget: PreviewStub) => { widget.attached = true; },
                        activateWidget: async () => undefined
                    }
                });
                open = options => contribution.open(uri, options) as Promise<BaseWidget>;
            });

            const isReusable = (): boolean => previewTabs.placement().mode === 'tab-replace';

            it('keeps a tab of its own when the file is single-clicked', async () => {
                const first = await open();
                const second = await open(SINGLE_CLICK);

                expect(second).to.equal(first);
                expect(isReusable()).to.be.false;
            });

            it('keeps the reusable tab reusable when the file is single-clicked again', async () => {
                await open(SINGLE_CLICK);
                await open(SINGLE_CLICK);

                expect(isReusable()).to.be.true;
            });
        });
    }
});
