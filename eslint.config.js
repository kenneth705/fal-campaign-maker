import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import react from 'eslint-plugin-react'
import reactHooks from 'eslint-plugin-react-hooks'
import prettier from 'eslint-config-prettier'

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      '.venv/**',
      'tools/dinov2-export/.cache/**',
      'out/**',
      'dist/**',
      'release/**',
      'coverage/**',
      'projects/**',
      'LTX-Desktop/**',
      'WorldEngine/**',
      // Read-only reference clone for the RF-EDIT port (docs/redesign-editor.md)
      'opencut-classic/**',
      // Agent worktrees checked out inside the repo dir — never lint from the main checkout.
      '.claude/**',
      // Standalone dataset-curation / LoRA-lab tooling (plain-JS scripts + local sites),
      // not part of the app build.
      'dataset-site/**',
      'lora-lab/**',
      // wasm-pack output (forked compositor crates; `npm run build:wasm`) — generated code.
      'src/renderer/vendor/compositor-wasm/**',
      // The forked Rust workspace itself (RF-EDIT W4) — not JS.
      'rust/**'
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    plugins: { react, 'react-hooks': reactHooks },
    settings: { react: { version: 'detect' } },
    rules: {
      ...react.configs.flat.recommended.rules,
      ...react.configs.flat['jsx-runtime'].rules,
      ...reactHooks.configs.recommended.rules,
      // Renderer is sandboxed: no Node builtins, no main-process imports,
      // and never import from the read-only reference codebases.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['node:*'], message: 'Renderer code must not use Node builtins.' },
            {
              group: ['**/main/**', '@main/*'],
              message: 'Renderer must not import main-process code.'
            },
            {
              group: ['**/LTX-Desktop/**', '**/WorldEngine/**'],
              message: 'Reference codebases are read-only; copy code instead.'
            }
          ]
        }
      ]
    }
  },
  {
    // copied LTX code — ratchet later
    files: ['src/renderer/editor/{model,state,support,views,components,lib}/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/ban-ts-comment': 'off',
      'prefer-const': 'off',
      'react/no-unescaped-entities': 'off',
      // Preserve copied upstream hook ordering/dependency behavior during the copy stage.
      'react-hooks/rules-of-hooks': 'off',
      'react-hooks/exhaustive-deps': 'off'
    }
  },
  {
    files: ['src/main/**/*.ts', 'src/preload/**/*.ts', 'src/shared/**/*.ts', 'scripts/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/LTX-Desktop/**', '**/WorldEngine/**'],
              message: 'Reference codebases are read-only; copy code instead.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['src/shared/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*'],
              message: 'Shared code must stay platform-neutral (runs in renderer too).'
            },
            {
              group: ['**/LTX-Desktop/**', '**/WorldEngine/**'],
              message: 'Reference codebases are read-only; copy code instead.'
            }
          ]
        }
      ]
    }
  },
  prettier
)
