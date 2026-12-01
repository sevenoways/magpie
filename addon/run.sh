#!/usr/bin/with-contenv bashio
# shellcheck shell=bash
#
# Bridge between the Supervisor's idea of configuration (options.json, a
# service record for the broker) and Magpie's (one YAML file plus a local
# override file for the secrets).
set -euo pipefail

CONFIG_DIR="/addon_config"
CONFIG_FILE="${CONFIG_DIR}/config.yaml"
LOCAL_FILE="${CONFIG_DIR}/config.local.yaml"

DATA_DIR="$(bashio::config 'data_dir')"
LOG_LEVEL="$(bashio::config 'log_level')"

mkdir -p "${CONFIG_DIR}" "${DATA_DIR}"

# Magpie writes its own starter config when the file is missing, so there is
# nothing to copy here — just say where it will appear.
if ! bashio::fs.file_exists "${CONFIG_FILE}"; then
  bashio::log.notice "No config yet. Magpie will write a starter file to ${CONFIG_FILE}."
  bashio::log.notice "Add your cameras to it (the File editor add-on can reach it) and restart."
fi

# The broker, if the Supervisor has one and the override file does not exist
# yet. bashio::services.available prints "Got unexpected response from the
# API: Service not enabled" at ERROR level when there is simply no broker,
# which is a normal state and not an error, so its output is discarded and
# only its exit code is used. Written once and never touched again: it is an ordinary file after
# this, and silently rewriting a file the user has since edited would be worse
# than making them fill in three lines.
if bashio::fs.file_exists "${LOCAL_FILE}"; then
  bashio::log.info "Using the existing ${LOCAL_FILE} for credentials."
elif bashio::services.available "mqtt" >/dev/null 2>&1; then
  bashio::log.info "Found a Home Assistant MQTT service; writing ${LOCAL_FILE}."
  {
    echo "# Written once by the Magpie add-on from the Supervisor's MQTT service."
    echo "# It is yours now: edit it freely, and put camera passwords and the"
    echo "# HomeKit pairing code here too rather than in config.yaml."
    echo "plugins:"
    echo "  mqtt-ha:"
    echo "    url: mqtt://$(bashio::services 'mqtt' 'host'):$(bashio::services 'mqtt' 'port')"
    echo "    username: $(bashio::services 'mqtt' 'username')"
    echo "    password: $(bashio::services 'mqtt' 'password')"
  } > "${LOCAL_FILE}"
else
  bashio::log.info "No MQTT service configured; Magpie will run without the Home Assistant bridge."
fi

# Ingress talks to a fixed port, so this wins over whatever the YAML says.
# Letting a config edit break the panel would be a nasty way to learn that.
export MAGPIE_PORT=8099
export MAGPIE_DATA_DIR="${DATA_DIR}"
export MAGPIE_CONFIG="${CONFIG_FILE}"
export MAGPIE_LOG_LEVEL="${LOG_LEVEL}"
# /data is the app's own persistent volume: local disk, always present, and
# backed up with the app. The database goes there whatever data_dir is set to,
# so pointing footage at a NAS cannot put SQLite on a network share.
export MAGPIE_DB_DIR=/data
export MAGPIE_RETAIN_DAYS="$(bashio::config 'retain_days')"
export MAGPIE_RETAIN_EVENT_DAYS="$(bashio::config 'retain_event_days')"
export MAGPIE_FACE_RECOGNITION="$(bashio::config 'face_recognition')"

bashio::log.info "Starting Magpie (data in ${DATA_DIR}, config ${CONFIG_FILE})"
cd /app
exec node --enable-source-maps packages/core/dist/main.js
