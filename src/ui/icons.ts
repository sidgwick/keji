const paths = {
  sidebar: '<rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M10 2.5v11"/>',
  expand: '<path d="M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9"/>',
  settings:
    '<path d="M2 4h12M2 8h12M2 12h12"/><circle cx="5" cy="4" r="1.4" fill="currentColor"/><circle cx="11" cy="8" r="1.4" fill="currentColor"/><circle cx="6" cy="12" r="1.4" fill="currentColor"/>',
  sun: '<circle cx="8" cy="8" r="2.8"/><path d="M8 1.5V3M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"/>',
  moon: '<path d="M12.8 10.2A5.5 5.5 0 0 1 5.8 3.2a5.5 5.5 0 1 0 7 7z"/>',
  back: '<path d="M13 8H3M7 4L3 8l4 4"/>',
  external: '<path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5M6.5 4H3v9h9V9.5"/>',
  chevron: '<path d="M4 6l4 4 4-4"/>',
  more: '<circle cx="3.5" cy="8" r="1" fill="currentColor"/><circle cx="8" cy="8" r="1" fill="currentColor"/><circle cx="12.5" cy="8" r="1" fill="currentColor"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  edit: '<path d="M11 2.5l2.5 2.5L5 13.5H2.5V11z"/>',
  comment: '<path d="M2.5 3.5h11v8H6.5L3 14v-2.5h-.5z"/>',
  cards:
    '<rect x="2.5" y="4" width="9" height="9" rx="1.5"/><path d="M5.5 2.5h7A1.5 1.5 0 0 1 14 4v7"/>',
  copy: '<rect x="5" y="5" width="8" height="8.5" rx="1.5"/><path d="M3 10.5V3.5A1.5 1.5 0 0 1 4.5 2H11"/>',
  download: '<path d="M8 2.5v8M4.5 7.5L8 11l3.5-3.5M3 13.5h10"/>',
  star: '<path d="M8 2l1.8 3.6 4 .6-2.9 2.8.7 4-3.6-1.9-3.6 1.9.7-4-2.9-2.8 4-.6z"/>',
  question:
    '<circle cx="8" cy="8" r="6"/><path d="M6.4 6.2a1.7 1.7 0 0 1 3.2.6c0 1.1-1.6 1.4-1.6 2.5"/><circle cx="8" cy="11.6" r=".6" fill="currentColor"/>',
  check: '<path d="M3 8.5l3.2 3.2L13 4.8"/>',
  note: '<rect x="3" y="2.5" width="10" height="11" rx="1.5"/><path d="M5.5 6h5M5.5 9h3.5"/>',
  play: '<path d="M5 3.5l8 4.5-8 4.5z"/>',
  search: '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L13.5 13.5"/>',
  trash: '<path d="M3 4.5h10M6 4.5V3h4v1.5M5 4.5v8.5h6V4.5"/>',
  tasks: '<path d="M3 4.5h10M3 8h6M3 11.5h5M10.5 11l1.5 1.5 2.5-3"/>',
  filter: '<path d="M2.5 3.5h11l-4 4.8v4.2l-3 1.5V8.3z"/>',
  refresh:
    '<path d="M13 5.5A5.5 5.5 0 0 0 3.5 5M3 10.5A5.5 5.5 0 0 0 12.5 11"/><path d="M13 2.5v3h-3M3 13.5v-3h3"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  tag: '<path d="M2.5 8.5V3.5h5l6 6-5 5z"/><circle cx="5.5" cy="6.5" r=".7" fill="currentColor"/>',
  toc: '<path d="M3 4h10M3 8h7M3 12h9"/>',
  library: '<path d="M3 3v10M6.5 3v10M10 3.5l3 9.5M1.5 13h13"/>',
  eye: '<path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>',
  clock: '<circle cx="8" cy="8" r="5.5"/><path d="M8 4.8V8l2.2 1.5"/>',
  up: '<path d="M8 13V3M3.5 7.5L8 3l4.5 4.5"/>',
  spark: '<path d="M8 2l1.2 3.8L13 7l-3.8 1.2L8 12l-1.2-3.8L3 7l3.8-1.2z"/>',
} as const;

export type IconName = keyof typeof paths;
export const icon = (name: IconName, size = 15) =>
  `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
