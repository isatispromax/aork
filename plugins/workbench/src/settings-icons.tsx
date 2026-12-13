import type { ReactNode } from 'react';

/** Draw at the surrounding text size so the same artwork fits a navigation rail or a button. */
function glyph(children: ReactNode) {
    return <svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;
}

export const settingsGlyphs = {
    // The section names are the semantic icon IDs contributed by the plugins.
    appearance: glyph(<>
        <path d="M12 2.5a9.5 9.5 0 0 0 0 19c1.9 0 2.8-1.6 1.8-3.1-1.2-1.9 0-3.9 2.2-3.9h1.7c2.4 0 3.8-1.7 3.8-4 0-4.6-4.7-8-9.5-8Z" />
        <g fill="currentColor" stroke="none">
            <circle cx="7" cy="12.5" r="1.4" /><circle cx="9.5" cy="8" r="1.4" /><circle cx="15" cy="7.5" r="1.4" />
        </g>
    </>),
    session: glyph(<path d="M7.5 3.5h9a5 5 0 0 1 5 5v5a5 5 0 0 1-5 5H10L4 22l.8-4.3A5 5 0 0 1 2.5 13.5v-5a5 5 0 0 1 5-5Z M7.5 9h9m-9 4h5.5" />),
    agents: glyph(<>
        <rect x="2.5" y="4" width="19" height="16" rx="3" />
        <path d="m7 9 3 3-3 3m6 0h4" />
    </>),
    plugins: glyph(<path d="M4 4h6a2.75 2.75 0 1 1 5.5 0H20v5a2.75 2.75 0 1 1 0 5.5V20h-5.5a2.75 2.75 0 1 0-5.5 0H4v-5.5A2.75 2.75 0 1 0 4 9Z" />),
    bots: glyph(<>
        <rect x="4" y="6.5" width="16" height="13" rx="4" />
        <path d="M12 6.5v-4h-2M2 12v3m20-3v3M9 12v2m6-2v2" />
    </>),
    'cc-switch': glyph(<path d="M3 7h17m-4.5-4.5L20 7l-4.5 4.5M21 17H4m4.5-4.5L4 17l4.5 4.5" />),
    proxy: glyph(<>
        <circle cx="5" cy="12" r="2.5" /><circle cx="19" cy="5" r="2.5" /><circle cx="19" cy="19" r="2.5" />
        <path d="M7.5 12h1a3 3 0 0 0 3-3V8a3 3 0 0 1 3-3h2m-8 7a3 3 0 0 1 3 3v1a3 3 0 0 0 3 3h2" />
    </>),
    diagnostics: glyph(<path d="M2 12h5l3.5-9 4 18 3-9H22" />),

    settings: glyph(<>
        <path d="M3 5h4m4 0h10M3 12h10m4 0h4M3 19h4m4 0h10" />
        <circle cx="9" cy="5" r="2" /><circle cx="15" cy="12" r="2" /><circle cx="9" cy="19" r="2" />
    </>),
    back: glyph(<path d="M20 12H4m7-7-7 7 7 7" />),
    logout: glyph(<path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m5-13 5 5-5 5m5-5H9" />),
    search: glyph(<><circle cx="10.5" cy="10.5" r="7" /><path d="m16 16 5 5" /></>),
    sort: glyph(<path d="M3 5h12M3 11h8m-8 6h5M17 9v12m-4-4 4 4 4-4" />),
    default: glyph(<path d="M9 5h12M9 12h12M9 19h12M3 5h.8M3 12h.8M3 19h.8" />),
    name: glyph(<path d="m3 11 3.5-8L10 11M4.3 8h4.4M3 14h7l-7 7h7M18 4v16m-3-3 3 3 3-3" />),
    recent: glyph(<><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3.5 2" /></>),
    custom: glyph(<path d="M6 3v18m-3-3 3 3 3-3M3 6l3-3 3 3m4 0h8m-8 6h8m-8 6h8" />),

    contrast: glyph(<><circle cx="12" cy="12" r="9" /><path fill="currentColor" stroke="none" d="M12 3a9 9 0 0 0 0 18Z" /></>),
    system: glyph(<><rect x="2.5" y="4" width="19" height="13" rx="2" /><path d="M8 21h8M12 17v4" /></>),
    light: glyph(<><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>),
    dark: glyph(<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />),
    sidebar: glyph(<><rect x="2.5" y="4" width="19" height="16" rx="2.5" /><path d="M9 4v16" /></>),
    expand: glyph(<path d="M4 5v14m4-7h12m-6-6 6 6-6 6" />),
    collapse: glyph(<path d="M4 5v14m16-7H8m6-6-6 6 6 6" />),
    steps: glyph(<>
        <circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" />
        <path d="M6 8.5v7M12 6h9m-9 12h6" />
    </>),
    followup: glyph(<path d="M21 3 3 10.5l7.5 3L14 21Zm0 0L10.5 13.5" />),
    'auto-archive': glyph(<>
        <rect x="2.5" y="3.5" width="18" height="4.5" rx="1.5" />
        <path d="M4.5 8v9a2 2 0 0 0 2 2H10M18.5 8v1" />
        <circle cx="17" cy="16.5" r="5" /><path d="M17 14v2.5l1.5 1" />
    </>),
    archive: glyph(<><rect x="2.5" y="4" width="19" height="5" rx="1.5" /><path d="M4.5 9v9a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V9M10 13h4" /></>),
    unavailable: glyph(<><circle cx="12" cy="12" r="9" /><path d="M12 7v6m0 4h.01" /></>),
    providers: glyph(<><rect x="2.5" y="4" width="19" height="16" rx="2.5" /><path d="M2.5 9h19M10 9v11" /></>),
    extensions: glyph(<path d="M3 3h7v7H3zM3 14h7v7H3zM14 14h7v7h-7zM14 6.5h7M17.5 3v7" />),
};
