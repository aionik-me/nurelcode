#!/bin/sh
# Started explicitly in the selected WSL distribution, outside the TUI.
set -eu
cd /
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
unset CDPATH
if [ -z "${WSL_DISTRO_NAME:-}" ] || [ "$(id -u)" = 0 ]; then
  echo "Open WSL 2 as your ordinary Linux user to set up Talk."
  exit 1
fi
finish() {
  if [ "${1:-}" = "--window" ]; then
    printf "Press Enter to close. "
    read -r unused </dev/tty || true
  fi
}
trap 'finish "$@"' EXIT
echo "NurelCode Talk on $WSL_DISTRO_NAME"
if [ -z "${PULSE_SERVER:-}" ] && [ ! -S /mnt/wslg/PulseServer ]; then
  echo "WSLg audio is unavailable. Run wsl --update in PowerShell and reopen WSL. Check Windows microphone privacy settings."
  exit 1
fi
if ! command -v parec >/dev/null || ! command -v paplay >/dev/null || ! command -v pactl >/dev/null; then
  if command -v apt-get >/dev/null; then
    install="apt-get install --no-install-recommends pulseaudio-utils"
  elif command -v dnf >/dev/null; then
    install="dnf install pulseaudio-utils"
  elif command -v pacman >/dev/null; then
    install="pacman -S --needed libpulse"
  else
    echo "Install your distribution's packages for pactl, parec and paplay."
    exit 1
  fi
  printf 'Install the missing audio tools with sudo %s? [y/N] ' "$install"
  read -r choice </dev/tty
  case "$choice" in y|Y|yes|YES) sudo $install </dev/tty ;; *) echo "Cancelled."; exit 0 ;; esac
fi
if [ -z "${PULSE_SERVER:-}" ]; then export PULSE_SERVER=unix:/mnt/wslg/PulseServer; fi
if ! pactl info >/dev/null; then
  echo "Cannot reach WSLg audio. Check wsl --version in PowerShell and restart WSL when your work is saved."
  exit 1
fi
pactl list short sources | grep -v '\.monitor[[:space:]]' | grep -q . || { echo "No input. Enable desktop microphone access in Windows."; exit 1; }
pactl list short sinks | grep -q . || { echo "No playback device. Check Windows sound settings."; exit 1; }
echo "Audio input and output detected. Return to NurelCode and start /talk. No audio was recorded."
