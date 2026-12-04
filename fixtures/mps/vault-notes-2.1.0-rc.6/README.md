# Vault Notes 2.1.0-rc.6 — certified-pack regression fixture

These files are copied VERBATIM from the Sentinel-certified Vault Notes
2.1.0-rc.6 pack:

- GitHub release 461716572, tag vault-notes-v2.1.0-rc.6
- Pack tarball SHA-256: dcd7f62437501318174728583e420ef747589e801b512198c8d053804f0e873a
- Copied 2026-12-04 from the re-downloaded, re-hashed pack.

Only the files the record projection reads are vendored here: the product
manifest (modula.product.json) and the nine record schemas listed under
backend.records. The frontend manifest, views, and dist/ are NOT included;
the projection regression test passes frontend: null, which exercises the
exact failing path (record-schema projection is independent of the
frontend).

Do NOT edit these files to make a test pass. If the pack changes, re-copy
from the release and update the SHA above. The regression test asserts the
note schema still carries the oneOf unions for folderId and templateId, so
flattening the fixture cannot silently weaken it.
