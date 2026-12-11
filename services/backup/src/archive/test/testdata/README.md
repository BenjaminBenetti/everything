# Frozen backup fixtures

Both files hold the same small synthetic projection: the eleven store directories, a records line,
a realm document, a placeholder for sealed credentials, a note named `café plan.md` and a 0750
script, all dated 2026-12-11T00:00:00Z. No real installation, person or secret contributed to them.
Their keys and password are public test vectors that protect only these files.

- `format1-v0.20.1.evb` (817 bytes, SHA-256 `3efc534f…5cf15139`) was written by the unmodified
  v0.20.1 codec (`03f1680`, `services/backup/src/archive/codec`) from a copy exported with
  `git archive`. Its recovery key is the base64url SHA-256 of
  `Everything v0.20.1 format 1 fixture key: public synthetic test vector`.
- `format2-password.evb` (906 bytes, SHA-256 `9243bb2e…dd8d408f74`) was written by this
  release's `NewPasswordSeal` and `ExportSealed` from the same projection, with the password in
  `fixturePassword` (`password_test.go`). Its root key is random and not recorded.

Both have the logical inventory checksum `5b6dcb37…5773674f1`. The tests pin each file's SHA-256,
so neither may be regenerated. Add a new fixture for a new format instead.
