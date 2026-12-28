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
import { ShellLayoutRestorer, WidgetDescription } from '@theia/core/lib/browser/shell/shell-layout-restorer';
import { Widget } from '@theia/core/lib/browser/widgets/widget';
import { IMAGE_VIEWER_WIDGET_ID } from './image-viewer-widget';
import { MENU_PREVIEW_WIDGET_ID } from './menu-preview-widget';
import { RECIPE_PREVIEW_WIDGET_ID } from './recipe-preview-widget';
import { REPORT_WIDGET_ID } from './report-widget-types';

/** Tabs that show a file, and so have to follow it when it is renamed. */
const FILE_WIDGET_IDS: ReadonlySet<string> = new Set([
    RECIPE_PREVIEW_WIDGET_ID, MENU_PREVIEW_WIDGET_ID, IMAGE_VIEWER_WIDGET_ID, REPORT_WIDGET_ID
]);

/**
 * Brings the construction options in a layout saved by an older version up to
 * date before the widgets are created:
 *
 * - Report tabs once stored their render config (with the nutrition token)
 *   there. The field is gone, but a widget restored with it would write it back
 *   on every layout save, so it is stripped.
 * - Tabs showing a file once lacked `kind: 'navigatable'`. Without it a restored
 *   tab does not follow a rename, and opening its file again creates a second
 *   widget, as the options are the widget's identity.
 */
@injectable()
export class CooklangShellLayoutRestorer extends ShellLayoutRestorer {

    protected override convertToWidget(desc: WidgetDescription, context: ShellLayoutRestorer.InflateContext): Promise<Widget | undefined> {
        return super.convertToWidget(CooklangShellLayoutRestorer.sanitize(desc), context);
    }

    /** An updated copy of `desc` if its construction options are outdated; `desc` itself otherwise. */
    static sanitize(desc: WidgetDescription): WidgetDescription {
        const { factoryId, options } = desc.constructionOptions;
        if (!FILE_WIDGET_IDS.has(factoryId) || !options || typeof options !== 'object') {
            return desc;
        }
        if ('kind' in options && !('configJson' in options)) {
            return desc;
        }
        const { configJson: _configJson, ...rest } = options as Record<string, unknown>;
        return { ...desc, constructionOptions: { ...desc.constructionOptions, options: { ...rest, kind: 'navigatable' } } };
    }
}
