---
title: Native Apps
description: Run the TRAWL app on macOS, Windows, Linux, or Android.
---

# Native apps

The TRAWL app is a graphical client for requests, browser sessions, and instance management. Desktop can run a managed local engine or connect to an existing TRAWL server. Android can connect to a server or run its on-device runtime using Android System WebView.

## Installation

Check [GitHub Releases](https://github.com/germondai/trawl/releases) for available builds and platform requirements. Choose the package for your operating system and architecture.

| Platform | Package | Local browser |
| --- | --- | --- |
| macOS | Disk image (`.dmg`) | Managed Camoufox |
| Windows | Setup executable | Managed Camoufox |
| Linux desktop | Debian package (`.deb`) for Debian and Ubuntu | Managed Camoufox |
| Android | APK | Android System WebView |

On other Linux distributions, check the release assets for an AppImage matching your architecture. If one is unavailable, use the headless CLI or Docker.

In the desktop app, choose **Install browser** before starting the local server. For a remote engine, add its address in **App settings** and supply its API key if configured. A remote connection requires neither a local browser download nor a local server.

For a server without a graphical environment, use the [headless CLI](/getting-started/cli) or the [Docker quick start](/getting-started/quick-start).

## What you can do

- Build and send requests, inspect timing and responses, and reopen requests from history.
- Manage saved connections and browser sessions where the selected runtime supports them.
- Customize desktop keybindings and interface zoom. Android supports Predictive Back, and macOS supports trackpad navigation previews.
- Enable interface sounds or supported haptics in App settings.
- Choose System, Light or Dark appearance in App settings. System follows your device's appearance by default. On macOS, horizontal history gestures claim the gesture until release; releasing past halfway completes the transition, while retreating below halfway cancels it. Regular scrolling honors the smooth-scroll preference.

See the [app gallery](https://trawltools.com/#app-gallery) for screenshots on all four platforms.
