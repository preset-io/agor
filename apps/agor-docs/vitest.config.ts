import { defineConfig } from 'vitest/config';

export default defineConfig({
  // tsconfig keeps JSX for Next.js ("preserve"); tests need it compiled.
  oxc: { jsx: { runtime: 'automatic' } },
  test: {
    environment: 'node',
    setupFiles: ['../../test/isolate-host-env.ts'],
    // Component tests opt into a DOM with `// @vitest-environment jsdom`.
    include: ['lib/**/*.test.ts', 'components/**/*.test.tsx'],
  },
});
