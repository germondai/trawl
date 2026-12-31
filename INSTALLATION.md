# Install TRAWL 2.1.0

Download packages from the official [TRAWL GitHub Releases](https://github.com/germondai/trawl/releases). The packages below belong to `v2.1.0`.

## Choose your package

| System | Architecture | Installer |
| --- | --- | --- |
| macOS | Apple Silicon | `TRAWL_2.1.0_darwin-aarch64.dmg` |
| macOS | Intel | `TRAWL_2.1.0_darwin-x86_64.dmg` |
| Windows | x64 | `TRAWL_2.1.0_windows-x86_64.exe` |
| Debian / Ubuntu | AMD64 | `TRAWL_2.1.0_linux-x86_64.deb` |
| Debian / Ubuntu | ARM64 | `TRAWL_2.1.0_linux-aarch64.deb` |
| Android | ARM64 | `TRAWL_2.1.0_android-aarch64.apk` |
| Android | ARMv7 | `TRAWL_2.1.0_android-armv7.apk` |

The Windows installer is an x64 build. There is no native Windows ARM64 installer in this release. Android requires Android 7.0 / API 24 or newer. This release has no AppImage or native Arch Linux package; other Linux distributions can use the [headless runtime and CLI](apps/docs/getting-started/cli.md) or [Docker](apps/docs/getting-started/quick-start.md).

## Check the download

Download `SHA256SUMS` from the same official release and compare the selected package's SHA-256 with its entry. A matching checksum confirms the expected bytes; it does not establish a platform publisher identity. The in-app updater additionally verifies the configured package signature.

macOS shell, for example:

```sh
shasum -a 256 ./TRAWL_2.1.0_darwin-aarch64.dmg
```

Windows PowerShell:

```powershell
Get-FileHash -Algorithm SHA256 .\TRAWL_2.1.0_windows-x86_64.exe
```

Linux shell, for example:

```sh
sha256sum ./TRAWL_2.1.0_linux-x86_64.deb
```

Use the filename matching your download. Stop if the checksum differs.

## macOS

Open the DMG, drag TRAWL to Applications, then launch it. These direct-distribution packages use ad-hoc signing and have no Developer ID or Apple notarization.

If macOS reports an unidentified developer or missing notarization, verify the official source and checksum, then follow [Apple's per-app opening instructions](https://support.apple.com/en-us/102445). For an alert reporting malware, damage or modification, stop and investigate that alert. Keep Gatekeeper enabled.

## Windows

Run the setup executable and follow its default per-user installation. The package has no Authenticode publisher certificate, so Windows may display a publisher or reputation warning. Check its official source and checksum, and respect device or administrator policy.

For an upgrade, stop active work and keep **Delete the application data** unchecked if the previous uninstaller offers it. Back up your existing configuration before updating.

## Debian / Ubuntu

Install the package matching your CPU, using one of these commands from its download directory:

```sh
# AMD64
sudo apt install ./TRAWL_2.1.0_linux-x86_64.deb
```

```sh
# ARM64
sudo apt install ./TRAWL_2.1.0_linux-aarch64.deb
```

Use the same package-manager route for subsequent manual upgrades. Preserve the existing application profile and back it up before updating.

## Android

Open the APK matching your device ABI and follow Android's package installer. If it asks, allow installation from the specific download or file application you chose. Use the official package source and respect device policy.

Upgrades require the same application ID, `com.trawltools.trawl`, and signing certificate. Install the update over the existing application; uninstalling first may remove its data. Previews with an older application ID install separately. Store membership is not required for direct APK distribution; Android's distribution requirements and device policy still apply.

## First run

On desktop, choose **Install browser** for a managed local instance, then start the server. A remote connection uses its server address and API credentials and needs no local browser download. Android's local runtime uses Android System WebView; its supported capabilities differ from desktop. See the [native app guide](apps/docs/getting-started/apps.md).

## CLI and SDK

The CLI uses version `1.0.0` and the SDK uses version `1.1.0`. They are versioned independently from the application. Install the CLI with:

```sh
npm install -g @trawltools/cli@1.0.0
```

For a JavaScript / TypeScript project:

```sh
npm install @trawltools/client@1.1.0
```

The published packages require Node.js 22 or newer. See the [CLI guide](apps/docs/getting-started/cli.md) and [SDK guide](packages/client/README.md). Installing the CLI does not install a runtime or browser; `trawl install` provides the separate interactive setup after the matching runtime archives are published.
