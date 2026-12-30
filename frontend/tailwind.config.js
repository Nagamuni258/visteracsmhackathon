import forms from '@tailwindcss/forms';
import containerQueries from '@tailwindcss/container-queries';

const colour = name => `rgb(var(--${name}) / <alpha-value>)`;

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      // Telugu comes from the phone itself
      fontFamily: {
        sans: ['"IBM Plex Sans"', '"IBM Plex Sans Devanagari"', '"Noto Sans Telugu"', 'sans-serif'],
        sign: ['Overpass', '"IBM Plex Sans Devanagari"', '"Noto Sans Telugu"', 'sans-serif'] // drawn after highway signs
      },
      colors: Object.fromEntries(['page', 'card', 'raised', 'line', 'ink', 'ink2', 'muted', 'accent', 'on-accent', 'good', 'good-soft', 'bad', 'bad-soft', 'warn', 'warn-soft'].map(n => [n, colour(n)])),
      transitionTimingFunction: { DEFAULT: 'cubic-bezier(.22, 1, .36, 1)' }
    }
  },
  plugins: [forms, containerQueries]
};
