import {test, expect}               from '@playwright/test';
import crypto                       from 'node:crypto';
import {MAX_SVG_BYTES, sanitizeSvg} from '../../../../../../../ai/services/fleet/acp/svgSanitizer.mjs';

test.describe('ai/services/fleet/acp/svgSanitizer', () => {
    test('preserves clean SVG with gradients, local #id refs, viewBox, and emits valid dataUri + sha256', () => {
        const raw = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!-- harmless comment -->',
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">',
            '  <defs>',
            '    <linearGradient id="g1" x1="0" y1="0" x2="1" y2="1">',
            '      <stop offset="0%" stop-color="#3366ff"/>',
            '      <stop offset="100%" stop-color="#00cc99"/>',
            '    </linearGradient>',
            '    <path id="badge" d="M2 2h20v20H2z"/>',
            '  </defs>',
            '  <style>.mark { fill: url(#g1); stroke: #111; stroke-width: 1.5; }</style>',
            '  <use href="#badge" class="mark"/>',
            '  <circle cx="12" cy="12" r="6" fill="url(#g1)"/>',
            '</svg>'
        ].join('\n');

        const res = sanitizeSvg(raw);

        expect(res.ok).toBe(true);
        expect(res.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
        expect(res.svg).toContain('viewBox="0 0 24 24"');
        expect(res.svg).toContain('<linearGradient id="g1"');
        expect(res.svg).toContain('<use href="#badge" class="mark"/>');
        expect(res.svg).toContain('fill:url(#g1)');
        expect(res.svg).not.toContain('<?xml');
        expect(res.svg).not.toContain('harmless comment');

        const expectedB64 = Buffer.from(res.svg, 'utf8').toString('base64');
        const expectedSha = crypto.createHash('sha256').update(res.svg, 'utf8').digest('hex');

        expect(res.dataUri).toBe(`data:image/svg+xml;base64,${expectedB64}`);
        expect(res.sha256).toBe(expectedSha);
        expect(res.sha256).toMatch(/^[0-9a-f]{64}$/)
    });

    test('strips <script>, <foreignObject>, <iframe>, animation/handler/link/meta elements and their inner content', () => {
        const raw = [
            '<svg viewBox="0 0 32 32">',
            '  <script>alert("xss-1")</script>',
            '  <SCRIPT type="text/javascript">fetch("https://evil.test")</SCRIPT>',
            '  <foreignObject width="32" height="32"><body xmlns="http://www.w3.org/1999/xhtml"><iframe src="https://evil.test">bad</iframe></body></foreignObject>',
            '  <iframe src="https://evil.test/frame"></iframe>',
            '  <object data="https://evil.test/obj"></object>',
            '  <embed src="https://evil.test/emb"/>',
            '  <applet code="Evil.class"></applet>',
            '  <audio src="https://evil.test/a.mp3"></audio>',
            '  <video src="https://evil.test/v.mp4"></video>',
            '  <animate attributeName="x" from="0" to="10" dur="1s"/>',
            '  <animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="1s"/>',
            '  <animateMotion path="M0 0 L10 10" dur="1s"/>',
            '  <set attributeName="fill" to="red"/>',
            '  <handler ev:event="load">evil()</handler>',
            '  <listener event="click" handler="#x"/>',
            '  <meta http-equiv="refresh" content="0;url=https://evil.test"/>',
            '  <link rel="stylesheet" href="https://evil.test/s.css"/>',
            '  <rect x="4" y="4" width="24" height="24" fill="#222"/>',
            '</svg>'
        ].join('\n');

        const res = sanitizeSvg(raw);

        expect(res.ok).toBe(true);
        expect(res.svg).toContain('<rect x="4" y="4" width="24" height="24" fill="#222"/>');

        for (const forbidden of [
            'script', 'alert(', 'foreignObject', 'iframe', 'object', 'embed', 'applet',
            'audio', 'video', 'animate', 'set ', 'handler', 'listener', 'meta', 'link', 'evil.test'
        ]) {
            expect(res.svg.toLowerCase()).not.toContain(forbidden.toLowerCase())
        }
    });

    test('strips all on* event handler attributes and javascript:/vbscript:/data: values (including entity-obfuscated)', () => {
        const raw = [
            '<svg viewBox="0 0 24 24" onload="alert(1)" ONERROR="alert(2)">',
            '  <g OnClick="evil()" onmouseover="evil2()">',
            '    <rect x="1" y="1" width="10" height="10" fill="&#106;avascript:alert(1)" stroke="#000"/>',
            '    <circle cx="12" cy="12" r="5" filter="url(javascript:alert(1))" fill="#333"/>',
            '    <path d="M0 0h5v5z" clip-path="url(data:image/svg+xml;base64,PHN2Zz4=)" fill="vbscript:msgbox(1)"/>',
            '  </g>',
            '</svg>'
        ].join('\n');

        const res = sanitizeSvg(raw);

        expect(res.ok).toBe(true);
        expect(res.svg).toContain('<rect x="1" y="1" width="10" height="10" stroke="#000"/>');
        expect(res.svg).toContain('<circle cx="12" cy="12" r="5" fill="#333"/>');
        expect(res.svg).not.toMatch(/\bon[a-z]+\s*=/i);
        expect(res.svg.toLowerCase()).not.toContain('javascript:');
        expect(res.svg.toLowerCase()).not.toContain('vbscript:');
        expect(res.svg.toLowerCase()).not.toContain('data:')
    });

    test('strips external href / xlink:href on <use>, <image>, and <linearGradient> while preserving local #id refs', () => {
        const raw = [
            '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24">',
            '  <defs>',
            '    <path id="local-icon" d="M1 1h8v8z"/>',
            '    <linearGradient id="ext-grad" href="https://evil.test/g.svg#g"/>',
            '  </defs>',
            '  <image href="https://evil.test/pixel.png" width="10" height="10"/>',
            '  <image xlink:href="data:image/png;base64,AAAA" width="10" height="10"/>',
            '  <use href="https://evil.test/sprite.svg#icon"/>',
            '  <use xlink:href="//evil.test/sprite.svg#icon"/>',
            '  <use href="file:///etc/passwd"/>',
            '  <use xlink:href="#local-icon"/>',
            '</svg>'
        ].join('\n');

        const res = sanitizeSvg(raw);

        expect(res.ok).toBe(true);
        expect(res.svg).toContain('<use xlink:href="#local-icon"/>');
        expect(res.svg).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"');
        expect(res.svg).not.toContain('<image');
        expect(res.svg).not.toContain('evil.test');
        expect(res.svg).not.toContain('file:///');
        expect(res.svg).not.toContain('data:image/png')
    });

    test('strips @import, external url(...), expression(), javascript:, -moz-binding, and behavior: from <style> and inline style', () => {
        const raw = [
            '<svg viewBox="0 0 24 24">',
            '  <style>',
            '    @import url("https://evil.test/x.css");',
            '    @font-face { font-family: Evil; src: url(https://evil.test/f.woff2); }',
            '    .bad { background: url(https://evil.test/bg.png); fill: url (https://evil.test/a.svg#g); stroke: url(//evil.test/a.svg#g); behavior: url(#default#VML); -moz-binding: url(http://evil.test/x.xml#x); width: expression(alert(1)); font-family: "A&B]]>bad"; }',
            '    .good { fill: #0a84ff; stroke: url(#localGrad); }',
            '  </style>',
            '  <rect width="20" height="20" class="good" style="fill:#123456; filter:url (https://evil.test/f.svg#x); behavior:url(#x); opacity:0.9"/>',
            '</svg>'
        ].join('\n');

        const res = sanitizeSvg(raw);

        expect(res.ok).toBe(true);
        expect(res.svg).toContain('.good{fill:#0a84ff;stroke:url(#localGrad)}');
        expect(res.svg).toContain('style="fill:#123456;opacity:0.9"');
        expect(res.svg).not.toContain('@import');
        expect(res.svg).not.toContain('@font-face');
        expect(res.svg).not.toContain('evil.test');
        expect(res.svg).not.toContain('expression(');
        expect(res.svg).not.toContain('-moz-binding');
        expect(res.svg).not.toContain('behavior')
    });

    test('strips XML processing instructions, <!DOCTYPE>, and XXE/billion-laughs <!ENTITY> declarations safely', () => {
        const raw = [
            '<?xml version="1.0"?>',
            '<?xml-stylesheet type="text/xsl" href="https://evil.test/evil.xsl"?>',
            '<!DOCTYPE svg [',
            '  <!ENTITY lol "lol">',
            '  <!ENTITY xxe SYSTEM "file:///etc/passwd">',
            ']>',
            '<svg viewBox="0 0 16 16">',
            '  <text x="1" y="10">&xxe;OK&lol;</text>',
            '</svg>'
        ].join('\n');

        const res = sanitizeSvg(raw);

        expect(res.ok).toBe(true);
        expect(res.svg).not.toContain('<?xml');
        expect(res.svg).not.toContain('DOCTYPE');
        expect(res.svg).not.toContain('ENTITY');
        expect(res.svg).not.toContain('evil.xsl');
        expect(res.svg).not.toContain('/etc/passwd');
        expect(res.svg).toContain('<text x="1" y="10">OK</text>')
    });

    test('rejects script-only, external-use-only, non-SVG, malformed, invalid UTF-8, and oversized payloads cleanly', () => {
        expect(sanitizeSvg('<svg><script>alert(1)</script></svg>')).toEqual({ok: false, reason: 'empty-svg'});
        expect(sanitizeSvg('<svg><use href="https://evil.test/x.svg#a"/></svg>')).toEqual({ok: false, reason: 'empty-svg'});
        expect(sanitizeSvg('<svg><image href="https://evil.test/x.png"/></svg>')).toEqual({ok: false, reason: 'empty-svg'});
        expect(sanitizeSvg('<html><body><svg><rect width="1" height="1"/></svg></body></html>')).toEqual({ok: false, reason: 'missing-svg-root'});
        expect(sanitizeSvg('not xml at all')).toEqual({ok: false, reason: 'missing-svg-root'});
        expect(sanitizeSvg('<svg><rect width="1" height="1"></svg>')).toEqual({ok: false, reason: 'malformed-xml'});
        expect(sanitizeSvg(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0xFF, 0xFE]))).toEqual({ok: false, reason: 'invalid-utf8'});
        expect(sanitizeSvg('')).toEqual({ok: false, reason: 'empty-input'});
        expect(sanitizeSvg(null)).toEqual({ok: false, reason: 'invalid-input'});

        const oversized = `<svg><rect width="1" height="1"/><desc>${'a'.repeat(MAX_SVG_BYTES + 16)}</desc></svg>`;

        expect(sanitizeSvg(oversized)).toEqual({ok: false, reason: 'exceeds-max-bytes'});
        expect(sanitizeSvg('<svg><rect width="1" height="1"/></svg>', {maxBytes: 10})).toEqual({ok: false, reason: 'exceeds-max-bytes'})
    });

    test('rejects definitions-only SVGs with zero painted pixels while preserving visible local <use> references', () => {
        // Definitions-only, unreferenced symbol, clipPath/mask-only, hidden, dangling, and cyclic <use> must fail as empty-svg
        for (const emptySvg of [
            '<svg viewBox="0 0 16 16"><defs><circle id="c" cx="8" cy="8" r="6"/></defs></svg>',
            '<svg viewBox="0 0 16 16"><defs><symbol id="sym"><path d="M0 0L10 10"/></symbol></defs></svg>',
            '<svg viewBox="0 0 16 16"><symbol id="sym"><path d="M0 0L10 10"/></symbol></svg>',
            '<svg viewBox="0 0 16 16"><use href="#missing"/></svg>',
            '<svg><defs><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></defs><use href="#a"/></svg>',
            '<svg><clipPath id="cp"><rect width="10" height="10"/></clipPath></svg>',
            '<svg><defs><clipPath id="cp"><rect width="10" height="10"/></clipPath></defs><use href="#cp"/></svg>',
            '<svg><mask id="m"><circle cx="8" cy="8" r="6"/></mask></svg>',
            '<svg><g display="none"><circle cx="8" cy="8" r="6"/></g></svg>',
            '<svg><g style="display:none"><rect width="10" height="10"/></g></svg>',
            '<svg><defs><circle id="c" cx="8" cy="8" r="6"/></defs><use href="#c" display="none"/></svg>'
        ]) {
            expect(sanitizeSvg(emptySvg), `expected empty-svg for ${emptySvg}`).toEqual({ok: false, reason: 'empty-svg'})
        }

        // Visible local <use href="#c"> referencing a definition in <defs> is preserved
        const localUse = sanitizeSvg('<svg viewBox="0 0 16 16"><defs><circle id="c" cx="8" cy="8" r="6"/></defs><use href="#c"/></svg>');
        expect(localUse.ok).toBe(true);
        expect(localUse.svg).toContain('<defs><circle id="c" cx="8" cy="8" r="6"/></defs>');
        expect(localUse.svg).toContain('<use href="#c"/>');

        // Visible local <use xlink:href="#c"> is preserved with xmlns:xlink
        const xlinkUse = sanitizeSvg('<svg viewBox="0 0 16 16"><defs><circle id="c" cx="8" cy="8" r="6"/></defs><use xlink:href="#c"/></svg>');
        expect(xlinkUse.ok).toBe(true);
        expect(xlinkUse.svg).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"');
        expect(xlinkUse.svg).toContain('<use xlink:href="#c"/>');

        // Visible local <use href="#sym"> instantiating a <symbol> is preserved
        const symbolUse = sanitizeSvg('<svg viewBox="0 0 16 16"><defs><symbol id="sym"><path d="M0 0L10 10"/></symbol></defs><use href="#sym"/></svg>');
        expect(symbolUse.ok).toBe(true);
        expect(symbolUse.svg).toContain('<symbol id="sym"><path d="M0 0L10 10"/></symbol>');
        expect(symbolUse.svg).toContain('<use href="#sym"/>')
    })
});
