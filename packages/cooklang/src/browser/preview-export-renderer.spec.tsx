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

/* eslint-disable no-null/no-null */

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

enableJSDOM();

import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
try {
    FrontendApplicationConfigProvider.get();
} catch {
    FrontendApplicationConfigProvider.set({});
}

import { expect } from 'chai';
import * as React from '@theia/core/shared/react';
import URI from '@theia/core/lib/common/uri';
import { Recipe } from '../common/recipe-types';
import { MenuParseResult } from '../common/menu-types';
import { ResolvedRecipeImages } from '../common/recipe-images';
import { PreviewExportDocument, PreviewExportRenderer, RecipeExportOptions } from './preview-export-renderer';

const { act } = React;

const INLINED = 'data:image/jpeg;base64,AAAA';

/** Inlines every `blob:` image to a fixed `data:` URL: jsdom has no image decoding or canvas. */
class TestRenderer extends PreviewExportRenderer {
    readonly inlined: string[] = [];

    override async inlineImage(src: string): Promise<string | undefined> {
        if (!src.startsWith('blob:')) {
            return super.inlineImage(src);
        }
        this.inlined.push(src);
        return INLINED;
    }
}

const RECIPE: Recipe = {
    metadata: { map: { servings: '2', tags: ['breakfast'] } },
    sections: [{
        name: null,
        content: [{
            type: 'step',
            value: {
                number: 1,
                items: [
                    { type: 'text', value: 'Mix ' },
                    { type: 'ingredient', index: 0 },
                    { type: 'text', value: ' and rest for ' },
                    { type: 'timer', index: 0 },
                ],
            },
        }],
    }],
    ingredients: [{
        name: 'flour',
        alias: null,
        quantity: { value: { type: 'number', value: { type: 'regular', value: 200 } }, unit: 'g', scalable: true },
        note: null,
        reference: null,
    }],
    cookware: [],
    timers: [{
        name: null,
        quantity: { value: { type: 'number', value: { type: 'regular', value: 10 } }, unit: 'minutes', scalable: false },
    }],
    inline_quantities: [],
};

const MENU: MenuParseResult = {
    metadata: { servings: '4', custom: [] },
    sections: [{
        name: 'Monday',
        lines: [
            [{ type: 'text', value: 'Dinner:' }],
            [{ type: 'recipeReference', name: './Mains/Pancakes', scale: 2 }],
        ],
    }],
    errors: [],
    warnings: [],
};

async function renderRecipe(renderer: PreviewExportRenderer, options: Partial<RecipeExportOptions> = {}): Promise<PreviewExportDocument> {
    let document: PreviewExportDocument | undefined;
    await act(async () => {
        document = await renderer.renderRecipe({ recipe: RECIPE, title: 'Pancakes', scale: 1, images: { steps: {} }, ...options });
    });
    return document!;
}

function renderMenu(renderer: PreviewExportRenderer, scale = 1): PreviewExportDocument {
    let document: PreviewExportDocument | undefined;
    act(() => {
        document = renderer.renderMenu({ menu: MENU, uri: new URI('file:///ws/plans/Week%201.menu'), scale });
    });
    return document!;
}

describe('PreviewExportRenderer', () => {

    describe('recipes', () => {

        it('renders a standalone document titled after the recipe', async () => {
            const { html, defaultFileName } = await renderRecipe(new TestRenderer());
            expect(html.trimStart().toLowerCase()).to.match(/^<!doctype html>/);
            expect(html).to.include('<title>Pancakes</title>');
            expect(html).to.include('class="cooklang-preview-export"');
            expect(html).to.include('class="recipe-title">Pancakes</h1>');
            expect(html).to.include('flour');
            expect(defaultFileName).to.equal('Pancakes');
        });

        it('leaves out the controls and theme variables the export window cannot use', async () => {
            const { html } = await renderRecipe(new TestRenderer());
            expect(html).to.not.include('recipe-scale-input');
            expect(html).to.not.include('recipe-header-actions');
            expect(html).to.not.include('cooklang-preview-actions');
            expect(html).to.not.include('codicon');
            expect(html).to.not.include('var(--theia');
            expect(html).to.not.include('@container');
        });

        it('prints a timer as its duration, never as a live countdown', async () => {
            const { html } = await renderRecipe(new TestRenderer());
            expect(html).to.include('<span class="timer-badge">10 minutes</span>');
            expect(html).to.not.include('timer-badge-clock');
            expect(html).to.not.include('role="button"');
        });

        it('prints scaled quantities and says the recipe is scaled', async () => {
            const { html } = await renderRecipe(new TestRenderer(), { scale: 2 });
            expect(html).to.include('400');
            expect(html).to.not.include('>200');
            expect(html).to.include('class="cooklang-preview-export-scale">Scaled ×2</p>');
        });

        it('adds no scale line at scale 1', async () => {
            const { html } = await renderRecipe(new TestRenderer());
            expect(html).to.not.include('cooklang-preview-export-scale">');
        });

        it('inlines local images and keeps remote ones', async () => {
            const renderer = new TestRenderer();
            const images: ResolvedRecipeImages = {
                title: 'blob:http://localhost/hero',
                steps: { '0': { '0': 'https://cdn.example/step.jpg' } },
            };
            const { html } = await renderRecipe(renderer, { images });
            expect(renderer.inlined).to.deep.equal(['blob:http://localhost/hero']);
            expect(html).to.not.include('blob:');
            expect(html).to.match(new RegExp(`class="recipe-hero-image" src="${INLINED}"`));
            expect(html).to.include('src="https://cdn.example/step.jpg"');
        });
    });

    describe('menus', () => {

        it('renders the menu titled after its file, without the scale control', () => {
            const { html, defaultFileName } = renderMenu(new TestRenderer());
            expect(html).to.include('<title>Week 1</title>');
            expect(html).to.include('class="menu-title">Week 1</h1>');
            expect(html).to.include('Monday');
            expect(html).to.include('Mains › Pancakes');
            expect(html).to.not.include('menu-scale-input');
            expect(html).to.not.include('menu-header-actions');
            expect(html).to.not.include('var(--theia');
            expect(defaultFileName).to.equal('Week 1');
        });

        it('says the menu is scaled', () => {
            const { html } = renderMenu(new TestRenderer(), 1.5);
            expect(html).to.include('Scaled ×1.5');
        });
    });

    describe('inlineImage', () => {

        it('passes remote images through unchanged', async () => {
            expect(await new PreviewExportRenderer().inlineImage('https://cdn.example/a.jpg')).to.equal('https://cdn.example/a.jpg');
        });

        it('drops a local image it cannot decode', async () => {
            class FailingRenderer extends PreviewExportRenderer {
                protected override loadImage(): Promise<HTMLImageElement> {
                    return Promise.reject(new Error('decode failed'));
                }
            }
            expect(await new FailingRenderer().inlineImage('blob:http://localhost/x')).to.equal(undefined);
        });
    });
});
