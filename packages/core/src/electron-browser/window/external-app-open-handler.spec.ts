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

import { expect } from 'chai';
import URI from '../../common/uri';
import { FileUri } from '../../common/file-uri';
import { ExternalAppOpenHandler } from './external-app-open-handler';

describe('ExternalAppOpenHandler', () => {

    const globals = globalThis as { window?: { electronTheiaCore?: unknown } };
    let ownWindow: boolean;
    let previousApi: unknown;
    let opened: string[];

    beforeEach(() => {
        ownWindow = !globals.window;
        if (ownWindow) {
            globals.window = {};
        }
        previousApi = globals.window!.electronTheiaCore;
        opened = [];
        globals.window!.electronTheiaCore = { openWithSystemApp: (location: string) => opened.push(location) };
    });

    afterEach(() => {
        if (ownWindow) {
            delete globals.window;
        } else {
            globals.window!.electronTheiaCore = previousApi;
        }
    });

    // Sentry EDITOR-28: a file URL for a non-ASCII Windows path failed with "Failed to open: ... (0x2)".
    it('sends a file system path, not a URL, for files', async () => {
        const uri = new URI('file:///d:/Recettes cuisine, cosmétiques, ménage/tarte.pdf');

        await new ExternalAppOpenHandler().open(uri);

        expect(opened).to.deep.equal([FileUri.fsPath(uri)]);
        expect(opened[0]).to.not.match(/^file:/);
        expect(opened[0]).to.contain('cosmétiques');
    });

    it('keeps the host of a network share path', async () => {
        const uri = new URI('file://syn/cookbooks/Dinner/menu.pdf');

        await new ExternalAppOpenHandler().open(uri);

        expect(opened).to.deep.equal([FileUri.fsPath(uri)]);
        expect(opened[0]).to.match(/^[\\/]{2}syn[\\/]cookbooks/);
    });

    it('sends the whole URI for other schemes', async () => {
        await new ExternalAppOpenHandler().open(new URI('vscode://cook-md.editor/callback?code=1'));

        expect(opened).to.deep.equal(['vscode://cook-md.editor/callback?code=1']);
    });
});
