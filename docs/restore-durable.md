# Local Durable Object restore rehearsal

This focused rehearsal checks a local Miniflare SQLite Durable Object checkpoint
for Host state, Settlement allowance state, encrypted key material, and a
separately stored artifact. It is a deterministic local fixture; it does not
exercise Cloudflare backup APIs, production PITR, a live database, a payment
provider, or credentials.

Run it from the repository root with Node.js and the checked-out dependencies:

```sh
unset NODE_ENV
bun run test:restore-durable
```

The test creates a unique directory under the system temporary directory (set `TMPDIR` to choose a local disk) and removes it on
exit. It seeds one completed Host operation and one operation whose outcome is
unknown, plus a pending postpaid invoice, an active Settlement allowance,
ciphertext sealed with generated Host keys, and an artifact digest. After
disposing Miniflare, it copies the SQLite persistence directory and copies the
key and artifact files separately into a local checkpoint. The source then
advances: the operation and payment each take effect once in an in-memory
synthetic witness, and a source-only marker is written. Source key and artifact
files are changed to confirm that the checkpoint copies are independent.

The copied SQLite state is opened in a new Miniflare instance with the copied
key and artifact files. Assertions check the restored Host generation and
operation records, pending outbox entry, invoice and payment intent, active
allowance, decryption of the sealed key proof, and matching artifact digest.
The later source marker is absent. Resume returns `409` while the operation and
payment still need reconciliation, without making an external call. Reconcile
uses synthetic lookup responses for both effects; it does not execute the
operation or collect payment again. The final assertions require one operation
effect and one payment effect total, an empty outbox, and successful resume.

This proves the fixture's checkpoint-copy and reconciliation behavior only.
The synthetic effect witness is process-local, keys and artifact are generated
fixture files, and the marker timestamps are not an RPO measurement. It makes
no claim about provider backup guarantees, production recovery-point or
recovery-time objectives, live external-system reconciliation, or recovery
from a deployed Worker environment.
