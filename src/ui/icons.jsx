/** Inline SVG icons: one family (Lucide-style, 1.6 stroke, 24px grid). Decorative: hidden from assistive tech. */
const base = {
  width: 18,
  height: 18,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.65,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
  focusable: 'false',
};

export const IconCamera = () => (
  <svg {...base}>
    <path d="M4 8h3l1.5-2h7L17 8h3v11H4z" />
    <circle cx="12" cy="13" r="3.5" />
  </svg>
);

export const IconStop = () => (
  <svg {...base}>
    <rect x="6" y="6" width="12" height="12" rx="2" />
  </svg>
);

export const IconReset = () => (
  <svg {...base}>
    <path d="M4 12a8 8 0 1 0 2.5-5.8" />
    <path d="M4 4v4h4" />
  </svg>
);

export const IconDownload = () => (
  <svg {...base}>
    <path d="M12 4v11" />
    <path d="M7.5 11 12 15.5 16.5 11" />
    <path d="M5 19h14" />
  </svg>
);

export const IconUpload = () => (
  <svg {...base}>
    <path d="M12 16V5" />
    <path d="M7.5 9 12 4.5 16.5 9" />
    <path d="M5 19h14" />
  </svg>
);

export const IconSplit = () => (
  <svg {...base}>
    <rect x="3" y="5" width="18" height="14" rx="2.5" />
    <path d="M12 3v18" />
    <path d="m8 12-2 0" />
    <path d="m18 12-2 0" />
  </svg>
);

export const IconLink = () => (
  <svg {...base}>
    <path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1" />
    <path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7.1 7.1l1.1-1.1" />
  </svg>
);

export const IconVideo = () => (
  <svg {...base}>
    <rect x="3" y="7" width="13" height="10" rx="2" />
    <path d="m16 10 5-2.5v9L16 14z" />
  </svg>
);

export const IconGuide = () => (
  <svg {...base}>
    <path d="M4 8V5a1 1 0 0 1 1-1h3" />
    <path d="M20 8V5a1 1 0 0 0-1-1h-3" />
    <path d="M4 16v3a1 1 0 0 0 1 1h3" />
    <path d="M20 16v3a1 1 0 0 1-1 1h-3" />
    <circle cx="12" cy="9" r="2.5" />
    <path d="M7.5 18a4.5 4.5 0 0 1 9 0" />
  </svg>
);

export const IconSparkles = () => (
  <svg {...base}>
    <path d="m12 3 1.7 4.3L18 9l-4.3 1.7L12 15l-1.7-4.3L6 9l4.3-1.7z" />
    <path d="M18.5 15.5 19.3 18l2.2.8-2.2.8-.8 2.4-.8-2.4-2.2-.8 2.2-.8z" />
  </svg>
);
