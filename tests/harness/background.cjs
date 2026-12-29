// Only ever sent as data by the mock services.
const script = `set -e
python3 - <<'PY'
# exec just private
print("private")
PY
git diff --check
if [ -d docs ]; then
  for page in docs/*; do
    test -f "$page"
  done
fi
exec just site`

module.exports = { script }
