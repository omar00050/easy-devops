/**
 * ESLint configuration for the CLI source (root package).
 *
 * The dashboard UI keeps its own config under src/dashboard/ui. This root
 * config enables the one rule the CLI relies on for its menu/module code:
 * variables may not be used before their declaration (catches TDZ mistakes
 * such as shorthand object properties in their own initializer).
 * Functions stay allowed to call each other in any order.
 */
export default [
  {
    files: ['src/cli/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    rules: {
      'no-use-before-define': ['error', {
        variables: true,
        functions: false,
        classes: false,
        allowNamedExports: false,
      }],
    },
  },
];
