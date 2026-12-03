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
const disableJSDOM = enableJSDOM();

import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
FrontendApplicationConfigProvider.set({});

import { expect } from 'chai';
import URI from '@theia/core/lib/common/uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileDeleteOptions, FileOperationError, FileOperationResult } from '@theia/filesystem/lib/common/files';
import { WorkspaceDeleteHandler } from './workspace-delete-handler';

disableJSDOM();

class TestWorkspaceDeleteHandler extends WorkspaceDeleteHandler {

    readonly deleteCalls: Array<{ uri: string, useTrash: boolean | undefined }> = [];
    permanentDeleteConfirmations = 0;

    constructor(failures: Array<Error | undefined>) {
        super();
        const fileService = <FileService>{
            delete: async (uri: URI, options?: Partial<FileDeleteOptions>): Promise<void> => {
                this.deleteCalls.push({ uri: uri.toString(), useTrash: options?.useTrash });
                const failure = failures.shift();
                if (failure) {
                    throw failure;
                }
            }
        };
        Object.assign(this, { fileService });
    }

    permanently(uri: URI): Promise<void> {
        return this.deleteFilePermanently(uri, { recursive: true, useTrash: false });
    }

    toTrash(uri: URI): Promise<void> {
        return this.moveFileToTrash(uri, { recursive: true, useTrash: true });
    }

    protected override async confirmDeletePermanently(): Promise<boolean> {
        this.permanentDeleteConfirmations++;
        return true;
    }
}

const notFound = (): FileOperationError =>
    new FileOperationError("Unable to delete nonexistent file 'Dinner/Sopes.cook'", FileOperationResult.FILE_NOT_FOUND);

describe('WorkspaceDeleteHandler', () => {

    const uri = new URI('file:///recipes/Dinner/Sopes.cook');

    // Sentry EDITOR-15: the explorer on a network share listed files that were already gone.
    it('treats a file that is already gone as deleted', async () => {
        const handler = new TestWorkspaceDeleteHandler([notFound()]);

        await handler.permanently(uri);

        expect(handler.deleteCalls).to.deep.equal([{ uri: uri.toString(), useTrash: false }]);
    });

    it('rejects other permanent-delete failures instead of leaving them unhandled', async () => {
        const handler = new TestWorkspaceDeleteHandler([new Error('EACCES')]);

        let error: unknown;
        await handler.permanently(uri).catch(e => error = e);

        expect((error as Error | undefined)?.message).to.equal('EACCES');
    });

    it('does not offer to delete permanently when the file is already gone', async () => {
        const handler = new TestWorkspaceDeleteHandler([notFound()]);

        await handler.toTrash(uri);

        expect(handler.permanentDeleteConfirmations).to.equal(0);
        expect(handler.deleteCalls).to.have.length(1);
    });

    it('still offers to delete permanently when the trash fails', async () => {
        const handler = new TestWorkspaceDeleteHandler([new Error('Trash is not available')]);

        await handler.toTrash(uri);

        expect(handler.permanentDeleteConfirmations).to.equal(1);
        expect(handler.deleteCalls).to.deep.equal([
            { uri: uri.toString(), useTrash: true },
            { uri: uri.toString(), useTrash: false }
        ]);
    });
});
