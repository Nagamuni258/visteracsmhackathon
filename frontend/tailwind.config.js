import forms from '@tailwindcss/forms';
import containerQueries from '@tailwindcss/container-queries';

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Poppins', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'monospace'],
        display: ['Poppins', 'sans-serif']
      },
      colors: {
        clay: {
          bg: '#EEF2F7', surface: '#F6F9FD', card: '#FFFFFF', cardAlt: '#E8EFF7',
          dark: '#243248', subtle: '#6B7E99', muted: '#718096', border: '#E2E8F0',
          coral: '#FF6B6B', coralSoft: '#FFEAE9', amber: '#FF9F1C', amberSoft: '#FFF4E5',
          teal: '#10B981', tealSoft: '#E6F9F3', blue: '#4D7CFE', blueSoft: '#EBF1FF',
          purple: '#845EF7', purpleSoft: '#F2ECFE', accent: '#4F46E5'
        }
      }
    }
  },
  plugins: [forms, containerQueries]
};
