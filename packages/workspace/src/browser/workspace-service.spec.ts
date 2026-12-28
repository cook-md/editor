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
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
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
import { WorkspaceService } from './workspace-service';

describe('WorkspaceService', () => {

    // Sentry EDITOR-1W: a click on a recent folder that is gone did nothing.
    it('tells the user when the folder to open no longer exists', async () => {
        const errors: string[] = [];
        const service = Object.assign(new WorkspaceService(), {
            fileService: { resolve: async () => { throw new Error('not found'); } },
            labelProvider: { getLongName: (uri: URI) => uri.path.toString() },
            messageService: { error: async (message: string) => { errors.push(message); } }
        });

        await service.openWorkspace(new URI('file:///recipes/[Old](command:b)'));

        expect(errors).to.have.length(1);
        expect(errors[0]).to.contain('/recipes/\\[Old\\]\\(command:b\\)');
    });
});
