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

import { injectable, inject, postConstruct, interfaces } from '@theia/core/shared/inversify';
import { Message } from '@theia/core/shared/@lumino/messaging';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Navigatable } from '@theia/core/lib/browser/navigatable-types';
import { EditorManager } from '@theia/editor/lib/browser';
import { MonacoWorkspace } from '@theia/monaco/lib/browser/monaco-workspace';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import URI from '@theia/core/lib/common/uri';
import * as React from '@theia/core/shared/react';
import { CooklangLanguageService, COOKLANG_LANGUAGE_ID } from '../common';
import { MenuParseResult, MenuRecipeReferenceItem } from '../common/menu-types';
import { MenuView } from './menu-preview-components';
import { RecipeNavigator } from './recipe-navigator';
import { CooklangOutletService } from './cooklang-outlet-service';
import { CooklangOutlets } from './cooklang-outlets';
import { HoverService } from '@theia/core/lib/browser/hover-service';
import { SubscriptionFrontendService } from '@theia/cooklang-account/lib/browser/subscription-frontend-service';
import { MenuRecipeOutletInfo, PreviewBadge, PreviewOutletContext } from '../common/cooklang-outlet-context';
import { PreviewBadgeController } from './preview-badge-controller';
import { PreviewExportDocument, PreviewExportRenderer } from './preview-export-renderer';

import '../../src/browser/style/menu-preview.css';

// ---------------------------------------------------------------------------
// Public constants and helpers
// ---------------------------------------------------------------------------

export const MENU_PREVIEW_WIDGET_ID = 'menu-preview-widget';

/**
 * Constructs a unique widget ID for a preview panel tied to a specific URI.
 */
export function createMenuPreviewWidgetId(uri: URI): string {
    return `${MENU_PREVIEW_WIDGET_ID}:${uri.toString()}`;
}

// ---------------------------------------------------------------------------
// MenuPreviewWidget
// ---------------------------------------------------------------------------

@injectable()
export class MenuPreviewWidget extends ReactWidget implements Navigatable {

    @inject(CooklangLanguageService)
    protected readonly service: CooklangLanguageService;

    @inject(MonacoWorkspace)
    protected readonly monacoWorkspace: MonacoWorkspace;

    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(EditorManager)
    protected readonly editorManager: EditorManager;

    @inject(RecipeNavigator)
    protected readonly navigator: RecipeNavigator;

    @inject(CooklangOutletService)
    protected readonly outlets: CooklangOutletService;

    @inject(HoverService)
    protected readonly hoverService: HoverService;

    @inject(SubscriptionFrontendService)
    protected readonly subscriptions: SubscriptionFrontendService;

    @inject(PreviewExportRenderer)
    protected readonly exportRenderer: PreviewExportRenderer;

    protected uri: URI;
    protected menuResult: MenuParseResult | undefined;
    protected parseErrors: string[] = [];
    protected debounceTimer: ReturnType<typeof setTimeout> | undefined;
    protected scale = 1;
    protected parseSequence = 0;

    /** Created in `init`, once `outlets` and `hoverService` are injected. */
    protected badgeController: PreviewBadgeController;

    @postConstruct()
    protected init(): void {
        this.addClass('theia-menu-preview');
        this.node.tabIndex = 0;
        this.scrollOptions = {
            suppressScrollX: true,
            minScrollbarLength: 35,
        };
        this.listenToDocumentChanges();
        this.badgeController = new PreviewBadgeController(this.outlets, this.hoverService, {
            outlet: CooklangOutlets.MENU_PREVIEW_BADGE,
            element: this.node,
            context: () => this.menuResult && this.menuResult.sections.length > 0 ? this.previewContext() : undefined,
            isVisible: () => this.isVisible,
            uri: () => this.uri?.toString(),
            onDidChangeBadges: () => this.update(),
        });
        this.toDispose.push(this.badgeController);
        this.toDispose.push(this.outlets.onDidChange(() => {
            this.update();
            this.badgeController.schedule();
        }));
        this.toDispose.push(this.subscriptions.onDidChangeSubscription(() => this.badgeController.schedule()));
    }

    protected override onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        this.node.focus();
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.badgeController.flushStale();
    }

    /** See `RecipePreviewWidget.onAfterAttach`: the first tab in an empty area gets no `after-show`. */
    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        this.badgeController.flushStale();
    }

    protected override onBeforeHide(msg: Message): void {
        super.onBeforeHide(msg);
        this.badgeController.hideHover();
    }

    /**
     * Bind this widget to a source `.menu` file URI and trigger the first parse.
     */
    setUri(uri: URI): void {
        this.uri = uri;
        this.id = createMenuPreviewWidgetId(uri);
        // A reused widget must not keep showing a previous menu's badges, nor
        // let a badge refresh for the old menu land after this switch.
        this.badgeController.reset();
        this.title.label = `Preview: ${uri.path.base}`;
        this.title.caption = `Menu preview for ${uri.toString()}`;
        this.title.closable = true;
        this.title.iconClass = 'codicon codicon-open-preview';
        this.parseCurrentContent();
    }

    // --- Navigatable ---

    getResourceUri(): URI | undefined {
        return this.uri;
    }

    createMoveToUri(resourceUri: URI): URI | undefined {
        return resourceUri;
    }

    // --- Export ---

    /**
     * The menu as a standalone, print-friendly document for print / PDF / PNG
     * export, at the current scale and without the preview's controls (see
     * {@link PreviewExportRenderer}). Resolves to `undefined` while the menu
     * has no sections to show.
     */
    async getExportDocument(): Promise<PreviewExportDocument | undefined> {
        if (!this.menuResult || this.menuResult.sections.length === 0) {
            return undefined;
        }
        return this.exportRenderer.renderMenu({ menu: this.menuResult, uri: this.uri, scale: this.scale });
    }

    // --- Document change listeners ---

    protected listenToDocumentChanges(): void {
        this.toDispose.push(
            this.monacoWorkspace.onDidChangeTextDocument(event => {
                if (
                    event.model.languageId !== COOKLANG_LANGUAGE_ID ||
                    event.model.uri !== this.uri?.toString()
                ) {
                    return;
                }
                this.debouncedParse(event.model.getText());
            })
        );

        this.toDispose.push(
            this.monacoWorkspace.onDidOpenTextDocument(model => {
                if (
                    model.languageId !== COOKLANG_LANGUAGE_ID ||
                    model.uri !== this.uri?.toString()
                ) {
                    return;
                }
                this.parseContent(model.getText());
            })
        );
    }

    // --- Parse helpers ---

    protected debouncedParse(content: string): void {
        if (this.debounceTimer !== undefined) {
            clearTimeout(this.debounceTimer);
        }
        this.debounceTimer = setTimeout(() => {
            this.debounceTimer = undefined;
            this.parseContent(content);
        }, 300);
    }

    protected parseCurrentContent(): void {
        if (!this.uri) {
            return;
        }
        const model = this.monacoWorkspace.getTextDocument(this.uri.toString());
        if (model) {
            this.parseContent(model.getText());
        } else {
            this.fileService.read(this.uri).then(
                content => this.parseContent(content.value),
                err => {
                    this.parseErrors = [`Failed to read file: ${err}`];
                    this.update();
                }
            );
        }
    }

    protected parseContent(content: string): void {
        const sequence = ++this.parseSequence;
        this.service.parseMenu(content, this.scale).then(json => {
            if (this.isDisposed || sequence !== this.parseSequence) {
                return;
            }
            try {
                const result: MenuParseResult = JSON.parse(json);
                this.menuResult = result;
                this.parseErrors = [
                    ...(result.errors ?? []).map(e => e.message),
                    ...(result.warnings ?? []).map(w => w.message),
                ];
            } catch (e) {
                this.menuResult = undefined;
                this.parseErrors = [`Failed to parse response: ${e}`];
                this.badgeController.reset(false);
                this.update();
                return;
            }
            this.update();
            this.badgeController.schedule();
        }).catch(e => {
            if (this.isDisposed || sequence !== this.parseSequence) {
                return;
            }
            this.menuResult = undefined;
            this.parseErrors = [`Parse request failed: ${e}`];
            this.badgeController.reset(false);
            this.update();
        });
    }

    // --- Rendering ---

    protected previewContext(): PreviewOutletContext | undefined {
        if (!this.uri) {
            return undefined;
        }
        return { version: CooklangOutlets.VERSION, ...this.outlets.describe(this.uri), scale: this.scale };
    }

    protected handleRunToolbarItem = (id: string): void => {
        const context = this.previewContext();
        if (context) {
            this.outlets.run(CooklangOutlets.MENU_PREVIEW_TOOLBAR, id, context, this.node);
        }
    };

    protected handleRecipeContextMenu = (item: MenuRecipeReferenceItem, event: React.MouseEvent): void => {
        const context = this.previewContext();
        if (!context) {
            return;
        }
        const recipe: MenuRecipeOutletInfo = { name: item.name.replace(/^\.\//, '') };
        if (typeof item.scale === 'number') {
            recipe.scale = item.scale;
        }
        if (item.unit) {
            recipe.unit = item.unit;
        }
        this.outlets.showContextMenu(CooklangOutlets.MENU_RECIPE_CONTEXT, {
            version: CooklangOutlets.VERSION,
            menuUri: context.uri,
            menuPath: context.path,
            menuScale: context.scale,
            recipe,
        }, event);
    };

    protected handleScaleChange = (newScale: number): void => {
        this.scale = newScale;
        this.parseCurrentContent();
    };

    protected handleNavigateToRecipe = (referencePath: string): void => {
        this.navigator.navigate(referencePath);
    };

    protected handleShowBadgeDetails = (badge: PreviewBadge, target: HTMLElement, immediate: boolean): void => {
        this.badgeController.showDetails(badge, target, immediate);
    };

    protected handleHideBadgeDetails = (): void => {
        this.badgeController.hideDetails();
    };

    protected render(): React.ReactNode {
        if (this.menuResult && this.menuResult.sections.length > 0) {
            const context = this.previewContext();
            const toolbarItems = context ? this.outlets.getItems(CooklangOutlets.MENU_PREVIEW_TOOLBAR, context, this.node) : [];
            return (
                <MenuView
                    menuResult={this.menuResult}
                    fileName={this.uri?.path.base ?? ''}
                    scale={this.scale}
                    onScaleChange={this.handleScaleChange}
                    toolbarItems={toolbarItems}
                    onRunToolbarItem={this.handleRunToolbarItem}
                    onRecipeContextMenu={this.handleRecipeContextMenu}
                    onNavigateToRecipe={this.handleNavigateToRecipe}
                    badges={this.badgeController.badges}
                    badgesPending={this.badgeController.pending}
                    placeholderCount={this.badgeController.placeholderCount}
                    onShowBadgeDetails={this.handleShowBadgeDetails}
                    onHideBadgeDetails={this.handleHideBadgeDetails}
                />
            );
        }

        if (this.parseErrors.length > 0) {
            return (
                <div className='menu-error'>
                    <strong>Parse errors:</strong>
                    <ul>
                        {this.parseErrors.map((msg, idx) => (
                            <li key={idx}>{msg}</li>
                        ))}
                    </ul>
                </div>
            );
        }

        return (
            <div className='menu-empty'>
                Open a <code>.menu</code> file to see its meal plan preview.
            </div>
        );
    }

    // --- Disposal ---

    override dispose(): void {
        if (this.debounceTimer !== undefined) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = undefined;
        }
        super.dispose();
    }
}

// ---------------------------------------------------------------------------
// Factory helper
// ---------------------------------------------------------------------------

/**
 * Create a fully initialised {@link MenuPreviewWidget} bound to `uri`.
 *
 * Uses a child container so each preview panel gets its own widget instance
 * while still inheriting all parent bindings (including CooklangLanguageService
 * and MonacoWorkspace).
 */
export function createMenuPreviewWidget(
    container: interfaces.Container,
    uri: URI
): MenuPreviewWidget {
    const child = container.createChild();
    child.bind(MenuPreviewWidget).toSelf().inTransientScope();
    const widget = child.get(MenuPreviewWidget);
    widget.setUri(uri);
    return widget;
}
