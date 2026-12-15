/** @type {import('tailwindcss').Config} */
// Token shape follows LTX-Desktop's tailwind.config.js (Apache-2.0) so the
// ported editor JSX keeps working; values are rethemed for the fal Movie Maker
// dark liquid-glass design system (spec §4).
export default {
  content: ['./src/renderer/index.html', './src/renderer/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        // Focal (brand primary) activates when installed; Inter/system fallback
        sans: ['Focal', 'Inter', 'system-ui', 'sans-serif']
      },
      colors: {
        // Semantic tokens via CSS variables (defined in src/renderer/app/index.css)
        accent: {
          DEFAULT: 'rgb(var(--accent) / <alpha-value>)',
          dark: 'rgb(var(--accent-dark) / <alpha-value>)'
        },
        'app-bg': 'rgb(var(--bg) / <alpha-value>)',
        surface: {
          DEFAULT: 'rgb(var(--surface) / <alpha-value>)',
          raised: 'rgb(var(--surface-raised) / <alpha-value>)'
        },
        // Secondary scale anchored on brand Royal Blue #115EF3 /
        // Baby Blue #3FB5FE / Light Blue #C5E9FF
        blue: {
          50: '#eef6ff',
          100: '#c5e9ff',
          200: '#a3d9ff',
          300: '#6fc4fe',
          400: '#3fb5fe',
          500: '#115ef3',
          600: '#0e4fd0',
          700: '#0d41ab',
          800: '#0f3786',
          900: '#122f6a',
          950: '#0b1d42'
        },
        // Brand purple accent scale (main accent per brand guidelines)
        purple: {
          50: '#f4edff',
          100: '#e7d9ff',
          200: '#d5bbff',
          300: '#c09aff',
          400: '#ab77ff',
          500: '#8a54eb',
          600: '#6f30d6',
          700: '#5718c0',
          800: '#47149c',
          900: '#3a117d',
          950: '#250a52'
        },
        // Legacy-compatible tokens used by ported editor components
        background: '#0a0a0c',
        foreground: '#ffffff',
        card: 'rgb(var(--surface) / <alpha-value>)',
        'card-foreground': '#ffffff',
        border: 'rgb(255 255 255 / 0.08)',
        input: 'rgb(255 255 255 / 0.06)',
        primary: {
          DEFAULT: 'rgb(var(--accent) / <alpha-value>)',
          foreground: '#ffffff'
        },
        secondary: {
          DEFAULT: '#2c2c31',
          foreground: '#ffffff'
        },
        muted: {
          DEFAULT: '#212125',
          foreground: '#9b9ba3'
        }
      },
      borderRadius: {
        lg: '0.75rem',
        md: '0.5rem',
        sm: '0.25rem'
      },
      backdropBlur: {
        glass: '20px'
      }
    }
  },
  plugins: []
}
