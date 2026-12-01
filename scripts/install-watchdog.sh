#!/usr/bin/env bash
set -Eeuo pipefail

INSTALL_DIR="/home/pdf/server"
SYSTEMD_DIR="/etc/systemd/system"
LIB_DIR="/usr/local/lib/html2pdf"
CONFIG_FILE="/etc/default/html2pdf-watchdog"

die() { printf '[html2pdf-watchdog] ERROR: %s\n' "$*" >&2; exit 1; }

[[ "${EUID}" -eq 0 ]] || die "Run as root (sudo ./scripts/install-watchdog.sh)."
[[ "$(pwd -P)" == "${INSTALL_DIR}" && -d .git ]] || die "Run from ${INSTALL_DIR}."

bash -n scripts/watchdog.sh
bash -n scripts/install-watchdog.sh
[[ -f systemd/html2pdf-watchdog.service ]] || die "Watchdog service unit is missing."
[[ -f systemd/html2pdf-watchdog.timer ]] || die "Watchdog timer unit is missing."

# The watchdog runs as root: install a root-owned copy so that the pdf user,
# which owns ${INSTALL_DIR}, cannot change the code root executes.
install -d -o root -g root -m 0755 "${LIB_DIR}"
install -o root -g root -m 0755 scripts/watchdog.sh "${LIB_DIR}/watchdog.sh"

if [[ ! -e "${CONFIG_FILE}" ]]; then
  temporary_config="$(mktemp /etc/default/.html2pdf-watchdog.XXXXXX)"
  # Carry over only well-formed WATCHDOG_* settings from the application environment.
  if [[ -r "${INSTALL_DIR}/environment" ]]; then
    grep -E '^WATCHDOG_(URL=https?://[A-Za-z0-9.:/_-]+|(TIMEOUT_SECONDS|FAILURE_THRESHOLD|RESTART_COOLDOWN_SECONDS)=[1-9][0-9]*)$' \
      "${INSTALL_DIR}/environment" > "${temporary_config}" || true
  fi
  chown root:root "${temporary_config}"
  chmod 0644 "${temporary_config}"
  mv -- "${temporary_config}" "${CONFIG_FILE}"
fi

install -o root -g root -m 0644 systemd/html2pdf-watchdog.service "${SYSTEMD_DIR}/html2pdf-watchdog.service"
install -o root -g root -m 0644 systemd/html2pdf-watchdog.timer "${SYSTEMD_DIR}/html2pdf-watchdog.timer"

if command -v systemd-analyze >/dev/null 2>&1; then
  systemd-analyze verify "${SYSTEMD_DIR}/html2pdf-watchdog.service" "${SYSTEMD_DIR}/html2pdf-watchdog.timer"
fi

systemctl daemon-reload
systemctl enable --now html2pdf-watchdog.timer
systemctl --no-pager status html2pdf-watchdog.timer
