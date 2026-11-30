#!/usr/bin/env bash
# check-ci-test-list.sh
# Confirms every engine test file under src/__tests__/**/*.test.ts(x) is
# referenced in the CI workflow test command.
# Exits non-zero with the list of missing files if any are absent.
#
# Usage: bash packages/dashboard/scripts/check-ci-test-list.sh
# Run from repo root, or any directory — the script resolves paths relative
# to its own location.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"

ENGINE_TESTS_DIR="${REPO_ROOT}/packages/engine/src/__tests__"
WORKFLOW_FILE="${REPO_ROOT}/.github/workflows/docker-publish.yml"

if [[ ! -d "${ENGINE_TESTS_DIR}" ]]; then
  echo "ERROR: Engine tests directory not found: ${ENGINE_TESTS_DIR}" >&2
  exit 1
fi

if [[ ! -f "${WORKFLOW_FILE}" ]]; then
  echo "ERROR: CI workflow file not found: ${WORKFLOW_FILE}" >&2
  exit 1
fi

# Collect all test files under src/__tests__/**/*.test.ts(x)
# (find prints relative paths from ENGINE_TESTS_DIR)
mapfile -t TEST_FILES < <(
  find "${ENGINE_TESTS_DIR}" \
    \( -name "*.test.ts" -o -name "*.test.tsx" \) \
    -not -path "*/node_modules/*" \
    | sort
)

if [[ ${#TEST_FILES[@]} -eq 0 ]]; then
  echo "WARNING: No test files found under ${ENGINE_TESTS_DIR}" >&2
  exit 0
fi

# Extract the test command line from the workflow (the vitest exec line)
WORKFLOW_CONTENT="$(cat "${WORKFLOW_FILE}")"

MISSING=()
for TEST_FILE in "${TEST_FILES[@]}"; do
  # Use just the basename relative to src/__tests__ for matching
  # (the CI command references files like: src/__tests__/foo.test.ts)
  REL_PATH="src/__tests__/${TEST_FILE#"${ENGINE_TESTS_DIR}/"}"
  BASENAME="$(basename "${TEST_FILE}")"

  # Match either the relative path or the basename in the workflow content
  if ! grep -qF "${REL_PATH}" "${WORKFLOW_FILE}" && ! grep -qF "${BASENAME}" "${WORKFLOW_FILE}"; then
    MISSING+=("${REL_PATH}")
  fi
done

if [[ ${#MISSING[@]} -gt 0 ]]; then
  echo "CI audit FAILED: The following test files are not referenced in ${WORKFLOW_FILE}:" >&2
  for MISSING_FILE in "${MISSING[@]}"; do
    echo "  - ${MISSING_FILE}" >&2
  done
  echo "" >&2
  echo "Add them to the 'Run engine tests' step in docker-publish.yml, or they will be silently skipped in CI." >&2
  exit 1
fi

echo "CI audit PASSED: All ${#TEST_FILES[@]} engine test file(s) are referenced in the workflow."

