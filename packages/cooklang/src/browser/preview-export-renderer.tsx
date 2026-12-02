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

import { injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { flushSync } from '@theia/core/shared/react-dom';
import { createRoot } from '@theia/core/shared/react-dom/client';
import { nls } from '@theia/core/lib/common/nls';
import URI from '@theia/core/lib/common/uri';
import { Recipe } from '../common/recipe-types';
import { MenuParseResult } from '../common/menu-types';
import { ResolvedRecipeImages, mapRecipeImages } from '../common/recipe-images';
import { RecipeView } from './recipe-preview-components';
import { MenuView } from './menu-preview-components';
import { buildReportExportDocument } from './report-export-document';
import { PREVIEW_EXPORT_CSS, PREVIEW_EXPORT_ROOT_CLASS, PREVIEW_EXPORT_SCALE_CLASS } from './preview-export-document';

/** A standalone HTML document plus the file name the save dialog suggests. */
export interface PreviewExportDocument {
    html: string;
    defaultFileName: string;
}

export interface RecipeExportOptions {
    recipe: Recipe;
    /** The recipe's display name: its `title:` metadata, or the file name. */
    title: string;
    scale: number;
    /** The preview's image sources (`blob:` for local files, remote URLs as-is). */
    images: ResolvedRecipeImages;
}

export interface MenuExportOptions {
    /** The parsed menu, already scaled by the native parser. */
    menu: MenuParseResult;
    uri: URI;
    scale: number;
}

const noop = (): void => { };

/**
 * Turns a recipe or menu preview into a standalone, print-friendly HTML
 * document for `ReportExportService` (print, PDF, PNG).
 *
 * The view is rendered afresh from the widget's state rather than cloned from
 * the open pane: a clone would carry live state (a running timer shows its
 * countdown instead of its duration) and controls that mean nothing on paper
 * (the scale input, the plugin action bar and badges). Without a timer binding
 * or link opener, `RecipeView` and `MenuView` fall back to plain markup.
 */
@injectable()
export class PreviewExportRenderer {

    /** Longest edge, in pixels, an inlined image is scaled down to. */
    static readonly MAX_IMAGE_EDGE = 1600;

    /** JPEG quality for inlined images. */
    static readonly IMAGE_QUALITY = 0.88;

    /** Interactive parts of the views that have no place in a printout. */
    protected static readonly INTERACTIVE_SELECTOR = '.recipe-header-actions, .menu-header-actions, .codicon';

    async renderRecipe(options: RecipeExportOptions): Promise<PreviewExportDocument> {
        const images = await mapRecipeImages(options.images, src => this.inlineImage(src));
        const contentHtml = this.renderToHtml(
            <RecipeView
                recipe={options.recipe}
                title={options.title}
                images={images}
                scale={options.scale}
                onScaleChange={noop}
                toolbarItems={[]}
                onRunToolbarItem={noop}
            />,
            options.scale
        );
        return {
            html: buildReportExportDocument({ contentHtml, title: options.title, css: PREVIEW_EXPORT_CSS }),
            defaultFileName: options.title,
        };
    }

    renderMenu(options: MenuExportOptions): PreviewExportDocument {
        const title = options.uri.path.name;
        const contentHtml = this.renderToHtml(
            <MenuView
                menuResult={options.menu}
                fileName={options.uri.path.base}
                scale={options.scale}
                toolbarItems={[]}
                onRunToolbarItem={noop}
            />,
            options.scale
        );
        return {
            html: buildReportExportDocument({ contentHtml, title, css: PREVIEW_EXPORT_CSS }),
            defaultFileName: title,
        };
    }

    /**
     * Render `element` synchronously into a detached element and return the
     * export markup: the interactive parts removed, and a "Scaled ×N" line
     * under the title when `scale` is not 1, since metadata such as servings
     * is printed as written while the quantities are scaled.
     */
    protected renderToHtml(element: React.ReactElement, scale: number): string {
        const host = document.createElement('div');
        const root = createRoot(host);
        try {
            flushSync(() => root.render(element));
            // Work on a copy, so nothing React owns is changed under it.
            const content = host.cloneNode(true) as HTMLElement;
            content.className = PREVIEW_EXPORT_ROOT_CLASS;
            content.querySelectorAll(PreviewExportRenderer.INTERACTIVE_SELECTOR).forEach(node => node.remove());
            if (scale !== 1) {
                this.addScaleNote(content, scale);
            }
            return content.outerHTML;
        } finally {
            root.unmount();
        }
    }

    protected addScaleNote(content: HTMLElement, scale: number): void {
        const note = document.createElement('p');
        note.className = PREVIEW_EXPORT_SCALE_CLASS;
        note.textContent = nls.localize('theia/cooklang/previewExportScaled', 'Scaled ×{0}', String(Number(scale.toFixed(2))));
        const header = content.querySelector('.recipe-header, .menu-header');
        if (header) {
            header.after(note);
        } else {
            content.prepend(note);
        }
    }

    /**
     * An image source the export window can load. The preview's `blob:` URLs
     * belong to the editor's renderer and do not resolve in the export window,
     * so local images are inlined as `data:` URLs, scaled down to
     * {@link MAX_IMAGE_EDGE}: the document travels to the backend over RPC, and
     * recipe photos can be many megabytes. Remote images stay as URLs and load
     * there as they do in the preview. `undefined` drops the image.
     */
    async inlineImage(src: string): Promise<string | undefined> {
        if (!src.startsWith('blob:')) {
            return src;
        }
        try {
            const image = await this.loadImage(src);
            const width = image.naturalWidth;
            const height = image.naturalHeight;
            if (!width || !height) {
                return undefined;
            }
            const ratio = Math.min(1, PreviewExportRenderer.MAX_IMAGE_EDGE / Math.max(width, height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(width * ratio));
            canvas.height = Math.max(1, Math.round(height * ratio));
            const context = canvas.getContext('2d');
            if (!context) {
                return undefined;
            }
            // JPEG has no transparency: flatten onto white, the colour of the page.
            context.fillStyle = '#ffffff';
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.drawImage(image, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/jpeg', PreviewExportRenderer.IMAGE_QUALITY);
        } catch (error) {
            console.debug('Could not inline a recipe image for export', error);
            return undefined;
        }
    }

    protected async loadImage(src: string): Promise<HTMLImageElement> {
        const image = new Image();
        image.src = src;
        await image.decode();
        return image;
    }
}
