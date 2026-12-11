import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  backupFileFormat,
  backupPasswordProblem,
  normalizeBackupPassword,
} from "@everything/settings-contracts/backup";
import {
  ExportProtection,
  ImportCredential,
} from "../component/backup-credential-fields.js";
import {
  confirmationStatus,
  credentialBody,
  emptyDraft,
  missingForExport,
  missingForImport,
  passwordStatus,
  stillNeeded,
  type CredentialDraft,
} from "../model/backup-credential.js";

// Public synthetic test vectors, shared with the helper's Go tests.
const unicodePassword = "  Hütte am See — 雨の日 🌧 nine  ";
const keyShaped = "Pw7_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA";
const fixtures = new URL(
  "../../../../backup/src/archive/test/testdata/",
  import.meta.url,
);

function draft(changes: Partial<CredentialDraft>): CredentialDraft {
  return { ...emptyDraft(), ...changes };
}

test("files are recognized by their on-disk format, including the frozen fixtures", async () => {
  const head = async (name: string) =>
    new Uint8Array((await readFile(new URL(name, fixtures))).subarray(0, 8));
  assert.equal(
    backupFileFormat(await head("format1-v0.20.1.evb")),
    "recovery-key",
  );
  assert.equal(
    backupFileFormat(await head("format2-password.evb")),
    "password",
  );
  const bytes = (text: string) => new TextEncoder().encode(text);
  assert.equal(backupFileFormat(bytes("EVRYBAK\x03")), "newer");
  assert.equal(backupFileFormat(bytes("EVRYBAK\x00")), "unrecognized");
  assert.equal(backupFileFormat(bytes("PK\x03\x04zip!")), "unrecognized");
  assert.equal(backupFileFormat(bytes("EVRYBAK")), "unrecognized");
});

test("the password rules match the helper's", () => {
  for (const [name, password, valid] of [
    ["11 characters", "a".repeat(11), false],
    ["12 characters", "a".repeat(12), true],
    ["12 multibyte characters", "é".repeat(12), true],
    ["256 four-byte characters", "🌧".repeat(256), true],
    ["257 characters", "a".repeat(257), false],
    ["key-shaped", keyShaped, true],
    ["spaces kept", unicodePassword, true],
    ["joined emoji", "family 👩‍👩‍👧 trip", true],
    ["newline", "twelve chars\nplus", false],
    ["tab", "twelve chars\tplus", false],
    ["delete", "twelve chars\x7fplus", false],
    ["C1 control", "twelve chars\u0085plus", false],
    ["lone surrogate", "twelve chars \ud800 plus", false],
  ] as const)
    assert.equal(backupPasswordProblem(password) === undefined, valid, name);
});

test("passwords are sent in NFC form with nothing trimmed", () => {
  const decomposed = unicodePassword.normalize("NFD");
  assert.notEqual(decomposed, unicodePassword);
  assert.equal(normalizeBackupPassword(decomposed), unicodePassword);
  assert.deepEqual(
    credentialBody(draft({ password: decomposed, confirmation: decomposed })),
    { backupPassword: unicodePassword },
  );
  // A key-shaped password is still a password: the chosen field decides, never the shape.
  assert.deepEqual(credentialBody(draft({ password: keyShaped })), {
    backupPassword: keyShaped,
  });
  assert.deepEqual(
    credentialBody(draft({ protection: "recovery-key", key: keyShaped })),
    { recoveryKey: keyShaped },
  );
});

test("feedback is plain text, so it doesn't rely on color", () => {
  assert.equal(passwordStatus(""), "");
  assert.equal(
    passwordStatus("short one"),
    "Use at least 12 characters (9 so far).",
  );
  assert.equal(
    passwordStatus(unicodePassword),
    "29 characters. It starts or ends with a space, which is part of the password.",
  );
  assert.equal(
    passwordStatus("twelve chars\nplus"),
    "Remove line breaks, tabs and other control characters.",
  );
  assert.equal(
    confirmationStatus(unicodePassword, unicodePassword.normalize("NFD")),
    "The passwords match.",
  );
  assert.equal(
    confirmationStatus(unicodePassword, unicodePassword.trim()),
    "The passwords don’t match yet.",
  );
});

test("an export lists what it still needs before the button", () => {
  assert.deepEqual(missingForExport(emptyDraft(), ""), [
    "a backup password of 12 to 256 characters",
    "your acknowledgement that restoring needs this password",
  ]);
  assert.deepEqual(
    missingForExport(
      draft({ password: unicodePassword, confirmation: "other", saved: true }),
      "",
    ),
    ["the same backup password again"],
  );
  assert.deepEqual(
    missingForExport(
      draft({
        password: "operator sign-in",
        confirmation: "operator sign-in",
        saved: true,
      }),
      "operator sign-in",
    ),
    ["a backup password different from your sign-in password"],
  );
  assert.deepEqual(
    missingForExport(
      draft({
        password: unicodePassword,
        confirmation: unicodePassword,
        saved: true,
      }),
      "operator sign-in",
    ),
    [],
  );
  assert.deepEqual(
    missingForExport(draft({ protection: "recovery-key", key: "short" }), ""),
    ["a recovery key of 43 characters", "confirmation that you saved the key"],
  );
  // Only canonical keys decode: a 43rd character with nonzero padding bits is named early.
  assert.deepEqual(
    missingForExport(
      draft({
        protection: "recovery-key",
        key: keyShaped.slice(0, 42) + "B",
        saved: true,
      }),
      "",
    ),
    [
      "a recovery key exactly as saved (its last character doesn’t fit a valid key)",
    ],
  );
  assert.equal(
    stillNeeded(["a backup file", "your operator password"]),
    "Still needed: a backup file and your operator password.",
  );
});

test("an import asks for the credential its file needs", () => {
  const ready = draft({ password: unicodePassword });
  assert.deepEqual(missingForImport(ready, undefined), ["a backup file"]);
  assert.deepEqual(missingForImport(ready, "reading"), [
    "a moment to read the backup file",
  ]);
  for (const file of ["newer", "unrecognized", "unreadable"] as const)
    assert.deepEqual(missingForImport(ready, file), [
      "a backup file this installation can read",
    ]);
  assert.deepEqual(missingForImport(ready, "password"), []);
  assert.deepEqual(missingForImport(emptyDraft(), "password"), [
    "the file’s backup password (12 to 256 characters)",
  ]);
  assert.deepEqual(
    missingForImport(draft({ protection: "recovery-key" }), "recovery-key"),
    ["the file’s recovery key of 43 characters"],
  );
  assert.deepEqual(
    missingForImport(
      draft({ protection: "recovery-key", key: keyShaped.slice(0, 42) + "_" }),
      "recovery-key",
    ),
    [
      "the file’s recovery key exactly as saved (its last character doesn’t fit a valid key)",
    ],
  );
  // A file over the 64 GiB limit is named before anything is read or sent.
  assert.deepEqual(missingForImport(ready, "too-large"), [
    "a backup file of up to 64 GiB",
  ]);
  assert.deepEqual(
    missingForImport(
      draft({ protection: "recovery-key", key: keyShaped }),
      "recovery-key",
    ),
    [],
  );
});

function render(element: Parameters<typeof renderToStaticMarkup>[0]) {
  return renderToStaticMarkup(element);
}

test("every credential control is locked while a request is in flight", () => {
  const controls = (html: string) => [
    ...html.matchAll(/<(input|button)\b[^>]*>/g),
  ];
  for (const html of [
    render(
      createElement(ExportProtection, {
        draft: draft({ password: unicodePassword }),
        onChange: () => {},
        disabled: true,
      }),
    ),
    render(
      createElement(ExportProtection, {
        draft: emptyDraft("recovery-key"),
        onChange: () => {},
        disabled: true,
      }),
    ),
    ...(["password", "recovery-key"] as const).map((file) =>
      render(
        createElement(ImportCredential, {
          draft: emptyDraft(),
          onChange: () => {},
          disabled: true,
          file,
          onFile: () => {},
        }),
      ),
    ),
  ]) {
    const found = controls(html);
    assert.ok(found.length >= 2);
    for (const [control] of found) assert.match(control, /disabled=""/);
  }
});

test("export defaults to a masked, confirmed password whose labels hold only their names", () => {
  const html = render(
    createElement(ExportProtection, {
      draft: draft({ password: "short one" }),
      onChange: () => {},
      disabled: false,
    }),
  );
  assert.match(html, /<legend>Protect this backup with<\/legend>/);
  assert.match(html, /checked=""[^>]*\/> A backup password you choose/);
  const fields = [...html.matchAll(/<label for="([^"]+)">([^<]+)<\/label>/g)];
  assert.deepEqual(
    fields.map((field) => field[2]),
    ["Backup password", "Confirm backup password"],
  );
  for (const [, id] of fields) {
    const input = new RegExp(`<input id="${id}"[^>]*>`).exec(html)?.[0] ?? "";
    assert.match(input, /type="password"/);
    assert.match(input, /autoComplete="new-password"/);
    assert.doesNotMatch(input, /maxLength|readonly|onpaste/i);
  }
  assert.match(html, /Use at least 12 characters \(9 so far\)\./);
  assert.match(html, /can’t show, reset or recover this password/);
  assert.match(html, /A password manager can remember it for you\./);
  assert.match(
    html,
    /I understand I’ll need this password to restore this backup\./,
  );
  assert.doesNotMatch(html, /\bstored\b|saved .*separately/);
  assert.doesNotMatch(html, /Recovery key/);

  const shown = render(
    createElement(ExportProtection, {
      draft: draft({ reveal: true }),
      onChange: () => {},
      disabled: false,
    }),
  );
  assert.equal([...shown.matchAll(/type="text"/g)].length, 2);
});

test("the advanced recovery key choice keeps the generator and saved confirmation", () => {
  const html = render(
    createElement(ExportProtection, {
      draft: emptyDraft("recovery-key"),
      onChange: () => {},
      disabled: false,
    }),
  );
  assert.match(html, /<label for="[^"]+">Recovery key<\/label>/);
  assert.match(html, /Generate recovery key/);
  assert.match(html, /I saved the recovery key separately\./);
  assert.match(html, /backup format 1, which earlier\s+releases can also open/);
  assert.doesNotMatch(html, /Backup password/);
});

test("import shows only the credential the chosen file needs", () => {
  const view = (file: Parameters<typeof missingForImport>[1]) =>
    render(
      createElement(ImportCredential, {
        draft: emptyDraft(),
        onChange: () => {},
        disabled: false,
        file,
        onFile: () => {},
      }),
    );
  const password = view("password");
  assert.match(password, /protected with a backup password/);
  assert.match(password, /<label for="[^"]+">Backup password<\/label>/);
  assert.match(password, /autoComplete="off"/);
  assert.doesNotMatch(password, /Recovery key|Confirm/);
  const key = view("recovery-key");
  assert.match(key, /protected with a recovery key/);
  assert.match(key, /Recovery key/);
  assert.doesNotMatch(key, /Backup password/);
  const large = view("too-large");
  assert.match(large, /larger than the 64 GiB backup limit/);
  assert.doesNotMatch(large, /Backup password|Recovery key/);
  const newer = view("newer");
  assert.match(newer, /newer version of Everything/);
  assert.doesNotMatch(newer, /Backup password|Recovery key/);
});
