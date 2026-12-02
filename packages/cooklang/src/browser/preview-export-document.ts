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

/** Class on the element that wraps an exported recipe or menu. */
export const PREVIEW_EXPORT_ROOT_CLASS = 'cooklang-preview-export';

/** Class on the "Scaled ×N" line added under the title of a scaled export. */
export const PREVIEW_EXPORT_SCALE_CLASS = 'cooklang-preview-export-scale';

/**
 * Print/export stylesheet for recipe and menu previews. Follows the layout of
 * `style/recipe-preview.css` and `style/menu-preview.css`, with the same
 * constraints as `REPORT_EXPORT_CSS`: concrete dark-on-white colours, because
 * `var(--theia-*)` does not resolve in the bare offscreen export window, and
 * no `@container` rules, because the export has no preview pane to measure.
 */
export const PREVIEW_EXPORT_CSS = `
@page { margin: 16mm 16mm; }
html, body { margin: 0; padding: 0; background: #ffffff; }
body {
    color: #1a1a1a;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
}
.${PREVIEW_EXPORT_ROOT_CLASS} {
    --preview-rule: rgba(0, 0, 0, 0.16);
    --preview-rule-strong: rgba(0, 0, 0, 0.32);
    --preview-faint: rgba(0, 0, 0, 0.05);
    --preview-muted: #6a6a6a;
    max-width: 62rem;
    margin: 0 auto;
    padding: 24px;
    font-size: 13px;
    line-height: 1.6;
    orphans: 3;
    widows: 3;
}
@media print {
    .${PREVIEW_EXPORT_ROOT_CLASS} { padding: 0; }
}
.${PREVIEW_EXPORT_ROOT_CLASS} a { color: inherit; text-decoration: none; }
.${PREVIEW_EXPORT_ROOT_CLASS} a[href] {
    text-decoration: underline;
    text-decoration-color: var(--preview-rule-strong);
}

/* Header ----------------------------------------------------------------- */
.${PREVIEW_EXPORT_ROOT_CLASS} .recipe-hero-image {
    display: block;
    margin: 0 auto 16px;
    max-width: 100%;
    max-height: 320px;
    object-fit: contain;
    border-radius: 6px;
    break-inside: avoid;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .recipe-header,
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-header {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 8px 12px;
    border-bottom: 1px solid var(--preview-rule-strong);
    padding-bottom: 8px;
    margin-bottom: 12px;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-header-left {
    display: flex;
    align-items: baseline;
    gap: 10px;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .recipe-title,
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-title {
    font-size: 1.95em;
    line-height: 1.15;
    font-weight: 700;
    letter-spacing: -0.02em;
    margin: 0;
    overflow-wrap: anywhere;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-badge {
    padding: 1px 6px;
    border: 1px solid var(--preview-rule-strong);
    border-radius: 3px;
    color: var(--preview-muted);
    font-size: 0.8em;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .${PREVIEW_EXPORT_SCALE_CLASS} {
    margin: -4px 0 12px;
    color: var(--preview-muted);
    font-size: 0.9em;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .recipe-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 12px;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .recipe-tag {
    padding: 1px 8px;
    border: 1px solid var(--preview-rule);
    border-radius: 3px;
    background: var(--preview-faint);
    font-size: 0.85em;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .recipe-description,
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-description,
.${PREVIEW_EXPORT_ROOT_CLASS} .note-item {
    margin: 0 0 16px;
    padding: 4px 14px;
    border-left: 3px solid var(--preview-rule-strong);
    font-style: italic;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .recipe-metadata,
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-metadata {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 8px;
    margin-bottom: 20px;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .metadata-pill {
    padding: 2px 10px;
    border: 1px solid var(--preview-rule);
    border-radius: 3px;
    background: var(--preview-faint);
    font-size: 0.9em;
}

/* Recipe body ------------------------------------------------------------ */
.${PREVIEW_EXPORT_ROOT_CLASS} .recipe-grid {
    display: grid;
    grid-template-columns: 1fr 2fr;
    gap: 24px;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .recipe-sidebar {
    align-self: start;
    padding-right: 20px;
    border-right: 1px solid var(--preview-rule);
}
.${PREVIEW_EXPORT_ROOT_CLASS} .sidebar-title,
.${PREVIEW_EXPORT_ROOT_CLASS} .instructions-title {
    margin: 0 0 10px;
    color: var(--preview-muted);
    font-size: 0.85em;
    font-weight: 650;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    break-after: avoid;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .sidebar-title.cookware-title {
    margin-top: 20px;
    padding-top: 16px;
    border-top: 1px solid var(--preview-rule);
}
.${PREVIEW_EXPORT_ROOT_CLASS} .section-subtitle {
    margin: 12px 0 6px;
    padding-bottom: 4px;
    border-bottom: 1px solid var(--preview-rule);
    font-size: 0.9em;
    font-weight: 650;
    break-after: avoid;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .ingredient-list {
    list-style: none;
    margin: 0;
    padding: 0;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .ingredient-item {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
    padding: 3px 0;
    break-inside: avoid;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .ingredient-note {
    color: var(--preview-muted);
    font-size: 0.85em;
    font-style: italic;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .ingredient-quantity {
    color: var(--preview-muted);
    white-space: nowrap;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .cookware-item { padding: 3px 0; }
.${PREVIEW_EXPORT_ROOT_CLASS} .section-header {
    margin: 20px 0 10px;
    padding-bottom: 4px;
    border-bottom: 1px solid var(--preview-rule);
    font-size: 1.15em;
    font-weight: 650;
    break-after: avoid;
}
/* Steps and notes may break across pages (orphans/widows keep that tidy).
   Kept whole, a tall first step (long text, or a photo) under the headings,
   which avoid breaking after themselves, leaves no break point but before the
   whole ingredients/instructions grid: it moves to the next page and leaves
   this one half empty. */
.${PREVIEW_EXPORT_ROOT_CLASS} .step-item {
    display: flex;
    gap: 12px;
    padding: 6px 0;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .step-number {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    min-width: 22px;
    height: 22px;
    border: 1px solid var(--preview-rule-strong);
    border-radius: 3px;
    font-size: 0.85em;
    font-weight: 700;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .step-content {
    flex: 1;
    line-height: 1.7;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .ingredient-badge,
.${PREVIEW_EXPORT_ROOT_CLASS} .cookware-badge,
.${PREVIEW_EXPORT_ROOT_CLASS} .timer-badge,
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-ingredient-badge {
    padding: 0 4px;
    border: 1px solid var(--preview-rule);
    border-radius: 3px;
    background: var(--preview-faint);
    font-size: 0.95em;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .ingredient-badge,
.${PREVIEW_EXPORT_ROOT_CLASS} .cookware-badge,
.${PREVIEW_EXPORT_ROOT_CLASS} .timer-badge { white-space: nowrap; }
.${PREVIEW_EXPORT_ROOT_CLASS} .cookware-badge { font-style: italic; }
.${PREVIEW_EXPORT_ROOT_CLASS} .timer-badge { font-weight: 700; }
.${PREVIEW_EXPORT_ROOT_CLASS} .step-ingredients {
    margin-top: 4px;
    padding-left: 10px;
    border-left: 2px solid var(--preview-rule);
    color: var(--preview-muted);
    font-size: 0.85em;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .step-image {
    display: block;
    width: 100%;
    max-width: 280px;
    height: auto;
    margin-top: 8px;
    border-radius: 4px;
}

/* Menu body -------------------------------------------------------------- */
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-section { break-inside: avoid; }
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-section + .menu-section { margin-top: 18px; }
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-section-header {
    margin-bottom: 6px;
    padding-bottom: 4px;
    border-bottom: 1px solid var(--preview-rule-strong);
    break-after: avoid;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-section-title {
    margin: 0;
    font-size: 1.15em;
    font-weight: 650;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-meal-header {
    margin: 10px 0 2px;
    color: var(--preview-muted);
    font-size: 0.85em;
    font-weight: 650;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    break-after: avoid;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-meal-header:first-child { margin-top: 0; }
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-line {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px;
    padding: 2px 0 2px 16px;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-recipe-ref {
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-recipe-ref-link { font-weight: 600; }
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-recipe-scale,
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-ingredient-unit {
    color: var(--preview-muted);
    font-size: 0.85em;
}
.${PREVIEW_EXPORT_ROOT_CLASS} .menu-ingredient-qty { font-weight: 600; }
`;
