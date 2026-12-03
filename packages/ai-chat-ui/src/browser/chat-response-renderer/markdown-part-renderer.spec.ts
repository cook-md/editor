// *****************************************************************************
// Copyright (C) 2026 cook.md and contributors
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
let disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import { createChatMarkdownIt, isInlineImageSource, renderChatMarkdownToHtml } from './markdown-part-renderer';

disableJSDOM();

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

describe('AI chat markdown: remote images are not loaded (GHSA-qwjm-9c66-w4q4)', () => {

    before(() => { disableJSDOM = enableJSDOM(); });
    after(() => disableJSDOM());

    it('accepts only inline raster data: images', () => {
        expect(isInlineImageSource(PIXEL)).to.be.true;
        expect(isInlineImageSource('data:image/jpeg;base64,AAAA')).to.be.true;
        expect(isInlineImageSource('https://evil.example/p.png?d=secret')).to.be.false;
        expect(isInlineImageSource('//evil.example/p.png')).to.be.false;
        expect(isInlineImageSource('file:///etc/passwd')).to.be.false;
        expect(isInlineImageSource('data:image/svg+xml;base64,AAAA')).to.be.false;
        expect(isInlineImageSource('data:text/html;base64,AAAA')).to.be.false;
        expect(isInlineImageSource('recipes/cake.jpg')).to.be.false;
    });

    it('renders a remote image as text naming the host, with no <img>', () => {
        const html = createChatMarkdownIt().render('![chart](https://evil.example/c.png?d=my%20secret)');
        expect(html).not.to.contain('<img');
        expect(html).not.to.contain('my%20secret');
        expect(html).to.contain('[chart (evil.example) - not loaded]');
    });

    it('still renders inline data: images', () => {
        const html = createChatMarkdownIt().render(`![dot](${PIXEL})`);
        expect(html).to.contain('<img');
        expect(html).to.contain('data:image/png;base64,');
    });

    it('escapes the alt text of a blocked image', () => {
        const html = createChatMarkdownIt().render('![<b>x</b> & y](https://evil.example/a.png)');
        expect(html).not.to.contain('<b>');
        expect(html).to.contain('&amp; y');
    });

    it('sanitized output has no remote image source, reference-style images included', () => {
        const html = renderChatMarkdownToHtml('See ![a][ref] and ![b](http://10.0.0.1/x.gif).\n\n[ref]: https://evil.example/r.png');
        expect(html).not.to.match(/<img[^>]+src=/);
        expect(html).not.to.contain('evil.example/r.png');
        expect(html).to.contain('[a (evil.example) - not loaded]');
        expect(html).to.contain('[b (10.0.0.1) - not loaded]');
    });

    it('leaves links and ordinary markdown alone', () => {
        const html = renderChatMarkdownToHtml('**Bold** and [the docs](https://cooklang.org/docs/).');
        expect(html).to.contain('<strong>Bold</strong>');
        expect(html).to.contain('href="https://cooklang.org/docs/"');
    });
});
