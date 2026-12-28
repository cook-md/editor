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
import { Command, CommandHandler, CommandRegistry } from '@theia/core/lib/common/command';
import { Disposable } from '@theia/core/lib/common/disposable';
import URI from '@theia/core/lib/common/uri';
import { MenuPreviewContribution } from './menu-preview-contribution';
import { MenuPreviewWidget } from './menu-preview-widget';

const MENU = new URI('file:///ws/Week.menu');

describe('MenuPreviewContribution', () => {

    let opened: string[];
    let handlers: Map<string, CommandHandler>;

    beforeEach(() => {
        opened = [];
        handlers = new Map();
        const contribution = Object.assign(new MenuPreviewContribution(), {
            // Reports a source that cannot be opened instead of rejecting.
            recipeNavigator: { openSource: async (uri: URI) => { opened.push(uri.toString()); } },
            // The Sentry EDITOR-E signature: the file vanished, the model is invalid.
            editorManager: { open: () => Promise.reject(new Error(`'${MENU.toString()}' is invalid`)) },
            shell: { currentWidget: undefined },
        });
        contribution.registerCommands({
            registerCommand: (command: Command, handler: CommandHandler) => { handlers.set(command.id, handler); return Disposable.NULL; }
        } as unknown as CommandRegistry);
    });

    it('toggling from a preview opens its source through the navigator', async () => {
        const preview = Object.create(MenuPreviewWidget.prototype);
        preview.getResourceUri = () => MENU;

        await handlers.get('cooklang.toggleMenuPreview')!.execute(preview);

        expect(opened).to.deep.equal([MENU.toString()]);
    });

    it('Open Source goes through the navigator', async () => {
        await handlers.get('cooklang.openMenuSource')!.execute(MENU);

        expect(opened).to.deep.equal([MENU.toString()]);
    });
});
