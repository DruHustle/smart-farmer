// Shared with the web theme (web/src/theme.css and web/src/dark.css): deep green actions, leaf-green
// headings, a calm blue for small accents, sage pages and 3:1 field borders. Plain data, so the
// contrast of every pair can be checked without a device.
export type Palette = {
  ink: string; muted: string; leaf: string; green: string; greenDark: string; blue: string; orange: string; red: string; brand: string;
  paper: string; surface: string; pale: string; line: string; fieldBorder: string;
  fill: string; fillPressed: string; onFill: string;
  warningSurface: string; warningBorder: string; errorSurface: string; errorBorder: string;
  switchOff: string; backdrop: string;
};
export type Scheme = 'light' | 'dark';

export const palettes: Record<Scheme, Palette> = {
  light: {
    ink: '#14263A', muted: '#4A5866', leaf: '#3F6512', green: '#00703C', greenDark: '#005A30', blue: '#2F6DA8', orange: '#8C4B0D', red: '#9B302A', brand: '#2F7D4F',
    paper: '#F3F6EF', surface: '#FFFFFF', pale: '#E3F1E7', line: '#D3DBCF', fieldBorder: '#7D8B80',
    fill: '#00703C', fillPressed: '#005A30', onFill: '#FFFFFF',
    warningSurface: '#FFF0DC', warningBorder: '#E5C79B', errorSurface: '#FCEAE7', errorBorder: '#E7B3A7',
    switchOff: '#A4B5A7', backdrop: '#0B271B99',
  },
  dark: {
    ink: '#EDF3ED', muted: '#AFBDB2', leaf: '#A9CD6C', green: '#6CCB95', greenDark: '#A4E2BF', blue: '#93C2EC', orange: '#EEC27A', red: '#F5A391', brand: '#8FD3AC',
    paper: '#0F1712', surface: '#18231C', pale: '#1C3527', line: '#2D3D33', fieldBorder: '#74877A',
    fill: '#0F7F49', fillPressed: '#0B6A3C', onFill: '#FFFFFF',
    warningSurface: '#3A2D16', warningBorder: '#6B5226', errorSurface: '#43211C', errorBorder: '#7D4037',
    switchOff: '#4B5D51', backdrop: '#040A06CC',
  },
};

/** The opening screen always sits on this dark ink, so its contrast is the same in light and dark appearance. */
export const openingTheme = { ink: '#0D2416', accent: '#7FD6A2', onAccent: '#08210F', text: '#F5FAF4', soft: '#D3E2D5' };
