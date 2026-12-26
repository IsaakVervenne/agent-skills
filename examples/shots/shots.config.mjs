// The matrix for the invented harbour site in this folder. The pages are plain files, so there is no server to start.
// Every key: skills/shots/shots.config.example.mjs.
export const shotsVersion = 1;

export default {
  baseUrl: new URL('.', import.meta.url).href,
  sizes: ['1280x800@1', '390x844@2'],
  themes: {
    light: { colorScheme: 'light', localStorage: { 'harbour-theme': 'light' } },
    dark: { colorScheme: 'dark', localStorage: { 'harbour-theme': 'dark' } },
  },
  pages: {
    board: 'index.html',
    booking: 'booking.html',
  },
  states: {
    'no-late-boats': { page: 'board', click: '#only-late' },
  },
};
