export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // Dependabot can generate sentence-case subjects ("Bump ...").
    'subject-case': [2, 'never', ['start-case', 'pascal-case', 'upper-case']],
    'header-max-length': [2, 'always', 100]
  }
};
