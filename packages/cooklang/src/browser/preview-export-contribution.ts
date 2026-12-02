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

import { injectable, inject } from '@theia/core/shared/inversify';
import { CommandContribution, CommandRegistry, Command } from '@theia/core/lib/common/command';
import { ApplicationShell } from '@theia/core/lib/browser';
import { TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { MessageService } from '@theia/core/lib/common/message-service';
import { nls } from '@theia/core/lib/common/nls';
import { ReportExportService, ReportExportResult } from '../common/report-export-protocol';
import { RecipePreviewWidget } from './recipe-preview-widget';
import { MenuPreviewWidget } from './menu-preview-widget';

export namespace CooklangPreviewExportCommands {
    export const PRINT_RECIPE: Command = Command.toLocalizedCommand({
        id: 'cooklang.recipePreview.print',
        label: 'Cooklang: Print Recipe',
        iconClass: 'cooklang-print-icon'
    }, 'theia/cooklang/printRecipe');
    export const EXPORT_RECIPE_PDF: Command = Command.toLocalizedCommand({
        id: 'cooklang.recipePreview.exportPdf',
        label: 'Cooklang: Export Recipe as PDF',
        iconClass: 'codicon codicon-file-pdf'
    }, 'theia/cooklang/exportRecipePdf');
    export const EXPORT_RECIPE_PNG: Command = Command.toLocalizedCommand({
        id: 'cooklang.recipePreview.exportPng',
        label: 'Cooklang: Export Recipe as PNG',
        iconClass: 'codicon codicon-device-camera'
    }, 'theia/cooklang/exportRecipePng');
    export const PRINT_MENU: Command = Command.toLocalizedCommand({
        id: 'cooklang.menuPreview.print',
        label: 'Cooklang: Print Menu',
        iconClass: 'cooklang-print-icon'
    }, 'theia/cooklang/printMenu');
    export const EXPORT_MENU_PDF: Command = Command.toLocalizedCommand({
        id: 'cooklang.menuPreview.exportPdf',
        label: 'Cooklang: Export Menu as PDF',
        iconClass: 'codicon codicon-file-pdf'
    }, 'theia/cooklang/exportMenuPdf');
    export const EXPORT_MENU_PNG: Command = Command.toLocalizedCommand({
        id: 'cooklang.menuPreview.exportPng',
        label: 'Cooklang: Export Menu as PNG',
        iconClass: 'codicon codicon-device-camera'
    }, 'theia/cooklang/exportMenuPng');
}

type PreviewExportWidget = RecipePreviewWidget | MenuPreviewWidget;
type PreviewExportWidgetType = typeof RecipePreviewWidget | typeof MenuPreviewWidget;
type PreviewExportAction = 'print' | 'pdf' | 'png';

interface PreviewExportCommand {
    command: Command;
    action: PreviewExportAction;
    tooltip: string;
}

/**
 * Print, PDF and PNG export for the recipe and menu previews, through the same
 * `ReportExportService` (and tab toolbar buttons) as reports.
 */
@injectable()
export class PreviewExportContribution implements CommandContribution, TabBarToolbarContribution {

    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(ReportExportService)
    protected readonly exportService: ReportExportService;

    @inject(MessageService)
    protected readonly messageService: MessageService;

    protected readonly recipeCommands: PreviewExportCommand[] = [
        {
            command: CooklangPreviewExportCommands.PRINT_RECIPE,
            action: 'print',
            tooltip: nls.localize('theia/cooklang/printRecipeTooltip', 'Print Recipe'),
        },
        {
            command: CooklangPreviewExportCommands.EXPORT_RECIPE_PDF,
            action: 'pdf',
            tooltip: nls.localize('theia/cooklang/exportRecipePdfTooltip', 'Export Recipe as PDF'),
        },
        {
            command: CooklangPreviewExportCommands.EXPORT_RECIPE_PNG,
            action: 'png',
            tooltip: nls.localize('theia/cooklang/exportRecipePngTooltip', 'Export Recipe as PNG'),
        },
    ];

    protected readonly menuCommands: PreviewExportCommand[] = [
        {
            command: CooklangPreviewExportCommands.PRINT_MENU,
            action: 'print',
            tooltip: nls.localize('theia/cooklang/printMenuTooltip', 'Print Menu'),
        },
        {
            command: CooklangPreviewExportCommands.EXPORT_MENU_PDF,
            action: 'pdf',
            tooltip: nls.localize('theia/cooklang/exportMenuPdfTooltip', 'Export Menu as PDF'),
        },
        {
            command: CooklangPreviewExportCommands.EXPORT_MENU_PNG,
            action: 'png',
            tooltip: nls.localize('theia/cooklang/exportMenuPngTooltip', 'Export Menu as PNG'),
        },
    ];

    registerCommands(registry: CommandRegistry): void {
        this.registerExportCommands(registry, RecipePreviewWidget, this.recipeCommands);
        this.registerExportCommands(registry, MenuPreviewWidget, this.menuCommands);
    }

    registerToolbarItems(toolbar: TabBarToolbarRegistry): void {
        this.registerToolbarItemsFor(toolbar, RecipePreviewWidget, this.recipeCommands);
        this.registerToolbarItemsFor(toolbar, MenuPreviewWidget, this.menuCommands);
    }

    protected registerExportCommands(
        registry: CommandRegistry,
        widgetType: PreviewExportWidgetType,
        commands: PreviewExportCommand[]
    ): void {
        for (const { command, action } of commands) {
            registry.registerCommand(command, {
                execute: (arg?: unknown) => this.run(action, this.getWidget(widgetType, arg)),
                isEnabled: (arg?: unknown) => this.getWidget(widgetType, arg) !== undefined,
                isVisible: (arg?: unknown) => this.getWidget(widgetType, arg) !== undefined,
            });
        }
    }

    protected registerToolbarItemsFor(
        toolbar: TabBarToolbarRegistry,
        widgetType: PreviewExportWidgetType,
        commands: PreviewExportCommand[]
    ): void {
        for (const { command, tooltip } of commands) {
            toolbar.registerItem({
                id: command.id + '.toolbar',
                command: command.id,
                tooltip,
                isVisible: widget => widget instanceof widgetType,
            });
        }
    }

    /**
     * The preview a command applies to: the toolbar passes its widget; the
     * command palette falls back to the main area's current tab. That is
     * `getCurrentWidget('main')` and not `currentWidget`, which never reports a
     * preview because previews do not keep focus the way editors do.
     */
    protected getWidget(widgetType: PreviewExportWidgetType, arg?: unknown): PreviewExportWidget | undefined {
        if (arg instanceof widgetType) {
            return arg;
        }
        const current = this.shell.getCurrentWidget('main');
        return current instanceof widgetType ? current : undefined;
    }

    protected async run(action: PreviewExportAction, widget: PreviewExportWidget | undefined): Promise<void> {
        try {
            const document = await widget?.getExportDocument();
            if (!document) {
                return;
            }
            if (action === 'print') {
                await this.exportService.print(document.html);
            } else if (action === 'pdf') {
                this.report(await this.exportService.exportPdf(document.html, document.defaultFileName));
            } else {
                this.report(await this.exportService.exportPng(document.html, document.defaultFileName));
            }
        } catch (error) {
            this.showError(error instanceof Error ? error.message : String(error));
        }
    }

    protected report(result: ReportExportResult): void {
        if (result.error) {
            this.showError(result.error);
        }
    }

    protected showError(message: string): void {
        this.messageService.error(nls.localize('theia/cooklang/exportPreviewFailed', 'Export failed: {0}', message));
    }
}
