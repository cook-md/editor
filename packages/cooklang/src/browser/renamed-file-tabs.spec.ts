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
import { Widget, WidgetFactory, WidgetManager } from '@theia/core/lib/browser';
import { BaseWidget } from '@theia/core/lib/browser/widgets/widget';
import { NavigatableWidget } from '@theia/core/lib/browser/navigatable-types';
import { FileOperation } from '@theia/filesystem/lib/common/files';
import { FileSystemFrontendContribution } from '@theia/filesystem/lib/browser/filesystem-frontend-contribution';
import { UserFileOperationEvent } from '@theia/filesystem/lib/browser/file-service';
import { ImageViewerContribution } from './image-viewer-contribution';
import { IMAGE_VIEWER_WIDGET_ID } from './image-viewer-widget';
import { MenuPreviewContribution } from './menu-preview-contribution';
import { MENU_PREVIEW_WIDGET_ID } from './menu-preview-widget';
import { RecipePreviewContribution } from './recipe-preview-contribution';
import { RECIPE_PREVIEW_WIDGET_ID } from './recipe-preview-widget';
import { REPORT_WIDGET_ID, ReportWidgetOptions } from './report-widget-types';
import { ReportWidgetPresenter } from './report-widget-presenter';

/** Stands in for the real tabs, whose services do not matter to a rename. */
class TabStub extends BaseWidget {
    constructor(factoryId: string, protected readonly uri: URI) {
        super();
        this.id = `${factoryId}:${uri.toString()}`;
    }
    getResourceUri(): URI {
        return this.uri;
    }
    createMoveToUri(resourceUri: URI): URI {
        return resourceUri;
    }
    setOptions(): void { }
}

/** The parts of the shell a rename and an open touch, over a plain list of tabs. */
class ShellStub {
    readonly widgets: Widget[] = [];
    activeWidget: Widget | undefined;

    async addWidget(widget: Widget): Promise<void> {
        if (!this.widgets.includes(widget)) {
            this.widgets.push(widget);
        }
    }
    async activateWidget(id: string): Promise<void> {
        this.activeWidget = this.widgets.find(widget => widget.id === id);
    }
    async revealWidget(): Promise<void> { }
    async closeWidget(id: string): Promise<void> {
        const [closed] = this.widgets.splice(this.widgets.findIndex(widget => widget.id === id), 1);
        closed.dispose();
    }
    getAreaFor(): string {
        return 'main';
    }
    get openUris(): string[] {
        return this.widgets.map(widget => (widget as NavigatableWidget).getResourceUri()!.toString());
    }
}

interface MoveInternals {
    applyMove(resourceUri: URI, widget: NavigatableWidget, event: UserFileOperationEvent): Promise<void>;
}

describe('Tabs showing a renamed file', () => {

    let shell: ShellStub;
    let widgetManager: WidgetManager;

    beforeEach(() => {
        shell = new ShellStub();
        const factories: WidgetFactory[] = [RECIPE_PREVIEW_WIDGET_ID, MENU_PREVIEW_WIDGET_ID, IMAGE_VIEWER_WIDGET_ID, REPORT_WIDGET_ID]
            .map(id => ({ id, createWidget: (options: { uri: string }) => new TabStub(id, new URI(options.uri)) }));
        widgetManager = new WidgetManager();
        Object.assign(widgetManager, { factoryProvider: { getContributions: () => factories }, logger: console });
    });

    const inject = <T extends object>(target: T): T => Object.assign(target, {
        shell,
        widgetManager,
        previewTabs: { placement: () => ({ area: 'main' }), apply: () => { } }
    });

    /** Rename `source` the way the file service reports it to Theia's own handler. */
    async function rename(source: URI, target: URI): Promise<void> {
        const handler = Object.create(FileSystemFrontendContribution.prototype) as FileSystemFrontendContribution & MoveInternals;
        Object.assign(inject(handler), { moveSnapshots: new Map() });
        const event = { operation: FileOperation.MOVE, source, target } as unknown as UserFileOperationEvent;
        for (const [uri, widget] of [...NavigatableWidget.get(shell.widgets)]) {
            await handler.applyMove(uri, widget, event);
        }
    }

    const cases: Array<[string, string, (uri: URI) => Promise<unknown>]> = [
        ['a menu preview', 'menu', uri => inject(new MenuPreviewContribution()).open(uri)],
        ['a recipe preview', 'cook', uri => inject(new RecipePreviewContribution()).open(uri)],
        ['an image', 'png', uri => inject(new ImageViewerContribution()).open(uri)],
        ['a report', 'cook', uri => inject(new ReportWidgetPresenter()).show(
            { uri: uri.toString(), templateId: 'cost', templateLabel: 'Cost' } as ReportWidgetOptions
        )],
    ];

    for (const [name, extension, open] of cases) {
        // Sentry EDITOR-E: the tab kept the old URI, which no longer opens.
        it(`${name} follows the file to its new name`, async () => {
            await open(new URI(`file:///ws/Chrismas.${extension}`));

            await rename(new URI(`file:///ws/Chrismas.${extension}`), new URI(`file:///ws/Christmas.${extension}`));

            expect(shell.openUris).to.deep.equal([`file:///ws/Christmas.${extension}`]);
        });

        it(`${name} follows its folder to a new name`, async () => {
            await open(new URI(`file:///ws/Old/a.${extension}`));

            await rename(new URI('file:///ws/Old'), new URI('file:///ws/New'));

            expect(shell.openUris).to.deep.equal([`file:///ws/New/a.${extension}`]);
        });
    }
});
