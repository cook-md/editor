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
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { ContextKeyService } from '@theia/core/lib/browser/context-key-service';
import URI from '@theia/core/lib/common/uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { SubscriptionFrontendService } from '@theia/cooklang-account/lib/browser/subscription-frontend-service';
import { CooklangLanguageService } from '../common/cooklang-language-service';
import { CooklangUri } from '../common/cooklang-uri';
import { PluginReportResult } from '../common/plugin-report-types';
import {
    CheckEntry,
    ShoppingListEntry,
    ShoppingListFile,
    ShoppingListIngredientItem,
    ShoppingListRecipeItem,
    ShoppingListResult,
    fromWireCheckedLog,
    fromWireShoppingList,
    toWireCheckEntryJson,
    toWireCheckedLog,
    toWireShoppingList,
} from '../common/shopping-list-types';
import { PantryAttributes, PantryContents, PantryEdit, PantryItemInfo } from '../common/pantry-types';
import { ShoppingListGenerator } from './shopping-list-generator';
import { RecipeReferenceResolver, ResolvedRecipeReference } from './recipe-reference-resolver';
import { ReportConfigService } from './report-config-service';
import { RecipePreviewContribution } from './recipe-preview-contribution';
import { PluginReportService } from './plugin-report-service';
import { ReportPresenter } from './report-presenter';
import { ReportOutputFormat } from '../common/report-templates';
import { CooklangOutletService } from './cooklang-outlet-service';
import { ReportExportPdfOptions, ReportExportResult, ReportExportService, ReportPageSize } from '../common/report-export-protocol';
import {
    RECIPE_IMAGE_MIME_TYPES,
    ResolvedRecipeImages,
    discoverRecipeImages,
    locateRecipeImage,
    mapRecipeImages,
} from '../common/recipe-images';

/**
 * The public Cooklang API for plugins: label-less commands (hidden from the
 * palette) that plugins call with `vscode.commands.executeCommand(id, args)`.
 * Arguments and results are plain JSON; paths are workspace-relative (absolute
 * paths and `file://` URIs inside the workspace are accepted). Version 1.
 * Changes are additive and leave `VERSION` alone, because plugins compare it
 * for equality; bump it only for a breaking change. Plugins detect commands
 * added later with `vscode.commands.getCommands(true)`.
 * `cooklang.api.saveDraft` belongs to this API too, but `@theia/cooklang-import`
 * registers it (`CooklangImportApi`), next to the `DraftSaver` it wraps.
 * Unlike every command here, `cooklang.api.saveDraft`'s argument carries its
 * own `version: 1` field, separate from this namespace's `VERSION`.
 */
export namespace CooklangPluginApi {
    export const VERSION = 1;
    export const CONTEXT_KEY = 'cooklang.apiVersion';
    export const Commands = {
        VERSION: 'cooklang.api.version',
        GENERATE_SHOPPING_LIST: 'cooklang.api.generateShoppingList',
        RESOLVE_RECIPE_REFERENCES: 'cooklang.api.resolveRecipeReferences',
        PARSE_SHOPPING_LIST: 'cooklang.api.parseShoppingList',
        WRITE_SHOPPING_LIST: 'cooklang.api.writeShoppingList',
        PARSE_SHOPPING_CHECKED: 'cooklang.api.parseShoppingChecked',
        WRITE_SHOPPING_CHECKED: 'cooklang.api.writeShoppingChecked',
        COMPACT_SHOPPING_CHECKED: 'cooklang.api.compactShoppingChecked',
        /** `{ uri }`: open the recipe preview for a `.cook` URI of any scheme (e.g. `cooklang-hub:`). */
        OPEN_PREVIEW: 'cooklang.api.openPreview',
        /** `{ text }` → `PantryContents`: parse a `config/pantry.conf` text. */
        PARSE_PANTRY: 'cooklang.api.parsePantry',
        /** `{ text, edit: PantryEdit }` → new file text, comments and formatting preserved. */
        EDIT_PANTRY: 'cooklang.api.editPantry',
        /** `{ name }` → boolean: whether the signed-in user's plan includes a feature, e.g. `nutrition_api`. False when signed out. */
        HAS_FEATURE: 'cooklang.api.hasFeature',
        /**
         * `{ uri, template, scale? }` → `PluginReportResult`: renders a Jinja template (at most
         * {@link MAX_TEMPLATE_LENGTH} characters) against a `.cook` or `.menu` URI of any scheme
         * (unsaved edits included) with the Reports engine and configuration. Template functions
         * include everything reports have (e.g. `aggregate_nutrition`, the `tojson` filter).
         * Bad arguments throw `Invalid arguments: …`; render failures resolve to
         * `{ ok: false, reason, message }`. Successful results are cached by recipe text,
         * template and scale; the cache is dropped on login/logout and on any `cooklang.*`
         * preference change. Templates call the nutrition service with the signed-in user's
         * token, so any installed plugin can make authenticated nutrition-service calls on the
         * user's behalf (counting against their quota) without ever seeing the token. Rejects a
         * `uri` whose scheme has no file system provider.
         */
        RENDER_REPORT: 'cooklang.api.renderReport',
        /**
         * No argument → `undefined`: asks open previews to re-query their badges, e.g. after a
         * badge provider's settings changed. Refreshes are debounced, so calling it often is cheap.
         */
        REFRESH_BADGES: 'cooklang.api.refreshBadges',
        /**
         * `{ uri, template, label, outputFormat?, scale? }` → `undefined`: opens a report tab
         * rendering `template` (same limits as {@link RENDER_REPORT}) against the `.cook` or
         * `.menu` at `uri`, titled `label` (≤ {@link MAX_REPORT_LABEL_LENGTH} characters, no
         * control characters). `outputFormat` is `markdown` (default), `html` or `text`;
         * `scale` defaults to 1. Calling it again with the same `uri` and `label` reuses the
         * existing tab and refreshes it with the new template, format and scale; plugins sharing
         * a label share a tab. The tab re-renders on edits and exports like any other report.
         * Rejects a `uri` whose scheme has no file system provider.
         */
        OPEN_REPORT: 'cooklang.api.openReport',
        /**
         * `{ html, defaultFileName, pageSize? }` → `{ saved, path?, error? }`: renders a standalone
         * HTML document (at most {@link MAX_EXPORT_HTML_LENGTH} characters, so inline photos as
         * `data:` URIs) to PDF and shows the native save dialog, the same path as a report tab's
         * **Export PDF**. The document is loaded from a temp file into a hidden, sandboxed window
         * with JavaScript disabled. `defaultFileName` prefills the dialog: at most
         * {@link MAX_EXPORT_FILE_NAME_LENGTH} characters, no `/`, `\` or control characters; `.pdf`
         * is added when missing. `pageSize` is `A4` or `Letter`; without it Chromium's default
         * (Letter) applies, and CSS `@page { size }` is ignored. `pageNumbers: true` numbers the
         * pages in the bottom margin (leave about 12 mm) and fills every empty
         * `<span data-page-ref="ID"></span>` with the page the element `id="ID"` starts on (IDs are
         * `[A-Za-z0-9_-]`, at most 64 characters; the document is rendered twice). Resolves `{ saved: false }` when the
         * user cancels and `{ saved: false, error }` when rendering or writing fails; the editor
         * shows no message of its own.
         */
        EXPORT_PDF: 'cooklang.api.exportPdf',
        /**
         * `{ uri }` → `{ title?, steps }`: the recipe's photos, found by the preview's rules. A
         * `file:` recipe is looked up on disk (saved content): metadata `image` / `images` /
         * `picture` / `pictures` first, else the sibling `Recipe.jpg`; step photos `Recipe.N.jpg`
         * and `Recipe.S.N.jpg` (jpg, jpeg, png, webp). `steps[section][step]` keys are zero-based
         * strings; section `"0"` also holds the linear `Recipe.N` form, so look a step up as
         * `steps[s][j] ?? steps["0"][k]` (`k` counts steps across sections; see
         * `lookupStepImage`). Files come back as absolute `file:` URIs (read them with
         * `workspace.fs`), `http(s)` metadata URLs verbatim. A recipe on another file system
         * (e.g. `cooklang-hub:`) has no folder: only its `https:` metadata image is reported.
         * `uri` must be an absolute `.cook` URI whose scheme has a file system provider; a recipe
         * that cannot be read rejects with the native error.
         */
        RECIPE_IMAGES: 'cooklang.api.recipeImages',
    } as const;

    /** Maximum `cooklang.api.renderReport` template length, in characters (64 K), not bytes. */
    export const MAX_TEMPLATE_LENGTH = 64 * 1024;

    /** Maximum `cooklang.api.openReport` label length, in characters. */
    export const MAX_REPORT_LABEL_LENGTH = 60;

    /** Maximum `cooklang.api.exportPdf` HTML length, in characters (100 Mi); photos travel inline as `data:` URIs. */
    export const MAX_EXPORT_HTML_LENGTH = 100 * 1024 * 1024;

    /** Maximum `cooklang.api.exportPdf` default file name length, in code points (an emoji counts once). */
    export const MAX_EXPORT_FILE_NAME_LENGTH = 200;

    /** `cooklang.api.exportPdf` result. */
    export interface ExportPdfResult {
        /** False when the user cancelled the dialog or the export failed. */
        saved: boolean;
        /** Absolute path of the written file, when saved. */
        path?: string;
        /** Why the export failed, when it did. */
        error?: string;
    }
}

/**
 * Registers the public `cooklang.api.*` commands (see {@link CooklangPluginApi})
 * and sets the `cooklang.apiVersion` context key on start. Every command takes
 * one plain-JSON argument, validates it strictly (rejecting with
 * `Invalid arguments: …`), and delegates the format work to the native
 * Cooklang crates through {@link CooklangLanguageService}.
 */
@injectable()
export class CooklangPluginApiContribution implements CommandContribution, FrontendApplicationContribution {

    @inject(ShoppingListGenerator)
    protected readonly generator: ShoppingListGenerator;

    @inject(RecipeReferenceResolver)
    protected readonly resolver: RecipeReferenceResolver;

    @inject(CooklangLanguageService)
    protected readonly languageService: CooklangLanguageService;

    @inject(ReportConfigService)
    protected readonly reportConfigService: ReportConfigService;

    @inject(ContextKeyService)
    protected readonly contextKeys: ContextKeyService;

    @inject(RecipePreviewContribution)
    protected readonly recipePreview: RecipePreviewContribution;

    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(SubscriptionFrontendService)
    protected readonly subscriptions: SubscriptionFrontendService;

    @inject(PluginReportService)
    protected readonly pluginReports: PluginReportService;

    @inject(CooklangOutletService)
    protected readonly outlets: CooklangOutletService;

    @inject(ReportPresenter)
    protected readonly reportPresenter: ReportPresenter;

    @inject(ReportExportService)
    protected readonly reportExport: ReportExportService;

    onStart(): void {
        this.contextKeys.createKey<number>(CooklangPluginApi.CONTEXT_KEY, CooklangPluginApi.VERSION);
    }

    registerCommands(registry: CommandRegistry): void {
        const { Commands } = CooklangPluginApi;
        registry.registerCommand({ id: Commands.VERSION }, { execute: () => CooklangPluginApi.VERSION });
        registry.registerCommand({ id: Commands.GENERATE_SHOPPING_LIST }, { execute: (args: unknown) => this.generateShoppingList(args) });
        registry.registerCommand({ id: Commands.RESOLVE_RECIPE_REFERENCES }, { execute: (args: unknown) => this.resolveRecipeReferences(args) });
        registry.registerCommand({ id: Commands.PARSE_SHOPPING_LIST }, { execute: (args: unknown) => this.parseShoppingList(args) });
        registry.registerCommand({ id: Commands.WRITE_SHOPPING_LIST }, { execute: (args: unknown) => this.writeShoppingList(args) });
        registry.registerCommand({ id: Commands.PARSE_SHOPPING_CHECKED }, { execute: (args: unknown) => this.parseShoppingChecked(args) });
        registry.registerCommand({ id: Commands.WRITE_SHOPPING_CHECKED }, { execute: (args: unknown) => this.writeShoppingChecked(args) });
        registry.registerCommand({ id: Commands.COMPACT_SHOPPING_CHECKED }, { execute: (args: unknown) => this.compactShoppingChecked(args) });
        registry.registerCommand({ id: Commands.OPEN_PREVIEW }, { execute: (args: unknown) => this.openPreview(args) });
        registry.registerCommand({ id: Commands.PARSE_PANTRY }, { execute: (args: unknown) => this.parsePantry(args) });
        registry.registerCommand({ id: Commands.EDIT_PANTRY }, { execute: (args: unknown) => this.editPantry(args) });
        registry.registerCommand({ id: Commands.HAS_FEATURE }, { execute: (args: unknown) => this.hasFeature(args) });
        registry.registerCommand({ id: Commands.RENDER_REPORT }, { execute: (args: unknown) => this.renderReport(args) });
        registry.registerCommand({ id: Commands.REFRESH_BADGES }, { execute: () => this.outlets.refresh() });
        registry.registerCommand({ id: Commands.OPEN_REPORT }, { execute: (args: unknown) => this.openReport(args) });
        registry.registerCommand({ id: Commands.EXPORT_PDF }, { execute: (args: unknown) => this.exportPdf(args) });
        registry.registerCommand({ id: Commands.RECIPE_IMAGES }, { execute: (args: unknown) => this.recipeImages(args) });
    }

    protected async generateShoppingList(args: unknown): Promise<ShoppingListResult> {
        const request = this.object(args);
        const recipes = request.recipes;
        if (!Array.isArray(recipes)) {
            throw this.invalid('`recipes` must be an array of { path, scale? }.');
        }
        const ingredients = request.ingredients === undefined ? [] : request.ingredients;
        if (!Array.isArray(ingredients)) {
            throw this.invalid('`ingredients` must be an array of { name, quantity? }.');
        }
        // Nothing is written here, so any line the parser produced is accepted.
        const freeHand = ingredients.map(entry => {
            const ingredient = this.object(entry);
            const name = this.string(ingredient.name, 'ingredient `name`');
            if (ingredient.quantity === undefined) {
                return { name };
            }
            if (typeof ingredient.quantity !== 'string') {
                throw this.invalid(`Ingredient quantity must be a string: ${name}`);
            }
            this.noControlCharacters(ingredient.quantity, 'ingredient `quantity`');
            return { name, quantity: ingredient.quantity };
        });
        const items = recipes.map(entry => {
            const recipe = this.object(entry);
            const path = this.string(recipe.path, '`path`');
            const scale = recipe.scale === undefined ? 1 : recipe.scale;
            if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0) {
                throw this.invalid(`Recipe scale must be a positive number: ${path}`);
            }
            return { path, scale };
        });
        const normalised = items.map(item => ({ path: this.workspacePath(item.path), scale: item.scale }));
        return this.generator.computeResult(normalised, freeHand, { sources: true });
    }

    protected async resolveRecipeReferences(args: unknown): Promise<ResolvedRecipeReference[]> {
        const requested = this.string(this.object(args).path, '`path`');
        const path = this.workspacePath(requested);
        const baseDir = this.root().path.fsPath();
        const content = await this.languageService.findRecipe(baseDir, path);
        if (content === undefined) {
            throw new Error(`Recipe not found: ${requested}`);
        }
        return this.resolver.resolve(content, baseDir);
    }

    protected async parseShoppingList(args: unknown): Promise<ShoppingListFile> {
        const text = this.text(this.object(args).text, '`text`');
        return fromWireShoppingList(await this.languageService.parseShoppingList(text));
    }

    protected async writeShoppingList(args: unknown): Promise<string> {
        const list = this.object(this.object(args).list);
        const file: ShoppingListFile = { items: this.shoppingItems(list.items, '`list.items`') };
        return this.languageService.writeShoppingList(toWireShoppingList(file));
    }

    protected async parseShoppingChecked(args: unknown): Promise<CheckEntry[]> {
        const text = this.text(this.object(args).text, '`text`');
        return fromWireCheckedLog(await this.languageService.parseChecked(text));
    }

    protected async writeShoppingChecked(args: unknown): Promise<string> {
        const entries = this.entries(this.object(args).entries);
        const lines: string[] = [];
        for (const entry of entries) {
            // Every line ends with '\n' (the Rust writer uses writeln!).
            lines.push(await this.languageService.writeCheckEntry(toWireCheckEntryJson(entry)));
        }
        return lines.join('');
    }

    protected async compactShoppingChecked(args: unknown): Promise<CheckEntry[]> {
        const request = this.object(args);
        const entries = this.entries(request.entries);
        const ingredients = request.ingredients;
        if (!Array.isArray(ingredients) || !ingredients.every(name => typeof name === 'string')) {
            throw this.invalid('`ingredients` must be an array of strings.');
        }
        return fromWireCheckedLog(await this.languageService.compactChecked(toWireCheckedLog(entries), ingredients));
    }

    /**
     * Opens the recipe preview for any `.cook` URI whose scheme `FileService`
     * can read, such as a plugin's `FileSystemProvider`. The preview open
     * handler only claims `file` URIs on its own, so `git:` and other schemes
     * keep opening in the text editor; plugins ask for the preview explicitly.
     */
    protected async openPreview(args: unknown): Promise<void> {
        const uri = this.providedUri(this.object(args).uri, candidate => CooklangUri.isRecipe(candidate), 'a .cook recipe');
        await this.recipePreview.open(uri);
    }

    protected async parsePantry(args: unknown): Promise<PantryContents> {
        const text = this.text(this.object(args).text, '`text`');
        const wire = JSON.parse(await this.languageService.parsePantry(text)) as { sections?: unknown };
        if (!Array.isArray(wire?.sections) || !wire.sections.every(section => Array.isArray(section?.items))) {
            throw new Error('parsePantry: unexpected result from the native parser');
        }
        const sections = wire.sections as Array<{ name: string; items: Record<string, unknown>[] }>;
        return {
            sections: sections.map(section => ({ name: section.name, items: section.items.map(item => this.pantryItem(item)) })),
        };
    }

    /** Native JSON uses null for absent attributes; the plugin shape omits them. */
    protected pantryItem(wire: Record<string, unknown>): PantryItemInfo {
        const item: PantryItemInfo = { name: String(wire.name), isLow: wire.isLow === true, isOutOfStock: wire.isOutOfStock === true };
        for (const key of ['quantity', 'bought', 'expire', 'low', 'expireDate', 'boughtDate'] as const) {
            const value = wire[key];
            if (typeof value === 'string') {
                item[key] = value;
            }
        }
        return item;
    }

    protected async editPantry(args: unknown): Promise<string> {
        const request = this.object(args);
        const text = this.text(request.text, '`text`');
        const edit = this.pantryEdit(request.edit);
        return this.languageService.editPantry(text, JSON.stringify(edit));
    }

    protected async hasFeature(args: unknown): Promise<boolean> {
        const name = this.string(this.object(args).name, '`name`');
        try {
            return await this.subscriptions.hasFeature(name);
        } catch (e) {
            console.debug('[cooklang] hasFeature failed, treating as absent:', e);
            return false;
        }
    }

    /**
     * `value` as an absolute URI that `accepts` and whose scheme has a file
     * system provider. Fails closed: `FileService.activateProvider()` never
     * settles for a scheme with no registered (or registering) provider, so an
     * unhandled scheme would hang the caller forever instead of rejecting.
     */
    protected providedUri(value: unknown, accepts: (uri: URI) => boolean, expected: string): URI {
        const raw = this.string(value, '`uri`');
        const uri = new URI(raw);
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || !accepts(uri)) {
            throw this.invalid(`\`uri\` must be an absolute URI of ${expected}.`);
        }
        if (!this.fileService.hasProvider(uri.scheme)) {
            throw this.invalid(`no file system for scheme "${uri.scheme}".`);
        }
        return uri;
    }

    /**
     * The validated `uri`, `template` and `scale` shared by `renderReport` and
     * `openReport`: an absolute `.cook`/`.menu` URI whose scheme has a file
     * system provider, a non-empty template within the length limit, and a
     * positive scale (default 1).
     */
    protected reportRequest(request: Record<string, unknown>): { uri: URI; template: string; scale: number } {
        const uri = this.providedUri(
            request.uri,
            candidate => CooklangUri.isRecipe(candidate) || CooklangUri.isMenu(candidate),
            'a .cook recipe or .menu file'
        );
        const template = this.text(request.template, '`template`');
        if (template.trim() === '' || template.length > CooklangPluginApi.MAX_TEMPLATE_LENGTH) {
            throw this.invalid(`\`template\` must be non-empty and at most ${CooklangPluginApi.MAX_TEMPLATE_LENGTH} characters.`);
        }
        const scale = request.scale === undefined ? 1 : request.scale;
        if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0) {
            throw this.invalid('`scale` must be a positive number.');
        }
        return { uri, template, scale };
    }

    protected async renderReport(args: unknown): Promise<PluginReportResult> {
        const { uri, template, scale } = this.reportRequest(this.object(args));
        return this.pluginReports.render(uri, template, scale);
    }

    protected async openReport(args: unknown): Promise<void> {
        const request = this.object(args);
        const { uri, template, scale } = this.reportRequest(request);
        const label = this.string(request.label, '`label`');
        if (label.length > CooklangPluginApi.MAX_REPORT_LABEL_LENGTH) {
            throw this.invalid(`\`label\` must be at most ${CooklangPluginApi.MAX_REPORT_LABEL_LENGTH} characters.`);
        }
        const outputFormat = request.outputFormat === undefined ? 'markdown' : request.outputFormat;
        if (outputFormat !== 'markdown' && outputFormat !== 'html' && outputFormat !== 'text') {
            throw this.invalid('`outputFormat` must be "markdown", "html" or "text".');
        }
        await this.reportPresenter.show({
            uri: uri.toString(),
            templateId: `inline:plugin:${label}`,
            templateLabel: label,
            inlineTemplateContent: template,
            outputFormat: outputFormat as ReportOutputFormat,
            scale,
        });
    }

    protected async exportPdf(args: unknown): Promise<CooklangPluginApi.ExportPdfResult> {
        const request = this.object(args);
        const html = this.text(request.html, '`html`');
        // `/\S/` instead of `trim()`: no copy of a document that may be 100 Mi characters.
        if (!/\S/.test(html) || html.length > CooklangPluginApi.MAX_EXPORT_HTML_LENGTH) {
            throw this.invalid(`\`html\` must be non-empty and at most ${CooklangPluginApi.MAX_EXPORT_HTML_LENGTH} characters.`);
        }
        const fileName = this.string(request.defaultFileName, '`defaultFileName`');
        // Code points, not UTF-16 units: plugins truncate names by code point, so an emoji counts once.
        if (Array.from(fileName).length > CooklangPluginApi.MAX_EXPORT_FILE_NAME_LENGTH || /[\\/]/.test(fileName)) {
            throw this.invalid(
                `\`defaultFileName\` must be at most ${CooklangPluginApi.MAX_EXPORT_FILE_NAME_LENGTH} characters, without path separators.`
            );
        }
        // The export service appends `.pdf` itself.
        const baseName = fileName.replace(/\.pdf$/i, '').trim();
        if (baseName === '') {
            throw this.invalid('`defaultFileName` must name the file, not only its extension.');
        }
        const pageSize = request.pageSize;
        if (pageSize !== undefined && pageSize !== 'A4' && pageSize !== 'Letter') {
            throw this.invalid('`pageSize` must be "A4" or "Letter".');
        }
        const pageNumbers = request.pageNumbers;
        if (pageNumbers !== undefined && typeof pageNumbers !== 'boolean') {
            throw this.invalid('`pageNumbers` must be a boolean.');
        }
        const options: ReportExportPdfOptions = {};
        if (pageSize !== undefined) {
            options.pageSize = pageSize as ReportPageSize;
        }
        if (pageNumbers === true) {
            options.pageNumbers = true;
        }
        let result: ReportExportResult;
        try {
            result = await this.reportExport.exportPdf(html, baseName, Object.keys(options).length > 0 ? options : undefined);
        } catch (e) {
            return { saved: false, error: e instanceof Error ? e.message : String(e) };
        }
        const mapped: CooklangPluginApi.ExportPdfResult = { saved: result.saved };
        if (result.filePath !== undefined) {
            mapped.path = result.filePath;
        }
        if (result.error !== undefined) {
            mapped.error = result.error;
        }
        return mapped;
    }

    protected async recipeImages(args: unknown): Promise<ResolvedRecipeImages> {
        const uri = this.providedUri(this.object(args).uri, candidate => CooklangUri.isRecipe(candidate), 'a .cook recipe');
        // A local recipe is looked up on disk; any other has only its metadata, read through its file system.
        const content = uri.scheme === 'file' ? undefined : (await this.fileService.read(uri)).value;
        const discovered = await discoverRecipeImages(this.languageService, uri, content);
        return mapRecipeImages(discovered, async raw => this.recipeImageUri(raw, uri));
    }

    /**
     * The plugin-facing form of one raw image value: `http(s)` URLs verbatim,
     * local files as absolute URIs when the preview can show their type.
     */
    protected recipeImageUri(raw: string, recipeUri: URI): string | undefined {
        const location = locateRecipeImage(raw, recipeUri);
        if (location?.kind === 'remote') {
            return location.url;
        }
        if (location?.kind === 'file' && RECIPE_IMAGE_MIME_TYPES[location.uri.path.ext.replace(/^\./, '').toLowerCase()]) {
            return location.uri.toString();
        }
        return undefined;
    }

    protected pantryEdit(value: unknown): PantryEdit {
        const edit = this.object(value, '`edit`');
        const op = edit.op;
        if (op !== 'add' && op !== 'update' && op !== 'remove') {
            throw this.invalid('`edit.op` must be "add", "update" or "remove".');
        }
        const section = this.string(edit.section, '`edit.section`');
        const name = this.string(edit.name, '`edit.name`');
        switch (op) {
            case 'add':
                this.onlyKeys(edit, ['op', 'section', 'name', ...PantryAttributes.KEYS], '`edit`');
                return { op, section, name, ...this.pantryAttributes(edit, '`edit`') };
            case 'update': {
                this.onlyKeys(edit, ['op', 'section', 'name', 'fields'], '`edit`');
                const fields = this.object(edit.fields, '`edit.fields`');
                this.onlyKeys(fields, PantryAttributes.KEYS, '`edit.fields`');
                return { op, section, name, fields: this.pantryAttributes(fields, '`edit.fields`') };
            }
            case 'remove':
                this.onlyKeys(edit, ['op', 'section', 'name'], '`edit`');
                return { op, section, name };
        }
    }

    /** Picks the four known attributes; an empty string is kept (it clears on update). */
    protected pantryAttributes(source: Record<string, unknown>, name: string): PantryAttributes {
        const attributes: PantryAttributes = {};
        for (const key of PantryAttributes.KEYS) {
            const value = source[key];
            if (value === undefined) {
                continue;
            }
            if (typeof value !== 'string') {
                throw this.invalid(`${name}.${key} must be a string.`);
            }
            if (value !== '' && value.trim() === '') {
                throw this.invalid(`${name}.${key} must not be only whitespace.`);
            }
            this.noControlCharacters(value, `${name}.${key}`);
            attributes[key] = value.trim();
        }
        return attributes;
    }

    /** Rejects any key in `source` that is not in `allowed`, instead of silently dropping it. */
    protected onlyKeys(source: Record<string, unknown>, allowed: readonly string[], name: string): void {
        const unknown = Object.keys(source).filter(key => !allowed.includes(key));
        if (unknown.length > 0) {
            throw this.invalid(`${name} has unknown keys: ${unknown.join(', ')}.`);
        }
    }

    // --- argument helpers ---

    protected root(): URI {
        const root = this.generator.getWorkspaceRootUri();
        if (!root) {
            throw new Error('No workspace is open.');
        }
        return root;
    }

    /** Workspace-relative form of a path or URI inside the workspace. */
    protected workspacePath(path: string): string {
        const root = this.root();
        const uri = this.reportConfigService.resolveWorkspaceUri(this.portablePath(path));
        const relative = uri && root.isEqualOrParent(uri) ? root.relative(uri)?.toString() : undefined;
        if (!relative) {
            throw new Error(`Path is outside the workspace: ${path}`);
        }
        return relative;
    }

    /**
     * Windows absolute paths (`C:\\…`) become `file://` URIs; backslashes in
     * relative paths become `/`, so plugins may pass either separator.
     */
    protected portablePath(path: string): string {
        if (/^[a-zA-Z]:[\\/]/.test(path)) {
            return URI.fromFilePath(path.replace(/\\/g, '/')).toString();
        }
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path)) {
            return path;
        }
        return path.replace(/\\/g, '/');
    }

    protected object(value: unknown, name?: string): Record<string, unknown> {
        if (typeof value !== 'object' || value === undefined || value === null || Array.isArray(value)) { // eslint-disable-line no-null/no-null
            throw this.invalid(name ? `${name} must be a JSON object.` : 'expected a JSON object.');
        }
        return value as Record<string, unknown>;
    }

    protected string(value: unknown, name: string): string {
        if (typeof value !== 'string' || value.trim() === '') {
            throw this.invalid(`${name} must be a non-empty string.`);
        }
        this.noControlCharacters(value, name);
        return value.trim();
    }

    protected text(value: unknown, name: string): string {
        if (typeof value !== 'string') {
            throw this.invalid(`${name} must be a string.`);
        }
        return value;
    }

    protected entries(value: unknown): CheckEntry[] {
        if (!Array.isArray(value)) {
            throw this.invalid('`entries` must be an array.');
        }
        return value.map(entry => {
            const candidate = this.object(entry);
            if ((candidate.type !== 'checked' && candidate.type !== 'unchecked') || typeof candidate.name !== 'string') {
                throw this.invalid('each entry must be { type: "checked" | "unchecked", name }.');
            }
            this.noControlCharacters(candidate.name, 'entry `name`');
            return { type: candidate.type, name: candidate.name };
        });
    }

    /**
     * Validates a `.shopping-list` item tree. An item is a free-hand ingredient
     * when `type` is `'ingredient'`; anything else is a recipe reference.
     * `optional` (a `? ` selection line) is only legal on nested items.
     */
    protected shoppingItems(value: unknown, name: string, nested: boolean = false): ShoppingListEntry[] {
        if (!Array.isArray(value)) {
            throw this.invalid(`${name} must be an array.`);
        }
        return value.map(entry => {
            const item = this.object(entry);
            const optional = item.optional;
            if (optional !== undefined && typeof optional !== 'boolean') {
                throw this.invalid('`optional` must be a boolean.');
            }
            if (optional === true && !nested) {
                throw this.invalid('Only nested shopping list items can be optional.');
            }
            const result = item.type === 'ingredient' ? this.shoppingIngredient(item) : this.shoppingRecipe(item);
            if (optional === true) {
                result.optional = true;
            }
            return result;
        });
    }

    protected shoppingRecipe(item: Record<string, unknown>): ShoppingListRecipeItem {
        const path = this.string(item.path, '`path`');
        const multiplier = item.multiplier;
        if (multiplier !== undefined && (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier <= 0)) {
            throw this.invalid(`Recipe multiplier must be a positive number: ${path}`);
        }
        const children = item.children === undefined ? [] : this.shoppingItems(item.children, '`children`', true);
        const result: ShoppingListRecipeItem = { type: 'recipe', path, children };
        if (multiplier !== undefined) {
            result.multiplier = multiplier;
        }
        return result;
    }

    /**
     * A free-hand line must read back as the same line, so names and
     * quantities that the format would take as a comment (`--`, `[-`), a
     * quantity (a name ending in `{...}`, a quantity containing `{`), a recipe
     * (`./`) or a selection (`? `) are refused. Other braces read back fine,
     * and the parser produces them itself (`milk{2%l` with no closing brace).
     */
    protected shoppingIngredient(item: Record<string, unknown>): ShoppingListIngredientItem {
        const name = this.string(item.name, 'ingredient `name`');
        if (/^(\.\/|\? )/.test(name) || /--|\[-|\{[^{}]*\}$/.test(name)) {
            throw this.invalid(`Ingredient name cannot be written to a shopping list: ${name}`);
        }
        const result: ShoppingListIngredientItem = { type: 'ingredient', name };
        if (item.quantity !== undefined) {
            if (typeof item.quantity !== 'string') {
                throw this.invalid(`Ingredient quantity must be a string: ${result.name}`);
            }
            this.noControlCharacters(item.quantity, 'ingredient `quantity`');
            if (/--|\[-|\{/.test(item.quantity)) {
                throw this.invalid(`Ingredient quantity cannot be written to a shopping list: ${item.quantity}`);
            }
            result.quantity = item.quantity;
        }
        return result;
    }

    /** The Rust writers do not escape newlines, so control characters would corrupt the file. */
    protected noControlCharacters(value: string, name: string): void {
        // eslint-disable-next-line no-control-regex
        if (/[\u0000-\u001f\u007f]/.test(value)) {
            throw this.invalid(`${name} must not contain control characters.`);
        }
    }

    protected invalid(detail: string): Error {
        return new Error(`Invalid arguments: ${detail}`);
    }
}
