#!/bin/sh
# Scans the working tree and the full git history for secrets.
# A leaked Coingecko key disqualifies the entry, so run this before the repo goes public.
# Exit code 0 = nothing found, 1 = something found.
set -u

# Coingecko keys start with CG-; Solana keypair files are a JSON array of 64 bytes;
# RPC providers (Helius and others) put keys in the URL as api-key= or token=.
PATTERN='CG-[A-Za-z0-9]{16,}|\[[[:space:]]*[0-9]{1,3}([[:space:]]*,[[:space:]]*[0-9]{1,3}){63}[[:space:]]*\]|(api[-_]?key|token)=[A-Za-z0-9-]{16,}'

found=0

echo "== Working tree (tracked and untracked, ignoring .gitignore'd files) =="
files=$(git ls-files --cached --others --exclude-standard)
if [ -n "$files" ]; then
  # shellcheck disable=SC2086
  if echo "$files" | xargs grep -nIE "$PATTERN" 2>/dev/null; then found=1; fi
fi

echo "== Git history (every commit, every branch) =="
if git rev-parse --verify HEAD >/dev/null 2>&1; then
  if git log --all -p --no-color | grep -nE "$PATTERN"; then found=1; fi
  echo "== Files named .env ever committed =="
  if git log --all --name-only --format='' | grep -E '(^|/)\.env($|\.)' | grep -v '\.env\.example$'; then found=1; fi
else
  echo "(no commits yet)"
fi

if [ "$found" -eq 0 ]; then
  echo "scan-keys: nothing found"
else
  echo "scan-keys: POSSIBLE SECRET FOUND - do not make the repo public until it is removed from history"
fi
exit "$found"
