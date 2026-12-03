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
try {
    FrontendApplicationConfigProvider.get();
} catch {
    FrontendApplicationConfigProvider.set({});
}

import { expect } from 'chai';
import { CommandHandler, CommandRegistry } from '@theia/core/lib/common/command';
import { EditorCommands, EditorManager, EditorWidget } from '@theia/editor/lib/browser';
import { MonacoEditor } from './monaco-editor';
import { MonacoCommandRegistry } from './monaco-command-registry';
import { MonacoEditorCommandHandlers } from './monaco-command';

disableJSDOM();

class TestMonacoEditorCommandHandlers extends MonacoEditorCommandHandlers {

    readonly handlers = new Map<string, CommandHandler>();
    readonly configuredEol: MonacoEditor[] = [];

    constructor(currentEditor: () => EditorWidget | undefined) {
        super();
        Object.assign(this, {
            monacoCommandRegistry: { registerHandler: () => { } } as unknown as MonacoCommandRegistry,
            commandRegistry: {
                registerHandler: (id: string, handler: CommandHandler) => this.handlers.set(id, handler)
            } as unknown as CommandRegistry,
            editorManager: {
                get currentEditor(): EditorWidget | undefined {
                    return currentEditor();
                }
            } as unknown as EditorManager
        });
        this.registerEditorCommandHandlers();
    }

    protected override configureEol(editor: MonacoEditor): void {
        this.configuredEol.push(editor);
    }
}

describe('MonacoEditorCommandHandlers', () => {

    // Sentry EDITOR-1E: the status bar shows Spaces/LF for the current editor even when no
    // Monaco editor has had focus yet (a recipe opened straight into its preview).
    it('runs the status bar line-ending command on the current editor', () => {
        const editor = Object.create(MonacoEditor.prototype) as MonacoEditor;
        const handlers = new TestMonacoEditorCommandHandlers(() => ({ editor }) as unknown as EditorWidget);
        const handler = handlers.handlers.get(EditorCommands.CONFIG_EOL.id)!;

        expect(handler.isEnabled!()).to.equal(true);
        handler.execute();

        expect(handlers.configuredEol).to.deep.equal([editor]);
    });

    it('disables the indentation and line-ending commands without a current editor', () => {
        const handlers = new TestMonacoEditorCommandHandlers(() => undefined);

        for (const command of [EditorCommands.CONFIG_EOL, EditorCommands.CONFIG_INDENTATION,
            EditorCommands.INDENT_USING_SPACES, EditorCommands.INDENT_USING_TABS]) {
            expect(handlers.handlers.get(command.id)?.isEnabled!(), command.id).to.equal(false);
        }
    });
});
