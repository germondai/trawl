# Signing and update keys

TRAWL can distribute APKs and desktop packages directly. Store publication,
platform identity and the Tauri updater signature are separate decisions.

| Mechanism | Required material | What it enables | Store membership |
| --- | --- | --- | --- |
| Android release signing | A persistent private keystore, alias and password | APK installation and updates with the same application identity | Play publication is not required for direct APK distribution |
| Tauri update signing | A private key and its public key, optional key password | Clients verify update package signatures before installation | No store membership required |
| macOS ad-hoc signing | The configured pseudo-identity `-` | Seals bundle contents; suitable for a direct, unnotarized distribution with installation instructions | No Apple membership required |
| macOS Developer ID | Apple-issued certificate, its private key and notarization access | Identified distribution outside the Mac App Store with notarization | Apple Developer Program membership required |

Primary references: [Android signing](https://developer.android.com/studio/publish/app-signing),
[Tauri updater signatures](https://v2.tauri.app/plugin/updater/#signing-updates),
[macOS signing](https://v2.tauri.app/distribute/sign/macos/).
Android developer identity verification is a separate, evolving distribution
requirement; check the current [official FAQ](https://developer.android.com/developer-verification/guides/faq)
for the intended channel and regions before publishing.

## Current repository state

- Application ID: `com.trawltools.trawl` on desktop and Android.
- `src-tauri/tauri.conf.json` already contains an updater public key. Recover and
  verify the matching private key before generating or replacing anything. A
  public key in source does not prove that its private counterpart is available.
- macOS already defaults to `signingIdentity: "-"`. This provides no Apple
  notarization or verified publisher identity. A downloaded package still needs
  a clean-install test using the supported per-app system confirmation described
  by [Apple](https://support.apple.com/en-us/102445).
- Android release signing is enabled by an explicit external profile through
  `TRAWL_ANDROID_SIGNING_PROPERTIES`, or a local ignored `keystore.properties`.
  An explicitly selected missing profile fails configuration. Without a profile,
  CI can build unsigned release APKs; these are not distribution artifacts.
- `native:update:package` enables Tauri updater artifacts. The feed generator
  expects detached signatures beside the packages, including APK feed entries.
  Android installation itself is checked by Android's APK signature verifier;
  the APK's detached updater signature is a separate artifact.

## Android release identity

Prepare JDK/keytool, a stable alias (for example `trawl`), a strong
password, certificate subject details and private storage outside the checkout.
Keep the application ID stable and increase Android versionCode for upgrades.
For direct distribution, this signing key is the long-lived app signing key;
an upload key used with Play App Signing has a different role.

The following macOS/Linux command is a generation example, to run only after
confirming there is no existing release key to preserve. It prompts for secrets;
do not place the password on the command line:

```sh
keytool -genkeypair -v -keystore /private/path/trawl-release.p12 \
  -storetype PKCS12 -keyalg RSA -keysize 3072 -sigalg SHA256withRSA \
  -validity 10000 -alias trawl
```

The path is illustrative. Generate once, record the certificate SHA-256
fingerprint and back up the keystore and recovery material securely. Use a
release key rather than a disposable debug keystore. Subsequent releases use the
same key unless an explicit supported key-rotation plan is implemented. Losing
it can prevent updates to existing direct installations.

Gradle accepts an external UTF-8 Java properties file containing `storeFile`,
`keyAlias`, optional `storeType` (default `PKCS12`), and `passwordFile` pointing to
a private UTF-8 password file. Store and key passwords are the same. Relative
paths resolve from the Android Gradle root; absolute paths work as-is. The
password file's final CR/LF is ignored. On Windows, use forward slashes or
escaped backslashes in property values. For compatibility with
[Tauri's Android signing setup](https://v2.tauri.app/distribute/sign/android/),
`password` may be supplied instead of `passwordFile`. Keep these files outside
Git, with private directory/file permissions.

Select the profile in the release environment and use the normal build entry:

```sh
TRAWL_ANDROID_SIGNING_PROPERTIES=/private/path/android-signing.properties \
  bun --cwd apps/desktop android:build
```

Verify final APKs with Android Build Tools:

```sh
apksigner verify --verbose --print-certs /path/to/TRAWL.apk
```

Compare that fingerprint with the previous release, then exercise installation
and upgrade through Android's system installer. Compilation alone does not
verify either property.

When signing manually with `apksigner`, provide `--ks-pass file:/private/path/password`
and omit `--key-pass` when it is identical. Reusing the same single-line password
file for both options makes the tool try to read a second line from that file.

## Updater trust

TRAWL embeds the public key in the application. The matching private key signs
the exact update package bytes; the client checks that signature before applying
an update. Changing the package after signing invalidates the signature. A valid
updater signature authenticates the update to TRAWL; operating systems apply
their platform signing and installation checks separately.

If the existing private key cannot be recovered, decide how existing
installations will migrate before replacing the configured public key.
Tauri documents generation with `tauri signer generate -w /private/path/trawl.key`.
Use the project's installed Tauri CLI. Preserve both the private key and its
`.pub` file; keep an encrypted offline backup and record the public fingerprint.

For an approved release build, supply `TAURI_SIGNING_PRIVATE_KEY` through the
release environment, preferably as a protected file path. Supply
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` when the key is encrypted. Tauri build does
not read these from `.env` files. Run the existing `native:update:package` entry
point, verify the signatures and generate the release feed as described in the
[desktop README](README.md#application-updates-release-setup).

Limit access to signing keys to the release owner and an explicitly protected
release job. Store CI credentials in the CI secret store, keep the backup
separate, and avoid logging passwords, private keys or base64-encoded keystores.
Before public release, verify both acceptance of correctly signed bytes and
rejection after a package has been changed. Key generation does not authorize a
release, grant store approval or replace installation/upgrade testing.
