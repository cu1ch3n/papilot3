# AUR packaging

This directory maintains the `papilot-bin` and `papilot-nightly-bin` AUR package templates. Both
repackage the x86_64 and ARM64 AppImages from GitHub Releases (`cu1ch3n/papilot3`).

## Publishing

To validate a release on Arch Linux:

```bash
sudo pacman -Syu --needed base-devel github-cli jq namcap
GH_TOKEN=$(gh auth token) RELEASE_TAG=v0.1.7 \
  packaging/aur/scripts/release.sh
```
